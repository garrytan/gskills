import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { bun, gskills, install, makeEnv, makeSource, readJson, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const NAME = 'fixture-plain-helper';
const read = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).map((p) => [path.relative(dir, p), fs.readFileSync(p, 'utf8')]).sort());

// Counts what a command does to the skill's folders and state.json. STOP_AT kills
// it right after that many of those. SAVE_AT is a folder where a program that has
// notes.txt open saves just before a command renames or deletes that folder, and
// just after it copied it. NO_ROOM is a folder that can't be written whole.
const PRELOAD = `import fs from 'node:fs';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const { STOP_AT, SAVE_AT, NO_ROOM, NAME } = process.env;
const { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, rmSync, writeSync } = fs;
const open = SAVE_AT && openSync(path.join(SAVE_AT, 'notes.txt'), 'a');
const save = (p) => { if (String(p) === SAVE_AT && existsSync(SAVE_AT)) { appendFileSync(path.join(SAVE_AT, 'SKILL.md'), 'saved by name\\n'); } if (String(p) === SAVE_AT) writeSync(open, 'saved by an open program\\n'); };
let count = 0;
const stop = () => { if (++count === Number(STOP_AT)) process.kill(process.pid, 'SIGKILL'); };
for (const method of ['rmSync', 'renameSync', 'cpSync', 'rmdirSync', 'mkdirSync', 'linkSync', 'symlinkSync']) {
  const real = fs[method];
  fs[method] = (from, to, ...rest) => {
    const ours = [from, to].some((p) => typeof p === 'string' && (p.includes(NAME) || p.endsWith('/state.json')));
    const dir = ours && lstatSync(from, { throwIfNoEntry: false })?.isDirectory() && existsSync(path.join(from, 'SKILL.md'));
    if (dir && method === 'rmSync' && count + 1 === Number(STOP_AT)) rmSync(path.join(from, 'SKILL.md'));
    if (dir && method === 'cpSync' && (count + 1 === Number(STOP_AT) || (NO_ROOM && to !== NO_ROOM))) {
      mkdirSync(to, { recursive: true });
      copyFileSync(path.join(from, 'SKILL.md'), path.join(to, 'SKILL.md'));
      if (NO_ROOM) { appendFileSync(path.join(NO_ROOM, 'SKILL.md'), 'saved by name\\n'); throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }
    }
    if (dir && ['rmSync', 'renameSync'].includes(method)) save(from);
    if (dir && ['rmSync', 'cpSync'].includes(method)) stop();
    const result = real(from, to, ...rest);
    if (dir && method === 'cpSync') save(from);
    if (ours) stop();
    return result;
  };
}
syncBuiltinESMExports();
`;

function setup(name, harness) {
  const root = fs.realpathSync(testDir('skills-' + name));
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'openclaw');
  fs.mkdirSync(path.join(workspace, 'skills'), { recursive: true });
  fs.mkdirSync(stateDir);
  const agents = JSON.stringify({ list: [{ id: 'main', workspace }] });
  fs.writeFileSync(path.join(stateDir, 'openclaw.json'), '{"agents":' + agents + '}');
  const bin = shimBin(root, {
    claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs')) + ' "$@"',
    openclaw: 'case "$1 $2 $3" in "--version  ") echo "openclaw 2026.12.18";; "config get agents") printf "%s\\n" \'' + agents + '\';; *) echo null;; esac',
  });
  const env = makeEnv(root, { PATH: bin + ':' + path.dirname(bun()) + ':/usr/bin:/bin', OPENCLAW_STATE_DIR: stateDir, NAME });
  const src = makeSource(root, 'skills-v1');
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((n) => [n, { brain_mode: 'none' }])) }));
  fs.copyFileSync(path.join(REPO, 'LICENSE'), path.join(src, 'LICENSE'));
  const update = () => install(src, ['--yes', '--standalone', '--no-schedule', '--no-auto-update', '--no-resolver-only', '--harness', harness], env);
  const first = update();
  expect(first.status, first.out).toBe(0);
  if (harness !== 'openclaw') expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  const home = path.join(env.HOME, '.gskills');
  const at = {
    skill: path.join(home, 'skills', NAME),
    off: path.join(home, 'disabled', NAME),
    copy: harness === 'openclaw' ? path.join(workspace, 'skills', NAME) : path.join(home, 'claude-marketplace', 'plugins', 'gsk', 'skills', NAME),
  };
  for (const dir of [at.skill, at.copy]) fs.appendFileSync(path.join(dir, 'SKILL.md'), 'my edit\n');
  const preload = path.join(root, 'preload.mjs');
  fs.writeFileSync(preload, PRELOAD);
  const patched = (args, more) => run(bun(), ['--preload', preload, path.join(home, 'app', 'lib', 'install', 'cli.mjs'), ...args], { ...env, ...more });
  const saved = root + '-saved';
  const remember = () => fs.cpSync(root, saved, { recursive: true, verbatimSymlinks: true });
  const back = () => { fs.rmSync(root, { recursive: true, force: true }); fs.cpSync(saved, root, { recursive: true, verbatimSymlinks: true }); };
  const holding = (text) => run('grep', ['-rlF', text, env.HOME, workspace], env).stdout.split('\n').filter((f) => f && !f.includes('/mine/'));
  return { env, update, home, at, whole: read(at.skill), patched, remember, back, holding, off: () => readJson(path.join(home, 'state.json')).disabled_skills ?? [], g: (...args) => gskills(args, env) };
}

test.each([['off', 'claude-code'], ['on', 'openclaw']])('gskills skills %s stopped anywhere loses nothing, and the same command finishes it (%s)', (action, harness) => {
  const m = setup('stopped-' + action, harness);
  const lines = ['The first line of my notes.\n', 'The last line of my notes.\n'];
  if (action === 'on') expect(m.g('skills', 'off', NAME).status).toBe(0);
  m.remember();
  let stops = 0;
  for (;; stops++) {
    m.back();
    const open = fs.openSync(path.join(action === 'off' ? m.at.skill : m.at.off, 'notes.txt'), 'a');
    const copy = action === 'off' ? fs.openSync(path.join(m.at.copy, 'notes.txt'), 'a') : null;
    fs.writeSync(open, lines[0]);
    if (copy) fs.writeSync(copy, lines[0]);
    const r = m.patched(['skills', action, NAME], { STOP_AT: String(stops + 1) });
    if (r.status !== null) { expect(r.status, r.out).toBe(0); fs.closeSync(open); if (copy) fs.closeSync(copy); break; }
    const where = action + ' stopped after step ' + (stops + 1) + ': ';
    fs.writeSync(open, lines[1]);
    fs.closeSync(open);
    if (copy) { fs.writeSync(copy, 'My line in the other copy.\n'); fs.closeSync(copy); }
    const again = m.g('skills', action, NAME);
    if (again.status !== 0) expect(where + again.out).toContain('GSKILLS_MINE_COPIES_DIFFER');
    else {
      expect(m.off(), where).toEqual(action === 'off' ? [NAME] : []);
      expect(fs.existsSync(action === 'off' ? m.at.skill : m.at.off), where).toBe(false);
      if (action === 'on') expect(read(m.at.copy)['SKILL.md'], where).toBe(m.whole['SKILL.md']);
      expect(m.g('doctor').out, where).not.toContain('stopped before it finished');
    }
    const skill = [m.at.skill, m.at.off].filter((d) => fs.existsSync(d));
    expect(skill.map(read), where).toEqual([{ ...m.whole, 'notes.txt': m.whole['notes.txt'] + lines.join('') }]);
    if (copy) {
      m.g('skills', 'on', NAME);
      expect(m.holding('My line in the other copy.').length, where + again.out).toBeGreaterThan(0);
    }
  }
  expect(stops).toBeGreaterThan(5);
});

test.each([['copy', 'claude-code'], ['copy', 'openclaw'], ['skill', 'claude-code']])('an edit saved in the %s while gskills skills off takes it away is kept (%s)', (copy, harness) => {
  const m = setup('off-late-' + copy, harness);
  const r = m.patched(['skills', 'off', NAME], { SAVE_AT: m.at[copy] });
  expect(r.status, r.out).toBe(0);
  expect(m.off()).toEqual([NAME]);
  for (const text of ['saved by name', 'saved by an open program']) expect(m.holding(text), text).not.toEqual([]);
  if (copy === 'skill') expect(read(m.at.off)['notes.txt']).toContain('saved by an open program');
  else expect(r.out).toContain('/kept-edits/');
  expect(m.g('skills', 'on', NAME).status).toBe(0);
  expect(read(m.at.skill)['SKILL.md']).toContain('my edit');
  expect(m.holding('saved by name')).not.toEqual([]);
});

test.each(['claude-code', 'openclaw'])('after a stopped off, an update leaves it to be finished, and on puts the skill back everywhere as it was saved last (%s)', (harness) => {
  const m = setup('off-then-on', harness);
  const open = fs.openSync(path.join(m.at.skill, 'notes.txt'), 'a');
  expect(m.patched(['skills', 'off', NAME], { STOP_AT: '2' }).status).toBeNull();
  fs.writeSync(open, 'my last line\n');
  fs.closeSync(open);
  const update = m.update();
  expect(update.status, update.out).toBe(0);
  const doctor = m.g('doctor');
  expect(doctor.status).toBe(1);
  expect(doctor.out).toContain('gskills skills off ' + NAME + ' stopped before it finished');
  const on = m.g('skills', 'on', NAME);
  expect(on.status, on.out).toBe(0);
  const now = { ...m.whole, 'notes.txt': m.whole['notes.txt'] + 'my last line\n' };
  expect(read(m.at.skill)).toEqual(now);
  expect(read(m.at.copy)['notes.txt']).toBe(now['notes.txt']);
  expect(m.g('doctor').out).not.toContain('stopped before it finished');
});

test('an edit saved in a skill that is off, just as gskills skills on takes it, is in the skill', () => {
  const m = setup('on-late', 'claude-code');
  expect(m.g('skills', 'off', NAME).status).toBe(0);
  const r = m.patched(['skills', 'on', NAME], { SAVE_AT: m.at.off });
  expect(r.status, r.out).toBe(0);
  expect(read(m.at.skill)['notes.txt']).toContain('saved by an open program');
});

test('gskills skills on without room for the copies turns the skill off again with what was saved in it, and works once there is room', () => {
  const m = setup('on-full', 'claude-code');
  expect(m.g('skills', 'off', NAME).status).toBe(0);
  const r = m.patched(['skills', 'on', NAME], { NO_ROOM: m.at.skill });
  expect(r.status, r.out).not.toBe(0);
  expect(m.off()).toEqual([NAME]);
  expect(read(m.at.off)).toEqual({ ...m.whole, 'SKILL.md': m.whole['SKILL.md'] + 'saved by name\n' });
  for (const dir of [m.at.skill, m.at.copy]) expect(fs.existsSync(dir), dir).toBe(false);
  const again = m.g('skills', 'on', NAME);
  expect(again.status, again.out).toBe(0);
  for (const dir of [m.at.skill, m.at.copy]) expect(read(dir)['SKILL.md'], dir).toContain('saved by name');
});

test('gskills skills off keeps a different copy that a stopped off of an older gskills left', () => {
  const m = setup('off-left', 'claude-code');
  fs.cpSync(m.at.skill, m.at.off, { recursive: true });
  for (const dir of [m.at.skill, m.at.copy]) fs.rmSync(path.join(dir, 'SKILL.md'));
  const r = m.g('skills', 'off', NAME);
  expect(r.status, r.out).toBe(0);
  const kept = r.out.match(/a copy is in (.+)\.$/m)?.[1];
  expect(read(kept)).toEqual(m.whole);
});
