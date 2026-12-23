import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { installPlugin } from '../../lib/install/claude.mjs';
import { coverage, guardStatus, localAllows, loadTable, restamp, ruleOf, syncGuard, tableNames, TESTED, validTool } from '../../lib/install/guard.mjs';
import { BUSY } from '../../lib/install/journal.mjs';
import { buildManifest, dirSource } from '../../lib/install/manifest.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { followPaths, MARKET, writeRecords } from '../../lib/follow/follows.mjs';
import { gskillsPaths, readJson, sha256, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { bun, gskills, install, jsonError, makeEnv, makeLinkedEnv, makeSource, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const STAND_INS = path.join(REPO, 'test', 'install', 'stand-ins');
const TABLE = loadTable(REPO);
const NAMES = tableNames(TABLE);
const RULES = NAMES.map(ruleOf);

// A gskills home with state.json at level 2 for Claude Code at the tested
// version, and a settings file, written straight to disk: no install.
function home(label, { settings, level = 2, guard, claudeDir } = {}) {
  const root = testDir(label);
  const env = makeEnv(root, claudeDir ? { CLAUDE_CONFIG_DIR: path.join(root, claudeDir) } : {});
  const paths = { ...gskillsPaths(env), claudeManagedSettings: path.join(root, 'no-managed-settings.json') };
  fs.mkdirSync(paths.gskills, { recursive: true });
  writeJson(paths.state, { schema_version: 1, level, harnesses: { 'claude-code': { version: TESTED['claude-code'] } }, skills: {}, ...(guard ? { guard } : {}) });
  if (settings !== undefined) writeJson(paths.claudeSettings, settings);
  return { root, env, paths };
}
const sync = (paths, opts = {}) => syncGuard(paths, { tableDir: REPO, ...opts });
const settingsOf = (paths) => readJson(paths.claudeSettings);
const askOf = (paths) => settingsOf(paths).permissions?.ask ?? [];
const guardOf = (paths) => readJson(paths.state).guard;

describe('the Claude Code lock', () => {
  test('at level 2 it writes one ask rule per table tool, keeps the rest of the file, and a second sync changes nothing', () => {
    const { paths } = home('cc-write', { settings: { theme: 'dark', permissions: { ask: ['mcp__mine__thing'], deny: ['Bash(rm:*)'] } } });
    const out = sync(paths);
    expect(out.harnesses['claude-code'].result).toBe('committed');
    const s = settingsOf(paths);
    expect(s.theme).toBe('dark');
    expect(s.permissions.deny).toEqual(['Bash(rm:*)']);
    expect(s.permissions.ask).toEqual(['mcp__mine__thing', ...RULES]);
    expect(RULES.every((r) => r.startsWith('mcp__*__') && !/[()]/.test(r))).toBe(true);
    expect(guardOf(paths).entries['claude-code'].rules.map((r) => r.rule)).toEqual(RULES);
    expect(out.newly['claude-code'].added).toEqual(NAMES);
    const again = sync(paths);
    expect(again.harnesses['claude-code'].result).toBe('unchanged');
    expect(again.newly['claude-code'].added).toEqual([]);
  });

  test('level 1 keeps the reminder only, level 0 is off, and both take out only gskills\' rules', () => {
    const { paths } = home('cc-levels', { settings: { permissions: { ask: ['mcp__mine__thing'] } } });
    sync(paths);
    for (const level of [1, 0]) {
      sync(paths);
      const out = sync(paths, { level });
      expect(out.harnesses['claude-code'].state).toBe(level ? 'reminder_only' : 'off');
      expect(askOf(paths)).toEqual(['mcp__mine__thing']);
      sync(paths, { level: 2 });
      expect(askOf(paths).length).toBe(RULES.length + 1);
    }
  });

  test('guard off is remembered: no rules at any level until guard on or auto', () => {
    const { paths } = home('cc-off', { settings: {}, guard: { mode: 'off' } });
    for (const level of [1, 2, 3]) {
      const out = sync(paths, { level });
      expect(out.harnesses['claude-code'].state).toBe('reminder_only');
      expect(out.harnesses['claude-code'].reason).toContain('guard is off');
    }
    expect(askOf(paths)).toEqual([]);
    writeJson(paths.state, { ...readJson(paths.state), guard: { ...guardOf(paths), mode: 'on' } });
    sync(paths, { level: 1 });
    expect(askOf(paths)).toEqual(RULES);
  });

  test('an exact allow of the person\'s is honoured on every server, and a blanket allow is overridden and named', () => {
    const { paths } = home('cc-allows', { settings: { permissions: { allow: ['mcp__gmail__send_email', 'mcp__slack__*', 'mcp__claude_ai_Gmail'] } } });
    const out = sync(paths).harnesses['claude-code'];
    expect(askOf(paths)).not.toContain('mcp__*__send_email');
    expect(askOf(paths)).toContain('mcp__*__slack_post_message');
    expect(out.honoured).toEqual([{ tool: 'send_email', rules: ['mcp__gmail__send_email'] }]);
    expect(out.blanket).toEqual(['mcp__slack__*', 'mcp__claude_ai_Gmail']);
    expect(guardOf(paths).allow.send_email).toEqual({ by: 'settings', rules: ['mcp__gmail__send_email'] });
    const st = guardStatus(paths, readJson(paths.state), { tableDir: REPO, cwd: paths.home }).harnesses['claude-code'];
    expect(st.state).toBe('partly');
    expect(st.gaps).toContainEqual({ reason: 'your own allow rule', tool: 'send_email' });
    expect(st.overrides).toEqual(['mcp__slack__*', 'mcp__claude_ai_Gmail']);
  });

  test('deleting the exact allow that was honoured guards the tool again on the next sync', () => {
    const { paths } = home('cc-allow-gone', { settings: { permissions: { allow: ['mcp__gmail__send_email'] } } });
    sync(paths);
    expect(askOf(paths)).not.toContain('mcp__*__send_email');
    writeJson(paths.claudeSettings, { ...settingsOf(paths), permissions: { ...settingsOf(paths).permissions, allow: [] } });
    const out = sync(paths).harnesses['claude-code'];
    expect(out.add).toContain('mcp__*__send_email');
    expect(askOf(paths)).toContain('mcp__*__send_email');
    expect(guardOf(paths).allow.send_email).toBeUndefined();
  });

  test('an exact allow added after a tool is guarded does not take the lock off', () => {
    const { paths } = home('cc-late-allow', { settings: {} });
    sync(paths);
    writeJson(paths.claudeSettings, { ...settingsOf(paths), permissions: { ...settingsOf(paths).permissions, allow: ['mcp__gmail__send_email'] } });
    sync(paths);
    expect(askOf(paths)).toContain('mcp__*__send_email');
    expect(guardOf(paths).allow.send_email).toBeUndefined();
  });

  test('a rule the person deleted by hand is "removed, not confirmed": never read as consent, not written back, and flagged until they choose', () => {
    const { paths } = home('cc-removed', { settings: {} });
    sync(paths);
    writeJson(paths.claudeSettings, { permissions: { ask: askOf(paths).filter((r) => r !== 'mcp__*__post_tweet') } });
    const out = sync(paths).harnesses['claude-code'];
    expect(out.vanished).toEqual(['post_tweet']);
    expect(askOf(paths)).not.toContain('mcp__*__post_tweet');
    const g = guardOf(paths);
    expect(g.removed_unconfirmed).toEqual([{ harness: 'claude-code', tool: 'post_tweet', rule: 'mcp__*__post_tweet' }]);
    expect(g.allow.post_tweet).toBeUndefined();
    const st = guardStatus(paths, readJson(paths.state), { tableDir: REPO }).harnesses['claude-code'];
    expect(st.state).toBe('partly');
    expect(st.removed_unconfirmed).toEqual(['post_tweet']);
    writeJson(paths.state, { ...readJson(paths.state), guard: { ...g, removed_unconfirmed: [] } });
    sync(paths);
    expect(askOf(paths)).toContain('mcp__*__post_tweet');
  });

  test('a missing settings file is created with mode 0600, and an existing one keeps its mode', () => {
    const a = home('cc-new');
    sync(a.paths);
    expect(fs.statSync(a.paths.claudeSettings).mode & 0o777).toBe(0o600);
    const b = home('cc-mode', { settings: {} });
    fs.chmodSync(b.paths.claudeSettings, 0o640);
    sync(b.paths);
    expect(fs.statSync(b.paths.claudeSettings).mode & 0o777).toBe(0o640);
  });

  test('a linked, non-JSON or oddly shaped settings file is refused and left as it is', () => {
    const { root, paths } = home('cc-refuse');
    const real = path.join(root, 'real-settings.json');
    fs.mkdirSync(path.dirname(paths.claudeSettings), { recursive: true });
    fs.writeFileSync(real, '{}\n');
    fs.symlinkSync(real, paths.claudeSettings);
    let out = sync(paths);
    expect(out.failed).toEqual(['claude-code']);
    expect(out.harnesses['claude-code'].reason).toContain('symbolic link');
    expect(fs.readFileSync(real, 'utf8')).toBe('{}\n');
    for (const text of ['{ not json', '{"permissions": {"ask": "mcp__*__send_email"}}']) {
      fs.rmSync(paths.claudeSettings);
      fs.writeFileSync(paths.claudeSettings, text);
      out = sync(paths);
      expect(out.harnesses['claude-code'].result).toBe('refused');
      expect(fs.readFileSync(paths.claudeSettings, 'utf8')).toBe(text);
    }
  });

  test('an older Claude Code, a missing table, an unreadable table and managed-only rules each leave the reminder only, with the reason', () => {
    const cov = (o) => coverage({ harness: 'claude-code', level: 2, mode: 'auto', table: TABLE, version: '2.1.332', ...o });
    expect(cov({}).active).toBe(true);
    expect(cov({ version: '2.2.0' }).active).toBe(true);
    expect(cov({ version: '2.1.330' }).reason).toContain('older than 2.1.332');
    expect(cov({ version: null }).active).toBe(false);
    expect(cov({ table: { missing: true } }).reason).toBe('this gskills has no action table');
    expect(cov({ table: { error: 'not valid JSON', file: 'x' } }).reason).toContain('not valid JSON');
    expect(cov({ managedOnly: true }).reason).toContain('allowManagedPermissionRulesOnly');
    expect(coverage({ harness: 'openclaw', level: 2, mode: 'auto', table: TABLE }).reason).toBe('GBrain plugin guard pending');
    const { root, paths } = home('cc-managed', { settings: {} });
    writeJson(paths.claudeManagedSettings = path.join(root, 'managed.json'), { allowManagedPermissionRulesOnly: true });
    expect(sync(paths).harnesses['claude-code'].state).toBe('reminder_only');
    expect(fs.readFileSync(paths.claudeSettings, 'utf8')).toBe('{}\n');
  });

  test('two homes: each record is bound to the settings file that got the write', () => {
    const a = home('cc-home-a', { settings: {}, claudeDir: 'claude-a' });
    const b = home('cc-home-b', { settings: { permissions: { ask: ['mcp__b__x'] } }, claudeDir: 'claude-b' });
    sync(a.paths);
    expect(guardOf(a.paths).entries['claude-code']).toMatchObject({ file: a.paths.claudeSettings, home: a.paths.claude });
    expect(askOf(b.paths)).toEqual(['mcp__b__x']);
    sync(b.paths);
    sync(a.paths, { off: true });
    expect(askOf(a.paths)).toEqual([]);
    expect(askOf(b.paths)).toEqual(['mcp__b__x', ...RULES]);
  });

  test('rules recorded in another settings file are refused, and neither file changes', () => {
    const { root, paths } = home('cc-moved', { settings: {}, claudeDir: 'claude-a' });
    sync(paths);
    const other = { ...paths, claude: path.join(root, 'claude-b'), claudeSettings: path.join(root, 'claude-b', 'settings.json') };
    writeJson(other.claudeSettings, { theme: 'dark' });
    for (const opts of [{}, { off: true }]) {
      const out = sync(other, opts);
      expect(out.failed).toEqual(['claude-code']);
      expect(out.harnesses['claude-code'].reason).toContain(paths.claudeSettings);
      expect(settingsOf(other)).toEqual({ theme: 'dark' });
      expect(askOf(paths)).toEqual(RULES);
    }
    expect(guardOf(paths).entries['claude-code'].file).toBe(paths.claudeSettings);
  });

  test('an unreadable action table keeps the rules where the lock is on, and level 1, level 0 and uninstall still take them out', () => {
    const { root, paths } = home('cc-broken-table', { settings: {} });
    sync(paths);
    const broken = path.join(root, 'broken-app');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'guard.json'), '{ not json');
    const out = sync(paths, { tableDir: broken });
    expect(out.failed).toEqual(['claude-code']);
    expect(out.harnesses['claude-code'].reason).toContain('not valid JSON');
    expect(askOf(paths)).toEqual(RULES);
    expect(guardOf(paths).entries['claude-code'].rules.map((r) => r.rule)).toEqual(RULES);
    for (const opts of [{ level: 1 }, { level: 0 }, { off: true }]) {
      sync(paths);
      const r = sync(paths, { tableDir: broken, ...opts });
      expect(r.failed).toEqual([]);
      expect(askOf(paths)).toEqual([]);
    }
  });

  test('a missing action table that the install recorded keeps the rules; one from a release without a table takes them out', () => {
    const { root, paths } = home('cc-missing-table', { settings: {} });
    sync(paths);
    const damaged = { ...paths, app: path.join(root, 'damaged-app') };
    fs.mkdirSync(damaged.app, { recursive: true });
    writeJson(paths.receipt, { guard_table: TABLE.digest });
    const out = sync(damaged, { tableDir: damaged.app });
    expect(out.failed).toEqual(['claude-code']);
    expect(out.harnesses['claude-code'].reason).toContain('missing, though this install recorded it');
    expect(askOf(paths)).toEqual(RULES);
    const older = path.join(root, 'older-release');
    fs.mkdirSync(older, { recursive: true });
    const gone = sync(paths, { tableDir: older });
    expect(gone.failed).toEqual([]);
    expect(gone.harnesses['claude-code'].reason).toBe('this gskills has no action table');
    expect(askOf(paths)).toEqual([]);
  });

  test('an installed action table that is not the one the install recorded keeps the rules, even when it is valid JSON', () => {
    const { root, paths } = home('cc-damaged-table', { settings: {} });
    sync(paths);
    const damaged = { ...paths, app: path.join(root, 'damaged-app') };
    fs.mkdirSync(damaged.app, { recursive: true });
    writeJson(path.join(damaged.app, 'guard.json'), { version: 1, tools: [] });
    writeJson(paths.receipt, { guard_table: TABLE.digest });
    const out = sync(damaged, { tableDir: damaged.app });
    expect(out.failed).toEqual(['claude-code']);
    expect(out.harnesses['claude-code'].reason).toContain('not the one this install recorded');
    expect(askOf(paths)).toEqual(RULES);
    expect(sync(damaged, { tableDir: damaged.app, off: true }).failed).toEqual([]);
    expect(askOf(paths)).toEqual([]);
  });

  test('guard off takes out the rules of a Claude Code that gskills no longer lists, such as after a Codex-only reinstall', () => {
    const { paths } = home('cc-dropped-off', { settings: { permissions: { ask: ['mcp__mine__thing'] } } });
    sync(paths);
    const st = readJson(paths.state);
    writeJson(paths.state, { ...st, harnesses: { codex: { version: '0.171.0' } }, guard: { ...st.guard, mode: 'off' } });
    const out = sync(paths);
    expect(out.failed).toEqual([]);
    expect(askOf(paths)).toEqual(['mcp__mine__thing']);
    expect(guardOf(paths).entries['claude-code'].rules).toEqual([]);
  });

  test('two spellings that fold to one rule are tracked and shown once', () => {
    const { paths } = home('cc-spellings', { settings: {}, guard: { lock: ['send.email'] } });
    const out = sync(paths).harnesses['claude-code'];
    expect(askOf(paths)).toEqual(RULES);
    expect(out.guarded.filter((t) => ruleOf(t) === 'mcp__*__send_email').length).toBe(1);
    const st = guardStatus(paths, readJson(paths.state), { tableDir: REPO, cwd: paths.home }).harnesses['claude-code'];
    expect(st.configured).toEqual(RULES);
  });

  test('a wildcard allow that covers a guarded tool is overridden and named; one that covers none is left out', () => {
    const { paths } = home('cc-wildcards', { settings: { permissions: { allow: ['mcp__*__send_email', 'mcp__*', 'mcp__*__read_inbox', 'mcp__gmail__send_*'] } } });
    const out = sync(paths).harnesses['claude-code'];
    expect(askOf(paths)).toEqual(RULES);
    expect(out.blanket).toEqual(['mcp__*__send_email', 'mcp__*', 'mcp__gmail__send_*']);
    const st = guardStatus(paths, readJson(paths.state), { tableDir: REPO, cwd: paths.home }).harnesses['claude-code'];
    expect(st.overrides).toEqual(['mcp__*__send_email', 'mcp__*', 'mcp__gmail__send_*']);
    expect(st.state).toBe('asks_first');
  });

  test('uninstall takes out the rules of a Claude Code that gskills no longer lists, such as after a Codex-only reinstall', () => {
    const { paths } = home('cc-dropped', { settings: { permissions: { ask: ['mcp__mine__thing'] } } });
    sync(paths);
    const st = readJson(paths.state);
    writeJson(paths.state, { ...st, harnesses: { codex: { version: '0.171.0' } } });
    expect(sync(paths).harnesses['claude-code']).toBeUndefined();
    expect(askOf(paths)).toEqual(['mcp__mine__thing', ...RULES]);
    const out = sync(paths, { off: true });
    expect(out.failed).toEqual([]);
    expect(askOf(paths)).toEqual(['mcp__mine__thing']);
    expect(guardOf(paths).entries['claude-code'].rules).toEqual([]);
  });

  test('a settings file gskills will not write is no failure when it has nothing to write or take out', () => {
    const { root, paths } = home('cc-refuse-idle', { level: 0 });
    const real = path.join(root, 'real-settings.json');
    fs.mkdirSync(path.dirname(paths.claudeSettings), { recursive: true });
    fs.writeFileSync(real, '{}\n');
    fs.symlinkSync(real, paths.claudeSettings);
    const out = sync(paths);
    expect(out.failed).toEqual([]);
    expect(out.harnesses['claude-code'].result).toBe('unchanged');
    expect(sync(paths, { level: 2 }).failed).toEqual(['claude-code']);
  });

  test('a tool the person just decided on is not marked removed, not confirmed when its rule is already gone', () => {
    const { paths } = home('cc-settled', { settings: {} });
    sync(paths);
    writeJson(paths.claudeSettings, { permissions: { ask: RULES.filter((r) => r !== 'mcp__*__send_email' && r !== 'mcp__*__post_tweet') } });
    const st = readJson(paths.state);
    writeJson(paths.state, { ...st, guard: { ...st.guard, allow: { send_email: { by: 'command' } } } });
    const out = sync(paths, { settled: ['send_email'] });
    expect(out.harnesses['claude-code'].vanished).toEqual(['post_tweet']);
    expect(guardOf(paths).removed_unconfirmed.map((r) => r.tool)).toEqual(['post_tweet']);
    expect(askOf(paths)).not.toContain('mcp__*__send_email');
  });

  test('__proto__ is not a tool name', () => {
    expect(validTool('__proto__')).toBe(false);
    expect(validTool('constructor')).toBe(true);
  });
});

describe('the commit boundary', () => {
  test('a crash between the pending record and the rename writes nothing, and the next run settles the record from the file', () => {
    const { paths } = home('cc-crash', { settings: { theme: 'dark' } });
    expect(() => sync(paths, { hooks: { afterCheck: () => { throw new Error('crash'); } } })).toThrow('crash');
    expect(settingsOf(paths)).toEqual({ theme: 'dark' });
    expect(guardOf(paths).pending['claude-code'].set.length).toBe(RULES.length);
    const out = sync(paths);
    expect(out.harnesses['claude-code'].result).toBe('committed');
    expect(guardOf(paths).pending['claude-code']).toBeUndefined();
    expect(askOf(paths)).toEqual(RULES);
    expect(guardOf(paths).removed_unconfirmed).toEqual([]);
  });

  test('a pending set that partly landed claims only the rules that are there, and a pending clear that partly landed drops only the absent ones', () => {
    const { paths } = home('cc-partial', { settings: { permissions: { ask: ['mcp__*__send_email', 'mcp__*__post_tweet'] } } });
    const pending = { file: paths.claudeSettings, set: [{ rule: 'mcp__*__send_email', tool: 'send_email' }, { rule: 'mcp__*__delete_email', tool: 'delete_email' }], clear: [] };
    writeJson(paths.state, { ...readJson(paths.state), level: 0, guard: { entries: { 'claude-code': { file: paths.claudeSettings, rules: [{ rule: 'mcp__*__slack_post_message', tool: 'slack_post_message' }] } }, pending: { 'claude-code': { ...pending, clear: [{ rule: 'mcp__*__slack_post_message', tool: 'slack_post_message' }] } } } });
    sync(paths);
    expect(askOf(paths)).toEqual(['mcp__*__post_tweet']);
    expect(guardOf(paths).entries['claude-code'].rules).toEqual([]);
    expect(guardOf(paths).removed_unconfirmed).toEqual([]);
  });

  test('a rule that was already there is never claimed, so turning the guard off leaves it', () => {
    const { paths } = home('cc-preexisting', { settings: { permissions: { ask: ['mcp__*__send_email'] } } });
    sync(paths);
    expect(guardOf(paths).entries['claude-code'].rules.some((r) => r.tool === 'send_email')).toBe(false);
    sync(paths, { off: true });
    expect(askOf(paths)).toEqual(['mcp__*__send_email']);
  });

  test('an edit before the last check makes it plan again and keeps the edit; edits on every try end as busy with nothing written', () => {
    const { paths } = home('cc-replan', { settings: { theme: 'dark' } });
    let n = 0;
    const out = sync(paths, { hooks: { beforeCheck: (file) => { if (n++ === 0) writeJson(file, { theme: 'light' }); } } });
    expect(out.harnesses['claude-code'].result).toBe('committed');
    expect(settingsOf(paths).theme).toBe('light');
    expect(askOf(paths)).toEqual(RULES);
    const busy = home('cc-busy', { settings: { theme: 'dark' } });
    let k = 0;
    const b = sync(busy.paths, { hooks: { beforeCheck: (file) => writeJson(file, { theme: 'edit ' + k++ }) } });
    expect(b.harnesses['claude-code'].result).toBe('busy');
    expect(b.failed).toEqual(['claude-code']);
    expect(k).toBe(4);
    expect(settingsOf(busy.paths)).toEqual({ theme: 'edit 3' });
    expect(guardOf(busy.paths).pending['claude-code']).toBeUndefined();
  });

  test('an edit after the last check is lost from the file but kept in the displaced copy, mode 0600', () => {
    const { paths } = home('cc-window', { settings: { theme: 'dark' } });
    sync(paths, { hooks: { afterCheck: (file) => writeJson(file, { theme: 'edited in the window' }) } });
    expect(settingsOf(paths).theme).toBe('dark');
    const kept = path.join(paths.gskills, 'guard', 'claude-settings.displaced.json');
    expect(readJson(kept)).toEqual({ theme: 'edited in the window' });
    expect(fs.statSync(kept).mode & 0o777).toBe(0o600);
  });

  test('a post-install write moves the journal\'s after-digest only when the file still held what the install left', () => {
    const { paths } = home('cc-restamp', { settings: {} });
    const digest = () => sha256(fs.readFileSync(paths.claudeSettings));
    writeJson(paths.journal, { schema_version: 1, id: 'x', status: 'complete', steps: [], touched: [{ path: paths.claudeSettings, existed: true, after: digest() }] });
    sync(paths);
    expect(readJson(paths.journal).touched[0].after).toBe(digest());
    writeJson(paths.claudeSettings, { ...settingsOf(paths), theme: 'mine' });
    const stale = readJson(paths.journal).touched[0].after;
    sync(paths, { level: 1 });
    expect(readJson(paths.journal).touched[0].after).toBe(stale);
    expect(restamp(paths, paths.claudeSettings, 'a', 'b')).toBe(false);
  });
});

test('a release that ships guard.json needs installer format 2, so an installer from before the guard refuses it as too new, not as tampered with', () => {
  const root = testDir('manifest-format');
  const src = makeSource(root, 'skills-v1');
  expect(buildManifest(dirSource(src), { inventory: false }).installer_min).toBe(2);
  fs.rmSync(path.join(src, 'guard.json'));
  expect(buildManifest(dirSource(src), { inventory: false }).installer_min).toBe(1);
});

test('installPlugin puts back the ask rules gskills recorded when a plugin change drops them, and no others', () => {
  const { root, env, paths } = home('cc-plugin', { settings: { permissions: { ask: ['mcp__mine__thing'] } } });
  sync(paths);
  const shim = shimBin(root, { claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(STAND_INS, 'claude.mjs')) + ' "$@"' });
  const market = path.join(root, 'market');
  fs.mkdirSync(path.join(market, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(market, 'plugins', 'gsk', '.claude-plugin'), { recursive: true });
  writeJson(path.join(market, '.claude-plugin', 'marketplace.json'), { name: 'gsk-local', plugins: [{ name: 'gsk', source: './plugins/gsk' }] });
  writeJson(path.join(market, 'plugins', 'gsk', '.claude-plugin', 'plugin.json'), { name: 'gsk', version: '1' });
  installPlugin({ ...paths, marketplace: market }, '1', { ...env, PATH: shim + ':' + env.PATH, FAKE_CLAUDE_REWRITE: 'drop-ask' });
  expect(askOf(paths)).toEqual(RULES);
  expect(settingsOf(paths).enabledPlugins['gsk@gsk-local']).toBe(true);
});

test('the allow hint names what "Yes, and don\'t ask again" wrote in the project, with the gskills command', () => {
  const root = testDir('local-allow');
  writeJson(path.join(root, '.claude', 'settings.local.json'), { permissions: { allow: ['mcp__fakemail__send_email', 'mcp__fakemail__create_draft', 'Bash(ls)'] } });
  expect(localAllows(root, NAMES)).toEqual([{ file: path.join(root, '.claude', 'settings.local.json'), rule: 'mcp__fakemail__send_email', tool: 'send_email' }]);
});

// Full installs: real GBrain, and a stand-in for Claude Code at the tested version.
const standIn = (name) => 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(STAND_INS, name + '.mjs')) + ' "$@"';
function machine(label, { settings, version = TESTED['claude-code'], extra = {}, codex = false } = {}) {
  const root = testDir(label);
  const shim = shimBin(root, { claude: standIn('claude'), ...(codex ? { codex: standIn('codex') } : {}) });
  const env = makeLinkedEnv(root, { PATH: shim + ':' + process.env.PATH, FAKE_CLAUDE_VERSION: version, ...extra });
  if (settings) writeJson(path.join(env.HOME, '.claude', 'settings.json'), settings);
  const src = makeSource(root, 'skills-v1');
  return { root, env, src, paths: gskillsPaths(env), settings: () => readJson(path.join(env.HOME, '.claude', 'settings.json')) };
}
const cli = (m, args) => run(process.execPath, [path.join(m.paths.app, 'lib', 'install', 'cli.mjs'), ...args], m.env);

describe('install, level, uninstall and rollback', () => {
  test('install at level 2 guards every table tool, names what changed, and uninstall takes out only gskills\' rules', () => {
    const m = machine('install', { settings: { permissions: { ask: ['mcp__mine__thing'], allow: ['mcp__slack__*'] } } });
    const r = install(m.src, ['--yes', '--harness', 'claude-code', '--json'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('Newly guarded in Claude Code: these tools now ask you before they run, on any server (' + NAMES.length + ')');
    expect(r.stdout).toContain('They ask even though you allowed every tool of a server (mcp__slack__*).');
    const json = JSON.parse(r.stdout.trim().split('\n').find((l) => l.startsWith('{"guard"')));
    expect(json.guard.table).toEqual({ from: null, to: 1, added: NAMES, removed: [] });
    expect(json.guard.harnesses['claude-code'].added).toEqual(NAMES);
    expect(m.settings().permissions.ask).toEqual(['mcp__mine__thing', ...RULES]);
    const status = JSON.parse(cli(m, ['status', '--json']).stdout);
    expect(status.harnesses['claude-code'].guard.state).toBe('asks_first');
    expect(status.harnesses['claude-code'].guard.configured.length).toBe(RULES.length);
    const doc = doctor(m.paths, m.env);
    expect(doc.status, JSON.stringify(doc.guard)).toBe('ok');
    fs.mkdirSync(path.join(m.env.HOME, '.claude', 'skills', 'my-notes'), { recursive: true });
    fs.writeFileSync(path.join(m.env.HOME, '.claude', 'skills', 'my-notes', 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
    const u = cli(m, ['uninstall', '--yes']);
    expect(u.status, u.out).toBe(0);
    expect(u.out).toContain('ask-first rules gskills guard wrote');
    expect(m.settings().permissions).toEqual({ ask: ['mcp__mine__thing'], allow: ['mcp__slack__*'] });
  });

  test('uninstall keeps state.json (0600) and guard backups when Claude Code cleanup fails, and finishes on retry', () => {
    const m = machine('cc-uninstall-fail', { settings: { permissions: { ask: ['mcp__mine__thing'] } } });
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(fs.statSync(m.paths.state).mode & 0o777).toBe(0o600);
    const displaced = path.join(m.paths.gskills, 'guard', 'claude-settings.displaced.json');
    expect(fs.existsSync(displaced)).toBe(true);
    const good = fs.readFileSync(m.paths.claudeSettings, 'utf8');
    fs.writeFileSync(m.paths.claudeSettings, '{ broken json');
    const failed = cli(m, ['uninstall', '--yes']);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain('take gskills\' ask-first rules out of ' + m.paths.claudeSettings);
    expect(failed.out).not.toContain('did not write');
    expect(fs.existsSync(m.paths.state)).toBe(true);
    expect(fs.statSync(m.paths.state).mode & 0o777).toBe(0o600);
    expect(readJson(m.paths.state).guard.entries['claude-code'].rules.length).toBe(RULES.length);
    expect(fs.existsSync(displaced)).toBe(true);
    fs.writeFileSync(m.paths.claudeSettings, good);
    const retry = run(path.join(m.paths.bunBin, 'gskills'), ['uninstall', '--yes'], m.env);
    expect(retry.status, retry.out).toBe(0);
    expect(m.settings().permissions).toEqual({ ask: ['mcp__mine__thing'] });
    expect(fs.existsSync(m.paths.state)).toBe(false);
    expect(fs.existsSync(displaced)).toBe(false);
    expect(fs.existsSync(path.join(m.paths.bunBin, 'gskills'))).toBe(false);
  });

  test('uninstall preserves a symlinked Claude settings.json and retains followed plugin records until retry succeeds', () => {
    const m = machine('cc-uninstall-symlink', { settings: { permissions: { ask: ['mcp__mine__thing'] } } });
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    fs.mkdirSync(path.join(m.env.HOME, '.claude', 'skills', 'my-notes'), { recursive: true });
    fs.writeFileSync(path.join(m.env.HOME, '.claude', 'skills', 'my-notes', 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
    const fp = followPaths(m.env);
    const pluginId = 'demo@' + MARKET;
    writeRecords(fp, { schema: 1, sources: { demo: { identity: 'demo', plugin: 'demo', harnesses: ['claude-code'], skills: [] } }, codex_dir_added: false });
    const withFollowed = { ...m.settings(), enabledPlugins: { ...(m.settings().enabledPlugins ?? {}), [pluginId]: true }, extraKnownMarketplaces: { ...(m.settings().extraKnownMarketplaces ?? {}), [MARKET]: { source: { source: 'directory', path: fp.market } } } };
    const target = path.join(m.root, 'real-settings.json');
    writeJson(target, withFollowed);
    fs.rmSync(m.paths.claudeSettings);
    fs.symlinkSync(target, m.paths.claudeSettings);
    const failed = cli(m, ['uninstall', '--yes']);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain('gskills is partly uninstalled.');
    expect(fs.lstatSync(m.paths.claudeSettings).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(m.paths.claudeSettings)).toBe(target);
    expect(readJson(target).enabledPlugins[pluginId]).toBe(true);
    expect(fs.existsSync(fp.records)).toBe(true);
    expect(fs.statSync(fp.records).mode & 0o777).toBe(0o600);
    fs.rmSync(m.paths.claudeSettings);
    writeJson(m.paths.claudeSettings, withFollowed);
    const retry = run(path.join(m.paths.bunBin, 'gskills'), ['uninstall', '--yes'], m.env);
    expect(retry.status, retry.out).toBe(0);
    expect(m.settings().enabledPlugins?.[pluginId]).toBeUndefined();
    expect(m.settings().extraKnownMarketplaces?.[MARKET]).toBeUndefined();
    expect(m.settings().permissions).toEqual({ ask: ['mcp__mine__thing'] });
    expect(fs.existsSync(fp.followRoot)).toBe(false);
    expect(fs.existsSync(m.paths.state)).toBe(false);
  });

  test('uninstall retains failed Claude followed plugin records when settings.json is malformed JSON and cleans them on retry', () => {
    const m = machine('cc-uninstall-follow-malformed');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    const fp = followPaths(m.env);
    const pluginId = 'demo@' + MARKET;
    writeRecords(fp, { schema: 1, sources: { demo: { identity: 'demo', plugin: 'demo', harnesses: ['claude-code'], skills: [] } }, codex_dir_added: false });
    const withFollowed = { ...m.settings(), enabledPlugins: { ...(m.settings().enabledPlugins ?? {}), [pluginId]: true }, extraKnownMarketplaces: { ...(m.settings().extraKnownMarketplaces ?? {}), [MARKET]: { source: { source: 'directory', path: fp.market } } } };
    const secretVal = 'secret_unquoted_token_z9x';
    fs.writeFileSync(m.paths.claudeSettings, '{ "token": ' + secretVal + ' }');
    const failed = cli(m, ['uninstall', '--yes']);
    expect(failed.status).toBe(1);
    expect(failed.out).not.toContain(secretVal);
    expect(failed.out).toContain('not valid JSON');
    expect(fs.existsSync(fp.records)).toBe(true);
    writeJson(m.paths.claudeSettings, withFollowed);
    const retry = run(path.join(m.paths.bunBin, 'gskills'), ['uninstall', '--yes'], m.env);
    expect(retry.status, retry.out).toBe(0);
    expect(m.settings().enabledPlugins?.[pluginId]).toBeUndefined();
    expect(m.settings().extraKnownMarketplaces?.[MARKET]).toBeUndefined();
    expect(fs.existsSync(fp.followRoot)).toBe(false);
  });

  test('uninstall at level 1 with an unusable Claude settings directory retains state and follow records for retry', () => {
    const m = machine('cc-uninstall-dir-level1');
    expect(install(m.src, ['--yes', '--harness', 'claude-code', '--level', '1'], m.env).status).toBe(0);
    fs.mkdirSync(path.join(m.env.HOME, '.claude', 'skills', 'my-notes'), { recursive: true });
    fs.writeFileSync(path.join(m.env.HOME, '.claude', 'skills', 'my-notes', 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
    const fp = followPaths(m.env);
    const pluginId = 'demo@' + MARKET;
    writeRecords(fp, { schema: 1, sources: { demo: { identity: 'demo', plugin: 'demo', harnesses: ['claude-code'], skills: [] } }, codex_dir_added: false });
    const withFollowed = { ...m.settings(), enabledPlugins: { ...(m.settings().enabledPlugins ?? {}), [pluginId]: true }, extraKnownMarketplaces: { ...(m.settings().extraKnownMarketplaces ?? {}), [MARKET]: { source: { source: 'directory', path: fp.market } } } };
    fs.rmSync(m.paths.claudeSettings);
    fs.mkdirSync(m.paths.claudeSettings);
    const failed = cli(m, ['uninstall', '--yes']);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain('gskills is partly uninstalled.');
    expect(fs.existsSync(m.paths.state)).toBe(true);
    expect(fs.existsSync(fp.records)).toBe(true);
    expect(fs.existsSync(path.join(m.paths.bunBin, 'gskills'))).toBe(true);
    fs.rmSync(m.paths.claudeSettings, { recursive: true, force: true });
    writeJson(m.paths.claudeSettings, withFollowed);
    const retry = run(path.join(m.paths.bunBin, 'gskills'), ['uninstall', '--yes'], m.env);
    expect(retry.status, retry.out).toBe(0);
    expect(m.settings().enabledPlugins?.[pluginId]).toBeUndefined();
    expect(m.settings().extraKnownMarketplaces?.[MARKET]).toBeUndefined();
    expect(fs.existsSync(fp.followRoot)).toBe(false);
    expect(fs.existsSync(m.paths.state)).toBe(false);
  });

  test('Codex-only reinstall with Claude guard rules still recorded leaves unforced rollback working', () => {
    const m = machine('codex-reinstall-guard-on');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(install(m.src, ['--yes', '--harness', 'codex'], m.env).status).toBe(0);
    const rb = cli(m, ['rollback']);
    expect(rb.status, rb.out).toBe(0);
  });

  test('gskills level syncs the guard, and guard off survives a level change and a reinstall', () => {
    const m = machine('level');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    let r = cli(m, ['level', '1']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('guard reminder only (level 1 keeps the reminder only');
    expect(m.settings().permissions?.ask ?? []).toEqual([]);
    expect(cli(m, ['level', '3']).status).toBe(0);
    expect(m.settings().permissions.ask).toEqual(RULES);
    r = cli(m, ['guard', 'off']);
    expect(r.status, r.out).toBe(0);
    expect(m.settings().permissions?.ask ?? []).toEqual([]);
    expect(cli(m, ['level', '2']).status).toBe(0);
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(m.settings().permissions?.ask ?? []).toEqual([]);
    expect(JSON.parse(cli(m, ['guard', '--json']).stdout).guard.harnesses['claude-code'].state).toBe('reminder_only');
  });

  test('allow, lock and reset change one tool on every server, survive an upgrade, and a server-specific target, or a Codex one without Codex, is refused', () => {
    const m = machine('targets');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    let r = cli(m, ['guard', 'allow', 'post_tweet']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('post_tweet no longer asks first, on every server');
    expect(m.settings().permissions.ask).not.toContain('mcp__*__post_tweet');
    r = cli(m, ['guard', 'lock', 'my_send', '--dry-run', '--json']);
    expect(JSON.parse(r.stdout).guard.harnesses['claude-code'].add).toEqual(['mcp__*__my_send']);
    expect(m.settings().permissions.ask).not.toContain('mcp__*__my_send');
    expect(cli(m, ['guard', 'lock', 'my_send']).status).toBe(0);
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(m.settings().permissions.ask).toContain('mcp__*__my_send');
    expect(m.settings().permissions.ask).not.toContain('mcp__*__post_tweet');
    expect(cli(m, ['guard', 'reset', 'post_tweet']).status).toBe(0);
    expect(m.settings().permissions.ask).toContain('mcp__*__post_tweet');
    for (const target of ['mcp__gmail__send_email', 'gmail/send_email', 'codex:gmail/send_email', 'create-event', 'no_such_tool']) {
      const before = fs.readFileSync(m.paths.claudeSettings, 'utf8');
      r = cli(m, ['guard', 'allow', target, '--json']);
      expect(r.status, target).toBe(2);
      expect(jsonError(r).code).toBe('GSKILLS_USAGE');
      expect(fs.readFileSync(m.paths.claudeSettings, 'utf8')).toBe(before);
    }
    expect(jsonError(cli(m, ['guard', 'allow', 'codex:gmail/send_email', '--json'])).message).toContain('not installed for Codex');
    expect(cli(m, ['guard', 'sync', '--check']).status).toBe(0);
  });

  test('rollback: a guard write after the install keeps rollback working; after a person\'s edit it blocks, keeps the edit and offers gskills guard off and gskills rollback --force', () => {
    const m = machine('rollback');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(cli(m, ['guard', 'allow', 'post_tweet']).status).toBe(0);
    let r = cli(m, ['rollback']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('guard choices made since that install');
    const n = machine('rollback-edit');
    expect(install(n.src, ['--yes', '--harness', 'claude-code'], n.env).status).toBe(0);
    writeJson(n.paths.claudeSettings, { ...n.settings(), theme: 'my own edit' });
    expect(cli(n, ['guard', 'allow', 'post_tweet']).status).toBe(0);
    r = cli(n, ['rollback', '--json']);
    expect(r.status).toBe(1);
    const e = jsonError(r);
    expect(e.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(e.message).toContain(n.paths.claudeSettings);
    expect(e.fix).toContain('gskills guard off');
    expect(e.fix).toContain('gskills rollback --force');
    expect(n.settings().theme).toBe('my own edit');
  });

  test('an install that stops after the guard is written, then a person\'s edit: rollback without --force keeps the edit', () => {
    const m = machine('interrupted', { extra: { GSKILLS_TEST_INTERRUPT_STEP: 'receipt', GSKILLS_TEST_INTERRUPT_AT: 'start' } });
    const r = run(process.execPath, ['--preload', path.join(REPO, 'test', 'install', 'interrupt.mjs'), path.join(m.src, 'install.mjs'), '--yes', '--harness', 'claude-code'], m.env);
    expect(r.status).not.toBe(0);
    expect(readJson(m.paths.journal).steps).toContain('guard');
    writeJson(m.paths.claudeSettings, { ...m.settings(), theme: 'my own edit' });
    const env = { ...m.env, GSKILLS_TEST_INTERRUPT_STEP: '' };
    const rb = install(m.src, ['--rollback', '--json'], env);
    expect(rb.status).toBe(1);
    expect(jsonError(rb).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(m.settings().theme).toBe('my own edit');
  });

  test('an install whose guard write found the settings file busy leaves rollback\'s record of it alone, so rollback keeps the other program\'s edit', () => {
    const m = machine('install-busy');
    const r = run(process.execPath, ['--preload', path.join(import.meta.dir, 'edit-during-guard.mjs'), path.join(m.src, 'install.mjs'), '--yes', '--harness', 'claude-code'], m.env);
    expect(r.out).toContain('kept changing');
    const edited = m.settings().editor;
    expect(edited).toBeGreaterThan(0);
    const rb = install(m.src, ['--rollback', '--json'], m.env);
    expect(rb.status, rb.out).toBe(1);
    expect(jsonError(rb).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(m.settings().editor).toBe(edited);
  });

  test('doctor reports a guard that should be on but was never written, when the install could not write the settings file', () => {
    const m = machine('doctor-refused', { settings: { permissions: { ask: 'mcp__*__send_email' } } });
    install(m.src, ['--yes', '--harness', 'claude-code'], m.env);
    expect(readJson(m.paths.state).guard?.entries?.['claude-code']?.rules ?? []).toEqual([]);
    let d = JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor;
    expect(d.code).toBe('GSKILLS_DOCTOR_GUARD');
    expect(d.message).toContain('permissions.ask is not a list');
    writeJson(m.paths.claudeSettings, { ...m.settings(), permissions: {} });
    d = JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor;
    expect(d.code).toBe('GSKILLS_DOCTOR_GUARD');
    expect(d.message).toContain('send_email');
    expect(cli(m, ['guard', 'sync']).status).toBe(0);
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.status).toBe('ok');
  });

  test('two spellings of one tool keep one entry: lock and allow use the spelling gskills already knows', () => {
    const m = machine('spellings', { settings: { permissions: { allow: ['mcp__*__post_tweet'] } } });
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    let r = cli(m, ['guard', 'lock', 'send.email']);
    expect(r.status, r.out).toBe(0);
    expect(readJson(m.paths.state).guard.lock).toEqual(['send_email']);
    r = cli(m, ['guard', 'allow', 'send.email']);
    expect(r.status, r.out).toBe(0);
    expect(readJson(m.paths.state).guard).toMatchObject({ lock: [], allow: { send_email: { by: 'command' } } });
    expect(m.settings().permissions.ask).not.toContain('mcp__*__send_email');
    expect(cli(m, ['guard']).out).toContain('asks even though your wildcard allow covers it: mcp__*__post_tweet');
    expect(cli(m, ['guard', 'sync']).out).toContain('mcp__*__post_tweet');
    expect(cli(m, ['guard', 'reset', 'send.email']).status).toBe(0);
    expect(readJson(m.paths.state).guard.allow).toEqual({});
    expect(m.settings().permissions.ask).toContain('mcp__*__send_email');
  });

  test('after a hand deletion, lock on a table tool, and allow or reset on a locked tool, each settle the tool', () => {
    const m = machine('hand-delete-settle');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(cli(m, ['guard', 'lock', 'my_send']).status).toBe(0);
    expect(cli(m, ['guard', 'lock', 'my_other']).status).toBe(0);
    const gone = ['mcp__*__post_tweet', 'mcp__*__my_send', 'mcp__*__my_other'];
    const s = m.settings();
    writeJson(m.paths.claudeSettings, { ...s, permissions: { ...s.permissions, ask: s.permissions.ask.filter((x) => !gone.includes(x)) } });
    expect(cli(m, ['guard', 'sync']).out).toContain('Removed, not confirmed');
    expect(cli(m, ['guard', 'lock', 'post_tweet']).status).toBe(0);
    expect(cli(m, ['guard', 'allow', 'my_send']).status).toBe(0);
    expect(cli(m, ['guard', 'reset', 'my_other']).status).toBe(0);
    const g = readJson(m.paths.state).guard;
    expect(g.removed_unconfirmed).toEqual([]);
    expect(g.lock).toEqual(['post_tweet']);
    expect(g.allow).toEqual({ my_send: { by: 'command' } });
    const ask = m.settings().permissions.ask;
    expect(ask).toContain('mcp__*__post_tweet');
    expect(ask).not.toContain('mcp__*__my_send');
    expect(ask).not.toContain('mcp__*__my_other');
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.status).toBe('ok');
  });

  test('an installed copy runs the guard after the checkout is gone; doctor reports a corrupted table; a release with no table is reminder only', () => {
    const m = machine('installed-copy');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    fs.rmSync(m.src, { recursive: true, force: true });
    expect(cli(m, ['guard', 'allow', 'post_tweet']).status).toBe(0);
    expect(cli(m, ['guard', 'sync']).status).toBe(0);
    expect(m.settings().permissions.ask).not.toContain('mcp__*__post_tweet');
    fs.appendFileSync(path.join(m.paths.app, 'guard.json'), ' ');
    const d = cli(m, ['doctor', '--json']);
    expect(d.status).toBe(1);
    expect(JSON.parse(d.stdout).doctor.code).toBe('GSKILLS_DOCTOR_GUARD');
    const old = machine('no-table');
    fs.rmSync(path.join(old.src, 'guard.json'));
    const r = install(old.src, ['--yes', '--harness', 'claude-code'], old.env);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Guard in Claude Code: reminder only (this gskills has no action table).');
    expect(old.settings().permissions?.ask ?? []).toEqual([]);
  });

  test('a deleted guard.json in the installed copy keeps the rules; installing a release without one takes them out', () => {
    const m = machine('installed-table-gone');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(readJson(m.paths.receipt).guard_table).toBeTruthy();
    fs.rmSync(path.join(m.paths.app, 'guard.json'));
    const s = cli(m, ['guard', 'sync']);
    expect(s.status).not.toBe(0);
    expect(s.out).toContain('missing, though this install recorded it');
    expect(m.settings().permissions.ask).toEqual(RULES);
    fs.rmSync(path.join(m.src, 'guard.json'));
    const r = install(m.src, ['--yes', '--harness', 'claude-code'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Guard in Claude Code: reminder only (this gskills has no action table).');
    expect(m.settings().permissions?.ask ?? []).toEqual([]);
  });

  test('an install whose guard write was refused and that stops later runs the guard again on --resume and reports it', () => {
    const m = machine('resume-refused');
    writeJson(m.paths.claudeSettings, { permissions: { ask: 'mcp__*__send_email' } });
    const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(m.src, 'install.mjs'), '--yes', '--harness', 'claude-code'], { ...m.env, GSKILLS_TEST_INTERRUPT_STEP: 'verify', GSKILLS_TEST_INTERRUPT_AT: 'start' });
    expect(killed.status, killed.out).toBeNull();
    expect(readJson(m.paths.journal).steps).not.toContain('guard');
    const resumed = install(m.src, ['--resume'], m.env);
    expect(resumed.status, resumed.out).not.toBe(0);
    expect(resumed.out).not.toContain('done already: guard');
    expect(resumed.out).toContain('permissions.ask is not a list');
  });

  test('doctor reads the Claude Code version from the last guard sync, so a rule gone after an upgrade is reported', () => {
    const m = machine('doctor-upgraded', { version: '2.1.292' });
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    m.env.FAKE_CLAUDE_VERSION = TESTED['claude-code'];
    expect(cli(m, ['guard', 'sync']).status).toBe(0);
    const s = m.settings();
    writeJson(m.paths.claudeSettings, { ...s, permissions: { ...s.permissions, ask: s.permissions.ask.filter((x) => x !== 'mcp__*__send_email') } });
    cli(m, ['guard', 'sync']);
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.code).toBe('GSKILLS_DOCTOR_GUARD');
  });

  test('a Claude Code older than the tested version gets the reminder only, and says so', () => {
    const m = machine('old-claude', { version: '2.1.292' });
    const r = install(m.src, ['--yes', '--harness', 'claude-code'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Claude Code 2.1.292 is older than 2.1.332');
    expect(m.settings().permissions?.ask ?? []).toEqual([]);
    expect(gskills(['status'], m.env).out + cli(m, ['status']).out).toContain('guard reminder only');
  });

  test('a person\'s hand deletion shows in status and doctor as removed, not confirmed until gskills guard allow', () => {
    const m = machine('hand-delete');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    const s = m.settings();
    writeJson(m.paths.claudeSettings, { ...s, permissions: { ...s.permissions, ask: s.permissions.ask.filter((x) => x !== 'mcp__*__send_email') } });
    expect(cli(m, ['status']).out).toContain('send_email: removed, not confirmed');
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.code).toBe('GSKILLS_DOCTOR_GUARD');
    expect(cli(m, ['guard', 'sync']).out).toContain('Removed, not confirmed: the ask rule for send_email');
    expect(cli(m, ['level', '1']).status).toBe(0);
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.status).toBe('ok');
    expect(cli(m, ['level', '2']).status).toBe(0);
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.code).toBe('GSKILLS_DOCTOR_GUARD');
    expect(cli(m, ['guard', 'allow', 'send_email']).status).toBe(0);
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.status).toBe('ok');
    const t = m.settings();
    writeJson(m.paths.claudeSettings, { ...t, permissions: { ...t.permissions, ask: t.permissions.ask.filter((x) => x !== 'mcp__*__post_tweet') } });
    expect(cli(m, ['guard', 'allow', 'post_tweet']).status).toBe(0);
    expect(cli(m, ['status']).out).not.toContain('post_tweet: removed, not confirmed');
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.status).toBe('ok');
  });

  test('after a hand deletion, the command the message names guards the tool again: reset for a table tool, lock for one added with lock', () => {
    const m = machine('hand-delete-reguard');
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    expect(cli(m, ['guard', 'lock', 'my_send']).status).toBe(0);
    const s = m.settings();
    writeJson(m.paths.claudeSettings, { ...s, permissions: { ...s.permissions, ask: s.permissions.ask.filter((x) => x !== 'mcp__*__post_tweet' && x !== 'mcp__*__my_send') } });
    const synced = cli(m, ['guard', 'sync']).out;
    expect(synced).toContain('gskills guard reset post_tweet guards it again');
    expect(synced).toContain('gskills guard lock my_send guards it again');
    expect(cli(m, ['guard']).out).toContain('gskills guard lock my_send guards it again');
    expect(cli(m, ['guard', 'reset', 'post_tweet']).status).toBe(0);
    expect(cli(m, ['guard', 'lock', 'my_send']).status).toBe(0);
    expect(m.settings().permissions.ask).toEqual(expect.arrayContaining(['mcp__*__post_tweet', 'mcp__*__my_send']));
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.status).toBe('ok');
  });
});

describe('the install journal around the guard', () => {
  test('an install whose guard write was refused and that stops later still keeps a person\'s later edit to the settings file on rollback', () => {
    const m = machine('refused-then-edit', { settings: { permissions: { ask: 'mcp__*__send_email' } } });
    const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(m.src, 'install.mjs'), '--yes', '--harness', 'claude-code'], { ...m.env, GSKILLS_TEST_INTERRUPT_STEP: 'verify', GSKILLS_TEST_INTERRUPT_AT: 'start' });
    expect(killed.status, killed.out).toBeNull();
    expect(readJson(m.paths.journal).touched.find((t) => t.path === m.paths.claudeSettings).after).toBe(sha256(fs.readFileSync(m.paths.claudeSettings)));
    writeJson(m.paths.claudeSettings, { ...m.settings(), theme: 'my own edit' });
    const rb = install(m.src, ['--rollback', '--json'], { ...m.env, GSKILLS_TEST_INTERRUPT_STEP: '' });
    expect(rb.status, rb.out).toBe(1);
    expect(jsonError(rb).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(m.settings().theme).toBe('my own edit');
  });

  test('a settings file found busy is marked so in the journal, apart from a missing file, so rollback keeps the other program\'s deletion too', () => {
    const m = machine('busy-then-gone');
    const r = run(process.execPath, ['--preload', path.join(import.meta.dir, 'edit-during-guard.mjs'), path.join(m.src, 'install.mjs'), '--yes', '--harness', 'claude-code'], m.env);
    expect(r.out).toContain('kept changing');
    const after = readJson(m.paths.journal).touched.find((t) => t.path === m.paths.claudeSettings).after;
    expect(after).toBe(BUSY);
    fs.rmSync(m.paths.claudeSettings);
    const rb = install(m.src, ['--rollback', '--json'], m.env);
    expect(rb.status, rb.out).toBe(1);
    expect(jsonError(rb).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(fs.existsSync(m.paths.claudeSettings)).toBe(false);
  });

  test('a malformed install receipt never stops guard off or uninstall\'s removal, and a sync it cannot check keeps the rules as they are', () => {
    const { paths } = home('bad-receipt', { settings: { permissions: { ask: ['mcp__mine__thing'] } } });
    const installed = { ...paths, app: REPO };
    sync(installed);
    fs.writeFileSync(paths.receipt, '{ not json');
    const active = sync(installed);
    expect(active.failed).toEqual(['claude-code']);
    expect(active.harnesses['claude-code'].reason).toContain('cannot be read');
    expect(askOf(paths)).toEqual(['mcp__mine__thing', ...RULES]);
    expect(sync(installed, { off: true }).failed).toEqual([]);
    expect(askOf(paths)).toEqual(['mcp__mine__thing']);
  });

  test('a Codex-only reinstall after a guard off that could not finish records the Claude Code settings file before taking gskills\' rules out, so rollback puts them back', () => {
    const m = machine('codex-only-after-off', { codex: true, settings: { theme: 'dark' } });
    expect(install(m.src, ['--yes', '--harness', 'claude-code'], m.env).status).toBe(0);
    const written = fs.readFileSync(m.paths.claudeSettings, 'utf8');
    writeJson(m.paths.claudeSettings, { ...m.settings(), permissions: { ask: 'broken' } });
    expect(cli(m, ['guard', 'off']).status).not.toBe(0);
    expect(readJson(m.paths.state).guard.entries['claude-code'].rules.length).toBe(RULES.length);
    fs.writeFileSync(m.paths.claudeSettings, written);
    const r = install(m.src, ['--yes', '--harness', 'codex'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(m.settings().permissions?.ask ?? []).toEqual([]);
    expect(readJson(m.paths.journal).touched.map((t) => t.path)).toContain(m.paths.claudeSettings);
    const rb = install(m.src, ['--rollback'], m.env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.readFileSync(m.paths.claudeSettings, 'utf8')).toBe(written);
  });
});
