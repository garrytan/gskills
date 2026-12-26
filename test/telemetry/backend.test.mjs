// gskills' telemetry backend: the lists, the request handler as deployed, and
// the SQL on a real Postgres with Supabase's roles and generous defaults, so
// only the file's own REVOKEs can make them fail. The Postgres part runs when
// GSKILLS_TEST_DATABASE_URL names a throwaway database on this machine; it drops
// and makes the tables there (the telemetry workflow sets it).
import { SQL } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { handle, LISTS, MAX_BYTES, SKILLS_URL, skillsOnMain, toRow } from '../../supabase/gskills-telemetry/functions/gskills-telemetry-ingest/validate.ts';
import { build } from '../../tools/telemetry/build.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..');
const SQL_FILE = path.join(REPO, 'supabase', 'gskills-telemetry', 'migrations', 'S001_gskills_telemetry.sql');
const today = () => new Date().toISOString().slice(0, 10);
const ID = '11111111-2222-4333-8444-555555555555';
const body = (events, over = {}) => ({ v: 1, tier: 'anonymous', os: 'linux', arch: 'x64', events, ...over });
const INSTALL = { day: today(), version: '1.3.0', event: 'install', ok: true };
const request = (b, init = {}) => new Request('http://127.0.0.1/', { method: 'POST', body: typeof b === 'string' ? b : JSON.stringify(b), ...init });

test('the lists in the client, the server and the SQL are the same, and hold every skill', () => {
  for (const [file, text] of Object.entries(build(REPO))) expect(fs.readFileSync(path.join(REPO, file), 'utf8') === text, file + ' is old: run node tools/telemetry/build.mjs').toBe(true);
  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  for (const [column, list] of Object.entries({ event: LISTS.event, tier: LISTS.tier, os: LISTS.os, arch: LISTS.arch, result: LISTS.result })) {
    expect(sql).toContain(column + ' IN (' + list.map((v) => "'" + v + "'").join(', ') + ')');
  }
});

describe('the handler', () => {
  const calls = [];
  const rpc = async (name, args) => { calls.push([name, args]); return { data: args.p_rows?.length ?? 0, error: null }; };
  const send = async (b, init) => { calls.length = 0; const r = await handle(request(b, init), rpc); return { status: r.status, body: await r.json() }; };

  test('keeps only listed fields, choices and skill names', async () => {
    const r = await send(body([
      { ...INSTALL, path: '/home/user/private', error: 'secret text' },
      { day: today(), version: '1.3.0-acme', event: 'skills', counts: { 'qr-code': 2, 'my-private-skill': 9, __proto__: 4, 'archive-data': 'x' } },
      { day: today(), version: null, event: 'skills', counts: { 'my-private-skill': 9 } },
      { day: today(), version: null, event: 'prompt', text: 'hello' },
      { day: '2020-01-01', version: null, event: 'install', ok: true },
      { day: today(), version: null, event: 'doctor', result: 'odd' },
    ], { os: 'my-os', hostname: 'example-host', id: ID }));
    expect(r).toEqual({ status: 200, body: { accepted: 2 } });
    const rows = calls[0][1].p_rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ day: today(), tier: 'anonymous', installation_id: null, event: 'install', version: '1.3.0', os: 'other', arch: 'x64', ok: true, from_version: null, to_version: null, result: null, skill_counts: null, test: false });
    expect(rows[1]).toMatchObject({ version: null, skill_counts: { 'qr-code': 2 } });
    expect(JSON.stringify(calls)).not.toMatch(/private|secret|example-host|11111111/);
  });

  test('refuses other methods, broken and oversized bodies, and wrong ids', async () => {
    expect((await handle(new Request('http://127.0.0.1/'), rpc)).status).toBe(405);
    expect((await send('{')).status).toBe(400);
    expect((await send('[]')).status).toBe(400);
    expect((await send(body([], { v: 2 }))).status).toBe(400);
    expect((await send(body(Array(51).fill(INSTALL)))).status).toBe(400);
    expect((await send(body([INSTALL], { tier: 'community', id: 'me' }))).status).toBe(400);
    expect((await send({ forget: 'me' })).status).toBe(400);
    expect((await send('x'.repeat(MAX_BYTES + 1))).status).toBe(413);
    let sent = 0;
    const endless = new ReadableStream({ pull(c) { sent += 10_000; c.enqueue(new Uint8Array(10_000).fill(32)); } });
    expect((await send(null, { body: endless, duplex: 'half' })).status).toBe(413);
    expect(sent).toBeLessThan(200_000);
    expect(calls).toEqual([]);
  });

  test('a skill that is only on the public main branch counts, and a name on neither list does not', async () => {
    const asked = [];
    let now = 0;
    const more = skillsOnMain(async (url) => { asked.push(url); return Response.json({ ...LISTS, os: ['my-os'], skills: [...LISTS.skills, 'brand-new-skill'] }); }, () => now);
    const report = (counts) => body([INSTALL, { day: today(), version: null, event: 'skills', counts }], { os: 'my-os' });
    const go = async (b) => { calls.length = 0; expect((await handle(request(b), rpc, Date.now(), more)).status).toBe(200); return calls[0][1].p_rows; };
    await go(report({ 'qr-code': 1 }));
    expect(asked, 'known names need no question').toEqual([]);
    const rows = await go(report({ 'qr-code': 1, 'brand-new-skill': 2, 'my-private-skill': 3 }));
    expect(rows[1].skill_counts).toEqual({ 'qr-code': 1, 'brand-new-skill': 2 });
    expect(rows[0].os, 'only the skill names come from there').toBe('other');
    now = 3_599_999;
    await go(report({ 'my-private-skill': 3 }));
    expect(asked).toEqual([SKILLS_URL]);
    now = 3_600_000;
    await Promise.all([more(), more(), more()]);
    expect(asked).toHaveLength(2);
  });

  test('a slow, broken or odd answer about new skills never fails a report or holds it up', async () => {
    const b = body([INSTALL, { day: today(), version: null, event: 'skills', counts: { 'qr-code': 1, 'brand-new-skill': 2, 'Bad Name': 1 } }]);
    const list = (skills) => async () => Response.json({ skills });
    for (const get of [
      async () => { throw new Error('no network'); }, () => { throw new Error('no network'); }, async () => new Response('gone', { status: 404 }), async () => new Response('{'), async () => new Response('null'),
      () => new Promise(() => {}), async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([123])); } })), async () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(10_000).fill(32)); } })),
      list('brand-new-skill'), list(['brand-new-skill', 'Bad Name']), list(['brand-new-skill', 'x'.repeat(65)]), list(['brand-new-skill', 7]), list(['brand-new-skill', ...Array.from({ length: 1000 }, (_, i) => 's' + i)]),
    ]) {
      calls.length = 0;
      const start = Date.now();
      const r = await handle(request(b), rpc, Date.now(), skillsOnMain(get, Date.now, 100));
      expect(r.status).toBe(200);
      expect(Date.now() - start).toBeLessThan(1_000);
      expect(calls[0][1].p_rows[1].skill_counts).toEqual({ 'qr-code': 1 });
    }
  });

  test('passes on the ceiling and database errors', async () => {
    expect((await handle(request(body([INSTALL])), async () => ({ data: -1, error: null }))).status).toBe(429);
    expect((await handle(request(body([INSTALL])), async () => ({ data: null, error: { message: 'x' } }))).status).toBe(500);
  });
});

const url = process.env.GSKILLS_TEST_DATABASE_URL;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('GSKILLS_TEST_DATABASE_URL must be a throwaway database on this machine');
(url ? describe : describe.skip)('on Postgres', () => {
  let db;
  const as = (role, fn) => db.begin(async (tx) => { await tx.unsafe('SET LOCAL ROLE ' + role); return fn(tx); });
  const code = async (role, sql) => { try { await as(role, (tx) => tx.unsafe(sql)); return 'allowed'; } catch (e) { return e.errno ?? e.code; } };
  const rpc = async (name, args) => {
    try {
      const data = await as('service_role', async (tx) => (await tx.unsafe('SELECT public.' + name + '(' + Object.keys(args).map((k, i) => k + ' => $' + (i + 1) + (k === 'p_rows' ? '::text::jsonb' : k === 'p_installation_id' ? '::uuid' : '::int')).join(', ') + ') AS r', Object.values(args).map((v) => (typeof v === 'object' ? JSON.stringify(v) : v))))[0].r);
      return { data, error: null };
    } catch (error) { return { data: null, error }; }
  };
  const send = async (b) => { const r = await handle(request(b), rpc); return { status: r.status, body: await r.json() }; };
  const rows = () => db.unsafe('SELECT * FROM public.gskills_telemetry_events ORDER BY row_id');

  beforeAll(async () => {
    db = new SQL(url, { max: 1 });
    await db.unsafe('DROP TABLE IF EXISTS public.gskills_telemetry_events, public.gskills_telemetry_daily');
    for (const r of ['anon', 'authenticated', 'service_role']) {
      await db.unsafe("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '" + r + "') THEN CREATE ROLE " + r + ' NOLOGIN' + (r === 'service_role' ? ' BYPASSRLS' : '') + '; END IF; END $$');
    }
    const all = 'anon, authenticated, service_role';
    await db.unsafe('GRANT USAGE ON SCHEMA public TO ' + all);
    for (const [what, on] of [['ALL', 'TABLES'], ['ALL', 'SEQUENCES'], ['EXECUTE', 'FUNCTIONS']]) await db.unsafe('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ' + what + ' ON ' + on + ' TO ' + all);
    const sql = fs.readFileSync(SQL_FILE, 'utf8');
    await db.unsafe(sql).simple();
    await db.unsafe(sql).simple();
  });
  afterAll(async () => { await db?.close(); });

  test('the public key and signed-in users are refused everything', async () => {
    for (const role of ['anon', 'authenticated']) {
      for (const t of ['gskills_telemetry_events', 'gskills_telemetry_daily']) {
        for (const sql of ['SELECT * FROM public.' + t, 'DELETE FROM public.' + t, 'UPDATE public.' + t + " SET day = '2020-01-01'", 'INSERT INTO public.' + t + " (day) VALUES ('2020-01-01')"]) expect([role, sql, await code(role, sql)]).toEqual([role, sql, '42501']);
      }
      for (const f of ["gskills_telemetry_ingest('[]'::jsonb, 1, 1)", 'gskills_telemetry_forget(gen_random_uuid())', 'gskills_telemetry_prune()']) expect([role, f, await code(role, 'SELECT public.' + f)]).toEqual([role, f, '42501']);
    }
  });

  test('stores every kind of event through the real handler, and no free text or stray id', async () => {
    const r = await send(body([
      INSTALL,
      { day: today(), version: '1.3.0', event: 'update', ok: true, from: '1.2.0', to: '1.3.0' },
      { day: today(), version: null, event: 'doctor', result: 'warn' },
      { day: today(), version: '1.3.0', event: 'skills', counts: { 'qr-code': 2 } },
    ]));
    expect(r).toEqual({ status: 200, body: { accepted: 4 } });
    const got = await rows();
    expect(got.map((x) => x.event)).toEqual(['install', 'update', 'doctor', 'skills']);
    expect(got[3].skill_counts).toEqual({ 'qr-code': 2 });
    expect(got.every((x) => x.installation_id === null)).toBe(true);
    const base = "INSERT INTO public.gskills_telemetry_events (day, tier, event, os, arch, ok, installation_id, version) VALUES ('" + today() + "', ";
    expect(await code('service_role', base + "'anonymous', 'install', 'linux', 'x64', true, gen_random_uuid(), null)")).toBe('23514');
    expect(await code('service_role', base + "'anonymous', 'install', 'my laptop', 'x64', true, null, null)")).toBe('23514');
    expect(await code('service_role', base + "'anonymous', 'install', 'linux', 'x64', true, null, 'my version')")).toBe('23514');
  });

  test('forget deletes one install and leaves the others', async () => {
    const other = randomUUID();
    for (const id of [ID, ID, other]) await send(body([INSTALL], { tier: 'community', id }));
    expect((await send({ forget: ID })).body).toEqual({ forgotten: true, deleted: 2 });
    const ids = (await rows()).map((x) => x.installation_id).filter(Boolean);
    expect(ids).toEqual([other]);
  });

  test('the ceiling stops at its requests and rows, also with many senders at once', async () => {
    await db.unsafe('DELETE FROM public.gskills_telemetry_daily');
    const row = toRow(body([]), INSTALL, Date.now());
    const many = new SQL(url, { max: 8 });
    const one = async (n, reqs, max) => (await many.unsafe('SELECT public.gskills_telemetry_ingest($1::text::jsonb, $2, $3) AS r', [JSON.stringify(Array(n).fill(row)), reqs, max]))[0].r;
    const got = await Promise.all(Array.from({ length: 12 }, () => one(2, 5, 1000)));
    expect(got.filter((x) => x === 2)).toHaveLength(5);
    expect(got.filter((x) => x === -1)).toHaveLength(7);
    expect(await one(11, 100, 20)).toBe(-1);
    expect(await one(10, 100, 20)).toBe(10);
    await many.close();
    const [d] = await db.unsafe('SELECT requests, rows_accepted, refused FROM public.gskills_telemetry_daily');
    expect(d).toEqual({ requests: 6, rows_accepted: 20, refused: 8 });
  });

  test('rows older than 90 days go: with the job, and with the first request of a day', async () => {
    const age = (days) => db.unsafe("INSERT INTO public.gskills_telemetry_events (received_on, day, tier, event, os, arch, ok, test) VALUES ((now() AT TIME ZONE 'utc')::date - " + days + ", '2020-01-01', 'anonymous', 'install', 'linux', 'x64', true, true)");
    const old = async () => (await db.unsafe("SELECT ((now() AT TIME ZONE 'utc')::date - received_on) AS d FROM public.gskills_telemetry_events WHERE day = '2020-01-01' ORDER BY 1")).map((x) => x.d);
    await age(90); await age(91); await age(400);
    expect((await rpc('gskills_telemetry_prune', {})).data).toBe(2);
    expect(await old()).toEqual([90]);
    await age(91);
    await send(body([INSTALL]));
    expect(await old()).toEqual([90, 91]);
    await db.unsafe('DELETE FROM public.gskills_telemetry_daily');
    await send(body([INSTALL]));
    expect(await old()).toEqual([90]);
  });
});
