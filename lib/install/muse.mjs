import fs from 'node:fs';
import path from 'node:path';
import { editMuseHooks, inspectMuseHooks, museHooksWired } from '../core/hooks.js';
import { GskillsError } from './errors.mjs';
import { installedPackageDigest, PLUGIN } from './plugin-bundle.mjs';
import { cleanVersion, inTestedRange, readJson, run, which } from './util.mjs';

export const HARNESS_ID = 'muse';
export const LABEL = 'Muse Code';
export const CATALOG = 'muse-user';
export const TESTED_RANGE = '>=1.4.25 <2.0.0';
export const CATALOG_LIMIT_BYTES = 32 * 1024;
export const CATALOG_WARN_BYTES = 28 * 1024;
export { PLUGIN };

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

// Always pass MUSE_NO_AUTO_UPDATE=1 so Muse's v4 launcher never triggers
// background or cold network downloads during gskills commands.
export const museEnv = (env = process.env) => ({ ...env, MUSE_NO_AUTO_UPDATE: '1' });

// Inspects the muse binary on PATH without executing it. If it is the Muse v4
// shell launcher and its native binary (muse-bin-<version>) is missing, reports
// { launcher: true, cold: true } so gskills never triggers a cold download.
export function inspectMuseLauncher(bin) {
  if (!bin) return { launcher: false, cold: false, dir: null };
  let real = bin;
  try { real = fs.realpathSync(bin); } catch {}
  const dir = path.dirname(real);
  let head = '';
  try {
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > 512 * 1024) return { launcher: false, cold: false, dir };
    const fd = fs.openSync(real, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, 8192));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { launcher: false, cold: false, dir };
  }
  if (!head.startsWith('#!')) return { launcher: false, cold: false, dir };
  const isLauncher = head.includes('muse-code/launcher-') || (head.includes('launcher_version=') && head.includes('muse-launcher.sh'));
  if (!isLauncher) return { launcher: false, cold: false, dir };
  const verFile = path.join(dir, '.muse-version');
  let activeVer = '';
  try { activeVer = fs.readFileSync(verFile, 'utf8').trim(); } catch {}
  if (!VERSION_RE.test(activeVer)) return { launcher: true, cold: true, dir };
  const nativeBin = path.join(dir, 'muse-bin-' + activeVer);
  try {
    fs.accessSync(nativeBin, fs.constants.X_OK);
    return { launcher: true, cold: false, dir, nativeBin, activeVer };
  } catch {
    return { launcher: true, cold: true, dir };
  }
}

export function detectMuse(env = process.env) {
  const bin = which('muse', env);
  if (!bin) return { status: 'missing', version: null, bin: null };
  const check = inspectMuseLauncher(bin);
  if (check.cold) return { status: 'cold_launcher', version: null, bin };
  const r = run(bin, ['--version'], { env: museEnv(env), timeout: 10_000 });
  if (r.status !== 0) {
    const combined = (r.stderr || r.stdout || '');
    if (combined.includes('installed binary is missing')) return { status: 'cold_launcher', version: null, bin };
    return { status: 'missing', version: null, bin };
  }
  return { status: 'ok', version: cleanVersion(r.stdout) ?? 'unknown', bin };
}

export function museVersion(env = process.env) {
  const d = detectMuse(env);
  return d.status === 'ok' ? d.version : null;
}

export function inspectMuseSettings(paths) {
  return inspectMuseHooks(paths.museSettings, { home: paths.gskills, app: paths.app, bun: '' });
}

export function hooksWired(paths) {
  return museHooksWired(paths.museSettings, { home: paths.gskills, app: paths.app, bun: '' });
}

export function preflightMuseSettings(paths, { env = process.env, version = null } = {}) {
  const insp = inspectMuseSettings(paths);
  if (insp.unsupportedSchema) {
    throw new GskillsError(
      'GSKILLS_MUSE_SETTINGS_UNSUPPORTED',
      'Muse Code settings at ' + paths.museSettings + ' use unsupported schema_version ' + String(insp.schemaVersion) + ' (expected 1). Nothing was changed.',
      {
        side: 'none',
        fix: 'Upgrade gskills, or pass --harness muse --no-resolver-only to keep the gsk plugin',
        context: {
          settings_file: paths.museSettings,
          found_schema_version: insp.schemaVersion,
          muse_version: version ?? museVersion(env),
        },
      },
    );
  }
  if (insp.exists && !insp.valid) {
    throw new GskillsError(
      'GSKILLS_MUSE_SETTINGS_UNSUPPORTED',
      'Muse Code settings at ' + paths.museSettings + ' are unreadable or malformed (' + (insp.error ?? 'invalid JSON') + '). Nothing was changed.',
      {
        side: 'none',
        fix: 'Fix ' + paths.museSettings + ', or pass --harness muse --no-resolver-only to keep the gsk plugin.',
        context: { settings_file: paths.museSettings },
      },
    );
  }
  if (insp.exists) {
    let rawDoc = null;
    try { rawDoc = JSON.parse(fs.readFileSync(paths.museSettings, 'utf8')); } catch {}
    if (rawDoc && rawDoc.hooks !== undefined && (typeof rawDoc.hooks !== 'object' || rawDoc.hooks === null || Array.isArray(rawDoc.hooks))) {
      throw new GskillsError(
        'GSKILLS_MUSE_SETTINGS_UNSUPPORTED',
        'Muse Code settings at ' + paths.museSettings + ' have a non-object "hooks" field. Nothing was changed.',
        {
          side: 'none',
          fix: 'Fix "hooks" in ' + paths.museSettings + ', or pass --harness muse --no-resolver-only to keep the gsk plugin.',
          context: { settings_file: paths.museSettings },
        },
      );
    }
  }
  return insp;
}

export function writeHooks(paths, bun, stateRoot, { env = process.env, version = null } = {}) {
  try {
    return editMuseHooks(paths.museSettings, { home: paths.gskills, app: paths.app, bun, stateRoot });
  } catch (cause) {
    if (cause?.code === 'GSKILLS_MUSE_SETTINGS_UNSUPPORTED') {
      throw new GskillsError(
        'GSKILLS_MUSE_SETTINGS_UNSUPPORTED',
        cause.message,
        {
          side: 'none',
          cause,
          fix: 'Upgrade gskills, or pass --harness muse --no-resolver-only to keep the gsk plugin',
          context: {
            settings_file: cause.settingsFile ?? paths.museSettings,
            found_schema_version: cause.foundSchemaVersion,
            muse_version: version ?? museVersion(env),
          },
        },
      );
    }
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Could not update ' + paths.museSettings + '.', {
      cause,
      fix: 'Check ' + paths.museSettings + ', then run the installer again',
    });
  }
}

export function removeHooks(paths) {
  if (!fs.existsSync(paths.museSettings)) return { changed: false };
  return editMuseHooks(paths.museSettings, { home: paths.gskills, app: paths.app, bun: '' }, true);
}

export function resolveMuseCachePath(paths, cachePath) {
  if (typeof cachePath !== 'string' || !cachePath) return null;
  return path.isAbsolute(cachePath) ? cachePath : path.resolve(paths.museData, cachePath);
}

export function readMuseInstalled(paths, plugin = PLUGIN) {
  if (!fs.existsSync(paths.museInstalled)) {
    return {
      exists: false,
      readable: true,
      error: null,
      entry: null,
      installedPath: null,
      sourcePath: null,
      version: null,
      enabled: null,
      trust: null,
    };
  }
  let doc;
  try {
    doc = readJson(paths.museInstalled);
  } catch (e) {
    return {
      exists: true,
      readable: false,
      error: paths.museInstalled + ': ' + (e instanceof SyntaxError ? 'not valid JSON' : e.code ?? e.message),
      entry: null,
      installedPath: null,
      sourcePath: null,
      version: null,
      enabled: null,
      trust: null,
    };
  }
  const entry = doc?.plugins?.[plugin] ?? null;
  if (!entry) {
    return {
      exists: true,
      readable: true,
      error: null,
      entry: null,
      installedPath: null,
      sourcePath: null,
      version: null,
      enabled: null,
      trust: null,
    };
  }
  return {
    exists: true,
    readable: true,
    error: null,
    entry,
    installedPath: resolveMuseCachePath(paths, entry.cache_path),
    sourcePath: typeof entry.source?.path === 'string' ? entry.source.path : null,
    version: entry.version ?? null,
    enabled: entry.enabled !== false,
    trust: entry.trust ?? null,
  };
}

export function listMuseInstalledPlugins(paths) {
  if (!fs.existsSync(paths.museInstalled)) return { ok: true, entries: [], error: null };
  let doc;
  try {
    doc = readJson(paths.museInstalled);
  } catch (e) {
    return { ok: false, entries: [], error: e instanceof SyntaxError ? 'not valid JSON' : e.code ?? e.message };
  }
  const rawPlugins = doc?.plugins;
  const list = Array.isArray(rawPlugins)
    ? rawPlugins
    : rawPlugins && typeof rawPlugins === 'object'
      ? Object.entries(rawPlugins).map(([k, v]) => ({ id: k, ...(v && typeof v === 'object' ? v : {}) }))
      : [];
  const entries = list.filter((e) => e && typeof e === 'object').map((entry) => ({
    name: entry.id ?? entry.name ?? null,
    scope: entry.scope ?? 'user',
    enabled: entry.enabled !== false,
    absPath: resolveMuseCachePath(paths, entry.cache_path),
    sourcePath: typeof entry.source?.path === 'string' ? entry.source.path : null,
    version: entry.version ?? null,
  })).filter((e) => e.name);
  return { ok: true, entries, error: null };
}

// Measures Muse's active loaded skill catalog against Muse's 32 KB skills_catalog
// limit using "muse skills list --json" (zero API calls, 10s timeout).
export function measureMuseCatalog(bin, env = process.env, timeout = 10_000) {
  if (!bin) return { ok: false, error: 'muse is not on PATH' };
  const r = run(bin, ['skills', 'list', '--json'], { env: museEnv(env), cwd: env.HOME, timeout });
  if (r.error?.code === 'ETIMEDOUT' || r.status === -1) return { ok: false, error: 'muse skills list --json timed out' };
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout).trim() || 'muse skills list exited ' + r.status };
  let doc;
  try { doc = JSON.parse(r.stdout); } catch { return { ok: false, error: 'muse skills list --json did not return valid JSON' }; }
  const skills = Array.isArray(doc?.skills) ? doc.skills : [];
  const diagnostics = Array.isArray(doc?.diagnostics) ? doc.diagnostics : [];
  const byScope = {};
  let totalBytes = 0;
  let pluginSkills = 0;
  for (const s of skills) {
    const bytes = Number(s?.context_cost?.startup_bytes ?? 0) || 0;
    totalBytes += bytes;
    const scope = s?.scope ?? 'unknown';
    byScope[scope] = (byScope[scope] ?? 0) + 1;
    if (scope === 'plugin' || String(s?.id ?? '').startsWith('plugin:' + PLUGIN + ':')) pluginSkills++;
  }
  const trimmedText = (r.stderr || '') + ' ' + diagnostics.map((d) => String(d?.message ?? '')).join(' ');
  const trimmedReported = /skills_catalog.*(?:trimmed|compacted)|32\s*KB/i.test(trimmedText);
  const overLimit = totalBytes > CATALOG_LIMIT_BYTES || trimmedReported;
  const approachingLimit = !overLimit && totalBytes >= CATALOG_WARN_BYTES;
  let warning = null;
  if (overLimit || approachingLimit) {
    const kb = (totalBytes / 1024).toFixed(1);
    warning = {
      code: 'muse_catalog_32kb',
      total_bytes: totalBytes,
      limit_bytes: CATALOG_LIMIT_BYTES,
      total_skills: skills.length,
      plugin_skills: pluginSkills,
      over_limit: overLimit,
      message: overLimit
        ? 'Muse Code loaded skill catalog is ' + kb + ' KB (' + skills.length + ' skills), exceeding Muse\'s 32 KB skills_catalog limit: Muse compacts skill descriptions past 32 KB so some skills may be missed. Narrow installed sets with "gskills sets" and "gskills remove <set>" (or reinstall selectively with --set <name>).'
        : 'Muse Code loaded skill catalog is ' + kb + ' KB (' + skills.length + ' skills), approaching Muse\'s 32 KB skills_catalog limit where Muse compacts descriptions. Run "gskills sets" or "gskills remove <set>" if you add more skills.',
    };
  }
  return {
    ok: true,
    totalBytes,
    limitBytes: CATALOG_LIMIT_BYTES,
    totalSkills: skills.length,
    pluginSkills,
    byScope,
    overLimit,
    approachingLimit,
    trimmedReported,
    warning,
  };
}

export const MUSE_SPEC = Object.freeze({
  id: HARNESS_ID,
  label: LABEL,
  binName: 'muse',
  plugin: PLUGIN,
  testedRange: TESTED_RANGE,
  detect: detectMuse,
  readInstalled: readMuseInstalled,
  leftoverPaths: (paths, rec) => [rec?.installed_path, paths.museInstalled].filter(Boolean),
  validateBundle: (bin, bundleDir, env) => {
    const r = run(bin, ['plugins', 'validate', bundleDir, '--json'], { env: museEnv(env), timeout: 60_000 });
    if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout).trim() || 'muse plugins validate exited ' + r.status };
    try {
      const doc = JSON.parse(r.stdout);
      if (doc?.valid === false) return { ok: false, error: 'muse plugins validate reported invalid bundle: ' + JSON.stringify(doc.diagnostics ?? []) };
      return { ok: true, data: doc };
    } catch {
      return { ok: false, error: 'muse plugins validate --json did not return valid JSON' };
    }
  },
  installCmd: (bin, bundleDir, env) => ({
    subcommand: 'plugins install <bundle> --scope user --json',
    result: run(bin, ['plugins', 'install', bundleDir, '--scope', 'user', '--json'], { env: museEnv(env), timeout: 120_000 }),
  }),
  updateCmd: (bin, env) => ({
    subcommand: 'plugins update ' + PLUGIN + ' --json',
    result: run(bin, ['plugins', 'update', PLUGIN, '--json'], { env: museEnv(env), timeout: 120_000 }),
  }),
  uninstallCmd: (bin, env) => ({
    subcommand: 'plugins remove ' + PLUGIN + ' --json',
    result: run(bin, ['plugins', 'remove', PLUGIN, '--json'], { env: museEnv(env), timeout: 120_000 }),
  }),
  disableCmd: (bin, env) => ({
    subcommand: 'plugins disable ' + PLUGIN + ' --json',
    result: run(bin, ['plugins', 'disable', PLUGIN, '--json'], { env: museEnv(env), timeout: 60_000 }),
  }),
  enableCmd: (bin, env) => ({
    subcommand: 'plugins enable ' + PLUGIN + ' --json',
    result: run(bin, ['plugins', 'enable', PLUGIN, '--json'], { env: museEnv(env), timeout: 60_000 }),
  }),
  doctorInspect(paths, state, env) {
    const rec = state.harnesses?.muse ?? null;
    const warnings = [];
    const det = detectMuse(env);
    if (det.status === 'cold_launcher') {
      const disk = readMuseInstalled(paths);
      const diskDigest = disk.readable && disk.installedPath ? installedPackageDigest(disk.installedPath) : null;
      if (!diskDigest || diskDigest !== rec?.package_digest) {
        return {
          harness: HARNESS_ID,
          status: 'mismatch',
          code: 'GSKILLS_DOCTOR_MISMATCH',
          cli_version: null,
          tested_range: TESTED_RANGE,
          active_path: disk.installedPath ?? null,
          expected_digest: rec?.package_digest ?? null,
          actual_digest: diskDigest,
          message: 'Muse Code\'s cached plugin package at ' + (disk.installedPath ?? '(not recorded)') + ' does not match the bundle this install recorded.',
          fix: 'Run "muse --version" once online, then run install.mjs again from your gskills checkout to refresh the Muse Code plugin.',
          warnings,
        };
      }
      return {
        harness: HARNESS_ID,
        status: 'cli_cold',
        code: null,
        cli_version: null,
        tested_range: TESTED_RANGE,
        message: 'Muse Code launcher is not initialized yet, so gskills doctor skipped running muse to avoid triggering a download.',
        fix: 'Run "muse --version" once online, then run gskills doctor again.',
        warnings,
      };
    }
    if (det.status !== 'ok') {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_HARNESS_NOT_FOUND',
        cli_version: null,
        tested_range: TESTED_RANGE,
        message: 'muse is not on PATH, so Muse Code\'s installed plugin could not be verified.',
        fix: 'Put muse on PATH, then run gskills doctor again.',
        warnings,
      };
    }
    if (!inTestedRange(det.version, TESTED_RANGE)) {
      warnings.push({
        code: 'untested_version',
        message: 'Muse Code ' + det.version + ' is outside the tested range (' + TESTED_RANGE + ').',
      });
    }
    const listRes = run(det.bin, ['plugins', 'list', '--json'], { env: museEnv(env), cwd: env.HOME, timeout: 10_000 });
    if (listRes.error?.code === 'ETIMEDOUT' || listRes.status === -1) {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_PLUGIN_INSTALL_FAILED',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        message: 'muse plugins list --json timed out after 10s.',
        fix: 'Run "muse plugins list --json" to inspect Muse Code, then run gskills doctor again.',
        warnings,
      };
    }
    if (listRes.status !== 0) {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_PLUGIN_INSTALL_FAILED',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        message: 'muse plugins list --json failed (' + ((listRes.stderr || listRes.stdout).trim() || 'exit ' + listRes.status) + ').',
        fix: 'Run "muse plugins list --json" to see why it failed, then run gskills doctor again.',
        warnings,
      };
    }
    let listDoc;
    try { listDoc = JSON.parse(listRes.stdout); } catch {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_PLUGIN_INSTALL_FAILED',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        message: 'muse plugins list --json did not return valid JSON.',
        fix: 'Run "muse plugins list --json" to inspect Muse Code.',
        warnings,
      };
    }
    const plugins = Array.isArray(listDoc?.plugins) ? listDoc.plugins : [];
    const active = plugins.find((p) => (!p?.active_scope || p.active_scope === 'installed-plugin') && (p?.record?.id ?? p?.plugin?.id ?? p?.installed?.id ?? p?.id) === PLUGIN) ?? null;
    if (!active) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        message: 'Muse Code does not list the gskills plugin "' + PLUGIN + '" in "muse plugins list --json".',
        fix: 'Run install.mjs again from your gskills checkout to reinstall the Muse Code plugin.',
        warnings,
      };
    }
    const activeRec = active.record ?? active.installed ?? active;
    const activePath = resolveMuseCachePath(paths, activeRec?.cache_path);
    const enabled = activeRec?.enabled !== undefined ? activeRec.enabled !== false : true;
    const catalog = measureMuseCatalog(det.bin, env, 10_000);
    if (catalog.ok && catalog.warning) warnings.push(catalog.warning);
    const actualDigest = activePath ? installedPackageDigest(activePath) : null;
    const expectedDigest = rec?.package_digest ?? null;
    if (active.valid === false || (enabled && active.active === false) || !actualDigest || (expectedDigest && actualDigest !== expectedDigest)) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        enabled,
        active_path: activePath,
        expected_digest: expectedDigest,
        actual_digest: actualDigest,
        ...(catalog.ok ? { catalog_bytes: catalog.totalBytes, catalog_limit_bytes: CATALOG_LIMIT_BYTES, catalog_skill_count: catalog.totalSkills, catalog_over_limit: catalog.overLimit } : {}),
        message: 'Muse Code\'s cached plugin package at ' + (activePath ?? '(unknown)') + ' does not match the bundle this install recorded.',
        fix: 'Run install.mjs again from your gskills checkout to refresh the Muse Code plugin.',
        warnings,
      };
    }
    return {
      harness: HARNESS_ID,
      status: enabled ? 'ok' : 'disabled',
      code: null,
      cli_version: det.version,
      tested_range: TESTED_RANGE,
      enabled,
      active_path: activePath,
      package_digest: actualDigest,
      skills_count: Object.keys(rec?.skill_digests ?? {}).length,
      ...(catalog.ok ? { catalog_bytes: catalog.totalBytes, catalog_limit_bytes: CATALOG_LIMIT_BYTES, catalog_skill_count: catalog.totalSkills, catalog_over_limit: catalog.overLimit } : {}),
      message: enabled
        ? 'Muse Code plugin gsk is active and matches its recorded digest.'
        : 'Muse Code plugin gsk matches its recorded digest (currently disabled by user).',
      warnings,
    };
  },
});
