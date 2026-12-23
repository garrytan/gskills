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
  rollbackOpenclawMetaSkillOp,
  rollbackOpenclawPluginOp,
  stageOpenclawPlugin,
} from '../../lib/install/openclaw-plugin.mjs';
import { folderInventoryDigest } from '../../lib/install/folder-host.mjs';
import { Journal, rollback } from '../../lib/install/journal.mjs';
import { ensureResolverBundle, pruneResolverBundles } from '../../lib/install/resolver.mjs';
import { gskillsPaths, readJson, sha256, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { bun, install, makeEnv, REPO, run, shimBin, testDir } from './helpers.mjs';
const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');

setDefaultTimeout(120_000);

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
  writeJson(stateFile, { calls: [], timeoutConsumed: false });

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
    'tracker.calls.push(args);',
    'fs.writeFileSync(stateFile, JSON.stringify(tracker, null, 2));',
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
    '  c.plugins.entries["gskills-skill-resolver"] = { ...(c.plugins.entries["gskills-skill-resolver"] ?? {}), enabled: true };',
    '  c.plugins.installs ??= {};',
    '  c.plugins.installs["gskills-skill-resolver"] = { source: "path", sourcePath: dir, installPath: dir };',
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

    // Rollback cleans plugin registration & staged dir
    const rb = install(REPO, ['--rollback', '--yes'], h.env);
    expect(rb.status, rb.out).toBe(0);
    const ocAfterRb = readJson(h.cfgPath);
    expect(ocAfterRb.plugins?.entries?.[OPENCLAW_PLUGIN_ID]).toBeUndefined();
    expect(ocAfterRb.plugins?.load?.paths).toBeUndefined();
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
    const metaPath = path.join(h.ws, 'skills', 'gskills', 'SKILL.md');
    const env = { ...h.env, BUN_INSTALL: 'toolchain' };
    const go = () => install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--yes', '--no-schedule'], env);
    fs.mkdirSync(path.dirname(command), { recursive: true });
    let r;
    for (const mine of ['echo mine', 'exec node "$HOME/tool/cli.mjs"']) {
      fs.writeFileSync(command, '#!/bin/sh\n' + mine + '\n', { mode: 0o755 });
      r = go();
      expect(r.status, r.out).not.toBe(0);
      expect(r.out).toContain('Set BUN_INSTALL to a full path');
      expect(fs.readFileSync(command, 'utf8')).toContain(mine);
      expect(fs.existsSync(metaPath)).toBe(false);
      expect(fs.existsSync(h.paths.state)).toBe(false);
    }
    fs.rmSync(command);
    for (let i = 0; i < 2; i++) {
      r = go();
      expect(r.status, r.out).toBe(0);
      expect(fs.readFileSync(metaPath, 'utf8')).toContain(command);
    }
  });

  test('T5: --openclaw-workspace <dir> writes ~87-token stdin meta-skill with zero openclaw.json edits, guards unmanaged conflict, and rolls back cleanly', () => {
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

    // Rollback removes meta-skill cleanly
    const rb = install(REPO, ['--rollback', '--yes'], h.env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.existsSync(metaPath)).toBe(false);

    // Unmanaged pre-existing <ws>/skills/gskills/SKILL.md is refused cleanly
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    fs.writeFileSync(metaPath, '---\nname: gskills\ndescription: user custom\n---\nKeep me.\n');
    const rConflict = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', h.ws, '--yes', '--no-schedule'], h.env);
    expect(rConflict.status).not.toBe(0);
    expect(fs.readFileSync(metaPath, 'utf8')).toContain('Keep me.');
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

  test('Guardrail #2: OpenClaw CLI timeout reports side=unknown and --resume reconciles cleanly', () => {
    const h = makeFakeOpenclawEnv('oc-g2-timeout', { timeoutOnStep: 'install' });
    const rFail = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--json', '--no-schedule'], h.env);
    expect(rFail.status).not.toBe(0);
    expect(rFail.out).toContain('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED');
    expect(rFail.out).toContain('"side_effects":"unknown"');

    // --resume reconciles already-linked plugin cleanly on retry
    const rResume = install(REPO, ['--resume', '--yes', '--no-schedule'], h.env);
    expect(rResume.status, rResume.out).toBe(0);
    expect(readJson(h.paths.state).harnesses.openclaw.openclaw_mode).toBe('plugin');
  });

  test('PR-1 handoff regressions #1, #2, #3, #4, #7, #9: verified detach + pending_detach + retryable journal + keepForGuard + Hermes GSKILLS_RESOLVER=off + corrupt bundle swap + sync all_harnesses_detached short-circuit', () => {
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

    // Handoff #2: rollback() keeps journal retryable (rollback_incomplete: true) when an op handler is unhandled
    const jRoot = testDir('handoff-2-unhandled');
    const jEnv = makeEnv(jRoot);
    const jPaths = gskillsPaths(jEnv);
    fs.mkdirSync(jPaths.gskills, { recursive: true });
    const j = Journal.open(jPaths, { argv: ['--yes'] });
    const opId = j.recordOp({ kind: 'openclaw_plugin', harness: 'openclaw', target: path.join(jRoot, 'p') });
    j.commitOp(opId, { applied: true });
    j.finish();
    const rbRes = rollback(jPaths, { force: true, opHandlers: {} });
    expect(rbRes.incomplete).toBe(true);
    const jAfter = readJson(jPaths.journal);
    expect(jAfter.status).not.toBe('rolled_back');
    expect(jAfter.rollback_incomplete).toBe(true);
    expect(jAfter.unhandled_ops.map((u) => u.id)).toContain(opId);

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

  test('review regressions: multi-agent overlap guard, upgrade rollback restore, --config-plan staging, mode-switch detach failure, and meta-skill scoped uninstall', () => {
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

    // 2. Rolling back a plugin upgrade restores prior files & preserves registration instead of deleting
    const o2 = makeFakeOpenclawEnv('oc-reg-upgrade-rollback');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], o2.env).status).toBe(0);
    const pDir2 = path.join(o2.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
    const beforeIndex = fs.readFileSync(path.join(pDir2, 'index.js'), 'utf8');
    const beforeState = readJson(o2.paths.state);
    expect(beforeState.harnesses.openclaw.plugin_id).toBe(OPENCLAW_PLUGIN_ID);
    // Simulate a prior version by changing a comment marker in index.js + updating state digest so ownership holds,
    // then run a second install (upgrade) and roll it back.
    const markerIndex = beforeIndex + '\n// prior-v1-marker\n';
    fs.writeFileSync(path.join(pDir2, 'index.js'), markerIndex);
    beforeState.harnesses.openclaw.plugin_file_digests['index.js'] = sha256(markerIndex);
    writeJson(o2.paths.state, beforeState, 0o600);
    const upRes = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], o2.env);
    expect(upRes.status, upRes.out).toBe(0);
    expect(fs.readFileSync(path.join(pDir2, 'index.js'), 'utf8')).not.toContain('prior-v1-marker');
    const rb2 = install(REPO, ['--rollback', '--yes'], o2.env);
    expect(rb2.status, rb2.out).toBe(0);
    // Prior plugin files AND OpenClaw registration must be restored intact!
    expect(fs.existsSync(pDir2)).toBe(true);
    expect(fs.readFileSync(path.join(pDir2, 'index.js'), 'utf8')).toContain('prior-v1-marker');
    const cfgAfterRb2 = readJson(o2.cfgPath);
    expect(cfgAfterRb2.plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.enabled).toBe(true);
    expect(cfgAfterRb2.plugins?.installs?.[OPENCLAW_PLUGIN_ID]).toBeTruthy();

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
    // Resuming with --resume --force detaches the modified plugin and completes the meta-skill switch cleanly
    const swForce = install(REPO, ['--resume', '--force', '--yes'], o4.env);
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

  test('red-team regressions: meta-skill --audience others, airtight allowlist & empty currentUserMessage, JSON5/$include fail-closed, --config-plan non-destructive switch, mode-switch rollback restore, surgical plugins.allow rollback, and edited meta-skill protection', async () => {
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

    // RT#6 (meta-skill -> plugin -> rollback restores meta-skill)
    // First revert edit so mode switch can proceed cleanly, then switch meta-skill -> plugin, then rollback!
    fs.writeFileSync(metaFile1, metaText1);
    const rToPlugin = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rt1.env);
    expect(rToPlugin.status, rToPlugin.out).toBe(0);
    expect(fs.existsSync(metaFile1)).toBe(false);
    const rRbToMeta = install(REPO, ['--rollback', '--yes'], rt1.env);
    expect(rRbToMeta.status, rRbToMeta.out).toBe(0);
    expect(fs.existsSync(metaFile1)).toBe(true);
    expect(fs.readFileSync(metaFile1, 'utf8')).toBe(metaText1);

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

    // RT#6 (plugin -> meta-skill -> rollback restores plugin files AND OpenClaw registration!)
    const rToMeta = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rt5.ws, '--yes', '--no-schedule'], rt5.env);
    expect(rToMeta.status, rToMeta.out).toBe(0);
    expect(fs.existsSync(pDir5)).toBe(false);
    const rRbToPlugin = install(REPO, ['--rollback', '--yes'], rt5.env);
    expect(rRbToPlugin.status, rRbToPlugin.out).toBe(0);
    expect(fs.existsSync(path.join(pDir5, 'index.js'))).toBe(true);
    const cfgAfterPluginRb = readJson(rt5.cfgPath);
    expect(cfgAfterPluginRb.plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.enabled).toBe(true);
    expect(cfgAfterPluginRb.plugins?.allow).toContain(OPENCLAW_PLUGIN_ID);

    // RT#8: upgrade rollback surgically removes only gskills-skill-resolver from plugins.allow, preserving admin edits made since install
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
    const rRb8 = install(REPO, ['--rollback', '--yes'], rt8.env);
    expect(rRb8.status, rRb8.out).toBe(0);
    const cfg8After = readJson(rt8.cfgPath);
    expect(cfg8After.plugins.allow).toEqual(['keep-a', 'admin-added-c']);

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

    // P2 RT#1 + #3: detach rollback restores full entry_before.config (excludedAgentIds) and refuses clobbering conflicting files without --force
    const rtP2 = makeFakeOpenclawEnv('oc-p2-rt-detach-rb');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtP2.env).status).toBe(0);
    const cfgP2 = readJson(rtP2.cfgPath);
    cfgP2.plugins.entries[OPENCLAW_PLUGIN_ID].config = { excludedAgentIds: ['ops-bot'] };
    writeJson(rtP2.cfgPath, cfgP2);
    expect(install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rtP2.ws, '--yes', '--no-schedule'], rtP2.env).status).toBe(0);
    // Place an unexpected file at the old plugin dir -> ordinary rollback MUST refuse without --force
    const pDirP2 = path.join(rtP2.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
    fs.mkdirSync(pDirP2, { recursive: true });
    fs.writeFileSync(path.join(pDirP2, 'custom.txt'), 'keep me');
    const rbBlock = install(REPO, ['--rollback', '--yes'], rtP2.env);
    expect(rbBlock.status).not.toBe(0);
    expect(rbBlock.out).toContain('GSKILLS_ROLLBACK_BLOCKED');
    fs.rmSync(pDirP2, { recursive: true, force: true });
    const rbClean = install(REPO, ['--rollback', '--yes'], rtP2.env);
    expect(rbClean.status, rbClean.out).toBe(0);
    expect(readJson(rtP2.cfgPath).plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.config?.excludedAgentIds).toEqual(['ops-bot']);

    // P2 RT#2 + #5: --config-plan from meta-skill to plugin preserves active meta_skill_only record, and detach rollback refuses overwriting a newly created SKILL.md
    const rtP2b = makeFakeOpenclawEnv('oc-p2-rt-meta-plan');
    expect(install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', rtP2b.ws, '--yes', '--no-schedule'], rtP2b.env).status).toBe(0);
    const planToPlug = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], rtP2b.env);
    expect(planToPlug.status, planToPlug.out).toBe(0);
    const stAfterMetaPlan = readJson(rtP2b.paths.state);
    expect(stAfterMetaPlan.harnesses?.openclaw?.meta_skill_only).toBe(true);
    expect(stAfterMetaPlan.harnesses?.openclaw?.openclaw_delivery).toBe('meta-skill');
    expect(stAfterMetaPlan.harnesses?.openclaw?.staged_plugin_plan?.plugin_id).toBe(OPENCLAW_PLUGIN_ID);
    // Now actually switch meta-skill -> plugin, place a brand-new SKILL.md at old path, and verify rollback blocks without --force
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtP2b.env).status).toBe(0);
    const metaP2b = path.join(rtP2b.ws, 'skills', 'gskills', 'SKILL.md');
    fs.mkdirSync(path.dirname(metaP2b), { recursive: true });
    fs.writeFileSync(metaP2b, 'user replacement skill');
    const rbMetaBlock = install(REPO, ['--rollback', '--yes'], rtP2b.env);
    expect(rbMetaBlock.status).not.toBe(0);
    expect(rbMetaBlock.out).toContain('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.readFileSync(metaP2b, 'utf8')).toBe('user replacement skill');
  });

  test('ownership and rollback regressions: worker recordActivation, symlinked openclaw.json detach/rollback, bundle retention on rollback, sibling plugin preservation, staging ownership, foreign registration guard, plan-only meta-skill, and fail-closed legacy file prune', async () => {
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

    // 2. Symlinked openclaw.json supports plugin detach and detach rollback cleanly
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
    const rbSym = install(REPO, ['--rollback', '--yes'], rtSym.env);
    expect(rbSym.status, rbSym.out).toBe(0);
    expect(readJson(realCfgTarget).plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.enabled).toBe(true);

    // 3. Bundle retention across plugin -> meta-skill -> rollback: restored worker.js actually serves selfTest()!
    const stAfterRb = readJson(rtSym.paths.state);
    const restoredBundleDir = path.join(rtSym.paths.libBundles, stAfterRb.harnesses.openclaw.bundle_sha256);
    expect(fs.existsSync(restoredBundleDir)).toBe(true);
    const restoredWorkerMod = await import(pathToFileURL(path.join(rtSym.paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID, 'worker.js')).href + '?rb=' + Date.now());
    const rbSelfTest = await restoredWorkerMod.selfTest('make a QR code', { deadlineMs: 2500, env: rtSym.env });
    expect(rbSelfTest.ok).toBe(true);
    expect(rbSelfTest.shadowOutput).toBeTruthy();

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

    // 11. Upgrade rollback refuses silently succeeding when openclaw CLI is missing and config restoration is required
    const rtRbCli = makeFakeOpenclawEnv('oc-reg-rb-nocli');
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtRbCli.env).status).toBe(0);
    const cfgRbCli = readJson(rtRbCli.cfgPath);
    cfgRbCli.plugins.entries[OPENCLAW_PLUGIN_ID].hooks = { allowConversationAccess: false };
    writeJson(rtRbCli.cfgPath, cfgRbCli);
    expect(install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], rtRbCli.env).status).toBe(0);
    const noOcPathDir = path.join(rtRbCli.root, 'no-oc-bin');
    fs.mkdirSync(noOcPathDir, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(noOcPathDir, 'bun'));
    const nodeBin = whichReal('node');
    if (nodeBin) fs.symlinkSync(nodeBin, path.join(noOcPathDir, 'node'));
    const rbNoCli = install(REPO, ['--rollback', '--yes'], { ...rtRbCli.env, PATH: noOcPathDir + ':/usr/bin:/bin' });
    expect(rbNoCli.status).not.toBe(0);
    expect(rbNoCli.out).toContain('GSKILLS_ROLLBACK_BLOCKED');
    // Once openclaw CLI is restored on PATH, rollback completes cleanly and restores allowConversationAccess=false
    const rbWithCli = install(REPO, ['--rollback', '--yes'], rtRbCli.env);
    expect(rbWithCli.status, rbWithCli.out).toBe(0);
    expect(readJson(rtRbCli.cfgPath).plugins?.entries?.[OPENCLAW_PLUGIN_ID]?.hooks?.allowConversationAccess).toBe(false);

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

    // 13. Pending workspace_meta_skill rollback refuses overwriting user-edited file without --force
    const pendingMetaFile = path.join(rtRbCli.root, 'pending-meta', 'skills', 'gskills', 'SKILL.md');
    fs.mkdirSync(path.dirname(pendingMetaFile), { recursive: true });
    fs.writeFileSync(pendingMetaFile, 'user customized skill after interrupted write');
    expect(() => rollbackOpenclawMetaSkillOp({
      kind: 'workspace_meta_skill',
      status: 'pending',
      target: pendingMetaFile,
      before: null,
      meta: { before_digest: null, intended_digest: sha256('original generated meta skill') },
    }, { force: false })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|modified after an interrupted install/);
    expect(fs.readFileSync(pendingMetaFile, 'utf8')).toBe('user customized skill after interrupted write');

    // 14. pending_restart clears cleanly when gateway is loaded and live hash already equals staged bundle
    const stClear = readJson(rtSame.paths.state);
    stClear.harnesses.openclaw.live_bundle_sha256 = stClear.harnesses.openclaw.bundle_sha256;
    stClear.harnesses.openclaw.pending_restart = true;
    writeJson(rtSame.paths.state, stClear, 0o600);
    const reinstClear = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], { ...rtSame.env, FAKE_OC_GATEWAY_STATE: 'loaded' });
    expect(reinstClear.status, reinstClear.out).toBe(0);
    expect(readJson(rtSame.paths.state).harnesses.openclaw.pending_restart).toBe(false);
  });

  test('post-stack hardening: quoted-heredoc meta-skill, corrupt GBrain fail-closed yield, gateway bundle reconciliation, pending upgrade rollback digests, kept_edited journal skip, GSKILLS_RESOLVER=off preflight, shadow allowlist retry, and linked-plugin config-plan rollback', async () => {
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
    // 3b. After real restart, gateway reports loaded curHash -> clears pending_restart, retains oldHash only while referenced by rollback journal, and prunes cleanly once journal advances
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
    // Rollback journal still references oldHash as prior_bundle_sha256 so --rollback cannot strand it;
    // once journal no longer references oldHash (next install or includeJournal: false), prune removes oldBundleDir cleanly.
    expect(fs.existsSync(oldBundleDir)).toBe(true);
    const rSteady = install(REPO, ['--harness', 'openclaw', '--resolver-only', '--yes', '--no-schedule'], {
      ...hGb.env,
      FAKE_OC_GATEWAY_STATE: 'loaded',
      FAKE_OC_LOADED_BUNDLE_SHA: curHash,
    });
    expect(rSteady.status, rSteady.out).toBe(0);
    expect(fs.existsSync(oldBundleDir)).toBe(false);

    // 4. Pending upgrade rollback verifies intended per-file digests and blocks concurrent user edits without --force
    const pendDir = path.join(hGb.root, 'pending-upgrade-plugin');
    fs.mkdirSync(pendDir, { recursive: true });
    const priorIdx = '// prior v1 index\n';
    const intendedIdx = '// intended v2 index\n';
    const priorPkg = '{"name":"gskills-skill-resolver","version":"1.0.0"}\n';
    const priorMan = '{"id":"gskills-skill-resolver"}\n';
    const priorWkr = '// worker v1\n';
    fs.writeFileSync(path.join(pendDir, 'package.json'), priorPkg);
    fs.writeFileSync(path.join(pendDir, 'openclaw.plugin.json'), priorMan);
    fs.writeFileSync(path.join(pendDir, 'worker.js'), priorWkr);
    fs.writeFileSync(path.join(pendDir, 'index.js'), '// concurrent user edit after interrupted upgrade\n');
    const pendingOp = {
      kind: 'openclaw_plugin',
      status: 'pending',
      target: pendDir,
      before: {
        existed: true,
        had_prior_registration: true,
        had_prior_files: true,
        prior_files: {
          'package.json': priorPkg,
          'openclaw.plugin.json': priorMan,
          'worker.js': priorWkr,
          'index.js': priorIdx,
        },
        state_dir: hGb.ocState,
      },
      meta: {
        state_dir: hGb.ocState,
        intended_file_digests: {
          'package.json': sha256(priorPkg),
          'openclaw.plugin.json': sha256(priorMan),
          'worker.js': sha256(priorWkr),
          'index.js': sha256(intendedIdx),
        },
        prior_file_digests: {
          'package.json': sha256(priorPkg),
          'openclaw.plugin.json': sha256(priorMan),
          'worker.js': sha256(priorWkr),
          'index.js': sha256(priorIdx),
        },
      },
    };
    expect(() => rollbackOpenclawPluginOp(pendingOp, { paths: hGb.paths, env: hGb.env, force: false })).toThrow(/GSKILLS_ROLLBACK_BLOCKED|interrupted upgrade/);
    expect(fs.readFileSync(path.join(pendDir, 'index.js'), 'utf8')).toContain('concurrent user edit');
    // When on-disk file matches intended digest (clean interrupted upgrade), rollback restores prior files cleanly
    fs.writeFileSync(path.join(pendDir, 'index.js'), intendedIdx);
    const rbPendingOk = rollbackOpenclawPluginOp(pendingOp, { paths: hGb.paths, env: hGb.env, force: false });
    expect(rbPendingOk.status).toBe('restored');
    expect(fs.readFileSync(path.join(pendDir, 'index.js'), 'utf8')).toBe(priorIdx);

    // 5. Legacy bulk migration does NOT journal kept_edited skill directories
    const hMig = makeFakeOpenclawEnv('oc-hs-kept-edited-journal');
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
    const migJournal = readJson(hMig.paths.journal);
    const touchedPaths = (migJournal.touched ?? []).map((t) => path.resolve(t.path));
    expect(touchedPaths).not.toContain(path.resolve(path.join(hMig.ws, 'skills', keptSkill)));
    expect(touchedPaths).toContain(path.resolve(path.join(hMig.ws, 'skills', uneditedSkill)));
    // User can continue editing the kept skill and still roll back cleanly without GSKILLS_ROLLBACK_BLOCKED
    fs.writeFileSync(keptSkillFile, fs.readFileSync(keptSkillFile, 'utf8') + '\n# second user edit after migration\n');
    const rbMig = install(REPO, ['--rollback', '--yes'], hMig.env);
    expect(rbMig.status, rbMig.out).toBe(0);
    expect(fs.readFileSync(keptSkillFile, 'utf8')).toContain('# second user edit after migration');
    expect(fs.existsSync(path.join(hMig.ws, 'skills', uneditedSkill, 'SKILL.md'))).toBe(true);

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

    // 8. --config-plan guards plugins.allow with --expect-current-json and handles --rollback --dry-run & --rollback cleanly
    const hPlan = makeFakeOpenclawEnv('oc-hs-config-plan-rb', {
      initialConfig: { plugins: { allow: ['other-plugin'] } },
    });
    const rPlan = install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], hPlan.env);
    expect(rPlan.status, rPlan.out).toBe(0);
    expect(rPlan.out).toContain('--strict-json --expect-current-json');
    expect(rPlan.out).toContain('other-plugin');
    const planJournal = readJson(hPlan.paths.journal);
    expect(planJournal.openclaw_plan).toBeUndefined();
    expect(planJournal.openclaw_plugin_plan?.mode).toBe('openclaw-plugin');
    const allowCmd = planJournal.openclaw_plugin_plan.commands.find((c) => c.includes('plugins.allow'));
    expect(allowCmd).toContain('--strict-json --expect-current-json');
    expect(allowCmd).toContain(JSON.stringify(['other-plugin']));

    // --rollback --dry-run MUST NOT crash (no change.after.at(-1) TypeError!)
    const rbPlanDry = install(REPO, ['--rollback', '--dry-run'], hPlan.env);
    expect(rbPlanDry.status, rbPlanDry.out).toBe(0);
    expect(rbPlanDry.out).toContain('unapplied --config-plan');

    // If operator applied the printed plan (plugin now registered in openclaw.json), rollback blocks cleanly
    const stagedPathPlan = planJournal.openclaw_plugin_plan.plugin_path;
    const cfgApplied = readJson(hPlan.cfgPath);
    cfgApplied.plugins.load = { paths: [stagedPathPlan] };
    cfgApplied.plugins.installs = { [OPENCLAW_PLUGIN_ID]: { source: 'path', installPath: stagedPathPlan, sourcePath: stagedPathPlan } };
    writeJson(hPlan.cfgPath, cfgApplied);
    const rbAppliedBlocked = install(REPO, ['--rollback', '--yes'], hPlan.env);
    expect(rbAppliedBlocked.status).not.toBe(0);
    expect(rbAppliedBlocked.out).toContain('GSKILLS_ROLLBACK_BLOCKED');
    expect(rbAppliedBlocked.out).toContain('openclaw plugins uninstall ' + OPENCLAW_PLUGIN_ID);
    expect(fs.existsSync(path.join(stagedPathPlan, 'index.js'))).toBe(true);

    // Unapplied plan rolls back cleanly and removes staged files
    const cfgUnapplied = readJson(hPlan.cfgPath);
    delete cfgUnapplied.plugins.load;
    delete cfgUnapplied.plugins.installs;
    writeJson(hPlan.cfgPath, cfgUnapplied);
    const rbPlanOk = install(REPO, ['--rollback', '--yes'], hPlan.env);
    expect(rbPlanOk.status, rbPlanOk.out).toBe(0);
    expect(fs.existsSync(path.join(stagedPathPlan, 'index.js'))).toBe(false);

    // Backward compatibility: legacy journal with openclaw_plan (mode: 'openclaw-plugin', no .after) never crashes on --rollback --dry-run
    const hLegacyPlan = makeFakeOpenclawEnv('oc-hs-legacy-plan-rb');
    expect(install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], hLegacyPlan.env).status).toBe(0);
    const jLegacy = readJson(hLegacyPlan.paths.journal);
    jLegacy.openclaw_plan = jLegacy.openclaw_plugin_plan;
    delete jLegacy.openclaw_plugin_plan;
    writeJson(hLegacyPlan.paths.journal, jLegacy, 0o600);
    const rbLegacyDry = install(REPO, ['--rollback', '--dry-run'], hLegacyPlan.env);
    expect(rbLegacyDry.status, rbLegacyDry.out).toBe(0);
    const rbLegacyOk = install(REPO, ['--rollback', '--yes'], hLegacyPlan.env);
    expect(rbLegacyOk.status, rbLegacyOk.out).toBe(0);

    // 8b. Existing working linked plugin -> unapplied --config-plan -> --rollback restores prior files and preserves existing registration
    const hUpgradePlan = makeFakeOpenclawEnv('oc-hs-upgrade-plan-rb');
    const rInitial = install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--yes', '--no-schedule'], hUpgradePlan.env);
    expect(rInitial.status, rInitial.out).toBe(0);
    const upgPluginDir = readJson(hUpgradePlan.paths.state).harnesses.openclaw.plugin_dir;
    const beforePkg = fs.readFileSync(path.join(upgPluginDir, 'package.json'), 'utf8');
    const beforeCfg = readJson(hUpgradePlan.cfgPath);
    const rUpgPlan = install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], hUpgradePlan.env);
    expect(rUpgPlan.status, rUpgPlan.out).toBe(0);
    const upgPlanJournal = readJson(hUpgradePlan.paths.journal);
    expect(upgPlanJournal.openclaw_plugin_plan?.prior_registered).toBe(true);
    expect(upgPlanJournal.openclaw_plugin_plan?.prior_files_present).toBe(true);
    const rbUpgDry = install(REPO, ['--rollback', '--dry-run'], hUpgradePlan.env);
    expect(rbUpgDry.status, rbUpgDry.out).toBe(0);
    expect(rbUpgDry.out).toContain('keeping the existing OpenClaw registration');
    const rbUpgOk = install(REPO, ['--rollback', '--yes'], hUpgradePlan.env);
    expect(rbUpgOk.status, rbUpgOk.out).toBe(0);
    expect(fs.readFileSync(path.join(upgPluginDir, 'package.json'), 'utf8')).toBe(beforePkg);
    expect(readJson(hUpgradePlan.cfgPath)).toEqual(beforeCfg);

    // 8c. Applied upgrade --config-plan that flipped enabled/allowConversationAccess/plugins.allow blocks rollback with surgical undo (no plugins uninstall)
    const hAppliedUpg = makeFakeOpenclawEnv('oc-hs-applied-upg-plan');
    expect(install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--yes', '--no-schedule'], hAppliedUpg.env).status).toBe(0);
    const cfgBeforeUpg = readJson(hAppliedUpg.cfgPath);
    cfgBeforeUpg.plugins.entries[OPENCLAW_PLUGIN_ID].enabled = false;
    cfgBeforeUpg.plugins.entries[OPENCLAW_PLUGIN_ID].hooks.allowConversationAccess = false;
    cfgBeforeUpg.plugins.allow = ['other-plugin'];
    writeJson(hAppliedUpg.cfgPath, cfgBeforeUpg);
    expect(install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], hAppliedUpg.env).status).toBe(0);
    // Simulate operator applying the printed upgrade config commands
    const cfgAfterApply = readJson(hAppliedUpg.cfgPath);
    cfgAfterApply.plugins.entries[OPENCLAW_PLUGIN_ID].enabled = true;
    cfgAfterApply.plugins.entries[OPENCLAW_PLUGIN_ID].hooks.allowConversationAccess = true;
    cfgAfterApply.plugins.allow = ['other-plugin', OPENCLAW_PLUGIN_ID];
    writeJson(hAppliedUpg.cfgPath, cfgAfterApply);
    const rbAppliedUpg = install(REPO, ['--rollback', '--yes'], hAppliedUpg.env);
    expect(rbAppliedUpg.status).not.toBe(0);
    expect(rbAppliedUpg.out).toContain('GSKILLS_ROLLBACK_BLOCKED');
    expect(rbAppliedUpg.out).not.toContain('openclaw plugins uninstall');
    expect(rbAppliedUpg.out).toContain('enabled false');
    expect(rbAppliedUpg.out).toContain('allowConversationAccess false');
    expect(rbAppliedUpg.out).toContain('plugins.allow');

    // 8d. Fresh applied --config-plan with pre-existing plugins.allow entry never suggests removing plugins.allow
    const hPreAllow = makeFakeOpenclawEnv('oc-hs-pre-allow-plan', {
      initialConfig: { plugins: { allow: ['other-plugin', OPENCLAW_PLUGIN_ID] } },
    });
    expect(install(REPO, ['--harness', 'openclaw', '--standalone', '--resolver-only', '--config-plan', '--yes', '--no-schedule'], hPreAllow.env).status).toBe(0);
    const preAllowJournal = readJson(hPreAllow.paths.journal);
    expect(preAllowJournal.openclaw_plugin_plan.allow_entry_added).toBe(false);
    const preAllowCfg = readJson(hPreAllow.cfgPath);
    preAllowCfg.plugins.load = { paths: [preAllowJournal.openclaw_plugin_plan.plugin_path] };
    preAllowCfg.plugins.installs = { [OPENCLAW_PLUGIN_ID]: { source: 'path', installPath: preAllowJournal.openclaw_plugin_plan.plugin_path } };
    writeJson(hPreAllow.cfgPath, preAllowCfg);
    const rbPreAllow = install(REPO, ['--rollback', '--yes'], hPreAllow.env);
    expect(rbPreAllow.status).not.toBe(0);
    expect(rbPreAllow.out).toContain('GSKILLS_ROLLBACK_BLOCKED');
    expect(rbPreAllow.out).toContain('openclaw plugins uninstall ' + OPENCLAW_PLUGIN_ID);
    expect(rbPreAllow.out).not.toContain('plugins.allow');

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

    // 11. Cross-workspace legacy bulk migration (workspace A -> meta-skill in workspace B) preserves both roots for --rollback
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
    const crossJournal = readJson(hCrossWs.paths.journal);
    expect(crossJournal.openclaw_standalone_workspaces).toContain(path.resolve(wsA));
    expect(crossJournal.openclaw_standalone_workspaces).toContain(path.resolve(wsB));
    // Rollback must restore wsA's removed skill AND remove wsB's meta-skill cleanly
    const rbCross = install(REPO, ['--rollback', '--yes'], hCrossWs.env);
    expect(rbCross.status, rbCross.out).toBe(0);
    expect(fs.existsSync(path.join(legacySkillDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(wsB, 'skills', 'gskills', 'SKILL.md'))).toBe(false);
  });
});
