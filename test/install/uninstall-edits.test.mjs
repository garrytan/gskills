import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { claimNewSlot, folderInventoryDigest, removeManagedSlotIfUnedited } from '../../lib/install/folder-host.mjs';
import { recoverSwaps } from '../../lib/install/install-run.mjs';
import { bun, gskills, install, makeEnv, makeSource, run, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const NAME = 'fixture-plain-helper';
const OTHER = 'fixture-save-learnings';
const TEXT = 'a line of my own';

const open = [];
afterEach(() => { for (const fd of open.splice(0)) fs.closeSync(fd); });
const openIn = (...p) => { const fd = fs.openSync(path.join(...p), 'a'); open.push(fd); return fd; };
const add = (...p) => fs.appendFileSync(path.join(...p), '\n' + TEXT + '\n');
const withText = (env, ...p) => run('grep', ['-rl', TEXT, path.join(...p)], env).stdout.split('\n').filter(Boolean);

function setup(name) {
  const root = fs.realpathSync(testDir('uninstall-edits-' + name));
  const wf = path.join(root, 'workflows');
  fs.mkdirSync(wf);
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((n) => [n, { brain_mode: 'none' }])) }));
  const again = () => install(src, ['--yes', '--standalone', '--no-schedule', '--harness', 'grok-bot', '--grok-bot-dir', wf], env);
  const first = again();
  expect(first.status, first.out).toBe(0);
  return { root, env, wf, again, home: path.join(env.HOME, '.gskills') };
}
const keptDir = (env) => path.join(env.HOME, fs.readdirSync(env.HOME).find((n) => n.startsWith('gskills-kept-')));

test('what an open program saves into a Grok Bot workflow that skills off took away is kept', () => {
  const s = setup('off');
  const fd = openIn(s.wf, NAME, 'SKILL.md');
  const off = gskills(['skills', 'off', NAME], s.env);
  expect(off.status, off.out).toBe(0);
  expect(fs.existsSync(path.join(s.wf, NAME))).toBe(false);
  fs.writeSync(fd, TEXT);
  const next = s.again();
  expect(next.status, next.out).toBe(0);
  expect(withText(s.env, s.home, 'kept-edits').length, next.out).toBe(1);
  expect(next.out).toContain('It may hold an edit of yours');
});

test('an edited Grok Bot workflow moves out whole in an uninstall, with what an open program saves after it', () => {
  const s = setup('grok');
  fs.appendFileSync(path.join(s.wf, NAME, 'SKILL.md'), '\nedited\n');
  const fd = openIn(s.wf, NAME, 'SKILL.md');
  const un = gskills(['uninstall', '--yes'], s.env);
  expect(un.status, un.out).toBe(0);
  fs.writeSync(fd, TEXT);
  expect(fs.readdirSync(s.wf)).toEqual([]);
  expect(withText(s.env, keptDir(s.env))).toEqual([path.join(keptDir(s.env), 'grok-bot', NAME, 'SKILL.md')]);
});

test('what is saved after an uninstall copied the edits out is kept too', () => {
  const s = setup('after-copy');
  fs.appendFileSync(path.join(s.home, 'skills', NAME, 'SKILL.md'), '\nedited\n');
  fs.mkdirSync(path.join(s.home, 'set-aside', 'old'), { recursive: true });
  fs.writeFileSync(path.join(s.home, 'set-aside', 'old', 'SKILL.md'), 'edited\n');
  const late = [['skills', NAME, 'SKILL.md'], ['skills', OTHER, 'SKILL.md'], ['set-aside', 'old', 'SKILL.md']].map((p) => path.join(s.home, ...p));
  const saver = path.join(s.root, 'saver.mjs');
  fs.writeFileSync(saver, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { cpSync } = fs;
fs.cpSync = (from, to, ...rest) => {
  cpSync(from, to, ...rest);
  if (String(to).includes('/gskills-kept-') && String(to).includes('/set-aside/')) for (const f of ${JSON.stringify(late)}) fs.appendFileSync(f, ${JSON.stringify('\n' + TEXT + '\n')});
};
syncBuiltinESMExports();
`);
  const un = run(bun(), ['--preload', saver, path.join(s.home, 'app', 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes'], s.env);
  expect(un.status, un.out).toBe(0);
  expect(withText(s.env, s.home, 'kept-edits').length, un.out).toBe(3);
  expect(fs.readdirSync(s.home).filter((n) => !['kept-edits', 'mine', 'install.lock'].includes(n))).toEqual(['telemetry']);
  expect(fs.readdirSync(path.join(s.home, 'telemetry'))).toEqual(['choice.json']);
});

test.each([[[]], [['--force']]])('edits in the gskills program folder and its shared files are kept by an uninstall (%j)', (more) => {
  const s = setup('app' + more.length);
  const places = [['app', 'lib', 'install', 'util.mjs'], ['lib', 'install', 'util.mjs']].filter((p) => fs.existsSync(path.join(s.home, ...p)));
  expect(places.length).toBeGreaterThan(0);
  for (const p of places) fs.appendFileSync(path.join(s.home, ...p), '\n// ' + TEXT + '\n');
  const un = gskills(['uninstall', '--yes', ...more], s.env);
  expect(un.status, un.out).toBe(0);
  expect(withText(s.env, s.home).length, un.out).toBe(places.length);
  expect(un.out).toContain('It may hold an edit of yours');
  expect(fs.existsSync(path.join(s.home, 'app'))).toBe(false);
});

test('files that gskills has no record of, next to its shared files and program versions, are kept by an uninstall', () => {
  const s = setup('unrecorded');
  const state = path.join(s.home, 'state.json');
  const doc = JSON.parse(fs.readFileSync(state, 'utf8'));
  for (const k of Object.keys(doc.shared_digests)) if (k.startsWith('skills/')) delete doc.shared_digests[k];
  fs.writeFileSync(state, JSON.stringify(doc));
  for (const p of [['skills', 'conventions', 'mine.md'], ['app-generations', 'mine.md'], ['app-generations', '.mine', 'a.md']]) {
    fs.mkdirSync(path.dirname(path.join(s.home, ...p)), { recursive: true });
    add(s.home, ...p);
  }
  fs.mkdirSync(path.join(s.home, 'app-generations', '.tmp-1'));
  const un = gskills(['uninstall', '--yes'], s.env);
  expect(un.status, un.out).toBe(0);
  expect(withText(s.env, s.env.HOME).map((f) => path.basename(f)).sort(), un.out).toEqual(['a.md', 'mine.md', 'mine.md']);
  expect(fs.existsSync(path.join(s.home, 'app-generations'))).toBe(false);
});

test('an uninstall of one program that stopped halfway puts back an edit it had moved when it runs again', () => {
  const s = setup('one-stopped');
  const workflow = path.join(s.wf, NAME);
  const killer = path.join(s.root, 'killer.mjs');
  fs.writeFileSync(killer, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { renameSync } = fs;
fs.renameSync = (from, to) => {
  if (from !== ${JSON.stringify(workflow)}) return renameSync(from, to);
  fs.appendFileSync(from + '/SKILL.md', ${JSON.stringify('\n' + TEXT + '\n')});
  renameSync(from, to);
  process.kill(process.pid, 'SIGKILL');
};
syncBuiltinESMExports();
`);
  const args = ['uninstall', '--harness', 'grok-bot', '--yes'];
  const stopped = run(bun(), ['--preload', killer, path.join(s.home, 'app', 'lib', 'install', 'cli.mjs'), ...args], s.env);
  expect(stopped.status, stopped.out).toBeNull();
  expect(fs.existsSync(workflow)).toBe(false);
  const again = gskills(args, s.env);
  expect(again.status, again.out).toBe(0);
  expect(withText(s.env, s.wf), again.out).toEqual([path.join(workflow, 'SKILL.md')]);
});

test('an uninstall without any edit leaves no copies', () => {
  const s = setup('clean');
  const un = gskills(['uninstall', '--yes', '--force'], s.env);
  expect(un.status, un.out).toBe(0);
  expect(fs.existsSync(path.join(s.home, 'kept-edits'))).toBe(false);
  expect(fs.readdirSync(s.env.HOME).filter((n) => n.startsWith('gskills-kept-'))).toEqual([]);
});

test('an uninstall that has to be run again does not take gskills\' own files for an edit', () => {
  const s = setup('retry');
  fs.chmodSync(s.wf, 0o555);
  let first;
  try { first = gskills(['uninstall', '--yes'], s.env); } finally { fs.chmodSync(s.wf, 0o755); }
  expect(first.out).toContain('partly uninstalled');
  expect(fs.existsSync(path.join(s.wf, NAME, 'SKILL.md'))).toBe(true);
  const again = run(bun(), [path.join(s.home, 'app', 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes'], s.env);
  expect(again.status, again.out).toBe(0);
  expect(fs.readdirSync(s.wf)).toEqual([]);
  expect(fs.existsSync(path.join(s.home, 'kept-edits'))).toBe(false);
});

// Makes every move between home and what is outside it fail, as between two disks.
function onOtherDisk(home, act) {
  const { renameSync, linkSync } = fs;
  const apart = (real) => (from, to) => {
    if (String(from).startsWith(home + '/') !== String(to).startsWith(home + '/')) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    return real(from, to);
  };
  Object.assign(fs, { renameSync: apart(renameSync), linkSync: apart(linkSync) });
  try { return act(); } finally { Object.assign(fs, { renameSync, linkSync }); }
}

test('with workflows on another disk, a new one appears whole, and a removed one stays out of their folder until it is deleted', () => {
  const root = fs.realpathSync(testDir('uninstall-edits-disk'));
  const [home, wf] = [path.join(root, 'home'), path.join(root, 'data', 'workflows')];
  for (const d of [home, wf]) fs.mkdirSync(d, { recursive: true });
  const slot = path.join(wf, 'a-flow');
  const at = { rootAbs: wf, rootReal: wf, fallbackStageParent: home };
  const files = Object.fromEntries(['a.md', 'b.md', 'SKILL.md'].map((n) => [n, { content: Buffer.from(n), mode: 0o644 }]));
  const { writeFileSync } = fs;
  const seen = [];
  fs.writeFileSync = (...a) => { writeFileSync(...a); if (fs.existsSync(slot)) seen.push(fs.readdirSync(slot).length); };
  try { expect(onOtherDisk(home, () => claimNewSlot(slot, files, at)).status).toBe('installed'); } finally { fs.writeFileSync = writeFileSync; }
  expect(seen.every((n) => n === 3)).toBe(true);

  const fd = openIn(slot, 'a.md');
  const digest = folderInventoryDigest(slot).digest;
  expect(onOtherDisk(home, () => removeManagedSlotIfUnedited(slot, { ...at, expectedDigest: digest })).status).toBe('removed');
  expect(fs.readdirSync(wf)).toEqual([]);
  expect(fs.readdirSync(path.join(root, 'data')).length).toBe(2);
  fs.writeSync(fd, TEXT);
  const lines = [];
  onOtherDisk(home, () => recoverSwaps({ gskills: home }, (l) => lines.push(l), { keepFor: 0 }));
  expect(withText(process.env, home, 'kept-edits').length, lines.join('\n')).toBe(1);
  onOtherDisk(home, () => recoverSwaps({ gskills: home }, () => {}, { keepFor: 0 }));
  expect(fs.readdirSync(path.join(root, 'data'))).toEqual(['workflows']);
});
