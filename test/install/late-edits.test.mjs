import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { recoverSwaps } from '../../lib/install/install-run.mjs';
import { processStart } from '../../lib/install/lock-holder.mjs';
import { bun, git, gskills, install, makeEnv, makeSource, publish, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const NAME = 'fixture-plain-helper';
const TEXT = 'saved by an open program';
const HOSTS = ['--yes', '--no-schedule', '--standalone', '--harness', 'claude-code'];

const open = [];
afterEach(() => { for (const fd of open.splice(0)) fs.closeSync(fd); });
const openIn = (...p) => { const fd = fs.openSync(path.join(...p), 'a'); open.push(fd); return fd; };

function setup(name) {
  const root = fs.realpathSync(testDir('late-' + name));
  const bin = shimBin(root, { claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs')) + ' "$@"' });
  const env = makeEnv(root, { PATH: bin + ':' + path.dirname(bun()) + ':/usr/bin:/bin' });
  const release = (tag) => {
    const r = publish(root, tag, 'skills-v1', { edit: (dir) => {
      fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(dir, 'skills')).map((n) => [n, { brain_mode: 'none' }])) }));
      fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
      fs.appendFileSync(path.join(dir, 'lib', 'install', 'util.mjs'), '\n// ' + tag + '\n');
    } });
    git(r.origin, 'tag', '-f', 'stable', tag + '^{}');
    return r;
  };
  const v1 = release('v1.0.0');
  const src = makeSource(root, 'skills-v1', { name: 'runner' });
  const again = (...more) => install(src, ['--release', 'v1.0.0', '--origin', v1.origin, ...HOSTS, ...more], env);
  const first = again('--no-resolver-only');
  expect(first.status, first.out).toBe(0);
  const home = path.join(env.HOME, '.gskills');
  const did = (r) => { expect([0, 4, 6], r.out).toContain(r.status); return r; };
  const sync = (more = {}) => did(gskills(['sync'], { ...env, ...more }));
  const kept = (text) => run('grep', ['-rl', text, path.join(home, 'kept-edits')], env).stdout.split('\n').filter(Boolean);
  // The next sync finds what was saved, says where it is, and says it once.
  const found = (text) => {
    const r = sync();
    const files = kept(text);
    expect(files.length, r.out).toBe(1);
    expect(r.out).toContain(path.relative(path.join(home, 'kept-edits'), files[0]).split('/')[0]);
    expect(sync().out).not.toContain('kept-edits');
    expect(kept(text)).toEqual(files);
  };
  return { root, env, home, app: path.join(home, 'app'), release, again, sync, did, kept, found, copy: path.join(home, 'claude-marketplace', 'plugins', 'gsk', 'skills') };
}

test('a save into the old copy of a replaced skill is told as that, not as a change to the live one', () => {
  const s = setup('skill-message');
  const fd = openIn(s.home, 'skills', NAME, 'SKILL.md');
  publish(s.root, 'v1.1.0', 'skills-v2', { edit: (dir) => {
    fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(dir, 'skills')).map((n) => [n, { brain_mode: 'none' }])) }));
    fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
  } });
  git(path.join(s.root, 'origin'), 'tag', '-f', 'stable', 'v1.1.0^{}');
  s.sync();
  fs.writeSync(fd, TEXT + '\n');
  const r = s.sync();
  const files = s.kept(TEXT);
  expect(files.length, r.out).toBe(1);
  expect(r.out).toContain('An edit was saved into the old copy of ' + NAME + ' after gskills replaced it. The skill in use doesn\'t have it. The edit is now in ' + path.dirname(files[0]) + '.');
  expect(r.out).not.toContain('differs from what gskills put there');
  expect(fs.readFileSync(path.join(s.home, 'skills', NAME, 'SKILL.md'), 'utf8')).not.toContain(TEXT);
});

test('what an open program saves into the gskills program folder after a sync replaced it is kept', () => {
  const s = setup('app');
  for (const tag of ['v1.1.0', 'v1.2.0']) {
    const fd = openIn(s.app, 'LICENSE');
    s.release(tag);
    s.sync();
    expect(s.kept(TEXT + ' ' + tag)).toEqual([]);
    fs.writeSync(fd, TEXT + ' ' + tag + '\n');
    s.found(TEXT + ' ' + tag);
  }
});

test('a save into the gskills program folder just before a sync replaces it is kept', () => {
  const s = setup('app-saved');
  s.release('v1.1.0');
  s.sync();
  s.release('v1.2.0');
  const preload = path.join(s.root, 'save.mjs');
  fs.writeFileSync(preload, "import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst app = " + JSON.stringify(s.app) + ";\nconst { renameSync } = fs;\nfs.renameSync = (from, to) => { if (to === app) fs.writeFileSync(app + '/mine.md', 'my own notes'); return renameSync(from, to); };\nsyncBuiltinESMExports();\n");
  const r = s.sync({ BUN_OPTIONS: '--preload=' + preload });
  expect(fs.existsSync(path.join(s.app, 'mine.md'))).toBe(false);
  expect(s.kept('my own notes').length, r.out).toBe(1);
  expect(r.out).toContain('It may hold an edit of yours');
});

test('an old program folder with an edit goes to kept-edits, also when gskills has no record of it', () => {
  const s = setup('app-old');
  for (const tag of ['v1.1.0', 'v1.2.0']) { s.release(tag); s.sync(); }
  const folders = path.join(s.home, 'app-generations');
  const [legacy] = fs.readdirSync(folders).filter((n) => n.startsWith('legacy-'));
  fs.rmSync(path.join(folders, '.' + legacy + '.sha256'), { force: true });
  fs.writeFileSync(path.join(folders, legacy, 'mine.md'), 'my own notes');
  fs.utimesSync(path.join(folders, legacy), 1, 1);
  for (const tag of ['v1.3.0', 'v1.4.0']) { s.release(tag); s.sync(); }
  expect(fs.existsSync(path.join(folders, legacy))).toBe(false);
  expect(s.kept('my own notes').length).toBe(1);
});

test('what an open program saves into the other copy of a skill after gskills mine save replaced it is kept', () => {
  const s = setup('mine-save');
  const fd = openIn(s.copy, NAME, 'SKILL.md');
  fs.appendFileSync(path.join(s.home, 'skills', NAME, 'SKILL.md'), 'my edit\n');
  s.did(gskills(['mine', 'save'], s.env));
  expect(fs.readFileSync(path.join(s.copy, NAME, 'SKILL.md'), 'utf8')).toContain('my edit');
  fs.writeSync(fd, TEXT + '\n');
  s.found(TEXT);
});

test('what an open program saves into the skills Claude Code loaded, after an install stopped putting them there, is kept', () => {
  const s = setup('resolver-only');
  const fd = openIn(s.copy, NAME, 'SKILL.md');
  s.did(s.again('--resolver-only'));
  expect(fs.existsSync(s.copy)).toBe(false);
  fs.writeSync(fd, TEXT + '\n');
  s.found(TEXT);
});

test('what an open program saves into the copy of a linked skill after it was updated or taken away is kept', () => {
  const s = setup('linked');
  const mine = path.join(s.root, 'my-skills');
  const write = (text) => { fs.mkdirSync(path.join(mine, 'my-linked'), { recursive: true }); fs.writeFileSync(path.join(mine, 'my-linked', 'SKILL.md'), '---\nname: my-linked\ndescription: "Mine."\n---\n' + text + '\n'); };
  write('one');
  s.did(gskills(['mine', 'link', mine, '--load'], s.env));
  const copy = path.join(s.copy, 'my-linked', 'SKILL.md');
  const updated = openIn(copy);
  write('two');
  s.did(gskills(['mine', 'refresh'], s.env));
  expect(fs.readFileSync(copy, 'utf8')).toContain('two');
  fs.writeSync(updated, TEXT + ' one\n');
  s.found(TEXT + ' one');
  const removed = openIn(copy);
  fs.rmSync(path.join(mine, 'my-linked'), { recursive: true });
  write('three');
  fs.renameSync(path.join(mine, 'my-linked'), path.join(mine, 'my-other'));
  fs.writeFileSync(path.join(mine, 'my-other', 'SKILL.md'), '---\nname: my-other\ndescription: "Mine."\n---\n');
  s.did(gskills(['mine', 'refresh'], s.env));
  expect(fs.existsSync(copy)).toBe(false);
  fs.writeSync(removed, TEXT + ' two\n');
  s.found(TEXT + ' two');
});

test('a swap another gskills command is in the middle of is left to it', async () => {
  const gskillsHome = testDir('late-running');
  const work = path.join(gskillsHome, 'swap', 'a-skill-abcdef');
  const dest = path.join(gskillsHome, 'skills', 'a-skill');
  fs.mkdirSync(path.join(work, 'old'), { recursive: true });
  fs.writeFileSync(path.join(work, 'old', 'SKILL.md'), 'before');
  const other = spawn('sleep', ['60']);
  const ended = new Promise((done) => other.on('exit', done));
  try {
    fs.writeFileSync(path.join(work, 'from.json'), JSON.stringify({ swap: 'abcdef', path: dest, fills: false, seen: null, pid: other.pid, start: processStart(other.pid) }));
    recoverSwaps({ gskills: gskillsHome });
    expect(fs.existsSync(path.join(work, 'old', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(dest)).toBe(false);
  } finally { other.kill('SIGKILL'); }
  await ended;
  recoverSwaps({ gskills: gskillsHome });
  expect(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8')).toBe('before');
});

test('a swap that another gskills command ends while an install looks at it does not fail the install', async () => {
  const other = spawn('sleep', ['60']);
  const ended = new Promise((done) => other.on('exit', done));
  try {
    for (let moment = 1, over = false; !over; moment++) {
      const home = testDir('late-ended');
      const work = path.join(home, 'swap', 'a-skill-abcdef');
      fs.mkdirSync(path.join(work, 'old'), { recursive: true });
      fs.writeFileSync(path.join(work, 'from.json'), JSON.stringify({ swap: 'abcdef', path: path.join(home, 'skills', 'a-skill'), fills: false, seen: null, pid: other.pid, start: processStart(other.pid) }));
      const real = { lstatSync: fs.lstatSync, readdirSync: fs.readdirSync, openSync: fs.openSync };
      let looks = 0;
      const end = () => { Object.assign(fs, real); fs.rmSync(path.join(home, 'swap'), { recursive: true }); };
      for (const [name, act] of Object.entries(real)) fs[name] = (p, ...rest) => {
        if (String(p).startsWith(path.join(home, 'swap')) && ++looks === moment) end();
        return act(p, ...rest);
      };
      try { recoverSwaps({ gskills: home }); } finally { Object.assign(fs, real); }
      over = looks < moment;
      expect(moment).toBeLessThan(50);
      if (over) expect(moment).toBeGreaterThan(4);
    }
  } finally { other.kill('SIGKILL'); }
  await ended;
});

test('an edit in a folder that is taken out of use is kept when the machine stops right after that', () => {
  const home = testDir('late-stopped');
  const dest = path.join(home, 'app-generations', 'old');
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'mine.md'), 'my own notes');
  const script = path.join(home, 'stop.mjs');
  fs.writeFileSync(script, "import fs from 'node:fs';\nimport { digestAt, swapFolder } from " + JSON.stringify(path.join(REPO, 'lib', 'install', 'install-run.mjs')) + ";\nconst [home, dest] = process.argv.slice(2);\nconst { writeFileSync } = fs;\nfs.writeFileSync = (p, ...rest) => { writeFileSync(p, ...rest); if (String(p).endsWith('/done')) process.kill(process.pid, 'SIGKILL'); };\nswapFolder({ gskills: home }, dest, digestAt(dest), null, { anyway: true, unchanged: () => false });\n");
  run(bun(), [script, home, dest], process.env);
  expect(fs.readdirSync(path.join(home, 'swap')).length).toBe(1);
  const lines = [];
  recoverSwaps({ gskills: home }, (l) => lines.push(l));
  expect(lines.length).toBe(1);
  expect(run('grep', ['-rl', 'my own notes', path.join(home, 'kept-edits')], process.env).stdout).toContain('mine.md');
});
