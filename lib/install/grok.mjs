import fs from 'node:fs';
import path from 'node:path';
import * as claude from './claude.mjs';
import { installedPackageDigest, PLUGIN, realPathOrResolve } from './plugin-bundle.mjs';
import { cleanVersion, inTestedRange, readJson, run, which } from './util.mjs';

export const HARNESS_ID = 'grok';
export const LABEL = 'Grok Build';
export const TESTED_RANGE = '>=1.0.104 <2.0.0';
export { PLUGIN };

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') q = null;
      continue;
    }
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlString(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return { ok: true, value: JSON.parse(s) }; } catch { return { ok: false, error: 'invalid double-quoted string' }; }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return { ok: true, value: s.slice(1, -1) };
  }
  return { ok: false, error: 'expected string literal' };
}

function parseTomlStringArray(raw) {
  const s = raw.trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return { ok: false, error: 'unclosed array' };
  const body = s.slice(1, -1);
  const items = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (q === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < body.length) { cur += body[++i]; continue; }
      if (ch === '"') q = null;
      continue;
    }
    if (q === "'") {
      cur += ch;
      if (ch === "'") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}') return { ok: false, error: 'nested structure in string array' };
    if (ch === ',') {
      if (cur.trim()) items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (q) return { ok: false, error: 'unclosed string in array' };
  if (cur.trim()) items.push(cur.trim());
  const out = [];
  for (const item of items) {
    const parsed = parseTomlString(item);
    if (!parsed.ok) return parsed;
    out.push(parsed.value);
  }
  return { ok: true, value: out };
}

// Strict-enough TOML reader for ~/.grok/config.toml covering [skills], [plugins],
// and [compat.claude]. Reports { ok: false, error } when syntax is broken so
// check --installed and status never silently pretend a broken config is empty.
export function parseGrokConfig(text) {
  const result = {
    ok: true,
    skillsPaths: [],
    pluginsEnabled: [],
    pluginsDisabled: [],
    compatClaudeHooks: null,
    compatClaudeSkills: null,
    error: null,
  };
  const lines = String(text ?? '').split(/\r?\n/);
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const stripped = stripComment(lines[i]).trim();
    if (!stripped) continue;
    if (stripped.startsWith('[')) {
      const m = stripped.match(/^\[\[?\s*([A-Za-z0-9_.-]+(?:\s*\.\s*[A-Za-z0-9_.-]+)*)\s*\]?\]$/);
      if (!m) return { ...result, ok: false, error: 'line ' + (i + 1) + ': invalid TOML section header' };
      section = m[1].replace(/\s+/g, '');
      continue;
    }
    const eq = stripped.indexOf('=');
    if (eq < 1) return { ...result, ok: false, error: 'line ' + (i + 1) + ': expected key = value' };
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) return { ...result, ok: false, error: 'line ' + (i + 1) + ': invalid key ' + key };
    let val = stripped.slice(eq + 1).trim();
    if (val.startsWith('[') && !val.endsWith(']')) {
      let depth = 0;
      let q = null;
      const countDepth = (chunk) => {
        for (let k = 0; k < chunk.length; k++) {
          const ch = chunk[k];
          if (q === '"') { if (ch === '\\') { k++; continue; } if (ch === '"') q = null; continue; }
          if (q === "'") { if (ch === "'") q = null; continue; }
          if (ch === '"' || ch === "'") { q = ch; continue; }
          if (ch === '[') depth++;
          else if (ch === ']') depth--;
        }
      };
      countDepth(val);
      while (depth > 0 && i + 1 < lines.length) {
        const nextChunk = stripComment(lines[++i]).trim();
        if (!nextChunk) continue;
        val += ' ' + nextChunk;
        countDepth(nextChunk);
      }
      if (depth !== 0) return { ...result, ok: false, error: 'line ' + (i + 1) + ': unclosed array for ' + key };
    }
    const fullKey = section ? section + '.' + key : key;
    if (fullKey === 'skills.paths') {
      const arr = parseTomlStringArray(val);
      if (!arr.ok) return { ...result, ok: false, error: 'line ' + (i + 1) + ': ' + arr.error };
      result.skillsPaths = arr.value;
    } else if (fullKey === 'plugins.enabled') {
      const arr = parseTomlStringArray(val);
      if (!arr.ok) return { ...result, ok: false, error: 'line ' + (i + 1) + ': ' + arr.error };
      result.pluginsEnabled = arr.value;
    } else if (fullKey === 'plugins.disabled') {
      const arr = parseTomlStringArray(val);
      if (!arr.ok) return { ...result, ok: false, error: 'line ' + (i + 1) + ': ' + arr.error };
      result.pluginsDisabled = arr.value;
    } else if (fullKey === 'compat.claude.hooks') {
      if (val === 'true') result.compatClaudeHooks = true;
      else if (val === 'false') result.compatClaudeHooks = false;
    } else if (fullKey === 'compat.claude.skills') {
      if (val === 'true') result.compatClaudeSkills = true;
      else if (val === 'false') result.compatClaudeSkills = false;
    }
  }
  return result;
}

export function readGrokConfig(paths) {
  if (!fs.existsSync(paths.grokConfig)) {
    return { exists: false, ok: true, skillsPaths: [], pluginsEnabled: [], pluginsDisabled: [], compatClaudeHooks: null, compatClaudeSkills: null, error: null };
  }
  try {
    const parsed = parseGrokConfig(fs.readFileSync(paths.grokConfig, 'utf8'));
    return { exists: true, ...parsed };
  } catch (e) {
    return { exists: true, ok: false, skillsPaths: [], pluginsEnabled: [], pluginsDisabled: [], compatClaudeHooks: null, compatClaudeSkills: null, error: e.code ?? e.message };
  }
}

export function detectGrok(env = process.env) {
  const bin = which('grok', env);
  if (!bin) return { status: 'missing', version: null, bin: null };
  const r = run(bin, ['--version'], { env, timeout: 10_000 });
  if (r.status !== 0) return { status: 'missing', version: null, bin };
  return { status: 'ok', version: cleanVersion(r.stdout) ?? 'unknown', bin };
}

export function grokVersion(env = process.env) {
  const d = detectGrok(env);
  return d.status === 'ok' ? d.version : null;
}

export function readGrokRegistry(paths, plugin = PLUGIN) {
  const cfg = readGrokConfig(paths);
  if (!fs.existsSync(paths.grokPluginRegistry)) {
    return {
      exists: false,
      readable: cfg.ok,
      error: cfg.ok ? null : 'config.toml: ' + cfg.error,
      entry: null,
      repoKey: null,
      installedPath: null,
      sourcePath: null,
      version: null,
      kindType: null,
      enabled: null,
      config: cfg,
    };
  }
  let doc;
  try {
    doc = readJson(paths.grokPluginRegistry);
  } catch (e) {
    return {
      exists: true,
      readable: false,
      error: paths.grokPluginRegistry + ': ' + (e instanceof SyntaxError ? 'not valid JSON' : e.code ?? e.message),
      entry: null,
      repoKey: null,
      installedPath: null,
      sourcePath: null,
      version: null,
      kindType: null,
      enabled: null,
      config: cfg,
    };
  }
  const repos = doc?.repos && typeof doc.repos === 'object' ? doc.repos : {};
  for (const [repoKey, repo] of Object.entries(repos)) {
    if (!repo?.plugins || !Object.hasOwn(repo.plugins, plugin)) continue;
    const disabled = cfg.ok && cfg.pluginsDisabled.includes(plugin);
    const enabled = !disabled;
    return {
      exists: true,
      readable: cfg.ok,
      error: cfg.ok ? null : 'config.toml: ' + cfg.error,
      entry: repo,
      repoKey,
      installedPath: typeof repo.path === 'string' ? repo.path : null,
      sourcePath: typeof repo.kind?.source_path === 'string' ? repo.kind.source_path : null,
      version: repo.plugins[plugin]?.version ?? null,
      kindType: repo.kind?.type ?? null,
      enabled,
      config: cfg,
    };
  }
  return {
    exists: true,
    readable: cfg.ok,
    error: cfg.ok ? null : 'config.toml: ' + cfg.error,
    entry: null,
    repoKey: null,
    installedPath: null,
    sourcePath: null,
    version: null,
    kindType: null,
    enabled: null,
    config: cfg,
  };
}

export function listGrokInstalledPlugins(paths) {
  if (!fs.existsSync(paths.grokPluginRegistry)) return { ok: true, entries: [], error: null };
  let doc;
  try {
    doc = readJson(paths.grokPluginRegistry);
  } catch (e) {
    return { ok: false, entries: [], error: e instanceof SyntaxError ? 'not valid JSON' : e.code ?? e.message };
  }
  const repos = doc?.repos && typeof doc.repos === 'object' ? doc.repos : {};
  const entries = [];
  for (const [repoKey, repo] of Object.entries(repos)) {
    if (!repo?.plugins || typeof repo.plugins !== 'object') continue;
    for (const [plugin, meta] of Object.entries(repo.plugins)) {
      entries.push({
        repoKey,
        plugin,
        path: typeof repo.path === 'string' ? repo.path : null,
        sourcePath: typeof repo.kind?.source_path === 'string' ? repo.kind.source_path : null,
        version: meta?.version ?? null,
      });
    }
  }
  return { ok: true, entries, error: null };
}

// File-backed check (zero subprocesses): Grok inherits Claude Code's hooks in
// ~/.claude/settings.json whenever Claude hooks are wired and compat.claude.hooks
// is not explicitly turned off.
export function claudeHooksInherited(paths, env = process.env) {
  if (!claude.hooksWired(paths)) return false;
  if (env.GROK_CLAUDE_HOOKS_ENABLED === '0' || env.GROK_CLAUDE_HOOKS_ENABLED === 'false') return false;
  const cfg = readGrokConfig(paths);
  if (cfg.ok && cfg.compatClaudeHooks === false) return false;
  return true;
}

export function grokInspect(env = process.env, timeout = 10_000) {
  const bin = which('grok', env);
  if (!bin) return { ok: false, reason: 'missing', error: 'grok is not on PATH', data: null };
  const r = run(bin, ['inspect', '--json'], { env, timeout });
  if (r.error?.code === 'ETIMEDOUT' || r.status === -1) return { ok: false, reason: 'timeout', error: 'grok inspect --json timed out', data: null };
  if (r.status !== 0) return { ok: false, reason: 'failed', error: (r.stderr || r.stdout).trim() || 'grok inspect exited ' + r.status, data: null };
  try {
    return { ok: true, reason: null, error: null, data: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, reason: 'invalid_json', error: 'grok inspect --json did not return valid JSON', data: null };
  }
}

export const GROK_SPEC = Object.freeze({
  id: HARNESS_ID,
  label: LABEL,
  binName: 'grok',
  plugin: PLUGIN,
  testedRange: TESTED_RANGE,
  detect: detectGrok,
  readInstalled: readGrokRegistry,
  leftoverPaths: (paths, rec) => [rec?.installed_path, paths.grokPluginRegistry, paths.grokConfig].filter(Boolean),
  validateBundle: (_bin, bundleDir) => {
    const pj = path.join(bundleDir, '.claude-plugin', 'plugin.json');
    if (!fs.existsSync(pj)) return { ok: false, error: 'missing ' + pj };
    return { ok: true };
  },
  installCmd: (bin, bundleDir, env) => ({
    subcommand: 'plugin install <bundle> --trust',
    result: run(bin, ['plugin', 'install', bundleDir, '--trust'], { env, timeout: 120_000 }),
  }),
  updateCmd: (bin, env) => ({
    subcommand: 'plugin update ' + PLUGIN,
    result: run(bin, ['plugin', 'update', PLUGIN], { env, timeout: 120_000 }),
  }),
  uninstallCmd: (bin, env) => ({
    subcommand: 'plugin uninstall ' + PLUGIN,
    result: run(bin, ['plugin', 'uninstall', PLUGIN], { env, timeout: 120_000 }),
  }),
  disableCmd: (bin, env) => ({
    subcommand: 'plugin disable ' + PLUGIN,
    result: run(bin, ['plugin', 'disable', PLUGIN], { env, timeout: 60_000 }),
  }),
  enableCmd: (bin, env) => ({
    subcommand: 'plugin enable ' + PLUGIN,
    result: run(bin, ['plugin', 'enable', PLUGIN], { env, timeout: 60_000 }),
  }),
  doctorInspect(paths, state, env) {
    const rec = state.harnesses?.grok ?? null;
    const warnings = [];
    const inherited = claudeHooksInherited(paths, env);
    const det = detectGrok(env);
    if (det.status !== 'ok') {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_HARNESS_NOT_FOUND',
        cli_version: null,
        tested_range: TESTED_RANGE,
        claude_hooks_inherited: inherited,
        message: 'grok is not on PATH, so Grok Build\'s installed plugin could not be verified.',
        fix: 'Put grok on PATH, then run gskills doctor again.',
        warnings,
      };
    }
    if (!inTestedRange(det.version, TESTED_RANGE)) {
      warnings.push({
        code: 'untested_version',
        message: 'Grok Build ' + det.version + ' is outside the tested range (' + TESTED_RANGE + ').',
      });
    }
    const insp = grokInspect(env, 10_000);
    if (!insp.ok) {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_PLUGIN_INSTALL_FAILED',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        claude_hooks_inherited: inherited,
        message: 'grok inspect --json failed (' + insp.error + '), so Grok Build\'s active plugin could not be verified.',
        fix: 'Run "grok inspect --json" to see why it failed, then run gskills doctor again.',
        warnings,
      };
    }
    const plugins = Array.isArray(insp.data?.plugins) ? insp.data.plugins : [];
    const active = plugins.find((p) => p?.name === PLUGIN) ?? null;
    if (!active) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        claude_hooks_inherited: inherited,
        message: 'Grok Build does not list the gskills plugin "' + PLUGIN + '".',
        fix: 'Run install.mjs again from your gskills checkout to reinstall the Grok Build plugin.',
        warnings,
      };
    }
    const activePath = active.path ?? null;
    const reg = readGrokRegistry(paths);
    const winner = activePath && reg.installedPath && realPathOrResolve(activePath) === realPathOrResolve(reg.installedPath)
      ? 'grok-installed-plugin'
      : activePath && realPathOrResolve(activePath).startsWith(realPathOrResolve(paths.marketplace))
        ? 'claude-compat-marketplace'
        : 'other';
    if (winner === 'claude-compat-marketplace') {
      warnings.push({
        code: 'claude_compat_winner',
        message: 'Grok Build is loading gsk from Claude Code\'s marketplace (' + activePath + ') instead of its own installed plugin.',
      });
    }
    const actualDigest = activePath ? installedPackageDigest(activePath) : null;
    const expectedDigest = rec?.package_digest ?? null;
    if (!actualDigest || (expectedDigest && actualDigest !== expectedDigest)) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        enabled: active.enabled !== false,
        active_path: activePath,
        winner,
        expected_digest: expectedDigest,
        actual_digest: actualDigest,
        claude_hooks_inherited: inherited,
        message: 'Grok Build\'s active plugin copy at ' + (activePath ?? '(unknown)') + ' does not match the bundle this install recorded.',
        fix: 'Run install.mjs again from your gskills checkout to refresh the Grok Build plugin.',
        warnings,
      };
    }
    const expectedSkills = Object.keys(rec?.skill_digests ?? {}).sort();
    const observedSkills = (Array.isArray(insp.data?.skills) ? insp.data.skills : [])
      .filter((s) => s?.source?.type === 'plugin' && s?.source?.plugin_name === PLUGIN)
      .map((s) => s.name)
      .sort();
    if (active.enabled !== false && expectedSkills.length && observedSkills.length !== expectedSkills.length) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        enabled: true,
        active_path: activePath,
        winner,
        expected_skills: expectedSkills.length,
        observed_skills: observedSkills.length,
        claude_hooks_inherited: inherited,
        message: 'Grok Build reports ' + observedSkills.length + ' active gsk skills; expected ' + expectedSkills.length + '.',
        fix: 'Run install.mjs again from your gskills checkout to refresh the Grok Build plugin.',
        warnings,
      };
    }
    return {
      harness: HARNESS_ID,
      status: active.enabled === false ? 'disabled' : 'ok',
      code: null,
      cli_version: det.version,
      tested_range: TESTED_RANGE,
      enabled: active.enabled !== false,
      active_path: activePath,
      winner,
      package_digest: actualDigest,
      skills_count: active.enabled === false ? expectedSkills.length : observedSkills.length,
      claude_hooks_inherited: inherited,
      message: active.enabled === false
        ? 'Grok Build plugin gsk matches its recorded digest (currently disabled by user).'
        : 'Grok Build plugin gsk is active and matches its recorded digest.',
      warnings,
    };
  },
});
