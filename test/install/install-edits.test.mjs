import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicReplaceSlot, inspectFolderInventory, inventoryDigest } from '../../lib/install/folder-host.mjs';
import { digestAt, recoverSwaps, swapFolder } from '../../lib/install/install-run.mjs';
import { bun, gskills, install, jsonError, makeEnv as makeBareEnv, makeLinkedEnv as makeEnv, makeSource, readJson, REPO, run, shimBin, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(600_000);

const BOTH = 'claude-code,codex';
const V1 = fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'skills-v1')).sort();

// Runs install.mjs and kills it with SIGKILL part way through one step.
function interrupted(src, args, env, step, at) {
  const r = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(src, 'install.mjs'), ...args], { ...env, GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });
  expect(r.status, r.out).toBeNull();
}

// The files in the user's home that still hold this text.
const holding = (env, text) => run('grep', ['-rlF', text, env.HOME], env).stdout.split('\n').filter(Boolean);
const COPY = / (?:It may hold an edit of yours, so a copy is in|The edit is now in) /;
// The edit is still where the user made it, or the output says where a copy is.
const keeps = (r, env, text, at) => {
  const left = holding(env, text);
  const named = r.out.split('\n').filter((l) => COPY.test(l)).map((l) => l.split(COPY)[1].trim().replace(/\.$/, ''));
  expect(left.some((f) => f === at || named.some((n) => f === n || f.startsWith(n + '/')) || r.out.includes(f)), text + ' is left at ' + JSON.stringify(left) + ': ' + r.out).toBe(true);
};
const copies = (env) => { const d = path.join(env.HOME, '.gskills', 'kept-edits'); return fs.existsSync(d) ? fs.readdirSync(d) : []; };

function stoppedUpdate(name, step, at, args = []) {
  const dir = testDir(name);
  const env = makeEnv(dir);
  expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
  expect(install(makeSource(dir, 'skills-v1'), ['--yes', '--harness', BOTH], env).status).toBe(0);
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  const home = path.join(env.HOME, '.gskills');
  const loaded = path.join(home, 'claude-marketplace', 'plugins', 'gsk', 'skills');
  const [edited, other] = V1.filter((n) => fs.existsSync(path.join(loaded, n, 'SKILL.md')));
  if (args.length) {
    fs.appendFileSync(path.join(home, 'skills', edited, 'SKILL.md'), '\nmy change before the update\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);
  }
  const src = makeSource(dir, 'skills-v2');
  fs.appendFileSync(path.join(src, 'lib', 'libreoffice-safe.mjs'), '\n// The new release changes this helper.\n');
  interrupted(src, ['--yes', '--harness', BOTH, ...args.map((a) => a.replace('EDITED', edited))], env, step, at);
  return { env, src, home, loaded, edited, other };
}

describe('what the user changed after an update was killed is never lost', () => {
  test.each([['skills', 'touch'], ['claude-hooks', 'start'], ['codex-hooks', 'start']])('killed in %s (at %s), then installed again', (step, at) => {
    const { env, src, home, loaded, edited, other } = stoppedUpdate('install-edits-' + step, step, at);
    const files = {
      'a skill': path.join(home, 'skills', edited, 'SKILL.md'),
      'a new skill': path.join(home, 'skills', 'my-own', 'SKILL.md'),
      ...(step === 'skills' ? {} : { 'a skill Claude Code loads': path.join(loaded, other, 'SKILL.md'), 'an unfinished skill': path.join(loaded, 'my-draft', 'notes.md') }),
      'Codex settings': path.join(env.HOME, '.codex', 'config.toml'),
      'Claude Code settings': path.join(env.HOME, '.claude', 'settings.json'),
    };
    if (step === 'skills') fs.symlinkSync('skills/my-own', path.join(home, 'my-own'));
    const mark = (what) => 'my change to ' + what;
    for (const [what, f] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      if (f.endsWith('.json')) fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), description: mark(what) }, null, 2) + '\n');
      else fs.appendFileSync(f, '\n# ' + mark(what) + '\n');
    }
    const again = install(src, ['--yes', '--harness', BOTH, ...(step === 'skills' ? ['--keep-mine'] : [])], env);
    expect(again.status, again.out).toBe(0);
    for (const [what, f] of Object.entries(files)) keeps(again, env, mark(what), f);
    expect(gskills(['doctor'], env).out).not.toContain('stopped before it finished');
  });

  test('a skill edited after the kill stops the update that --take-upstream-skill started, and survives one without it', () => {
    const { env, src, home, edited } = stoppedUpdate('install-edits-take', 'skills', 'touch', ['--take-upstream-skill', 'EDITED']);
    const file = path.join(home, 'skills', edited, 'SKILL.md');
    fs.appendFileSync(file, '\nmy change after the kill\n');
    const stopped = install(src, ['--yes', '--harness', BOTH, '--take-upstream-skill', edited, '--json'], env);
    expect(jsonError(stopped)?.code, stopped.out).toBe('GSKILLS_UPGRADE_CONFLICT');
    expect(fs.readFileSync(file, 'utf8')).toContain('my change after the kill');
    const again = install(src, ['--yes', '--harness', BOTH], env);
    expect(again.status, again.out).toBe(0);
    keeps(again, env, 'my change after the kill', file);
  });

  test('without room for the copies, an edit stays where it is', () => {
    const { env, src, home, edited } = stoppedUpdate('install-edits-full', 'claude-hooks', 'start');
    const file = path.join(home, 'skills', edited, 'SKILL.md');
    fs.appendFileSync(file, '\nmy change after the kill\n');
    fs.chmodSync(home, 0o500);
    const stopped = install(src, ['--yes', '--harness', BOTH, '--take-upstream', '--json'], env);
    fs.chmodSync(home, 0o700);
    expect(stopped.status, stopped.out).not.toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toContain('my change after the kill');
  });

  test.each(['claude-plugin', 'claude-hooks'])('without any change by the user, nothing is copied (killed in %s)', (step) => {
    const { env, src } = stoppedUpdate('install-edits-none', step, 'start');
    expect(install(src, ['--yes', '--harness', BOTH], env).status).toBe(0);
    expect(copies(env)).toEqual([]);
  });
});

describe('edited while an install runs, or after a kill', () => {
  const file = { 'claude-code': '.claude/settings.json', gemini: '.gemini/settings.json' };
  const patched = "import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nfor (const method of METHODS) {\n  const real = fs[method];\n  fs[method] = (from, to, ...rest) => { const result = real(from, to, ...rest); AFTER; return result; };\n}\nsyncBuiltinESMExports();\n";
  const withPatch = (m, after, args, method = 'renameSync') => {
    const preload = path.join(path.dirname(m.src), 'patch.mjs');
    fs.writeFileSync(preload, patched.replace('METHODS', JSON.stringify([method].flat())).replace('AFTER', after));
    return run(whichReal('node'), ['--import', pathToFileURL(preload).href, path.join(m.src, 'install.mjs'), ...args], { ...m.env, SETTINGS: m.settings, MINE: m.mine });
  };
  const source = (root, fixture) => {
    const src = makeSource(root, fixture);
    fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((n) => [n, { brain_mode: 'none' }])) }));
    fs.copyFileSync(path.join(REPO, 'LICENSE'), path.join(src, 'LICENSE'));
    return src;
  };
  const setup = (harness, name) => {
    const root = testDir(name);
    const src = source(root, 'skills-v1');
    const [claude, codex, grok, muse, hermes] = ['claude.mjs', 'codex.mjs', 'grok.mjs', 'muse.mjs', 'hermes.mjs'].map((f) => 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(REPO, 'test', 'install', 'stand-ins', f)) + ' "$@"');
    const bin = shimBin(root, { claude, codex, grok: '[ "$1" = "$EDIT_AT" ] && mkdir -p "$(dirname "$MINE")" && printf "my own skill" > "$MINE"\n' + grok, muse, hermes, gemini: '[ "$1" = --version ] && echo 0.68.0; exit 0' });
    const env = makeBareEnv(root, { PATH: bin + ':' + path.dirname(bun()) + ':/usr/bin:/bin' });
    const settings = path.join(env.HOME, file[harness] ?? 'unused/settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{ "theme": "dark" }\n');
    return { root, src, env, settings, mine: path.join(env.HOME, '.gskills', 'skills', 'my-own', 'SKILL.md'), args: ['--yes', '--standalone', '--no-schedule', '--no-auto-update', '--harness', harness] };
  };
  const edit = (settings) => fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, 'utf8')), description: 'my own setting' }, null, 2) + '\n');

  test.each(Object.keys(file))('%s: edited after the install was killed at its first settings write, then finished', (harness) => {
    const m = setup(harness, 'settings-crash-' + harness);
    const killed = withPatch(m, "if (String(to).endsWith(process.env.SETTINGS.slice(-20))) process.kill(process.pid, 'SIGKILL')", m.args);
    expect(killed.status, killed.out).toBeNull();
    edit(m.settings);
    const again = install(m.src, m.args, m.env);
    expect(again.status, again.out).toBe(0);
    expect(JSON.parse(fs.readFileSync(m.settings, 'utf8'))).toMatchObject({ theme: 'dark', description: 'my own setting' });
  });

  const ADD = "globalThis.added = true; fs.mkdirSync(process.env.MINE.replace('SKILL.md', ''), { recursive: true }); fs.writeFileSync(process.env.MINE, 'my own skill')";
  const keepsMine = (m, r) => {
    expect(r.status, r.out).toBe(0);
    keeps(r, m.env, 'my own skill', m.mine);
  };

  const atStep = (step, act) => "if (!globalThis.added && String(to).endsWith('install-unfinished.json') && JSON.parse(fs.readFileSync(to, 'utf8')).step === '" + step + "') { " + act + ' }';
  test.each(['an install', 'a killed install that is being finished'])('a skill and a setting added during %s, with autosave off', (which) => {
    const m = setup('claude-code', 'added-during-install');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.src = source(m.root, 'skills-v2');
    if (which !== 'an install') {
      const killed = withPatch(m, atStep('claude-hooks', "process.kill(process.pid, 'SIGKILL')"), m.args);
      expect(killed.status, killed.out).toBeNull();
    }
    const done = withPatch(m, atStep('guard', ADD + "; const f = process.env.SETTINGS; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), description: 'my own setting' })); fs.appendFileSync(f.replace('settings.json', 'CLAUDE.md'), 'my own instruction'); fs.writeFileSync(process.env.HOME + '/.gskills/config/mine.json', '\"my own model\"')"), m.args);
    expect(done.status, done.out).toBe(0);
    expect(fs.existsSync(m.mine)).toBe(true);
    keepsMine(m, done);
    for (const [mine, f] of [['my own setting', m.settings], ['my own instruction', path.join(path.dirname(m.settings), 'CLAUDE.md')], ['my own model', path.join(m.env.HOME, '.gskills', 'config', 'mine.json')]]) keeps(done, m.env, mine, f);
  });

  const LOADED = ['.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills'];
  test('an edited skill that the next install sets aside, with a copies folder that links to the skills', () => {
    const m = setup('codex', 'set-aside');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.src = source(m.root, 'skills-v2');
    const other = path.join(m.env.HOME, '.agents', 'skills', 'fixture-plain-helper');
    fs.cpSync(path.join(m.env.HOME, '.gskills', 'skills', 'fixture-plain-helper'), other, { recursive: true });
    fs.appendFileSync(path.join(other, 'SKILL.md'), 'a skill of the same name');
    fs.symlinkSync('skills', path.join(m.env.HOME, '.gskills', 'kept-edits'));
    const killed = withPatch(m, atStep('skills', "process.kill(process.pid, 'SIGKILL')"), m.args);
    expect(killed.status, killed.out).toBeNull();
    m.mine = path.join(m.env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(m.mine, 'my own skill');
    const again = install(m.src, m.args, m.env);
    expect(holding(m.env, 'my own skill'), again.out).not.toEqual([]);
  });

  test('different edits to both copies of a skill both survive the next install', () => {
    const m = setup('claude-code', 'both-copies');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.src = source(m.root, 'skills-v2');
    const killed = withPatch(m, atStep('claude-plugin', "process.kill(process.pid, 'SIGKILL')"), m.args);
    expect(killed.status, killed.out).toBeNull();
    m.mine = path.join(m.env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(m.mine, 'my own skill');
    fs.appendFileSync(path.join(m.env.HOME, ...LOADED, 'fixture-plain-helper', 'SKILL.md'), 'another edit');
    const again = install(m.src, m.args, m.env);
    for (const mine of ['my own skill', 'another edit']) expect(holding(m.env, mine), again.out).not.toEqual([]);
  });

  test('a skill added after a kill in the first build of the copy Claude Code loads', () => {
    const m = setup('claude-code', 'first-build');
    const killed = withPatch(m, "if (String(to).endsWith('/gsk/.claude-plugin/plugin.json')) process.kill(process.pid, 'SIGKILL')", m.args);
    expect(killed.status, killed.out).toBeNull();
    m.mine = path.join(m.env.HOME, ...LOADED, 'my-own', 'SKILL.md');
    fs.mkdirSync(path.dirname(m.mine), { recursive: true });
    fs.writeFileSync(m.mine, 'my own skill');
    keepsMine(m, install(m.src, m.args, m.env));
  });

  test.each([['runtime', 'start'], ['skills', 'start'], ['skills', 'touch'], ['claude-plugin', 'start']])('a skill added to the copy Claude Code loads after an update was killed in %s (at %s), before it rebuilt that copy', (step, at) => {
    const m = installed('claude-code', 'added-before-rebuild-' + step + '-' + at);
    interrupted(m.src, m.args, m.env, step, at);
    m.mine = path.join(m.env.HOME, ...LOADED, 'my-own', 'SKILL.md');
    fs.mkdirSync(path.dirname(m.mine), { recursive: true });
    fs.writeFileSync(m.mine, 'my own skill');
    keepsMine(m, install(m.src, m.args, m.env));
  });

  test('two edits to one skill, each after another kill, both survive', () => {
    const m = setup('claude-code', 'two-kills');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.src = source(m.root, 'skills-v2');
    fs.mkdirSync(path.dirname(m.mine));
    for (const [step, text] of [['claude-hooks', 'my first edit'], ['verify', 'my second edit']]) {
      const killed = withPatch(m, atStep(step, "process.kill(process.pid, 'SIGKILL')"), m.args);
      expect(killed.status, killed.out).toBeNull();
      fs.appendFileSync(m.mine, text + '\n');
    }
    const done = install(m.src, m.args, m.env);
    expect(done.status, done.out).toBe(0);
    for (const text of ['my first edit', 'my second edit']) keeps(done, m.env, text, m.mine);
  });

  const installed = (harness, name) => {
    const m = setup(harness, name);
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    return { ...m, src: source(m.root, 'skills-v2'), first: m.src };
  };

  test('updating and going back without any change leaves no copies', () => {
    const m = installed('claude-code', 'nothing-changed');
    for (const src of [m.src, m.first, m.src]) {
      const r = install(src, m.args, m.env);
      expect(r.status, r.out).toBe(0);
    }
    expect(copies(m.env)).toEqual([]);
    expect(fs.existsSync(path.join(m.env.HOME, '.gskills', 'swap'))).toBe(false);
  });

  test('copies a killed save left next to the skills Claude Code loads: only an edited one is kept', () => {
    const m = installed('claude-code', 'left-by-save');
    const loaded = path.join(m.env.HOME, ...LOADED);
    for (const pid of [4242, 4243]) fs.cpSync(path.join(loaded, 'fixture-plain-helper'), path.join(loaded, '.fixture-plain-helper.old-' + pid), { recursive: true });
    fs.appendFileSync(path.join(loaded, '.fixture-plain-helper.old-4243', 'SKILL.md'), 'my edit before the save');
    const r = install(m.src, m.args, m.env);
    expect(r.status, r.out).toBe(0);
    expect(copies(m.env)).toHaveLength(1);
    keeps(r, m.env, 'my edit before the save');
    expect(fs.readdirSync(loaded).filter((n) => n.startsWith('.'))).toEqual([]);
  });

  test('a skill of many files is one copy with one line about it', () => {
    const m = installed('claude-code', 'many-files');
    const mine = path.join(m.env.HOME, ...LOADED, 'my-own', 'node_modules');
    fs.mkdirSync(mine, { recursive: true });
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(mine, i + '.js'), 'my file ' + i);
    const r = install(m.src, m.args, m.env);
    expect(r.status, r.out).toBe(0);
    const lines = r.out.split('\n').filter((l) => COPY.test(l));
    expect(lines).toHaveLength(1);
    expect(fs.readdirSync(path.join(lines[0].split(COPY)[1].trim().replace(/\.$/, ''), 'node_modules'))).toHaveLength(200);
  });

  test.each(['grok', 'muse'])('a skill added to the copy %s loads while an update runs', (harness) => {
    const m = installed(harness, harness + '-during-update');
    m.mine = path.join(readJson(path.join(m.env.HOME, '.gskills', 'state.json')).harnesses[harness].installed_path, 'skills', 'my-own', 'SKILL.md');
    keepsMine(m, withPatch(m, atStep(harness + '-plugin', ADD), m.args));
  });

  test('a skill edited while an update replaces the skills', () => {
    const m = setup('claude-code', 'skill-during-update');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.mine = path.join(m.env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md');
    const done = withPatch({ ...m, src: source(m.root, 'skills-v2') }, "if (!globalThis.added && String(to) === process.env.HOME + '/.gskills/lib') { globalThis.added = true; fs.appendFileSync(process.env.MINE, 'my own skill'); }", m.args);
    keepsMine(m, done);
  });

  test.each([
    ['a skill saved to the copy Claude Code loads while an update rebuilds it', 'renameSync', "String(from).endsWith('/claude-marketplace')"],
    ['a skill saved there after the update removed that copy', 'renameSync', "String(to).endsWith('/marketplace.json')"],
    ['a file saved by a program that has the replaced folder open', 'readFileSync', "String(from).includes('/.gskills/swap/claude-marketplace-') && new Error().stack.includes('digestAt')"],
  ])('%s', (_, method, when) => {
    const m = setup('claude-code', 'skill-during-rebuild');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    m.mine = path.join(m.env.HOME, '.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills', 'my-own', 'SKILL.md');
    keepsMine(m, withPatch({ ...m, src: source(m.root, 'skills-v2') }, "if (!globalThis.added && " + when + ") { " + (method === 'renameSync' ? ADD : "globalThis.added = true; fs.writeFileSync(from.slice(0, from.lastIndexOf('/')) + '/draft.md', 'my own skill')") + ' }', m.args, method));
  });

  const hermes = (name) => {
    const m = setup('hermes', name);
    const home = path.join(m.env.HOME, 'my-hermes');
    fs.mkdirSync(home);
    return { ...m, settings: path.join(home, 'config.yaml'), env: { ...m.env, HERMES_HOME: home, GSKILLS_IGNORE_SYSTEM_HERMES_MANAGED: '1' } };
  };
  test('Hermes settings in a custom home, edited after a kill', () => {
    const m = hermes('hermes-custom-home');
    const killed = withPatch(m, "if (String(to) === process.env.SETTINGS) process.kill(process.pid, 'SIGKILL')", m.args);
    expect(killed.status, killed.out).toBeNull();
    fs.writeFileSync(m.settings, fs.readFileSync(m.settings, 'utf8').replace('timeout: 10', 'timeout: 77') + '\n# my own note\n');
    const again = install(m.src, m.args, m.env);
    expect(again.status, again.out).toBe(0);
    keeps(again, m.env, 'timeout: 77', m.settings);
    keeps(again, m.env, '# my own note', m.settings);
  });

  test('an update stops when a program keeps saving to a folder it replaces', () => {
    const m = setup('claude-code', 'saves-that-go-on');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    m.mine = path.join(m.env.HOME, '.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills', 'my-own', 'SKILL.md');
    const src = source(m.root, 'skills-v2');
    const stopped = withPatch({ ...m, src }, "if (String(from).endsWith('/claude-marketplace')) { " + ADD.replace("'my own skill'", "'my own skill ' + (globalThis.n = (globalThis.n ?? 0) + 1)") + ' }', [...m.args, '--json']);
    expect(jsonError(stopped)?.code, stopped.out).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(fs.readFileSync(m.mine, 'utf8')).toMatch(/^my own skill \d+$/);
    keepsMine(m, install(src, m.args, m.env));
  });

  test('an update works where folders cannot be moved, as in a container, and keeps an edit made while it runs', () => {
    const m = installed('claude-code', 'folders-that-stay');
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.mine = path.join(m.env.HOME, ...LOADED, 'my-own', 'SKILL.md');
    const fixed = "if (/\\/\\.gskills\\/swap\\/[^/]+\\/old$|\\/\\.[^/]+\\.old-\\w{6}$/.test(String(to)) && !String(from).includes('/swap/')) { real(to, from); globalThis.stayed = true; throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); } ";
    const done = withPatch(m, fixed + atStep('claude-plugin', ADD) + " if (String(to).endsWith('/receipt.json') && !globalThis.stayed) throw new Error('nothing was replaced');", m.args);
    keepsMine(m, done);
    expect(gskills(['doctor'], m.env).status).toBe(0);
    expect(fs.existsSync(path.join(m.env.HOME, '.gskills', 'swap'))).toBe(false);
  });

  const inHome = (m, ...p) => path.join(m.env.HOME, '.gskills', ...p);
  const PLUGIN = ['claude-marketplace', 'plugins', 'gsk'];
  const forgetDigests = (m) => {
    const { shared_digests: _, ...older } = readJson(inHome(m, 'state.json'));
    fs.writeFileSync(inHome(m, 'state.json'), JSON.stringify(older));
  };
  test.each([
    ['a folder ~/.gskills/bases links to', (m) => { fs.symlinkSync(path.join(m.env.HOME, 'outside'), inHome(m, 'bases')); return path.join(m.env.HOME, 'outside', 'notes', 'mine.md'); }],
    ['~/.gskills/bases', (m) => inHome(m, 'bases', 'my-skill', 'SKILL.md')],
    ['~/.gskills/bases under the name of a gskills skill', (m) => inHome(m, 'bases', 'fixture-plain-helper', 'SKILL.md')],
    ['a folder of ~/.gskills/swap named like one of gskills\' own', (m) => inHome(m, 'swap', 'work-123456', 'new', 'SKILL.md')],
    ['~/.gskills/swap', (m) => inHome(m, 'swap', 'notes', 'mine.md')],
    ['the gskills command', (m) => path.join(m.env.HOME, '.bun', 'bin', 'gskills')],
    ['the settings Claude Code loads', (m) => inHome(m, ...PLUGIN, 'config', 'models.json')],
    ['the plugin folder', (m) => inHome(m, ...PLUGIN, 'mine.md')],
    ['the plugin settings folder', (m) => inHome(m, ...PLUGIN, '.claude-plugin', 'mine.md')],
    ['the marketplace folder', (m) => inHome(m, 'claude-marketplace', 'mine.md')],
    ['a folder named Thumbs.db in the program folder', (m) => inHome(m, 'app', 'skills', 'fixture-plain-helper', 'Thumbs.db', 'mine.md')],
    ['a folder named .DS_Store in the plugin folder', (m) => inHome(m, ...PLUGIN, '.DS_Store', 'mine.md')],
    ['a setting --take-upstream replaces', (m) => { fs.appendFileSync(path.join(m.src, 'config', 'models.json'), '\n'); m.args = [...m.args, '--take-upstream']; return inHome(m, 'config', 'models.json'); }],
    ...['hooks/gskills-hook.mjs', 'LICENSE', 'skills/fixture-plain-helper/evals/mine.md', 'skills/fixture-plain-helper/.git/index'].map((f) => [f + ' in the program folder an older gskills left no digest of', (m) => { forgetDigests(m); return inHome(m, 'app', f); }]),
  ])('what someone put in %s', (_, at) => {
    const m = installed('claude-code', 'own-folders');
    m.mine = at(m);
    fs.mkdirSync(path.dirname(m.mine), { recursive: true });
    fs.appendFileSync(m.mine, '\nmy own skill\n');
    const r = install(m.src, m.args, m.env);
    keepsMine(m, r);
    expect(copies(m.env).length).toBeLessThanOrEqual(1);
  });

  test('the program folder an older gskills left no digest of is not copied when nobody changed it', () => {
    const m = installed('codex', 'app-unchanged');
    expect(fs.existsSync(inHome(m, 'app', 'LICENSE'))).toBe(true);
    forgetDigests(m);
    fs.appendFileSync(path.join(m.src, 'lib', 'libreoffice-safe.mjs'), '\n// The new release changes this helper.\n');
    const r = install(m.src, m.args, m.env);
    expect(r.status, r.out).toBe(0);
    expect(copies(m.env)).toEqual([]);
  });

  test('an edit saved to ~/.gskills/skills while the update saves another edit of that skill', () => {
    const m = installed('claude-code', 'during-first-save');
    fs.appendFileSync(inHome(m, 'skills', 'fixture-meeting-prep', 'SKILL.md'), '\nmy first skill\n');
    const loaded = inHome(m, ...PLUGIN, 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(loaded, '\nan edit in the loaded copy\n');
    m.mine = inHome(m, 'skills', 'fixture-plain-helper', 'SKILL.md');
    const during = "if (String(to).endsWith('/.gskills/mine')) fs.appendFileSync(process.env.MINE, '\\nmy own skill\\n');";
    const r = withPatch(m, during, m.args);
    const history = run('git', ['-C', inHome(m, 'mine'), 'log', '--all', '-p'], m.env).stdout;
    for (const text of ['my own skill', 'an edit in the loaded copy']) expect(holding(m.env, text).length + history.split(text).length - 1, text + ': ' + r.out).toBeGreaterThan(0);
  });

  test.each([
    ['the name in marketplace.json', ['claude-marketplace', '.claude-plugin', 'marketplace.json'], (d) => { d.owner.name = 'my own market'; }],
    ['the description in plugin.json', [...PLUGIN, '.claude-plugin', 'plugin.json'], (d) => { d.description += ' my own words'; }],
    ['the version in plugin.json', [...PLUGIN, '.claude-plugin', 'plugin.json'], (d) => { d.version = '1.0.0-my-own.1'; }],
  ])('a change to %s of the plugin gskills built', (_, at, change) => {
    const m = installed('claude-code', 'own-plugin-files');
    const f = inHome(m, ...at);
    const doc = readJson(f);
    change(doc);
    const text = JSON.stringify(doc, null, 2) + '\n';
    fs.writeFileSync(f, text);
    const r = install(m.src, m.args, m.env);
    expect(r.status, r.out).toBe(0);
    expect(copies(m.env)).toHaveLength(1);
    expect(fs.readFileSync(inHome(m, 'kept-edits', copies(m.env)[0], 'copy'), 'utf8')).toBe(text);
  });

  test('an uninstall keeps what someone put in ~/.gskills/bases, and removes what gskills kept there', () => {
    const m = installed('codex', 'bases-uninstall');
    fs.appendFileSync(inHome(m, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'my edit');
    expect(install(m.src, m.args, m.env).status).toBe(0);
    const kept = fs.readdirSync(inHome(m, 'bases'));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toStartWith('fixture-plain-helper.');
    const mine = inHome(m, 'bases', 'my-skill', 'SKILL.md');
    fs.mkdirSync(path.dirname(mine));
    fs.writeFileSync(mine, 'my own skill');
    const r = gskills(['uninstall', '--yes'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(mine, 'utf8')).toBe('my own skill');
    expect(fs.readdirSync(inHome(m, 'bases'))).toEqual(['my-skill']);
  });

  test('a switch to the resolver only stops at a catalog folder that is a link', () => {
    const m = installed('claude-code', 'linked-catalogs');
    const outside = path.join(m.env.HOME, 'outside');
    fs.cpSync(inHome(m, 'skill-index'), outside, { recursive: true });
    fs.rmSync(inHome(m, 'skill-index'), { recursive: true });
    fs.symlinkSync(outside, inHome(m, 'skill-index'));
    fs.writeFileSync(path.join(outside, 'claude-code-plugins', 'mine.md'), 'my own skill');
    const r = install(m.src, [...m.args, '--resolver-only', '--json'], m.env);
    expect(jsonError(r)?.code, r.out).toBe('GSKILLS_RESOLVER_SETUP_FAILED');
    expect(fs.existsSync(path.join(outside, 'claude-code-plugins', 'mine.md'))).toBe(true);
  });

  test('an edit in the copy Claude Code loads, when the same skill changes in ~/.gskills/skills during the update', () => {
    const m = installed('claude-code', 'both-during-update');
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    const loaded = inHome(m, ...PLUGIN, 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(loaded, 'an edit in the loaded copy');
    m.mine = inHome(m, 'skills', 'fixture-plain-helper', 'SKILL.md');
    const r = withPatch(m, "if (!globalThis.added && String(to) === process.env.HOME + '/.gskills/lib') { globalThis.added = true; fs.appendFileSync(process.env.MINE, 'my own skill'); }", [...m.args, '--keep-mine']);
    keepsMine(m, r);
    keeps(r, m.env, 'an edit in the loaded copy', loaded);
  });

  test.each([
    ['after the update took it in', (act) => atStep('claude-plugin', act)],
    ['while the update builds that copy again', (act) => "if (!globalThis.added && String(to).endsWith('/new/.claude-plugin/marketplace.json')) { " + act + ' }'],
  ])('an edit in the copy Claude Code loads, when a newer save replaces it in ~/.gskills/skills %s', (_, when) => {
    const m = installed('claude-code', 'replaced-after-taken');
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    const loaded = inHome(m, ...PLUGIN, 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(loaded, 'an edit in the loaded copy');
    m.mine = inHome(m, 'skills', 'fixture-plain-helper', 'SKILL.md');
    const r = withPatch(m, when("globalThis.added = true; if (!fs.readFileSync(process.env.MINE, 'utf8').includes('an edit in the loaded copy')) throw new Error('not taken in'); fs.writeFileSync(process.env.MINE, 'my own skill')"), [...m.args, '--keep-mine']);
    keepsMine(m, r);
    keeps(r, m.env, 'an edit in the loaded copy', loaded);
  });

  test.each(['grok', 'muse'])('%s: edits to the installed and the built copy after a first install that was killed before it recorded either', (harness) => {
    const m = setup(harness, harness + '-first-killed');
    const killed = withPatch(m, "if (String(from).includes('state.json.gskills-tmp') && JSON.parse(fs.readFileSync(process.env.HOME + '/.gskills/install-unfinished.json', 'utf8')).step === '" + harness + "-plugin') process.kill(process.pid, 'SIGKILL')", m.args, 'writeFileSync');
    expect(killed.status, killed.out).toBeNull();
    const built = inHome(m, 'plugins', harness, 'gsk', 'skills', 'fixture-plain-helper', 'SKILL.md');
    const live = run('find', [m.env.HOME, '-path', '*/fixture-plain-helper/SKILL.md', '-not', '-path', '*/.gskills/*'], m.env).stdout.trim().split('\n');
    expect(live).toHaveLength(1);
    fs.appendFileSync(live[0], 'my edit where it is loaded');
    fs.appendFileSync(built, 'my edit where it is built');
    const r = install(m.src, m.args, m.env);
    expect(r.status, r.out).toBe(0);
    keeps(r, m.env, 'my edit where it is loaded', live[0]);
    keeps(r, m.env, 'my edit where it is built', built);
    expect(copies(m.env)).toHaveLength(2);
  });

  test.each(['grok', 'muse'])('%s: an edit in the copy gskills built, when a newer save replaces it in ~/.gskills/skills while the update builds that copy again', (harness) => {
    const m = installed(harness, harness + '-replaced-while-built');
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    const [skill, name] = [inHome(m, 'skills', 'fixture-plain-helper', 'SKILL.md'), path.join('skills', 'fixture-plain-helper', 'SKILL.md')];
    const built = inHome(m, 'plugins', harness, 'gsk', name);
    for (const f of [skill, built, path.join(readJson(inHome(m, 'state.json')).harnesses[harness].installed_path, name)]) fs.appendFileSync(f, 'an edit in every copy');
    m.mine = skill;
    const r = withPatch(m, "if (!globalThis.added && /\\/(gsk|new)\\/\\.claude-plugin\\/plugin\\.json$/.test(String(to))) { globalThis.added = true; fs.writeFileSync(process.env.MINE, 'my own skill'); }", [...m.args, '--keep-mine']);
    keepsMine(m, r);
    keeps(r, m.env, 'an edit in every copy', built);
  });

  test('an edit made in the copy Claude Code loads right after an update put it there survives the next update', () => {
    const m = installed('claude-code', 'edited-after-swap');
    m.mine = inHome(m, ...PLUGIN, 'skills', 'fixture-recall-first', 'SKILL.md');
    const during = withPatch(m, "if (String(to).endsWith('/.gskills/claude-marketplace')) fs.appendFileSync(process.env.MINE, 'my own skill');", m.args);
    keepsMine(m, during);
    m.src = m.first;
    const next = install(m.src, m.args, m.env);
    expect(next.status, next.out).toBe(0);
    const history = run('git', ['-C', inHome(m, 'mine'), 'log', '--all', '-p'], m.env).stdout;
    expect(holding(m.env, 'my own skill').length + history.split('my own skill').length - 1, next.out).toBeGreaterThan(0);
  });

  test.each(['grok', 'muse'])('%s: a setting saved in the copy it loads while the update copies another edit aside', (harness) => {
    const m = installed(harness, harness + '-while-copying');
    const loaded = readJson(inHome(m, 'state.json')).harnesses[harness].installed_path;
    fs.writeFileSync(path.join(loaded, 'zz-notes.md'), 'my notes');
    m.mine = path.join(loaded, 'config', 'mine.json');
    const r = withPatch(m, "if (!globalThis.added && String(to).includes('/kept-edits/zz-notes')) { globalThis.added = true; fs.writeFileSync(process.env.MINE, 'my own skill'); }", m.args, 'cpSync');
    keepsMine(m, r);
    keeps(r, m.env, 'my notes');
  });

  test.each(['grok', 'muse'])('%s: an update stops when a program keeps saving to the copy it loads', (harness) => {
    const m = installed(harness, harness + '-saves-that-go-on');
    const loaded = readJson(inHome(m, 'state.json')).harnesses[harness].installed_path;
    fs.writeFileSync(path.join(loaded, 'zz-notes.md'), 'my notes');
    m.mine = path.join(loaded, 'config', 'mine.json');
    const stopped = withPatch(m, "if (String(to).includes('/kept-edits/zz-notes')) fs.writeFileSync(process.env.MINE, 'my own skill ' + (globalThis.n = (globalThis.n ?? 0) + 1));", [...m.args, '--json'], 'cpSync');
    expect(jsonError(stopped)?.code, stopped.out).toBe('GSKILLS_PARTIAL_INSTALL');
    expect(fs.readFileSync(m.mine, 'utf8')).toBe('my own skill 5');
    keepsMine(m, install(m.src, [...m.args, '--take-upstream'], m.env));
  });

  const withLinkedSkill = (name) => {
    const m = installed('claude-code', name);
    const linked = path.join(m.root, 'my-skills', 'my-linked');
    fs.mkdirSync(linked, { recursive: true });
    fs.writeFileSync(path.join(linked, 'SKILL.md'), '---\nname: my-linked\ndescription: Use when a made-up linked skill is needed.\n---\n\n# Linked\n');
    const link = gskills(['mine', 'link', path.dirname(linked), '--load', '--json'], m.env);
    expect(link.status, link.out).toBe(0);
    m.mine = inHome(m, ...PLUGIN, 'skills', 'my-linked', 'SKILL.md');
    return m;
  };
  test.each([['before its build ends', '/new/.claude-plugin/marketplace.json'], ['after the first check', '/new/plugins/gsk/.claude-plugin/plugin.json']])('an edit to the copy Claude Code loads of a linked skill, made while an update builds the plugin (%s)', (_, at) => {
    const m = withLinkedSkill('linked-while-built');
    keepsMine(m, withPatch(m, "if (!globalThis.added && String(to).endsWith('" + at + "')) { globalThis.added = true; fs.appendFileSync(process.env.MINE, 'my own skill'); }", m.args));
  });

  test.each(['claude-code', 'grok', 'muse'])('%s: a git repository someone made in a skill of the copy it loads', (harness) => {
    const m = harness === 'claude-code' ? withLinkedSkill('git-in-copy') : installed(harness, harness + '-git-in-copy');
    const skill = harness === 'claude-code' ? path.dirname(m.mine) : path.join(readJson(inHome(m, 'state.json')).harnesses[harness].installed_path, 'skills', 'fixture-plain-helper');
    m.mine = path.join(skill, '.git', 'description');
    fs.mkdirSync(path.dirname(m.mine));
    fs.writeFileSync(m.mine, 'my own skill');
    keepsMine(m, install(m.src, m.args, m.env));
  });

  test('a switch away from Grok keeps what is in the copy gskills built for it', () => {
    const m = installed('grok', 'grok-dropped');
    m.mine = inHome(m, 'plugins', 'grok', 'gsk', 'mine.md');
    fs.writeFileSync(m.mine, 'my own skill');
    keepsMine(m, install(m.src, [...m.args.slice(0, -1), 'codex'], m.env));
  });

  test.each([['grok', '--take-upstream'], ['muse', '--take-upstream-skill']])('%s: an edit newer than the saved one, in the copy it loads, with %s', (harness, flag) => {
    const m = installed(harness, harness + '-newer-edit');
    fs.appendFileSync(inHome(m, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nmy first edit\n');
    expect(install(m.first, m.args, m.env).status).toBe(0);
    m.mine = path.join(readJson(inHome(m, 'state.json')).harnesses[harness].installed_path, 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(m.mine, '\nmy own skill\n');
    keepsMine(m, install(m.src, [...m.args, flag, ...(flag.endsWith('skill') ? ['fixture-plain-helper'] : [])], m.env));
  });

  test.each(['skills', 'config'])('~/.gskills/%s on a disk of its own', (folder) => {
    const m = installed('claude-code', 'own-disk-' + folder);
    fs.appendFileSync(path.join(m.src, 'config', 'models.json'), '\n');
    const inside = (p) => "String(" + p + ").includes('/.gskills/" + folder + "/')";
    const other = 'if (' + inside('from') + ' !== ' + inside('to') + ") { if (method === 'linkSync') fs.rmSync(to); else real(to, from); throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); }";
    const r = withPatch(m, other, m.args, ['renameSync', 'linkSync']);
    expect(r.status, r.out).toBe(0);
    for (const f of ['skills/fixture-plain-helper/SKILL.md', 'config/models.json']) expect(fs.readFileSync(inHome(m, f), 'utf8')).toBe(fs.readFileSync(path.join(m.src, f), 'utf8'));
    expect(fs.readdirSync(inHome(m, folder)).filter((n) => n.includes('.new-'))).toEqual([]);
    expect(gskills(['doctor'], m.env).status).toBe(0);
  });

  const failing = (patches, act) => {
    const real = Object.fromEntries(Object.keys(patches).map((k) => [k, fs[k]]));
    for (const [k, patch] of Object.entries(patches)) fs[k] = (...args) => patch(real[k], ...args);
    try { return act(); } finally { Object.assign(fs, real); }
  };
  test('a folder whose old copy cannot be read after it was replaced', () => {
    const gskills = testDir('swap-unreadable');
    const dest = path.join(gskills, 'a-folder');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'a.md'), 'before');
    let broken = false;
    expect(() => failing({
      renameSync: (real, from, to) => { real(from, to); if (to === dest) { fs.writeFileSync(path.join(path.dirname(from), 'old', 'late.md'), 'my own skill'); broken = true; } },
      readFileSync: (real, f, ...rest) => { if (broken && String(f).includes('/old/')) throw new Error('read failed'); return real(f, ...rest); },
    }, () => swapFolder({ gskills }, dest, digestAt(dest), (to) => fs.mkdirSync(to)))).toThrow('read failed');
    expect(run('grep', ['-rl', 'my own skill', gskills], process.env).stdout).toContain('/kept-edits/');
  });

  const swapping = (name) => {
    const gskills = testDir(name);
    const dest = path.join(gskills, 'skills', 'a-folder');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'a.md'), 'before\n');
    const find = (text) => run('grep', ['-rl', text, gskills], process.env).stdout;
    return { gskills, dest, find, swap: () => swapFolder({ gskills }, dest, digestAt(dest), (to) => { fs.mkdirSync(to); fs.writeFileSync(path.join(to, 'a.md'), 'after\n'); }) };
  };
  test('a save from an open editor while a folder on another disk is replaced', () => {
    const s = swapping('swap-other-disk');
    const open = fs.openSync(path.join(s.dest, 'a.md'), 'a');
    let saved = false;
    const inside = (p) => String(p).startsWith(path.join(s.gskills, 'skills') + '/');
    expect(failing({
      renameSync: (real, from, to) => {
        if (inside(from) !== inside(to)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
        real(from, to);
        if (!saved && (from === s.dest || String(to).endsWith('/old'))) { saved = true; fs.writeSync(open, 'my own skill'); }
      },
    }, s.swap)).toBe(false);
    fs.closeSync(open);
    expect(fs.readFileSync(path.join(s.dest, 'a.md'), 'utf8')).toBe('before\nmy own skill');
    expect(fs.readdirSync(path.join(s.gskills, 'skills'))).toEqual(['a-folder']);
  });

  test.each([[false, true], [true, true], [false, false], [true, false]])('a file saved where the old one was, just before the new one takes its place (on another disk: %s, with hard links: %s)', (otherDisk, links) => {
    const s = swapping('swap-file-' + otherDisk + '-' + links);
    const dest = path.join(s.dest, 'a.md');
    const inside = (p) => String(p).startsWith(s.dest + '/');
    let saved = false;
    const step = (real, from, to, ...rest) => {
      if (otherDisk && real.name !== 'copyFileSync' && inside(from) !== inside(to)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      if (to === dest && !saved) { saved = true; fs.writeFileSync(dest, 'my own skill'); }
      return real(from, to, ...rest);
    };
    const noLinks = () => { throw Object.assign(new Error('no links'), { code: 'ENOTSUP' }); };
    const swap = () => failing({ renameSync: step, copyFileSync: step, linkSync: (real, ...args) => step(links ? real : noLinks, ...args) }, () => swapFolder({ gskills: s.gskills }, dest, digestAt(dest), (to) => fs.writeFileSync(to, 'after')));
    expect(swap()).toBe(false);
    expect(fs.readFileSync(dest, 'utf8')).toBe('my own skill');
    expect(s.find('before')).toContain('/kept-edits/');
    expect(swap()).toBe(true);
    expect(fs.readFileSync(dest, 'utf8')).toBe('after');
    recoverSwaps({ gskills: s.gskills }, undefined, { keepFor: 0 });
    expect(fs.readdirSync(s.dest)).toEqual(['a.md']);
  });

  test('an uninstall clears the old copies at once, also when their time is ahead of the clock', () => {
    const s = swapping('swap-ahead');
    expect(s.swap()).toBe(true);
    const replaced = path.join(s.gskills, 'replaced');
    const soon = new Date(Date.now() + 60_000);
    for (const n of fs.readdirSync(replaced)) fs.utimesSync(path.join(replaced, n, 'from.json'), soon, soon);
    recoverSwaps({ gskills: s.gskills }, undefined, { keepFor: 0 });
    expect(fs.existsSync(replaced)).toBe(false);
  });

  test('two saves while a folder is replaced: one into the old copy, one where it was', () => {
    const s = swapping('swap-two-saves');
    const open = fs.openSync(path.join(s.dest, 'a.md'), 'a');
    let saved = false;
    expect(failing({
      readFileSync: (real, f, ...rest) => {
        const found = real(f, ...rest);
        if (!saved && String(f).endsWith('/old/a.md')) { saved = true; fs.writeSync(open, 'my own skill'); fs.mkdirSync(s.dest); fs.writeFileSync(path.join(s.dest, 'b.md'), 'my second file'); }
        return found;
      },
    }, s.swap)).toBe(false);
    fs.closeSync(open);
    expect(s.find('my own skill')).toContain(path.join(s.dest, 'a.md'));
    expect(s.find('my second file')).toContain(path.join(s.dest, 'b.md'));
  });

  test.each([false, true])('a stop while a folder is replaced (on another disk: %s) is put right, and what someone has next to it stays', (otherDisk) => {
    const s = swapping('swap-stopped-' + otherDisk);
    const parent = path.dirname(s.dest);
    fs.mkdirSync(path.join(parent, '.a-folder.new-1234'));
    fs.writeFileSync(path.join(parent, '.a-folder.new-1234', 'notes.md'), 'my own skill');
    const script = path.join(s.gskills, 'stop.mjs');
    fs.writeFileSync(script, "import fs from 'node:fs';\nimport { digestAt, swapFolder } from " + JSON.stringify(path.join(REPO, 'lib', 'install', 'install-run.mjs')) + ";\nconst [gskills, dest, other] = process.argv.slice(2);\nconst inside = (p) => String(p).startsWith(gskills + '/skills/');\nconst real = fs.renameSync;\nfs.renameSync = (from, to) => {\n  if (other === 'true' && inside(from) !== inside(to)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });\n  if (to === dest) process.kill(process.pid, 'SIGKILL');\n  real(from, to);\n};\nswapFolder({ gskills }, dest, digestAt(dest), (to) => { fs.mkdirSync(to); fs.writeFileSync(to + '/a.md', 'after'); });\n");
    expect(run(bun(), [script, s.gskills, s.dest, String(otherDisk)], process.env).status).toBeNull();
    expect(fs.existsSync(s.dest)).toBe(false);
    recoverSwaps({ gskills: s.gskills });
    expect(fs.readFileSync(path.join(s.dest, 'a.md'), 'utf8')).toBe('before\n');
    expect(fs.readdirSync(parent).sort()).toEqual(['.a-folder.new-1234', 'a-folder']);
    expect(s.find('my own skill')).toContain('notes.md');
    expect(fs.existsSync(path.join(s.gskills, 'swap'))).toBe(false);
  });

  // Kills the program right after it deleted SKILL.md in the folder that matches
  // STOP_IN, or moved it out of there, whatever order the disk lists the files in.
  // With NO_MOVE, a folder that matches that can't be moved.
  const stopInDelete = (dir) => {
    const file = path.join(dir, 'stop-in-delete.mjs');
    fs.writeFileSync(file, `import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const { rmSync, renameSync } = fs;
const [stopIn, noMove] = [process.env.STOP_IN, process.env.NO_MOVE].map((r) => r && new RegExp(r));
fs.rmSync = (p, ...rest) => {
  const at = String(p);
  const [whole, part] = [stopIn.test(at), stopIn.test(path.dirname(at))];
  if (!(whole || (part && path.basename(at) === 'SKILL.md')) || !fs.lstatSync(at, { throwIfNoEntry: false })) return rmSync(p, ...rest);
  rmSync(whole ? path.join(at, 'SKILL.md') : at, { force: true });
  process.kill(process.pid, 'SIGKILL');
};
fs.renameSync = (from, to) => {
  if (noMove && (noMove.test(String(from)) || (noMove.test(String(to)) && path.dirname(String(from)) !== path.dirname(String(to))))) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
  renameSync(from, to);
  if (noMove && path.basename(String(from)) === 'SKILL.md' && stopIn.test(path.dirname(String(from)))) process.kill(process.pid, 'SIGKILL');
};
syncBuiltinESMExports();
`);
    return file;
  };
  const stopped = (dir, args, env) => {
    const r = run(bun(), ['--preload', stopInDelete(dir), ...args], { ...process.env, ...env });
    expect(r.status, r.out).toBeNull();
  };
  const whole = { 'SKILL.md': 'before\n', 'notes.md': 'my notes\n', 'scripts/run.sh': 'run\n' };
  const write = (dir, files) => { for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); } };
  const read = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).map((p) => [path.relative(dir, p), fs.readFileSync(p, 'utf8')]).sort());
  const skillToSwap = (name) => {
    const gskills = testDir(name);
    const dest = path.join(gskills, 'skills', 'a-skill');
    write(dest, whole);
    const script = path.join(gskills, 'swap.mjs');
    fs.writeFileSync(script, 'import { digestAt, swapFolder } from ' + JSON.stringify(path.join(REPO, 'lib', 'install', 'install-run.mjs')) + ";\nimport { atomicReplaceSlot } from " + JSON.stringify(path.join(REPO, 'lib', 'install', 'folder-host.mjs')) + ';\nconst [gskills, dest] = process.argv.slice(2);\n' + 'DO\n');
    return { gskills, dest, stop: (act, env) => { fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace('DO', act)); stopped(gskills, [script, gskills, dest], env); } };
  };

  test.each([
    ['nothing else happens', {}, whole, null],
    ['someone saves a new file there', { 'mine.md': 'my own skill\n' }, { ...whole, 'mine.md': 'my own skill\n' }, null],
    ['someone saves the deleted file again', { 'SKILL.md': 'my own skill\n' }, { ...whole, 'SKILL.md': 'my own skill\n' }, { 'SKILL.md': whole['SKILL.md'] }],
  ])('a stop while a folder that cannot be moved is deleted, and %s', (_, saved, after, replaced) => {
    const s = skillToSwap('stopped-delete');
    s.stop("swapFolder({ gskills }, dest, digestAt(dest), (to) => { fs.mkdirSync(to); fs.writeFileSync(to + '/SKILL.md', 'after'); });\nimport fs from 'node:fs';", { STOP_IN: '/skills/a-skill$', NO_MOVE: '/skills/a-skill$' });
    expect(fs.existsSync(path.join(s.dest, 'SKILL.md'))).toBe(false);
    write(s.dest, saved);
    const lines = [];
    recoverSwaps({ gskills: s.gskills }, (l) => lines.push(l));
    expect(read(s.dest)).toEqual(after);
    expect(fs.readdirSync(path.dirname(s.dest))).toEqual(['a-skill']);
    expect(fs.existsSync(path.join(s.gskills, 'swap'))).toBe(false);
    if (replaced) expect(read(lines.join().split(COPY)[1].replace(/\.$/, ''))).toEqual(replaced);
    else expect(lines).toEqual([]);
  });

  test('a stop while the old copy of a skill that is taken away is deleted never puts part of it back', () => {
    const s = skillToSwap('stopped-removal');
    s.stop("import { recoverSwaps } from " + JSON.stringify(path.join(REPO, 'lib', 'install', 'install-run.mjs')) + ";\nswapFolder({ gskills }, dest, digestAt(dest));\nrecoverSwaps({ gskills }, undefined, { keepFor: 0 });", { STOP_IN: '/replaced/[^/]+/old$' });
    recoverSwaps({ gskills: s.gskills });
    expect(fs.existsSync(s.dest)).toBe(false);
    expect(fs.existsSync(path.join(s.gskills, 'replaced'))).toBe(false);
    expect(fs.existsSync(path.join(s.gskills, 'kept-edits'))).toBe(false);
    expect(fs.existsSync(path.join(s.gskills, 'swap'))).toBe(false);
  });

  test('a stop while a workflow that cannot be moved is replaced leaves all of the old one', () => {
    const s = skillToSwap('stopped-slot');
    s.stop("const file = (t) => ({ content: Buffer.from(t), mode: 0o644 });\natomicReplaceSlot(dest, { 'SKILL.md': file('after'), 'new.md': file('new') }, { rootAbs: gskills + '/skills', rootReal: gskills + '/skills', fallbackStageParent: gskills });", { STOP_IN: '/skills/a-skill$', NO_MOVE: '/skills/a-skill$' });
    recoverSwaps({ gskills: s.gskills });
    expect(read(s.dest)).toEqual(whole);
  });

  test.each([
    [false, { 'draft.md': 'my draft\n' }],
    [true, { 'draft.md': 'my draft\n' }],
    [false, { 'SKILL.md': 'my own skill\n', 'notes.md': 'my own notes\n' }],
    [true, { 'SKILL.md': 'my own skill\n', 'notes.md': 'my own notes\n' }],
  ])('files saved where a folder was, after a stop just before the new one takes its place (on another disk: %s, saved: %j)', (otherDisk, saved) => {
    const s = skillToSwap('stopped-before-new');
    const slot = "const file = { content: Buffer.from('after'), mode: 0o644 };\nimport { inventoryDigest, inspectFolderInventory } from " + JSON.stringify(path.join(REPO, 'lib', 'install', 'folder-host.mjs')) + ";\nimport fs from 'node:fs';\nconst rename = fs.renameSync;\nfs.renameSync = (from, to) => { if (to === dest && fs.existsSync(gskills + '/swap')) process.kill(process.pid, 'SIGKILL'); rename(from, to); };\n";
    s.stop(slot + "atomicReplaceSlot(dest, { 'SKILL.md': file, 'notes.md': file }, { rootAbs: gskills + '/skills', rootReal: gskills + '/skills', fallbackStageParent: gskills, expectedBeforeDigest: inventoryDigest(inspectFolderInventory(dest)) });", { STOP_IN: '^nothing$', NO_MOVE: otherDisk ? '/(swap|\\.gskills-stage-).*/(old|prev|next|new)$' : '/skills/a-skill$' });
    write(s.dest, saved);
    recoverSwaps({ gskills: s.gskills });
    expect(read(s.dest)).toEqual({ ...whole, ...saved });
    expect(fs.readdirSync(path.dirname(s.dest))).toEqual(['a-skill']);
  });

  test.each([false, true])('a file saved just before the new folder takes its place on another disk (then stopped: %s)', (stop) => {
    const s = skillToSwap('saved-before-new');
    const act = `import fs from 'node:fs';
const { renameSync, rmSync } = fs;
const inside = (p) => String(p).startsWith(gskills + '/skills/');
let failed = false;
fs.renameSync = (from, to) => {
  if (inside(from) !== inside(to)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
  if (to === dest) { fs.mkdirSync(dest); fs.writeFileSync(dest + '/draft.md', 'my draft\\n'); failed = true; }
  renameSync(from, to);
};
fs.rmSync = (p, ...rest) => { rmSync(p, ...rest); if (process.env.STOP && failed && String(p).includes('/.a-skill.new-')) process.kill(process.pid, 'SIGKILL'); };
const file = (t) => ({ content: Buffer.from(t), mode: 0o644 });
atomicReplaceSlot(dest, { 'SKILL.md': file('after'), 'other.md': file('after') }, { rootAbs: gskills + '/skills', rootReal: gskills + '/skills', fallbackStageParent: gskills });`;
    const script = path.join(s.gskills, 'swap.mjs');
    fs.writeFileSync(script, fs.readFileSync(script, 'utf8').replace('DO', () => act));
    const r = run(bun(), [script, s.gskills, s.dest], { ...process.env, ...(stop ? { STOP: '1' } : {}) });
    expect(r.status, r.out).toBe(stop ? null : 0);
    recoverSwaps({ gskills: s.gskills });
    expect(read(s.dest)).toEqual({ ...whole, 'draft.md': 'my draft\n' });
    expect(fs.readdirSync(path.dirname(s.dest))).toEqual(['a-skill']);
  });

  test('a file saved while a stopped delete is undone is not replaced by the link that was there', () => {
    const s = skillToSwap('stopped-link');
    fs.renameSync(path.join(s.dest, 'SKILL.md'), path.join(s.dest, 'text.md'));
    fs.symlinkSync('text.md', path.join(s.dest, 'SKILL.md'));
    s.stop('swapFolder({ gskills }, dest, digestAt(dest));', { STOP_IN: '/skills/a-skill$', NO_MOVE: '/skills/a-skill$' });
    const file = path.join(s.dest, 'SKILL.md');
    expect(fs.lstatSync(file, { throwIfNoEntry: false })).toBeFalsy();
    failing({ symlinkSync: (real, to, p) => { fs.writeFileSync(file, 'my own skill'); return real(to, p); } }, () => recoverSwaps({ gskills: s.gskills }));
    expect(fs.readFileSync(file, 'utf8')).toBe('my own skill');
    expect(fs.existsSync(path.join(s.dest, 'text.md'))).toBe(true);
  });

  test.each(['draft.md', 'notes.md'])('%s, saved just before a workflow that cannot be moved is replaced, stays', (name) => {
    const s = skillToSwap('saved-before-delete');
    const file = (text) => ({ content: Buffer.from(text), mode: 0o644 });
    const real = { renameSync: fs.renameSync, rmSync: fs.rmSync, writeFileSync: fs.writeFileSync };
    let saved = false;
    const save = (p) => { if (!saved && String(p).startsWith(s.dest) && path.basename(String(p)) !== name) { Object.assign(fs, { rmSync: real.rmSync, writeFileSync: real.writeFileSync }); saved = true; write(s.dest, { [name]: 'my own notes\n' }); } };
    fs.renameSync = (from, to) => { if (from === s.dest) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); if (String(from).startsWith(s.dest + '/')) save(from); return real.renameSync(from, to); };
    fs.rmSync = (p, o) => { save(p); return real.rmSync(p, o); };
    fs.writeFileSync = (p, ...rest) => { save(p); return real.writeFileSync(p, ...rest); };
    const skills = path.dirname(s.dest);
    try {
      atomicReplaceSlot(s.dest, { 'SKILL.md': file('after'), 'other.md': file('new') }, { rootAbs: skills, rootReal: fs.realpathSync(skills), fallbackStageParent: s.gskills, expectedBeforeDigest: inventoryDigest(inspectFolderInventory(s.dest)) });
    } finally { Object.assign(fs, real); }
    expect(read(s.dest)[name]).toBe('my own notes\n');
    expect(fs.existsSync(path.join(s.dest, 'SKILL.md'))).toBe(true);
  });

  test('an update killed while it deletes a skill that cannot be moved finishes when it is run again', () => {
    const m = installed('codex', 'killed-in-delete');
    const [skill, other] = ['fixture-plain-helper', 'fixture-save-learnings'].map((n) => inHome(m, 'skills', n));
    const src = source(m.root, 'skills-v2');
    fs.appendFileSync(path.join(src, 'skills', path.basename(skill), 'SKILL.md'), '\nThe new release.\n');
    stopped(m.root, [path.join(src, 'install.mjs'), ...m.args], { ...m.env, STOP_IN: '/skills/fixture-plain-helper$', NO_MOVE: '/\\.gskills/skills/[^/.][^/]*$' });
    expect(fs.existsSync(path.join(skill, 'SKILL.md'))).toBe(false);
    const again = install(src, m.args, m.env);
    expect(again.status, again.out).toBe(0);
    expect(fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8')).toBe(fs.readFileSync(path.join(src, 'skills', path.basename(skill), 'SKILL.md'), 'utf8'));
    expect(fs.existsSync(path.join(other, 'SKILL.md'))).toBe(true);
    const doctor = gskills(['doctor'], m.env);
    expect(doctor.status, doctor.out).toBe(0);
    expect(doctor.out).toContain(' 0 kept with your edits');
  });

  test('a skill of gskills without its SKILL.md is not an edit: doctor says so, and the next install puts it back', () => {
    const m = installed('codex', 'no-skill-md');
    const skill = inHome(m, 'skills', 'fixture-plain-helper');
    fs.appendFileSync(path.join(skill, 'SKILL.md'), '\nmy change\n');
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    expect(install(m.src, m.args, m.env).status).toBe(0);
    fs.rmSync(path.join(skill, 'SKILL.md'));
    fs.writeFileSync(path.join(skill, 'mine.md'), 'my own notes\n');
    const doctor = gskills(['doctor'], m.env);
    expect(doctor.status, doctor.out).toBe(1);
    expect(doctor.out).toContain('fixture-plain-helper: missing');
    const again = install(m.src, m.args, m.env);
    expect(again.status, again.out).toBe(0);
    keeps(again, m.env, 'my own notes', null);
    expect(fs.existsSync(path.join(skill, 'SKILL.md'))).toBe(true);
    expect(gskills(['doctor'], m.env).status).toBe(0);
  });

  test('a new file next to a deleted SKILL.md in the copy Claude Code loads stays, in a skill whose edits are saved', () => {
    const m = installed('claude-code', 'loaded-no-skill-md');
    const loaded = inHome(m, ...PLUGIN, 'skills', 'fixture-plain-helper');
    fs.appendFileSync(path.join(loaded, 'SKILL.md'), '\nmy change\n');
    expect(gskills(['mine', 'save'], m.env).status).toBe(0);
    expect(install(m.src, m.args, m.env).status).toBe(0);
    fs.rmSync(path.join(loaded, 'SKILL.md'));
    fs.writeFileSync(path.join(loaded, 'mine.md'), 'my own notes\n');
    keeps(install(m.src, m.args, m.env), m.env, 'my own notes', path.join(loaded, 'mine.md'));
  });

  test.each([true, false])('a skill edited in the copy Claude Code loads, whose SKILL.md is then deleted there, gets it back with the edit (an install in between: %s)', (between) => {
    const m = installed('claude-code', 'loaded-lost-skill-md');
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    const loaded = inHome(m, ...PLUGIN, 'skills', 'fixture-plain-helper');
    fs.appendFileSync(path.join(loaded, between ? 'SKILL.md' : 'mine.md'), '\nmy change\n');
    if (between) expect(install(m.src, m.args, m.env).status).toBe(0);
    fs.rmSync(path.join(loaded, 'SKILL.md'));
    fs.writeFileSync(path.join(loaded, 'later.md'), 'my later notes\n');
    const again = install(m.src, m.args, m.env);
    expect(again.status, again.out).toBe(0);
    for (const dir of [loaded, inHome(m, 'skills', 'fixture-plain-helper')]) {
      const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      expect(text).toContain('fixture-plain-helper');
      if (between) expect(text).toContain('my change');
    }
    keeps(again, m.env, 'my change', path.join(loaded, 'SKILL.md'));
    keeps(again, m.env, 'my later notes', null);
    const doctor = gskills(['doctor'], m.env);
    expect(doctor.status, doctor.out).toBe(0);
  });

  test('a workspace folder that can neither be replaced nor put back is kept, and the error says where', () => {
    const root = fs.realpathSync(testDir('slot-stuck'));
    const [dest, parent] = [path.join(root, 'ws', 'slot'), path.join(root, 'home')];
    for (const d of [dest, parent]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(dest, 'SKILL.md'), 'my own skill');
    let error;
    failing({ renameSync: (real, from, to) => { if (to === dest) throw Object.assign(new Error('no room'), { code: 'ENOSPC' }); real(from, to); } }, () => {
      try { atomicReplaceSlot(dest, { 'SKILL.md': Buffer.from('new') }, { rootAbs: path.join(root, 'ws'), rootReal: path.join(root, 'ws'), stageParents: [parent] }); } catch (e) { error = e; }
    });
    const at = error.message.match(/It is in (\S+)\.$/)[1];
    expect(fs.readFileSync(path.join(at, 'SKILL.md'), 'utf8')).toBe('my own skill');
  });
});
