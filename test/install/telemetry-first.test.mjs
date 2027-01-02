// Who starts with usage counts on: a clearly new install outside Europe, after
// it showed the notice. Everybody else stays off until they say yes.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_NOTICE, AGENT_QUESTION, neverHere, NOTICE, QUESTION } from '../../lib/install/telemetry-first.mjs';
import { readChoice } from '../../lib/install/telemetry.mjs';
import { asksFirst, shortLived } from '../../lib/install/telemetry-where.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { REPO, run, testDir } from './helpers.mjs';
import { machine, withinOneDay } from './telemetry-helpers.mjs';

setDefaultTimeout(300_000);
const today = () => new Date().toISOString().slice(0, 10);
const UNASKED = QUESTION.replace('Send these counts? [y/N]', 'Send these counts?\nUsage counts are off. Turn them on: gskills telemetry anonymous');

// What a person does in the days after an install, on a day it could be sent.
async function useIt(m, e = m.env) {
  await m.gskills(['doctor'], e);
  await m.use('gsk:qr-code', e);
  if (m.choice()?.send_after) m.tomorrow();
  await m.hook('session-start', { session_id: 's9' }, e);
}
const nothing = async (m) => { expect(await m.settled()).toBe(0); expect(m.events()).toEqual([]); };

test('a new install outside Europe shows the notice, sends nothing that day, and these exact bytes after it', async () => {
  await withinOneDay();
  const m = machine('telemetry-new');
  const { origin } = m.release('v1.0.0');
  const r = await m.install(['--release', 'v1.0.0', '--origin', origin, '--yes']);
  expect(r.status, r.out).toBe(0);
  expect(r.out).toContain('\n' + NOTICE + '\n');
  expect(r.out.trimEnd().endsWith(AGENT_NOTICE)).toBe(true);
  expect(r.out).toContain('.bun/bin/gskills telemetry off\n');
  expect(m.choice()).toEqual({ schema: 1, choice: 'anonymous', by: 'install', chosen_at: expect.any(String), send_after: expect.any(String) });
  await m.use('gsk:qr-code');
  await m.gskills(['status']);
  await m.hook('session-start', { session_id: 's1' });
  expect(await m.settled(), 'nothing leaves on the day of the install').toBe(0);
  m.tomorrow();
  await m.hook('session-start', { session_id: 's2' });
  const got = await m.sent();
  expect(got.map((x) => x.body)).toEqual(['{"v":1,"tier":"anonymous","os":"' + process.platform + '","arch":"' + process.arch + '","events":['
    + '{"day":"' + today() + '","version":"1.0.0","event":"install","ok":true},'
    + '{"day":"' + today() + '","version":"1.0.0","event":"skills","counts":{"qr-code":1}}]}']);
});

test('a person at a terminal sees the notice without the line for agents', async () => {
  const m = machine('telemetry-person');
  const r = await m.person('');
  expect(r.status, r.out).toBe(0);
  expect(r.out).toContain(NOTICE);
  expect(r.out).not.toContain('Agent:');
  expect(m.choice().choice).toBe('anonymous');
});

test('with gskills on PATH the notice needs no other command', async () => {
  const m = machine('telemetry-path');
  const r = await m.install(['--yes'], { ...m.env, PATH: path.join(m.env.HOME, '.bun', 'bin') + ':' + m.env.PATH });
  expect(r.out).toContain(NOTICE + '\n' + AGENT_NOTICE);
});

test('with --json the notice is on standard error, and the counts stay off when nobody could have read it there', async () => {
  for (const [to, choice] of [['>/dev/null', 'anonymous'], ['2>/dev/null', undefined]]) {
    const m = machine('telemetry-json');
    const r = run('/bin/sh', ['-c', 'exec "$@" ' + to, 'sh', process.execPath, path.join(m.src, 'install.mjs'), '--standalone', '--harness', 'claude-code', '--yes', '--json'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(r.stderr.includes(NOTICE)).toBe(choice === 'anonymous');
    expect(m.choice()?.choice).toBe(choice);
  }
});

describe('somebody from before stays off', () => {
  test('an upgrade with no saved answer', async () => {
    const m = machine('telemetry-upgrade');
    const { origin } = m.release('v1.0.0');
    await m.install(['--release', 'v1.0.0', '--origin', origin, '--yes'], { ...m.env, CI: '1' });
    expect(fs.existsSync(m.file(''))).toBe(false);
    m.release('v1.1.0');
    const sync = await m.gskills(['sync']);
    expect(sync.out).not.toContain('counts how');
    const again = await m.install(['--release', 'v1.1.0', '--origin', origin, '--yes']);
    expect(again.status, again.out).toBe(0);
    expect(again.out).not.toContain('counts how');
    expect(m.choice()).toBeNull();
    await useIt(m);
    await nothing(m);
  });

  test('off, then an upgrade, then an uninstall and a new install', async () => {
    const m = machine('telemetry-first-off');
    const { origin } = m.release('v1.0.0');
    const from = ['--release', 'v1.0.0', '--origin', origin, '--yes'];
    await m.install(from);
    expect(m.choice().choice).toBe('anonymous');
    await m.gskills(['telemetry', 'off']);
    const off = m.choice();
    m.release('v1.1.0');
    await m.gskills(['sync']);
    expect(m.choice()).toEqual(off);
    await m.gskills(['uninstall', '--yes']);
    const again = await m.install(from);
    expect(again.out).not.toContain('counts how');
    expect(m.choice()).toEqual(off);
    await useIt(m);
    await nothing(m);
  });

  test('an install over an old state, also a broken one', async () => {
    for (const make of [
      (m) => fs.mkdirSync(m.paths.gskills, { recursive: true }),
      (m) => { fs.mkdirSync(path.join(m.paths.gskills, 'mine'), { recursive: true }); },
      (m) => { fs.mkdirSync(m.file(''), { recursive: true }); fs.writeFileSync(m.file('choice.json'), '{'); },
      (m) => { fs.mkdirSync(path.join(m.env.HOME, 'gskills-kept-20260101'), { recursive: true }); },
    ]) {
      const m = machine('telemetry-old-state');
      make(m);
      const r = await m.install(['--yes']);
      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain('counts how');
      expect(readChoice(m.paths)).toBeNull();
      await m.gskills(['doctor']);
      await m.use('gsk:qr-code');
      await m.hook('session-start', { session_id: 's1' });
      await nothing(m);
    }
  });

  test('an uninstall from another folder, then an install in the usual one', async () => {
    const m = machine('telemetry-other-home');
    const other = { ...m.env, GSKILLS_HOME: path.join(m.env.HOME, 'my-skills') };
    expect((await m.install(['--yes'], { ...other, CI: '1' })).status).toBe(0);
    const gone = await m.gskills(['uninstall', '--yes'], other);
    expect(gone.status, gone.out).toBe(0);
    fs.rmSync(other.GSKILLS_HOME, { recursive: true });
    const r = await m.install(['--yes']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('counts how');
    expect(m.choice()).toBeNull();
  });

  test('a first install that failed, and the one that then worked', async () => {
    const m = machine('telemetry-retry');
    expect((await m.install(['--release', 'v9.9.9', '--origin', path.join(m.root, 'none'), '--yes'])).status).not.toBe(0);
    if (fs.existsSync(m.paths.gskills)) {
      await m.install(['--yes']);
      expect(m.choice()).toBeNull();
    }
  });

  test('every trace that an earlier gskills leaves outside its folder', () => {
    const root = testDir('telemetry-traces');
    const env = { HOME: root };
    const paths = gskillsPaths(env);
    const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    expect(neverHere(paths, env)).toBe(true);
    put(paths.claudeSettings, '{"permissions":{}}');
    put(paths.codexConfig, '[projects."/x/gskills"]\ntrust_level = "trusted"\n');
    expect(neverHere(paths, env)).toBe(true);
    const hook = 'bun /x/app/hooks/gskills-hook.mjs session-start';
    for (const file of [paths.claudeSettings, paths.codexHooks, paths.codexConfig, paths.hermesConfig, paths.grokPluginRegistry, paths.museSettings, paths.geminiSettings, paths.gbrainConfig, path.join(root, '.openclaw', 'openclaw.json'), path.join(paths.claudePlugins, 'installed_plugins.json')]) {
      const was = fs.existsSync(file) ? fs.readFileSync(file) : null;
      put(file, hook);
      expect(neverHere(paths, env), file).toBe(false);
      if (was) fs.writeFileSync(file, was); else fs.rmSync(file);
      expect(neverHere(paths, env), file).toBe(true);
    }
    for (const file of [path.join(paths.bunBin, 'gskills'), path.join(root, '.gskills-old', 'x'), path.join(root, '.local', 'state', 'gskills', 'x'), path.join(root, '.config', 'systemd', 'user', 'gskills-sync-1.timer')]) {
      put(file, 'x');
      expect(neverHere(paths, env), file).toBe(false);
      fs.rmSync(file.endsWith('/x') ? path.dirname(file) : file, { recursive: true });
      expect(neverHere(paths, env), file).toBe(true);
    }
    fs.mkdirSync(path.join(paths.claude, 'skills'), { recursive: true });
    fs.symlinkSync('/x/gskills/skills/qr-code', path.join(paths.claude, 'skills', 'qr-code'));
    expect(neverHere(paths, env)).toBe(false);
    fs.rmSync(path.join(paths.claude, 'skills'), { recursive: true });
    fs.rmSync(paths.claudeSettings);
    fs.mkdirSync(paths.claudeSettings);
    expect(neverHere(paths, env), 'a settings file that cannot be read').toBe(false);
  });
});

describe('off without a word', () => {
  for (const [name, extra, args, setup] of [
    ['CI', { CI: 'true' }],
    ['DO_NOT_TRACK', { DO_NOT_TRACK: '1' }],
    ['a cloud agent\'s machine', { CAPY_EXAMPLE: 'x' }],
    ['Codespaces', { CODESPACES: 'true' }],
    ['a container', {}, [], (m) => fs.writeFileSync(path.join(m.machineRoot, '.dockerenv'), '')],
    ['a container by its disk', {}, [], (m) => fs.writeFileSync(path.join(m.machineRoot, 'proc', 'mounts'), 'overlay / overlay rw 0 0\n')],
    ['--quiet', {}, ['--quiet']],
    ['--dry-run', {}, ['--dry-run']],
  ]) test(name, async () => {
    const m = machine('telemetry-silent');
    setup?.(m);
    const e = { ...m.env, ...extra };
    const r = await m.install(['--yes', ...(args ?? [])], e);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('gskills count');
    expect(m.choice()).toBeNull();
    if (name === '--dry-run') return;
    await useIt(m, e);
    await useIt(m);
    await nothing(m);
    expect((await m.install(['--yes'])).out, 'a later install is not a new one').not.toContain('gskills count');
    expect(m.choice()).toBeNull();
  });
});

describe('Europe is asked', () => {
  for (const [answer, tz, choice] of [['y', 'Europe/Berlin', 'anonymous'], ['n', 'Europe/Berlin', 'off'], ['', 'Europe/London', 'off'], ['^D', 'Europe/Berlin', 'off'], ['^C', 'Europe/Berlin', 'off'], ['yes', 'UTC', 'anonymous']]) {
    test(tz + ' and ' + JSON.stringify(answer) + ' is ' + choice, async () => {
      const m = machine('telemetry-ask');
      const e = { ...m.env, TZ: tz };
      const r = await m.person(answer, [], e);
      expect(r.out).toContain(QUESTION);
      expect(r.out).not.toContain('Agent:');
      expect(m.choice()).toMatchObject({ choice, by: choice === 'off' ? 'install' : 'user' });
      if (choice === 'off') { await useIt(m, e); return await nothing(m); }
      expect(await m.settled()).toBe(0);
      await useIt(m, e);
      expect((await m.sent()).length).toBe(1);
    });
  }

  for (const tz of ['Europe/Berlin', 'Europe/London', 'UTC', '', undefined, 'Nowhere/Land']) test('an agent with ' + tz + ' gets the question to pass on, and the counts are off', async () => {
    const m = machine('telemetry-ask-agent');
    const e = { ...m.env, TZ: tz };
    if (tz === undefined) { delete e.TZ; if (!asksFirst(Intl.DateTimeFormat('en', { timeZone: undefined }).resolvedOptions().timeZone)) return; }
    const r = await m.install(['--yes'], e);
    expect(r.out).toContain('\n' + UNASKED + '\n');
    expect(r.out).not.toContain('[y/N]');
    expect(r.out.trimEnd().endsWith(AGENT_QUESTION)).toBe(true);
    expect(m.choice()).toMatchObject({ choice: 'off', by: 'install' });
    await useIt(m, e);
    await nothing(m);
  });

  test('a person who types the command with --yes is not asked, and reads how to turn the counts on', async () => {
    const m = machine('telemetry-ask-yes');
    const e = { ...m.env, TZ: 'Europe/Berlin' };
    const r = await m.person('y', ['--yes'], e);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('\n' + UNASKED + '\n');
    expect(r.out).not.toContain('[y/N]');
    expect(m.choice()).toMatchObject({ choice: 'off', by: 'install' });
    await useIt(m, e);
    await nothing(m);
  });

  test('without --yes an agent gets the question as it was', async () => {
    const m = machine('telemetry-ask-agent-terminal');
    const r = await m.person('', [], { ...m.env, TZ: 'Europe/Berlin', CLAUDECODE: '1' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('\n' + QUESTION + '\n');
    expect(r.out.trimEnd().endsWith(AGENT_QUESTION)).toBe(true);
    expect(m.choice()).toMatchObject({ choice: 'off', by: 'install' });
  });

  test('counts that started by themselves stop when the home moves to Europe or into a container', async () => {
    const m = machine('telemetry-moved');
    await m.install(['--yes']);
    m.tomorrow();
    const europe = { ...m.env, TZ: 'Europe/Paris' };
    await useIt(m, europe);
    await useIt(m, { ...m.env, CODESPACES: 'true' });
    expect(await m.settled()).toBe(0);
    expect((await m.gskills(['telemetry'], europe)).out).toContain('nobody said yes');
    await m.gskills(['telemetry', 'anonymous'], europe);
    await useIt(m, europe);
    expect((await m.sent()).length).toBe(1);
  });
});

test('the time zones that are asked first', () => {
  for (const z of ['Europe/Berlin', 'Europe/London', 'Europe/Zurich', 'Europe/Oslo', 'Europe/Istanbul', 'Atlantic/Reykjavik', 'Atlantic/Canary', 'Atlantic/Madeira', 'Atlantic/Azores', 'Atlantic/Faroe', 'Asia/Nicosia', 'Asia/Famagusta', 'Africa/Ceuta', 'Arctic/Longyearbyen', 'America/Martinique', 'Indian/Reunion', 'UTC', 'Etc/UTC', 'Etc/GMT+8', 'GMT', 'CET', 'WET', 'GB', 'Eire', '', null, 'Somewhere']) expect(asksFirst(z), String(z)).toBe(true);
  for (const z of ['America/Los_Angeles', 'America/New_York', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince', 'Asia/Tokyo', 'Asia/Kolkata', 'Africa/Lagos', 'Australia/Sydney', 'Pacific/Auckland', 'Atlantic/Bermuda', 'Indian/Maldives']) expect(asksFirst(z), z).toBe(false);
});

test('a home in a temporary folder is short-lived, whatever the test root says without a stand-in server', () => {
  const root = testDir('telemetry-temp');
  const env = { HOME: root, GSKILLS_TELEMETRY_TEST_ROOT: root };
  expect(shortLived(gskillsPaths(env), env)).toBe(true);
  expect(shortLived(gskillsPaths(env), { ...env, GSKILLS_TELEMETRY_URL: 'https://example.com/' })).toBe(true);
  expect(shortLived(gskillsPaths(env), { ...env, GSKILLS_TELEMETRY_URL: 'http://127.0.0.1:1/' })).toBe(false);
});

test('docs/telemetry.md shows the notice and the question word for word', () => {
  const page = fs.readFileSync(path.join(REPO, 'docs', 'telemetry.md'), 'utf8');
  for (const text of [NOTICE, QUESTION]) expect(page).toContain('```text\n' + text + '\n```');
});
