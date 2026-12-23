import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { InstallRun } from '../../lib/install/install-run.mjs';
import { openclawHome } from '../../lib/install/openclaw.mjs';
import {
  detachOpenclawPlugin, inspectOpenclawPlugin, inspectOpenclawPluginRegistration,
  installOpenclawPlugin, OPENCLAW_RESOLVER_PLUGIN_ID, preflightOpenclawPlugin,
} from '../../lib/install/openclaw-plugin.mjs';
import { gskillsPaths, sha256 } from '../../lib/install/util.mjs';
import { isolatedPath, makeEnv, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(30_000);

const PLUGIN_ID = OPENCLAW_RESOLVER_PLUGIN_ID;
const BASE_FILES = { 'package.json': '{}', 'openclaw.plugin.json': JSON.stringify({ id: PLUGIN_ID }), 'worker.js': '// w', 'index.js': '// i' };

const catchErr = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const catchAsync = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

function makeFixture(label, { openclawHomeRel = null, extraEnv = {}, cliScript = null } = {}) {
  const root = testDir(label);
  const env = makeEnv(root, { OPENCLAW_STATE_DIR: path.join(root, 'oc-state'), ...extraEnv });
  if (openclawHomeRel) { env.OPENCLAW_HOME = path.join(root, openclawHomeRel); fs.mkdirSync(env.OPENCLAW_HOME, { recursive: true }); }
  const paths = gskillsPaths(env);
  const stateDir = env.OPENCLAW_STATE_DIR;
  const pluginDir = path.join(paths.plugins, 'openclaw', PLUGIN_ID);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  const logFile = path.join(root, 'cli.log');
  const binDir = cliScript !== null ? shimBin(root, { openclaw: cliScript(root, logFile) }) : null;
  env.PATH = isolatedPath(binDir ? [binDir] : []);
  return { root, env, paths, stateDir, pluginDir, logFile };
}

function writeOcConfig(stateDir, doc) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'openclaw.json'), typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2));
}

function writePluginManifest(dir, id = PLUGIN_ID) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'openclaw.plugin.json'), JSON.stringify({ id, name: id }));
}

function writeManagedFiles(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  const digests = {};
  for (const [name, body] of Object.entries(files)) { fs.writeFileSync(path.join(dir, name), body); digests[name] = sha256(body); }
  return digests;
}

const readCliLog = (logFile) => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : []);
const readCfg = (stateDir) => JSON.parse(fs.readFileSync(path.join(stateDir, 'openclaw.json'), 'utf8'));
const withCli = (f, opts) => { f.env.PATH = isolatedPath([shimBin(f.root, { openclaw: makeStatefulOpenclawCli({ stateDir: f.stateDir, ...opts })(f.root, f.logFile) })]); };

// Stateful openclaw CLI stand-in backed by openclaw.json with inspect/failure hooks.
function makeStatefulOpenclawCli({ stateDir, inspectMode = 'config', inspectRoot = null, failStep = null, timeoutStep = null } = {}) {
  const script = [
    "const fs = require('node:fs'), path = require('node:path');",
    'const args = process.argv.slice(2), cfgPath = path.join(' + JSON.stringify(stateDir) + ", 'openclaw.json');",
    'const inspectMode = ' + JSON.stringify(inspectMode) + ', inspectRoot = ' + JSON.stringify(inspectRoot) + ', failStep = ' + JSON.stringify(failStep) + ', timeoutStep = ' + JSON.stringify(timeoutStep) + ';',
    "const readDoc = () => (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {}), writeDoc = (d) => fs.writeFileSync(cfgPath, JSON.stringify(d, null, 2));",
    "const joined = args.join(' ');",
    'if (timeoutStep && joined.includes(timeoutStep)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000); process.exit(0); }',
    "if (failStep && joined.includes(failStep)) { process.stderr.write('simulated failure: ' + joined + '\\n'); process.exit(2); }",
    "if (args[0] === 'plugins' && args[1] === 'inspect') {",
    "  if (inspectMode === 'not_found') { process.stderr.write('Plugin not found: ' + args[2] + '\\n'); process.exit(1); }",
    "  if (inspectMode === 'crash_empty') process.exit(1);",
    "  if (inspectMode === 'hard_err_not_found') { process.stderr.write('Cannot read openclaw.json: file not found\\n'); process.exit(1); }",
    "  if (inspectMode && inspectMode.startsWith('stderr:')) { process.stderr.write(inspectMode.slice(7) + '\\n'); process.exit(1); }",
    "  if (inspectMode && inspectMode.startsWith('json_err:')) { process.stdout.write(inspectMode.slice(9)); process.stderr.write('Plugin not found: ' + args[2] + '\\n'); process.exit(1); }",
    "  if (inspectMode === 'bad_json') { process.stdout.write('{bad'); process.exit(0); }",
    "  if (inspectMode === 'no_root') { process.stdout.write(JSON.stringify({ plugin: { id: args[2], enabled: true } })); process.exit(0); }",
    "  if (inspectMode === 'fixed_root') { process.stdout.write(JSON.stringify({ plugin: { id: args[2], rootDir: inspectRoot, enabled: true }, policy: { allowConversationAccess: true } })); process.exit(0); }",
    '  const doc = readDoc(), id = args[2], inst = doc.plugins?.installs?.[id], root = inst?.installPath || inst?.sourcePath || null;',
    "  if (!root) { process.stderr.write('Plugin not found: ' + id + '\\n'); process.exit(1); }",
    '  const entry = doc.plugins?.entries?.[id] || {};',
    '  process.stdout.write(JSON.stringify({ plugin: { id, rootDir: root, enabled: entry.enabled !== false }, policy: { allowConversationAccess: entry.hooks?.allowConversationAccess === true } })); process.exit(0);',
    '}',
    "if (args[0] === 'plugins' && args[1] === 'install') {",
    "  const linkPath = args.indexOf('--link') >= 0 ? args[args.indexOf('--link') + 1] : null;",
    '  const doc = readDoc(); doc.plugins = doc.plugins || {}; doc.plugins.installs = doc.plugins.installs || {};',
    '  doc.plugins.installs[' + JSON.stringify(PLUGIN_ID) + '] = { installPath: linkPath, sourcePath: linkPath };',
    '  doc.plugins.load = doc.plugins.load || {}; const lp = Array.isArray(doc.plugins.load.paths) ? doc.plugins.load.paths : [];',
    '  if (linkPath && !lp.includes(linkPath)) lp.push(linkPath); doc.plugins.load.paths = lp; writeDoc(doc); process.exit(0);',
    '}',
    "if (args[0] === 'plugins' && args[1] === 'uninstall') { const doc = readDoc(); if (doc.plugins?.installs) delete doc.plugins.installs[args[2]]; writeDoc(doc); process.exit(0); }",
    "if (args[0] === 'plugins' && args[1] === 'enable') { const doc = readDoc(); doc.plugins = doc.plugins || {}; doc.plugins.entries = doc.plugins.entries || {}; doc.plugins.entries[args[2]] = { ...(doc.plugins.entries[args[2]] || {}), enabled: true }; writeDoc(doc); process.exit(0); }",
    "if (args[0] === 'config' && args[1] === 'get') { const doc = readDoc(); process.stdout.write(JSON.stringify(args[2] === 'plugins' ? (doc.plugins ?? {}) : doc)); process.exit(0); }",
    "if (args[0] === 'config' && args[1] === 'set') {",
    "  const doc = readDoc(), parts = args[2].split('.'); let cur = doc;",
    "  for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}; cur = cur[parts[i]]; }",
    "  const raw = args[3]; cur[parts[parts.length - 1]] = args.includes('--json') ? JSON.parse(raw) : (raw === 'true' ? true : raw === 'false' ? false : raw); writeDoc(doc); process.exit(0);",
    '}',
    "if (args[0] === 'config' && args[1] === 'unset') {",
    "  const doc = readDoc(), parts = args[2].split('.'); let cur = doc;",
    "  for (let i = 0; i < parts.length - 1; i++) { if (!cur || typeof cur !== 'object') { cur = null; break; } cur = cur[parts[i]]; }",
    "  if (cur && typeof cur === 'object') delete cur[parts[parts.length - 1]]; writeDoc(doc); process.exit(0);",
    '}',
    'process.exit(0);',
  ].join('\n');
  return (rootDir, logFile) => {
    const jsPath = path.join(rootDir, 'openclaw-shim-' + Math.random().toString(16).slice(2, 8) + '.cjs');
    fs.writeFileSync(jsPath, script);
    return ['printf "%s\\n" "$*" >> ' + JSON.stringify(logFile), 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(jsPath) + ' "$@"'].join('\n');
  };
}

describe('openclawHome export and tilde resolution', () => {
  test('openclawHome honors OPENCLAW_HOME (including ~/ expansion) and falls back to HOME', () => {
    const root = testDir('oc-home'), home = path.join(root, 'home'), custom = path.join(root, 'custom-oc-home');
    expect(openclawHome({ HOME: home })).toBe(home);
    expect(openclawHome({ HOME: home, OPENCLAW_HOME: custom })).toBe(custom);
    expect(openclawHome({ HOME: home, OPENCLAW_HOME: '~/alt-oc' })).toBe(path.join(home, 'alt-oc'));
  });
});

describe('inspectOpenclawPluginRegistration — unified 4-state detector', () => {
  test('classifies none, clean CLI not_found, and ignores unrelated single-file/directory/relative load.paths', () => {
    const f = makeFixture('reg-none', { cliScript: makeStatefulOpenclawCli({ stateDir: '/unused', inspectMode: 'not_found' }) });
    const unrelatedDir = path.join(f.root, 'other-plugin'), unrelatedFile = path.join(f.root, 'single-file-plugin.js');
    writePluginManifest(unrelatedDir, 'other-plugin');
    fs.writeFileSync(unrelatedFile, 'export default {};');
    writeOcConfig(f.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } }, load: { paths: [unrelatedDir, unrelatedFile, './unrelated-rel'] } } });
    const reg = inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: f.pluginDir });
    expect(reg.verdict).toBe('none'); expect(reg.notFound).toBe(true); expect(reg.reason).toBe('cli_not_found');
  });

  test('classifies ours via plugins.installs, ~/ alias with OPENCLAW_HOME, nested load.paths, and CLI fallback', () => {
    const f = makeFixture('reg-ours', { openclawHomeRel: 'oc-home' });
    const tildeDir = path.join(f.env.OPENCLAW_HOME, 'our-plugin');
    writePluginManifest(tildeDir, PLUGIN_ID);

    writeOcConfig(f.stateDir, { plugins: { installs: { [PLUGIN_ID]: { installPath: '~/our-plugin' } } } });
    expect(inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: tildeDir }).verdict).toBe('ours');

    writeOcConfig(f.stateDir, { plugins: { load: { paths: ['~/our-plugin'] } } });
    const r2 = inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: tildeDir });
    expect(r2.verdict).toBe('ours'); expect(r2.oursLoadPaths).toEqual(['~/our-plugin']); expect(r2.canonicalAliases).toEqual(['~/our-plugin']);

    writePluginManifest(f.pluginDir, PLUGIN_ID);
    writeOcConfig(f.stateDir, { plugins: { load: { paths: [path.dirname(f.pluginDir)] } } });
    expect(inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: f.pluginDir }).verdict).toBe('ours');

    const cliF = makeFixture('reg-ours-cli', { openclawHomeRel: 'oc-home', cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, inspectMode: 'fixed_root', inspectRoot: '~/our-plugin' }) });
    const cliTarget = path.join(cliF.env.OPENCLAW_HOME, 'our-plugin');
    fs.mkdirSync(cliTarget, { recursive: true });
    writeOcConfig(cliF.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    const r4 = inspectOpenclawPluginRegistration({ env: cliF.env, stateDir: cliF.stateDir, pluginDir: cliTarget });
    expect(r4.verdict).toBe('ours');
    expect(r4.source).toBe('cli');
  });

  test('classifies foreign across plugins.installs, direct/nested/~/relative load.paths, extensions dir, and CLI', () => {
    const f = makeFixture('reg-foreign', { openclawHomeRel: 'oc-home' });
    const foreignDir = path.join(f.env.OPENCLAW_HOME, 'foreign-resolver');
    writePluginManifest(foreignDir, PLUGIN_ID);

    const check = (cfg, expectedSrc) => {
      writeOcConfig(f.stateDir, cfg);
      const reg = inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: f.pluginDir });
      expect(reg.verdict).toBe('foreign');
      if (expectedSrc) expect(reg.source).toBe(expectedSrc);
      return reg;
    };
    check({ plugins: { installs: { [PLUGIN_ID]: { installPath: foreignDir } } } }, 'plugins.installs');
    check({ plugins: { load: { paths: ['~/foreign-resolver'] } } }, 'plugins.load.paths');

    const parentScan = path.join(f.root, 'scan-root');
    writePluginManifest(path.join(parentScan, PLUGIN_ID), PLUGIN_ID);
    check({ plugins: { load: { paths: [parentScan] } } }, 'plugins.load.paths');

    writePluginManifest(path.join(f.stateDir, 'rel-foreign'), PLUGIN_ID);
    check({ plugins: { load: { paths: ['./rel-foreign'] } } }, 'plugins.load.paths');

    expect(check({ plugins: { load: { paths: [f.pluginDir, foreignDir] } } }, 'plugins.load.paths').pointsAtOurs).toBe(true);

    // Renamed parent load.paths subdir and renamed extensions/ subdir declaring our pluginId
    writePluginManifest(path.join(parentScan, 'custom-renamed'), PLUGIN_ID);
    fs.rmSync(path.join(parentScan, PLUGIN_ID), { recursive: true, force: true });
    check({ plugins: { load: { paths: [parentScan] } } }, 'plugins.load.paths');

    const extForeign = path.join(f.stateDir, 'extensions', 'custom-ext-dir');
    writePluginManifest(extForeign, PLUGIN_ID);
    check({ plugins: {} }, 'extensions_dir');
    fs.rmSync(extForeign, { recursive: true, force: true });

    const cliF = makeFixture('reg-foreign-cli', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, inspectMode: 'fixed_root', inspectRoot: foreignDir }) });
    // Gateway-relative load.path whose name does not contain pluginId still probes CLI
    writeOcConfig(cliF.stateDir, { plugins: { load: { paths: ['./custom-resolver'] } } });
    expect(inspectOpenclawPluginRegistration({ env: cliF.env, stateDir: cliF.stateDir, pluginDir: cliF.pluginDir }).verdict).toBe('foreign');
    writeOcConfig(cliF.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    const rCli = inspectOpenclawPluginRegistration({ env: cliF.env, stateDir: cliF.stateDir, pluginDir: cliF.pluginDir });
    expect(rCli.verdict).toBe('foreign');
    expect(rCli.source).toBe('cli');
  });

  test('fails closed as unverifiable on corrupt config, missing/timeout/crashing/no-root/relative CLI, and unsafe manifests', () => {
    const f = makeFixture('reg-unverifiable');
    writeOcConfig(f.stateDir, '{bad json');
    expect(inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: f.pluginDir }).verdict).toBe('unverifiable');

    writeOcConfig(f.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    let reg = inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: f.pluginDir });
    expect(reg.verdict).toBe('unverifiable');
    expect(reg.reason).toBe('openclaw_missing');

    const fTimeout = makeFixture('reg-timeout', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, timeoutStep: 'plugins inspect' }) });
    writeOcConfig(fTimeout.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    reg = inspectOpenclawPluginRegistration({ env: fTimeout.env, stateDir: fTimeout.stateDir, pluginDir: fTimeout.pluginDir, timeout: 150 });
    expect(reg.verdict).toBe('unverifiable');
    expect(reg.timedOut).toBe(true);
    expect(reg.notFound).toBe(false);

    const fCrash = makeFixture('reg-crash', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, inspectMode: 'crash_empty' }) });
    writeOcConfig(fCrash.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    const inspCrash = inspectOpenclawPlugin(path.join(fCrash.env.PATH.split(':')[0], 'openclaw'), fCrash.env);
    expect(inspCrash.ok).toBe(false);
    expect(inspCrash.notFound).toBe(false);
    expect(inspectOpenclawPluginRegistration({ env: fCrash.env, stateDir: fCrash.stateDir, pluginDir: fCrash.pluginDir }).reason).toBe('cli_error');

    for (const [lbl, cliOpts] of [['noroot', { inspectMode: 'no_root' }], ['relroot', { inspectMode: 'fixed_root', inspectRoot: './relative/plugin' }], ['jsonerr-str', { inspectMode: 'json_err:{"ok":false,"found":false,"error":"db locked"}' }], ['jsonerr-obj', { inspectMode: 'json_err:{"ok":false,"error":{"message":"gateway socket error"}}' }]]) {
      const cf = makeFixture('reg-' + lbl, { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, ...cliOpts }) });
      writeOcConfig(cf.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
      expect(inspectOpenclawPluginRegistration({ env: cf.env, stateDir: cf.stateDir, pluginDir: cf.pluginDir }).verdict).toBe('unverifiable');
    }

    const symDir = path.join(f.root, 'sym-mf'), outsideTarget = path.join(f.root, 'outside.json');
    fs.mkdirSync(symDir, { recursive: true }); fs.writeFileSync(outsideTarget, JSON.stringify({ id: 'other' }));
    fs.symlinkSync(outsideTarget, path.join(symDir, 'openclaw.plugin.json'));
    const bigDir = path.join(f.root, 'big-mf'); fs.mkdirSync(bigDir, { recursive: true });
    fs.writeFileSync(path.join(bigDir, 'openclaw.plugin.json'), '{"id":"other","pad":"' + 'x'.repeat(70_000) + '"}');
    const badDir = path.join(f.root, 'corrupt-mf'); fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'openclaw.plugin.json'), '{not json');
    const fifoDir = path.join(f.root, 'fifo-mf'); fs.mkdirSync(fifoDir, { recursive: true });
    const hasFifo = spawnSync('mkfifo', [path.join(fifoDir, 'openclaw.plugin.json')]).status === 0;
    // Circular symlink (ELOOP) and symlinked single-file plugin matching pluginId -> unverifiable without throwing
    const loopA = path.join(f.root, 'loop-a'), loopB = path.join(f.root, 'loop-b');
    fs.symlinkSync(loopB, loopA); fs.symlinkSync(loopA, loopB);
    const realJs = path.join(f.root, 'real-plugin.js'), symJs = path.join(f.root, PLUGIN_ID + '.js');
    fs.writeFileSync(realJs, 'export default {};'); fs.symlinkSync(realJs, symJs);
    const unsafeLoadPaths = [symDir, bigDir, badDir, loopA, symJs, ...(hasFifo ? [fifoDir] : []), './plugins/' + PLUGIN_ID];
    for (const lp of unsafeLoadPaths) {
      writeOcConfig(f.stateDir, { plugins: { load: { paths: [lp] } } });
      expect(inspectOpenclawPluginRegistration({ env: f.env, stateDir: f.stateDir, pluginDir: f.pluginDir }).verdict).toBe('unverifiable');
    }

    // Id-only not-found strings match cleanly; non-plugin & path-embedded strings fail closed
    for (const msg of [PLUGIN_ID + ' not found', PLUGIN_ID + ' is not installed']) {
      const fPos = makeFixture('reg-nf-pos', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, inspectMode: 'stderr:' + msg }) });
      writeOcConfig(fPos.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
      const rPos = inspectOpenclawPluginRegistration({ env: fPos.env, stateDir: fPos.stateDir, pluginDir: fPos.pluginDir });
      expect(rPos.verdict).toBe('none'); expect(rPos.notFound).toBe(true);
    }
    for (const msg of ['sh: 1: node: not found', 'Error: Config file /etc/openclaw.json not found', 'Error: Module openclaw-core not found', '/tmp/' + PLUGIN_ID + '/openclaw.plugin.json not found', PLUGIN_ID + '\nsh: 1: node: not found', 'Loading plugin\nnot found', 'Error: unknown plugin-config', 'Error: no such plugin/file', 'Error: $include target for ' + PLUGIN_ID + ' not found', 'Error: plugin manifest /x/openclaw.plugin.json not found', 'Error: plugin config file not found', 'Error loading plugin ' + PLUGIN_ID + ': dep x not installed', 'Error: unknown plugin: other-plugin', 'Warning: plugin ' + PLUGIN_ID + ' not found']) {
      const fMsg = makeFixture('reg-nf-neg', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, inspectMode: 'stderr:' + msg }) });
      writeOcConfig(fMsg.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
      const rMsg = inspectOpenclawPluginRegistration({ env: fMsg.env, stateDir: fMsg.stateDir, pluginDir: fMsg.pluginDir });
      expect(rMsg.verdict).toBe('unverifiable'); expect(rMsg.notFound).toBe(false);
    }
    // Symlinked pluginDir->decoy: own path still matches ours; decoy path stays foreign
    const fSymReg = makeFixture('reg-sym-leaf'), decoyReg = path.join(fSymReg.root, 'decoy');
    writePluginManifest(decoyReg, PLUGIN_ID);
    fs.rmSync(fSymReg.pluginDir, { recursive: true, force: true }); fs.symlinkSync(decoyReg, fSymReg.pluginDir);
    writeOcConfig(fSymReg.stateDir, { plugins: { installs: { [PLUGIN_ID]: { installPath: fSymReg.pluginDir } }, load: { paths: [fSymReg.pluginDir] } } });
    expect(inspectOpenclawPluginRegistration({ env: fSymReg.env, stateDir: fSymReg.stateDir, pluginDir: fSymReg.pluginDir }).verdict).toBe('ours');
    writeOcConfig(fSymReg.stateDir, { plugins: { installs: { [PLUGIN_ID]: { installPath: decoyReg } } } });
    expect(inspectOpenclawPluginRegistration({ env: fSymReg.env, stateDir: fSymReg.stateDir, pluginDir: fSymReg.pluginDir }).verdict).toBe('foreign');
  });
});

describe('All OpenClaw plugin mutation sites fail closed with non-destructive foreign fixes', () => {
  test('preflightOpenclawPlugin blocks foreign (no uninstall in fix) & unverifiable/timeout, allows clean CLI not_found', () => {
    const f = makeFixture('preflight'), foreignDir = path.join(f.root, 'user-custom-plugin');
    writePluginManifest(foreignDir, PLUGIN_ID);
    writeOcConfig(f.stateDir, { plugins: { load: { paths: [foreignDir] } } });
    const eForeign = catchErr(() => preflightOpenclawPlugin(f.paths, f.env, f.stateDir));
    expect(eForeign?.code).toBe('GSKILLS_PLUGIN_CONFLICT'); expect(eForeign?.retries).toBe(0); expect(eForeign?.fix).not.toContain('openclaw plugins uninstall');

    const fClean = makeFixture('preflight-notfound', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, inspectMode: 'not_found' }) });
    writeOcConfig(fClean.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    const pre = preflightOpenclawPlugin(fClean.paths, fClean.env, fClean.stateDir);
    expect(pre.alreadyRegistered).toBe(false); expect(pre.registrationVerdict).toBe('none');

    const fTo = makeFixture('preflight-timeout', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, timeoutStep: 'plugins inspect' }) });
    writeOcConfig(fTo.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    const eTo = catchErr(() => preflightOpenclawPlugin(fTo.paths, fTo.env, fTo.stateDir, { timeout: 150 }));
    expect(eTo?.code).toBe('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED'); expect(eTo?.retries).toBe(2);

    const fHard = makeFixture('preflight-hard-err', { cliScript: makeStatefulOpenclawCli({ stateDir: f.stateDir, inspectMode: 'hard_err_not_found' }) });
    writeOcConfig(fHard.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    expect(catchErr(() => preflightOpenclawPlugin(fHard.paths, fHard.env, fHard.stateDir))?.code).toBe('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');
  });

  test('detachOpenclawPlugin refuses foreign & unverifiable without --force and cleans ours with orphan temp tolerance', () => {
    const f = makeFixture('detach-guard', { cliScript: makeStatefulOpenclawCli({ stateDir: '/unused' }) });
    const foreignDir = path.join(f.root, 'foreign-plugin');
    writePluginManifest(foreignDir, PLUGIN_ID);
    const digests = writeManagedFiles(f.pluginDir, BASE_FILES);
    writeOcConfig(f.stateDir, { plugins: { load: { paths: [foreignDir] } } });
    const rForeign = detachOpenclawPlugin(f.paths, f.env, { plugin_dir: f.pluginDir, state_dir: f.stateDir, plugin_file_digests: digests });
    expect(rForeign.ok).toBe(false); expect(rForeign.verdict).toBe('foreign'); expect(rForeign.fix).not.toContain('openclaw plugins uninstall'); expect(readCliLog(f.logFile)).toEqual([]);

    const fUnv = makeFixture('detach-unv'), digestsUnv = writeManagedFiles(fUnv.pluginDir, BASE_FILES);
    writeOcConfig(fUnv.stateDir, { plugins: { entries: { [PLUGIN_ID]: { enabled: true } } } });
    const rUnv = detachOpenclawPlugin(fUnv.paths, fUnv.env, { plugin_dir: fUnv.pluginDir, state_dir: fUnv.stateDir, plugin_file_digests: digestsUnv });
    expect(rUnv.ok).toBe(false); expect(rUnv.verdict).toBe('unverifiable');

    const fOurs = makeFixture('detach-ours', { openclawHomeRel: 'oc-home' });
    const oursDir = path.join(fOurs.env.OPENCLAW_HOME, 'ours-plugin');
    const oursDigests = writeManagedFiles(oursDir, BASE_FILES);
    fs.writeFileSync(path.join(oursDir, 'index.js.gskills-tmp-999-abc'), 'partial');
    withCli(fOurs);
    writeOcConfig(fOurs.stateDir, { plugins: { installs: { [PLUGIN_ID]: { installPath: oursDir } }, entries: { [PLUGIN_ID]: { enabled: true } }, load: { paths: ['~/ours-plugin'] } } });
    const rOurs = detachOpenclawPlugin(fOurs.paths, fOurs.env, { plugin_dir: oursDir, state_dir: fOurs.stateDir, plugin_file_digests: oursDigests });
    expect(rOurs.ok).toBe(true); expect(fs.existsSync(oursDir)).toBe(false);
    expect(readCfg(fOurs.stateDir).plugins?.load?.paths).toBeUndefined();

    // Relative load.path cleanup (resolvable cleans; unresolvable active in CLI refuses before deleting)
    const fRel = makeFixture('detach-rel-load'), relDigests = writeManagedFiles(fRel.pluginDir, BASE_FILES);
    withCli(fRel, { inspectMode: 'fixed_root', inspectRoot: fRel.pluginDir });
    writeOcConfig(fRel.stateDir, { plugins: { load: { paths: [path.relative(fRel.stateDir, fRel.pluginDir)] } } });
    expect(detachOpenclawPlugin(fRel.paths, fRel.env, { plugin_dir: fRel.pluginDir, state_dir: fRel.stateDir, plugin_file_digests: relDigests }).ok).toBe(true);
    expect(fs.existsSync(fRel.pluginDir)).toBe(false); expect(readCfg(fRel.stateDir).plugins?.load?.paths).toBeUndefined();

    const fRelUnres = makeFixture('detach-rel-unres'), relUnresDigests = writeManagedFiles(fRelUnres.pluginDir, BASE_FILES);
    withCli(fRelUnres, { inspectMode: 'fixed_root', inspectRoot: fRelUnres.pluginDir });
    writeOcConfig(fRelUnres.stateDir, { plugins: { load: { paths: ['./other-cwd/' + PLUGIN_ID] } } });
    expect(detachOpenclawPlugin(fRelUnres.paths, fRelUnres.env, { plugin_dir: fRelUnres.pluginDir, state_dir: fRelUnres.stateDir, plugin_file_digests: relUnresDigests }).ok).toBe(false);
    expect(fs.existsSync(fRelUnres.pluginDir)).toBe(true);

    // Forced detach over symlinked pluginDir->decoyDir preserves decoyDir in plugins.load.paths
    const fSym = makeFixture('detach-sym-force'), decoyDir = path.join(fSym.root, 'decoy'), keepDir = path.join(fSym.root, 'keep');
    fs.mkdirSync(decoyDir, { recursive: true }); fs.mkdirSync(keepDir, { recursive: true });
    fs.rmSync(fSym.pluginDir, { recursive: true, force: true }); fs.symlinkSync(decoyDir, fSym.pluginDir);
    withCli(fSym);
    writeOcConfig(fSym.stateDir, { plugins: { load: { paths: [fSym.pluginDir, decoyDir, keepDir] } } });
    expect(detachOpenclawPlugin(fSym.paths, fSym.env, { plugin_dir: fSym.pluginDir, state_dir: fSym.stateDir }, { force: true }).ok).toBe(true);
    expect(readCfg(fSym.stateDir).plugins.load.paths).toEqual([decoyDir, keepDir]);
    // Offline forced detach succeeds without openclaw on PATH when config is absent or unrelated
    fs.mkdirSync(path.dirname(fSym.pluginDir), { recursive: true }); fs.symlinkSync(decoyDir, fSym.pluginDir); fSym.env.PATH = isolatedPath([]);
    expect(detachOpenclawPlugin(fSym.paths, fSym.env, { plugin_dir: fSym.pluginDir, state_dir: fSym.stateDir }, { force: true }).ok).toBe(true);
    fs.rmSync(path.join(fSym.stateDir, 'openclaw.json'), { force: true }); writeManagedFiles(fSym.pluginDir, BASE_FILES);
    expect(detachOpenclawPlugin(fSym.paths, fSym.env, { plugin_dir: fSym.pluginDir, state_dir: fSym.stateDir, openclaw_delivery: 'plugin' }, { force: true }).ok).toBe(true);

    // Non-zero uninstall exit fails closed both on CLI-only and when plugins.installs remains; parent container load.path still active also fails closed
    const fNoCfg = makeFixture('detach-cli-fail'), noCfgDigests = writeManagedFiles(fNoCfg.pluginDir, BASE_FILES);
    withCli(fNoCfg, { inspectMode: 'fixed_root', inspectRoot: fNoCfg.pluginDir, failStep: 'plugins uninstall' });
    expect(detachOpenclawPlugin(fNoCfg.paths, fNoCfg.env, { plugin_dir: fNoCfg.pluginDir, state_dir: fNoCfg.stateDir, plugin_file_digests: noCfgDigests }).ok).toBe(false);
    expect(fs.existsSync(fNoCfg.pluginDir)).toBe(true);
    withCli(fNoCfg, { inspectMode: 'not_found', failStep: 'plugins uninstall' });
    writeOcConfig(fNoCfg.stateDir, { plugins: { installs: { [PLUGIN_ID]: { installPath: fNoCfg.pluginDir } } } });
    expect(detachOpenclawPlugin(fNoCfg.paths, fNoCfg.env, { plugin_dir: fNoCfg.pluginDir, state_dir: fNoCfg.stateDir, plugin_file_digests: noCfgDigests }).ok).toBe(false);
    withCli(fNoCfg, { inspectMode: 'fixed_root', inspectRoot: fNoCfg.pluginDir });
    writeOcConfig(fNoCfg.stateDir, { plugins: { load: { paths: [path.dirname(fNoCfg.pluginDir)] } } });
    expect(detachOpenclawPlugin(fNoCfg.paths, fNoCfg.env, { plugin_dir: fNoCfg.pluginDir, state_dir: fNoCfg.stateDir, plugin_file_digests: noCfgDigests }).ok).toBe(false);
  });

  test('installOpenclawPlugin after a stop fails closed on foreign ~/ rootDir, missing rootDir, and CLI timeout', async () => {
    const runAgain = async (label, cliOpts, extra = {}) => {
      const f = makeFixture(label, { openclawHomeRel: 'oc-home' });
      f.env.PATH = isolatedPath([shimBin(f.root, { openclaw: makeStatefulOpenclawCli({ stateDir: f.stateDir, ...cliOpts })(f.root, f.logFile) })]);
      writeOcConfig(f.stateDir, { plugins: {} });
      const bundleDir = path.join(f.root, 'bundle'); fs.mkdirSync(bundleDir, { recursive: true });
      const progress = new InstallRun(f.paths);
      progress.willWrite({ [path.join(f.pluginDir, 'index.js')]: 'a'.repeat(64) });
      const err = await catchAsync(() => installOpenclawPlugin(f.paths, f.env, { stateDir: f.stateDir, stateRoot: f.paths.gskills, bundle: { sha256: 'a'.repeat(64), dir: bundleDir }, progress, ...extra }));
      expect(readCliLog(f.logFile).some((l) => l.startsWith('plugins install'))).toBe(false);
      expect(fs.readdirSync(f.pluginDir)).toEqual([]);
      return err;
    };

    const eForeign = await runAgain('inst-again-foreign', { inspectMode: 'fixed_root', inspectRoot: '~/other-resolver' });
    expect(eForeign?.code).toBe('GSKILLS_PLUGIN_CONFLICT');
    expect(eForeign?.fix).not.toContain('openclaw plugins uninstall');

    expect((await runAgain('inst-again-noroot', { inspectMode: 'no_root' }))?.code).toBe('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');

    const eTo = await runAgain('inst-again-timeout', { timeoutStep: 'plugins inspect' }, { timeout: 150 });
    expect(eTo?.code).toBe('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');
    expect(eTo?.retries).toBe(2);
  });
});
