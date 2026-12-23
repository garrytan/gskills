import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, readJson, shellQuote } from '../../lib/install/util.mjs';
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
  const release = (tag, fixture, changeCode = false) => {
    const edit = (dir) => { withModes(dir); if (changeCode) fs.appendFileSync(path.join(dir, 'lib', 'install', 'util.mjs'), '\n// ' + tag + '\n'); };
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
  expect(readJson(paths.journal)).toMatchObject({ status: 'running', current_step: step });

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
  for (const [file, text] of Object.entries(edits)) fs.appendFileSync(file, '\n' + text + '\n');

  const again = gskills(['sync'], env);
  expect([0, 4, 6], again.out).toContain(again.status);
  expect(again.out).toContain(newCode ? 'via verified child installer' : 'via in-process');
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(readJson(paths.journal).status).toBe('complete');
  const replaced = Object.entries(edits).filter(([file, text]) => !fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes(text)).map(([, text]) => text);
  expect(replaced, again.out).toEqual([]);
  expect(again.out).toContain('Kept locally modified OpenClaw workspace skill(s) instead of overwriting them: fixture-follow-up-chaser, fixture-meeting-prep, fixture-plain-helper, fixture-recall-first.');

  // Going back must work too, and leave every edit in place or in a copy it names.
  let back = gskills(['rollback'], env);
  if (back.out.includes('GSKILLS_ROLLBACK_BLOCKED')) back = gskills(['rollback', '--force'], env);
  expect(back.status, back.out).toBe(0);
  const named = [...back.out.matchAll(/^Kept a copy of .*: (.+)$/gm)].map((m) => m[1]);
  const lost = Object.values(edits).filter((text) => ![copy(), ...named].some((dir) => run('grep', ['-rqF', text, dir], env).status === 0));
  expect(lost, back.out).toEqual([]);
});

function stopWhileCopying(root, copy) {
  const preload = path.join(root, 'stop-copy.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const copy = fs.cpSync;',
    'const stop = () => process.kill(process.pid, \'SIGKILL\');',
    'fs.cpSync = function (from, to, ...rest) {',
    '  const mine = String(to).startsWith(' + JSON.stringify(copy() + path.sep) + ');',
    "  if (mine && process.env.STOP_AT === 'after' && path.basename(to) > 'fixture-plain-helper') stop();",
    "  if (mine && path.basename(to) === (process.env.STOP_AT === 'new' ? 'fixture-new-in-v2' : process.env.STOP_SKILL ?? 'fixture-plain-helper') && process.env.STOP_AT !== 'after') {",
    "    if (process.env.STOP_AT !== 'before') { fs.mkdirSync(to, { recursive: true }); fs.writeFileSync(path.join(to, 'SKILL.md'), '---'); }",
    '    stop();',
    '  }',
    '  return copy.call(this, from, to, ...rest);',
    '};',
  ].join('\n') + '\n');
  return preload;
}

// 'before' stops as a changed skill is about to be written, 'part' with half of it
// written, 'after' once it is in place, and 'new' with half of a skill the release adds.
for (const at of ['before', 'part', 'after', 'new']) test('gskills sync replaces its own workspace copies, not the user\'s, after an update stopped while writing them (' + at + ')', () => {
  const { root, env, paths, copy, release } = installed();
  const v2 = release('v1.1.0', 'skills-v2', true);
  const preload = stopWhileCopying(root, copy);
  const stopped = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + preload, STOP_AT: at });
  expect(stopped.status, stopped.out).not.toBe(0);
  expect(readJson(paths.journal)).toMatchObject({ status: 'running', current_step: 'openclaw-standalone-workspace' });
  fs.appendFileSync(copy('fixture-meeting-prep', 'SKILL.md'), '\nEDIT-LATER\n');
  if (at === 'part') {
    fs.appendFileSync(copy('fixture-plain-helper', 'SKILL.md'), 'EDIT-HALF-SKILL\n');
    fs.writeFileSync(copy('fixture-plain-helper', 'my-notes.md'), 'EDIT-IN-HALF\n');
  }

  const again = gskills(['sync'], env);
  expect([0, 4, 6], again.out).toContain(again.status);
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(fs.readFileSync(copy('fixture-meeting-prep', 'SKILL.md'), 'utf8')).toContain('EDIT-LATER');
  for (const name of ['fixture-plain-helper', 'fixture-since-last-time', 'fixture-new-in-v2']) {
    expect(fs.readFileSync(copy(name, 'SKILL.md'), 'utf8')).toBe(fs.readFileSync(path.join(paths.skills, name, 'SKILL.md'), 'utf8'));
  }
  expect(again.out).toContain('instead of overwriting them: fixture-meeting-prep.');
  const state = readJson(paths.state);
  expect(state.harnesses.openclaw.workspace_skills).toContain('fixture-new-in-v2');
  expect(state.skills['fixture-new-in-v2'].left_out ?? []).not.toContain('openclaw');
  if (at === 'part') {
    const kept = again.out.match(/^Kept a copy of your changed files in .*fixture-plain-helper: (.+)$/m)?.[1];
    expect(kept, again.out).toBeTruthy();
    expect(fs.readFileSync(path.join(kept, 'my-notes.md'), 'utf8')).toBe('EDIT-IN-HALF\n');
    expect(fs.readFileSync(path.join(kept, 'SKILL.md'), 'utf8')).toContain('EDIT-HALF-SKILL');
  }
  expect(fs.readFileSync(copy('.gskills-copy', 'notes.txt'), 'utf8')).toBe('mine\n');
});

test('a workspace copy cut short by a stop never replaces gskills\' own copy', () => {
  const { root, env, paths, copy, release } = installed();
  release('v1.1.0', 'skills-v2', true);
  const stopped = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + stopWhileCopying(root, copy), STOP_AT: 'part' });
  expect(stopped.status, stopped.out).not.toBe(0);
  expect(fs.readFileSync(copy('fixture-plain-helper', 'SKILL.md'), 'utf8')).toBe('---');

  const own = path.join(paths.skills, 'fixture-plain-helper', 'SKILL.md');
  const full = fs.readFileSync(own, 'utf8');
  expect(full.length).toBeGreaterThan(100);
  for (const tag of ['v1.1.0', 'v1.2.0']) {
    if (tag === 'v1.2.0') release(tag, 'skills-v2', true);
    const r = gskills(['sync'], env);
    expect([0, 4, 6], r.out).toContain(r.status);
    expect(fs.readFileSync(own, 'utf8'), 'gskills\' own copy after ' + tag).toBe(full);
  }
  expect(fs.readFileSync(copy('fixture-plain-helper', 'SKILL.md'), 'utf8')).toBe(full);
});

test('gskills sync repairs every workspace copy cut short when an update stops twice', () => {
  const { root, env, paths, copy, release } = installed();
  release('v1.1.0', 'skills-v2', true);
  const stops = ['fixture-plain-helper', 'fixture-meeting-prep'];
  const preload = stopWhileCopying(root, copy);
  for (const name of stops) {
    const stopped = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + preload, STOP_AT: 'part', STOP_SKILL: name });
    expect(stopped.status, stopped.out).not.toBe(0);
  }
  for (const name of stops) expect(fs.readFileSync(copy(name, 'SKILL.md'), 'utf8')).toBe('---');

  const r = gskills(['sync'], env);
  expect([0, 4, 6], r.out).toContain(r.status);
  expect(readJson(paths.journal).status).toBe('complete');
  for (const name of stops) {
    const own = fs.readFileSync(path.join(paths.skills, name, 'SKILL.md'), 'utf8');
    expect(own.length).toBeGreaterThan(100);
    expect(fs.readFileSync(copy(name, 'SKILL.md'), 'utf8')).toBe(own);
  }
  expect(r.out).not.toContain('Kept locally modified');
});

test('gskills sync keeps a note saved into a workspace skill while it writes the new copy, and a folder it did not make', () => {
  const { root, env, paths, copy, release } = installed();
  expect(fs.readFileSync(copy('.gskills-copy', 'notes.txt'), 'utf8')).toBe('mine\n');
  const v2 = release('v1.1.0', 'skills-v2', true);
  const note = copy('fixture-plain-helper', 'saved-now.md');
  const preload = path.join(root, 'save-during-copy.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const copy = fs.cpSync;',
    'fs.cpSync = function (from, to, ...rest) {',
    '  const result = copy.call(this, from, to, ...rest);',
    '  if (String(to).startsWith(' + JSON.stringify(copy() + path.sep) + ") && path.basename(to) === 'fixture-plain-helper') {",
    '    fs.mkdirSync(' + JSON.stringify(path.dirname(note)) + ', { recursive: true });',
    '    fs.writeFileSync(' + JSON.stringify(note) + ", 'SAVED-NOW\\n');",
    '  }',
    '  return result;',
    '};',
  ].join('\n') + '\n');
  const r = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + preload });
  expect([0, 4, 6], r.out).toContain(r.status);
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(fs.readFileSync(note, 'utf8')).toBe('SAVED-NOW\n');
  expect(fs.readFileSync(copy('.gskills-copy', 'notes.txt'), 'utf8')).toBe('mine\n');
});
