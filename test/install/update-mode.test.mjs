import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { inferUpdateMode, normalizeSyncState, readSyncState, syncPaths, updateSyncState } from '../../lib/install/sync-state.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { bun, git, gskills, install, makeFakeGbrainShim, makeLinkedEnv, makeSource, publish, readJson, run, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const LINES = (home) => 'gskills 1.1.0 is out (you have 1.0.0).\nInstall it: ' + home('sync') + '    Always do this: ' + home('updates auto') + '    Stop telling me: ' + home('updates off');

function release(root, tag, fixture, edit) {
  const r = publish(root, tag, fixture, { edit: (dir) => {
    fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
    fs.appendFileSync(path.join(dir, 'lib', 'install', 'util.mjs'), '\n// ' + tag + '\n');
    edit?.(dir);
  } });
  git(r.origin, 'tag', '-f', 'stable', tag + '^{}');
  return r;
}

// A home whose crontab is a file, and where nothing runs in CI mode.
function home(name, edit) {
  const root = testDir(name);
  const bin = path.join(root, 'cron-bin');
  const crontab = path.join(root, 'crontab.txt');
  fs.mkdirSync(bin);
  const program = (n, text) => fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n' + text + '\n', { mode: 0o755 });
  program('crontab', 'if [ "$1" = "-l" ]; then [ -f "' + crontab + '" ] && cat "' + crontab + '" || { echo "no crontab" >&2; exit 1; }; else cat > "' + crontab + '"; fi');
  for (const n of ['systemctl', 'loginctl', 'launchctl']) program(n, 'exit 1');
  const linked = makeLinkedEnv(root, { GSKILLS_AUTO_UPDATE: '', CI: '' });
  const env = { ...linked, PATH: bin + ':' + makeFakeGbrainShim(root) + ':' + linked.PATH };
  const paths = gskillsPaths(env);
  const v1 = release(root, 'v1.0.0', 'skills-v1', edit);
  const src = makeSource(root, 'skills-v1', { name: 'runner' });
  const args = ['--release', 'v1.0.0', '--origin', v1.origin, '--yes', '--harness', 'claude-code,codex'];
  const put = (extra = [], e = env) => { const r = install(src, [...args, ...extra], e); expect(r.status, r.out).toBe(0); return r; };
  const hook = (harness = 'claude-code', e = env) => {
    const out = run(bun(), [path.join(paths.app, 'hooks', 'gskills-hook.mjs'), 'session-start', '--harness', harness], e, { input: JSON.stringify({ session_id: 's' + Math.random() }) }).stdout.trim();
    return out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
  };
  const jobs = () => (fs.existsSync(crontab) ? fs.readFileSync(crontab, 'utf8') : '');
  const config = () => readSyncState(paths, env).config;
  const checked = async () => {
    const file = path.join(paths.gskills, 'sync', 'update-check.json');
    for (let i = 0; i < 200 && !(fs.existsSync(file) && readJson(file).checked_at); i++) await Bun.sleep(100);
    return readJson(file);
  };
  return { root, env, paths, v1, put, hook, jobs, config, checked, crontab };
}

// What an install made before the choice existed left behind.
const before = ({ paths, env }, change) => updateSyncState(paths, env, (s) => {
  Object.assign(s.config, { updates: null, updates_source: null, mode: 'deterministic' });
  delete s.updates_note;
  change?.(s);
  return s;
});

test('a new install tells about a version once, in the background, and installs nothing', async () => {
  const h = home('updates-new');
  const { env, paths } = h;
  const first = h.put();
  expect(first.out).toContain('Updates: notify. ');
  expect(h.config()).toMatchObject({ updates: 'notify', updates_source: 'default', mode: 'check-only' });
  expect(h.jobs()).toBe('');
  expect(readSyncState(paths, env).schedule).toBeNull();

  const v2 = release(h.root, 'v1.1.0', 'skills-v2');
  expect(h.hook()).not.toContain('is out');
  expect((await h.checked()).offer).toMatchObject({ key: v2.commit, latest: '1.1.0', current: '1.0.0' });
  const { homeCommand } = await import('../../lib/install/util.mjs');
  const text = LINES((sub) => homeCommand(paths, env, sub));
  expect(h.hook()).toContain(text);
  expect(h.hook()).not.toContain('is out');
  expect(h.hook('codex')).not.toContain('is out');
  expect(gskills(['status'], env).out).not.toContain('is out');
  expect(readJson(paths.receipt).source.commit).toBe(h.v1.commit);

  fs.rmSync(path.join(paths.gskills, 'sync', 'update-told.json'));
  for (const quiet of [['status', '--json'], ['skills', 'resolve', '--text', 'hi'], ['mine', 'save'], ['updates']]) expect(gskills(quiet, env).stderr).not.toContain('is out');
  expect(gskills(['status'], { ...env, GSKILLS_AUTO_UPDATE: 'off' }).stderr).toBe('');
  const said = gskills(['status'], env);
  expect(said.stderr).toContain(text);
  expect(said.stdout).not.toContain('is out');
  expect(h.hook()).not.toContain('is out');

  const status = JSON.parse(gskills(['updates', '--json'], env).stdout).update_status;
  expect(status).toEqual({ schema_version: 1, product: 'gskills', current: '1.0.0', latest: '1.1.0', update_available: true, withdrawn: status.withdrawn, channel: 'stable', mode: 'notify', mode_source: 'default', checked_at: status.checked_at, held_reason: null, command: homeCommand(paths, env, 'sync') });

  const updated = gskills(['sync'], env);
  expect([0, 4, 6], updated.out).toContain(updated.status);
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(h.config()).toMatchObject({ updates: 'notify', updates_source: 'default' });
  expect(h.hook()).not.toContain('gskills now has one setting');

  fs.renameSync(h.v1.origin, h.v1.origin + '-gone');
  git(h.root, 'init', '-q', '--bare', h.v1.origin);
  fs.rmSync(path.join(h.v1.origin, 'HEAD'));
  const failed = gskills(['updates', '--json'], env);
  expect(failed.status).not.toBe(0);
  expect(JSON.parse(failed.stdout).update_status).toMatchObject({ update_available: null, withdrawn: null, held_reason: 'check_failed', current: '1.1.0', latest: null, command: null });
});

test('off, notify and auto each take one command, and the old settings and switches still work', () => {
  const h = home('updates-commands');
  const { env, paths } = h;
  h.put();
  const auto = gskills(['updates', 'auto'], env);
  expect(auto.status, auto.out).toBe(0);
  expect(auto.out).toContain('Updates: auto. ');
  expect(h.jobs()).toContain('# gskills-sync:');
  const { disabledFile } = syncPaths(paths, env);
  expect(gskills(['updates', 'off'], env).out).toContain('Updates: off. ');
  expect(h.jobs()).not.toContain('# gskills-sync:');
  expect(JSON.parse(gskills(['sync', 'run-scheduled', '--no-jitter', '--json'], env).stdout).status).toBe('disabled');
  expect(gskills(['doctor', '--json'], env).stdout).toContain('"updates_paused":null');
  fs.writeFileSync(disabledFile, '');
  const off = { ...env, GSKILLS_AUTO_UPDATE: 'off' };
  const held = gskills(['updates', 'auto'], off);
  expect(held.out).toContain('Updates: off. ');
  expect(held.out).toContain('unset GSKILLS_AUTO_UPDATE');
  expect(fs.existsSync(disabledFile)).toBe(false);
  expect(h.config().updates).toBe('auto');
  expect(JSON.parse(gskills(['updates', '--json'], off).stdout).update_status).toMatchObject({ mode: 'off', mode_source: 'env' });

  expect(gskills(['sync', 'config', '--mode', 'check-only'], env).status).toBe(0);
  expect(h.config().updates).toBe('notify');
  expect(h.jobs()).not.toContain('# gskills-sync:');
  expect(gskills(['sync', 'config', '--mode', 'deterministic'], env).status).toBe(0);
  expect(h.config().updates).toBe('auto');
  expect(h.jobs()).toContain('# gskills-sync:');
  expect(gskills(['sync', 'schedule', 'off'], env).status).toBe(0);
  expect(h.config().updates).toBe('off');
  expect(gskills(['sync', 'config', '--mode', 'deterministic'], env).out).toContain('Updates stay off.');
  expect(h.config().updates).toBe('off');
  expect(gskills(['sync', 'schedule', 'on', '--every', '12h'], env).status).toBe(0);
  expect(h.config()).toMatchObject({ updates: 'auto', interval_hours: 12 });
  expect(gskills(['sync', 'config', '--channel', 'latest'], env).status).toBe(0);
  expect(h.config().channel).toBe('main');
  const untouched = snapshot(paths.gskills);
  gskills(['updates', '--json'], env);
  expect(snapshot(paths.gskills)).toEqual(untouched);
});

test('an update keeps what each install did, says so once, and turns nothing on that was off', () => {
  const h = home('updates-kept');
  const { env, paths } = h;
  h.put();
  const settle = (extra = []) => {
    const out = h.put(extra).out;
    const { updates, updates_source: source } = h.config();
    expect(h.put().out).not.toContain('gskills now has one setting');
    return { out, updates, source };
  };
  const said = 'gskills now has one setting for its own updates. ';

  gskills(['updates', 'auto'], env);
  before(h);
  expect(settle()).toMatchObject({ updates: 'auto', source: 'kept', out: expect.stringContaining(said + 'Nothing changed for you: this install updated itself') });
  expect(h.jobs()).toContain('# gskills-sync:');

  before(h, (s) => { s.config.mode = 'check-only'; });
  expect(settle()).toMatchObject({ updates: 'notify', source: 'kept', out: expect.stringContaining(said + 'What changed for you: gskills now tells you once') });
  expect(h.jobs()).not.toContain('# gskills-sync:');

  before(h);
  expect(readSyncState(paths, env).schedule.removed_at).toBeTruthy();
  expect(settle()).toMatchObject({ updates: 'off', source: 'kept', out: expect.stringContaining(said + 'Nothing changed for you: updates were off here') });
  expect(h.jobs()).toBe('');

  gskills(['updates', 'auto'], env);
  before(h);
  fs.writeFileSync(h.crontab, '# ' + h.jobs());
  expect(settle()).toMatchObject({ updates: 'off', source: 'kept' });

  before(h, (s) => { s.schedule = null; });
  expect(settle()).toMatchObject({ updates: 'off', source: 'assumed' });

  before(h, (s) => { s.schedule = { enabled: false, backend: 'session-fallback' }; });
  expect(settle()).toMatchObject({ updates: 'notify', source: 'assumed' });
  expect(h.jobs()).toBe('');
});

test('an automatic update from an install without the choice stays automatic, and the next session says so', () => {
  const h = home('updates-scheduled');
  const { env, paths } = h;
  h.put();
  gskills(['updates', 'auto'], env);
  before(h, (s) => { s.config.soak_hours = 0; });
  const v2 = release(h.root, 'v1.1.0', 'skills-v2');
  const tick = gskills(['sync', 'run-scheduled', '--no-jitter'], env);
  expect([0, 4, 6], tick.out).toContain(tick.status);
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(h.config()).toMatchObject({ updates: 'auto', updates_source: 'kept', mode: 'deterministic' });
  expect(h.jobs()).toContain('# gskills-sync:');
  expect(h.hook()).toContain('Nothing changed for you: this install updated itself');
  expect(h.hook()).not.toContain('gskills now has one setting');
});

test('--no-schedule and an off switch keep a new install quiet, and a job set up by hand updates only an install from before the choice', () => {
  const h = home('updates-opt-out');
  h.put(['--no-schedule']);
  expect(h.config()).toMatchObject({ updates: 'off', updates_source: 'assumed' });
  h.hook();
  expect(fs.existsSync(path.join(h.paths.gskills, 'sync', 'update-check.json'))).toBe(false);
  updateSyncState(h.paths, h.env, (s) => { s.config.soak_hours = 0; return s; });
  const v2 = release(h.root, 'v1.1.0', 'skills-v2');
  const tick = () => { gskills(['sync', 'run-scheduled', '--no-jitter'], h.env); return readJson(h.paths.receipt).source.commit; };
  expect(tick()).toBe(h.v1.commit);
  expect(h.config().updates).toBe('off');
  updateSyncState(h.paths, h.env, (s) => { Object.assign(s.config, { updates: 'notify', updates_source: 'default', mode: 'check-only' }); return s; });
  expect(tick()).toBe(h.v1.commit);
  expect(h.config().updates).toBe('notify');
  before(h);
  h.put(['--no-schedule']);
  expect(h.config()).toMatchObject({ updates: 'off', updates_source: 'assumed' });
  expect(tick()).toBe(v2.commit);
  expect(h.config().updates).toBe('auto');

  const off = home('updates-opt-out-env');
  off.put([], { ...off.env, GSKILLS_UPDATE_CHECK: 'off' });
  expect(readSyncState(off.paths, off.env).config.updates).toBeNull();
  expect(gskills(['updates', '--json'], off.env).stdout).toContain('"mode":"off"');

  const forced = home('updates-forced');
  forced.put(['--force-schedule']);
  expect(forced.config().updates).toBe('auto');
  expect(forced.jobs()).toContain('# gskills-sync:');
});

describe('what an older gskills left', () => {
  const of = (state, opts) => inferUpdateMode(normalizeSyncState(state), opts).mode;
  test('decides the choice', () => {
    expect(of({ schedule: { enabled: true, backend: 'cron' } })).toBe('auto');
    expect(of({ schedule: { enabled: true, backend: 'cron' } }, { jobGone: true })).toBe('off');
    expect(of({ schedule: { enabled: true, backend: 'cron' }, config: { mode: 'check-only' } })).toBe('notify');
    expect(of({ schedule: { enabled: false, removed_at: 'x' }, config: { mode: 'check-only' } })).toBe('off');
    expect(of({ schedule: null }, { scheduled: true })).toBe('auto');
    expect(of({ schedule: null })).toBe('off');
    expect(of({}, { fresh: true })).toBe('notify');
  });
});

describe('a version that was called back', () => {
  // An install of v1.1.0 with an edit, a skill of the user's own and one turned
  // off, after v1.1.0 was called back and stable points at v1.0.0 again.
  function calledBack(name, { mode = 'notify', args = [], stable = 'v1.0.0', older } = {}) {
    const h = home(name, older);
    const { env, paths } = h;
    const v2 = release(h.root, 'v1.1.0', 'skills-v2');
    h.put(['--release', 'v1.1.0', ...args]);
    gskills(['updates', mode], env);
    const edited = path.join(paths.skills, 'fixture-plain-helper', 'my-notes.md');
    fs.writeFileSync(edited, 'MY EDIT\n');
    const own = path.join(env.HOME, '.claude', 'skills', 'my-own', 'SKILL.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '---\nname: my-own\ndescription: Mine.\n---\nMine.\n');
    const off = gskills(['skills', 'off', 'fixture-meeting-prep'], { ...env, CI: 'true' });
    expect(off.status, off.out).toBe(0);
    git(h.v1.origin, 'tag', 'withdrawn/v1.1.0', 'v1.1.0^{}');
    git(h.v1.origin, 'tag', '-f', 'stable', stable + '^{}');
    fs.rmSync(path.join(paths.gskills, 'sync', 'update-check.json'), { force: true });
    const commit = () => readJson(paths.receipt).source.commit;
    const kept = () => {
      expect(fs.readFileSync(edited, 'utf8')).toBe('MY EDIT\n');
      expect(fs.readFileSync(own, 'utf8')).toContain('Mine.');
      expect(fs.existsSync(path.join(paths.skills, 'fixture-meeting-prep'))).toBe(false);
      expect(gskills(['doctor'], env).status).toBe(0);
    };
    return { ...h, v2, commit, kept };
  }
  const status = (h) => JSON.parse(gskills(['updates', '--json'], h.env).stdout).update_status;

  test('notify offers the current one once, although it is older, and gskills sync goes back to it', async () => {
    const h = calledBack('withdrawn-notify');
    h.hook();
    await h.checked();
    const said = h.hook();
    expect(said).toContain('gskills 1.1.0, which you have, was called back. The current version is 1.0.0.');
    expect(h.hook()).not.toContain('called back');
    expect(status(h)).toMatchObject({ current: '1.1.0', latest: '1.0.0', update_available: true, withdrawn: true, held_reason: null });
    expect(h.commit()).toBe(h.v2.commit);
    expect(gskills(['sync', '--check'], h.env)).toMatchObject({ status: 10, stdout: expect.stringContaining('was called back') });
    const back = gskills(['sync'], h.env);
    expect([0, 4, 6], back.out).toContain(back.status);
    expect(h.commit()).toBe(h.v1.commit);
    h.kept();
    expect(h.config().updates).toBe('notify');
    expect(status(h)).toMatchObject({ current: '1.0.0', latest: '1.0.0', update_available: false, withdrawn: false });
  });

  test('auto goes back without the wait, and still waits for a newer one', () => {
    const h = calledBack('withdrawn-auto', { mode: 'auto' });
    const tick = () => gskills(['sync', 'run-scheduled', '--no-jitter'], h.env);
    const v3 = release(h.root, 'v1.2.0', 'skills-v2');
    expect(tick().out).toContain('soak window');
    expect(status(h).held_reason).toBe('waiting_period');
    git(h.v1.origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    expect(status(h).held_reason).toBeNull();
    const back = tick();
    expect([0, 4, 6], back.out).toContain(back.status);
    expect(h.commit()).toBe(h.v1.commit);
    h.kept();
    expect(h.jobs()).toContain('# gskills-sync:');
    git(h.v1.origin, 'tag', 'withdrawn/v1.2.0', v3.commit);
    git(h.v1.origin, 'tag', '-f', 'stable', v3.commit);
    expect(tick().out).toContain('was called back, and there is no other one yet');
    expect(gskills(['sync'], h.env)).toMatchObject({ status: 0, stdout: expect.stringContaining('Nothing was changed') });
    expect(gskills(['updates'], h.env).stdout).toContain('was called back, and there is no other one yet');
    expect(status(h)).toMatchObject({ latest: null, update_available: false, withdrawn: false });
    expect(h.commit()).toBe(h.v1.commit);
  });

  test('a pinned install is only told, and nothing is offered while stable is the one called back', () => {
    const h = calledBack('withdrawn-pin', { mode: 'auto', stable: 'v1.1.0' });
    updateSyncState(h.paths, h.env, (s) => { s.config.soak_hours = 0; return s; });
    expect(status(h)).toMatchObject({ latest: null, update_available: false, withdrawn: true });
    gskills(['sync', 'run-scheduled', '--no-jitter'], h.env);
    expect(h.commit()).toBe(h.v2.commit);
    git(h.v1.origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    const receipt = readJson(h.paths.receipt);
    receipt.source.commit_pinned = true;
    fs.writeFileSync(h.paths.receipt, JSON.stringify(receipt));
    gskills(['sync', 'run-scheduled', '--no-jitter'], h.env);
    expect(h.commit()).toBe(h.v2.commit);
    expect(h.hook()).toContain('gskills v1.1.0, which this install is pinned to, was called back. The current release is v1.0.0.');
    expect(status(h)).toMatchObject({ update_available: true, withdrawn: true, held_reason: 'pinned' });
  });

  test('is not finished when only its skills were installed so far', () => {
    const h = calledBack('withdrawn-frozen', { stable: 'v1.1.0' });
    updateSyncState(h.paths, h.env, (s) => { s.pending_runtime_upgrade = { commit: h.v2.commit }; return s; });
    expect(gskills(['sync'], h.env)).toMatchObject({ status: 0, stdout: expect.stringContaining('Nothing was changed') });
  });

  test('is refused by name, also as stable, before anything changes', () => {
    const h = calledBack('withdrawn-named', { stable: 'v1.1.0' });
    const before = snapshot(h.paths.skills);
    for (const tag of ['v1.1.0', 'stable']) {
      const r = install(path.join(h.root, 'src-runner'), ['--release', tag, '--origin', h.v1.origin, '--yes', '--harness', 'claude-code,codex'], h.env);
      expect(r.status).toBe(1);
      expect(r.out).toContain('GSKILLS_RELEASE_WITHDRAWN');
    }
    expect(snapshot(h.paths.skills)).toEqual(before);
  });

  // A gskills from before versions could be called back.
  const unaware = (dir) => {
    const file = path.join(dir, 'lib', 'install', 'release.mjs');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("'withdrawn/'", "'unknown/'"));
  };
  test.each([['runtime', 'touch', false], ['skills', 'touch', false], ['receipt', 'touch', false], ['skills', 'touch', true], ['receipt', 'touch', true]])('going back, killed in %s (at %s, to a gskills that cannot call back: %p), is finished by gskills sync', (step, at, old) => {
    const h = calledBack('withdrawn-killed-' + step, { older: old ? unaware : undefined });
    const killed = gskills(['sync'], { ...h.env, BUN_OPTIONS: '--preload=' + path.join(import.meta.dir, 'interrupt.mjs'), GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });
    expect(readJson(h.paths.unfinished).step, killed.out).toBe(step);
    const again = gskills(['sync'], h.env);
    expect([0, 4, 6], again.out).toContain(again.status);
    expect(fs.existsSync(h.paths.unfinished)).toBe(false);
    expect(h.commit()).toBe(h.v1.commit);
    h.kept();
  });
});
