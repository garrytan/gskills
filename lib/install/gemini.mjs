import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { editGeminiHooks, inspectGeminiHooks, isSkillResolverEntry } from '../core/hooks.js';
import { gskillsStateRoot } from '../core/resolver.js';
import { GskillsError } from './errors.mjs';
import { readJson, run, sha256, shellQuote, which, writeFileAtomic, writeJson } from './util.mjs';

export const CATALOG = 'gemini-user';
export const TESTED_RANGE = '>=0.68.0 <2.0.0';
export const INSTALL_HELP = 'npm install -g @google/gemini-cli';
export const VERSION_TIMEOUT_MS = 10_000;

const SEMVER_RE = /\b(\d+\.\d+\.\d+(?:-[\w.+-]+)?)\b/;

function parseVersion(text) {
  const m = String(text ?? '').match(SEMVER_RE);
  return m ? m[1] : null;
}

export function detectGemini(env = process.env, { runFn = run } = {}) {
  const bin = which('gemini', env);
  if (!bin) return { status: 'missing', version: null, bin: null };
  const r = runFn(bin, ['--version'], { env, timeout: VERSION_TIMEOUT_MS });
  if (r.status !== 0) return { status: 'missing', version: null, bin };
  const version = parseVersion((r.stdout || '') + '\n' + (r.stderr || '')) ?? '0.0.0';
  return { status: 'ok', version, bin };
}

export function geminiVersion(env = process.env, opts = {}) {
  const det = detectGemini(env, opts);
  return det.status === 'ok' ? det.version : null;
}

function expandHomePath(p, homeDir) {
  const s = String(p ?? '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(homeDir, s.slice(2));
  return s;
}

function comparablePath(p, homeDir) {
  const expanded = expandHomePath(p, homeDir);
  if (!expanded) return '';
  const abs = path.resolve(expanded);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function assertSafeSettingsPath(settingsFile) {
  const dir = path.dirname(settingsFile);
  const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
    throw new GskillsError(
      'GSKILLS_HOOKS_FAILED',
      'Gemini CLI config folder ' + dir + ' is not a plain directory; refusing to write settings there.',
      {
        side: 'none',
        fix: 'Replace ' + dir + ' with a plain directory, then re-run install.mjs --harness gemini.',
        context: { settings_file: settingsFile },
      },
    );
  }
  const st = fs.lstatSync(settingsFile, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new GskillsError(
      'GSKILLS_HOOKS_FAILED',
      'Gemini CLI settings path ' + settingsFile + ' is a symbolic link or non-regular file; refusing to modify it.',
      {
        side: 'none',
        fix: 'Replace ' + settingsFile + ' with a regular JSON file, then re-run install.mjs --harness gemini.',
        context: { settings_file: settingsFile },
      },
    );
  }
}

function readSettingsDoc(settingsFile, { allowMissing = true } = {}) {
  assertSafeSettingsPath(settingsFile);
  if (!fs.existsSync(settingsFile)) {
    if (allowMissing) return {};
    return null;
  }
  let doc;
  try {
    doc = readJson(settingsFile);
  } catch (e) {
    throw new GskillsError(
      'GSKILLS_HOOKS_FAILED',
      'Gemini CLI settings file ' + settingsFile + ' is not valid JSON (' + (e?.message ?? 'parse error') + ').',
      {
        side: 'none',
        cause: e,
        fix: 'Fix JSON syntax in ' + settingsFile + ', then re-run install.mjs --harness gemini.',
        context: { settings_file: settingsFile },
      },
    );
  }
  if (!isPlainObject(doc)) {
    throw new GskillsError(
      'GSKILLS_HOOKS_FAILED',
      'Gemini CLI settings file ' + settingsFile + ' must contain a JSON object.',
      {
        side: 'none',
        fix: 'Replace the root value in ' + settingsFile + ' with a JSON object {}, then re-run install.mjs --harness gemini.',
        context: { settings_file: settingsFile },
      },
    );
  }
  return doc;
}

export function hasGeminiIncludeDir(doc, skillsDir, homeDir = os.homedir()) {
  const list = doc?.context?.includeDirectories;
  if (!Array.isArray(list)) return false;
  const target = comparablePath(skillsDir, homeDir);
  if (!target) return false;
  return list.some((entry) => typeof entry === 'string' && comparablePath(entry, homeDir) === target);
}

export function inspectGeminiIncludeDir(settingsFile, skillsDir, homeDir = os.homedir()) {
  const dir = path.dirname(settingsFile);
  const dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
    return { exists: true, valid: false, present: false, entries: [], error: 'Gemini CLI config folder ' + dir + ' is not a plain directory.', folderUnsafe: true, configDir: dir };
  }
  const st = fs.lstatSync(settingsFile, { throwIfNoEntry: false });
  if (!st) return { exists: false, valid: true, present: false, entries: [] };
  if (st.isSymbolicLink() || !st.isFile()) {
    return { exists: true, valid: false, present: false, entries: [], error: 'Settings file is a symbolic link or non-regular file.' };
  }
  try {
    const doc = readJson(settingsFile);
    if (!isPlainObject(doc)) {
      return { exists: true, valid: false, present: false, entries: [], error: 'Settings root is not a JSON object.' };
    }
    if (doc.context !== undefined && !isPlainObject(doc.context)) {
      return { exists: true, valid: false, present: false, entries: [], error: 'Settings field "context" is not a JSON object.' };
    }
    if (doc.context?.includeDirectories !== undefined && !Array.isArray(doc.context.includeDirectories)) {
      return { exists: true, valid: false, present: false, entries: [], error: 'Settings field "context.includeDirectories" is not an array.' };
    }
    const entries = Array.isArray(doc?.context?.includeDirectories) ? doc.context.includeDirectories : [];
    return {
      exists: true,
      valid: true,
      present: hasGeminiIncludeDir(doc, skillsDir, homeDir),
      entries,
    };
  } catch (e) {
    return { exists: true, valid: false, present: false, entries: [], error: String(e?.message ?? e) };
  }
}

export function editGeminiIncludeDir(settingsFile, skillsDir, remove = false, { homeDir = os.homedir() } = {}) {
  const doc = readSettingsDoc(settingsFile, { allowMissing: !remove });
  if (!doc) return { changed: false, added: null };
  const target = comparablePath(skillsDir, homeDir);
  if (!remove) {
    if (doc.context !== undefined && !isPlainObject(doc.context)) {
      throw new GskillsError(
        'GSKILLS_HOOKS_FAILED',
        'Gemini CLI settings field "context" in ' + settingsFile + ' is not a JSON object.',
        {
          side: 'none',
          fix: 'Ensure "context" in ' + settingsFile + ' is an object, then re-run install.mjs --harness gemini.',
          context: { settings_file: settingsFile },
        },
      );
    }
    const ctx = doc.context ?? {};
    if (ctx.includeDirectories !== undefined && !Array.isArray(ctx.includeDirectories)) {
      throw new GskillsError(
        'GSKILLS_HOOKS_FAILED',
        'Gemini CLI settings field "context.includeDirectories" in ' + settingsFile + ' is not an array.',
        {
          side: 'none',
          fix: 'Ensure "context.includeDirectories" in ' + settingsFile + ' is an array of folder paths, then re-run install.mjs --harness gemini.',
          context: { settings_file: settingsFile },
        },
      );
    }
    if (hasGeminiIncludeDir(doc, skillsDir, homeDir)) {
      return { changed: false, added: null };
    }
    const nextCtx = { ...ctx, includeDirectories: [...(ctx.includeDirectories ?? []), skillsDir] };
    const nextDoc = { ...doc, context: nextCtx };
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
    const nextText = JSON.stringify(nextDoc, null, 2) + '\n';
    writeFileAtomic(settingsFile, nextText);
    return { changed: true, added: skillsDir, writtenText: nextText, writtenDigest: sha256(nextText) };
  }

  if (!isPlainObject(doc.context) || !Array.isArray(doc.context.includeDirectories)) {
    return { changed: false, added: null };
  }
  const before = doc.context.includeDirectories;
  const filtered = before.filter((entry) => !(typeof entry === 'string' && entry === skillsDir));
  if (filtered.length === before.length) return { changed: false, added: null };
  const nextDoc = { ...doc, context: { ...doc.context } };
  if (filtered.length > 0) nextDoc.context.includeDirectories = filtered;
  else delete nextDoc.context.includeDirectories;
  if (Object.keys(nextDoc.context).length === 0) delete nextDoc.context;
  const nextText = JSON.stringify(nextDoc, null, 2) + '\n';
  writeFileAtomic(settingsFile, nextText);
  return { changed: true, added: null, writtenText: nextText, writtenDigest: sha256(nextText) };
}

function canonicalJson(val) {
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  if (val && typeof val === 'object') {
    const keys = Object.keys(val).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
  }
  return JSON.stringify(val);
}

function stripOwnedGeminiSettings(doc, includeDirOwned = null) {
  const clone = structuredClone(doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {});
  if (isPlainObject(clone.hooks)) {
    for (const ev of ['BeforeAgent', 'SessionStart', 'AfterTool']) {
      if (!Array.isArray(clone.hooks[ev])) continue;
      const groups = [];
      for (const g of clone.hooks[ev]) {
        if (!isPlainObject(g) || !Array.isArray(g.hooks)) {
          groups.push(g);
          continue;
        }
        const remaining = g.hooks.filter((entry) => !isSkillResolverEntry(entry));
        if (remaining.length > 0) groups.push({ ...g, hooks: remaining });
      }
      if (groups.length > 0) clone.hooks[ev] = groups;
      else delete clone.hooks[ev];
    }
    if (Object.keys(clone.hooks).length === 0) delete clone.hooks;
  }
  if (includeDirOwned && isPlainObject(clone.context) && Array.isArray(clone.context.includeDirectories)) {
    const filtered = clone.context.includeDirectories.filter((entry) => !(typeof entry === 'string' && entry === includeDirOwned));
    if (filtered.length > 0) clone.context.includeDirectories = filtered;
    else delete clone.context.includeDirectories;
    if (Object.keys(clone.context).length === 0) delete clone.context;
  }
  return canonicalJson(clone);
}

export function geminiHooksDisabledFix(settingsFile) {
  return 'Enable hooks in ' + settingsFile + ' by setting "hooksConfig": { "enabled": true }.';
}

export function writeHooks(settingsFile, hookTarget) {
  try {
    return editGeminiHooks(settingsFile, hookTarget, false);
  } catch (e) {
    if (e instanceof GskillsError) throw e;
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Could not update Gemini CLI settings at ' + settingsFile + ': ' + (e?.message ?? String(e)), {
      side: 'partial',
      cause: e,
      fix: 'Inspect ' + settingsFile + ' and run install.mjs --resume or install.mjs --rollback.',
      context: { settings_file: settingsFile },
    });
  }
}

export function installGemini(
  paths,
  {
    version = '0.0.0',
    bun,
    priorRecord = null,
    journal = null,
    dryRun = false,
    configPlan = false,
    env = process.env,
    log = () => {},
  } = {},
) {
  const settingsFile = paths.geminiSettings;
  const homeDir = paths.geminiHome || paths.home;
  const currentDoc = readSettingsDoc(settingsFile, { allowMissing: true });
  const resolvedStateRoot = gskillsStateRoot(env, paths.home);
  const hookTarget = {
    home: paths.gskills,
    app: paths.app,
    bun,
    ...(path.resolve(resolvedStateRoot) !== path.resolve(paths.gskills) ? { stateRoot: resolvedStateRoot } : {}),
  };
  const alreadyHasInclude = hasGeminiIncludeDir(currentDoc, paths.skills, homeDir);
  const hooksDisabledBefore = currentDoc?.hooksConfig?.enabled === false;
  const plannedIncludeAdd = alreadyHasInclude ? null : paths.skills;

  if (dryRun || configPlan) {
    const plan = {
      harness: 'gemini',
      mode: 'resolver-only',
      catalog: CATALOG,
      settings_file: settingsFile,
      hooks: ['BeforeAgent (10000ms)', 'SessionStart (10000ms)', 'AfterTool read_file (5000ms)'],
      include_directories_add: plannedIncludeAdd,
      hooks_disabled: hooksDisabledBefore,
      ...(hooksDisabledBefore ? { warning: { code: 'GEMINI_HOOKS_DISABLED', settingsFile, fix: geminiHooksDisabledFix(settingsFile) } } : {}),
    };
    if (hooksDisabledBefore) {
      log('Warning (GEMINI_HOOKS_DISABLED): Gemini CLI hooks are disabled in ' + settingsFile + '. ' + geminiHooksDisabledFix(settingsFile));
    }
    return {
      record: {
        version,
        resolver_only: true,
        catalog: CATALOG,
        settings_file: settingsFile,
        gemini_home: homeDir,
        include_dir_added: plannedIncludeAdd ?? priorRecord?.include_dir_added ?? null,
        hooks_disabled: hooksDisabledBefore,
      },
      hooksDisabled: hooksDisabledBefore,
      warnings: hooksDisabledBefore ? [plan.warning] : [],
      plan,
    };
  }

  const sameSettingsFile = Boolean(priorRecord?.settings_file && path.resolve(priorRecord.settings_file) === path.resolve(settingsFile));
  const priorIncludeAdded = sameSettingsFile ? (priorRecord?.include_dir_added ?? null) : null;

  // Validate context / context.includeDirectories BEFORE writing hooks so malformed settings fail with side: 'none'.
  const preDoc = readSettingsDoc(settingsFile, { allowMissing: true });
  if (preDoc?.context !== undefined && !isPlainObject(preDoc.context)) {
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Gemini CLI settings field "context" in ' + settingsFile + ' is not a JSON object.', {
      side: 'none',
      fix: 'Ensure "context" in ' + settingsFile + ' is an object, then re-run install.mjs --harness gemini.',
      context: { settings_file: settingsFile },
    });
  }
  if (preDoc?.context?.includeDirectories !== undefined && !Array.isArray(preDoc.context.includeDirectories)) {
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Gemini CLI settings field "context.includeDirectories" in ' + settingsFile + ' is not an array.', {
      side: 'none',
      fix: 'Ensure "context.includeDirectories" in ' + settingsFile + ' is an array of folder paths, then re-run install.mjs --harness gemini.',
      context: { settings_file: settingsFile },
    });
  }

  const beforeRaw = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : null;
  const beforeDoc = beforeRaw != null ? JSON.parse(beforeRaw) : {};
  const beforeHookInfo = beforeRaw != null ? inspectGeminiHooks(settingsFile, hookTarget) : { wired: false };
  const opId = journal?.recordOp({
    id: 'json_hooks:gemini',
    kind: 'json_hooks',
    harness: 'gemini',
    target: settingsFile,
    before: beforeRaw,
    meta: {
      hook_target: hookTarget,
      gemini_home: homeDir,
      had_prior_hooks: Boolean(beforeHookInfo.wired),
      include_dir_added: priorIncludeAdded,
      include_dir_added_by_tx: null,
    },
  });

  let hookRes;
  let incRes;
  try {
    hookRes = editGeminiHooks(settingsFile, hookTarget, false);
    incRes = editGeminiIncludeDir(settingsFile, paths.skills, false, { homeDir });
  } catch (e) {
    if (e instanceof GskillsError) throw e;
    throw new GskillsError(
      'GSKILLS_HOOKS_FAILED',
      'Could not update Gemini CLI settings at ' + settingsFile + ': ' + (e?.message ?? String(e)),
      {
        side: 'partial',
        cause: e,
        fix: 'Inspect ' + settingsFile + ' and run install.mjs --resume or install.mjs --rollback.',
        context: { settings_file: settingsFile },
      },
    );
  }

  const includeDirAdded = incRes.added ?? priorIncludeAdded;
  let afterDigest = null;
  if (!hookRes.changed && !incRes.changed) {
    afterDigest = beforeRaw != null ? sha256(beforeRaw) : null;
  } else {
    try {
      const postRaw = incRes.changed ? incRes.writtenText : fs.readFileSync(settingsFile, 'utf8');
      const postDoc = JSON.parse(postRaw);
      const nonOwnedUnchanged =
        stripOwnedGeminiSettings(postDoc, incRes.added) === stripOwnedGeminiSettings(beforeDoc, null);
      if (nonOwnedUnchanged) {
        afterDigest = incRes.changed ? incRes.writtenDigest : sha256(postRaw);
      }
    } catch {
      afterDigest = null;
    }
  }
  if (opId) {
    journal.commitOp(opId, {
      applied: 'gemini-hooks',
      digest: afterDigest,
      meta: {
        hook_target: hookTarget,
        gemini_home: homeDir,
        include_dir_added: includeDirAdded,
        ...(incRes.added ? { include_dir_added_by_tx: incRes.added } : {}),
      },
    });
  }

  const warnings = [];
  if (hookRes.hooksDisabled) {
    const warn = hookRes.warning ?? {
      code: 'GEMINI_HOOKS_DISABLED',
      settingsFile,
      fix: geminiHooksDisabledFix(settingsFile),
    };
    warnings.push(warn);
    log('Warning (GEMINI_HOOKS_DISABLED): Gemini CLI hooks are disabled in ' + settingsFile + ' (hooksConfig.enabled is false). ' + warn.fix);
  }

  return {
    record: {
      version,
      resolver_only: true,
      catalog: CATALOG,
      settings_file: settingsFile,
      gemini_home: homeDir,
      include_dir_added: includeDirAdded,
      hooks_disabled: Boolean(hookRes.hooksDisabled),
    },
    hooksDisabled: Boolean(hookRes.hooksDisabled),
    warnings,
    changed: Boolean(hookRes.changed || incRes.changed),
  };
}

export function inspectGeminiHealth(paths, rec = null) {
  const settingsFile = rec?.settings_file ?? paths.geminiSettings;
  const homeDir = rec?.gemini_home ?? paths.geminiHome ?? paths.home;
  const hookInfo = inspectGeminiHooks(settingsFile, { home: paths.gskills, app: paths.app, bun: '' });
  const incInfo = inspectGeminiIncludeDir(settingsFile, paths.skills, homeDir);
  return {
    settings_file: settingsFile,
    exists: hookInfo.exists,
    valid: hookInfo.valid && incInfo.valid,
    wired: hookInfo.wired,
    hooks_disabled: hookInfo.hooksDisabled,
    missing_events: hookInfo.missingEvents,
    include_dir_present: incInfo.present,
    ...(hookInfo.error ? { error: hookInfo.error } : incInfo.error ? { error: incInfo.error } : {}),
  };
}

export function formatGeminiConfigPlan(plan) {
  const lines = [
    'Gemini CLI (--harness gemini, resolver-only):',
    '  settings: ' + plan.settings_file,
    '  hooks:    ' + plan.hooks.join(', '),
    '  context:  ' + (plan.include_directories_add ? 'add ' + plan.include_directories_add + ' to context.includeDirectories' : 'context.includeDirectories already includes skills folder'),
    '  catalog:  ' + plan.catalog + ' (local under GSKILLS_HOME)',
  ];
  if (plan.hooks_disabled) {
    lines.push('  warning:  GEMINI_HOOKS_DISABLED — ' + geminiHooksDisabledFix(plan.settings_file));
  }
  return lines;
}

export function proofCommand(paths) {
  return 'gskills skills resolve --text ' + shellQuote('make a QR code') + ' --harness gemini --catalog ' + CATALOG;
}
