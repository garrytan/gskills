import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { guardLine, guardStatus, loadTable, newlyLines, ruleOf, syncGuard, tableNames, TESTED } from '../../lib/install/guard.mjs';
import { gskillsPaths, readJson, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { install, makeEnv, makeLinkedEnv, makeSource, REPO, run, shimBin, testDir } from './helpers.mjs';

// gskills locks none of a person's tools by itself, and takes out what earlier
// releases locked: exactly the entries it recorded, every other byte as it was.
setDefaultTimeout(600_000);

const NAMES = tableNames(loadTable(REPO));
const RULES = NAMES.map(ruleOf);
const STAND_INS = path.join(REPO, 'test', 'install', 'stand-ins');
const standIn = (name) => 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(STAND_INS, name + '.mjs')) + ' "$@"';
const MAIL = '# my servers\n[mcp_servers.gmail]\ncommand = "npx"   # pinned\n\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "approve"  # the weekly job\n\n[mcp_servers.outlook]\ncommand = "npx"\n';

function home(label, { settings, config, guard, level = 2 } = {}) {
  const root = testDir(label);
  const env = makeEnv(root, { PATH: shimBin(root, { codex: standIn('codex') }) + ':' + process.env.PATH });
  const paths = { ...gskillsPaths(env), claudeManagedSettings: path.join(root, 'no-managed-settings.json') };
  fs.mkdirSync(paths.gskills, { recursive: true });
  fs.mkdirSync(paths.codex, { recursive: true });
  fs.mkdirSync(paths.claude, { recursive: true });
  writeJson(paths.state, { schema_version: 1, level, harnesses: { 'claude-code': { version: TESTED['claude-code'] }, codex: { version: TESTED.codex } }, skills: {}, ...(guard ? { guard } : {}) });
  if (settings !== undefined) fs.writeFileSync(paths.claudeSettings, settings);
  if (config !== undefined) fs.writeFileSync(paths.codexConfig, config);
  const h = {
    paths, env,
    sync: (opts = {}) => syncGuard(paths, { tableDir: REPO, env, ...opts }),
    state: () => readJson(paths.state),
    guard: (change) => writeJson(paths.state, { ...h.state(), guard: { ...h.state().guard, ...change } }),
    settings: () => fs.readFileSync(paths.claudeSettings, 'utf8'),
    config: () => fs.readFileSync(paths.codexConfig, 'utf8'),
    status: () => guardStatus(paths, h.state(), { tableDir: REPO, cwd: paths.home }).harnesses,
  };
  return h;
}

// What an earlier release left at level 2: its entries in both files and their
// record, with the guard in the default mode nobody chose.
function earlier(label, opts = {}) {
  const h = home(label, { ...opts, guard: { ...opts.guard, mode: 'on' } });
  const out = h.sync();
  expect(out.failed).toEqual([]);
  h.guard({ mode: 'auto' });
  return h;
}

describe('nothing is locked by default', () => {
  for (const level of [0, 1, 2, 3]) {
    test('level ' + level + ' writes no ask rule, no approval_mode and no file, and says "reminder only" with no fault', () => {
      const a = home('none-' + level, { level });
      const out = a.sync();
      expect(out.failed).toEqual([]);
      expect(newlyLines(out)).toEqual([]);
      expect(fs.existsSync(a.paths.claudeSettings)).toBe(false);
      expect(fs.existsSync(a.paths.codexConfig)).toBe(false);
      const settings = '{"permissions":{"allow":["mcp__gmail__send_email"],"ask":["mcp__mine__thing"]}}';
      const b = home('none-files-' + level, { level, settings, config: MAIL });
      expect(b.sync().failed).toEqual([]);
      expect(b.settings()).toBe(settings);
      expect(b.config()).toBe(MAIL);
      for (const h of ['claude-code', 'codex']) {
        const s = b.status()[h];
        expect(s.state).toBe(level ? 'reminder_only' : 'off');
        expect([s.gaps, s.configured, s.removed_unconfirmed]).toEqual([[], [], []]);
        if (level) expect(guardLine(h, s)).toContain('gskills locks none of your tools');
      }
    });
  }
});

describe('an update takes out what earlier releases locked', () => {
  const q = JSON.stringify;
  const [one, two, ...rest] = RULES;
  const cases = {
    'own rules between gskills\' in a hand-formatted file': [
      '{\r\n\t"theme" : "dark",\r\n\t"permissions": { "deny":["Bash(rm:*)"],\r\n\t\t"ask": [ ' + q(one) + ',  "mcp__mine__[a,\\"b]",\r\n\t\t\t' + [two, ...rest].map(q).join(', ') + ' ,"Bash(git push:*)" ],"allow" : []\r\n\t}, "n": 1.50, "u": "\\u00e9"\r\n}',
      '{\r\n\t"theme" : "dark",\r\n\t"permissions": { "deny":["Bash(rm:*)"],\r\n\t\t"ask": [ "mcp__mine__[a,\\"b]" ,"Bash(git push:*)" ],"allow" : []\r\n\t}, "n": 1.50, "u": "\\u00e9"\r\n}',
    ],
    'gskills\' rules last, no line end': [
      '{"permissions":{"ask":["mine",' + RULES.map(q).join(',') + ']}}',
      '{"permissions":{"ask":["mine"]}}',
    ],
    'only gskills\' rules under ask': [
      '{\n    "permissions": {\n        "allow": ["x"],\n        "ask": [' + RULES.map(q).join(', ') + ']\n    },\n    "a": 1\n}\n',
      '{\n    "permissions": {\n        "allow": ["x"]\n    },\n    "a": 1\n}\n',
    ],
    'only gskills\' rules under permissions': [
      '{\n  "permissions": {"ask": [' + RULES.map(q).join(', ') + ']},\n  "hooks": {}\n}\n',
      '{\n  "hooks": {}\n}\n',
    ],
    'the same rule in the person\'s own words stays': [
      '{"permissions":{"ask":["mcp__gmail__send_email",' + RULES.map(q).join(',') + ',"mcp__*__my_own_tool"]}}',
      '{"permissions":{"ask":["mcp__gmail__send_email","mcp__*__my_own_tool"]}}',
    ],
  };
  for (const [name, [before, after]] of Object.entries(cases)) {
    test('Claude Code: ' + name, () => {
      const h = earlier('out-cc', { settings: '{}' });
      fs.writeFileSync(h.paths.claudeSettings, before);
      const out = h.sync();
      expect(out.failed).toEqual([]);
      expect(h.settings()).toBe(after);
      expect(h.state().guard.entries['claude-code'].rules).toEqual([]);
      expect(newlyLines(out)).toEqual(['gskills no longer makes your tools ask first. It took out the ' + RULES.length + ' ask rules from ' + h.paths.claudeSettings + ' that it had added; everything else there is as it was.']);
      expect(newlyLines(h.sync())).toEqual([]);
      expect(h.settings()).toBe(after);
    });
  }

  test('a rule the person had written before the lock, which gskills never recorded, stays', () => {
    const settings = '{"permissions":{"ask":["mcp__*__send_email"]}}';
    const h = earlier('out-same', { settings });
    h.sync();
    expect(JSON.parse(h.settings())).toEqual(JSON.parse(settings));
  });

  test('Codex: every entry goes, the file is what it was byte for byte, and a value gskills had taken over comes back', () => {
    const h = home('out-cx', { config: MAIL, guard: { mode: 'on', lock: ['send_email'] } });
    expect(h.sync().failed).toEqual([]);
    expect(h.config()).not.toBe(MAIL);
    expect(h.config()).not.toContain('"approve"');
    h.guard({ mode: 'auto', lock: [] });
    const out = h.sync();
    expect(h.config()).toBe(MAIL);
    expect(newlyLines(out).filter((l) => l.startsWith('gskills no longer'))).toHaveLength(1);
    expect(newlyLines(out)[0]).toContain(' approval_mode entries from ' + h.paths.codexConfig);
  });

  test('a rule deleted by hand before the update is no fault after it, and an allow is not needed any more', () => {
    const h = earlier('out-gone', { settings: '{"permissions":{"allow":["mcp__gmail__send_email"]}}', config: MAIL });
    const s = JSON.parse(h.settings());
    writeJson(h.paths.claudeSettings, { ...s, permissions: { ...s.permissions, ask: s.permissions.ask.slice(1) } });
    h.sync();
    expect(JSON.parse(h.settings()).permissions).toEqual({ allow: ['mcp__gmail__send_email'] });
    expect(h.config()).toBe(MAIL);
    for (const x of Object.values(h.status())) expect([x.state, x.removed_unconfirmed, x.gaps]).toEqual(['reminder_only', [], []]);
  });

  test('a list gskills cannot read, an older harness and level 0 or 1 do not keep the entries in place', () => {
    for (const [name, change] of Object.entries({ table: {}, old: { versions: { 'claude-code': '2.0.0', codex: '0.100.0' } }, level0: { level: 0 }, level1: { level: 1 } })) {
      const h = earlier('out-' + name, { settings: '{"a":1}', config: MAIL });
      const tableDir = path.join(h.paths.home, 'table');
      fs.mkdirSync(tableDir, { recursive: true });
      fs.writeFileSync(path.join(tableDir, 'guard.json'), name === 'table' ? '{ broken' : fs.readFileSync(path.join(REPO, 'guard.json')));
      expect(h.sync({ tableDir, ...change }).failed, name).toEqual([]);
      expect(JSON.parse(h.settings()), name).toEqual({ a: 1 });
      expect(h.config(), name).toBe(MAIL);
    }
  });

  test('a file that is not valid JSON any more is left alone and named, and the next sync finishes the job', () => {
    const h = earlier('out-broken', { settings: '{}' });
    const good = h.settings();
    fs.writeFileSync(h.paths.claudeSettings, good + '}');
    expect(h.sync().failed).toEqual(['claude-code']);
    expect(h.settings()).toBe(good + '}');
    fs.writeFileSync(h.paths.claudeSettings, good);
    expect(h.sync().failed).toEqual([]);
    expect(JSON.parse(h.settings()).permissions?.ask).toBeUndefined();
  });
});

describe('a lock the person set', () => {
  test('gskills guard on keeps the whole list through a sync', () => {
    const h = home('own-on', { settings: '{}', config: MAIL, guard: { mode: 'on' } });
    h.sync();
    const [settings, config] = [h.settings(), h.config()];
    expect(newlyLines(h.sync()).filter((l) => l.includes('no longer'))).toEqual([]);
    expect(h.settings()).toBe(settings);
    expect(h.config()).toBe(config);
    expect(JSON.parse(settings).permissions.ask).toEqual(RULES);
  });

  test('a tool locked by name stays locked while the rest comes out', () => {
    const h = earlier('own-one', { settings: '{}', config: MAIL, guard: { lock: ['post_tweet', 'my_tool'] } });
    const out = h.sync();
    expect(JSON.parse(h.settings()).permissions.ask.sort()).toEqual(['mcp__*__my_tool', 'mcp__*__post_tweet']);
    const doc = Bun.TOML.parse(h.config());
    expect(Object.keys(doc.mcp_servers.outlook.tools).sort()).toEqual(['my_tool', 'post_tweet']);
    expect(doc.mcp_servers.gmail.tools.send_email.approval_mode).toBe('approve');
    expect(newlyLines(out)[0]).toContain('It took out the ' + (RULES.length - 1) + ' ask rules');
    expect(h.status()['claude-code'].state).toBe('asks_first');
  });

  test('its entry going with a deleted server is not told as gskills\' own lock', () => {
    const h = home('own-swept', { config: MAIL, guard: { mode: 'auto', lock: ['post_tweet'] } });
    h.sync();
    fs.writeFileSync(h.paths.codexConfig, h.config().replace('[mcp_servers.outlook]\ncommand = "npx"\n', ''));
    const lines = newlyLines(h.sync());
    expect(lines.some((l) => l.startsWith('Took out gskills\' entry for outlook/post_tweet'))).toBe(true);
    expect(lines.some((l) => l.startsWith('gskills no longer'))).toBe(false);
  });
});

test('a real install at level 2 locks nothing, and one over an earlier release\'s lock takes it out, with status and doctor clean', () => {
  const root = testDir('default-install');
  const env = makeLinkedEnv(root, { PATH: shimBin(root, { claude: standIn('claude'), codex: standIn('codex') }) + ':' + process.env.PATH, FAKE_CLAUDE_VERSION: TESTED['claude-code'] });
  const paths = gskillsPaths(env);
  fs.mkdirSync(paths.codex, { recursive: true });
  fs.writeFileSync(paths.codexConfig, MAIL);
  writeJson(paths.claudeSettings, { permissions: { allow: ['mcp__gmail__send_email'], ask: ['mcp__mine__thing'] } });
  const src = makeSource(root, 'skills-v1');
  const args = ['--yes', '--harness', 'claude-code,codex'];
  const cli = (...a) => run(process.execPath, [path.join(paths.app, 'lib', 'install', 'cli.mjs'), ...a], env);
  const clean = () => {
    expect(readJson(paths.claudeSettings).permissions).toEqual({ allow: ['mcp__gmail__send_email'], ask: ['mcp__mine__thing'] });
    const config = fs.readFileSync(paths.codexConfig, 'utf8');
    expect(config).toContain(MAIL);
    expect(config).not.toContain('# gskills guard');
    expect(config.match(/approval_mode/g)).toHaveLength(1);
    expect(JSON.parse(cli('doctor', '--json').stdout).doctor.status).toBe('ok');
    const status = JSON.parse(cli('status', '--json').stdout);
    for (const h of ['claude-code', 'codex']) expect(status.harnesses[h].guard.state).toBe('reminder_only');
  };
  const first = install(src, args, env);
  expect(first.status, first.out).toBe(0);
  expect(readJson(paths.state).level).toBe(2);
  expect(first.out).not.toMatch(/ask you first|ask you before|gskills guard (?:on|lock)/);
  clean();

  const state = readJson(paths.state);
  writeJson(paths.state, { ...state, guard: { ...state.guard, mode: 'on' } });
  expect(syncGuard(paths, { tableDir: paths.app, env }).failed).toEqual([]);
  expect(readJson(paths.claudeSettings).permissions.ask.length).toBeGreaterThan(20);
  const locked = readJson(paths.state);
  writeJson(paths.state, { ...locked, guard: { ...locked.guard, mode: 'auto' } });
  const again = install(src, args, env);
  expect(again.status, again.out).toBe(0);
  expect(again.out.split('\n').filter((l) => l.includes('gskills no longer makes your tools ask first'))).toHaveLength(1);
  clean();
  expect(run(process.execPath, [path.join(paths.app, 'lib', 'install', 'cli.mjs'), 'level', '3'], env).status).toBe(0);
  expect(cli('guard', 'sync').status).toBe(0);
  clean();
});
