// Strictly write-free 3-root divergence inspection for `gskills reconcile status`.
// Reads Root 1 ($GSKILLS_HOME/workshop), Root 2 ($GSKILLS_HOME/skills + external
// host/workspace skill directories), and Root 3 ($GSKILLS_HOME/app/skills) via
// merge-core.mjs classifyCopies() without writing any files, locks, or traces.
// Preserves OpenClaw's never-write-inside-OpenClaw guarantee (zero touch to
// openclaw.json or Level-1 sync soak timers).
import fs from 'node:fs';
import path from 'node:path';
import { loadRedactionTerms, redactionTermsPath, scrubText } from '../outbound-firewall.mjs';
import { GskillsError } from './errors.mjs';
import { homeCommand } from './main.mjs';
import { classifyCopies, COPY_STATES, loadLockedUpstreamSkills, validSkillName } from './merge-core.mjs';
import { readSyncState } from './sync-state.mjs';
import { gskillsPaths, shellQuote } from './util.mjs';

export const RECONCILE_STATUS_SCHEMA = 1;

function realPathSafe(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readJsonReadOnly(filePath) {
  try {
    const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function listSkillSlugsInDir(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!validSkillName(e.name)) continue;
    const full = path.join(dir, e.name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isDirectory()) continue;
    const sm = fs.lstatSync(path.join(full, 'SKILL.md'), { throwIfNoEntry: false });
    if (sm && !sm.isSymbolicLink() && sm.isFile()) out.push(e.name);
  }
  return out.sort();
}

// Strictly read-only discovery of external skill roots (harness folders,
// configured discovery_roots, workspace skill folders, and recorded OpenClaw
// host-roots.json entries). Never creates directories, never touches
// openclaw.json, and never treats $GSKILLS_HOME/skills or app/skills as external.
export function collectExternalRootsReadOnly(paths, env = process.env, { extraRoots = [], cwd = null, state = null } = {}) {
  const roots = [];
  const seenReal = new Set();
  const internalReal = [
    paths.skills,
    paths.app,
    path.join(paths.app, 'skills'),
    path.join(paths.gskills, 'workshop'),
    paths.mine,
    paths.held,
    paths.plugins,
    paths.marketplace,
  ]
    .filter(Boolean)
    .map(realPathSafe);

  const addRoot = (rawDir, kind, { label = null, openclaw = false } = {}) => {
    if (!rawDir || typeof rawDir !== 'string' || !rawDir.trim()) return;
    const abs = path.resolve(rawDir.trim());
    let st;
    try { st = fs.statSync(abs); } catch { return; }
    if (!st.isDirectory()) return;
    const real = realPathSafe(abs);
    if (internalReal.some((f) => real === f || isWithin(realPathSafe(paths.mine), real) || isWithin(realPathSafe(paths.app), real))) {
      return;
    }
    if (real === realPathSafe(paths.gskills)) return;
    if (seenReal.has(real)) return;
    seenReal.add(real);
    roots.push({ dir: abs, real, kind, label: label ?? kind, openclaw: Boolean(openclaw || kind === 'openclaw') });
  };

  for (const d of extraRoots ?? []) addRoot(d, 'explicit');

  const syncState = readSyncState(paths, env);
  for (const d of syncState?.config?.discovery_roots ?? []) addRoot(d, 'discovery');

  if (env?.GSKILLS_DISCOVERY_ROOTS) {
    for (const d of String(env.GSKILLS_DISCOVERY_ROOTS).split(path.delimiter)) {
      if (d.trim()) addRoot(d.trim(), 'discovery');
    }
  }

  // Known harness user skill directories (only real non-internal copies).
  addRoot(path.join(paths.claude, 'skills'), 'claude-code');
  addRoot(path.join(paths.codex, 'skills'), 'codex');
  addRoot(path.join(paths.home, '.agents', 'skills'), 'agents');
  addRoot(paths.hermesSkills, 'hermes');
  addRoot(paths.grokSkills, 'grok');
  addRoot(paths.museSkills, 'muse');
  addRoot(paths.geminiSkills, 'gemini');
  addRoot(paths.piSkills, 'pi');

  // Optional workspace-local skill folders if cwd is provided.
  if (cwd) {
    const base = path.resolve(cwd);
    addRoot(path.join(base, '.claude', 'skills'), 'workspace');
    addRoot(path.join(base, '.codex', 'skills'), 'workspace');
    addRoot(path.join(base, '.agents', 'skills'), 'workspace');
  }

  // Recorded OpenClaw host roots (read-only snapshot only; never mutates OpenClaw).
  const hostRootsDoc = readJsonReadOnly(path.join(paths.gskills, 'private', 'host-roots.json'));
  const hostEntries = Array.isArray(hostRootsDoc?.roots) ? hostRootsDoc.roots : [];
  for (const entry of hostEntries) {
    const dir = entry?.path ?? entry?.dir;
    if (typeof dir === 'string' && dir.trim()) {
      addRoot(dir, 'openclaw', { label: entry?.label ?? 'openclaw', openclaw: true });
    }
  }

  // Respect state?.harnesses?.openclaw recorded workspace/managed dirs if any (read-only).
  const ocExtra = state?.harnesses?.openclaw?.extra_dirs;
  if (Array.isArray(ocExtra)) {
    for (const dir of ocExtra) {
      if (typeof dir === 'string' && dir.trim()) addRoot(dir, 'openclaw', { label: 'openclaw-extra', openclaw: true });
    }
  }

  return roots;
}

// Strictly write-free divergence scan across Root 1, Root 2, and Root 3.
export function reconcileStatus({
  paths = null,
  env = process.env,
  slug = null,
  extraRoots = [],
  cwd = null,
  includeClean = false,
  lockedSkillsFile = null,
  repoRoot = null,
  git = undefined,
} = {}) {
  const p = paths ?? gskillsPaths(env);
  if (slug !== null && slug !== undefined && !validSkillName(slug)) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid skill name "' + String(slug) + '" (expected lowercase kebab-case slug).', {
      fix: homeCommand(p, env, 'reconcile status'),
    });
  }

  const state = readJsonReadOnly(p.state);
  const manifest = readJsonReadOnly(p.manifest) ?? readJsonReadOnly(path.join(p.app, 'gskills-manifest.json'));
  const lockedRes = loadLockedUpstreamSkills({ gskills: p.gskills, lockedSkillsFile, repoRoot });
  if (!lockedRes.ok) {
    throw new GskillsError('GSKILLS_RECONCILE_UNEXPECTED', lockedRes.error, {
      fix: 'Fix or remove the invalid locked-upstream-skills.json registry, then retry.',
    });
  }

  const externalRoots = collectExternalRootsReadOnly(p, env, { extraRoots, cwd, state });
  const externalBySlug = new Map();
  const primaryReal = realPathSafe(p.skills);
  const appSkillsReal = realPathSafe(path.join(p.app, 'skills'));
  const workshopReal = realPathSafe(path.join(p.gskills, 'workshop'));

  for (const root of externalRoots) {
    let entries;
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!validSkillName(e.name)) continue;
      if (slug && e.name !== slug) continue;
      const full = path.join(root.dir, e.name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isDirectory()) continue;
      const resolved = realPathSafe(full);
      // Skip managed symlinks pointing straight at $GSKILLS_HOME/skills/<slug>,
      // $GSKILLS_HOME/app/skills/<slug>, or $GSKILLS_HOME/workshop/<slug>.
      if (
        isWithin(primaryReal, resolved) ||
        isWithin(appSkillsReal, resolved) ||
        isWithin(workshopReal, resolved)
      ) {
        continue;
      }
      const sm = fs.lstatSync(path.join(resolved, 'SKILL.md'), { throwIfNoEntry: false });
      if (!sm || sm.isSymbolicLink() || !sm.isFile()) continue;
      if (!externalBySlug.has(e.name)) externalBySlug.set(e.name, []);
      externalBySlug.get(e.name).push({
        dir: full,
        root: root.dir,
        kind: root.kind,
        label: root.label,
        openclaw: root.openclaw,
      });
    }
  }

  const slugSet = new Set();
  if (slug) {
    slugSet.add(slug);
  } else {
    for (const s of listSkillSlugsInDir(p.skills)) slugSet.add(s);
    for (const s of listSkillSlugsInDir(path.join(p.gskills, 'workshop'))) slugSet.add(s);
    for (const s of externalBySlug.keys()) slugSet.add(s);
  }

  const counts = {
    total_skills: slugSet.size,
    total_copies: 0,
    clean: 0,
    identical_shadow: 0,
    local_ahead: 0,
    upstream_ahead: 0,
    diverged: 0,
    local_only: 0,
    locked_upstream: 0,
  };

  const skills = [];
  const proposable = [];
  const openclawNotices = [];

  for (const name of [...slugSet].sort()) {
    const cls = classifyCopies(name, {
      gskills: p.gskills,
      git,
      externalCopies: externalBySlug.get(name) ?? [],
      state,
      manifest,
      lockedSkills: lockedRes.skills,
      repoRoot,
    });
    if (!cls.ok) {
      throw new GskillsError('GSKILLS_RECONCILE_UNEXPECTED', cls.error);
    }

    counts.total_copies += cls.copies.length;
    for (const k of [...COPY_STATES, 'clean']) {
      counts[k] += cls.counts[k] ?? 0;
    }

    for (const c of cls.copies) {
      if (c.proposable) {
        const proposeTarget = c.resolved_dir ?? c.dir;
        const fromArg = c.root_tier === 'root2_installed'
          ? ''
          : (c.root_tier === 'root1_workshop' ? ' --from workshop' : ' --from ' + shellQuote(proposeTarget));
        proposable.push({
          skill: name,
          root_tier: c.root_tier,
          root_kind: c.root_kind,
          dir: c.dir,
          resolved_dir: proposeTarget,
          state: c.state,
          suggested_command: homeCommand(p, env, 'propose ' + name + fromArg),
        });
      }
      if (c.is_openclaw) {
        openclawNotices.push({
          skill: name,
          dir: c.dir,
          state: c.state,
          note: 'OpenClaw host root is read-only; gskills never writes inside OpenClaw directories or touches soak timers/openclaw.json.',
        });
      }
    }

    const hasActionable = cls.copies.some((c) => c.state !== 'clean');
    if (includeClean || Boolean(slug) || hasActionable) {
      skills.push(cls);
    }
  }

  return {
    schema_version: RECONCILE_STATUS_SCHEMA,
    read_only: true,
    gskills_home: p.gskills,
    locked_registry_source: lockedRes.source,
    roots_scanned: externalRoots.map((r) => ({ dir: r.dir, kind: r.kind, openclaw: r.openclaw })),
    counts,
    proposable,
    openclaw_read_only_notices: openclawNotices,
    skills,
  };
}

export function formatReconcileStatusLines(report, { paths, env = process.env } = {}) {
  const c = report.counts;
  const lines = [
    'gskills reconcile status (read-only): ' + c.total_skills + ' skill(s) scanned across 3 roots.',
    '  States: identical_shadow=' + c.identical_shadow +
      ', local_ahead=' + c.local_ahead +
      ', upstream_ahead=' + c.upstream_ahead +
      ', diverged=' + c.diverged +
      ', local_only=' + c.local_only +
      ', locked_upstream=' + c.locked_upstream +
      ' (clean=' + c.clean + ')',
  ];

  const actionable = report.skills.flatMap((s) => s.copies.filter((cp) => cp.state !== 'clean'));
  if (!actionable.length) {
    lines.push('  No divergent or shadowed copies found.');
  } else {
    lines.push('');
    for (const cp of actionable) {
      const ocTag = cp.is_openclaw ? ' [openclaw:read-only]' : '';
      lines.push('  - ' + cp.skill + ' [' + cp.state + '] (' + cp.root_tier + '/' + cp.root_kind + ocTag + '): ' + cp.dir);
    }
  }

  if (report.proposable.length) {
    lines.push('');
    lines.push('  Ready to propose upstream:');
    for (const item of report.proposable) {
      lines.push('    ' + item.suggested_command);
    }
  }

  if (report.openclaw_read_only_notices.length) {
    lines.push('');
    lines.push('  OpenClaw boundary: ' + report.openclaw_read_only_notices.length + ' OpenClaw copy(ies) inspected read-only (zero writes inside OpenClaw or openclaw.json).');
  }
  return lines;
}

export function makeScrubberForHome(gskillsHome) {
  let denylistTerms = [];
  if (gskillsHome) {
    const loaded = loadRedactionTerms(redactionTermsPath(gskillsHome));
    if (loaded.ok) denylistTerms = loaded.terms;
  }
  return (text) => scrubText(text, { denylistTerms });
}

const RECONCILE_HELP =
  'Usage: gskills reconcile status [<slug>] [--roots <dir1:dir2>] [--cwd <dir>] [--all] [--json]\n\n' +
  '  Strictly write-free 3-root divergence inspection across Root 1 (workshop),\n' +
  '  Root 2 ($GSKILLS_HOME/skills + external host/workspace folders), and Root 3\n' +
  '  ($GSKILLS_HOME/app/skills). Classifies copies into identical_shadow,\n' +
  '  local_ahead, upstream_ahead, diverged, local_only, and locked_upstream.\n';

export async function reconcileCommand(args, { paths, env = process.env, json = false, log = console.log, cwd = null } = {}) {
  const sub = args[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    if (json) log(JSON.stringify({ usage: RECONCILE_HELP }));
    else log(RECONCILE_HELP);
    return 0;
  }
  if (sub !== 'status') {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown reconcile subcommand "' + sub + '".', {
      fix: homeCommand(paths, env, 'reconcile status'),
    });
  }

  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    if (json) log(JSON.stringify({ usage: RECONCILE_HELP }));
    else log(RECONCILE_HELP);
    return 0;
  }

  let slug = null;
  let includeClean = false;
  let wantJson = json;
  let scanCwd = cwd;
  const extraRoots = [];
  let lockedSkillsFile = null;

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') wantJson = true;
    else if (a === '--all') includeClean = true;
    else if (a === '--roots') {
      const val = rest[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Missing directory list for --roots.');
      for (const part of val.split(path.delimiter)) if (part.trim()) extraRoots.push(part.trim());
    } else if (a === '--cwd') {
      const val = rest[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Missing directory for --cwd.');
      scanCwd = val;
    } else if (a === '--locked-skills-file') {
      const val = rest[++i];
      if (!val || val.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Missing path for --locked-skills-file.');
      lockedSkillsFile = val;
    } else if (a.startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown option "' + a + '" for gskills reconcile status.', {
        fix: homeCommand(paths, env, 'reconcile status'),
      });
    } else if (!slug) {
      slug = a;
    } else {
      throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra argument "' + a + '" for gskills reconcile status.', {
        fix: homeCommand(paths, env, 'reconcile status'),
      });
    }
  }

  const report = reconcileStatus({
    paths,
    env,
    slug,
    extraRoots,
    cwd: scanCwd,
    includeClean,
    lockedSkillsFile,
  });

  if (wantJson) {
    log(JSON.stringify(report, null, 2));
  } else {
    for (const line of formatReconcileStatusLines(report, { paths, env })) log(line);
  }
  return 0;
}
