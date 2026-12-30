import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  OPENCLAW_PLUGIN_FILES,
  OPENCLAW_PLUGIN_ID,
  detectPendingRestart,
  detachOpenclawMetaSkill,
  detachOpenclawPlugin,
  installOpenclawPlugin,
  migrateLegacyBulkWorkspace,
  renderOpenclawMetaSkill,
  stageOpenclawPlugin,
} from '../../lib/install/openclaw-plugin.mjs';
import { folderInventoryDigest } from '../../lib/install/folder-host.mjs';
import { installNoticePlugin, NOTICE_PLUGIN_ID, noticePluginDir, removeNoticePlugin } from '../../lib/install/openclaw-notice.mjs';
import { ensureResolverBundle, pruneResolverBundles } from '../../lib/install/resolver.mjs';
import { gskillsPaths, readJson, sha256, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { bun, installEverySet as install, makeEnv, makeSource, REPO, run, shimBin, testDir } from './helpers.mjs';
const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');

setDefaultTimeout(120_000);

// The program the skill in an OpenClaw workspace tells the agent to run.
const skillCommand = (ws) => fs.readFileSync(path.join(ws, 'skills', 'gskills', 'SKILL.md'), 'utf8').match(/^'(.+)' skills resolve/m)?.[1];

function whichReal(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

/**
 * Stateful fake openclaw CLI stand-in implementing the real OpenClaw 2026.12.x
 * plugin CLI surface: --version, plugins install --link, plugins enable,
 * plugins uninstall, plugins inspect --runtime --json, config get/set/unset,
 * gateway status --json.
 */
function makeFakeOpenclawEnv(label, {
  initialConfig = {},
  gatewayRunning = false,
  timeoutOnStep = null,
  failUninstall = false,
  denyPlugin = false,
  foreignPluginPath = null,
} = {}) {
  const root = testDir(label);
  const home = path.join(root, 'home');
  const ocState = path.join(home, '.openclaw');
  const gskillsHome = path.join(root, 'gskills-home');
  const ws = path.join(ocState, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  const cfgPath = path.join(ocState, 'openclaw.json');
  const cfgDoc = structuredClone(initialConfig);
  cfgDoc.agents ??= { defaults: { workspace: ws } };
  if (denyPlugin) {
    cfgDoc.plugins ??= {};
    cfgDoc.plugins.deny = [...new Set([...(cfgDoc.plugins.deny ?? []), OPENCLAW_PLUGIN_ID])];
  }
  if (foreignPluginPath) {
    cfgDoc.plugins ??= {};
    cfgDoc.plugins.load ??= {};
    cfgDoc.plugins.load.paths = [...new Set([...(cfgDoc.plugins.load.paths ?? []), foreignPluginPath])];
    cfgDoc.plugins.entries ??= {};
    cfgDoc.plugins.entries[OPENCLAW_PLUGIN_ID] = { enabled: true };
    cfgDoc.plugins.installs ??= {};
    cfgDoc.plugins.installs[OPENCLAW_PLUGIN_ID] = { source: 'path', installPath: foreignPluginPath, sourcePath: foreignPluginPath };
  }
  writeJson(cfgPath, cfgDoc);

  const stateFile = path.join(root, 'fake-oc-calls.json');
  writeJson(stateFile, { timeoutConsumed: false });

  const stubScript = path.join(root, 'fake-openclaw.mjs');
  fs.writeFileSync(stubScript, [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const cfgPath = ' + JSON.stringify(cfgPath) + ';',
    'const stateFile = ' + JSON.stringify(stateFile) + ';',
    'const gatewayRunning = ' + JSON.stringify(gatewayRunning) + ';',
    'const timeoutOnStep = ' + JSON.stringify(timeoutOnStep) + ';',
    'const failUninstall = ' + JSON.stringify(failUninstall) + ';',
    'const args = process.argv.slice(2);',
    'const tracker = JSON.parse(fs.readFileSync(stateFile, "utf8"));',
    'const loadCfg = () => JSON.parse(fs.readFileSync(cfgPath, "utf8"));',
    'const saveCfg = (c) => fs.writeFileSync(cfgPath, JSON.stringify(c, null, 2));',
    'const getPath = (obj, dotted) => dotted.split(".").reduce((cur, k) => (cur && typeof cur === "object" ? cur[k] : undefined), obj);',
    'const setPath = (obj, dotted, val) => { const parts = dotted.split("."); let cur = obj; for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {}; cur = cur[parts[i]]; } cur[parts[parts.length - 1]] = val; };',
    'const unsetPath = (obj, dotted) => { const parts = dotted.split("."); let cur = obj; for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") return; cur = cur[parts[i]]; } delete cur[parts[parts.length - 1]]; };',
    'if (args[0] === "--version") { console.log("OpenClaw 2026.12.7 (standin)"); process.exit(0); }',
    'if (args[0] === "gateway" && args[1] === "status") { console.log(JSON.stringify({ running: gatewayRunning, state: gatewayRunning ? "running" : "stopped" })); process.exit(0); }',
    'if (args[0] === "config" && args[1] === "get") { const v = getPath(loadCfg(), args[2]); if (v === undefined) process.exit(1); console.log(JSON.stringify(v)); process.exit(0); }',
    'if (args[0] === "config" && args[1] === "set") {',
    '  const c = loadCfg();',
    '  const raw = args[3];',
    '  const val = (args.includes("--json") || args.includes("--strict-json") || raw === "true" || raw === "false") ? JSON.parse(raw) : raw;',
    '  setPath(c, args[2], val);',
    '  saveCfg(c);',
    '  process.exit(0);',
    '}',
    'if (args[0] === "config" && args[1] === "unset") { const c = loadCfg(); unsetPath(c, args[2]); saveCfg(c); process.exit(0); }',
    'if (args[0] === "plugins" && args[1] === "install") {',
    '  const linkIdx = args.indexOf("--link");',
    '  const dir = linkIdx >= 0 ? args[linkIdx + 1] : args[2];',
    '  const c = loadCfg();',
    '  c.plugins ??= {};',
    '  c.plugins.load ??= {};',
    '  c.plugins.load.paths = [...new Set([...(c.plugins.load.paths ?? []), dir])];',
    '  c.plugins.entries ??= {};',
    '  const id = JSON.parse(fs.readFileSync(path.join(dir, "openclaw.plugin.json"), "utf8")).id;',
    '  c.plugins.entries[id] = { ...(c.plugins.entries[id] ?? {}), enabled: true };',
    '  c.plugins.installs ??= {};',
    '  c.plugins.installs[id] = { source: "path", sourcePath: dir, installPath: dir };',
    '  saveCfg(c);',
    '  if (timeoutOnStep === "install" && !tracker.timeoutConsumed) {',
    '    tracker.timeoutConsumed = true;',
    '    fs.writeFileSync(stateFile, JSON.stringify(tracker, null, 2));',
    '    process.kill(process.pid, "SIGTERM");',
    '  }',
    '  console.log("Installed linked plugin");',
    '  process.exit(0);',
    '}',
    'if (args[0] === "plugins" && args[1] === "enable") {',
    '  const id = args[2];',
    '  const c = loadCfg();',
    '  c.plugins ??= {}; c.plugins.entries ??= {};',
    '  c.plugins.entries[id] = { ...(c.plugins.entries[id] ?? {}), enabled: true };',
    '  saveCfg(c);',
    '  process.exit(0);',
    '}',
    'if (args[0] === "plugins" && args[1] === "uninstall") {',
    '  if (failUninstall) { console.error("simulated uninstall failure"); process.exit(1); }',
    '  const id = args[2];',
    '  const c = loadCfg();',
    '  const instPath = c.plugins?.installs?.[id]?.installPath ?? null;',
    '  if (c.plugins?.installs) delete c.plugins.installs[id];',
    '  if (c.plugins?.load?.paths && instPath) {',
    '    c.plugins.load.paths = c.plugins.load.paths.filter((p) => path.resolve(p) !== path.resolve(instPath));',
    '    if (!c.plugins.load.paths.length) delete c.plugins.load.paths;',
    '  }',
    '  if (c.plugins?.entries?.[id]) c.plugins.entries[id] = { enabled: false };',
    '  saveCfg(c);',
    '  process.exit(0);',
    '}',
    'if (args[0] === "plugins" && args[1] === "inspect") {',
    '  const id = args[2];',
    '  const c = loadCfg();',
    '  const entry = c.plugins?.entries?.[id];',
    '  const inst = c.plugins?.installs?.[id];',
    '  const paths = c.plugins?.load?.paths ?? [];',
    '  const rootDir = inst?.installPath ?? paths.find((p) => fs.existsSync(path.join(p, "openclaw.plugin.json"))) ?? null;',
    '  if (!entry && !rootDir) {',
    '    console.log(JSON.stringify({ ok: false, error: { type: "cli_error", message: "Plugin not found: " + id } }));',
    '    process.exit(1);',
    '  }',
    '  const manifest = rootDir && fs.existsSync(path.join(rootDir, "openclaw.plugin.json")) ? JSON.parse(fs.readFileSync(path.join(rootDir, "openclaw.plugin.json"), "utf8")) : {};',
    '  const hasContracts = Array.isArray(manifest?.contracts?.tools) && manifest.contracts.tools.includes("gskills_read");',
    '  console.log(JSON.stringify({',
    '    plugin: {',
    '      id,',
    '      enabled: entry?.enabled === true,',
    '      status: hasContracts ? "loaded" : "error",',
    '      rootDir,',
    '      source: rootDir ? path.join(rootDir, "index.js") : null,',
    '      toolNames: hasContracts ? ["gskills_read"] : [],',
    '      hookCount: hasContracts ? 4 : 0,',
    '      contracts: manifest.contracts ?? {},',
    '    },',
    '    policy: { allowConversationAccess: entry?.hooks?.allowConversationAccess === true },',
    '    diagnostics: hasContracts ? [] : [{ level: "error", message: "plugin must declare contracts.tools before registering agent tools" }],',
    '    gatewayRuntime: process.env.FAKE_OC_GATEWAY_STATE ? { state: process.env.FAKE_OC_GATEWAY_STATE, ...(process.env.FAKE_OC_LOADED_BUNDLE_SHA ? { bundleSha256: process.env.FAKE_OC_LOADED_BUNDLE_SHA } : {}) } : (gatewayRunning ? { state: "stale" } : null),',
    '    restartRequired: gatewayRunning && !process.env.FAKE_OC_GATEWAY_STATE,',
    '  }));',
    '  process.exit(0);',
    '}',
    'if (args[0] === "agents" && args[1] === "list") { console.log(JSON.stringify([{ id: "main", workspace: ' + JSON.stringify(ws) + ' }])); process.exit(0); }',
    'console.log("{}"); process.exit(0);',
  ].join('\n') + '\n');

  const shim = shimBin(root, {
    openclaw: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(stubScript) + ' "$@"',
  });
  for (const [name, bin] of [
    ['bun', process.execPath],
    ['node', whichReal('node')],
    ['git', whichReal('git')],
    ['env', whichReal('env')],
    ['sh', whichReal('sh')],
    ['bash', whichReal('bash')],
  ]) {
    if (bin && !fs.existsSync(path.join(shim, name))) fs.symlinkSync(bin, path.join(shim, name));
  }

  const env = makeEnv(root, {
    HOME: home,
    OPENCLAW_STATE_DIR: ocState,
    GSKILLS_HOME: gskillsHome,
    PATH: shim,
    CI: '1',
  });
  return { root, home, ocState, gskillsHome, ws, cfgPath, stateFile, env, paths: gskillsPaths(env) };
}

describe('PR 2: OpenClaw linked plugin (gskills-skill-resolver), gskills_read, stdin meta-skill, and PR-1 handoff fixes', () => {
  test('T4 + Guardrail #4 + Handoff #8: fresh standalone OpenClaw defaults to linked plugin, preserves plugins.allow absence, writes compose_max_children=4, handles pending_restart bundle retention, and reports index_fresh', () => {
    const h = makeFakeOpenclawEnv('oc-t4-default', { gatewayRunning: true });
    // Fresh standalone OpenClaw (no --openclaw-workspace, no GBrain) defaults to linked plugin!
    const r = install(REPO, ['--harness', 'openclaw', '--yes', '--no-schedule'], h.env);
    expect(r.status, r.out).toBe(0);

    const ocCfg = readJson(h.cfgPath);
    // CRITICAL: plugins.allow MUST NOT be created when absent!
    expect(ocCfg.plugins?.allow).toBeUndefined();
    expect(ocCfg.plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.enabled).toBe(true);
    expect(ocCfg.plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.hooks?.allowConversationAccess).toBe(true);
    expect(ocCfg.plugins?.load?.paths).toContain(fs.realpathSync(path.join(h.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID)));

    const pluginDir = path.join(h.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID);
    for (const f of OPENCLAW_PLUGIN_FILES) {
      const full = path.join(pluginDir, f);
      expect(fs.existsSync(full)).toBe(true);
      expect(fs.lstatSync(full).mode & 0o777).toBe(0o644);
    }
    const manifest = readJson(path.join(pluginDir, 'openclaw.plugin.json'));
    expect(manifest.id).toBe(OPENCLAW_PLUGIN_ID);
    expect(manifest.contracts?.tools).toContain('gskills_read');

    const st = readJson(h.paths.state);
    expect(st.harnesses.openclaw.resolver_only).toBe(true);
    expect(st.harnesses.openclaw.openclaw_mode).toBe('plugin');
    expect(st.harnesses.openclaw.catalog).toBe('openclaw-user');
    expect(st.harnesses.openclaw.pending_restart).toBe(true);
    expect(st.harnesses.openclaw.bundle_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(st.harnesses.openclaw.live_bundle_sha256).toBe(st.harnesses.openclaw.bundle_sha256);

    // compose_max_children = 4 written to <GSKILLS_HOME>/config.json
    const gCfg = readJson(path.join(h.gskillsHome, 'config.json'));
    expect(gCfg.skills?.resolver?.per_harness?.openclaw?.compose_max_children).toBe(4);

    // Guardrail #4: simulate a second bundle staged while live gateway still holds bundle 1
    const fakeOldSha = 'a'.repeat(64);
    const oldBundleDir = path.join(h.gskillsHome, 'lib-bundles', fakeOldSha);
    fs.mkdirSync(oldBundleDir, { recursive: true });
    fs.writeFileSync(path.join(oldBundleDir, 'marker.txt'), 'live');
    const stWithPending = structuredClone(st);
    stWithPending.harnesses.openclaw.live_bundle_sha256 = fakeOldSha;
    stWithPending.harnesses.openclaw.pending_restart = true;
    const pruned = pruneResolverBundles(h.paths, { state: stWithPending });
    expect(pruned.kept).toContain(st.harnesses.openclaw.bundle_sha256);
    expect(pruned.kept).toContain(fakeOldSha);
    expect(fs.existsSync(oldBundleDir)).toBe(true);

    // Handoff #8: gskills status --json uses await catalogStatus(...) and reports index_fresh: true
    const stCmd = run(bun(), [CLI, 'status', '--json'], h.env);
    expect(stCmd.status, stCmd.out).toBe(0);
    const stJson = JSON.parse(stCmd.stdout);
    expect(stJson.harnesses.openclaw.resolver_only).toBe(true);
    expect(stJson.harnesses.openclaw.openclaw_mode).toBe('plugin');
    expect(stJson.harnesses.openclaw.pending_restart).toBe(true);
    expect(stJson.harnesses.openclaw.index_fresh).toBe(true);

    // Uninstall cleans plugin registration & staged dir
    const un = run(bun(), [CLI, 'uninstall', '--yes'], h.env);
    expect(un.status, un.out).toBe(0);
    const ocAfterUn = readJson(h.cfgPath);
    expect(ocAfterUn.plugins?.entries?.[OPENCLAW_PLUGIN_ID]).toBeUndefined();
    expect(ocAfterUn.plugins?.load?.paths).toBeUndefined();
    expect(fs.existsSync(pluginDir)).toBe(false);
  });

  test('T4 preflight guards: pre-existing plugins.allow appends id, plugins.deny refuses cleanly, foreign plugin id refuses with GSKILLS_PLUGIN_CONFLICT', () => {
    // 1. Pre-existing non-empty plugins.allow gets gskills-skill-resolver appended and removed on detach
    const hAllow = makeFakeOpenclawEnv('oc-t4-allow', {
      initialConfig: { plugins: { allow: ['other-plugin'] } },
    });
    const rAllow = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], hAllow.env);
    expect(rAllow.status, rAllow.out).toBe(0);
    const cfgAllow = readJson(hAllow.cfgPath);
    expect(cfgAllow.plugins.allow).toEqual(['other-plugin', OPENCLAW_PLUGIN_ID]);
    const stAllow = readJson(hAllow.paths.state);
    expect(stAllow.harnesses.openclaw.allow_entry_added).toBe(true);
    const detAllow = run(bun(), [CLI, 'uninstall', '--harness', 'openclaw', '--yes'], hAllow.env);
    expect(detAllow.status, detAllow.out).toBe(0);
    expect(readJson(hAllow.cfgPath).plugins.allow).toEqual(['other-plugin']);

    // 2. plugins.deny refuses with GSKILLS_OPENCLAW_PLUGIN_DENIED (side: none)
    const hDeny = makeFakeOpenclawEnv('oc-t4-deny', { denyPlugin: true });
    const rDeny = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--json', '--no-schedule'], hDeny.env);
    expect(rDeny.status).not.toBe(0);
    expect(rDeny.out).toContain('GSKILLS_OPENCLAW_PLUGIN_DENIED');

    // 3. Foreign plugin with same ID refuses with GSKILLS_PLUGIN_CONFLICT
    const foreignDir = testDir('oc-foreign-plugin');
    const hForeign = makeFakeOpenclawEnv('oc-t4-foreign', { foreignPluginPath: foreignDir });
    const rForeign = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--json', '--no-schedule'], hForeign.env);
    expect(rForeign.status).not.toBe(0);
    expect(rForeign.out).toContain('GSKILLS_PLUGIN_CONFLICT');
  });

  test('with a relative BUN_INSTALL, --openclaw-workspace never points the meta-skill at a gskills program of the user\'s own', () => {
    const h = makeFakeOpenclawEnv('oc-relative-bun');
    const command = path.join(h.env.HOME, '.bun', 'bin', 'gskills');
    const env = { ...h.env, BUN_INSTALL: 'toolchain' };
    const go = () => install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--yes', '--no-schedule'], env);
    fs.mkdirSync(path.dirname(command), { recursive: true });
    let r;
    for (const mine of ['echo mine', 'exec node "$HOME/tool/cli.mjs"']) {
      fs.writeFileSync(command, '#!/bin/sh\n' + mine + '\n', { mode: 0o755 });
      r = go();
      expect(r.status, r.out).toBe(0);
      expect(fs.readFileSync(command, 'utf8')).toContain(mine);
      expect(skillCommand(h.ws)).toBe(path.join(h.paths.gskills, 'bin', 'gskills'));
    }
    fs.rmSync(command);
    for (let i = 0; i < 2; i++) {
      r = go();
      expect(r.status, r.out).toBe(0);
      expect(skillCommand(h.ws)).toBe(path.join(h.paths.gskills, 'bin', 'gskills'));
    }
  });

  test('with two gskills homes, OpenClaw\'s skill runs its own home\'s gskills, also after an update from a version that ran the other one', () => {
    const h = makeFakeOpenclawEnv('oc-two-homes');
    const { GSKILLS_HOME: second, ...firstEnv } = h.env;
    const first = path.join(h.env.HOME, '.gskills');
    const codex = install(REPO, ['--harness', 'codex', '--standalone', '--yes', '--no-schedule'], { ...firstEnv, PATH: shimBin(h.root, { codex: 'echo "codex-cli 0.160.0"' }) + ':' + h.env.PATH });
    expect(codex.status, codex.out).toBe(0);
    const firstState = fs.readFileSync(path.join(first, 'state.json'), 'utf8');
    const go = () => install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--yes', '--no-schedule'], h.env);
    const two = go();
    expect(two.status, two.out).toBe(0);

    const bare = { HOME: h.env.HOME, GBRAIN_HOME: h.env.GBRAIN_HOME, PATH: '/usr/bin:/bin' };
    const usesItsOwnHome = () => {
      for (const env of [bare, { ...bare, GSKILLS_HOME: first }, { ...bare, GSKILLS_HOME: second }]) {
        expect(JSON.parse(run(skillCommand(h.ws), ['status', '--json'], env).stdout).home).toBe(second);
        const picked = run(skillCommand(h.ws), ['skills', 'resolve', '--stdin', '--catalog', 'openclaw-user', '--harness', 'openclaw', '--audience', 'others'], env, { input: 'make a QR code for my shop' });
        expect(picked.status, picked.out).toBe(0);
        expect(picked.stdout).toContain(second);
      }
    };
    usesItsOwnHome();

    const shared = path.join(h.env.HOME, '.bun', 'bin', 'gskills');
    const metaPath = path.join(h.ws, 'skills', 'gskills', 'SKILL.md');
    const older = renderOpenclawMetaSkill(shared);
    fs.writeFileSync(metaPath, older);
    fs.rmSync(path.join(second, 'bin', 'gskills'));
    const { openclaw_command_digest: _, ...state } = readJson(h.paths.state);
    state.harnesses.openclaw.meta_skill_digest = sha256(older);
    writeJson(h.paths.state, state);
    const updated = go();
    expect(updated.status, updated.out).toBe(0);
    usesItsOwnHome();

    const edited = fs.readFileSync(metaPath, 'utf8') + 'My own line.\n';
    fs.writeFileSync(metaPath, edited);
    expect(go().status).not.toBe(0);
    expect(fs.readFileSync(metaPath, 'utf8')).toBe(edited);
    fs.writeFileSync(metaPath, edited.replace('My own line.\n', ''));

    const command = skillCommand(h.ws);
    const removed = run(command, ['uninstall', '--yes'], { ...h.env, GSKILLS_HOME: first });
    expect(removed.status, removed.out).toBe(0);
    expect(fs.existsSync(command)).toBe(false);
    expect(fs.existsSync(metaPath)).toBe(false);
    expect(fs.readFileSync(path.join(first, 'state.json'), 'utf8')).toBe(firstState);
    expect(JSON.parse(run(shared, ['status', '--json'], bare).stdout).home).toBe(first);
  });

  test('with two gskills homes, gskills_read names OpenClaw\'s own command for a skill that uses gskills, and only then', async () => {
    const h = makeFakeOpenclawEnv('oc-plugin-two-homes');
    const first = path.join(h.env.HOME, '.gskills');
    const second = path.join(h.env.HOME, '.gskills-openclaw');
    const { GSKILLS_HOME: _, ...bare } = h.env;
    const codex = install(REPO, ['--harness', 'codex', '--standalone', '--yes', '--no-schedule'], { ...bare, PATH: shimBin(h.root, { codex: 'echo "codex-cli 0.160.0"' }) + ':' + h.env.PATH });
    expect(codex.status, codex.out).toBe(0);
    const firstState = fs.readFileSync(path.join(first, 'state.json'), 'utf8');
    const at = (home) => ({ ...h.env, GSKILLS_HOME: home });
    const openclaw = install(REPO, ['--harness', 'openclaw', '--yes', '--no-schedule'], at(second));
    expect(openclaw.status, openclaw.out).toBe(0);
    expect(openclaw.out).toContain('For a systemd user timer instead, run: ' + second + '/bin/gskills mine host schedule --every 30 --systemd');

    const own = path.join(second, 'bin', 'gskills');
    expect(openclaw.out).toContain('Only tell me: ' + own + ' updates notify    Install them by itself: ' + own + ' updates auto    Neither: ' + own + ' updates off');
    const mineStatus = run(own, ['mine', 'status'], at(second));
    expect(mineStatus.status, mineStatus.out).toBe(0);
    expect(mineStatus.out).toContain('with: ' + own + ' mine host schedule).');
    expect(mineStatus.out).not.toMatch(/(?<!\/)gskills mine /);

    const load = (home) => import(pathToFileURL(path.join(home, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID, 'index.js')).href + '?t=' + Date.now());
    const shared = path.join(h.env.HOME, '.bun', 'bin');
    const gateway = { ...bare, PATH: shared + ':' + bare.PATH };
    const mod = await load(second);
    const read = async (id, env, ctx = {}, from = mod) => {
      const handlers = from.createPluginHandlers({ env, openclawConfig: {}, preWarm: false });
      try {
        const r = await handlers.executeGskillsRead({ id }, { agentId: 'main', sessionId: 's1', ...ctx });
        expect(r.details.content).toBe(r.content[0].text);
        return r.content[0].text;
      } finally {
        await handlers.close();
      }
    };

    for (const env of [gateway, { ...gateway, GSKILLS_HOME: first }, bare]) {
      const text = await read('gskills-sync', env);
      expect(text).toContain('Use ~/.gskills-openclaw as GSKILLS_HOME.');
      expect(text).not.toContain(h.env.HOME);
      const command = text.match(/Wherever this skill says `gskills`, run `([^`]+)`/)[1];
      const status = run('/bin/sh', ['-c', command + ' status --json'], env);
      expect(JSON.parse(status.stdout).home, status.out).toBe(second);
      expect(run('/bin/sh', ['-c', command + ' skills off qr-code'], env).status).toBe(0);
      expect(readJson(path.join(second, 'state.json')).disabled_skills).toContain('qr-code');
      expect(run('/bin/sh', ['-c', command + ' skills on qr-code'], env).status).toBe(0);
    }
    expect(fs.readFileSync(path.join(first, 'state.json'), 'utf8')).toBe(firstState);
    expect(await read('qr-code', gateway)).not.toMatch(/Wherever this skill says|Plain `gskills`/);

    const away = { ...gateway, HOME: path.join(h.root, 'my home') };
    const hidden = await read('gskills-sync', away);
    expect(hidden).toContain('Run `gskills status` first');
    expect(hidden).not.toContain(second);
    expect(await read('gskills-sync', away, { sessionId: 's2', oneShotCliRun: true })).toContain('run `' + second + '/bin/gskills`');

    const help = run(bun(), [CLI, 'help'], h.env).stdout;
    const commands = [...new Set([...help.matchAll(/^  gskills ([a-z][a-z-]*)/gm)].map((m) => m[1]))];
    const source = fs.readFileSync(path.join(second, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID, 'index.js'), 'utf8');
    const known = source.match(/gskills \(\?:([a-z|-]+)\)/)[1].split('|');
    expect(commands.filter((c) => !known.includes(c))).toEqual([]);

    const removed = run(path.join(second, 'bin', 'gskills'), ['uninstall', '--yes'], gateway);
    expect(removed.status, removed.out).toBe(0);
    expect(fs.existsSync(path.join(second, 'bin', 'gskills'))).toBe(false);
    expect(fs.readFileSync(path.join(first, 'state.json'), 'utf8')).toBe(firstState);
  });

  test('with one gskills home whose command is on PATH, gskills_read adds nothing about it', async () => {
    const h = makeFakeOpenclawEnv('oc-plugin-one-home');
    const env = { ...h.env, PATH: path.join(h.env.HOME, '.bun', 'bin') + ':' + h.env.PATH };
    const r = install(REPO, ['--harness', 'openclaw', '--yes', '--no-schedule'], env);
    expect(r.status, r.out).toBe(0);
    const mod = await import(pathToFileURL(path.join(h.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID, 'index.js')).href + '?t=' + Date.now());
    const { GSKILLS_HOME: _, ...gateway } = env;
    const handlers = mod.createPluginHandlers({ env: gateway, openclawConfig: {}, preWarm: false });
    try {
      const read = await handlers.executeGskillsRead({ id: 'gskills-sync' }, { agentId: 'main', sessionId: 's1' });
      expect(read.content[0].text.startsWith('---\nname: gskills-sync')).toBe(true);
    } finally {
      await handlers.close();
    }
  });

  test('T5: --openclaw-workspace <dir> writes ~87-token stdin meta-skill with zero openclaw.json edits, guards unmanaged conflict, and uninstalls cleanly', () => {
    const h = makeFakeOpenclawEnv('oc-t5-meta');
    const ocBefore = fs.readFileSync(h.cfgPath, 'utf8');

    const r = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--yes', '--no-schedule'], h.env);
    expect(r.status, r.out).toBe(0);

    // Zero openclaw.json edits!
    expect(fs.readFileSync(h.cfgPath, 'utf8')).toBe(ocBefore);

    // Only <ws>/skills/gskills/SKILL.md written — zero bulk skills, lib/, or config/ copies!
    const metaPath = path.join(h.ws, 'skills', 'gskills', 'SKILL.md');
    expect(fs.existsSync(metaPath)).toBe(true);
    expect(fs.existsSync(path.join(h.ws, 'skills', 'qr-code'))).toBe(false);
    expect(fs.existsSync(path.join(h.ws, 'lib'))).toBe(false);
    expect(fs.existsSync(path.join(h.ws, 'config'))).toBe(false);

    const body = fs.readFileSync(metaPath, 'utf8');
    expect(Math.ceil(body.length / 4)).toBeLessThanOrEqual(105);
    expect(body).toContain('skills resolve --stdin --catalog openclaw-user --harness openclaw');

    const st = readJson(h.paths.state);
    expect(st.harnesses.openclaw.resolver_only).toBe(true);
    expect(st.harnesses.openclaw.openclaw_mode).toBe('meta-skill');
    expect(st.harnesses.openclaw.meta_skill_only).toBe(true);

    // Uninstall removes meta-skill cleanly
    const un = run(bun(), [CLI, 'uninstall', '--yes'], h.env);
    expect(un.status, un.out).toBe(0);
    expect(fs.existsSync(metaPath)).toBe(false);

    // Unmanaged pre-existing <ws>/skills/gskills/SKILL.md is refused cleanly
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    fs.writeFileSync(metaPath, '---\nname: gskills\ndescription: user custom\n---\nKeep me.\n');
    const rConflict = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--yes', '--no-schedule'], h.env);
    expect(rConflict.status).not.toBe(0);
    expect(fs.readFileSync(metaPath, 'utf8')).toContain('Keep me.');
  });

  test('an edited meta-skill and an edited staged plugin file are never replaced without a copy', () => {
    const h = makeFakeOpenclawEnv('oc-edited-files');
    const args = ['--harness', 'openclaw', '--yes', '--no-schedule'];
    expect(install(REPO, [...args, '--openclaw-workspace', h.ws], h.env).status).toBe(0);
    const meta = path.join(h.ws, 'skills', 'gskills', 'SKILL.md');
    const mine = fs.readFileSync(meta, 'utf8').replace(/^'[^']+'/m, "'/my/own/gskills'");
    fs.writeFileSync(meta, mine);
    const refused = install(REPO, [...args, '--openclaw-workspace', h.ws], h.env);
    expect(refused.out).toContain('GSKILLS_PLUGIN_CONFLICT');
    expect(fs.readFileSync(meta, 'utf8')).toBe(mine);

    const p = makeFakeOpenclawEnv('oc-edited-plan');
    expect(install(REPO, [...args, '--resolver-only', '--config-plan'], p.env).status).toBe(0);
    const staged = path.join(p.paths.plugins, 'openclaw', 'gskills-skill-resolver', 'index.js');
    fs.appendFileSync(staged, '\n// my own line\n');
    const planned = install(REPO, [...args, '--resolver-only', '--config-plan', '--force'], p.env);
    expect(planned.status, planned.out).toBe(0);
    expect(fs.readFileSync(path.join(planned.out.match(/Copied what --force replaces to (\S+)\.$/m)[1], 'index.js'), 'utf8')).toContain('// my own line');
  });

  test('an edited meta-skill that uninstall --force removes is kept', () => {
    const h = makeFakeOpenclawEnv('oc-edited-forced');
    expect(install(REPO, ['--harness', 'openclaw', '--yes', '--no-schedule', '--openclaw-workspace', h.ws], h.env).status).toBe(0);
    const meta = path.join(h.ws, 'skills', 'gskills', 'SKILL.md');
    fs.appendFileSync(meta, '\nmy own line\n');
    const mine = fs.readFileSync(meta, 'utf8');
    const un = run(bun(), [CLI, 'uninstall', '--yes', '--force'], h.env);
    expect(un.status, un.out).toBe(0);
    expect(fs.existsSync(meta)).toBe(false);
    expect(fs.readFileSync(un.out.match(/SKILL\.md differs .* so a copy is in (\S+)\.$/m)?.[1], 'utf8')).toBe(mine);
  });

  test.each([false, true])('a meta-skill whose first install was killed is finished, and copied first when it was edited (edited: %s)', (edited) => {
    const h = makeFakeOpenclawEnv('oc-meta-killed-' + edited);
    const args = ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--yes', '--no-schedule'];
    const meta = path.join(h.ws, 'skills', 'gskills', 'SKILL.md');
    const killer = path.join(h.root, 'kill.mjs');
    fs.writeFileSync(killer, "import fs from 'node:fs';\nfor (const act of ['renameSync', 'linkSync']) { const real = fs[act]; fs[act] = (from, to) => { real(from, to); if (String(to).endsWith('/skills/gskills/SKILL.md')) process.kill(process.pid, 'SIGKILL'); }; }\n");
    expect(run(bun(), ['--preload', killer, path.join(REPO, 'install.mjs'), ...args], h.env).status).toBeNull();
    const mine = fs.readFileSync(meta, 'utf8').replace(/^'[^']+'/m, "'/my/own/gskills'");
    if (edited) fs.writeFileSync(meta, mine);
    const again = install(REPO, args, h.env);
    expect(again.status, again.out).toBe(0);
    const copy = again.out.match(/SKILL\.md differs .* so a copy is in (\S+)\.$/m)?.[1];
    expect(copy && fs.readFileSync(copy, 'utf8')).toBe(edited ? mine : undefined);
  });

  test('links inside a skill are followed when it is copied into the workspace', () => {
    const h = makeFakeOpenclawEnv('oc-linked-files');
    const src = makeSource(h.root, 'skills-v1');
    fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((name) => [name, { brain_mode: 'none' }])) }));
    const args = ['--harness', 'openclaw', '--yes', '--no-schedule', '--openclaw-workspace', h.ws, '--no-resolver-only', '--keep-mine'];
    expect(install(src, args, h.env).status).toBe(0);
    const [name] = JSON.parse(fs.readFileSync(h.paths.state, 'utf8')).harnesses.openclaw.workspace_skills;
    const skill = path.join(h.paths.skills, name);
    fs.mkdirSync(path.join(skill, 'real'));
    fs.writeFileSync(path.join(skill, 'real', 'run.mjs'), 'my script', { mode: 0o755 });
    fs.symlinkSync('real', path.join(skill, 'scripts-link'));
    fs.symlinkSync('real/run.mjs', path.join(skill, 'run-link.mjs'));
    fs.symlinkSync('..', path.join(skill, 'real', 'back'));
    fs.symlinkSync('itself', path.join(skill, 'real', 'itself'));
    fs.symlinkSync('run.mjs/none', path.join(skill, 'real', 'through-a-file'));
    for (let i = 0; i < 2; i++) {
      const r = install(src, args, h.env);
      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain('Kept locally modified');
      expect(fs.readdirSync(path.join(h.ws, 'skills', name, 'real'))).toEqual(['run.mjs']);
      for (const f of ['real/run.mjs', 'scripts-link/run.mjs', 'run-link.mjs']) {
        const at = path.join(h.ws, 'skills', name, f);
        expect(fs.lstatSync(path.join(h.ws, 'skills', name, f.split('/')[0])).isSymbolicLink()).toBe(false);
        expect(fs.readFileSync(at, 'utf8')).toBe('my script');
        expect(fs.statSync(at).mode & 0o777).toBe(0o755);
      }
    }
  });

  test('an edited workspace helper or setting an older gskills recorded no digest of is copied before it is replaced', () => {
    const h = makeFakeOpenclawEnv('oc-edited-shared');
    const args = ['--harness', 'openclaw', '--yes', '--no-schedule', '--openclaw-workspace', h.ws, '--no-resolver-only'];
    expect(install(REPO, args, h.env).status).toBe(0);
    const state = JSON.parse(fs.readFileSync(h.paths.state, 'utf8'));
    const oc = state.harnesses.openclaw;
    const edited = [path.join(h.ws, 'lib', oc.workspace_lib_files[0]), path.join(h.ws, 'config', oc.workspace_config_files[0])];
    delete oc.workspace_lib_digests;
    delete oc.workspace_config_digests;
    fs.writeFileSync(h.paths.state, JSON.stringify(state));
    for (const f of edited) fs.writeFileSync(f, 'my own ' + path.basename(f));
    const again = install(REPO, args, h.env);
    expect(again.status, again.out).toBe(0);
    for (const f of edited) {
      const copy = again.out.split('\n').find((l) => l.includes(f) && l.includes('so a copy is in')).split('so a copy is in ')[1].trim().replace(/\.$/, '');
      expect(fs.readFileSync(copy, 'utf8')).toBe('my own ' + path.basename(f));
    }
  });

  test.each([
    ['openclaw-launcher', 'start'],
    ['openclaw-standalone-workspace', 'start'],
    ['openclaw-standalone-workspace', 'touch'],
    ['standalone-index', 'start'],
  ])('skills copied into the workspace and edited after an update stopped in %s (%s) are kept and named by the next run', (step, at) => {
    const h = makeFakeOpenclawEnv('oc-edited-stop-' + step + '-' + at);
    const src = makeSource(h.root, 'skills-v1');
    fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((name) => [name, { brain_mode: 'none' }])) }));
    const args = ['--harness', 'openclaw', '--standalone', '--yes', '--no-schedule', '--openclaw-workspace', h.ws, '--no-resolver-only'];
    const first = install(src, args, h.env);
    expect(first.status, first.out).toBe(0);
    const inWs = (name, file = 'SKILL.md') => path.join(h.ws, 'skills', name, file);
    const [halfDone, same, changed, added] = fs.readdirSync(path.join(h.ws, 'skills')).sort();
    for (const name of [changed, added]) fs.appendFileSync(path.join(src, 'skills', name, 'SKILL.md'), '\nNew in this release.\n');
    const stopped = run(process.execPath, ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(src, 'install.mjs'), ...args], { ...h.env, GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });
    expect(stopped.status, stopped.out).not.toBe(0);
    for (const name of [same, changed]) fs.appendFileSync(inWs(name), '\nMy own line.\n');
    fs.writeFileSync(inWs(added, 'my-notes.md'), 'My own file.\n');

    const again = install(src, args, h.env);
    expect(again.status, again.out).toBe(0);
    for (const name of [same, changed]) expect(fs.readFileSync(inWs(name), 'utf8')).toContain('My own line.');
    expect(fs.readFileSync(inWs(halfDone), 'utf8')).toBe(fs.readFileSync(path.join(src, 'skills', halfDone, 'SKILL.md'), 'utf8'));
    expect(fs.readFileSync(inWs(added, 'my-notes.md'), 'utf8')).toBe('My own file.\n');
    expect(again.out).toContain('Kept locally modified OpenClaw workspace skill(s) instead of overwriting them: ' + [same, changed, added].join(', '));
  });

  test('T6 + T7 + T14: runtime plugin index.js yields to live GBrain (skipped_gbrain_active), enforces per-agent readRoot & fail-closed sessionClassOf, serves authorized gskills_read with Guardrail #3 errors, and handles before_reset/session_end', async () => {
    const h = makeFakeOpenclawEnv('oc-t6-t7-t14');
    const r = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], h.env);
    expect(r.status, r.out).toBe(0);

    const pluginDir = path.join(h.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID);
    const mod = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href + '?t=' + Date.now());

    // T7a: computeAgentReadRoot checks default, global/per-agent workspaceOnly, sandbox.mode=all, and read denied
    expect(mod.computeAgentReadRoot('main', { agents: { defaults: { workspace: '/ws/main' } } })).toEqual({ path_reads: 'any', readRoot: undefined });
    expect(mod.computeAgentReadRoot('main', { agents: { defaults: { workspace: '/ws/main' } }, tools: { fs: { workspaceOnly: true } } })).toEqual({ path_reads: 'workspace', readRoot: '/ws/main' });
    expect(mod.computeAgentReadRoot('restricted', { agents: { list: [{ id: 'restricted', workspace: '/ws/r', sandbox: { mode: 'all' } }] } })).toEqual({ path_reads: 'none', readRoot: '' });
    expect(mod.computeAgentReadRoot('noread', { tools: { deny: ['read'] } })).toEqual({ path_reads: 'none', readRoot: '' });

    // T7b: sessionClassOf fails closed to 'others' on dmScope=main/unknown/group/missing keys, returns 'owner' only on verified owner-private/cli/owner sender
    expect(mod.sessionClassOf({}, { sessionKey: 'agent:main:main' }, {}, {})).toBe('others');
    expect(mod.sessionClassOf({}, { sessionKey: 'agent:main:main', memoryAudience: { kind: 'owner-private' } }, {}, {})).toBe('owner');
    expect(mod.sessionClassOf({}, { sessionKey: 'agent:main:main', channelId: 'cli' }, {}, {})).toBe('owner');
    expect(mod.sessionClassOf({}, { sessionKey: 'agent:main:group:123', memoryAudience: { kind: 'owner-private' } }, {}, {})).toBe('others');
    expect(mod.sessionClassOf({}, { sessionKey: 'agent:main:channel:general' }, {}, {})).toBe('others');
    expect(mod.sessionClassOf({}, { sessionKey: 'weird:unknown:key' }, {}, {})).toBe('others');
    expect(mod.sessionClassOf({}, {}, {}, {})).toBe('others');

    // T6: Layer-2 GBrain yield — when gbrain-skill-resolver exists with live mode in openclaw-skill-resolver.json, before_prompt_build yields
    const fakeGbHome = path.join(h.root, 'fake-gbrain');
    fs.mkdirSync(fakeGbHome, { recursive: true });
    const gbResolverState = path.join(fakeGbHome, 'openclaw-skill-resolver.json');
    writeJson(gbResolverState, { mode: 'live', agents: { main: { mode: 'live' } } });
    const gbPluginDir = path.join(h.ocState, 'gbrain', 'gbrain-skill-resolver');
    fs.mkdirSync(gbPluginDir, { recursive: true });
    fs.writeFileSync(path.join(gbPluginDir, 'index.js'), 'const HOME = ' + JSON.stringify(fakeGbHome) + ';\n');

    const handlers = mod.createPluginHandlers({ env: h.env });
    try {
      const yielded = await handlers.beforePromptBuild(
        { prompt: 'Make a QR code for https://example.com' },
        { agentId: 'main', sessionId: 's-gbrain', sessionKey: 'agent:main:main' },
      );
      expect(yielded).toBeUndefined();

      // Switch GBrain mode to 'off' -> mtime cache invalidates and gskills resolves normally!
      writeJson(gbResolverState, { mode: 'off', agents: { main: { mode: 'off' } } });
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(gbResolverState, future, future);

      const resolved = await handlers.beforePromptBuild(
        { prompt: 'Make a QR code for https://example.com' },
        { agentId: 'main', sessionId: 's-live', sessionKey: 'agent:main:main' },
      );
      expect(resolved?.appendContext).toBeTruthy();
      expect(resolved.appendContext).toContain('qr-code');

      // T7c: gskills_read succeeds for authorized skill id 'qr-code'
      const okRead = await handlers.executeGskillsRead(
        { id: 'qr-code' },
        { agentId: 'main', sessionId: 's-live', sessionKey: 'agent:main:main' },
      );
      const okText = okRead?.content?.[0]?.text ?? '';
      expect(okText).toContain('qr-code');

      // T7d: Guardrail #3 structured error { error, code, hint } for invalid/traversal/missing id
      const badRead = await handlers.executeGskillsRead(
        { id: '../etc/passwd' },
        { agentId: 'main', sessionId: 's-live', sessionKey: 'agent:main:main' },
      );
      const badPayload = JSON.parse(badRead?.content?.[0]?.text ?? '{}');
      expect(typeof badPayload.error).toBe('string');
      expect(typeof badPayload.code).toBe('string');
      expect(typeof badPayload.hint).toBe('string');
      expect(badPayload.error).not.toContain('at ');

      // T14: before_reset / session_end clears session state without throwing
      await handlers.handleSessionReset({}, { agentId: 'main', sessionId: 's-live', sessionKey: 'agent:main:main' });
    } finally {
      await handlers.close();
    }
  });

  test('a skills_read for a gskills skill that OpenClaw does not have leads to gskills_read; every other result stays as it is', async () => {
    const h = makeFakeOpenclawEnv('oc-skills-read');
    h.gskillsHome = path.join(h.env.HOME, '.gskills');
    h.env.GSKILLS_HOME = h.gskillsHome;
    const r = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], h.env);
    expect(r.status, r.out).toBe(0);
    const pluginDir = path.join(h.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID);
    expect(readJson(path.join(pluginDir, 'openclaw.plugin.json')).contracts.agentToolResultMiddleware).toEqual(['openclaw']);
    const mod = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href + '?t=' + Date.now());

    const registered = [];
    const api = { config: {}, pluginConfig: {}, on() {}, registerTool() {} };
    mod.default.register(api);
    mod.default.register({ ...api, registerAgentToolResultMiddleware: (fn, opts) => registered.push({ fn, opts }) });
    expect(registered.map((x) => x.opts)).toEqual([{ matcher: ['skills_read', 'dispatch_action'] }]);

    const ctx = { runtime: 'openclaw', agentId: 'main', sessionId: 's1' };
    const missing = (name) => 'Skill ' + JSON.stringify(name) + ' is not available to this agent. Search the available skills instead.';
    const direct = (name, text = missing(name), extra = {}) => ({ toolName: 'skills_read', args: { name }, isError: true, result: { content: [{ type: 'text', text }], details: { status: 'error' } }, ...extra });
    const dispatched = (name, id = 'skills_read') => ({
      ...direct(name, JSON.stringify({ status: 'error', tool: 'dispatch_action', error: missing(name) })), toolName: 'dispatch_action', args: { id, args: { name } },
    });
    const use = (opts = {}) => mod.createPluginHandlers({ env: h.env, openclawConfig: {}, preWarm: false, ...opts });
    const handlers = use();
    const excluded = use({ pluginConfig: { excludedAgentIds: ['main'] } });
    const narrow = use({ openclawConfig: { agents: { list: [{ id: 'main', skills: ['render-pdf'] }] } } });
    const off = use({ env: { ...h.env, GSKILLS_RESOLVER: 'off' } });
    try {
      for (const event of [direct('qr-code'), dispatched('qr-code')]) {
        const out = handlers.redirectSkillsRead(event, ctx);
        expect(out.result.content).toEqual([{ type: 'text', text: 'skills_read cannot open "qr-code" because it is a GSkills skill. Load it now with gskills_read({"id":"qr-code"}).' }]);
        expect(out.result.details).toEqual(event.result.details);
        for (const other of [excluded, narrow, off]) expect(other.redirectSkillsRead(event, ctx)).toBeUndefined();
      }
      for (const event of [
        direct('my-own-skill'),
        direct('../qr-code'),
        direct('qr-code', '# the person\'s own qr-code skill', { isError: false }),
        direct('qr-code', 'Skill "qr-code" exceeds the 262144-byte instruction limit.'),
        direct('qr-code', undefined, { args: { name: 'qr-code', relativePath: 'references/a.md' } }),
        dispatched('qr-code', 'exec'),
        { toolName: 'dispatch_action', args: {}, isError: true, result: {} },
      ]) expect(handlers.redirectSkillsRead(event, ctx)).toBeUndefined();

      const read = await handlers.executeGskillsRead({ id: 'qr-code' }, { agentId: 'main', sessionId: 's1' });
      expect(read.content[0].text).toContain('name: qr-code');
      expect(read.details.content).toBe(read.content[0].text);
      const shown = (r) => r.content[0].text.split('\n')[0];
      const folder = path.join(h.gskillsHome, 'skills', 'qr-code');
      expect(fs.existsSync(path.join(folder, 'SKILL.md'))).toBe(true);
      expect(shown(read)).toBe('Skill folder: ~/.gskills/skills/qr-code');
      expect(read.content[0].text).not.toContain(h.env.HOME);

      const elsewhere = use({ env: { ...h.env, HOME: path.join(h.env.HOME, 'elsewhere') } });
      try {
        const other = await elsewhere.executeGskillsRead({ id: 'qr-code' }, { agentId: 'main', sessionId: 's2' });
        expect(other.content[0].text).not.toContain('Skill folder:');
        const own = await elsewhere.executeGskillsRead({ id: 'qr-code' }, { agentId: 'main', sessionId: 's3', oneShotCliRun: true });
        expect(own.content[0].text.startsWith('Skill folder: ' + folder + '\n\n---')).toBe(true);
        expect(own.details.content).toBe(own.content[0].text);
      } finally {
        await elsewhere.close();
      }

      const turn = await handlers.beforePromptBuild({ prompt: 'Make a QR code for https://example.com' }, { agentId: 'main', sessionId: 's1', sessionKey: 'agent:main:main' });
      expect(turn.appendContext).toContain('gskills_read({id}). Not skills_read.');
    } finally {
      for (const x of [handlers, excluded, narrow, off]) await x.close();
    }
  }, 60_000);

  test('tells the owner once a day that updates are off or paused, and nobody else', async () => {
    const h = makeFakeOpenclawEnv('oc-paused-line');
    const r = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], h.env);
    expect(r.status, r.out).toBe(0);
    const mod = await import(pathToFileURL(path.join(h.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID, 'index.js')).href + '?t=' + Date.now());
    const syncFile = path.join(h.gskillsHome, 'sync', 'state.json');
    const disabledFile = path.join(h.gskillsHome, 'sync', 'disabled');
    const ledger = path.join(h.gskillsHome, 'private', 'session-notified.json');
    const savedSync = fs.existsSync(syncFile) ? readJson(syncFile) : {};
    const savedReceipt = readJson(h.paths.receipt);
    const sync = (config, extra = {}) => writeJson(syncFile, { ...savedSync, ...extra, config: { ...savedSync.config, ...config } });
    const pin = (on) => writeJson(h.paths.receipt, on ? { ...savedReceipt, source: { ...savedReceipt.source, kind: 'release', tag: 'v1.0.0', commit_pinned: true, expect_commit: 'a'.repeat(40) } } : savedReceipt);
    const forget = () => fs.rmSync(ledger, { force: true });
    const openclawConfig = { agents: { defaults: { workspace: h.ws } }, commands: { ownerAllowFrom: ['owner-1', 'telegram:42', 'discord:user:77', '*'] } };
    const env = { ...h.env, GSKILLS_AUTO_UPDATE: '', GSKILLS_UPDATE_CHECK: '' };
    const handlers = mod.createPluginHandlers({ env, openclawConfig, pluginConfig: { excludedAgentIds: ['quiet'] }, preWarm: false });
    const owner = { agentId: 'main', sessionId: 's1', sessionKey: 'agent:main:main', senderId: 'owner-1', trigger: 'user' };
    const say = async (ctx = {}, prompt = 'hi', use = handlers) => (await use.beforePromptBuild({ prompt }, { ...owner, ...ctx }))?.appendContext ?? '';
    const LINE = 'updates are off: ';
    const PINNED = 'automatic updates are paused: ';
    const QR = 'Make a QR code for https://example.com';
    try {
      expect(await say()).not.toContain(LINE);
      fs.writeFileSync(disabledFile, '');
      for (const ctx of [
        { senderId: 'someone-else' },
        { senderId: undefined },
        { senderId: '*' },
        { senderId: '42', messageProvider: 'discord' },
        { senderIsOwner: false },
        { sessionKey: 'agent:main:telegram:group:7' },
        { sessionKey: 'agent:main:subagent:7' },
        { senderId: 'gateway-client', messageProvider: 'webchat', sessionKey: 'agent:main:channel:general' },
        { memoryAudience: { kind: 'conversation' } },
        { trigger: 'cron' },
        { inputProvenance: { kind: 'inter_session' } },
        { agentId: 'quiet' },
      ]) expect(await say(ctx), JSON.stringify(ctx)).not.toContain(LINE);
      const off = mod.createPluginHandlers({ env: { ...env, GSKILLS_RESOLVER: 'off' }, openclawConfig, preWarm: false });
      expect(await say({}, 'hi', off)).toBe('');
      off.close();
      expect(fs.existsSync(ledger)).toBe(false);

      const first = await say({}, QR);
      expect(first).toContain('qr-code');
      expect(first).toContain(LINE + disabledFile + ' exists. To turn them on: rm ' + disabledFile + '\n</gskills_sync>');
      expect(await say()).not.toContain(LINE);
      expect(await say({ sessionId: 's2', senderId: 'gateway-client', messageProvider: 'webchat' })).not.toContain(LINE);
      const doc = readJson(ledger);
      doc.entries[0].notified_at = new Date(Date.now() - 25 * 3600_000).toISOString();
      writeJson(ledger, doc);
      expect(await say({ senderId: '42', messageProvider: 'telegram' })).toContain(LINE);
      expect(await say()).not.toContain(LINE);
      for (const ctx of [{ senderId: 'gateway-client', messageProvider: 'webchat' }, { senderId: '77', messageProvider: 'discord' }, { senderId: undefined, memoryAudience: { kind: 'owner-private' } }]) {
        forget();
        expect(await say(ctx), JSON.stringify(ctx)).toContain(LINE);
      }

      forget();
      fs.rmSync(disabledFile);
      sync({}, { last_status: 'pinned_update_available' });
      pin(true);
      expect(await say()).toContain(PINNED + 'this install is pinned to v1.0.0 (--expect-commit). To end this: ');
      forget();
      sync({}, { last_status: 'up_to_date' });
      expect(await say()).not.toContain(PINNED);
      fs.writeFileSync(disabledFile, '');
      expect(await say()).toContain(disabledFile + ' exists');
      fs.rmSync(disabledFile);
      forget();
      pin(false);
      expect(await say()).not.toContain(LINE);

      fs.writeFileSync(disabledFile, '');
      fs.rmSync(path.dirname(ledger), { recursive: true, force: true });
      fs.writeFileSync(path.dirname(ledger), 'not a folder');
      expect(await say()).not.toContain(LINE);
      expect(await say({ sessionId: 's3' }, QR)).toContain('qr-code');
      fs.rmSync(path.dirname(ledger));
      expect(await say()).toContain(LINE);

      forget();
      fs.rmSync(disabledFile);
      sync({ updates: 'notify', updates_source: 'user', mode: 'check-only' });
      writeJson(path.join(h.gskillsHome, 'sync', 'update-check.json'), { started_at: new Date().toISOString(), offer: { key: 'b'.repeat(40), latest: '9.0.0', current: '1.0.0', installed: savedReceipt.source.commit ?? null } });
      expect(await say({ senderId: 'someone-else' })).not.toContain('is out');
      expect(await say()).toContain('gskills 9.0.0 is out (you have 1.0.0).');
      expect(await say({ sessionId: 's4' })).not.toContain('is out');
      sync({ updates: 'off', updates_source: 'user', mode: 'check-only' }, { last_status: 'pinned_update_available' });
      pin(true);
      expect(await say({ sessionId: 's5' })).not.toContain('<gskills_');
    } finally {
      handlers.close();
    }
  });

  test('beside GBrain\'s plugin a small one says it: installed once, left off when its owner turns it off, and taken out again', async () => {
    const before = { agents: { entries: {} }, plugins: { load: { paths: ['/opt/other-plugin'] }, entries: { 'gbrain-skill-resolver': { enabled: true } } } };
    const h = makeFakeOpenclawEnv('oc-notice', { initialConfig: before });
    const gbrainState = path.join(h.root, 'gbrain-resolver.json');
    writeJson(gbrainState, { agents: { main: { owner_sender_ids: ['telegram:42'] } } });
    const logged = [];
    const put = (opts = {}) => installNoticePlugin(h.paths, h.env, { stateDir: h.ocState, gbrainState, log: (s) => logged.push(s), ...opts });
    const dir = noticePluginDir(h.paths);
    expect(put({ dryRun: true })).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    const commands = put({ planOnly: true });
    expect(commands).toHaveLength(2);
    expect(readJson(h.cfgPath)).toEqual(before);

    put();
    const after = readJson(h.cfgPath).plugins;
    expect(after.allow).toBeUndefined();
    expect(after.load.paths).toEqual(['/opt/other-plugin', dir]);
    expect(after.entries[NOTICE_PLUGIN_ID]).toEqual({ enabled: true, hooks: { allowConversationAccess: true } });
    expect(put({ planOnly: true })).toEqual([]);
    for (const off of [(p) => { p.entries[NOTICE_PLUGIN_ID] = { enabled: false }; }, (p) => { p.entries[NOTICE_PLUGIN_ID] = { enabled: true }; p.allow = ['gbrain-skill-resolver']; }, (p) => { p.deny = [NOTICE_PLUGIN_ID]; }, (p) => { p.enabled = false; }]) {
      const doc = structuredClone(before);
      off(doc.plugins);
      writeJson(h.cfgPath, doc);
      expect(put({ planOnly: true })).toEqual([]);
      put();
      expect(readJson(h.cfgPath)).toEqual(doc);
    }
    expect(logged).toEqual([]);

    fs.mkdirSync(path.join(h.gskillsHome, 'app'), { recursive: true });
    for (const part of ['hooks', 'lib', 'package.json']) fs.symlinkSync(path.join(REPO, part), path.join(h.gskillsHome, 'app', part));
    writeJson(h.paths.state, { schema_version: 1, harnesses: { openclaw: {} } });
    writeJson(path.join(h.gskillsHome, 'sync', 'state.json'), { schema_version: 1 });
    fs.writeFileSync(path.join(h.gskillsHome, 'sync', 'disabled'), '');
    const hooks = {};
    (await import(pathToFileURL(path.join(dir, 'index.js')).href)).default.register({ config: {}, on: (name, fn, opts) => { hooks[opts?.priority < 0 ? 'after GBrain' : name] = fn; } });
    expect(Object.keys(hooks)).toEqual(['before_prompt_build', 'after GBrain', 'resolve_exec_env']);
    const hook = hooks.before_prompt_build;
    expect(hooks.resolve_exec_env({ toolName: 'exec', host: 'gateway' })).toEqual({ GSKILLS_HOME: h.gskillsHome });
    for (const host of ['sandbox', 'node']) expect(hooks.resolve_exec_env({ toolName: 'exec', host })).toBeUndefined();
    const dm = { agentId: 'main', sessionKey: 'agent:main:main', messageProvider: 'telegram', trigger: 'user' };
    expect(await hook({ prompt: 'hi' }, { ...dm, senderId: '55' })).toBeUndefined();
    expect((await hook({ prompt: 'hi' }, { ...dm, senderId: '42' })).appendContext).toContain('updates are off: ');
    expect(await hook({ prompt: 'hi' }, { ...dm, senderId: '42' })).toBeUndefined();

    writeJson(h.cfgPath, before);
    put();
    expect(removeNoticePlugin(h.paths, h.env, { stateDir: h.ocState })).toBeNull();
    const left = readJson(h.cfgPath).plugins;
    expect({ load: left.load, entries: left.entries }).toEqual(before.plugins);
    expect(fs.existsSync(dir)).toBe(false);

    put();
    const linked = readJson(h.cfgPath);
    const other = { ...h.env, GSKILLS_HOME: path.join(h.root, 'other-home') };
    const otherPaths = gskillsPaths(other);
    installNoticePlugin(otherPaths, other, { stateDir: h.ocState });
    expect(removeNoticePlugin(otherPaths, other, { stateDir: h.ocState })).toBeNull();
    expect(readJson(h.cfgPath)).toEqual(linked);
    expect(fs.existsSync(noticePluginDir(otherPaths))).toBe(false);
    const stub = path.join(h.root, 'fake-openclaw.mjs');
    const works = fs.readFileSync(stub, 'utf8');
    fs.writeFileSync(stub, works.replace('const failUninstall = false', 'const failUninstall = true'));
    expect(removeNoticePlugin(h.paths, h.env, { stateDir: h.ocState })).toBe('openclaw plugins uninstall ' + NOTICE_PLUGIN_ID + ' --force');
    expect(readJson(h.cfgPath)).toEqual(linked);
    expect(fs.existsSync(dir)).toBe(true);
    fs.writeFileSync(stub, works);
    expect(removeNoticePlugin(h.paths, h.env, { stateDir: h.ocState })).toBeNull();

    fs.rmSync(path.join(h.env.PATH, 'openclaw'));
    put();
    expect(logged.join()).toContain('Everything else works');
  });

  test('T13 + T15: legacy bulk install never silently flips on reinstall/sync; explicit --resolver-only migration retains lib/ and config/ when user-edited skills survive', () => {
    const h = makeFakeOpenclawEnv('oc-t13-t15');

    // 1. Install legacy bulk workspace via --no-resolver-only
    const rBulk = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--no-resolver-only', '--yes', '--no-schedule'], h.env);
    expect(rBulk.status, rBulk.out).toBe(0);
    expect(fs.existsSync(path.join(h.ws, 'skills', 'qr-code', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(h.ws, 'skills', 'quote-card', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(h.ws, 'lib'))).toBe(true);
    expect(fs.existsSync(path.join(h.ws, 'config'))).toBe(true);

    // T13: Bare reinstall without --resolver-only MUST stay legacy bulk (never silently flip!)
    const rReinstall = install(REPO, ['--harness', 'openclaw', '--yes', '--no-schedule'], h.env);
    expect(rReinstall.status, rReinstall.out).toBe(0);
    const stRe = readJson(h.paths.state);
    expect(stRe.harnesses.openclaw.resolver_only).toBe(false);
    expect(stRe.harnesses.openclaw.openclaw_mode).toBe('legacy-bulk');
    expect(fs.existsSync(path.join(h.ws, 'skills', 'qr-code', 'SKILL.md'))).toBe(true);

    // T15: User edits one skill ('quote-card'), then migrates explicitly with --resolver-only!
    const editedSkill = path.join(h.ws, 'skills', 'quote-card', 'SKILL.md');
    fs.appendFileSync(editedSkill, '\n<!-- user customization -->\n');

    const rMig = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], h.env);
    expect(rMig.status, rMig.out).toBe(0);

    // Unedited skill ('qr-code') was removed; user-edited skill ('quote-card') survived AND lib/ + config/ were retained!
    expect(fs.existsSync(path.join(h.ws, 'skills', 'qr-code'))).toBe(false);
    expect(fs.readFileSync(editedSkill, 'utf8')).toContain('<!-- user customization -->');
    expect(fs.existsSync(path.join(h.ws, 'lib', 'books', 'queue.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(h.ws, 'config'))).toBe(true);

    const stMig = readJson(h.paths.state);
    expect(stMig.harnesses.openclaw.resolver_only).toBe(true);
    expect(stMig.harnesses.openclaw.openclaw_mode).toBe('plugin');
    expect(stMig.harnesses.openclaw.migrated_kept_skills).toContain('quote-card');
  });

  test('Guardrail #2: OpenClaw CLI timeout reports side=unknown and running it again reconciles cleanly', () => {
    const h = makeFakeOpenclawEnv('oc-g2-timeout', { timeoutOnStep: 'install' });
    const rFail = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--json', '--no-schedule'], h.env);
    expect(rFail.status).not.toBe(0);
    expect(rFail.out).toContain('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');
    expect(rFail.out).toContain('"side_effects":"unknown"');

    // A second run reconciles the already-linked plugin
    const rAgain = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], h.env);
    expect(rAgain.status, rAgain.out).toBe(0);
    expect(readJson(h.paths.state).harnesses.openclaw.openclaw_mode).toBe('plugin');
  });

  test('PR-1 handoff regressions #1, #3, #4, #7, #9: verified detach + pending_detach + keepForGuard + Hermes GSKILLS_RESOLVER=off + corrupt bundle swap + sync all_harnesses_detached short-circuit', () => {
    // Handoff #1 & #3: Failed OpenClaw plugin detach records pending_detach.openclaw and preserves lib-bundles + plugins!
    const hFail = makeFakeOpenclawEnv('oc-h1-h3', { failUninstall: true });
    const rIns = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], hFail.env);
    expect(rIns.status, rIns.out).toBe(0);

    const rScopedUn = run(bun(), [CLI, 'uninstall', '--harness', 'openclaw', '--yes'], hFail.env);
    expect(rScopedUn.status).not.toBe(0);
    const stAfterFail = readJson(hFail.paths.state);
    expect(stAfterFail.pending_detach?.openclaw).toBeDefined();
    expect(fs.existsSync(path.join(hFail.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID))).toBe(true);

    // Full uninstall with retryPending MUST retain lib-bundles and plugins!
    const rFullUn = run(bun(), [CLI, 'uninstall', '--yes'], hFail.env);
    expect(rFullUn.status).not.toBe(0);
    expect(fs.existsSync(path.join(hFail.gskillsHome, 'lib-bundles'))).toBe(true);
    expect(fs.existsSync(path.join(hFail.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID))).toBe(true);

    // Handoff #7: ensureResolverBundle recovers cleanly from a corrupt/unreadable existing bundle target
    const bRoot = testDir('handoff-7-corrupt-bundle');
    const bEnv = makeEnv(bRoot);
    const bPaths = gskillsPaths(bEnv);
    const coreDir = path.join(REPO, 'lib', 'core');
    const firstBundle = ensureResolverBundle(bPaths, { coreDir });
    // Corrupt the staged bundle by replacing a file with a broken symlink (which throws inside collectBundleFiles)
    fs.rmSync(path.join(firstBundle.dir, 'resolver.js'), { force: true });
    fs.symlinkSync('/nonexistent/broken/target', path.join(firstBundle.dir, 'resolver.js'));
    const repaired = ensureResolverBundle(bPaths, { coreDir });
    expect(repaired.sha256).toBe(firstBundle.sha256);
    expect(fs.lstatSync(path.join(repaired.dir, 'resolver.js')).isFile()).toBe(true);

    // Handoff #4: hooks/gskills-hook.mjs scopes GSKILLS_RESOLVER=off to Hermes routing injection while preserving level rule
    const h4Root = testDir('handoff-4-hermes-off');
    const h4Env = makeEnv(h4Root, { GSKILLS_RESOLVER: 'off' });
    const h4Paths = gskillsPaths(h4Env);
    fs.mkdirSync(h4Paths.gskills, { recursive: true });
    writeJson(h4Paths.state, {
      schema_version: 1,
      level: 2,
      install_profile: 'standalone',
      harnesses: { hermes: { resolver_only: true, home: path.join(h4Root, 'hermes') } },
    });
    const hookRes = run(bun(), [path.join(REPO, 'hooks', 'gskills-hook.mjs'), 'pre-llm-call', '--harness', 'hermes'], {
      ...h4Env,
    }, {
      input: JSON.stringify({ session_id: 'h4-s1', extra: { user_message: 'Make a QR code', is_first_turn: true, platform: 'cli' } }),
    });
    expect(hookRes.status, hookRes.out).toBe(0);
    // Routing block must be suppressed when GSKILLS_RESOLVER=off, while level-2 ask-first rule still passes through!
    expect(hookRes.stdout).not.toContain('<relevant_skills>');
    expect(hookRes.stdout.toLowerCase()).toContain('ask');

    // Handoff #9: gskills sync short-circuits cleanly when all_harnesses_detached === true
    const h9 = makeFakeOpenclawEnv('oc-h9-sync-detached');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], h9.env).status).toBe(0);
    expect(run(bun(), [CLI, 'uninstall', '--harness', 'openclaw', '--yes'], h9.env).status).toBe(0);
    expect(readJson(h9.paths.state).all_harnesses_detached).toBe(true);
    const syncRes = run(bun(), [CLI, 'sync', '--json'], h9.env);
    expect(syncRes.status, syncRes.out).toBe(0);
    const syncJson = JSON.parse(syncRes.stdout);
    expect(syncJson.status).toBe('no_harnesses');
    expect(syncJson.data?.all_harnesses_detached).toBe(true);
  });

  test('review regressions: multi-agent overlap guard, --config-plan staging, mode-switch detach failure, and meta-skill scoped uninstall', () => {
    // 1. Multi-agent ambiguous workspaces still refuse GSKILLS_HOME overlap
    const o1 = makeFakeOpenclawEnv('oc-reg-multi-agent-overlap');
    const wsA = path.join(o1.root, 'agent-ws-a');
    const wsB = path.join(o1.root, 'agent-ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    writeJson(o1.cfgPath, {
      agents: {
        list: [
          { id: 'alpha', workspace: wsA },
          { id: 'beta', workspace: wsB },
        ],
      },
    });
    const overlapEnv = { ...o1.env, GSKILLS_HOME: path.join(wsB, 'gskills-nested') };
    const overlapRes = install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--yes', '--no-schedule'], overlapEnv);
    expect(overlapRes.status).not.toBe(0);
    expect(overlapRes.out).toContain('GSKILLS_USAGE');

    // 1b. OPENCLAW_WORKSPACE_DIR set + $include config without CLI fails closed instead of silently ignoring unknown workspaces
    const o1b = makeFakeOpenclawEnv('oc-reg-include-fail-closed');
    const wsInc = path.join(o1b.root, 'ws-default-env');
    fs.mkdirSync(wsInc, { recursive: true });
    writeJson(o1b.cfgPath, { agents: { '$include': './agents.json' } });
    const noCliPath = path.join(o1b.root, 'bin-no-oc');
    fs.mkdirSync(noCliPath, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(noCliPath, 'bun'));
    const incEnv = { ...o1b.env, PATH: noCliPath + ':/usr/bin:/bin', OPENCLAW_WORKSPACE_DIR: wsInc };
    const incRes = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', wsInc, '--yes', '--no-schedule'], incEnv);
    expect(incRes.status).not.toBe(0);
    expect(incRes.out).toContain('GSKILLS_OPENCLAW_NOT_FOUND');

    // 3. --config-plan stages the 4 plugin files without mutating openclaw.json
    const o3 = makeFakeOpenclawEnv('oc-reg-config-plan-stage');
    const cfgBefore3 = fs.readFileSync(o3.cfgPath, 'utf8');
    const planRes = install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], o3.env);
    expect(planRes.status, planRes.out).toBe(0);
    const pDir3 = path.join(o3.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
    for (const f of OPENCLAW_PLUGIN_FILES) {
      expect(fs.existsSync(path.join(pDir3, f))).toBe(true);
    }
    expect(fs.readFileSync(o3.cfgPath, 'utf8')).toBe(cfgBefore3);
    expect(planRes.out).toContain('--link');
    expect(planRes.out).toContain('--accept-capabilities');
    expect(planRes.out).toContain('allowConversationAccess true');

    // 4. Delivery-mode switch refuses silently ignoring failed plugin detach on locally modified plugin files
    const o4 = makeFakeOpenclawEnv('oc-reg-mode-switch-detach');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], o4.env).status).toBe(0);
    const pDir4 = path.join(o4.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
    fs.writeFileSync(path.join(pDir4, 'index.js'), fs.readFileSync(path.join(pDir4, 'index.js'), 'utf8') + '\n// user edit\n');
    const swFail = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', o4.ws, '--yes', '--no-schedule'], o4.env);
    expect(swFail.status).not.toBe(0);
    expect(swFail.out).toContain('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');
    // Running it again with --force detaches the modified plugin and completes the meta-skill switch cleanly
    const swForce = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', o4.ws, '--force', '--yes', '--no-schedule'], o4.env);
    expect(swForce.status, swForce.out).toBe(0);
    expect(fs.existsSync(pDir4)).toBe(false);
    expect(fs.existsSync(path.join(o4.ws, 'skills', 'gskills', 'SKILL.md'))).toBe(true);

    // 5. Scoped uninstall --harness openclaw --yes succeeds on a --openclaw-workspace meta-skill install
    const scUn = run(bun(), [CLI, 'uninstall', '--harness', 'openclaw', '--yes'], o4.env);
    expect(scUn.status, scUn.out).toBe(0);
    expect(fs.existsSync(path.join(o4.ws, 'skills', 'gskills', 'SKILL.md'))).toBe(false);
    const stAfterScUn = readJson(o4.paths.state);
    expect(stAfterScUn.harnesses?.openclaw).toBeUndefined();
    expect(stAfterScUn.all_harnesses_detached).toBe(true);
  });

  test('red-team regressions: meta-skill --audience others, airtight allowlist & empty currentUserMessage, JSON5/$include fail-closed, --config-plan non-destructive switch, mode switches, and edited meta-skill protection', async () => {
    // RT#1: meta-skill includes --audience others and skills resolve --audience others filters owner_only skills
    const rt1 = makeFakeOpenclawEnv('oc-rt1-audience');
    const rMeta1 = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rt1.ws, '--yes', '--no-schedule'], rt1.env);
    expect(rMeta1.status, rMeta1.out).toBe(0);
    const metaFile1 = path.join(rt1.ws, 'skills', 'gskills', 'SKILL.md');
    const metaText1 = fs.readFileSync(metaFile1, 'utf8');
    expect(metaText1).toContain('--audience others');
    expect(Math.ceil(metaText1.length / 4)).toBeLessThanOrEqual(100);

    // RT#9: edited recorded meta-skill is refused on reinstall without --force, even if command signature remains
    fs.writeFileSync(metaFile1, metaText1 + '\n# custom team note\n');
    const rEditRefuse = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rt1.ws, '--yes', '--no-schedule'], rt1.env);
    expect(rEditRefuse.status).not.toBe(0);
    expect(rEditRefuse.out).toContain('GSKILLS_PLUGIN_CONFLICT');
    expect(fs.readFileSync(metaFile1, 'utf8')).toContain('# custom team note');

    // RT#6 (meta-skill -> plugin -> meta-skill)
    // First revert edit so mode switch can proceed cleanly
    fs.writeFileSync(metaFile1, metaText1);
    const rToPlugin = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rt1.env);
    expect(rToPlugin.status, rToPlugin.out).toBe(0);
    expect(fs.existsSync(metaFile1)).toBe(false);
    const rBackToMeta = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rt1.ws, '--yes', '--no-schedule'], rt1.env);
    expect(rBackToMeta.status, rBackToMeta.out).toBe(0);
    expect(fs.readFileSync(metaFile1, 'utf8')).toContain('--audience others');

    // RT#5: switching from installed linked plugin to --openclaw-workspace with --config-plan leaves live plugin intact
    const rt5 = makeFakeOpenclawEnv('oc-rt5-config-plan-switch', {
      initialConfig: { plugins: { allow: ['other-plugin'] } },
    });
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rt5.env).status).toBe(0);
    const pDir5 = path.join(rt5.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
    const cfgBeforePlan = fs.readFileSync(rt5.cfgPath, 'utf8');
    const stBeforePlan = readJson(rt5.paths.state);
    const rPlanSw = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rt5.ws, '--config-plan', '--yes', '--no-schedule'], rt5.env);
    expect(rPlanSw.status, rPlanSw.out).toBe(0);
    expect(fs.existsSync(pDir5)).toBe(true);
    expect(fs.readFileSync(rt5.cfgPath, 'utf8')).toBe(cfgBeforePlan);
    expect(readJson(rt5.paths.state).harnesses?.openclaw?.plugin_id).toBe(stBeforePlan.harnesses.openclaw.plugin_id);
    expect(fs.existsSync(path.join(rt5.ws, 'skills', 'gskills', 'SKILL.md'))).toBe(false);

    // RT#6 (plugin -> meta-skill takes the plugin out)
    const rToMeta = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rt5.ws, '--yes', '--no-schedule'], rt5.env);
    expect(rToMeta.status, rToMeta.out).toBe(0);
    expect(fs.existsSync(pDir5)).toBe(false);

    // RT#8: an uninstall takes only gskills-skill-resolver out of plugins.allow, preserving admin edits made since install
    const rt8 = makeFakeOpenclawEnv('oc-rt8-surgical-allow', {
      initialConfig: { plugins: { allow: ['keep-a', 'revoke-b'] } },
    });
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rt8.env).status).toBe(0);
    // Simulate prior install WITHOUT allow entry, then upgrade adds it, then admin edits allowlist (removes revoke-b, adds new-c)
    const cfg8 = readJson(rt8.cfgPath);
    cfg8.plugins.allow = ['keep-a', 'revoke-b'];
    writeJson(rt8.cfgPath, cfg8);
    const rUp8 = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rt8.env);
    expect(rUp8.status, rUp8.out).toBe(0);
    const cfg8Mid = readJson(rt8.cfgPath);
    expect(cfg8Mid.plugins.allow).toContain(OPENCLAW_PLUGIN_ID);
    // Admin revokes 'revoke-b' and adds 'admin-added-c' after our upgrade
    cfg8Mid.plugins.allow = ['keep-a', 'admin-added-c', OPENCLAW_PLUGIN_ID];
    writeJson(rt8.cfgPath, cfg8Mid);

    // RT#2, RT#3, RT#4: runtime plugin handlers
    const modUrl = pathToFileURL(path.join(rt8.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID, 'index.js')).href + '?rt=' + Date.now();
    const mod = await import(modUrl);

    // RT#4: explicitly empty currentUserMessage must NOT fall back to event.prompt
    const hEmpty = mod.createPluginHandlers({ openclawConfig: { agents: { defaults: { workspace: rt8.ws } } }, preWarm: false });
    const resEmpty = await hEmpty.beforePromptBuild(
      { currentUserMessage: '', prompt: 'make a QR code for https://example.com' },
      { agentId: 'main', sessionId: 'rt4-s1', oneShotCliRun: true },
    );
    expect(resEmpty).toBeUndefined();

    // RT#2: empty agent skills allowlist (skills: []) and narrow allowlist never leak disallowed skills
    const hEmptyAllow = mod.createPluginHandlers({
      openclawConfig: { agents: { list: [{ id: 'locked', workspace: rt8.ws, skills: [] }] } },
      preWarm: false,
    });
    const resLocked = await hEmptyAllow.beforePromptBuild(
      { currentUserMessage: 'make a QR code for https://example.com' },
      { agentId: 'locked', sessionId: 'rt2-s1', oneShotCliRun: true },
    );
    expect(resLocked).toBeUndefined();

    const hNarrowAllow = mod.createPluginHandlers({
      openclawConfig: { agents: { list: [{ id: 'narrow', workspace: rt8.ws, skills: ['definitely-nonexistent-skill'] }] } },
      preWarm: false,
    });
    const resNarrow = await hNarrowAllow.beforePromptBuild(
      { currentUserMessage: 'make a QR code for https://example.com' },
      { agentId: 'narrow', sessionId: 'rt2-s2', oneShotCliRun: true },
    );
    expect(resNarrow).toBeUndefined();

    // RT#3: unreadable / $include openclaw.json without api.config fails closed (both beforePromptBuild and gskills_read)
    const badCfgPath = path.join(rt8.root, 'include-openclaw.json');
    fs.writeFileSync(badCfgPath, '{ "agents": { "$include": "./agents.json" } }\n');
    const hBadCfg = mod.createPluginHandlers({ configPath: badCfgPath, preWarm: false });
    const resBadPrompt = await hBadCfg.beforePromptBuild(
      { currentUserMessage: 'make a QR code for https://example.com' },
      { agentId: 'main', sessionId: 'rt3-s1', oneShotCliRun: true },
    );
    expect(resBadPrompt).toBeUndefined();
    const resBadRead = await hBadCfg.executeGskillsRead({ id: 'qr-code' }, { agentId: 'main', sessionId: 'rt3-s1', oneShotCliRun: true });
    expect(resBadRead.details.ok).toBe(false);
    expect(resBadRead.details.code).toBe('GSKILLS_READ_POLICY_UNAVAILABLE');

    // Keyed agents.entries roster enforces empty & narrow skills allowlist in both beforePromptBuild and gskills_read
    const hEntriesLocked = mod.createPluginHandlers({
      openclawConfig: { agents: { entries: { keyed: { workspace: rt8.ws, skills: [] } } } },
      preWarm: false,
    });
    expect(await hEntriesLocked.beforePromptBuild(
      { currentUserMessage: 'make a QR code for https://example.com' },
      { agentId: 'keyed', sessionId: 'entries-s1', oneShotCliRun: true },
    )).toBeUndefined();
    const resEntriesRead = await hEntriesLocked.executeGskillsRead(
      { id: 'qr-code' },
      { agentId: 'keyed', sessionId: 'entries-s1', oneShotCliRun: true },
    );
    expect(resEntriesRead.details.ok).toBe(false);

    // JSON5 trailing-comma config without api.config also fails closed
    const json5Path = path.join(rt8.root, 'json5-openclaw.json');
    fs.writeFileSync(json5Path, '{ "agents": { "defaults": { "workspace": "/tmp/x", }, } }\n');
    const hJson5 = mod.createPluginHandlers({ configPath: json5Path, preWarm: false });
    expect(await hJson5.beforePromptBuild(
      { currentUserMessage: 'make a QR code for https://example.com' },
      { agentId: 'main', sessionId: 'json5-s1', oneShotCliRun: true },
    )).toBeUndefined();
    expect((await hJson5.executeGskillsRead({ id: 'qr-code' }, { agentId: 'main', sessionId: 'json5-s1', oneShotCliRun: true })).details.code).toBe('GSKILLS_READ_POLICY_UNAVAILABLE');

    await hEmpty.close();
    await hEmptyAllow.close();
    await hNarrowAllow.close();
    await hBadCfg.close();
    await hEntriesLocked.close();
    await hJson5.close();

    const un8 = run(bun(), [CLI, 'uninstall', '--harness', 'openclaw', '--yes'], rt8.env);
    expect(un8.status, un8.out).toBe(0);
    expect(readJson(rt8.cfgPath).plugins.allow).toEqual(['keep-a', 'admin-added-c']);

    // P2 RT#2 + #5: --config-plan from meta-skill to plugin preserves active meta_skill_only record
    const rtP2b = makeFakeOpenclawEnv('oc-p2-rt-meta-plan');
    expect(install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rtP2b.ws, '--yes', '--no-schedule'], rtP2b.env).status).toBe(0);
    const planToPlug = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], rtP2b.env);
    expect(planToPlug.status, planToPlug.out).toBe(0);
    const stAfterMetaPlan = readJson(rtP2b.paths.state);
    expect(stAfterMetaPlan.harnesses?.openclaw?.meta_skill_only).toBe(true);
    expect(stAfterMetaPlan.harnesses?.openclaw?.openclaw_delivery).toBe('meta-skill');
    expect(stAfterMetaPlan.harnesses?.openclaw?.staged_plugin_plan?.plugin_id).toBe(OPENCLAW_PLUGIN_ID);
  });

  test('ownership regressions: worker recordActivation, symlinked openclaw.json detach, bundle retention across mode switches, sibling plugin preservation, staging ownership, foreign registration guard, plan-only meta-skill, and fail-closed legacy file prune', async () => {
    // 1. Real generated worker.js createResolverClient() exposes recordActivation and after_tool_call succeeds on native read
    const rtAct = makeFakeOpenclawEnv('oc-reg-act');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtAct.env).status).toBe(0);
    const pluginDirAct = path.join(rtAct.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
    const workerMod = await import(pathToFileURL(path.join(pluginDirAct, 'worker.js')).href + '?act=' + Date.now());
    const realClient = workerMod.createResolverClient({ preWarm: false, deadlineMs: 2500 });
    expect(typeof realClient.recordActivation).toBe('function');
    const indexMod = await import(pathToFileURL(path.join(pluginDirAct, 'index.js')).href + '?act=' + Date.now());
    const handlersAct = indexMod.createPluginHandlers({ client: realClient, openclawConfig: readJson(rtAct.cfgPath), preWarm: false });
    const qrSkillFile = path.join(rtAct.paths.skills, 'qr-code', 'SKILL.md');
    expect(fs.existsSync(qrSkillFile)).toBe(true);
    await handlersAct.afterToolCall(
      { toolName: 'read', params: { file_path: qrSkillFile } },
      { agentId: 'main', sessionId: 'reg-act-s1', workspaceDir: rtAct.ws },
    );
    await handlersAct.close();

    // 2. Symlinked openclaw.json supports plugin detach and a switch back cleanly
    const rtSym = makeFakeOpenclawEnv('oc-reg-symcfg');
    const realCfgTarget = path.join(rtSym.root, 'real-openclaw-config.json');
    fs.renameSync(rtSym.cfgPath, realCfgTarget);
    fs.symlinkSync(realCfgTarget, rtSym.cfgPath);
    expect(fs.lstatSync(rtSym.cfgPath).isSymbolicLink()).toBe(true);
    const instSym = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtSym.env);
    expect(instSym.status, instSym.out).toBe(0);
    const swSym = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rtSym.ws, '--yes', '--no-schedule'], rtSym.env);
    expect(swSym.status, swSym.out).toBe(0);
    expect(readJson(realCfgTarget).plugins?.installs?.[OPENCLAW_PLUGIN_ID]).toBeUndefined();
    const backSym = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtSym.env);
    expect(backSym.status, backSym.out).toBe(0);
    expect(readJson(realCfgTarget).plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.enabled).toBe(true);

    // 3. Bundle retention across plugin -> meta-skill -> plugin: the new worker.js actually serves selfTest()!
    const stAfterBack = readJson(rtSym.paths.state);
    const backBundleDir = path.join(rtSym.paths.libBundles, stAfterBack.harnesses.openclaw.bundle_sha256);
    expect(fs.existsSync(backBundleDir)).toBe(true);
    const backWorkerMod = await import(pathToFileURL(path.join(rtSym.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID, 'worker.js')).href + '?back=' + Date.now());
    const backSelfTest = await backWorkerMod.selfTest('make a QR code', { deadlineMs: 2500, env: rtSym.env });
    expect(backSelfTest.ok).toBe(true);
    expect(backSelfTest.shadowOutput).toBeTruthy();

    // 4. Full uninstall preserves unrelated sibling files under $GSKILLS_HOME/plugins/ (uninstall.mjs:159)
    const siblingPluginFile = path.join(rtSym.paths.plugins, 'custom-sibling', 'README.txt');
    fs.mkdirSync(path.dirname(siblingPluginFile), { recursive: true });
    fs.writeFileSync(siblingPluginFile, 'do not delete sibling plugin');
    const unSym = run(bun(), [CLI, 'uninstall', '--yes'], rtSym.env);
    expect(unSym.status, unSym.out).toBe(0);
    expect(fs.existsSync(siblingPluginFile)).toBe(true);
    expect(fs.readFileSync(siblingPluginFile, 'utf8')).toBe('do not delete sibling plugin');
    expect(fs.existsSync(path.join(rtSym.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID))).toBe(false);

    // 5. Foreign registration path guard on detach (openclaw-plugin.mjs:1596) + staging ownership check (openclaw-plugin.mjs:1080)
    const rtOwn = makeFakeOpenclawEnv('oc-reg-own');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtOwn.env).status).toBe(0);
    const stOwn = readJson(rtOwn.paths.state);
    const pDirOwn = path.join(rtOwn.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
    const idxOwn = path.join(pDirOwn, 'index.js');
    const origIdx = fs.readFileSync(idxOwn, 'utf8');
    // Edit index.js locally -> reinstall and stageOpenclawPlugin MUST refuse without --force and leave all 4 files untouched
    fs.writeFileSync(idxOwn, origIdx + '\n// local edit\n');
    const reinstallBlocked = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtOwn.env);
    expect(reinstallBlocked.status).not.toBe(0);
    expect(reinstallBlocked.out).toContain('GSKILLS_PLUGIN_CONFLICT');
    expect(fs.readFileSync(idxOwn, 'utf8')).toContain('// local edit');
    // Restore original index.js, then point openclaw.json registration at a foreign directory -> detach MUST refuse without --force
    fs.writeFileSync(idxOwn, origIdx);
    const foreignDir = path.join(rtOwn.root, 'foreign-plugin-copy');
    fs.mkdirSync(foreignDir, { recursive: true });
    const cfgForeign = readJson(rtOwn.cfgPath);
    cfgForeign.plugins.installs[OPENCLAW_PLUGIN_ID].installPath = foreignDir;
    cfgForeign.plugins.installs[OPENCLAW_PLUGIN_ID].sourcePath = foreignDir;
    writeJson(rtOwn.cfgPath, cfgForeign);
    const detForeign = detachOpenclawPlugin(rtOwn.paths, rtOwn.env, stOwn.harnesses.openclaw, { force: false });
    expect(detForeign.ok).toBe(false);
    expect(detForeign.reason).toContain(foreignDir);
    expect(readJson(rtOwn.cfgPath).plugins?.installs?.[OPENCLAW_PLUGIN_ID]?.installPath).toBe(foreignDir);

    // 6. Fresh --openclaw-workspace --config-plan does NOT mark meta_skill_only installed, and detachOpenclawMetaSkill requires digest without --force
    const rtPlanMeta = makeFakeOpenclawEnv('oc-reg-plan-meta');
    const pmRes = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rtPlanMeta.ws, '--config-plan', '--yes', '--no-schedule'], rtPlanMeta.env);
    expect(pmRes.status, pmRes.out).toBe(0);
    const stPm = readJson(rtPlanMeta.paths.state);
    expect(stPm.harnesses?.openclaw?.meta_skill_only).toBe(false);
    const userSkill = path.join(rtPlanMeta.ws, 'skills', 'gskills', 'SKILL.md');
    fs.mkdirSync(path.dirname(userSkill), { recursive: true });
    fs.writeFileSync(userSkill, '---\nname: gskills\n---\nUser custom skill\n');
    const detNoDigest = detachOpenclawMetaSkill(rtPlanMeta.ws, { meta_skill_file: userSkill }, { force: false });
    expect(detNoDigest.ok).toBe(false);
    expect(fs.existsSync(userSkill)).toBe(true);
    const unPm = run(bun(), [CLI, 'uninstall', '--yes'], rtPlanMeta.env);
    expect(unPm.status, unPm.out).toBe(0);
    expect(fs.existsSync(userSkill)).toBe(true);
    expect(fs.readFileSync(userSkill, 'utf8')).toContain('User custom skill');

    // 7. Fail-closed migrateLegacyBulkWorkspace.pruneFileIfUnedited when expectedDigest is missing (openclaw-plugin.mjs:2198)
    const legWs = path.join(rtPlanMeta.root, 'legacy-missing-digest-ws');
    fs.mkdirSync(path.join(legWs, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(legWs, 'config'), { recursive: true });
    fs.writeFileSync(path.join(legWs, 'lib', 'custom.mjs'), 'export const keep = true;\n');
    fs.writeFileSync(path.join(legWs, 'config', 'settings.json'), '{"keep":true}\n');
    const migRes = migrateLegacyBulkWorkspace(legWs, {
      workspace_skills: [],
      workspace_lib_files: ['custom.mjs'],
      workspace_lib_digests: {},
      workspace_config_files: ['settings.json'],
      workspace_config_digests: {},
    });
    expect(migRes.removedLibFiles).toEqual([]);
    expect(migRes.removedConfigFiles).toEqual([]);
    expect(migRes.keptEditedFiles.length).toBe(2);
    expect(fs.existsSync(path.join(legWs, 'lib', 'custom.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(legWs, 'config', 'settings.json'))).toBe(true);

    // 8. Moving meta-skill from workspace A to workspace B detaches workspace A cleanly (main.mjs:3681)
    const rtMove = makeFakeOpenclawEnv('oc-reg-move-ws');
    const wsB = path.join(rtMove.root, 'oc-ws-b');
    fs.mkdirSync(wsB, { recursive: true });
    expect(install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rtMove.ws, '--yes', '--no-schedule'], rtMove.env).status).toBe(0);
    const metaA = path.join(rtMove.ws, 'skills', 'gskills', 'SKILL.md');
    const metaB = path.join(wsB, 'skills', 'gskills', 'SKILL.md');
    expect(fs.existsSync(metaA)).toBe(true);
    const moveRes = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', wsB, '--yes', '--no-schedule'], rtMove.env);
    expect(moveRes.status, moveRes.out).toBe(0);
    expect(fs.existsSync(metaA)).toBe(false);
    expect(fs.existsSync(metaB)).toBe(true);

    // 9. Custom GSKILLS_STATE_ROOT propagates into staged worker.js STATE_ROOT and serves selfTest()
    const rtRoot = makeFakeOpenclawEnv('oc-reg-stateroot');
    const customStateRoot = path.join(rtRoot.root, 'custom-state-root');
    fs.mkdirSync(customStateRoot, { recursive: true });
    const envCustomRoot = { ...rtRoot.env, GSKILLS_STATE_ROOT: customStateRoot };
    const instCustomRoot = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], envCustomRoot);
    expect(instCustomRoot.status, instCustomRoot.out).toBe(0);
    const workerCustom = fs.readFileSync(path.join(rtRoot.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID, 'worker.js'), 'utf8');
    expect(workerCustom).toContain(fs.realpathSync(customStateRoot));

    // 10. Same-bundle reinstall while pending_restart is set preserves live_bundle_sha256 and pending_restart=true
    const rtSame = makeFakeOpenclawEnv('oc-reg-samebundle');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtSame.env).status).toBe(0);
    const stSame1 = readJson(rtSame.paths.state);
    const oldLiveHash = 'b'.repeat(64);
    const oldLiveDir = path.join(rtSame.paths.libBundles, oldLiveHash);
    fs.mkdirSync(oldLiveDir, { recursive: true });
    fs.writeFileSync(path.join(oldLiveDir, 'marker.txt'), 'live-old');
    stSame1.harnesses.openclaw.live_bundle_sha256 = oldLiveHash;
    stSame1.harnesses.openclaw.pending_restart = true;
    writeJson(rtSame.paths.state, stSame1, 0o600);
    const reinstSame = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], { ...rtSame.env, FAKE_OC_GATEWAY_STATE: 'loaded' });
    expect(reinstSame.status, reinstSame.out).toBe(0);
    const stSame2 = readJson(rtSame.paths.state);
    expect(stSame2.harnesses.openclaw.pending_restart).toBe(true);
    expect(stSame2.harnesses.openclaw.live_bundle_sha256).toBe(oldLiveHash);
    expect(fs.existsSync(oldLiveDir)).toBe(true);

    // 12. sessionClassOf fails closed to 'others' when session.dmScope is 'main' or binding overrides to 'main',
    // and returns 'owner' for verified owner DM only under per-sender dmScope
    expect(indexMod.sessionClassOf(
      {},
      { sessionKey: 'agent:main:dm:owner1', senderId: 'owner1', senderIsOwner: true },
      { session: { dmScope: 'main' }, commands: { ownerAllowFrom: ['owner1'] } },
      {},
    )).toBe('others');
    expect(indexMod.sessionClassOf(
      {},
      { agentId: 'main', sessionKey: 'agent:main:dm:owner1', senderId: 'owner1', senderIsOwner: true },
      { session: { dmScope: 'per-channel-peer' }, bindings: [{ agentId: 'main', session: { dmScope: 'main' } }], commands: { ownerAllowFrom: ['owner1'] } },
      {},
    )).toBe('others');
    expect(indexMod.sessionClassOf(
      {},
      { agentId: 'main', sessionKey: 'agent:main:dm:owner1', senderId: 'owner1', senderIsOwner: true },
      { session: { dmScope: 'per-channel-peer' }, commands: { ownerAllowFrom: ['owner1'] } },
      {},
    )).toBe('owner');

    // 14. pending_restart clears cleanly when gateway is loaded and live hash already equals staged bundle
    const stClear = readJson(rtSame.paths.state);
    stClear.harnesses.openclaw.live_bundle_sha256 = stClear.harnesses.openclaw.bundle_sha256;
    stClear.harnesses.openclaw.pending_restart = true;
    writeJson(rtSame.paths.state, stClear, 0o600);
    const reinstClear = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], { ...rtSame.env, FAKE_OC_GATEWAY_STATE: 'loaded' });
    expect(reinstClear.status, reinstClear.out).toBe(0);
    expect(readJson(rtSame.paths.state).harnesses.openclaw.pending_restart).toBe(false);
  });

  test('post-stack hardening: quoted-heredoc meta-skill, corrupt GBrain fail-closed yield, gateway bundle reconciliation, kept_edited skills in a migration, GSKILLS_RESOLVER=off preflight, shadow allowlist retry, and linked-plugin config-plan', async () => {
    // 1. Meta-skill uses per-install random quoted heredoc stdin (no $PROMPT, no fixed EOF) and stays within token cap
    const metaText = renderOpenclawMetaSkill('/home/user/.bun/bin/gskills');
    expect(metaText).not.toContain('$PROMPT');
    expect(metaText).not.toContain("<<'EOF'");
    const metaDelimMatch = metaText.match(/<<'(GSK_EOF_[0-9A-F]{10})'\n<request>\n\1\n```/);
    expect(metaDelimMatch).toBeTruthy();
    expect(metaText).toContain('skills resolve --stdin --catalog openclaw-user --harness openclaw --audience others');
    expect(Math.ceil(metaText.length / 4)).toBeLessThanOrEqual(100);
    // Execute quoted-heredoc command pattern with shell metacharacters and literal EOF line to verify zero shell breakout
    const hMeta = makeFakeOpenclawEnv('oc-hs-meta-heredoc');
    const rMeta = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', hMeta.ws, '--yes', '--no-schedule'], hMeta.env);
    expect(rMeta.status, rMeta.out).toBe(0);
    const metaFile = path.join(hMeta.ws, 'skills', 'gskills', 'SKILL.md');
    const diskMeta = fs.readFileSync(metaFile, 'utf8');
    expect(diskMeta).not.toContain('$PROMPT');
    expect(diskMeta).not.toContain("<<'EOF'");
    const diskDelimMatch = diskMeta.match(/<<'(GSK_EOF_[0-9A-F]{10})'\n<request>\n\1\n```/);
    expect(diskDelimMatch).toBeTruthy();
    const diskDelim = diskDelimMatch[1];
    // Reinstall reuses the existing valid delimiter idempotently
    const rMetaAgain = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', hMeta.ws, '--yes', '--no-schedule'], hMeta.env);
    expect(rMetaAgain.status, rMetaAgain.out).toBe(0);
    expect(fs.readFileSync(metaFile, 'utf8')).toBe(diskMeta);
    const shMarker = path.join(hMeta.root, 'should-not-exist');
    const gskillsBinPath = path.join(hMeta.paths.bunBin, 'gskills');
    const heredocScript = [
      shellQuote(gskillsBinPath) + " skills resolve --stdin --catalog openclaw-user --harness openclaw --audience others <<'" + diskDelim + "'",
      'Make a QR code for https://example.com $(touch ' + shMarker + ') `touch ' + shMarker + '`',
      'EOF',
      'touch ' + shMarker,
      diskDelim,
    ].join('\n');
    const shRes = run('/bin/sh', ['-c', heredocScript], hMeta.env);
    expect(shRes.status, shRes.out).toBe(0);
    expect(fs.existsSync(shMarker)).toBe(false);
    expect(shRes.stdout).toContain('qr-code');

    // 2. Layer-2 GBrain yield distinguishes missing openclaw-skill-resolver.json (not live) from corrupt/unreadable JSON (fail closed + logged)
    const hGb = makeFakeOpenclawEnv('oc-hs-gbrain-corrupt');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], hGb.env).status).toBe(0);
    const pluginDirGb = path.join(hGb.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID);
    const modGb = await import(pathToFileURL(path.join(pluginDirGb, 'index.js')).href + '?hs=' + Date.now());
    const fakeGbHome = path.join(hGb.root, 'fake-gb-home');
    fs.mkdirSync(fakeGbHome, { recursive: true });
    const gbStatePath = path.join(fakeGbHome, 'openclaw-skill-resolver.json');
    const gbPluginDir = path.join(hGb.ocState, 'gbrain', 'gbrain-skill-resolver');
    fs.mkdirSync(gbPluginDir, { recursive: true });
    fs.writeFileSync(path.join(gbPluginDir, 'index.js'), 'const HOME = ' + JSON.stringify(fakeGbHome) + ';\n');
    // 2a. Missing state file -> absent = not live
    expect(modGb.checkGbrainLiveMode('main', hGb.ocState)).toEqual({ active: false, mode: 'off', gbrainHome: fakeGbHome });
    // 2b. Corrupt JSON -> fail closed with reason corrupt_gbrain_state & logged by beforePromptBuild
    fs.writeFileSync(gbStatePath, '{corrupt json');
    expect(modGb.checkGbrainLiveMode('main', hGb.ocState)).toEqual({
      active: true,
      mode: 'live',
      gbrainHome: fakeGbHome,
      reason: 'corrupt_gbrain_state',
    });
    const loggedEvents = [];
    const hGbHandlers = modGb.createPluginHandlers({
      env: hGb.env,
      stateDir: hGb.ocState,
      preWarm: false,
      client: {
        async resolve() { throw new Error('must not resolve while GBrain state is corrupt'); },
        async logEvent(ev) { loggedEvents.push(ev); },
        async close() {},
      },
    });
    const corruptTurn = await hGbHandlers.beforePromptBuild(
      { currentUserMessage: 'Make a QR code for https://example.com' },
      { agentId: 'main', sessionId: 'gb-corrupt-1', oneShotCliRun: true },
    );
    expect(corruptTurn).toBeUndefined();
    expect(loggedEvents).toHaveLength(1);
    expect(loggedEvents[0].outcome).toBe('skipped_gbrain_active');
    expect(loggedEvents[0].reason).toBe('corrupt_gbrain_state');
    // 2c. Non-object JSON ([]) -> also fails closed as corrupt_gbrain_state
    fs.writeFileSync(gbStatePath, '[]');
    const tPlus1 = new Date(Date.now() + 2000);
    fs.utimesSync(gbStatePath, tPlus1, tPlus1);
    expect(modGb.checkGbrainLiveMode('main', hGb.ocState).reason).toBe('corrupt_gbrain_state');
    // 2d. Directory or dangling symlink at state path -> fails closed as unreadable_gbrain_state
    fs.rmSync(gbStatePath);
    fs.symlinkSync(path.join(fakeGbHome, 'does-not-exist.json'), gbStatePath);
    expect(modGb.checkGbrainLiveMode('main', hGb.ocState)).toEqual({
      active: true,
      mode: 'live',
      gbrainHome: fakeGbHome,
      reason: 'unreadable_gbrain_state',
    });

    // 3. detectPendingRestart & gateway loaded bundle identity reconciliation + retention
    const hashA = 'a'.repeat(64);
    const hashB = 'b'.repeat(64);
    expect(detectPendingRestart(null, {}, { ok: true, gatewayRuntime: { state: 'loaded', bundleSha256: hashB }, raw: {} }, {
      priorBundleSha: hashA,
      priorStagedSha: hashB,
      newBundleSha: hashB,
    })).toBe(false);
    expect(detectPendingRestart(null, {}, { ok: true, gatewayRuntime: { state: 'loaded', bundleSha256: hashA }, raw: {} }, {
      priorBundleSha: hashB,
      priorStagedSha: hashB,
      newBundleSha: hashB,
    })).toBe(true);
    // Integration: gateway reporting loaded new bundle clears pending_restart even when prior live_bundle_sha256 differed
    const stGb = readJson(hGb.paths.state);
    const curHash = stGb.harnesses.openclaw.bundle_sha256;
    const oldHash = 'c'.repeat(64);
    const oldBundleDir = path.join(hGb.paths.libBundles, oldHash);
    fs.mkdirSync(oldBundleDir, { recursive: true });
    fs.writeFileSync(path.join(oldBundleDir, 'marker.txt'), 'old');
    stGb.harnesses.openclaw.live_bundle_sha256 = oldHash;
    stGb.harnesses.openclaw.pending_restart = true;
    stGb.harnesses.openclaw.retained_bundle_sha256s = [oldHash, curHash];
    writeJson(hGb.paths.state, stGb, 0o600);
    // 3a. Gateway reports still running oldHash -> retains oldHash & keeps pending_restart=true
    const rStillOld = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], {
      ...hGb.env,
      FAKE_OC_GATEWAY_STATE: 'loaded',
      FAKE_OC_LOADED_BUNDLE_SHA: oldHash,
    });
    expect(rStillOld.status, rStillOld.out).toBe(0);
    const stStillOld = readJson(hGb.paths.state).harnesses.openclaw;
    expect(stStillOld.pending_restart).toBe(true);
    expect(stStillOld.live_bundle_sha256).toBe(oldHash);
    expect(stStillOld.retained_bundle_sha256s).toContain(oldHash);
    expect(fs.existsSync(oldBundleDir)).toBe(true);
    // 3b. After real restart, gateway reports loaded curHash -> clears pending_restart and prunes the old bundle
    const rAfterRestart = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], {
      ...hGb.env,
      FAKE_OC_GATEWAY_STATE: 'loaded',
      FAKE_OC_LOADED_BUNDLE_SHA: curHash,
    });
    expect(rAfterRestart.status, rAfterRestart.out).toBe(0);
    const stAfterRestart = readJson(hGb.paths.state).harnesses.openclaw;
    expect(stAfterRestart.pending_restart).toBe(false);
    expect(stAfterRestart.live_bundle_sha256).toBe(curHash);
    expect(stAfterRestart.retained_bundle_sha256s).toBeUndefined();
    expect(fs.existsSync(oldBundleDir)).toBe(false);

    // 5. Legacy bulk migration leaves an edited skill folder alone and takes out an unedited one
    const hMig = makeFakeOpenclawEnv('oc-hs-kept-edited');
    const rLegacy = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', hMig.ws, '--no-resolver-only', '--yes', '--no-schedule'], hMig.env);
    expect(rLegacy.status, rLegacy.out).toBe(0);
    const stLegacy = readJson(hMig.paths.state).harnesses.openclaw;
    expect(stLegacy.workspace_skills.length).toBeGreaterThanOrEqual(2);
    const keptSkill = stLegacy.workspace_skills[0];
    const uneditedSkill = stLegacy.workspace_skills[1];
    const keptSkillFile = path.join(hMig.ws, 'skills', keptSkill, 'SKILL.md');
    fs.writeFileSync(keptSkillFile, fs.readFileSync(keptSkillFile, 'utf8') + '\n# user local customization\n');
    const rMig = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], hMig.env);
    expect(rMig.status, rMig.out).toBe(0);
    expect(fs.readFileSync(keptSkillFile, 'utf8')).toContain('# user local customization');
    expect(fs.existsSync(path.join(hMig.ws, 'skills', uneditedSkill))).toBe(false);

    // 6. GSKILLS_RESOLVER=off fails cleanly BEFORE mutating plugin files, openclaw.json, or GSKILLS_HOME
    const hOff = makeFakeOpenclawEnv('oc-hs-killswitch');
    const cfgBeforeOff = fs.readFileSync(hOff.cfgPath, 'utf8');
    const rOff = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], {
      ...hOff.env,
      GSKILLS_RESOLVER: 'off',
    });
    expect(rOff.status).not.toBe(0);
    expect(rOff.out).toContain('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');
    expect(rOff.out).toContain('GSKILLS_RESOLVER');
    expect(fs.readFileSync(hOff.cfgPath, 'utf8')).toBe(cfgBeforeOff);
    expect(fs.existsSync(path.join(hOff.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID))).toBe(false);
    expect(fs.existsSync(hOff.paths.state)).toBe(false);
    // Direct installOpenclawPlugin call also fails with side: 'none' before mutating
    const bundleOff = ensureResolverBundle(hOff.paths, { coreDir: path.join(REPO, 'lib', 'core') });
    let directOffErr = null;
    try {
      await installOpenclawPlugin(hOff.paths, { ...hOff.env, GSKILLS_RESOLVER: 'off' }, {
        stateDir: hOff.ocState,
        bundle: bundleOff,
      });
    } catch (e) {
      directOffErr = e;
    }
    expect(directOffErr?.code).toBe('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');
    expect(directOffErr?.side).toBe('none');
    expect(fs.readFileSync(hOff.cfgPath, 'utf8')).toBe(cfgBeforeOff);
    expect(fs.existsSync(path.join(hOff.gskillsHome, 'plugins', 'openclaw', OPENCLAW_PLUGIN_ID))).toBe(false);

    // 7. Per-agent allowlist retry loop uses shadow: true for probe/retry attempts so discarded retries never commit session state/dormancy
    const resolveCalls = [];
    const mockRetryClient = {
      async resolve(_input, callOpts) {
        resolveCalls.push({ shadow: Boolean(callOpts.shadow), hidden: [...(callOpts.hidden ?? [])] });
        const hidden = new Set(callOpts.hidden ?? []);
        if (!hidden.has('disallowed-skill')) {
          return {
            failedOpen: false,
            block: '<relevant_skills>disallowed-skill</relevant_skills>',
            suggestions: [{ id: 'disallowed-skill' }],
          };
        }
        return {
          failedOpen: false,
          block: '<relevant_skills>allowed-skill</relevant_skills>',
          suggestions: [{ id: 'allowed-skill' }],
        };
      },
      async logEvent() {},
      async close() {},
    };
    const retryHandlers = modGb.createPluginHandlers({
      stateDir: hOff.ocState,
      openclawConfig: { agents: { list: [{ id: 'strict', workspace: hGb.ws, skills: ['allowed-skill'] }] } },
      client: mockRetryClient,
      preWarm: false,
    });
    const retryRes = await retryHandlers.beforePromptBuild(
      { currentUserMessage: 'run allowed skill' },
      { agentId: 'strict', sessionId: 'shadow-retry-1', oneShotCliRun: true },
    );
    expect(retryRes?.appendContext).toContain('allowed-skill');
    expect(resolveCalls.length).toBe(3);
    // Attempt 0 (disallowed) and Attempt 1 (clean probe) MUST both run with shadow: true
    expect(resolveCalls[0].shadow).toBe(true);
    expect(resolveCalls[1].shadow).toBe(true);
    expect(resolveCalls[1].hidden).toContain('disallowed-skill');
    // Only the final accepted call runs with shadow: false
    expect(resolveCalls[2].shadow).toBe(false);
    expect(resolveCalls[2].hidden).toContain('disallowed-skill');

    // When retries never yield an allowed skill, ZERO non-shadow calls happen
    const exhaustCalls = [];
    const mockExhaustClient = {
      async resolve(_input, callOpts) {
        exhaustCalls.push({ shadow: Boolean(callOpts.shadow) });
        return {
          failedOpen: false,
          block: '<relevant_skills>always-disallowed</relevant_skills>',
          suggestions: [{ id: 'always-disallowed-' + exhaustCalls.length }],
        };
      },
      async logEvent() {},
      async close() {},
    };
    const exhaustHandlers = modGb.createPluginHandlers({
      stateDir: hOff.ocState,
      openclawConfig: { agents: { list: [{ id: 'strict', workspace: hGb.ws, skills: ['allowed-skill'] }] } },
      client: mockExhaustClient,
      preWarm: false,
    });
    const exhaustRes = await exhaustHandlers.beforePromptBuild(
      { currentUserMessage: 'trigger disallowed' },
      { agentId: 'strict', sessionId: 'shadow-retry-2', oneShotCliRun: true },
    );
    expect(exhaustRes).toBeUndefined();
    expect(exhaustCalls.length).toBe(3);
    expect(exhaustCalls.every((c) => c.shadow === true)).toBe(true);

    // 8. --config-plan guards plugins.allow with --expect-current-json
    const hPlan = makeFakeOpenclawEnv('oc-hs-config-plan', {
      initialConfig: { plugins: { allow: ['other-plugin'] } },
    });
    const rPlan = install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], hPlan.env);
    expect(rPlan.status, rPlan.out).toBe(0);
    expect(rPlan.out).toContain('--strict-json --expect-current-json');
    expect(rPlan.out).toContain('other-plugin');

    // 9. Non-owner beforePromptBuild strips raw path: and forces Load: gskills_read({id}). while owner keeps path routing
    const audCalls = [];
    const hAudHandlers = modGb.createPluginHandlers({
      env: hPlan.env,
      stateDir: hPlan.ocState,
      openclawConfig: { agents: { defaults: { workspace: hPlan.ws } } },
      preWarm: false,
      client: {
        async resolve(_input, opts) {
          audCalls.push({ audience: opts.audience, loadHint: opts.loadHint });
          const load = opts.loadHint ?? 'Load: read(path); else gskills_read({id}).';
          return {
            block: '<relevant_skills>\n- id: "qr-code" path: "/tmp/skills/qr-code/SKILL.md" summary: "Make QR codes"\n' + load + '\n</relevant_skills>',
            suggestions: [{ id: 'qr-code', name: 'qr-code' }],
            failedOpen: false,
          };
        },
        async close() {},
      },
    });
    const nonOwnerTurn = await hAudHandlers.beforePromptBuild(
      { currentUserMessage: 'Make a QR code' },
      { agentId: 'main', sessionId: 's-non-owner', sessionKey: 'agent:main:discord:group:123' },
    );
    expect(nonOwnerTurn?.appendContext).toBeTruthy();
    expect(nonOwnerTurn.appendContext).not.toContain('path:');
    expect(nonOwnerTurn.appendContext).toContain('Load: gskills_read({id}).');
    expect(audCalls[0]).toEqual({ audience: 'others', loadHint: 'Load: gskills_read({id}).' });

    const ownerTurn = await hAudHandlers.beforePromptBuild(
      { currentUserMessage: 'Make a QR code' },
      { agentId: 'main', sessionId: 's-owner', sessionKey: 'agent:main:main', oneShotCliRun: true },
    );
    expect(ownerTurn?.appendContext).toContain('path: "/tmp/skills/qr-code/SKILL.md"');
    expect(audCalls[1]).toEqual({ audience: 'owner', loadHint: undefined });

    // 10. Allowlisted agent empty/deduped turn still commits once (non-shadow) to advance the session counter
    const emptyAllowCalls = [];
    const hEmptyAllowCommit = modGb.createPluginHandlers({
      env: hPlan.env,
      stateDir: hPlan.ocState,
      openclawConfig: { agents: { list: [{ id: 'narrow', workspace: hPlan.ws, skills: ['qr-code'] }] } },
      preWarm: false,
      client: {
        async resolve(_input, opts) {
          emptyAllowCalls.push({ shadow: Boolean(opts.shadow) });
          return { block: '', suggestions: [], failedOpen: false };
        },
        async close() {},
      },
    });
    const emptyTurnRes = await hEmptyAllowCommit.beforePromptBuild(
      { currentUserMessage: 'ordinary chat turn' },
      { agentId: 'narrow', sessionId: 's-empty-allow', sessionKey: 'agent:narrow:main' },
    );
    expect(emptyTurnRes).toBeUndefined();
    expect(emptyAllowCalls).toEqual([{ shadow: true }, { shadow: false }]);

    // 11. Cross-workspace legacy bulk migration (workspace A -> meta-skill in workspace B) takes out only what gskills put in A
    const hCrossWs = makeFakeOpenclawEnv('oc-hs-cross-ws');
    const wsA = hCrossWs.ws;
    const wsB = path.join(hCrossWs.root, 'workspace-b');
    fs.mkdirSync(wsB, { recursive: true });
    // Seed legacy bulk install in wsA
    const legacySkillDir = path.join(wsA, 'skills', 'qr-code');
    fs.mkdirSync(legacySkillDir, { recursive: true });
    fs.writeFileSync(path.join(legacySkillDir, 'SKILL.md'), '---\nname: qr-code\ndescription: test\n---\nBody\n');
    expect(install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', wsA, '--yes', '--no-schedule'], hCrossWs.env).status).toBe(0);
    // Simulate prior legacy-bulk state pointing to wsA with an owned skill
    const stCross = readJson(hCrossWs.paths.state);
    fs.rmSync(path.join(wsA, 'skills', 'gskills'), { recursive: true, force: true });
    fs.rmSync(legacySkillDir, { recursive: true, force: true });
    fs.mkdirSync(legacySkillDir, { recursive: true });
    fs.writeFileSync(path.join(legacySkillDir, 'SKILL.md'), '---\nname: qr-code\ndescription: test\n---\nBody\n');
    stCross.harnesses.openclaw = {
      ...stCross.harnesses.openclaw,
      resolver_only: false,
      meta_skill_only: false,
      openclaw_mode: 'legacy-bulk',
      openclaw_delivery: 'legacy-bulk',
      standalone_workspace: wsA,
      workspace_skills: ['qr-code'],
      workspace_skill_digests: { 'qr-code': folderInventoryDigest(legacySkillDir).digest },
      digest_v: 2,
    };
    delete stCross.harnesses.openclaw.meta_skill_path;
    delete stCross.harnesses.openclaw.meta_skill_file;
    delete stCross.harnesses.openclaw.meta_skill_digest;
    writeJson(hCrossWs.paths.state, stCross, 0o600);
    // Migrate explicitly from legacy-bulk in wsA to meta-skill in wsB
    const rCrossMig = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--openclaw-workspace', wsB, '--yes', '--no-schedule'], hCrossWs.env);
    expect(rCrossMig.status, rCrossMig.out).toBe(0);
    expect(fs.existsSync(path.join(wsB, 'skills', 'gskills', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(legacySkillDir)).toBe(false);
  });
});
