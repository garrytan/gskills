import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { bun, git, install, makeEnv, makeSource, publish, REPO, run, shimBin, testDir } from './helpers.mjs';
import { sha256 } from '../../lib/install/util.mjs';

setDefaultTimeout(120_000);

const ARGS = ['--yes', '--standalone', '--no-schedule', '--no-auto-update', '--harness', 'claude-code'];
const noBrain = (dir) => fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(dir, 'skills')).map((name) => [name, { brain_mode: 'none' }])) }));

function setup(label, home = null) {
  const root = testDir(label);
  const src = makeSource(root, 'skills-v1');
  noBrain(src);
  const bin = shimBin(root, { claude: 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs')) + ' "$@"' });
  const env = makeEnv(root, { PATH: bin + ':' + process.env.PATH, ...(home ? { GSKILLS_HOME: path.join(root, home) } : {}) });
  const gskillsHome = env.GSKILLS_HOME ?? path.join(env.HOME, '.gskills');
  const cli = (args) => run(bun(), [path.join(gskillsHome, 'app', 'lib', 'install', 'cli.mjs'), ...args], env);
  return { root, src, env, cli, home: gskillsHome, command: path.join(env.HOME, '.bun', 'bin', 'gskills'), install: () => install(src, ARGS, env) };
}

test('commands that a person is told to run are short, also while the command folder is not on PATH', () => {
  for (const home of [null, 'second-home']) {
    const m = setup('short-commands', home);
    const r = m.install();
    expect(r.status, r.out).toBe(0);
    const short = '    Install them by itself: ' + m.command + ' updates auto    Neither: ' + m.command + ' updates off';
    expect(r.out).toContain(short);
    const said = m.cli(['updates', 'notify']);
    expect(said.out).toContain(short);
    expect(r.out + said.out).not.toMatch(/--no-env-file.* updates /);
    expect(run('/bin/sh', ['-c', said.out.match(/Neither: (.+)/)[1]], { PATH: '/usr/bin:/bin', HOME: m.env.HOME }).stdout).toContain('Updates: off');
  }
});

const keptCopy = (r, m) => r.out.split('\n').find((l) => l.startsWith(m.command + ' differs'))?.match(/a copy is in (.+)\.$/)?.[1];

describe('a gskills command the user wrote', () => {
  const scripts = {
    'a script that runs the installed gskills': (m) => '#!/bin/sh\n# my notes\nexec bun ' + path.join(m.home, 'app', 'lib', 'install', 'cli.mjs') + ' "$@"\n',
    'the installed command with one line added': (m, text) => text.replace('\n', '\n# my notes\n'),
    'the installed command with another Bun': (m, text) => text.replaceAll(/exec \S+ --no-env-file --config=\/dev\/null /g, 'exec /my-own/bun --no-env-file --config=/dev/null '),
  };
  test.each(Object.keys(scripts).flatMap((kind) => [[kind, 'installing again'], [kind, 'uninstalling']]))('%s is copied, and the copy named, before %s replaces or removes it', (kind, then) => {
    const m = setup('own-command');
    expect(m.install().status).toBe(0);
    const text = fs.readFileSync(m.command, 'utf8');
    const mine = scripts[kind](m, text);
    expect(mine).not.toBe(text);
    fs.writeFileSync(m.command, mine, { mode: 0o755 });
    const r = then === 'uninstalling' ? m.cli(['uninstall', '--yes']) : m.install();
    expect(r.status, r.out).toBe(0);
    const kept = keptCopy(r, m);
    expect(kept, r.out).toBeTruthy();
    expect(fs.readFileSync(kept, 'utf8')).toBe(mine);
  });

  test('a program that was there before the first install is copied, and the copy named', () => {
    const m = setup('command-before-install');
    fs.mkdirSync(path.dirname(m.command), { recursive: true });
    fs.writeFileSync(m.command, 'their program', { mode: 0o755 });
    const r = m.install();
    expect(r.status, r.out).toBe(0);
    const kept = keptCopy(r, m);
    expect(kept, r.out).toBeTruthy();
    expect(m.cli(['uninstall', '--yes']).status).toBe(0);
    expect(fs.readFileSync(kept, 'utf8')).toBe('their program');
  });

  test('a broken link there is copied, and does not stop an install or an uninstall', () => {
    const m = setup('command-broken-link');
    const link = () => { fs.rmSync(m.command, { force: true }); fs.mkdirSync(path.dirname(m.command), { recursive: true }); fs.symlinkSync('/not-mounted/gskills', m.command); };
    for (const go of [() => m.install(), () => m.cli(['uninstall', '--yes'])]) {
      link();
      const r = go();
      expect(r.status, r.out).toBe(0);
      const kept = keptCopy(r, m);
      expect(kept, r.out).toBeTruthy();
      expect(fs.readlinkSync(kept)).toBe('/not-mounted/gskills');
    }
  });

  test('a named pipe there is left alone', () => {
    const m = setup('command-pipe');
    fs.mkdirSync(path.dirname(m.command), { recursive: true });
    expect(run('mkfifo', [m.command], m.env).status).toBe(0);
    const r = m.install();
    expect(r.status, r.out).toBe(0);
    expect(m.cli(['uninstall', '--yes']).status).toBe(0);
    expect(fs.lstatSync(m.command).isFIFO()).toBe(true);
  });

  test('the command gskills wrote, by this or an earlier version, or for a Bun that has moved since, is still replaced and removed', () => {
    const m = setup('written-command', "my gskills' home");
    expect(m.install().status).toBe(0);
    const now = fs.readFileSync(m.command, 'utf8');
    const q = "'" + m.home.replaceAll("'", "'\\''");
    const v100 = '#!/bin/sh\n[ -n "$GSKILLS_HOME" ] || GSKILLS_HOME=' + q + "'\nexport GSKILLS_HOME\nexec " + now.match(/exec (\S+) /)[1] + " --no-env-file --config=/dev/null " + q + '/app/lib/install/cli.mjs\' "$@"\n';
    const v102 = now.replaceAll(' --tsconfig-override=/dev/null --env-file=/dev/null', '');
    expect(v102).not.toBe(now);
    const otherBun = now.replaceAll(/exec \S+ --no-env-file --config=\/dev\/null /g, 'exec /gone/bun --no-env-file --config=/dev/null ');
    expect(otherBun).not.toBe(now);
    const state = path.join(m.home, 'state.json');
    for (const old of [v100, v102, otherBun]) {
      fs.writeFileSync(m.command, old, { mode: 0o755 });
      const { command_digest: recorded, ...rest } = JSON.parse(fs.readFileSync(state, 'utf8'));
      expect(recorded).toBe(sha256(now));
      fs.writeFileSync(state, JSON.stringify(old !== otherBun ? rest : { ...rest, command_digest: sha256(old) }));
      const r = m.install();
      expect(r.status, r.out).toBe(0);
      expect(keptCopy(r, m)).toBeUndefined();
      expect(fs.readFileSync(m.command, 'utf8')).toBe(now);
    }
    const removed = m.cli(['uninstall', '--yes']);
    expect(removed.status, removed.out).toBe(0);
    expect(keptCopy(removed, m)).toBeUndefined();
    expect(fs.existsSync(m.command)).toBe(false);
  });
});

test('a sync whose installer fails names the reason and the fix, then finishes once it is fixed', () => {
  const m = setup('sync-failed');
  const v1 = publish(m.root, 'v1.0.0', 'skills-v1', { edit: noBrain });
  git(v1.origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
  const first = install(m.src, [...ARGS, '--release', 'v1.0.0', '--origin', v1.origin], m.env);
  expect(first.status, first.out).toBe(0);
  const flag = path.join(m.root, 'fail-now');
  fs.writeFileSync(flag, '');
  const from = "await progress.step('skills', async () => {";
  const v2 = publish(m.root, 'v1.1.0', 'skills-v2', {
    edit: (dir) => {
      noBrain(dir);
      const file = path.join(dir, 'lib', 'install', 'main.mjs');
      const text = fs.readFileSync(file, 'utf8');
      expect(text.split(from).length).toBe(2);
      fs.writeFileSync(file, text.replace(from, () => from + '\n  if (fs.existsSync(' + JSON.stringify(flag) + ")) throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'made-up reason', { fix: 'made-up fix' });\n"));
    },
  });
  git(v2.origin, 'tag', '-f', 'stable', 'v1.1.0^{}');
  const r = m.cli(['sync', '--yes', '--json']);
  expect(r.status, r.out).toBe(1);
  const { error } = JSON.parse(r.stderr.trim().split('\n').at(-1));
  expect(error.code).toBe('GSKILLS_SYNC_REEXEC_FAILED');
  expect(error.message).toContain('exited with status 1: made-up reason');
  expect(error.fix).toStartWith('made-up fix   Then run: ');
  fs.rmSync(flag);
  const again = m.cli(['sync', '--yes']);
  expect(again.status, again.out).toBe(0);
});

test('no message suggests a command that is gone', () => {
  const files = fs.readdirSync(path.join(REPO, 'lib', 'install'), { recursive: true }).filter((f) => f.endsWith('.mjs'));
  const lines = files.flatMap((f) => fs.readFileSync(path.join(REPO, 'lib', 'install', f), 'utf8').split('\n').filter((l) => /gskills rollback|--rollback|install\.mjs --resume|env, 'rollback'/.test(l) && !/^\s*\/\//.test(l)));
  expect(lines.filter((l) => !l.includes("a === '--rollback'"))).toEqual([]);
});
