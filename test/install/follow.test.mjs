import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { followCommand, unfollowCommand } from '../../lib/follow/commands.mjs';
import { applyChange, codexDirs, followList, readJournal } from '../../lib/follow/apply.mjs';
import { followPaths, MARKET, readRecords } from '../../lib/follow/follows.mjs';
import { removePlugin } from '../../lib/install/claude.mjs';
import { detectHarness, HARNESS_MARKERS } from '../../lib/follow/harness.mjs';
import { cli } from '../../lib/install/cli.mjs';
import { planLevel } from '../../lib/install/levels.mjs';
import { gskillsPaths, hashTree, shellQuote, treeDigest, writeJson } from '../../lib/install/util.mjs';
import { commitAll, makeEnv, readJson, REPO, run, shimBin, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const STAND_INS = path.join(REPO, 'test', 'install', 'stand-ins');
const SKILL = (name, body = 'Use it when asked.') => '---\nname: ' + name + '\ndescription: A test skill called ' + name + '.\n---\n\n' + body + '\n';
const CODEX = 'skills.resolver.per_harness.codex.dirs';

function writeFiles(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
}

// A machine with gskills installed for Claude Code and Codex, GBrain and
// Claude Code as stand-ins on PATH, and the given release skills.
function machine(label, { harnesses = ['claude-code', 'codex'], release = [], extra = {} } = {}) {
  const root = testDir(label);
  const shim = shimBin(root, Object.fromEntries(['claude', 'gbrain'].map((n) => [n, 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(STAND_INS, n + '.mjs')) + ' "$@"'])));
  // The stand-ins run on Bun, which would otherwise cache them in the home the tests compare.
  const env = makeEnv(root, { PATH: shim + path.delimiter + process.env.PATH, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', ...extra });
  const paths = gskillsPaths(env);
  const skills = {};
  for (const name of release) {
    writeFiles(paths.skills, { [name + '/SKILL.md']: SKILL(name, 'The gskills copy.') });
    skills[name] = { digest: treeDigest(hashTree(path.join(paths.skills, name), { markLinks: true })), proactive: 'always-on' };
  }
  fs.mkdirSync(paths.skills, { recursive: true });
  writeJson(paths.state, { schema_version: 1, level: 1, harnesses: Object.fromEntries(harnesses.map((h) => [h, { version: '1' }])), skills });
  if (harnesses.includes('codex')) writeJson(paths.gbrainConfig, { skills: { resolver: { per_harness: { codex: { dirs: [paths.skills] } } } } });
  return { root, env, paths, fp: followPaths(env) };
}

function source(root, files, name = 'src') {
  const dir = path.join(root, name);
  writeFiles(dir, files);
  commitAll(dir, 'v' + Date.now());
  return dir;
}

async function follow(env, args, { yes = true, tty = true } = {}) {
  const lines = [];
  const exit = await followCommand(args, { env, json: true, log: (s) => lines.push(s), terminal: { isTTY: tty, ask: async () => (yes ? 'yes' : 'no') } });
  return { exit, out: JSON.parse(lines.at(-1)) };
}
async function failure(p) {
  try { await p; } catch (e) { return e; }
  throw new Error('expected a failure');
}
const catalog = (m, c) => readJson(path.join(m.env.GBRAIN_HOME, '.gbrain', 'skill-index', c, 'receipt.json')).skills.map((s) => s.id).sort();
const enabled = (m) => readJson(path.join(m.env.HOME, '.claude', 'settings.json')).enabledPlugins ?? {};
const quiet = (m) => snapshot(m.env.HOME, { skip: ['cache', 'reviews', 'git-home'].map((d) => path.join('.gskills', 'follow', d)) });

describe('gskills follow asks a person', () => {
  test('without a terminal, or inside an agent harness, it returns NEEDS_PERSON with the exact command and changes nothing', async () => {
    const m = machine('follow-person');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const before = quiet(m);
    const plain = await follow(m.env, [src], { tty: false });
    expect(plain.exit).toBe(6);
    expect(plain.out).toMatchObject({ outcome: 'waiting', code: 'GSKILLS_NEEDS_PERSON', harness: null });
    expect(plain.out.command).toBe('gskills follow ' + src + ' --confirm ' + plain.out.digest);
    expect(plain.out.review_id).toMatch(/^[0-9a-f]{16}$/);
    for (const marker of HARNESS_MARKERS) {
      const inside = await follow({ ...m.env, [marker.env]: '1' }, [src], { tty: true });
      expect(inside.out).toMatchObject({ code: 'GSKILLS_NEEDS_PERSON', harness: marker.harness });
      expect(inside.out.next_action).toBe('open a terminal outside ' + marker.harness + ' and run: ' + plain.out.command);
    }
    expect(quiet(m)).toEqual(before);
    expect(detectHarness({ CLAUDECODE: '' })).toBe(null);
  });

  test('saying anything but yes changes nothing', async () => {
    const m = machine('follow-no');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const before = quiet(m);
    const r = await follow(m.env, [src], { yes: false });
    expect(r.exit).toBe(5);
    expect(quiet(m)).toEqual(before);
  });

  test('follow without --dry-run on a machine without gskills refuses before fetching', async () => {
    const root = testDir('follow-none');
    const env = makeEnv(root);
    const src = source(root, { 'skills/a/SKILL.md': SKILL('a') });
    const e = await failure(follow(env, [src]));
    expect(e.code).toBe('GSKILLS_NOT_INSTALLED');
    expect(fs.existsSync(path.join(env.HOME, '.gskills'))).toBe(false);
  });
});

describe('following a source', () => {
  test('loads the skills into Claude Code and Codex, and never the source\'s hooks, MCP servers or agents', async () => {
    const m = machine('follow-load');
    const src = source(m.root, {
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'tools' }), 'hooks/hooks.json': '{"hooks":{}}', '.mcp.json': '{"mcpServers":{}}', 'agents/helper.md': 'An agent.\n',
      'skills/a/SKILL.md': SKILL('a', 'Read [the notes](../../shared/notes.md).'), 'skills/b/SKILL.md': SKILL('b'), 'shared/notes.md': 'Notes.\n',
    });
    const r = await follow(m.env, [src]);
    expect(r.exit).toBe(0);
    expect(r.out).toMatchObject({ outcome: 'success', side_effects: 'complete', plugin: 'src' });
    expect(r.out.changed).toEqual(['src:a', 'a', 'src:b', 'b']);
    const plugin = path.join(m.fp.market, 'plugins', 'src');
    expect(fs.readdirSync(plugin).sort()).toEqual(['.claude-plugin', 'shared', 'skills']);
    expect(readJson(path.join(plugin, '.claude-plugin', 'plugin.json'))).toEqual({ name: 'src', version: r.out.version, description: 'Skills from the folder ' + src + ' at ' + r.out.commit.slice(0, 12) + '. Not written or reviewed by gskills.' });
    expect(enabled(m)['src@gskills-follows']).toBe(true);
    expect(fs.readFileSync(path.join(m.fp.followed, 'shared', 'notes.md'), 'utf8')).toBe('Notes.\n');
    expect(codexDirs(m.paths)).toEqual([m.paths.skills, m.fp.codexSkills]);
    expect(catalog(m, 'codex-user')).toEqual(['a', 'b']);
    expect(catalog(m, 'claude-code-plugins')).toEqual(['src:a', 'src:b']);
    const settings = fs.readFileSync(path.join(m.env.HOME, '.claude', 'settings.json'), 'utf8');
    expect(settings).not.toContain('mcp');
    for (const f of Object.keys(snapshot(m.fp.market))) expect(f).not.toMatch(/hooks|\.mcp|agents/);
    const list = await cliRun(m.env, ['follow', 'list', '--json']);
    expect(JSON.parse(list.lines.join('\n')).sources[0]).toMatchObject({ source: src, plugin: 'src', review_id: r.out.review_id });
  });

  test('a fetch between the dry run and --confirm still applies the reviewed commit', async () => {
    const m = machine('follow-confirm');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a', 'First version.') });
    const dry = await follow(m.env, [src, '--dry-run']);
    expect(dry.exit).toBe(0);
    source(m.root, { 'skills/a/SKILL.md': SKILL('a', 'Second version.') });
    const later = await follow(m.env, [src, '--dry-run']);
    expect(later.out.digest).not.toBe(dry.out.digest);
    const ok = await follow(m.env, [src, '--confirm', dry.out.digest]);
    expect(ok.out).toMatchObject({ outcome: 'success', commit: dry.out.commit });
    expect(fs.readFileSync(path.join(m.fp.codexSkills, 'a', 'SKILL.md'), 'utf8')).toContain('First version.');
    const stale = await failure(follow(m.env, [src, '--confirm', 'f'.repeat(64)]));
    expect(stale.code).toBe('GSKILLS_FOLLOW_DIGEST_STALE');
    expect(stale.fix).toBe('gskills follow ' + src + ' --dry-run');
  });

  test('different selections from one commit get different plugin versions, and a skill left out leaves the Codex catalog', async () => {
    const m = machine('follow-select');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a'), 'skills/b/SKILL.md': SKILL('b') });
    const all = await follow(m.env, [src]);
    const one = await follow(m.env, [src, '--skip', 'b']);
    expect(one.out.commit).toBe(all.out.commit);
    expect(one.out.version).not.toBe(all.out.version);
    expect(catalog(m, 'codex-user')).toEqual(['a']);
    expect(fs.existsSync(path.join(m.fp.codexSkills, 'b'))).toBe(false);
  });

  test('a partial follow exits with the partial code and loads the rest', async () => {
    const m = machine('follow-partial');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a'), 'skills/b/SKILL.md': '---\nname: b\ndescription: B.\ncontext: fork\n---\n\nB.\n' });
    const r = await follow(m.env, [src]);
    expect(r.exit).toBe(4);
    expect(r.out).toMatchObject({ outcome: 'partial', code: 'GSKILLS_FOLLOW_REFUSED', refused: ['b'], changed: ['src:a', 'a'] });
  });

  test('two follows at once, and a follow beside an unfollow, lose nothing', async () => {
    const m = machine('follow-race');
    const one = source(m.root, { 'skills/a/SKILL.md': SKILL('a') }, 'one');
    const two = source(m.root, { 'skills/b/SKILL.md': SKILL('b') }, 'two');
    const three = source(m.root, { 'skills/c/SKILL.md': SKILL('c') }, 'three');
    await Promise.all([follow(m.env, [one]), follow(m.env, [two])]);
    expect(catalog(m, 'codex-user')).toEqual(['a', 'b']);
    await Promise.all([follow(m.env, [three]), unfollowCommand([one], { env: m.env, json: true, log: () => {} })]);
    expect(catalog(m, 'codex-user')).toEqual(['b', 'c']);
    expect(Object.keys(enabled(m)).sort()).toEqual(['three@gskills-follows', 'two@gskills-follows']);
  });
});

async function cliRun(env, argv) {
  const lines = [];
  const exit = await cli(argv, { env, log: (s) => lines.push(s) });
  return { exit, lines };
}

describe('names and paths', () => {
  test('--replace sets a gskills skill aside for Codex, an upgrade keeps it aside, and unfollowing brings it back', async () => {
    const m = machine('follow-replace', { release: ['review'] });
    const src = source(m.root, { 'skills/review/SKILL.md': SKILL('review') });
    const taken = await failure(follow(m.env, [src]));
    expect(taken.code).toBe('GSKILLS_FOLLOW_NAME_TAKEN');
    expect(taken.fix).toContain('--replace review');
    await follow(m.env, [src, '--replace', 'review']);
    expect(fs.existsSync(path.join(m.paths.skills, 'review'))).toBe(false);
    expect(readJson(m.paths.state).follow_overrides).toEqual({ review: { source: src } });
    const level = planLevel(m.paths, readJson(m.paths.state), readJson(path.join(REPO, 'levels.json')), 3);
    expect(level.pins.codex.map((p) => p.name)).not.toContain('review');
    expect(level.pins['claude-code'].map((p) => p.name)).toContain('review');
    await unfollowCommand([src], { env: m.env, json: true, log: () => {} });
    expect(fs.readFileSync(path.join(m.paths.skills, 'review', 'SKILL.md'), 'utf8')).toContain('The gskills copy.');
    expect(readJson(m.paths.state).follow_overrides).toBeUndefined();
  });

  test('a skill of your own by the same name is never replaced', async () => {
    const m = machine('follow-personal');
    writeFiles(path.join(m.env.HOME, '.agents', 'skills'), { 'mine/SKILL.md': SKILL('mine') });
    const src = source(m.root, { 'skills/mine/SKILL.md': SKILL('mine') });
    const e = await failure(follow(m.env, [src, '--replace', 'mine']));
    expect(e.code).toBe('GSKILLS_USAGE');
    const t = await failure(follow(m.env, [src]));
    expect([t.code, t.fix]).toEqual(['GSKILLS_FOLLOW_NAME_TAKEN', 'gskills follow <source> --skip mine']);
  });

  test('two sources with different bytes at one helper path are refused, and the same bytes share it', async () => {
    const m = machine('follow-helper');
    const ref = 'See [the guide](../../shared/guide.md).';
    const a = source(m.root, { 'skills/a/SKILL.md': SKILL('a', ref), 'shared/guide.md': 'Guide one.\n' }, 'one');
    const b = source(m.root, { 'skills/b/SKILL.md': SKILL('b', ref), 'shared/guide.md': 'Guide two.\n' }, 'two');
    const c = source(m.root, { 'skills/c/SKILL.md': SKILL('c', ref), 'shared/guide.md': 'Guide one.\n' }, 'three');
    await follow(m.env, [a]);
    const e = await failure(follow(m.env, [b]));
    expect(e.code).toBe('GSKILLS_FOLLOW_PATH_TAKEN');
    expect((await follow(m.env, [b, '--harness', 'claude-code'])).exit).toBe(0);
    expect((await follow(m.env, [c])).exit).toBe(0);
    await unfollowCommand([a], { env: m.env, json: true, log: () => {} });
    expect(fs.readFileSync(path.join(m.fp.followed, 'shared', 'guide.md'), 'utf8')).toBe('Guide one.\n');
  });

  test('a reference through a link is refused', async () => {
    const m = machine('follow-link');
    const dir = path.join(m.root, 'src');
    writeFiles(dir, { 'skills/a/SKILL.md': SKILL('a', 'Read [this](../../outside/x.md).'), 'real/x.md': 'X\n' });
    fs.symlinkSync('real', path.join(dir, 'outside'));
    commitAll(dir);
    const r = await follow(m.env, [dir]);
    expect(r.out).toMatchObject({ outcome: 'refused', refused: ['a'] });
    expect(fs.existsSync(m.fp.market)).toBe(false);
  });

  test('a referenced plugin part, or the SKILL.md of a skill left out, is never copied', async () => {
    const m = machine('follow-parts');
    const src = source(m.root, {
      'skills/a/SKILL.md': SKILL('a', 'See [hooks](../../hooks/hooks.json), [servers](../../.mcp.json) and [b](../b/SKILL.md) with [its notes](../b/notes.md).'),
      'hooks/hooks.json': '{"hooks":{}}', '.mcp.json': '{"mcpServers":{}}',
      'skills/b/SKILL.md': '---\nname: b\ndescription: B.\nallowed-tools: Bash\n---\n\nB.\n', 'skills/b/notes.md': 'Notes.\n',
    });
    const r = await follow(m.env, [src]);
    expect(r.out).toMatchObject({ outcome: 'partial', refused: ['b'] });
    expect(r.out.may_not_work.map((x) => x.file).sort()).toEqual(['.mcp.json', 'hooks/hooks.json', 'skills/b/SKILL.md', 'skills/b/notes.md']);
    expect(Object.keys(snapshot(path.join(m.fp.market, 'plugins', 'src'))).sort()).toEqual(['.claude-plugin/plugin.json', 'skills/a/SKILL.md']);
    expect(fs.readdirSync(m.fp.codexSkills)).toEqual(['a']);
  });

  test('a plugin part named in another letter case is never copied either', async () => {
    const m = machine('follow-parts-case');
    const src = source(m.root, {
      'skills/a/SKILL.md': SKILL('a', 'See [hooks](../../Hooks/hooks.json) and [servers](../../.MCP.json).'),
      'Hooks/hooks.json': '{"hooks":{}}', '.MCP.json': '{"mcpServers":{}}',
    });
    const r = await follow(m.env, [src]);
    expect(r.out.may_not_work.map((x) => x.file).sort()).toEqual(['.MCP.json', 'Hooks/hooks.json']);
    expect(Object.keys(snapshot(path.join(m.fp.market, 'plugins', 'src'))).sort()).toEqual(['.claude-plugin/plugin.json', 'skills/a/SKILL.md']);
  });

  test('a referenced file under skills/ that is not in a skill\'s folder is still copied', async () => {
    const m = machine('follow-shared-sib');
    const src = source(m.root, {
      'skills/a/SKILL.md': SKILL('a', 'Read [the notes](../_shared/notes.md) and [the list](../index.md).'),
      'skills/_shared/notes.md': 'Notes.\n', 'skills/index.md': 'Index.\n',
    });
    const r = await follow(m.env, [src]);
    expect(r.out.may_not_work).toEqual([]);
    expect(Object.keys(snapshot(path.join(m.fp.market, 'plugins', 'src'))).sort()).toEqual(['.claude-plugin/plugin.json', 'skills/_shared/notes.md', 'skills/a/SKILL.md', 'skills/index.md']);
  });

  test('unfollowing a source while the other is held out of Codex finishes and takes the folder out of GBrain\'s list', async () => {
    const m = machine('follow-held');
    const a = source(m.root, { 'skills/a/SKILL.md': SKILL('a') }, 'one');
    const b = source(m.root, { 'skills/b/SKILL.md': SKILL('b') }, 'two');
    await follow(m.env, [a]);
    await follow(m.env, [b]);
    const cfg = readJson(m.paths.gbrainConfig);
    writeJson(m.paths.gbrainConfig, { ...cfg, embedding_model: 'openai:text-embedding-3-large' });
    await unfollowCommand([b], { env: m.env, json: true, log: () => {} });
    expect(codexDirs(m.paths)).toEqual([m.paths.skills]);
    expect(fs.existsSync(m.fp.followed)).toBe(false);
    expect(enabled(m)['one@gskills-follows']).toBe(true);
  });

  test('a full Codex folder list is refused before any change, unless it already holds the followed folder', async () => {
    const m = machine('follow-dirs');
    const full = Array.from({ length: 31 }, (_, i) => path.join(m.root, 'd' + i));
    writeJson(m.paths.gbrainConfig, { skills: { resolver: { per_harness: { codex: { dirs: [m.paths.skills, ...full] } } } } });
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const e = await failure(follow(m.env, [src]));
    expect(e.code).toBe('GSKILLS_FOLLOW_DIRS_FULL');
    expect(e.message).toContain('32 against 33');
    expect(fs.existsSync(m.fp.records)).toBe(false);
    writeJson(m.paths.gbrainConfig, { skills: { resolver: { per_harness: { codex: { dirs: [m.paths.skills, ...full.slice(1), m.fp.codexSkills] } } } } });
    expect((await follow(m.env, [src])).exit).toBe(0);
  });
});

describe('a Claude Code that cannot install a plugin', () => {
  test('a follow is refused before the question and changes nothing, and works after an update or without Claude Code', async () => {
    const m = machine('follow-old-claude', { extra: { FAKE_CLAUDE_VERSION: '2.1.291' } });
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const before = quiet(m);
    const e = await failure(follow(m.env, [src]));
    expect(e).toMatchObject({ code: 'GSKILLS_CLAUDE_TOO_OLD', side: 'none' });
    expect(e.fix).toBe('claude update   (or leave Claude Code out with --harness codex)');
    expect(quiet(m)).toEqual(before);
    expect((await follow(m.env, [src, '--harness', 'codex'])).exit).toBe(0);
    const updated = { ...m.env, FAKE_CLAUDE_VERSION: '2.1.292' };
    expect((await follow(updated, [src])).exit).toBe(0);
    expect(enabled(m)['src@' + MARKET]).toBe(true);
  });

  test('a followed source that is already loaded still updates', async () => {
    const m = machine('follow-old-claude-update', { harnesses: ['claude-code'] });
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    expect((await follow(m.env, [src])).exit).toBe(0);
    writeFiles(src, { 'skills/a/SKILL.md': SKILL('a', 'Use it twice.') });
    commitAll(src, 'second');
    expect((await follow({ ...m.env, FAKE_CLAUDE_VERSION: '2.1.291' }, [src])).exit).toBe(0);
  });
});

describe('recovery', () => {
  test('a failure leaves the installer journal alone, and --resume finishes after a restart between the harnesses', async () => {
    const m = machine('follow-fail');
    const journal = JSON.stringify({ id: 'install-1', status: 'failed', steps: [] });
    fs.writeFileSync(m.paths.journal, journal);
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const e = await failure(follow({ ...m.env, FAKE_CLAUDE_FAIL: 'src' }, [src]));
    expect(e.code).toBe('GSKILLS_FOLLOW_INCOMPLETE');
    expect(e.exit).toBe(8);
    expect(e.fix + e.recovery).not.toContain('install.mjs --resume');
    expect(fs.readFileSync(m.paths.journal, 'utf8')).toBe(journal);
    const id = e.context.review_id;
    const status = await cliRun(m.env, ['follow', 'status', id, '--json']);
    expect(JSON.parse(status.lines.join('\n'))).toMatchObject({ status: 'failed', steps: { records: 'done', replace: 'done', claude: 'failed', codex: 'pending' } });
    const r = await cliRun(m.env, ['follow', '--resume', id]);
    expect(r.exit).toBe(0);
    expect(enabled(m)['src@gskills-follows']).toBe(true);
    expect(catalog(m, 'codex-user')).toEqual(['a']);
    expect(fs.readFileSync(m.paths.journal, 'utf8')).toBe(journal);
  });

  test('--undo puts back what was there before a follow that stopped', async () => {
    const m = machine('follow-undo');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const e = await failure(follow({ ...m.env, FAKE_GBRAIN_FAIL: 'setup' }, [src]));
    expect(e.code).toBe('GSKILLS_FOLLOW_INCOMPLETE');
    await cliRun(m.env, ['follow', '--undo', e.context.review_id]);
    expect(readRecords(m.fp).sources).toEqual({});
    expect(enabled(m)['src@gskills-follows']).toBeUndefined();
    expect(codexDirs(m.paths)).toEqual([m.paths.skills]);
  });

  test('rollback after unfollow brings the source back', async () => {
    const m = machine('follow-rollback');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    await follow(m.env, [src]);
    await cliRun(m.env, ['unfollow', src]);
    expect(catalog(m, 'codex-user')).toEqual([]);
    const r = await cliRun(m.env, ['rollback']);
    expect(r.exit).toBe(0);
    expect(r.lines.join('\n')).toContain('Rolled back the unfollow of ' + src);
    expect(catalog(m, 'codex-user')).toEqual(['a']);
    expect(enabled(m)['src@gskills-follows']).toBe(true);
  });

  test('an edit to source A survives following B and resuming B, and is saved to your history before unfollowing A', async () => {
    const m = machine('follow-edit');
    const a = source(m.root, { 'skills/a/SKILL.md': SKILL('a') }, 'one');
    const b = source(m.root, { 'skills/b/SKILL.md': SKILL('b') }, 'two');
    await follow(m.env, [a]);
    fs.appendFileSync(path.join(m.fp.codexSkills, 'a', 'SKILL.md'), 'My note.\n');
    fs.appendFileSync(path.join(m.fp.market, 'plugins', 'one', 'skills', 'a', 'SKILL.md'), 'My note.\n');
    const e = await failure(follow({ ...m.env, FAKE_CLAUDE_FAIL: 'two' }, [b]));
    expect((await cliRun(m.env, ['follow', '--resume', e.context.review_id])).exit).toBe(0);
    expect(readJournal(m.fp, e.context.review_id)).toMatchObject({ status: 'done' });
    expect(fs.readFileSync(path.join(m.fp.codexSkills, 'a', 'SKILL.md'), 'utf8')).toContain('My note.');
    expect(fs.readFileSync(path.join(m.fp.market, 'plugins', 'one', 'skills', 'a', 'SKILL.md'), 'utf8')).toContain('My note.');
    const lines = [];
    expect(await unfollowCommand([a], { env: m.env, json: false, log: (s) => lines.push(s) })).toBe(0);
    expect(Object.keys(readRecords(m.fp).sources)).toHaveLength(1);
    expect(lines.join('\n')).toContain('Saved your edit of ' + path.join(m.fp.codexSkills, 'a') + ' (the copy Codex loads, edited)');
    const refs = run('git', ['-C', m.fp.mine, 'for-each-ref', '--format=%(refname)'], m.env).stdout.trim().split('\n');
    const ref = refs.find((x) => x.startsWith('refs/gskills/local/followed/') && x.endsWith('/a'));
    expect(run('git', ['-C', m.fp.mine, 'show', ref + ':SKILL.md'], m.env).stdout).toContain('My note.');
    expect(fs.existsSync(path.join(m.fp.codexSkills, 'a'))).toBe(false);
  });

  test('an edit gskills can\'t save stops the change with GSKILLS_FOLLOW_DRIFT and changes nothing', async () => {
    const m = machine('follow-drift');
    const a = source(m.root, { 'skills/a/SKILL.md': SKILL('a') }, 'one');
    await follow(m.env, [a]);
    fs.appendFileSync(path.join(m.fp.codexSkills, 'a', 'SKILL.md'), 'My note.\n');
    const elsewhere = path.join(m.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, m.fp.mine);
    const before = readRecords(m.fp);
    const drift = await failure(unfollowCommand([a], { env: m.env, json: true, log: () => {} }));
    expect(drift.code).toBe('GSKILLS_FOLLOW_DRIFT');
    expect(drift.message).toContain(path.join(m.fp.codexSkills, 'a') + ' (the copy Codex loads, edited, not saved: ');
    expect(drift.message).toContain('Nothing was changed.');
    expect(drift.fix).toContain('cp -R ' + path.join(m.fp.codexSkills, 'a'));
    expect(readRecords(m.fp)).toEqual(before);
    expect(fs.readFileSync(path.join(m.fp.codexSkills, 'a', 'SKILL.md'), 'utf8')).toContain('My note.');
  });

  test('uninstalling gskills leaves no followed plugin enabled and keeps an edited followed copy', async () => {
    const m = machine('follow-uninstall');
    const a = source(m.root, { 'skills/a/SKILL.md': SKILL('a') }, 'one');
    const b = source(m.root, { 'skills/b/SKILL.md': SKILL('b') }, 'two');
    await follow(m.env, [a]);
    await follow(m.env, [b]);
    fs.appendFileSync(path.join(m.fp.codexSkills, 'b', 'SKILL.md'), 'Mine.\n');
    const r = await cliRun(m.env, ['uninstall', '--yes']);
    expect(r.exit).toBe(0);
    expect(enabled(m)).toEqual({});
    expect(codexDirs(m.paths)).toEqual([]);
    expect(fs.existsSync(path.join(m.env.HOME, '.gskills', 'follow'))).toBe(false);
    const kept = fs.readdirSync(m.env.HOME).find((n) => n.startsWith('gskills-kept-'));
    expect(fs.readFileSync(path.join(m.env.HOME, kept, 'followed', 'skills', 'b', 'SKILL.md'), 'utf8')).toContain('Mine.');
  });
});

describe('keeping what is already there', () => {
  test('removing a followed plugin from the user scope keeps the cache a project-scope install still uses', () => {
    const m = machine('follow-project-scope');
    const cache = path.join(m.paths.claudePlugins, 'cache', MARKET, 'p', '1');
    writeFiles(cache, { 'skills/a/SKILL.md': SKILL('a') });
    writeJson(path.join(m.paths.claudePlugins, 'installed_plugins.json'), { version: 2, plugins: { ['p@' + MARKET]: [{ scope: 'user', installPath: cache, version: '1' }, { scope: 'project', projectPath: m.root, installPath: cache, version: '1' }] } });
    removePlugin(m.paths, 'p', MARKET);
    expect(readJson(path.join(m.paths.claudePlugins, 'installed_plugins.json')).plugins['p@' + MARKET]).toEqual([{ scope: 'project', projectPath: m.root, installPath: cache, version: '1' }]);
    expect(fs.existsSync(path.join(cache, 'skills', 'a', 'SKILL.md'))).toBe(true);
  });

  test('a change that takes out an edited Codex copy of a held-out source saves it to your history first', async () => {
    const m = machine('follow-held-edit');
    const a = source(m.root, { 'skills/a/SKILL.md': SKILL('a') }, 'one');
    const b = source(m.root, { 'skills/b/SKILL.md': SKILL('b') }, 'two');
    await follow(m.env, [a]);
    fs.appendFileSync(path.join(m.fp.codexSkills, 'a', 'SKILL.md'), 'My note.\n');
    writeJson(m.paths.gbrainConfig, { ...readJson(m.paths.gbrainConfig), embedding_model: 'openai:text-embedding-3-large' });
    const r = await follow(m.env, [b]);
    expect(r.exit).toBe(0);
    const j = readJournal(m.fp, r.out.review_id);
    expect(j.captured).toEqual([expect.objectContaining({ place: 'codex', unit: 'a', dir: path.join(m.fp.codexSkills, 'a') })]);
    expect(run('git', ['-C', m.fp.mine, 'show', j.captured[0].commit + ':SKILL.md'], m.env).stdout).toContain('My note.');
  });

  test('a Codex session start holds an unedited private source out before GBrain reads it, and leaves an edited one in place', async () => {
    const m = machine('follow-held-session');
    const a = source(m.root, { 'skills/a/SKILL.md': SKILL('a') }, 'one');
    const b = source(m.root, { 'skills/b/SKILL.md': SKILL('b') }, 'two');
    await follow(m.env, [a]);
    await follow(m.env, [b]);
    fs.appendFileSync(path.join(m.fp.codexSkills, 'b', 'SKILL.md'), 'My note.\n');
    writeJson(m.paths.gbrainConfig, { ...readJson(m.paths.gbrainConfig), embedding_model: 'openai:text-embedding-3-large' });
    const r = run(process.execPath, [path.join(REPO, 'hooks', 'gskills-hook.mjs'), 'session-start', '--harness', 'codex'], m.env, { input: '{}' });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(m.fp.codexSkills, 'a'))).toBe(false);
    expect(fs.readFileSync(path.join(m.fp.codexSkills, 'b', 'SKILL.md'), 'utf8')).toContain('My note.');
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain(path.join(m.fp.codexSkills, 'b'));
    const list = followList(m.env).sources;
    expect(list.map((s) => [s.held_out_of_codex, s.held_out_still_in_codex])).toEqual([[true, []], [true, [path.join(m.fp.codexSkills, 'b')]]]);
  });

  test('a failed read of GBrain\'s Codex folder list stops the follow instead of writing over the list', async () => {
    const m = machine('follow-dirs-read');
    const mine = path.join(m.root, 'my-skills');
    writeJson(m.paths.gbrainConfig, { skills: { resolver: { per_harness: { codex: { dirs: [m.paths.skills, mine] } } } } });
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const e = await failure(follow({ ...m.env, FAKE_GBRAIN_FAIL: 'config-get' }, [src]));
    expect(e.code).toBe('GSKILLS_FOLLOW_INCOMPLETE');
    expect(codexDirs(m.paths)).toEqual([m.paths.skills, mine]);
  });

  test('an unfollow keeps its own journal, so undoing the follow later can\'t undo the unfollow', async () => {
    const m = machine('follow-unfollow-id');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const f = await follow(m.env, [src]);
    const lines = [];
    await unfollowCommand([src], { env: m.env, json: true, log: (s) => lines.push(s) });
    const u = JSON.parse(lines.at(-1));
    expect(u.review_id).toMatch(/^[0-9a-f]{16}$/);
    expect(u.review_id).not.toBe(f.out.review_id);
    expect(readJournal(m.fp, f.out.review_id)).toMatchObject({ kind: 'follow', status: 'done' });
    expect(readJournal(m.fp, u.review_id)).toMatchObject({ kind: 'unfollow', status: 'done' });
    expect((await cliRun(m.env, ['follow', '--undo', f.out.review_id])).exit).not.toBe(0);
    expect(readRecords(m.fp).sources).toEqual({});
  });

  test('--resume of a follow that stopped refuses once a newer follow of the same source finished', async () => {
    const m = machine('follow-stale-resume');
    const src = source(m.root, { 'skills/a/SKILL.md': SKILL('a') });
    const e = await failure(follow({ ...m.env, FAKE_GBRAIN_FAIL: 'setup' }, [src]));
    const old = e.context.review_id;
    source(m.root, { 'skills/a/SKILL.md': SKILL('a', 'A newer version.') });
    expect((await follow(m.env, [src])).exit).toBe(0);
    const commit = Object.values(readRecords(m.fp).sources)[0].commit;
    expect((await cliRun(m.env, ['follow', '--resume', old])).exit).not.toBe(0);
    expect(Object.values(readRecords(m.fp).sources)[0].commit).toBe(commit);
    expect(fs.readFileSync(path.join(m.fp.codexSkills, 'a', 'SKILL.md'), 'utf8')).toContain('A newer version.');
  });
});
