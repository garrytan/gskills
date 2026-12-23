import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
const holding = (env, text) => run('grep', ['-rlF', text, env.HOME], env).stdout.split('\n').filter((f) => f && !f.endsWith('install-journal.json'));
const named = (r, copy) => r.out.split('\n').some((l) => l.startsWith('Kept a copy of ') && copy.startsWith(l.split(': ').at(-1) + '/'));
const keptFolders = (env) => fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));

function stoppedUpdate(name, step, at, args = []) {
  const dir = testDir(name);
  const env = makeEnv(dir);
  expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
  expect(install(makeSource(dir, 'skills-v1'), ['--yes', '--harness', BOTH], env).status).toBe(0);
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  const home = path.join(env.HOME, '.gskills');
  const loaded = path.join(home, 'claude-marketplace', 'plugins', 'gsk', 'skills');
  const [edited, other] = V1.filter((n) => fs.existsSync(path.join(loaded, n, 'SKILL.md')));
  if (args.length) fs.appendFileSync(path.join(home, 'skills', edited, 'SKILL.md'), '\nmy change before the update\n');
  const src = makeSource(dir, 'skills-v2');
  interrupted(src, ['--yes', '--harness', BOTH, ...args.map((a) => a.replace('EDITED', edited))], env, step, at);
  return { env, src, home, loaded, edited, other };
}

describe('what the user changed after an update was killed is never lost', () => {
  test.each([
    ['skills', 'touch', 'rolled back'], ['skills', 'touch', 'finished, then rolled back'],
    ['claude-hooks', 'start', 'rolled back'], ['claude-hooks', 'start', 'finished, then rolled back'],
    ['codex-hooks', 'start', 'finished, then rolled back'],
  ])('killed in %s (at %s), %s', (step, at, then) => {
    const { env, src, home, loaded, edited, other } = stoppedUpdate('rollback-edits-' + step, step, at);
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
    if (then.startsWith('finished')) {
      const resumed = install(src, ['--resume', ...(step === 'skills' ? ['--keep-mine'] : [])], env);
      expect(resumed.status, resumed.out).toBe(0);
      for (const what of Object.keys(files)) expect(holding(env, mark(what)), what + ' after the update was finished').not.toEqual([]);
    }
    let back = gskills(['rollback'], env);
    if (back.status !== 0) back = gskills(['rollback', '--force'], env);
    expect(back.status, back.out).toBe(0);
    for (const [what, f] of Object.entries(files)) {
      const left = holding(env, mark(what));
      expect(left, what + ' after the rollback').not.toEqual([]);
      if (!left.includes(f)) expect(left.some((copy) => back.out.includes(copy) || named(back, copy)), what + ' is named: ' + back.out).toBe(true);
    }
  });

  test('a skill edited after the kill survives finishing an update started with --take-upstream-skill', () => {
    const { env, src, home, edited } = stoppedUpdate('rollback-edits-take', 'skills', 'touch', ['--take-upstream-skill', 'EDITED']);
    fs.appendFileSync(path.join(home, 'skills', edited, 'SKILL.md'), '\nmy change after the kill\n');
    const resumed = install(src, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(holding(env, 'my change after the kill')).not.toEqual([]);
  });

  test('without room for the copies, nothing is changed', () => {
    const { env, src, home, edited } = stoppedUpdate('rollback-edits-full', 'claude-hooks', 'start');
    const file = path.join(home, 'skills', edited, 'SKILL.md');
    fs.appendFileSync(file, '\nmy change after the kill\n');
    fs.chmodSync(env.HOME, 0o500);
    const stopped = [gskills(['rollback', '--json'], env), gskills(['rollback', '--force', '--json'], env), install(src, ['--resume', '--json'], env)];
    fs.chmodSync(env.HOME, 0o700);
    expect(stopped.map((r) => jsonError(r)?.code)).toEqual(['GSKILLS_ROLLBACK_BLOCKED', 'GSKILLS_ROLLBACK_BLOCKED', 'GSKILLS_PARTIAL_INSTALL']);
    expect(fs.readFileSync(file, 'utf8')).toContain('my change after the kill');
  });

  test('without any change by the user, no skill is copied', () => {
    const { env } = stoppedUpdate('rollback-edits-none', 'claude-hooks', 'start');
    expect(gskills(['rollback'], env).status).toBe(0);
    for (const d of keptFolders(env)) expect(run('find', [path.join(env.HOME, d), '-path', '*/skills/*', '-type', 'f'], env).stdout).toBe('');
  });
});

describe('edited before or during a rollback', () => {
  const file = { 'claude-code': '.claude/settings.json', gemini: '.gemini/settings.json' };
  const patched = "import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst real = fs.METHOD;\nfs.METHOD = (from, to, ...rest) => { const result = real(from, to, ...rest); AFTER; return result; };\nsyncBuiltinESMExports();\n";
  const withPatch = (m, after, args, method = 'renameSync') => {
    const preload = path.join(path.dirname(m.src), 'patch.mjs');
    fs.writeFileSync(preload, patched.replaceAll('METHOD', method).replace('AFTER', after));
    return run(whichReal('node'), ['--import', pathToFileURL(preload).href, path.join(m.src, 'install.mjs'), ...args], { ...m.env, SETTINGS: m.settings, MINE: m.mine });
  };
  const source = (root, fixture) => {
    const src = makeSource(root, fixture);
    fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((n) => [n, { brain_mode: 'none' }])) }));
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
  const namedSetting = (env, r) => holding(env, 'my own setting').filter((f) => r.out.includes(f));

  test.each(Object.keys(file))('%s: edited after the install was killed at its first settings write, then finished', (harness) => {
    const m = setup(harness, 'settings-crash-' + harness);
    const killed = withPatch(m, "if (String(to).endsWith(process.env.SETTINGS.slice(-20))) process.kill(process.pid, 'SIGKILL')", m.args);
    expect(killed.status, killed.out).toBeNull();
    edit(m.settings);
    const resumed = install(m.src, ['--resume'], m.env);
    expect(resumed.status, resumed.out).toBe(0);
    const back = install(m.src, ['--rollback', '--json'], m.env);
    expect(back.status, back.out).toBe(0);
    expect(namedSetting(m.env, back), back.out).not.toEqual([]);
  });

  test.each(Object.keys(file))('%s: edited after a finished install, then rolled back with --force', (harness) => {
    const m = setup(harness, 'settings-force-' + harness);
    const done = install(m.src, m.args, m.env);
    expect(done.status, done.out).toBe(0);
    edit(m.settings);
    const back = install(m.src, ['--rollback', '--force'], m.env);
    expect(back.status, back.out).toBe(0);
    expect(namedSetting(m.env, back), back.out).not.toEqual([]);
  });

  test.each(Object.keys(file))('%s: edited while the rollback runs', (harness) => {
    const m = setup(harness, 'settings-during-' + harness);
    const done = install(m.src, m.args, m.env);
    expect(done.status, done.out).toBe(0);
    const back = withPatch(m, "if (String(to).endsWith('install-journal.json') && !globalThis.edited && JSON.parse(fs.readFileSync(to, 'utf8')).rollback_phase) { globalThis.edited = true; const f = process.env.SETTINGS; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), description: 'my own setting' }, null, 2) + '\\n'); }", ['--rollback']);
    expect(back.status, back.out).toBe(0);
    if (!fs.readFileSync(m.settings, 'utf8').includes('my own setting')) expect(namedSetting(m.env, back), back.out).not.toEqual([]);
  });

  const ADD = "globalThis.added = true; fs.mkdirSync(process.env.MINE.replace('SKILL.md', ''), { recursive: true }); fs.writeFileSync(process.env.MINE, 'my own skill')";
  const keepsMine = (m, back) => {
    expect(back.status, back.out).toBe(0);
    const left = holding(m.env, 'my own skill');
    expect(left, back.out).not.toEqual([]);
    expect(left.some((f) => f === m.mine || named(back, f)), back.out).toBe(true);
  };

  const atStep = (step, act) => "if (!globalThis.added && String(to).endsWith('install-journal.json') && JSON.parse(fs.readFileSync(to, 'utf8')).current_step === '" + step + "') { " + act + ' }';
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
    const done = withPatch(m, atStep('guard', ADD + "; const f = process.env.SETTINGS; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), description: 'my own setting' })); fs.appendFileSync(f.replace('settings.json', 'CLAUDE.md'), 'my own instruction'); fs.writeFileSync(process.env.HOME + '/.gskills/config/mine.json', '\"my own model\"')"), which === 'an install' ? m.args : ['--resume']);
    expect(done.status, done.out).toBe(0);
    expect(fs.existsSync(m.mine)).toBe(true);
    let back = install(m.src, ['--rollback'], m.env);
    if (back.status !== 0) back = install(m.src, ['--rollback', '--force'], m.env);
    keepsMine(m, back);
    for (const mine of ['my own setting', 'my own instruction', 'my own model']) expect(holding(m.env, mine).some((f) => path.dirname(f) === path.dirname(m.settings) || back.out.includes(f)), mine + ': ' + back.out).toBe(true);
  });

  const LOADED = ['.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills'];
  test('an edited skill that finishing the update sets aside, with an old copies folder that links to the skills', () => {
    const m = setup('codex', 'set-aside');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.src = source(m.root, 'skills-v2');
    const other = path.join(m.env.HOME, '.agents', 'skills', 'fixture-plain-helper');
    fs.cpSync(path.join(m.env.HOME, '.gskills', 'skills', 'fixture-plain-helper'), other, { recursive: true });
    fs.appendFileSync(path.join(other, 'SKILL.md'), 'a skill of the same name');
    fs.symlinkSync('skills', path.join(m.env.HOME, '.gskills', 'kept-edits'));
    const killed = withPatch(m, "if (String(to).endsWith('install-journal.json')) { const j = JSON.parse(fs.readFileSync(to, 'utf8')); if (j.current_step === 'skills' && j.touched.some((t) => t.path.endsWith('/.gskills/skills'))) process.kill(process.pid, 'SIGKILL'); }", m.args);
    expect(killed.status, killed.out).toBeNull();
    m.mine = path.join(m.env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md');
    fs.appendFileSync(m.mine, 'my own skill');
    const resumed = install(m.src, ['--resume'], m.env);
    expect(resumed.status, resumed.out).toBe(0);
    const back = install(m.src, ['--rollback', '--force'], m.env);
    expect(back.status, back.out).toBe(0);
    expect(holding(m.env, 'my own skill'), resumed.out + back.out).not.toEqual([]);
  });

  test('different edits to both copies of a skill: the one gskills offers to replace is copied first', () => {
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
    const resumed = install(m.src, ['--resume'], m.env);
    expect(resumed.status, resumed.out).not.toBe(0);
    expect(holding(m.env, 'my own skill').filter((f) => f !== m.mine), resumed.out).not.toEqual([]);
  });

  test('a skill added after a kill in the first build of the copy Claude Code loads', () => {
    const m = setup('claude-code', 'first-build');
    const killed = withPatch(m, "if (String(to).endsWith('/gsk/.claude-plugin/plugin.json')) process.kill(process.pid, 'SIGKILL')", m.args);
    expect(killed.status, killed.out).toBeNull();
    m.mine = path.join(m.env.HOME, ...LOADED, 'my-own', 'SKILL.md');
    fs.mkdirSync(path.dirname(m.mine), { recursive: true });
    fs.writeFileSync(m.mine, 'my own skill');
    keepsMine(m, install(m.src, ['--resume'], m.env));
  });

  test('two edits to one skill, each after another kill, both survive a rollback', () => {
    const m = setup('claude-code', 'two-kills');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.src = source(m.root, 'skills-v2');
    fs.mkdirSync(path.dirname(m.mine));
    for (const [step, args, text] of [['claude-hooks', m.args, 'my first edit'], ['verify', ['--resume'], 'my second edit']]) {
      const killed = withPatch(m, atStep(step, "process.kill(process.pid, 'SIGKILL')"), args);
      expect(killed.status, killed.out).toBeNull();
      fs.writeFileSync(m.mine, text);
    }
    const done = install(m.src, ['--resume'], m.env);
    expect(done.status, done.out).toBe(0);
    const back = install(m.src, ['--rollback', '--force'], m.env);
    expect(back.status, back.out).toBe(0);
    for (const text of ['my first edit', 'my second edit']) expect(holding(m.env, text), text + ': ' + back.out).not.toEqual([]);
  });

  const updated = (harness, name) => {
    const m = setup(harness, name);
    for (const src of [m.src, source(m.root, 'skills-v2')]) {
      const done = install(src, m.args, m.env);
      expect(done.status, done.out).toBe(0);
      m.src = src;
    }
    return m;
  };

  test('a finished update without any change leaves no copies when rolled back', () => {
    const m = updated('claude-code', 'nothing-changed');
    const back = install(m.src, ['--rollback'], m.env);
    expect(back.status, back.out).toBe(0);
    expect(keptFolders(m.env)).toEqual([]);
  });

  test('a skill of many files is one entry in the list of copies', () => {
    const m = updated('claude-code', 'many-files');
    fs.mkdirSync(path.join(path.dirname(m.mine), 'node_modules'), { recursive: true });
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(path.dirname(m.mine), 'node_modules', i + '.js'), 'my file ' + i);
    const back = install(m.src, ['--rollback', '--force', '--json'], m.env);
    expect(back.status, back.out).toBe(0);
    const { kept } = JSON.parse(back.stdout);
    expect(kept.map((k) => k.path)).toEqual([path.dirname(m.mine)]);
    expect(fs.readdirSync(path.join(kept[0].copy, 'node_modules')).length).toBe(200);
  });

  test('a skill added while the rollback reads the backup', () => {
    const m = updated('claude-code', 'skill-during-restore');
    keepsMine(m, withPatch(m, "if (String(to).includes('.gskills-restore-') && String(to).endsWith('/skills')) { " + ADD + ' }', ['--rollback'], 'cpSync'));
  });

  test('a skill added to the copy Grok loads while the rollback runs', () => {
    const m = updated('grok', 'grok-during-rollback');
    m.mine = path.join(readJson(path.join(m.env.HOME, '.gskills', 'state.json')).harnesses.grok.installed_path, 'skills', 'my-own', 'SKILL.md');
    keepsMine(m, withPatch(m, "if (!globalThis.added && String(to).endsWith('install-journal.json') && JSON.parse(fs.readFileSync(to, 'utf8')).rollback_phase) { " + ADD + ' }', ['--rollback']));
  });

  test('a skill edited while an update replaces the skills', () => {
    const m = setup('claude-code', 'skill-during-update');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.mine = path.join(m.env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md');
    const done = withPatch({ ...m, src: source(m.root, 'skills-v2') }, "if (!globalThis.added && String(to).startsWith(process.env.HOME + '/.gskills/lib')) { globalThis.added = true; fs.appendFileSync(process.env.MINE, 'my own skill'); }", m.args, 'cpSync');
    keepsMine(m, done);
    keepsMine(m, install(m.src, ['--rollback'], m.env));
  });

  test('a skill added to the copy Muse loads while the rollback puts back Grok', () => {
    const m = updated('grok,muse', 'muse-during-rollback');
    m.mine = path.join(readJson(path.join(m.env.HOME, '.gskills', 'state.json')).harnesses.muse.installed_path, 'skills', 'my-own', 'SKILL.md');
    const back = withPatch(m, "if (!globalThis.added && String(to).endsWith('install-journal.json') && Object.values(JSON.parse(fs.readFileSync(to, 'utf8')).plugin_hosts).some((h) => h.rollback_stage_path)) { " + ADD + ' }', ['--rollback']);
    keepsMine(m, back);
  });

  test('a skill added to the copy Grok loads while the rollback checks Grok', () => {
    const m = updated('grok', 'grok-during-check');
    m.mine = path.join(readJson(path.join(m.env.HOME, '.gskills', 'state.json')).harnesses.grok.installed_path, 'skills', 'my-own', 'SKILL.md');
    keepsMine(m, install(m.src, ['--rollback'], { ...m.env, MINE: m.mine, EDIT_AT: '--version' }));
  });

  test.each([
    ['a skill saved to the copy Claude Code loads while an update rebuilds it', 'renameSync', "String(from).endsWith('/claude-marketplace')"],
    ['a skill saved there after the update removed that copy', 'renameSync', "String(to).endsWith('/marketplace.json')"],
    ['a file saved by a program that has the replaced folder open', 'readFileSync', "String(from).includes('.gskills-old-') && new Error().stack.includes('sameFile')"],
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
  const keepsText = (m, r, text) => {
    expect(r.status, r.out).toBe(0);
    const left = holding(m.env, text);
    expect(left.some((f) => f === m.settings || r.out.includes(f)), r.out).toBe(true);
  };

  test('a Hermes hook setting changed while the rollback runs', () => {
    const m = hermes('hermes-during-rollback');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(fs.readFileSync(m.settings, 'utf8')).toContain('timeout: 10');
    keepsText(m, withPatch(m, "if (!globalThis.edited && String(to).endsWith('install-journal.json') && JSON.parse(fs.readFileSync(to, 'utf8')).rollback_phase) { globalThis.edited = true; const f = process.env.SETTINGS; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('timeout: 10', 'timeout: 77')); }", ['--rollback']), 'timeout: 77');
  });

  test('Hermes settings in a custom home, edited after a kill and then finished with --resume', () => {
    const m = hermes('hermes-custom-home');
    const killed = withPatch(m, "if (String(to) === process.env.SETTINGS) process.kill(process.pid, 'SIGKILL')", m.args);
    expect(killed.status, killed.out).toBeNull();
    fs.writeFileSync(m.settings, fs.readFileSync(m.settings, 'utf8').replace('timeout: 10', 'timeout: 77') + '\n# my own note\n');
    const resumed = install(m.src, ['--resume'], m.env);
    keepsText(m, resumed, 'timeout: 77');
    keepsText(m, resumed, '# my own note');
  });

  test('Claude Code settings in a custom folder, rolled back with --force without naming that folder', () => {
    const m = setup('claude-code', 'custom-claude-folder');
    m.settings = path.join(m.env.HOME, 'my-claude', 'settings.json');
    fs.mkdirSync(path.dirname(m.settings));
    fs.writeFileSync(m.settings, '{ "theme": "dark" }\n');
    const first = install(m.src, m.args, { ...m.env, CLAUDE_CONFIG_DIR: path.dirname(m.settings) });
    expect(first.status, first.out).toBe(0);
    edit(m.settings);
    keepsText(m, install(m.src, ['--rollback', '--force'], m.env), 'my own setting');
  });

  test.each([['gemini', []], ['muse', ['--resolver-only']]])('%s: a very large number saved while the rollback runs', (harness, more) => {
    const m = setup(harness, 'large-number-' + harness);
    if (harness === 'muse') m.settings = path.join(m.env.XDG_CONFIG_HOME ?? path.join(m.env.HOME, '.config'), 'muse', 'settings.json');
    fs.mkdirSync(path.dirname(m.settings), { recursive: true });
    fs.writeFileSync(m.settings, '{ "mine": 1 }\n');
    const first = install(m.src, [...m.args, ...more], m.env);
    expect(first.status, first.out).toBe(0);
    keepsText(m, withPatch(m, "if (!globalThis.edited && String(to).endsWith('install-journal.json') && JSON.parse(fs.readFileSync(to, 'utf8')).rollback_phase) { globalThis.edited = true; const f = process.env.SETTINGS; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/\"mine\": 1/, '\"mine\": 12345678901234567891')); }", ['--rollback']), '12345678901234567891');
  });

  test('Claude Code settings saved just before the rollback replaces them', () => {
    const m = setup('claude-code', 'settings-at-replacement');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    keepsText(m, withPatch(m, "if (String(to).includes('.gskills-restore-') && String(to).endsWith('/settings.json')) { const f = process.env.SETTINGS; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), description: 'my own setting' })); }", ['--rollback'], 'cpSync'), 'my own setting');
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
    const resumed = install(src, ['--resume'], m.env);
    expect(resumed.status, resumed.out).toBe(0);
    keepsMine(m, resumed);
  });

  test('an update and its rollback work where folders cannot be moved, as in a container', () => {
    const m = setup('claude-code', 'folders-that-stay');
    const first = install(m.src, m.args, m.env);
    expect(first.status, first.out).toBe(0);
    expect(gskills(['mine', 'autosave', 'off'], m.env).status).toBe(0);
    m.src = source(m.root, 'skills-v2');
    const fixed = "if (String(to).includes('.gskills-old-')) { real(to, from); throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); } ";
    const done = withPatch(m, fixed + atStep('guard', ADD), m.args);
    expect(done.status, done.out).toBe(0);
    expect(fs.existsSync(m.mine)).toBe(true);
    keepsMine(m, withPatch(m, fixed, ['--rollback']));
    expect(fs.existsSync(m.mine)).toBe(false);
  });
});
