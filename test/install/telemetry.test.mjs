// Usage counts: who sends, when, and every byte that leaves, against a stand-in
// for the server on this machine.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { blockedBy, count, readChoice, saveChoice, send, startSend } from '../../lib/install/telemetry.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { readJson, REPO, testDir } from './helpers.mjs';
import { DAY, machine, standIn, withinOneDay } from './telemetry-helpers.mjs';

setDefaultTimeout(300_000);
const today = () => new Date().toISOString().slice(0, 10);
const OS = process.platform;
const ARCH = process.arch;

// A home with only what the counts read, for the rules that need no install.
function small(label) {
  const root = testDir(label);
  const server = standIn();
  const env = { HOME: root, GSKILLS_HOME: path.join(root, '.gskills'), GSKILLS_TELEMETRY_URL: server.url };
  const paths = gskillsPaths(env);
  const file = (n) => path.join(paths.gskills, 'telemetry', n);
  const ready = (choice = 'anonymous') => { saveChoice(paths, choice, 'user', Date.now() - 2 * DAY); };
  return { root, env, paths, server, file, ready };
}

test('an install turned on by hand sends one report a day, and these exact bytes', async () => {
  await withinOneDay();
  const m = machine('telemetry-bytes', { TZ: 'Europe/Berlin' });
  const { origin } = m.release('v1.0.0');
  const from = ['--release', 'v1.0.0', '--origin', origin, '--yes'];
  expect((await m.install(from)).status).toBe(0);
  expect((await m.gskills(['telemetry', 'anonymous'])).status).toBe(0);
  expect(m.choice()).toMatchObject({ choice: 'anonymous', by: 'user' });
  expect(m.choice().id).toBeUndefined();

  expect((await m.install(from)).status).toBe(0);
  await m.gskills(['doctor']);
  await m.gskills(['doctor']);
  fs.mkdirSync(path.join(m.paths.skills, 'my-private-skill'));
  fs.writeFileSync(path.join(m.paths.skills, 'my-private-skill', 'SKILL.md'), '---\nname: my-private-skill\ndescription: Private.\n---\n');
  for (const s of ['gsk:qr-code', 'gsk:qr-code', 'gsk:archive-data', 'gsk:my-private-skill', 'gsk:fixture-meeting-prep', 'acme:qr-code', 'qr-code']) await m.use(s);
  const v2 = m.release('v1.1.0');
  const sync = await m.gskills(['sync']);
  expect([0, 4, 6], sync.out).toContain(sync.status);
  fs.renameSync(v2.origin, v2.origin + '-gone');
  await m.gskills(['sync']);
  await m.hook('session-start', { session_id: 's1' });
  expect(await m.settled(), 'nothing leaves on the day of the choice').toBe(0);

  m.tomorrow();
  const shown = JSON.parse((await m.gskills(['telemetry', 'show', '--json'])).out).telemetry;
  await m.hook('session-start', { session_id: 's2' });
  const got = await m.sent();
  await m.gskills(['status']);
  await m.hook('session-start', { session_id: 's3' });
  expect(await m.settled(), 'at most one report a day').toBe(1);

  const day = today();
  const body = '{"v":1,"tier":"anonymous","os":"' + OS + '","arch":"' + ARCH + '","events":['
    + '{"day":"' + day + '","version":"1.0.0","event":"install","ok":true},'
    + '{"day":"' + day + '","version":"1.0.0","event":"doctor","result":"' + shown.next.events[1].result + '"},'
    + '{"day":"' + day + '","version":"1.0.0","event":"skills","counts":{"qr-code":2,"archive-data":1}},'
    + '{"day":"' + day + '","version":"1.1.0","event":"update","ok":true,"from":"1.0.0","to":"1.1.0"},'
    + '{"day":"' + day + '","version":"1.1.0","event":"update","ok":false,"from":"1.1.0","to":null}]}';
  expect(got[0].body).toBe(body);
  expect(JSON.stringify(shown.next)).toBe(body);
  expect(got[0]).toMatchObject({ method: 'POST', path: '/ingest' });
  const { host, 'content-length': length, 'accept-encoding': enc, ...headers } = got[0].headers;
  expect(headers).toEqual({ 'content-type': 'application/json', 'user-agent': 'gskills', accept: '*/*', connection: 'keep-alive' });
  expect(Number(length)).toBe(Buffer.byteLength(body));
  const last = JSON.parse((await m.gskills(['telemetry', '--json'])).out).telemetry.last_sent;
  expect(last).toMatchObject({ outcome: 'sent', body });
  const text = (await m.gskills(['telemetry', 'show'])).out;
  expect(text).toContain(body);
  expect(text).toContain('already tried in the last 24 hours');
});

test('an install nobody turned on counts and sends nothing, through installs, updates and hooks', async () => {
  const m = machine('telemetry-untouched');
  const { origin } = m.release('v1.0.0');
  expect((await m.install(['--release', 'v1.0.0', '--origin', origin, '--yes'], { ...m.env, CI: 'true' })).status).toBe(0);
  fs.rmSync(path.join(m.paths.gskills, 'telemetry'), { recursive: true, force: true });
  m.release('v1.1.0');
  await m.gskills(['sync']);
  expect((await m.install(['--release', 'v1.1.0', '--origin', origin, '--yes'])).status).toBe(0);
  await m.gskills(['doctor']);
  await m.use('gsk:qr-code');
  await m.hook('session-start', { session_id: 's1' });
  expect((await m.gskills(['telemetry'])).out).toContain('Usage counts are off.');
  expect(await m.settled()).toBe(0);
  expect(fs.existsSync(path.join(m.paths.gskills, 'telemetry'))).toBe(false);
});

test('off stays off through an update, a reinstall, and an uninstall followed by an install', async () => {
  const m = machine('telemetry-off', { TZ: 'Europe/Berlin' });
  const { origin } = m.release('v1.0.0');
  const from = ['--release', 'v1.0.0', '--origin', origin, '--yes'];
  await m.install(from);
  await m.gskills(['telemetry', 'anonymous']);
  await m.use('gsk:qr-code');
  expect(m.events()).toHaveLength(1);
  expect((await m.gskills(['telemetry', 'off'])).out).toContain('Usage counts are off.');
  expect(m.events()).toEqual([]);
  const off = m.choice();
  expect(off).toMatchObject({ choice: 'off', by: 'user' });
  m.release('v1.1.0');
  await m.gskills(['sync']);
  expect(m.choice()).toEqual(off);
  await m.install(from);
  expect(m.choice()).toEqual(off);
  const gone = await m.gskills(['uninstall', '--yes']);
  expect(gone.status, gone.out).toBe(0);
  expect(gone.out).toContain('Kept your choice about usage counts');
  expect(fs.readdirSync(m.paths.gskills)).toEqual(['telemetry']);
  expect(fs.readdirSync(m.file(''))).toEqual(['choice.json']);
  expect((await m.install(from)).status).toBe(0);
  expect(m.choice()).toEqual(off);
  await m.use('gsk:qr-code');
  expect(m.events()).toEqual([]);
  expect(await m.settled()).toBe(0);
});

test('an uninstall leaves a choice also when none was made, and keeps one that was', async () => {
  const m = machine('telemetry-uninstall');
  await m.install(['--yes'], { ...m.env, CI: '1' });
  fs.rmSync(path.join(m.paths.gskills, 'telemetry'), { recursive: true, force: true });
  await m.gskills(['uninstall', '--yes']);
  expect(m.choice()).toMatchObject({ choice: 'off', by: 'uninstall' });
  await m.install(['--yes']);
  expect(m.choice()).toMatchObject({ choice: 'off', by: 'uninstall' });
  await m.gskills(['telemetry', 'anonymous']);
  await m.use('gsk:qr-code');
  const on = m.choice();
  await m.gskills(['uninstall', '--yes']);
  expect(m.choice()).toEqual(on);
  expect(fs.readdirSync(m.file(''))).toEqual(['choice.json']);
});

test('forget deletes what a random ID sent, and says when it could not', async () => {
  const s = small('telemetry-forget');
  fs.mkdirSync(s.paths.gskills, { recursive: true });
  const cli = async (args, e = s.env) => { const p = Bun.spawn([process.execPath, path.join(REPO, 'lib/install/cli.mjs'), ...args], { env: { PATH: process.env.PATH, ...e }, stdout: 'pipe', stderr: 'pipe' }); const out = await new Response(p.stdout).text() + await new Response(p.stderr).text(); return { status: await p.exited, out }; };
  expect((await cli(['telemetry', 'community'])).out).toContain('GSKILLS_NOT_INSTALLED');
  expect((await cli(['telemetry', 'on'])).status).toBe(2);
  expect((await cli(['telemetry', 'forget'])).out).toContain('can\'t be picked out');
  fs.writeFileSync(s.paths.state, '{}');
  await cli(['telemetry', 'community']);
  const { id } = readChoice(s.paths);
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  saveChoice(s.paths, 'anonymous', 'user');
  s.server.answer.status = 500;
  const failed = await cli(['telemetry', 'forget']);
  expect(failed.status).toBe(1);
  expect(failed.out).toContain('GSKILLS_TELEMETRY_FORGET_FAILED');
  expect(readChoice(s.paths)).toMatchObject({ choice: 'off', id });
  s.server.answer.status = 200;
  expect((await cli(['telemetry', 'forget'])).out).toContain('is deleted from the server');
  expect(s.server.got.map((r) => r.body)).toEqual(['{"forget":"' + id + '"}', '{"forget":"' + id + '"}']);
  expect(readChoice(s.paths).id).toBeUndefined();
});

describe('the rules for a report', () => {
  test('only listed values get in, whatever an event or the waiting file says', async () => {
    const s = small('telemetry-clean');
    s.ready();
    for (const e of [
      { event: 'install', ok: true, path: '/home/user/x', error: 'boom', version: 'main-abc123' },
      { event: 'install', ok: 'yes' }, { event: 'prompt', text: 'hi' }, { event: 'doctor', result: 'odd' },
      { event: 'skills', skill: 'my-private-skill' }, { event: 'update', ok: false, from: '1.2.3-acme', to: '1.2.4', host: 'example' },
    ]) count(s.paths, s.env, e);
    fs.appendFileSync(s.file('events.jsonl'), '{"day":"' + today() + '","event":"skills","skill":"my-private-skill"}\nnot json\n{"day":"/etc","event":"install","ok":true}\n{"day":"2020-01-01","event":"install","ok":true}\n');
    expect(await send(s.paths, s.env)).toBe(true);
    expect(JSON.parse(s.server.got[0].body).events).toEqual([
      { day: today(), version: null, event: 'install', ok: true },
      { day: today(), version: null, event: 'update', ok: false, from: null, to: '1.2.4' },
    ]);
  });

  test('missing, broken and odd choices are off', async () => {
    const s = small('telemetry-broken');
    fs.mkdirSync(s.file(''), { recursive: true });
    const later = new Date().toISOString();
    for (const text of [null, '', '{', '[]', 'null', '{"choice":"anonymous"}', JSON.stringify({ schema: 1, choice: 'on', send_after: later }), JSON.stringify({ schema: 1, choice: 'anonymous' }), JSON.stringify({ schema: 1, choice: 'community', send_after: later, id: 'me' }), JSON.stringify({ schema: 2, choice: 'anonymous', send_after: later })]) {
      if (text !== null) fs.writeFileSync(s.file('choice.json'), text);
      expect(readChoice(s.paths)).toBeNull();
      expect(count(s.paths, s.env, { event: 'install', ok: true })).toBe(false);
      expect(await send(s.paths, s.env)).toBe(false);
    }
    expect(s.server.got).toEqual([]);
  });

  test('CI, tests and DO_NOT_TRACK stop counting and sending, also with a choice', async () => {
    const s = small('telemetry-blocked');
    s.ready();
    count(s.paths, s.env, { event: 'install', ok: true });
    const before = fs.readFileSync(s.file('events.jsonl'), 'utf8');
    for (const extra of [{ CI: 'true' }, { CI: '1' }, { GITHUB_ACTIONS: 'true' }, { JENKINS_URL: 'http://127.0.0.1' }, { DO_NOT_TRACK: '1' }, { DO_NOT_TRACK: 'true' }, { NODE_ENV: 'test' }]) {
      const env = { ...s.env, ...extra };
      expect(blockedBy(env)).toBeTruthy();
      expect(count(s.paths, env, { event: 'install', ok: true })).toBe(false);
      expect(await send(s.paths, env)).toBe(false);
      expect(startSend(s.paths, env)).toBe(false);
    }
    expect(fs.readFileSync(s.file('events.jsonl'), 'utf8')).toBe(before);
    for (const extra of [{ CI: '' }, { CI: 'false' }, { DO_NOT_TRACK: '0' }]) expect(blockedBy({ ...s.env, ...extra })).toBeNull();
    expect(s.server.got).toEqual([]);
  });

  test('only this machine can stand in for the server, and a home in a temporary folder never gets the real one', async () => {
    const s = small('telemetry-address');
    s.ready();
    count(s.paths, s.env, { event: 'install', ok: true });
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = () => { calls++; throw new Error('no'); };
    try {
      for (const url of ['', 'https://example.com/x', 'http://192.0.2.1/x', 'file:///etc/hosts', undefined]) expect(await send(s.paths, { ...s.env, GSKILLS_TELEMETRY_URL: url })).toBe(false);
    } finally { globalThis.fetch = real; }
    expect(calls).toBe(0);
  });

  test('eight senders at once send one report; a failure waits a day and then sends the same counts', async () => {
    const s = small('telemetry-once');
    s.ready();
    count(s.paths, s.env, { event: 'skills', skill: 'qr-code' });
    s.server.answer.status = 503;
    const file = path.join(s.root, 'send.mjs');
    fs.writeFileSync(file, 'import { send } from ' + JSON.stringify(path.join(REPO, 'lib/install/telemetry.mjs')) + ';\nimport { gskillsPaths } from ' + JSON.stringify(path.join(REPO, 'lib/install/util.mjs')) + ';\nawait send(gskillsPaths(process.env), process.env);\n');
    await Promise.all(Array.from({ length: 8 }, () => Bun.spawn([process.execPath, file], { env: s.env }).exited));
    expect(s.server.got).toHaveLength(1);
    count(s.paths, s.env, { event: 'skills', skill: 'qr-code' });
    expect(await send(s.paths, s.env, Date.now() + DAY / 2)).toBe(false);
    s.server.answer.status = 200;
    expect(await send(s.paths, s.env, Date.now() + DAY + 60_000)).toBe(true);
    expect(JSON.parse(s.server.got[1].body).events).toEqual([{ day: today(), version: null, event: 'skills', counts: { 'qr-code': 2 } }]);
    expect(fs.readdirSync(s.file('')).filter((n) => n.endsWith('.jsonl'))).toEqual([]);
    expect(await send(s.paths, s.env, Date.now() + 3 * DAY)).toBe(false);
  });

  test('a sender that finds the counts just taken by another one leaves them alone', async () => {
    const s = small('telemetry-taken');
    s.ready();
    count(s.paths, s.env, { event: 'skills', skill: 'qr-code' });
    const [real, taken] = [fs.readFileSync, s.file('part-1-1.jsonl')];
    fs.readFileSync = (file, ...rest) => {
      if (file === s.file('events.jsonl') && !fs.existsSync(taken)) fs.renameSync(file, taken);
      return real(file, ...rest);
    };
    try { expect(await send(s.paths, s.env)).toBe(false); } finally { fs.readFileSync = real; }
    expect(fs.existsSync(taken)).toBe(true);
    expect(await send(s.paths, s.env)).toBe(true);
    expect(JSON.parse(s.server.got[0].body).events[0].counts).toEqual({ 'qr-code': 1 });
  });

  test('turning the counts off drops what waits, and counts older than a week never go out', async () => {
    const s = small('telemetry-drop');
    s.ready();
    count(s.paths, s.env, { event: 'install', ok: true });
    saveChoice(s.paths, 'off', 'user');
    saveChoice(s.paths, 'anonymous', 'user', Date.now() - 2 * DAY);
    expect(await send(s.paths, s.env)).toBe(false);
    count(s.paths, s.env, { event: 'install', ok: true }, Date.now() - 10 * DAY);
    expect(await send(s.paths, s.env)).toBe(false);
    expect(s.server.got).toEqual([]);
    expect(Date.parse(saveChoice(s.paths, 'off', 'user') && saveChoice(s.paths, 'anonymous', 'user').send_after)).toBeGreaterThan(Date.now());
    expect(new Date(readJson(s.file('choice.json')).send_after).getHours()).toBe(0);
  });
});
