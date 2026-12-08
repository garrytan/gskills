// Read-only CLI inspection for composable skills:
//   gskills skills resolve <slug> [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]
//   gskills skills resolve --text "<query>" [--catalog <name>] [--harness <h>] [--explain-target <id>] [--dir <folder>] [--json]
//   gskills skills tree [slug] [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]
//
// Strictly read-only: never writes to state.json, journal.json, sessions/,
// skill-index/, or traces/, and never recommends gskills rollback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSkillIndex,
  composeFixFor,
  composeSettings,
  diagnoseLegacyComposeIndex,
  listCatalogs,
  ResolverError,
  resolveSkills,
} from '../core/resolver.js';
import {
  DEFAULT_COMPOSE_LIMITS,
  loadSkillsFromDirs,
  parseSkillComposeMeta,
  resolveTargetSlug,
  validateComposeGraph,
} from '../compose-check.mjs';
import { GskillsError } from './errors.mjs';
import { resolverRuntime } from './resolver.mjs';
import { loadSets } from './sets.mjs';
import { readJson } from './util.mjs';

export const SKILLS_RESOLVE_USAGE =
  'Usage:\n' +
  '  gskills skills resolve <slug> [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]\n' +
  '  gskills skills resolve --text "<query>" [--catalog <name>] [--harness <h>] [--explain-target <id>] [--dir <folder>] [--json]\n\n' +
  'Read-only inspection of a skill\'s composed dependency DAG or an offline prompt match.\n' +
  'On hookless installs without a built catalog (Grok Build / Muse Code), opens a temporary local view.';

export const SKILLS_TREE_USAGE =
  'Usage:\n' +
  '  gskills skills tree [slug] [--dir <folder>] [--catalog <name>] [--harness <h>] [--json]\n\n' +
  'Read-only display of the composed dependency tree for one skill or all composable skills.';

const READ_ONLY_RECOVERY = 'Nothing was changed; this command only reads.';

export function mapResolverErrorToReadOnlyCliError(err, context = {}) {
  if (err instanceof GskillsError) {
    if (err.side !== 'none' || !err.recovery) {
      return new GskillsError(err.code, err.message, {
        side: 'none',
        retries: err.retries,
        exit: err.exit,
        fix: err.fix,
        recovery: READ_ONLY_RECOVERY,
        context: { ...err.context, ...context },
      });
    }
    return err;
  }

  if (err instanceof ResolverError || (err && typeof err === 'object' && typeof err.code === 'string' && err.code.startsWith('skill_'))) {
    const code = err.code;
    const rawSuggestion = typeof err.suggestion === 'string' ? err.suggestion : '';
    const safeFix = rawSuggestion && !/rollback/i.test(rawSuggestion)
      ? rawSuggestion
      : code === 'skill_index_missing'
        ? 'Run gskills skills index build --catalog <name>, or pass --dir <skills-folder> to inspect a local folder.'
        : code === 'skill_index_corrupt' || code === 'skill_catalog_mismatch'
          ? 'Rebuild the local catalog index with: gskills skills index build --catalog <name>'
          : 'Check your local catalog and config.json, or pass --dir <skills-folder> to inspect local skills directly.';
    return new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', err.message || 'Resolver inspection failed (' + code + ').', {
      side: 'none',
      retries: code === 'skill_resolve_timeout' ? 1 : 0,
      exit: 1,
      fix: safeFix,
      recovery: READ_ONLY_RECOVERY,
      context: { resolver_code: code, ...context },
    });
  }

  return new GskillsError('GSKILLS_RESOLVER_INSPECT_FAILED', err?.message ?? String(err), {
    side: 'none',
    retries: 0,
    exit: 1,
    fix: 'Inspect the arguments or pass --dir <skills-folder> to inspect skills directly.',
    recovery: READ_ONLY_RECOVERY,
    context,
  });
}

function parseInspectArgs(args, { allowText = false, usage }) {
  const opts = {
    positional: null,
    text: null,
    catalog: null,
    harness: null,
    explainTarget: null,
    dirs: [],
    topGate: null,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') continue;
    if (a === '--text') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--text is only valid with gskills skills resolve.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      if (val === undefined) throw new GskillsError('GSKILLS_USAGE', '--text requires a prompt string.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.text = val;
      continue;
    }
    if (a === '--catalog') {
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--catalog requires a catalog name.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.catalog = val;
      continue;
    }
    if (a === '--harness') {
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--harness requires a harness name.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.harness = val;
      continue;
    }
    if (a === '--explain-target') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--explain-target is only valid with gskills skills resolve --text.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--explain-target requires a skill id.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.explainTarget = val;
      continue;
    }
    if (a === '--dir') {
      const val = args[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', '--dir requires a directory path.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.dirs.push(path.resolve(val));
      continue;
    }
    if (a === '--top-gate') {
      if (!allowText) throw new GskillsError('GSKILLS_USAGE', '--top-gate is only valid with gskills skills resolve --text.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      const val = args[++i];
      const num = Number(val);
      if (val === undefined || !Number.isFinite(num) || num < 0) throw new GskillsError('GSKILLS_USAGE', '--top-gate requires a non-negative number.', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
      opts.topGate = num;
      continue;
    }
    if (a.startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown option "' + a + '".', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
    }
    if (opts.positional !== null) {
      throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra argument "' + a + '".', { side: 'none', recovery: READ_ONLY_RECOVERY, fix: usage });
    }
    opts.positional = a;
  }
  return opts;
}

function readStateSafe(paths) {
  try {
    return fs.existsSync(paths.state) ? readJson(paths.state, null) : null;
  } catch {
    return null;
  }
}

function readComposeLimitsForInspect(paths, state, harness) {
  const root = state?.resolver_state_root ?? paths.gskills;
  const configFile = path.join(root, 'config.json');
  if (!fs.existsSync(configFile)) {
    return {
      maxDepth: DEFAULT_COMPOSE_LIMITS.maxDepth,
      maxChildren: DEFAULT_COMPOSE_LIMITS.maxChildren,
      tokenBudget: DEFAULT_COMPOSE_LIMITS.tokenBudget,
      disabled: false,
      invalid: null,
    };
  }
  try {
    const doc = readJson(configFile, {});
    const section = doc?.skills?.resolver;
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      return {
        maxDepth: DEFAULT_COMPOSE_LIMITS.maxDepth,
        maxChildren: DEFAULT_COMPOSE_LIMITS.maxChildren,
        tokenBudget: DEFAULT_COMPOSE_LIMITS.tokenBudget,
        disabled: false,
        invalid: null,
      };
    }
    const cs = composeSettings(section, harness ?? undefined);
    return {
      maxDepth: cs.maxDepth,
      maxChildren: cs.maxChildren,
      tokenBudget: cs.skillTokenBudget,
      disabled: cs.disabled,
      invalid: cs.invalid,
    };
  } catch {
    return {
      maxDepth: DEFAULT_COMPOSE_LIMITS.maxDepth,
      maxChildren: DEFAULT_COMPOSE_LIMITS.maxChildren,
      tokenBudget: DEFAULT_COMPOSE_LIMITS.tokenBudget,
      disabled: false,
      invalid: null,
    };
  }
}

const SAFE_CATALOG_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const PROVIDER_KEY_ENVS = [
  'VOYAGE_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
];

function stripProviderKeyEnvs(env) {
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (PROVIDER_KEY_ENVS.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

function writeOfflineMirrorConfig(srcConfig, dstConfig) {
  const safe = { embedding_disabled: true };
  if (srcConfig && fs.existsSync(srcConfig)) {
    try {
      const raw = readJson(srcConfig, null);
      if (raw?.skills?.resolver && typeof raw.skills.resolver === 'object' && !Array.isArray(raw.skills.resolver)) {
        safe.skills = { resolver: { ...raw.skills.resolver, router: false } };
      }
    } catch {}
  }
  fs.writeFileSync(dstConfig, JSON.stringify(safe, null, 2) + '\n', { mode: 0o600 });
}

function claudePluginSkillRoots(claudeDir) {
  const roots = [];
  const regPath = path.join(claudeDir, 'plugins', 'installed_plugins.json');
  if (!fs.existsSync(regPath)) return roots;
  const reg = readJson(regPath, null);
  const plugins = reg?.plugins;
  if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) return roots;
  let enabledMap = null;
  const settingsPath = path.join(claudeDir, 'settings.json');
  if (fs.existsSync(settingsPath)) {
    try {
      const s = readJson(settingsPath, null);
      if (s?.enabledPlugins && typeof s.enabledPlugins === 'object' && !Array.isArray(s.enabledPlugins)) {
        enabledMap = s.enabledPlugins;
      }
    } catch {}
  }
  for (const [pluginKey, entries] of Object.entries(plugins)) {
    if (enabledMap && Object.hasOwn(enabledMap, pluginKey) && enabledMap[pluginKey] === false) continue;
    const arr = Array.isArray(entries) ? entries : [entries];
    const first = arr.find((e) => e && typeof e.installPath === 'string');
    if (!first) continue;
    const skillsDir = path.join(first.installPath, 'skills');
    if (!fs.existsSync(skillsDir)) continue;
    const pluginName = pluginKey.includes('@') ? pluginKey.slice(0, pluginKey.indexOf('@')) : pluginKey;
    roots.push({ dir: skillsDir, namespace: pluginName });
  }
  return roots;
}

function loadRecordsFromCatalogReceipt(receipt, catalogDir, catalogName) {
  const src = receipt?.catalog?.source;
  if (!src || typeof src !== 'object') {
    throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Catalog "' + catalogName + '" has no readable source metadata.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: 'Rebuild the catalog or pass --dir <skills-folder> directly.',
      context: { catalog: catalogName },
    });
  }
  if (src.kind === 'dir') {
    const dirs = Array.isArray(src.dirs) ? src.dirs.filter((d) => typeof d === 'string' && fs.existsSync(d)) : [];
    return {
      records: loadSkillsFromDirs(dirs, { rootDir: dirs.length === 1 ? dirs[0] : null, sourceLabel: catalogName }),
      skillDirs: dirs,
    };
  }
  if (src.kind === 'claude_plugins') {
    const claudeDir = typeof src.claude_dir === 'string' ? src.claude_dir : null;
    const pluginRoots = claudeDir ? claudePluginSkillRoots(claudeDir) : [];
    const records = [];
    const seen = new Set();
    for (const pr of pluginRoots) {
      const loaded = loadSkillsFromDirs([pr.dir], { rootDir: pr.dir, sourceLabel: catalogName + ':' + pr.namespace });
      for (const r of loaded) {
        const qualified = pr.namespace ? pr.namespace + ':' + r.slug : r.slug;
        const slug = pr.namespace === 'gsk' ? r.slug : qualified;
        if (seen.has(slug)) continue;
        seen.add(slug);
        records.push({ ...r, slug });
      }
    }
    return { records, skillDirs: pluginRoots.map((p) => p.dir) };
  }
  if (src.kind === 'json') {
    const records = [];
    const dirs = Array.isArray(src.dirs) ? src.dirs.filter((d) => typeof d === 'string' && fs.existsSync(d)) : [];
    const snapFile = path.join(catalogDir, 'source.json');
    if (fs.existsSync(snapFile)) {
      try {
        const snap = readJson(snapFile, null);
        const list = Array.isArray(snap) ? snap : Array.isArray(snap?.skills) ? snap.skills : [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const slug = String(item.id ?? item.name ?? '').trim();
          if (!slug) continue;
          if (typeof item.path === 'string' && fs.existsSync(item.path)) {
            try {
              records.push({ slug, path: item.path, text: fs.readFileSync(item.path, 'utf8'), trusted: true, source: catalogName });
              continue;
            } catch {}
          }
          const fm = ['---', 'name: ' + JSON.stringify(slug), 'description: ' + JSON.stringify(String(item.description ?? ''))];
          if (Array.isArray(item.composes) && item.composes.length) {
            fm.push('composes:');
            for (const c of item.composes) {
              if (typeof c === 'string') fm.push('  - ' + JSON.stringify(c));
              else if (c && typeof c === 'object' && typeof c.skill === 'string') {
                fm.push('  - skill: ' + JSON.stringify(c.skill));
                if (c.mode) fm.push('    mode: ' + JSON.stringify(c.mode));
                if (Array.isArray(c.sections) && c.sections.length) fm.push('    sections: [' + c.sections.map((s) => JSON.stringify(s)).join(', ') + ']');
                if (c.role) fm.push('    role: ' + JSON.stringify(c.role));
              }
            }
          }
          fm.push('---', '', String(item.body ?? ''));
          records.push({ slug, path: item.path ?? slug, text: fm.join('\n'), trusted: true, source: catalogName });
        }
      } catch {}
    }
    if (dirs.length) {
      const seen = new Set(records.map((r) => r.slug));
      for (const r of loadSkillsFromDirs(dirs, { sourceLabel: catalogName })) {
        if (!seen.has(r.slug)) { seen.add(r.slug); records.push(r); }
      }
    }
    return { records, skillDirs: dirs };
  }
  throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Catalog "' + catalogName + '" uses bundled source metadata without disk SKILL.md folders.', {
    side: 'none',
    recovery: READ_ONLY_RECOVERY,
    fix: 'Use gskills skills resolve --text "<query>" --catalog ' + catalogName + ', or pass --dir <skills-folder>.',
    context: { catalog: catalogName, source_kind: src.kind },
  });
}

function receiptSourceDeclaresComposes(receipt, catalogDir, catalogName, preloadedRecords = null) {
  if (Array.isArray(preloadedRecords)) {
    return preloadedRecords.some((r) => parseSkillComposeMeta(r.text, { slug: r.slug }).composes.length > 0);
  }
  try {
    const { records } = loadRecordsFromCatalogReceipt(receipt, catalogDir, catalogName);
    return records.some((r) => parseSkillComposeMeta(r.text, { slug: r.slug }).composes.length > 0);
  } catch {
    return false;
  }
}

function inspectLegacyCatalogReceipts(paths, state, requestedCatalog, env, preloadedByCatalog = null) {
  const warnings = [];
  if (!state) return { warnings, catalogs: [], runtime: null };
  const runtime = resolverRuntime(paths, state, env);
  const stateRoot = runtime.paths.stateRoot;
  let catalogs = [];
  try {
    catalogs = listCatalogs(stateRoot);
  } catch {
    catalogs = [];
  }
  const indexRoot = path.join(stateRoot, 'skill-index');
  const targetCatalogs = requestedCatalog ? [requestedCatalog] : catalogs;

  for (const name of targetCatalogs) {
    if (!SAFE_CATALOG_RE.test(name) || name.includes('..')) continue;
    const catDir = path.join(indexRoot, name);
    const receiptPath = path.join(catDir, 'receipt.json');
    if (!fs.existsSync(receiptPath)) continue;
    try {
      const receipt = readJson(receiptPath, null);
      if (receipt?.catalog) {
        const diag = diagnoseLegacyComposeIndex(receipt, runtime.rebuildCommandPrefix);
        if (diag) {
          const preloaded = preloadedByCatalog ? preloadedByCatalog.get(name) ?? null : null;
          if (receiptSourceDeclaresComposes(receipt, catDir, name, preloaded)) {
            warnings.push(diag);
          }
        }
      }
    } catch {}
  }
  return { warnings, catalogs, runtime };
}

function loadInspectionContext(opts, { paths, appDir, env }) {
  if (opts.catalog && opts.dirs.length > 0) {
    throw new GskillsError('GSKILLS_USAGE', '--catalog and --dir cannot be combined for slug/tree inspection.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: 'Pass either --catalog <name> or --dir <skills-folder>.',
    });
  }
  const state = readStateSafe(paths);
  const runtime = state ? resolverRuntime(paths, state, env) : null;
  let catalogs = [];
  if (runtime) {
    try { catalogs = listCatalogs(runtime.paths.stateRoot); } catch { catalogs = []; }
  }

  let skillDirs = [];
  let records = [];
  let ephemeralView = false;
  const preloadedByCatalog = new Map();

  if (opts.dirs.length > 0) {
    for (const d of opts.dirs) {
      if (!fs.existsSync(d)) {
        throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Skill folder not found: ' + d, {
          side: 'none',
          recovery: READ_ONLY_RECOVERY,
          fix: 'Pass an existing skills directory to --dir.',
        });
      }
      skillDirs.push(d);
    }
    records = loadSkillsFromDirs(skillDirs, { rootDir: opts.dirs.length === 1 ? opts.dirs[0] : paths.gskills });
    ephemeralView = true;
  } else if (opts.catalog) {
    if (!runtime || !SAFE_CATALOG_RE.test(opts.catalog) || opts.catalog.includes('..')) {
      throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Catalog "' + opts.catalog + '" was not found.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: 'Check available catalogs or pass --dir <skills-folder>.',
        context: { catalog: opts.catalog },
      });
    }
    const catDir = path.join(runtime.paths.stateRoot, 'skill-index', opts.catalog);
    const receiptPath = path.join(catDir, 'receipt.json');
    if (!fs.existsSync(receiptPath)) {
      throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Catalog "' + opts.catalog + '" was not found.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: 'Run gskills skills index build --catalog ' + opts.catalog + ', or pass --dir <skills-folder>.',
        context: { catalog: opts.catalog },
      });
    }
    const receipt = readJson(receiptPath, null);
    const loaded = loadRecordsFromCatalogReceipt(receipt, catDir, opts.catalog);
    records = loaded.records;
    skillDirs = loaded.skillDirs;
    preloadedByCatalog.set(opts.catalog, records);
    ephemeralView = false;
  } else {
    if (fs.existsSync(paths.skills)) skillDirs.push(paths.skills);
    if (!skillDirs.length) {
      throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'No installed skills folder was found at ' + paths.skills + '.', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: 'Install gskills first, or pass --dir <skills-folder> to inspect a local directory.',
      });
    }
    records = loadSkillsFromDirs(skillDirs, { rootDir: paths.gskills });
    ephemeralView = catalogs.length === 0;
  }

  const { warnings: legacyWarnings } = opts.dirs.length > 0
    ? { warnings: [] }
    : inspectLegacyCatalogReceipts(paths, state, opts.catalog, env, preloadedByCatalog);
  const effectiveHarness = opts.harness ?? Object.keys(state?.harnesses ?? {})[0] ?? 'codex';
  const limits = readComposeLimitsForInspect(paths, state, effectiveHarness);

  const srcDir = appDir ?? paths.app;
  let sets = null;
  let brainModes = null;
  if (opts.dirs.length === 0 && srcDir) {
    if (fs.existsSync(path.join(srcDir, 'sets.json'))) {
      try { sets = loadSets(srcDir); } catch {}
    }
    if (fs.existsSync(path.join(srcDir, 'brain-modes.json'))) {
      try { brainModes = readJson(path.join(srcDir, 'brain-modes.json'), null)?.skills ?? null; } catch {}
    }
  }

  const validation = validateComposeGraph(records, {
    aliasMode: 'warn',
    checkDuplication: false,
    limits: {
      maxDepth: limits.disabled ? DEFAULT_COMPOSE_LIMITS.maxDepth : limits.maxDepth,
      maxChildren: limits.maxChildren,
      tokenBudget: limits.tokenBudget,
    },
  });

  return {
    state,
    runtime,
    catalogs,
    skillDirs,
    ephemeralView,
    effectiveHarness,
    limits,
    sets,
    brainModes,
    records,
    validation,
    legacyWarnings,
  };
}

function summarizeSkillDag(slug, ctx) {
  const { validation, limits, legacyWarnings, ephemeralView } = ctx;
  const bound = resolveTargetSlug(slug, validation.skills);
  if (!bound.ok) {
    throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Skill "' + slug + '" was not found in the inspected skills.', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: 'Run gskills skills tree to see available skills, or pass --dir <skills-folder>.',
      context: { skill: slug },
    });
  }
  const resolvedSlug = bound.resolvedSlug;
  const node = bound.target;
  const graph = validation.graphs[resolvedSlug];
  const descBySlug = new Map(graph.descendants.map((d) => [d.slug, d]));

  const relatedSlugs = new Set([resolvedSlug, ...graph.descendants.map((d) => d.slug)]);
  const skillFindings = validation.findings.filter((f) => relatedSlugs.has(f.skill));

  const missing = [];
  const blocked = [];
  const isSourceRequired = (src) => src === resolvedSlug || descBySlug.get(src)?.effectiveMode === 'required';
  const edges = graph.edges.map((e) => {
    const targetDesc = e.to ? descBySlug.get(e.to) : null;
    const effectiveMode = targetDesc
      ? targetDesc.effectiveMode
      : isSourceRequired(e.from) && e.mode === 'required'
        ? 'required'
        : 'optional';
    const edgeOut = {
      from: e.from,
      to: e.to,
      raw: e.raw,
      mode: e.mode,
      effective_mode: effectiveMode,
      depth: targetDesc ? targetDesc.depth : null,
      sections: e.sections,
      ...(e.role ? { role: e.role } : {}),
      status: e.status,
    };
    if (e.status === 'missing') {
      const fix = composeFixFor('compose_missing', e.raw);
      edgeOut.reason = 'compose_missing';
      edgeOut.fix = fix;
      missing.push({ from: e.from, child: e.raw, mode: e.mode, effective_mode: effectiveMode, reason: 'compose_missing', fix });
    } else if (e.status === 'deprecated') {
      const targetNode = validation.skills.get(e.to);
      const fix = composeFixFor('compose_deprecated', e.to, targetNode?.replacedBy ?? undefined);
      edgeOut.reason = 'compose_deprecated';
      edgeOut.fix = fix;
      blocked.push({ from: e.from, child: e.to, mode: e.mode, effective_mode: effectiveMode, code: 'composes/deprecated', reason: 'compose_deprecated', fix });
    }
    return edgeOut;
  });

  for (const f of skillFindings) {
    if (f.code === 'composes/dangling' || f.code === 'composes/deprecated') continue;
    if (f.severity === 'error') {
      const targetDesc = f.child ? descBySlug.get(f.child) : null;
      const effMode = targetDesc ? targetDesc.effectiveMode : (isSourceRequired(f.skill) ? 'required' : 'optional');
      blocked.push({
        from: f.skill,
        child: f.child ?? f.skill,
        effective_mode: effMode,
        code: f.code,
        reason: f.code,
        message: f.message,
        fix: f.fix,
      });
    }
  }

  const diagnostics = [
    ...skillFindings.map((f) => ({
      code: f.code,
      severity: f.severity,
      skill: f.skill,
      ...(f.child ? { child: f.child } : {}),
      message: f.message,
      fix: f.fix,
    })),
    ...legacyWarnings.map((w) => ({
      code: w.code,
      severity: 'warning',
      catalog: w.catalog,
      message: 'Catalog "' + w.catalog + '" was built without composition metadata.',
      fix: w.fix,
    })),
    ...(limits.invalid ? [{
      code: 'compose_config_invalid',
      severity: 'warning',
      message: limits.invalid,
      fix: composeFixFor('compose_config_invalid'),
    }] : []),
  ];

  const hasReqMissing = missing.some((m) => m.effective_mode === 'required');
  const hasOptMissing = missing.some((m) => m.effective_mode === 'optional');
  const hasPermBlocked = blocked.some((b) =>
    b.effective_mode === 'required' &&
    ['composes/deprecated', 'composes/schema', 'composes/duplicate', 'composes/audience-closure', 'composes/trust-boundary', 'composes/section-missing', 'composes/set-closure', 'composes/brain-mode-closure'].includes(b.code),
  );
  const hasDeferred = blocked.some((b) => b.effective_mode === 'required' && ['composes/depth', 'composes/children', 'composes/tokens'].includes(b.code));

  let status = 'runnable';
  if (limits.disabled) status = 'disabled';
  else if (hasReqMissing || hasPermBlocked) status = 'incomplete_required';
  else if (hasDeferred) status = 'deferred';
  else if (hasOptMissing) status = 'optional_omitted';

  return {
    skill: resolvedSlug,
    path: node.path,
    status,
    ephemeral_view: ephemeralView,
    own_tokens: graph.ownTokens,
    required_closure_tokens: graph.requiredClosureTokens,
    total_closure_tokens: graph.totalClosureTokens,
    token_budget: graph.tokenBudget,
    within_budget: graph.requiredClosureTokens <= graph.tokenBudget,
    limits: {
      max_depth: limits.maxDepth,
      max_children: limits.maxChildren,
      token_budget: limits.tokenBudget,
      disabled: limits.disabled,
    },
    edges,
    resolved: graph.descendants.map((d) => ({
      slug: d.slug,
      depth: d.depth,
      effective_mode: d.effectiveMode,
      sections: d.sections,
      tokens: d.tokens,
      deprecated: d.deprecated,
      owner_only: d.ownerOnly,
      ...(d.set ? { set: d.set } : {}),
      ...(d.brainMode ? { brain_mode: d.brainMode } : {}),
    })),
    missing,
    blocked,
    cycles: graph.cycles,
    diagnostics,
    legacy_warnings: legacyWarnings,
  };
}

function buildTreeNode(slug, ctx, ancestorPath = new Set(), depth = 0) {
  const { validation, limits } = ctx;
  const node = validation.skills.get(slug);
  const graph = validation.graphs[slug];
  const nextAncestors = new Set([...ancestorPath, slug]);
  const children = [];

  if (node) {
    for (const entry of node.composes) {
      const bound = resolveTargetSlug(entry.skill, validation.skills);
      if (!bound.ok) {
        children.push({
          slug: entry.skill,
          mode: entry.mode,
          sections: entry.sections ?? [],
          ...(entry.role ? { role: entry.role } : {}),
          status: 'missing',
          fix: composeFixFor('compose_missing', entry.skill),
          children: [],
        });
        continue;
      }
      const childSlug = bound.resolvedSlug;
      const childNode = bound.target;
      if (nextAncestors.has(childSlug)) {
        children.push({
          slug: childSlug,
          mode: entry.mode,
          sections: entry.sections ?? [],
          ...(entry.role ? { role: entry.role } : {}),
          tokens: childNode.bodyTokens,
          status: 'cycle',
          fix: composeFixFor('compose_cycle_broken'),
          children: [],
        });
        continue;
      }
      const nextDepth = depth + 1;
      const status = childNode.deprecated
        ? 'deprecated'
        : nextDepth > limits.maxDepth && !limits.disabled
          ? 'depth_capped'
          : 'resolved';
      const sub = buildTreeNode(childSlug, ctx, nextAncestors, nextDepth);
      children.push({
        slug: childSlug,
        mode: entry.mode,
        sections: entry.sections ?? [],
        ...(entry.role ? { role: entry.role } : {}),
        tokens: childNode.bodyTokens,
        status,
        children: sub.children,
      });
    }
  }

  return {
    slug,
    tokens: node?.bodyTokens ?? 0,
    required_closure_tokens: graph?.requiredClosureTokens ?? (node?.bodyTokens ?? 0),
    children,
  };
}

function renderTreeLines(treeNode, prefix = '', isRoot = true) {
  const lines = [];
  if (isRoot) {
    lines.push(treeNode.slug + ' (~' + treeNode.tokens + ' tok)');
  }
  const kids = treeNode.children ?? [];
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i];
    const last = i === kids.length - 1;
    const branch = last ? '└── ' : '├── ';
    const tags = ['[' + child.mode + ']'];
    if (child.sections?.length) tags.push('sections: ' + child.sections.join(', '));
    if (typeof child.tokens === 'number') tags.push('~' + child.tokens + ' tok');
    if (child.status && child.status !== 'resolved') tags.push('[' + child.status.replace('_', '-') + ']');
    lines.push(prefix + branch + child.slug + ' ' + tags.join(' '));
    if (child.children?.length) {
      lines.push(...renderTreeLines(child, prefix + (last ? '    ' : '│   '), false));
    }
  }
  return lines;
}

async function runPromptResolve(opts, { paths, appDir, env, json, log }) {
  const state = readStateSafe(paths);
  const { warnings: legacyWarnings, catalogs, runtime: existingRuntime } = opts.dirs.length > 0
    ? { warnings: [], catalogs: [], runtime: state ? resolverRuntime(paths, state, env) : null }
    : inspectLegacyCatalogReceipts(paths, state, opts.catalog, env);

  const readOnlyEnv = {
    ...stripProviderKeyEnvs(env),
    GSKILLS_SKILLS_NO_AUTOREBUILD: '1',
    GBRAIN_SKILLS_NO_AUTOREBUILD: '1',
  };

  let tempRoot = null;
  try {
    let runtime = existingRuntime;
    let catalogName = opts.catalog;
    let harness = opts.harness;
    let ephemeralView = false;

    const useEphemeral = opts.dirs.length > 0 || (!catalogName && catalogs.length === 0);
    if (useEphemeral) {
      const dirs = opts.dirs.length > 0 ? opts.dirs : (fs.existsSync(paths.skills) ? [paths.skills] : []);
      if (!dirs.length) {
        throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'No skills directory found to resolve against.', {
          side: 'none',
          recovery: READ_ONLY_RECOVERY,
          fix: 'Install gskills first, or pass --dir <skills-folder>.',
        });
      }
      for (const d of dirs) {
        if (!fs.existsSync(d)) {
          throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'Skill folder not found: ' + d, {
            side: 'none',
            recovery: READ_ONLY_RECOVERY,
            fix: 'Pass an existing skills directory to --dir.',
          });
        }
      }
      ephemeralView = true;
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-resolve-view-'));
      catalogName = 'ephemeral-local';
      harness = harness ?? 'codex';
      runtime = {
        hostId: 'gskills',
        hostVersion: state?.gskills_version ?? '0.0.0',
        rebuildCommandPrefix: ['gskills'],
        allowedRebuildPrefixes: ['gskills'],
        paths: {
          stateRoot: tempRoot,
          configFile: path.join(tempRoot, 'config.json'),
          skillIndexDir: path.join(tempRoot, 'skill-index'),
        },
      };
      // Write a sanitized offline config carrying compose_* settings while forcing
      // embedding_disabled: true and router: false so buildSkillIndex never sends local
      // skill bodies to an embedding provider.
      const srcConfig = path.join(state?.resolver_state_root ?? paths.gskills, 'config.json');
      writeOfflineMirrorConfig(srcConfig, runtime.paths.configFile);
      await buildSkillIndex({ catalog: catalogName, harness, dirs }, { runtime, env: readOnlyEnv });
    } else {
      if (!runtime) {
        throw new GskillsError('GSKILLS_COMPOSE_NOT_FOUND', 'gskills is not installed in ' + paths.gskills + '.', {
          side: 'none',
          recovery: READ_ONLY_RECOVERY,
          fix: 'Run install.mjs first, or pass --dir <skills-folder> to inspect a local directory.',
        });
      }
      if (!catalogName) catalogName = catalogs[0] ?? null;
      if (!harness) {
        const matched = Object.keys(state?.harnesses ?? {}).find((h) => state.harnesses[h]?.catalog === catalogName);
        harness = matched ?? (catalogName === 'claude-code-plugins' ? 'claude-code' : catalogName === 'hermes-user' ? 'hermes' : 'codex');
      }
      // Run resolveSkills against a scratch read-only mirror of the selected catalog
      // so turnStaleness (stat-check) or receipt backfill can never write into ~/.gskills/skill-index/.
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-resolve-ro-'));
      const srcRoot = runtime.paths.stateRoot;
      const srcConfig = runtime.paths.configFile;
      const mirrorConfig = path.join(tempRoot, 'config.json');
      writeOfflineMirrorConfig(srcConfig, mirrorConfig);
      if (catalogName && SAFE_CATALOG_RE.test(catalogName) && !catalogName.includes('..')) {
        const srcCatDir = path.join(srcRoot, 'skill-index', catalogName);
        if (fs.existsSync(srcCatDir) && fs.statSync(srcCatDir).isDirectory()) {
          const dstCatDir = path.join(tempRoot, 'skill-index', catalogName);
          fs.mkdirSync(dstCatDir, { recursive: true });
          for (const ent of fs.readdirSync(srcCatDir, { withFileTypes: true })) {
            if (!ent.isFile() || ent.name === 'lock') continue;
            fs.copyFileSync(path.join(srcCatDir, ent.name), path.join(dstCatDir, ent.name));
          }
        }
      }
      runtime = {
        ...runtime,
        paths: {
          ...runtime.paths,
          stateRoot: tempRoot,
          configFile: mirrorConfig,
        },
      };
    }

    const turnInput = {
      message: opts.text,
      harness,
      ...(opts.topGate !== null ? { top_gate: opts.topGate } : {}),
    };
    const res = await resolveSkills(turnInput, {
      runtime,
      catalogs: catalogName ? [catalogName] : undefined,
      offline: true,
      explainTarget: opts.explainTarget ?? undefined,
      env: readOnlyEnv,
    });
    const out = res.output;
    const explain = res.explain ?? null;
    const payload = {
      mode: 'prompt',
      catalog: catalogName,
      harness,
      ephemeral_view: ephemeralView,
      query: opts.text,
      block: out.block,
      block_reason: out.block_reason ?? null,
      suggestions: out.suggestions,
      compose: out.compose ?? null,
      explain,
      legacy_warnings: legacyWarnings,
    };

    if (json) {
      log(JSON.stringify(payload));
      return 0;
    }

    log('Resolve (' + catalogName + ', ' + harness + (ephemeralView ? ', ephemeral local view' : '') + '):');
    if (out.suggestions.length === 0) {
      log('  No skills matched' + (out.block_reason ? ' (' + out.block_reason + ')' : '') + '.');
    } else {
      for (const s of out.suggestions) {
        const roleTag = s.match_strength === 'composed'
          ? ' [composed ' + (s.compose_mode ?? 'required') + ' for ' + (s.composed_for ?? []).join(', ') + ']'
          : ' [' + s.match_strength + ', score ' + Number(s.score ?? 0).toFixed(2) + ']';
        log('  - ' + s.id + roleTag + (s.sections?.length ? ' sections: ' + s.sections.join(', ') : '') + (s.path ? ' -> ' + s.path : ''));
      }
    }
    if (out.compose?.groups?.length) {
      for (const g of out.compose.groups) {
        log('  group ' + g.primary + ': ' + g.status + ' (required: ' + (g.required_children?.length ?? 0) + ', optional: ' + (g.optional_children?.length ?? 0) + ')');
      }
    }
    for (const d of out.compose?.diagnostics ?? []) {
      log('  diagnostic (' + d.code + '): ' + (d.target ? d.target + ' — ' : '') + d.fix);
    }
    if (explain) {
      log('  explain ' + (opts.explainTarget ?? '') + ': ' + JSON.stringify(explain));
    }
    for (const w of legacyWarnings) {
      log('  warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
    }
    return 0;
  } catch (err) {
    throw mapResolverErrorToReadOnlyCliError(err, { command: 'skills resolve', catalog: opts.catalog });
  } finally {
    if (tempRoot) {
      try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
    }
  }
}

export async function skillsResolveCommand(args, { paths, appDir, env, json, log }) {
  try {
    const opts = parseInspectArgs(args, { allowText: true, usage: SKILLS_RESOLVE_USAGE });
    if (opts.help) { log(SKILLS_RESOLVE_USAGE); return 0; }
    if (opts.text !== null) {
      return await runPromptResolve(opts, { paths, appDir, env, json, log });
    }
    if (!opts.positional) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills skills resolve requires a skill slug or --text "<query>".', {
        side: 'none',
        recovery: READ_ONLY_RECOVERY,
        fix: SKILLS_RESOLVE_USAGE,
      });
    }
    const ctx = loadInspectionContext(opts, { paths, appDir, env });
    const summary = summarizeSkillDag(opts.positional, ctx);
    const payload = { mode: 'skill', ...summary };
    if (json) {
      log(JSON.stringify(payload));
      return 0;
    }
    log('Skill: ' + summary.skill + ' (' + summary.status + (summary.ephemeral_view ? ', ephemeral local view' : '') + ')');
    log('  Token budget: ' + summary.required_closure_tokens + ' / ' + summary.token_budget + ' required tok (own: ' + summary.own_tokens + ' tok; total incl. optional: ' + summary.total_closure_tokens + ' tok)');
    if (summary.resolved.length === 0 && summary.missing.length === 0) {
      log('  Dependencies: none');
    } else {
      log('  Resolved dependencies (' + summary.resolved.length + '):');
      for (const d of summary.resolved) {
        const parts = ['[' + d.effective_mode + ']', 'depth ' + d.depth, '~' + d.tokens + ' tok'];
        if (d.sections.length) parts.push('sections: ' + d.sections.join(', '));
        if (d.deprecated) parts.push('[deprecated]');
        log('    - ' + d.slug + ' ' + parts.join(' '));
      }
    }
    for (const m of summary.missing) {
      log('  Missing (' + m.mode + '): ' + m.from + ' -> ' + m.child + ' | fix: ' + m.fix);
    }
    for (const b of summary.blocked) {
      log('  Blocked (' + b.code + '): ' + b.from + ' -> ' + b.child + ' | fix: ' + b.fix);
    }
    for (const w of summary.legacy_warnings) {
      log('  Warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
    }
    return 0;
  } catch (err) {
    throw mapResolverErrorToReadOnlyCliError(err, { command: 'skills resolve' });
  }
}

export async function skillsTreeCommand(args, { paths, appDir, env, json, log }) {
  try {
    const opts = parseInspectArgs(args, { allowText: false, usage: SKILLS_TREE_USAGE });
    if (opts.help) { log(SKILLS_TREE_USAGE); return 0; }
    const ctx = loadInspectionContext(opts, { paths, appDir, env });

    if (opts.positional) {
      const summary = summarizeSkillDag(opts.positional, ctx);
      const tree = buildTreeNode(summary.skill, ctx);
      const payload = { mode: 'tree', ...summary, tree };
      if (json) {
        log(JSON.stringify(payload));
        return 0;
      }
      for (const line of renderTreeLines(tree)) log(line);
      log('Status: ' + summary.status + ' | required tokens: ' + summary.required_closure_tokens + ' / ' + summary.token_budget + ' (total: ' + summary.total_closure_tokens + ' tok)' + (summary.ephemeral_view ? ' [ephemeral local view]' : ''));
      for (const m of summary.missing) log('  missing (' + m.mode + '): ' + m.from + ' -> ' + m.child + ' | fix: ' + m.fix);
      for (const b of summary.blocked) log('  blocked (' + b.code + '): ' + b.from + ' -> ' + b.child + ' | fix: ' + b.fix);
      for (const w of summary.legacy_warnings) log('  warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
      return 0;
    }

    const sortedSlugs = [...ctx.validation.skills.keys()].sort();
    const parents = sortedSlugs.filter((s) => {
      const n = ctx.validation.skills.get(s);
      return n.composes.length > 0 || n.hasComposes || n.hasUses;
    });
    const composedTargets = new Set();
    const roots = parents.map((slug) => {
      const summary = summarizeSkillDag(slug, ctx);
      for (const d of summary.resolved) composedTargets.add(d.slug);
      return { ...summary, tree: buildTreeNode(slug, ctx) };
    });

    const payload = {
      mode: 'forest',
      ephemeral_view: ctx.ephemeralView,
      total_skills: sortedSlugs.length,
      composable_parents: roots.length,
      composed_targets: composedTargets.size,
      issues_count: ctx.validation.findings.length,
      roots,
      legacy_warnings: ctx.legacyWarnings,
      diagnostics: ctx.validation.findings.map((f) => ({
        code: f.code,
        severity: f.severity,
        skill: f.skill,
        ...(f.child ? { child: f.child } : {}),
        message: f.message,
        fix: f.fix,
      })),
    };

    if (json) {
      log(JSON.stringify(payload));
      return 0;
    }

    if (roots.length === 0) {
      log('No composable skills found (' + sortedSlugs.length + ' skills inspected' + (ctx.ephemeralView ? ', ephemeral local view' : '') + ').');
    } else {
      for (const r of roots) {
        for (const line of renderTreeLines(r.tree)) log(line);
        log('  [' + r.status + '] required tokens: ' + r.required_closure_tokens + ' / ' + r.token_budget);
      }
      log('Summary: ' + roots.length + ' composable parent(s), ' + composedTargets.size + ' target(s), ' + sortedSlugs.length + ' total skill(s)' + (ctx.validation.findings.length ? ', ' + ctx.validation.findings.length + ' issue(s)' : '') + '.');
    }
    for (const w of ctx.legacyWarnings) {
      log('Warning (' + w.code + '): catalog "' + w.catalog + '" predates composition metadata. Fix: ' + w.fix);
    }
    return 0;
  } catch (err) {
    throw mapResolverErrorToReadOnlyCliError(err, { command: 'skills tree' });
  }
}
