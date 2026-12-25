import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, readJson, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { folderInventoryDigest } from '../../lib/install/folder-host.mjs';
import { git, gskills, install, makeEnv, makeSource, publish, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(180_000);

// The new release changes gskills' own code, as most do, so sync runs its installer
// as a separate process. The last case keeps the code the same, so it runs in-process.
const STOPS = [
  ['openclaw-launcher', 'start', true],
  ['openclaw-standalone-workspace', 'start', true],
  ['openclaw-standalone-workspace', 'touch', true],
  ['openclaw-standalone-workspace', 'start', false],
];

const unfinished = (paths) => path.join(paths.gskills, 'install-unfinished.json');

const withModes = (dir) => {
  const names = fs.readdirSync(path.join(dir, 'skills')).filter((n) => fs.existsSync(path.join(dir, 'skills', n, 'SKILL.md')));
  fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(names.map((n) => [n, { brain_mode: 'none' }])) }) + '\n');
  fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
};

function installed() {
  const root = testDir('openclaw-sync-stopped');
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'openclaw');
  fs.mkdirSync(path.join(workspace, 'skills', '.gskills-copy'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'skills', '.gskills-copy', 'notes.txt'), 'mine\n');
  fs.mkdirSync(stateDir, { recursive: true });
  const agents = { list: [{ id: 'main', workspace }] };
  fs.writeFileSync(path.join(stateDir, 'openclaw.json'), JSON.stringify({ agents }));
  const bin = shimBin(root, {
    openclaw: 'case "$1 $2 $3" in "--version  ") echo "openclaw 2026.12.18";; "config get agents") printf "%s\\n" ' + shellQuote(JSON.stringify(agents)) + ';; *) echo null;; esac',
  });
  const env = makeEnv(root, { GSKILLS_HOME: path.join(root, 'gskills-home'), OPENCLAW_STATE_DIR: stateDir });
  env.PATH = bin + path.delimiter + env.PATH;
  const paths = gskillsPaths(env);
  const release = (tag, fixture, changeCode = false, change = () => {}) => {
    const edit = (dir) => { change(dir); withModes(dir); if (changeCode) fs.appendFileSync(path.join(dir, 'lib', 'install', 'util.mjs'), '\n// ' + tag + '\n'); };
    const r = publish(root, tag, fixture, { edit });
    git(r.origin, 'tag', '-f', 'stable', tag + '^{}');
    return r;
  };

  const v1 = release('v1.0.0', 'skills-v1');
  const src = makeSource(root);
  withModes(src);
  const first = install(src, ['--release', 'v1.0.0', '--origin', v1.origin, '--harness', 'openclaw', '--no-resolver-only', '--no-schedule', '--yes'], env);
  expect(first.status, first.out).toBe(0);
  const copy = (...p) => path.join(workspace, 'skills', ...p);
  expect(fs.existsSync(copy('fixture-plain-helper', 'SKILL.md'))).toBe(true);

  return { root, env, paths, copy, release };
}

for (const [step, at, newCode] of STOPS) test('gskills sync keeps and names OpenClaw workspace edits made after an update stopped in ' + step + ' (' + at + (newCode ? ', new code)' : ', same code)'), () => {
  const { env, paths, copy, release } = installed();
  const v2 = release('v1.1.0', 'skills-v2', newCode);
  const stopped = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + path.join(import.meta.dir, 'interrupt.mjs'), GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });
  expect(stopped.status, stopped.out).not.toBe(0);
  expect(readJson(unfinished(paths)).step).toBe(step);

  // One skill the release changes, two it doesn't (gskills backs up the first one before the
  // 'touch' stop), a new file in another, and a new skill.
  const edits = {
    [copy('fixture-plain-helper', 'SKILL.md')]: 'EDIT-CHANGED',
    [copy('fixture-follow-up-chaser', 'SKILL.md')]: 'EDIT-BACKED-UP',
    [copy('fixture-meeting-prep', 'SKILL.md')]: 'EDIT-UNCHANGED',
    [copy('fixture-recall-first', 'my-notes.md')]: 'EDIT-NOTE',
    [copy('my-later', 'SKILL.md')]: 'EDIT-OWN',
  };
  fs.mkdirSync(copy('my-later'));
  fs.writeFileSync(copy('my-later', 'SKILL.md'), '---\nname: my-later\ndescription: "Mine."\n---\n');
  // The 'touch' stop leaves the first skill moved aside.
  fs.mkdirSync(copy('fixture-follow-up-chaser'), { recursive: true });
  for (const [file, text] of Object.entries(edits)) fs.appendFileSync(file, '\n' + text + '\n');

  const again = gskills(['sync'], env);
  expect([0, 4, 6], again.out).toContain(again.status);
  expect(again.out).toContain(newCode ? 'via verified child installer' : 'via in-process');
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(fs.existsSync(unfinished(paths))).toBe(false);
  const replaced = Object.entries(edits).filter(([file, text]) => !fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes(text)).map(([, text]) => text);
  expect(replaced, again.out).toEqual([]);
  expect(again.out).toContain('Kept locally modified OpenClaw workspace skill(s) instead of overwriting them: fixture-follow-up-chaser, fixture-meeting-prep, fixture-plain-helper, fixture-recall-first.');
  for (const file of [path.join(paths.skills, 'fixture-since-last-time', 'SKILL.md'), copy('fixture-since-last-time', 'SKILL.md')]) expect(fs.readFileSync(file, 'utf8')).toContain('Version 2.');
  expect(again.out).not.toContain('fixture-since-last-time');
});

// Stops an update right after it moves the old copy of a skill aside ('aside') or
// puts the new one in place ('placed'), or adds a file to a copy it just moved
// aside ('note').
const atSwap = (root, copy) => {
  const preload = path.join(root, 'at-swap.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const rename = fs.renameSync;',
    'const mine = (p) => String(p) === ' + JSON.stringify(copy() + path.sep) + ' + process.env.STOP_SKILL;',
    'fs.renameSync = function (from, to) {',
    "  if (process.env.STOP_AT === 'note' && mine(from)) fs.writeFileSync(path.join(from, 'saved-now.md'), 'SAVED-NOW\\n');",
    "  if (process.env.STOP_AT === 'mode' && mine(from)) fs.chmodSync(path.join(from, 'SKILL.md'), 0o600);",
    "  if (process.env.STOP_AT === 'folder' && mine(from)) { fs.mkdirSync(path.join(from, 'Thumbs.db')); fs.writeFileSync(path.join(from, 'Thumbs.db', 'note.txt'), 'SAVED-NOW'); }",
    '  const result = rename.call(this, from, to);',
    "  if ((process.env.STOP_AT === 'aside' && mine(from)) || (process.env.STOP_AT === 'placed' && mine(to))) process.kill(process.pid, 'SIGKILL');",
    '  return result;',
    '};',
  ].join('\n') + '\n');
  return preload;
};

for (const [at, ...stops] of [['aside', 'fixture-plain-helper'], ['placed', 'fixture-plain-helper'], ['placed', 'fixture-new-in-v2'], ['aside', 'fixture-plain-helper', 'fixture-since-last-time']]) test('gskills sync finishes its own workspace copies, and keeps the user\'s, after stops at ' + stops.join(' and ') + ' (' + at + ')', () => {
  const { root, env, paths, copy, release } = installed();
  const v2 = release('v1.1.0', 'skills-v2', true);
  const preload = atSwap(root, copy);
  for (const name of stops) {
    const stopped = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + preload, STOP_AT: at, STOP_SKILL: name });
    expect(stopped.status, stopped.out).not.toBe(0);
    expect(readJson(unfinished(paths)).step).toBe('openclaw-standalone-workspace');
  }
  fs.appendFileSync(copy('fixture-meeting-prep', 'SKILL.md'), '\nEDIT-LATER\n');

  const again = gskills(['sync'], env);
  expect([0, 4, 6], again.out).toContain(again.status);
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(fs.existsSync(unfinished(paths))).toBe(false);
  expect(fs.readFileSync(copy('fixture-meeting-prep', 'SKILL.md'), 'utf8')).toContain('EDIT-LATER');
  for (const name of ['fixture-plain-helper', 'fixture-since-last-time', 'fixture-new-in-v2']) {
    const own = fs.readFileSync(path.join(paths.skills, name, 'SKILL.md'), 'utf8');
    if (name !== 'fixture-new-in-v2') expect(own).toContain('Version 2.');
    expect(fs.readFileSync(copy(name, 'SKILL.md'), 'utf8')).toBe(own);
  }
  expect(again.out).toContain('instead of overwriting them: fixture-meeting-prep.');
  const state = readJson(paths.state);
  expect(state.harnesses.openclaw.workspace_skills).toContain('fixture-new-in-v2');
  expect(state.skills['fixture-new-in-v2'].left_out ?? []).not.toContain('openclaw');
  expect(fs.readFileSync(copy('.gskills-copy', 'notes.txt'), 'utf8')).toBe('mine\n');
});

test('gskills sync keeps a note saved into a workspace skill as it replaces it', () => {
  const { root, env, copy, release } = installed();
  release('v1.1.0', 'skills-v2', true);
  const r = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + atSwap(root, copy), STOP_AT: 'note', STOP_SKILL: 'fixture-plain-helper' });
  expect([0, 4, 6], r.out).toContain(r.status);
  expect(fs.readFileSync(copy('fixture-plain-helper', 'saved-now.md'), 'utf8')).toBe('SAVED-NOW\n');
  expect(r.out).toContain('instead of overwriting them: fixture-plain-helper.');
});

for (const [what, at] of [['permissions set on', 'mode'], ['a folder named like a system file made in', 'folder']]) test('gskills sync keeps ' + what + ' a workspace skill as it replaces it', () => {
  const { root, env, copy, release } = installed();
  release('v1.1.0', 'skills-v2', true);
  const r = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + atSwap(root, copy), STOP_AT: at, STOP_SKILL: 'fixture-plain-helper' });
  expect([0, 4, 6], r.out).toContain(r.status);
  if (at === 'mode') expect(fs.statSync(copy('fixture-plain-helper', 'SKILL.md')).mode & 0o777).toBe(0o600);
  else expect(fs.readFileSync(copy('fixture-plain-helper', 'Thumbs.db', 'note.txt'), 'utf8')).toBe('SAVED-NOW');
  expect(r.out).toContain('instead of overwriting them: fixture-plain-helper.');
});

// The save lands right before gskills first moves, removes or writes over the file or folder.
for (const [what, rel, next, otherDisk] of [
  ['skill the new release removes', 'skills/fixture-plain-helper', null],
  ['skill the new release changes, on another disk', 'skills/fixture-plain-helper', undefined, true],
  ['lib/ file the new release changes', 'lib/saved-now.mjs', '// two\n'],
  ['lib/ file the new release removes', 'lib/saved-now.mjs', null],
  ['config/ file the new release changes', 'config/saved-now.json', '{"n":2}\n'],
]) test('gskills sync keeps an edit saved in the OpenClaw workspace into a ' + what, () => {
  const { root, env, paths, copy, release } = installed();
  const isSkill = rel.startsWith('skills/');
  const target = path.join(copy(), '..', rel);
  const file = isSkill ? path.join(target, 'SKILL.md') : target;
  if (!isSkill) {
    release('v1.0.1', 'skills-v1', true, (d) => { fs.mkdirSync(path.join(d, path.dirname(rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), '{"n":1}\n'); });
    const r = gskills(['sync'], env);
    expect([0, 4, 6], r.out).toContain(r.status);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"n":1}\n');
  }
  const v2 = release('v1.1.0', 'skills-v2', true, (d) => {
    if (next === undefined) return;
    if (next) { fs.mkdirSync(path.join(d, path.dirname(rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), next); } else fs.rmSync(path.join(d, rel), { recursive: true, force: true });
  });
  const preload = path.join(root, 'save-now.mjs');
  const mark = path.join(root, 'saved');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const [target, file, mark, disk] = ' + JSON.stringify([target, file, mark, otherDisk ? path.dirname(copy()) : null]) + ';',
    "const on = (p) => String(p).startsWith(disk + '/');",
    'const [append, write, exists] = [fs.appendFileSync, fs.writeFileSync, fs.existsSync];',
    "for (const name of ['renameSync', 'rmSync', 'writeFileSync']) {",
    '  const real = fs[name];',
    '  fs[name] = function (p, ...rest) {',
    "    if (p === target && !exists(mark)) { write(mark, ''); append(file, 'SAVED-NOW\\n'); }",
    "    if (disk && name === 'renameSync' && on(p) !== on(rest[0])) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });",
    '    return real.call(this, p, ...rest);',
    '  };',
    '}',
  ].join('\n') + '\n');
  const r = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + preload });
  expect([0, 4, 6], r.out).toContain(r.status);
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(fs.existsSync(mark)).toBe(true);
  if (isSkill) expect(fs.existsSync(path.join(paths.skills, 'fixture-plain-helper'))).toBe(next === undefined);
  expect(fs.existsSync(file), r.out).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toContain('SAVED-NOW');
  expect(r.out).toContain(isSkill ? 'instead of overwriting them: fixture-plain-helper.' : 'Kept ' + target + ' as it is: it changed while the install ran.');
});

for (const what of ['a file the user put where', 'an edit next to a named pipe in the folder where']) test('gskills sync keeps ' + what + ' a removed skill was, with no record of the skill\'s digest', () => {
  const { env, paths, copy, release } = installed();
  const state = readJson(paths.state);
  delete state.harnesses.openclaw.workspace_skill_digests['fixture-plain-helper'];
  writeJson(paths.state, state);
  const isFile = what.startsWith('a file');
  const mine = isFile ? copy('fixture-plain-helper') : copy('fixture-plain-helper', 'SKILL.md');
  if (isFile) fs.rmSync(mine, { recursive: true });
  else expect(run('mkfifo', [copy('fixture-plain-helper', 'pipe')], env).status).toBe(0);
  fs.writeFileSync(mine, 'MY-NOTE\n');
  release('v1.1.0', 'skills-v2', true, (d) => fs.rmSync(path.join(d, 'skills', 'fixture-plain-helper'), { recursive: true }));
  const r = gskills(['sync'], env);
  expect([0, 4, 6], r.out).toContain(r.status);
  expect(fs.existsSync(path.join(paths.skills, 'fixture-plain-helper'))).toBe(false);
  expect(fs.readFileSync(mine, 'utf8')).toBe('MY-NOTE\n');
  expect(r.out).toContain('instead of overwriting them: fixture-plain-helper.');
});

for (const kept of ['its permissions', 'what a program that has it open writes']) test('gskills sync keeps ' + kept + ' when it updates a shared workspace file', () => {
  const { root, env, paths, copy, release } = installed();
  const file = path.join(copy(), '..', 'config', 'saved-now.json');
  const withConfig = (text) => (d) => { fs.mkdirSync(path.join(d, 'config'), { recursive: true }); fs.writeFileSync(path.join(d, 'config', 'saved-now.json'), text); };
  release('v1.0.1', 'skills-v1', true, withConfig('{"n":1}\n'));
  const first = gskills(['sync'], env);
  expect([0, 4, 6], first.out).toContain(first.status);
  fs.chmodSync(file, 0o600);
  release('v1.1.0', 'skills-v2', true, withConfig('{"n":2}\n'));
  const preload = path.join(root, 'open-file.mjs');
  fs.writeFileSync(preload, "import fs from 'node:fs';\nconst file = " + JSON.stringify(file) + ", fd = fs.openSync(file, 'a');\nprocess.on('exit', () => fs.readFileSync(file, 'utf8').startsWith('{\"n\":2}') && fs.writeSync(fd, 'STILL-OPEN\\n'));\n");
  const r = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + preload });
  expect([0, 4, 6], r.out).toContain(r.status);
  expect(fs.readFileSync(file, 'utf8').startsWith('{"n":2}\n')).toBe(true);
  if (kept === 'its permissions') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  else {
    const next = gskills(['sync'], env);
    const found = run('grep', ['-rl', 'STILL-OPEN', path.join(paths.gskills, 'kept-edits')], env).stdout.trim();
    expect(found, next.out).not.toBe('');
    expect(next.out).toContain(found);
  }
});

test('a workspace skill still gets updates after the system puts a .DS_Store in the installed skill', () => {
  const { env, paths, copy, release } = installed();
  fs.writeFileSync(path.join(paths.skills, 'fixture-plain-helper', '.DS_Store'), 'x');
  for (const [tag, fixture, version] of [['v1.0.1', 'skills-v1', 'Version 1.'], ['v1.1.0', 'skills-v2', 'Version 2.']]) {
    release(tag, fixture, true);
    const r = gskills(['sync'], env);
    expect([0, 4, 6], r.out).toContain(r.status);
    expect(r.out).not.toContain('Kept locally modified');
    expect(fs.readFileSync(copy('fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain(version);
  }
});

// v1.1.0 copies in place, and its journal has the digest of each copy it finished, or null.
for (const own of [false, true]) test('an update v1.1.0 left with half-written workspace copies is finished' + (own ? ', and what the user added to one is kept' : ''), () => {
  const { env, paths, copy, release } = installed();
  const workspace = path.dirname(copy());
  release('v1.1.0', 'skills-v2', true);
  const stopped = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + path.join(import.meta.dir, 'interrupt.mjs'), GSKILLS_TEST_INTERRUPT_STEP: 'openclaw-standalone-workspace', GSKILLS_TEST_INTERRUPT_AT: 'start' });
  expect(stopped.status, stopped.out).not.toBe(0);
  const { id } = readJson(unfinished(paths));
  fs.rmSync(unfinished(paths));
  const halves = ['fixture-meeting-prep', 'fixture-plain-helper', 'fixture-new-in-v2'];
  for (const name of halves) {
    fs.mkdirSync(copy(name), { recursive: true });
    fs.writeFileSync(copy(name, 'SKILL.md'), '---');
  }
  fs.rmSync(copy('fixture-since-last-time'), { recursive: true });
  fs.cpSync(path.join(paths.skills, 'fixture-since-last-time'), copy('fixture-since-last-time'), { recursive: true });
  const digest = folderInventoryDigest(copy('fixture-since-last-time')).digest;
  fs.writeFileSync(paths.journal, JSON.stringify({ schema_version: 1, id, status: 'running', current_step: 'openclaw-standalone-workspace', steps: [], touched: [], openclaw_standalone_workspace: workspace, openclaw_workspace_written: { ...Object.fromEntries(halves.map((n) => [n, null])), 'fixture-since-last-time': digest } }));
  if (own) fs.writeFileSync(copy('fixture-plain-helper', 'my-notes.md'), 'EDIT-IN-HALF\n');

  const again = gskills(['sync'], env);
  expect([0, 4, 6], again.out).toContain(again.status);
  for (const name of [...halves, 'fixture-since-last-time']) {
    const text = fs.readFileSync(path.join(paths.skills, name, 'SKILL.md'), 'utf8');
    expect(text.length).toBeGreaterThan(100);
    expect(fs.readFileSync(copy(name, 'SKILL.md'), 'utf8')).toBe(text);
  }
  expect(again.out).not.toContain('Kept locally modified');
  if (own) {
    const kept = again.out.match(/fixture-plain-helper differs .* a copy is in (.+)\.$/m)?.[1];
    expect(kept, again.out).toBeTruthy();
    expect(fs.readFileSync(path.join(kept, 'my-notes.md'), 'utf8')).toBe('EDIT-IN-HALF\n');
  }
});
