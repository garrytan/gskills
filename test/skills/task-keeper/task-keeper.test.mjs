// What must never happen: a file is gone without a copy of the same bytes, or a
// key is copied. No network; everything runs in a throwaway folder.
import { test, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { deflateRawSync, gzipSync } from 'node:zlib';

const KEEPER = join(import.meta.dir, '..', '..', '..', 'skills', 'task-keeper', 'scripts', 'task-keeper.mjs');
const HEADINGS = ['What came out', 'Why this way', 'Where everything came from', 'How to do it again', 'How it was checked', 'What did not work'];
const METHOD = '# method\n' + HEADINGS.map((h) => '## ' + h + '\nran build.sh on the region tables\n').join('');
const MOVING = '.task-keeper-deleting';
const boxes = [];
afterEach(() => { for (const b of boxes.splice(0)) fs.rmSync(b, { recursive: true, force: true }); });

function box() {
  const b = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'keeper-')));
  boxes.push(b);
  const work = join(b, 'work');
  const env = { ...process.env, TASK_KEEPER_HOME: join(b, 'home'), TASK_KEEPER_ROOT: work, TASK_KEEPER_COPIES: join(b, 'copies') };
  const run = (...args) => spawnSync('node', [KEEPER, ...args], { env, encoding: 'utf8' });
  const ok = (...args) => { const r = run(...args); expect(r.status, args.join(' ') + '\n' + r.stdout + r.stderr).toBe(0); return r.stdout; };
  const put = (rel, body) => { const p = join(work, rel); fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };
  const finished = (name) => { put(name + '/METHOD.md', METHOD); return ok('finish', name); };
  const copies = () => fs.existsSync(env.TASK_KEEPER_COPIES) ? fs.readdirSync(env.TASK_KEEPER_COPIES, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== '.task-keeper-copies').map((e) => fs.readFileSync(join(e.parentPath, e.name), 'latin1')) : [];
  return { b, work, env, run, ok, put, finished, copies, status: () => JSON.parse(ok('status')) };
}

test('a task leaves a method, is copied, cleaned up, found again and put back', () => {
  const x = box();
  const dir = x.ok('start', 'region-chart', 'clean the region tables and draw a chart').trim();
  expect(dir).toBe(join(x.work, 'region-chart'));
  const early = x.run('finish', 'region-chart');
  expect(early.status).toBe(1);
  expect(early.stderr).toContain('How to do it again');
  const body = 'a,b\n1,2\n'.repeat(300_000);
  const f = x.put('region-chart/out/chart.csv', body);
  fs.chmodSync(x.put('region-chart/build.sh', '#!/bin/sh\n'), 0o755);
  x.finished('region-chart');
  x.ok('allow-delete', 'on');
  expect(x.ok('prune', 'region-chart')).toContain('deleted 3, kept 0');
  expect(fs.existsSync(dir)).toBe(false);
  expect(x.ok('find', 'region', 'chart', 'unrelatedword')).toContain(join(x.b, 'home', 'methods', 'region-chart.md'));
  expect(x.ok('find', 'weather')).toContain('No earlier task found');
  expect(x.run('start', 'region-chart', 'again').stderr).toContain('already a task');
  x.ok('restore', 'region-chart');
  expect(fs.readFileSync(f, 'utf8')).toBe(body);
  expect(fs.statSync(join(dir, 'build.sh')).mode & 0o100).toBe(0o100);
});

test('nothing is deleted until a person switched deletion on, and only for that work folder', () => {
  const x = box();
  const f = x.put('t/a.txt', 'body');
  x.finished('t');
  const off = x.run('prune', 't');
  expect(off.status).toBe(1);
  expect(off.stderr).toContain('Deletion is off');
  expect(fs.existsSync(f)).toBe(true);
  x.ok('allow-delete', 'on');
  x.env.TASK_KEEPER_ROOT = join(x.b, 'other');
  fs.mkdirSync(join(x.b, 'other', 't'), { recursive: true });
  fs.writeFileSync(join(x.b, 'other', 't', 'a.txt'), 'body');
  expect(x.run('prune', 't').status).toBe(1);
  expect(fs.existsSync(join(x.b, 'other', 't', 'a.txt'))).toBe(true);
  x.env.TASK_KEEPER_ROOT = x.work;
  x.ok('allow-delete', 'off');
  expect(x.run('prune', 't').status).toBe(1);
  expect(fs.existsSync(f)).toBe(true);
});

test('a file is deleted only while its copy has the same bytes', () => {
  const x = box();
  const names = ['same', 'changed', 'quiet-change', 'bad-copy', 'lost-copy', 'uncopied'];
  const at = Object.fromEntries(names.slice(0, 5).map((n) => [n, x.put('t/' + n, 'first version')]));
  x.finished('t');
  x.ok('allow-delete', 'on');
  const old = new Date('2001-01-01');
  fs.writeFileSync(at.changed, 'second version!');
  const was = fs.statSync(at['quiet-change']);
  fs.writeFileSync(at['quiet-change'], 'FIRST VERSION');
  fs.utimesSync(at['quiet-change'], was.atime, was.mtime);
  at.uncopied = x.put('t/uncopied', 'new');
  fs.utimesSync(at.uncopied, old, old);
  const [run] = fs.readdirSync(join(x.b, 'copies', 't'));
  fs.writeFileSync(join(x.b, 'copies', 't', run, 'bad-copy'), 'other version');
  fs.rmSync(join(x.b, 'copies', 't', run, 'lost-copy'));
  x.ok('prune', 't');
  expect(names.filter((n) => fs.existsSync(at[n]))).toEqual(names.slice(1));
  expect(fs.readFileSync(at['quiet-change'], 'utf8')).toBe('FIRST VERSION');
  expect(x.run('restore', 't', '--to', join(x.b, 'out')).stdout).toContain('its copy is damaged');
  x.ok('finish', 't');
  x.ok('prune', 't');
  expect(names.filter((n) => fs.existsSync(at[n]))).toEqual([]);
  x.ok('restore', 't', '--to', join(x.b, 'new'));
  expect(fs.readFileSync(join(x.b, 'new', 't', 'changed'), 'utf8')).toBe('second version!');
});

test('a copy in an earlier copies folder does not count', () => {
  const x = box();
  const f = x.put('t/a.txt', 'body');
  x.finished('t');
  x.ok('allow-delete', 'on');
  x.env.TASK_KEEPER_COPIES = join(x.b, 'second');
  expect(x.ok('prune', 't')).toContain('deleted 0');
  expect(x.ok('finish', 't')).toContain('checked 2 new');
  expect(x.ok('prune', 't')).toContain('deleted 2');
  expect(fs.existsSync(f)).toBe(false);
  fs.rmSync(join(x.b, 'copies'), { recursive: true });
  x.ok('restore', 't');
  expect(fs.readFileSync(f, 'utf8')).toBe('body');
});

test('an unfinished task, an open file and a copy that is the file itself stay', async () => {
  const x = box();
  const a = x.put('a/a.txt', 'body');
  x.ok('backup');
  x.ok('allow-delete', 'on');
  expect(x.ok('prune', 'a')).toContain('not finished');
  const log = x.put('b/run.log', 'line\n');
  const linked = x.put('b/linked', 'only one');
  x.finished('b');
  const copy = join(x.b, 'copies', 'b', fs.readdirSync(join(x.b, 'copies', 'b'))[0], 'linked');
  fs.rmSync(copy);
  fs.linkSync(linked, copy);
  const writer = spawn('sh', ['-c', 'exec 3>>"$0"; echo ready; read x; echo last >&3', log], { stdio: ['pipe', 'pipe', 'ignore'] });
  await new Promise((r) => writer.stdout.once('data', r));
  expect(x.ok('prune', 'b')).toContain('still has it open');
  writer.stdin.end('\n');
  await new Promise((r) => writer.once('exit', r));
  expect(fs.readFileSync(log, 'utf8')).toBe('line\nlast\n');
  expect(fs.existsSync(linked)).toBe(true);
  expect(fs.existsSync(a)).toBe(true);
});

test('keys and logins are never copied, whatever holds them, and stay on disk', () => {
  const x = box();
  const secret = 'made' + 'Up7secret' + 'Value';
  const zip = (name, text) => {
    const [n, raw, d] = [Buffer.from(name), Buffer.from(text), deflateRawSync(Buffer.from(text))];
    const h = Buffer.alloc(30); h.write('PK\x03\x04', 'latin1'); h.writeUInt16LE(8, 8); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.write('PK\x01\x02', 'latin1'); c.writeUInt16LE(8, 10); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28);
    const e = Buffer.alloc(22); e.write('PK\x05\x06', 'latin1'); e.writeUInt16LE(1, 8); e.writeUInt16LE(1, 10); e.writeUInt32LE(46 + n.length, 12); e.writeUInt32LE(30 + n.length + d.length, 16);
    return Buffer.concat([h, n, d, c, n, e]);
  };
  const held = {
    '.env': 'A=' + secret, 'prod.env': 'A=' + secret, 'server.pem': secret, id_ed25519: secret, '.npmrc': secret, credentials: secret, 'client_secret.json': secret,
    '.aws/config': secret, 'secrets/one.txt': secret,
    'notes.txt': 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP ' + secret, 'config.yml': 'password: ' + secret, 'run.sh': 'export API_KEY="' + secret + '"', 'remote.txt': 'https://me:' + secret + '@example.com/x',
    'late.log': 'x'.repeat(6_500_000) + '\ntoken=' + secret + '1\n', 'wide.txt': Buffer.from('password = ' + secret, 'utf16le'),
    'deck.pptx': zip('slide.xml', 'password: ' + secret), 'pack.zip': zip('app/.env', 'A=' + secret), 'pack.tar.gz': gzipSync('A=' + secret),
  };
  for (const [name, body] of Object.entries(held)) x.put('t/' + name, body);
  const fine = ['t/report.md', 't/data.csv', 't/tokenizer.json', 't/authors.json', 't/table.xlsx'];
  for (const f of fine) x.put(f, f.endsWith('xlsx') ? zip('sheet.xml', 'region,total') : 'the token count went up; author names below');
  const lines = [
    'SECRET_KEY = "V"', 'DB_PASSWORD_PROD = "V"', 'API_TOKEN_PROD=V', 'APP_KEY=base64:V', 'RESEND_KEY=re_V', '{"dbPassword": "V"}', '{"a":"{\\"password\\": \\"V\\"}"}',
    'password = "V(3)"', 'password = "my 4 V ran"', 'password = "$V!"', 'password = "oscarV"', 'api_key = "envV"', 'PASSWORD=V(3)', 'jwt_secret: V', 'password: V',
    'JWT_SECRET=supersecretsigningkey', 'api_key=abcdefghijklmnopqrstuvwxyz', 'password,V', 'site,user,password\nexample.com,me,V', '| site | password |', 'Authorization: Basic V==', 'curl -u me:V https://example.com',
    'BEARER VVVV', 'client-key-data: V', '<td>password</td><td>V</td>', 'the password is V', 'postgres://me:V@example.com/x',
  ];
  lines.forEach((l, i) => { held['line-' + i] = l.replaceAll('V', secret); });
  for (const n of ['server.der', 'cert.pkcs12', 'access_tokens.db', 'cookies.sqlite-wal', 'logins.json', '.envrc', 'kubeconfig.yaml']) held[n] = 'x';
  held['book.xlsx'] = zip('xl/sharedStrings.xml', '<t>password</t></si><si><t>' + secret + '</t>');
  for (const [name, body] of Object.entries(held)) x.put('t/' + name, body);
  const code = {
    'a.py': 'token = os.environ["TOKEN"]\nclient = Client(api_key=api_key, token=get_token())\npassword = getpass()\n', 'b.ts': 'type A = { token: string; secret: SecretStr };\nconst t = response.token;\n',
    'c.json': '{"input_tokens": 1234567, "tokenizer": "bert-base-uncased"}', 'd.sh': 'curl -H "Authorization: Bearer $TOKEN" https://example.com\nexport API_KEY=$API_KEY\n', 'auth/e.md': 'the pass rate is 95 percent; passengers: Johnson',
  };
  for (const [name, body] of Object.entries(code)) { x.put('t/' + name, body); fine.push('t/' + name); }
  x.ok('allow-delete', 'on');
  x.finished('t');
  const leftOut = x.ok('status');
  for (const name of Object.keys(held)) expect(leftOut, name + ': ' + String(held[name]).slice(0, 60)).toContain('t/' + name.split('/')[0] + ':');
  const kept = x.copies();
  expect(kept).toHaveLength(fine.length + 1);
  expect(kept.some((c) => c.includes(secret) || c.includes('ABCDEFGHIJKLMNOP'))).toBe(false);
  const listed = x.status().tasks[0].no_copy.join('\n');
  for (const name of ['.env', 'pack.tar.gz', 'deck.pptx', 'late.log']) expect(listed).toContain('t/' + name);
  x.ok('prune', 't');
  for (const name of Object.keys(held)) expect(fs.existsSync(join(x.work, 't', name)), name).toBe(true);
  for (const f of fine) expect(fs.existsSync(join(x.work, f)), f).toBe(false);
});

test('a key in the request or the method is refused and not kept', () => {
  const x = box();
  const key = 'gh' + 'p_' + 'a1B2'.repeat(9);
  expect(x.run('start', 'k', 'use ' + key).status).toBe(1);
  x.put('k/METHOD.md', METHOD + key);
  expect(x.run('finish', 'k').stderr).toContain('looks like it holds a key');
  x.ok('backup');
  expect(fs.readdirSync(join(x.b, 'home', 'methods'))).toEqual([]);
  expect(x.copies()).toEqual([]);
});

test('links are not followed, and copies inside the work folder are refused', () => {
  const x = box();
  const outside = join(x.b, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, 'precious.txt'), 'only one');
  x.put('t/a.txt', 'body');
  fs.symlinkSync(outside, join(x.work, 't', 'folder'));
  fs.symlinkSync(join(outside, 'precious.txt'), join(x.work, 't', 'file'));
  fs.symlinkSync(outside, join(x.work, 'whole-task'));
  x.finished('t');
  x.ok('allow-delete', 'on');
  x.ok('prune', 't');
  expect(x.copies().some((c) => c.includes('only one'))).toBe(false);
  expect(x.run('backup', 'whole-task').status).toBe(1);
  expect(fs.readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('only one');
  for (const bad of ['..', '../outside', '/', '', '.hidden']) expect(x.run('prune', bad).status).toBe(1);
  for (const [name, value] of [['COPIES', join(x.work, 'copies')], ['HOME', join(x.work, 'home')], ['ROOT', x.b], ['ROOT', join(x.b, 'copies', 'in')]]) {
    const r = spawnSync('node', [KEEPER, 'backup'], { env: { ...x.env, ['TASK_KEEPER_' + name]: value }, encoding: 'utf8' });
    expect(r.stderr, name).toContain('must not be inside each other');
  }
  fs.symlinkSync(join(x.work, 'copies'), join(x.b, 'alias'));
  expect(spawnSync('node', [KEEPER, 'backup'], { env: { ...x.env, TASK_KEEPER_COPIES: join(x.b, 'alias') }, encoding: 'utf8' }).status).toBe(1);
});

test('odd names survive the whole way, and restore never writes over a file', () => {
  const x = box();
  const odd = ['with space', 'new\nline', '-rf', '"quote"', 'ünï ✓', '__proto__', 'a\\b', '%2e%2e', 'yarn.lock'];
  for (const n of odd) x.put('My report/' + n, 'body of ' + n);
  x.finished('My report');
  x.ok('allow-delete', 'on');
  expect(x.ok('prune', 'My report')).toContain('deleted 10, kept 0');
  const mine = x.put('My report/-rf', 'written since');
  const r = x.run('restore', 'My report');
  expect(r.status).toBe(1);
  expect(r.stdout).toContain('was left alone');
  expect(fs.readFileSync(mine, 'utf8')).toBe('written since');
  for (const n of odd.filter((o) => o !== '-rf')) expect(fs.readFileSync(join(x.work, 'My report', n), 'utf8')).toBe('body of ' + n);
});

test('a file whose copy cannot be written stays, and finish says so', () => {
  const x = box();
  const f = x.put('t/a.txt', 'body');
  x.put('t/METHOD.md', METHOD);
  fs.mkdirSync(join(x.b, 'copies'));
  fs.writeFileSync(join(x.b, 'copies', 't'), 'a file where the folder should be');
  const r = x.run('finish', 't');
  expect(r.status).toBe(1);
  expect(r.stdout).toContain('PROBLEM, no copy: "t/a.txt"');
  x.ok('allow-delete', 'on');
  expect(x.ok('prune', 't')).toContain('not finished');
  expect(fs.existsSync(f)).toBe(true);
  fs.rmSync(join(x.b, 'copies', 't'));
  x.ok('finish', 't');
  fs.renameSync(join(x.b, 'copies'), join(x.b, 'disk-taken-out'));
  x.put('t/b.txt', 'new');
  expect(x.run('backup').stderr).toContain('Is its disk connected?');
  expect(x.ok('prune', 't')).toContain('deleted 0');
});

test('a copy that reads back differently, or a file that changes meanwhile, is not recorded', () => {
  for (const [damage, says] of [
    ['if (b.length > 3) b = Buffer.from("BAD!");', 'changed while'],
    ['if (n === 4 && !globalThis.grown) globalThis.grown = !fs.appendFileSync(process.env.TASK_KEEPER_ROOT + "/t/a.txt", "more");', 'changed while'],
  ]) {
    const x = box();
    const f = x.put('t/a.txt', 'body');
    const hook = join(x.b, 'hook.mjs');
    fs.writeFileSync(hook, 'import fs from "node:fs"; const w = fs.writeSync; fs.writeSync = (fd, b, o, n, p) => { if (typeof b === "string") return w(fd, b); b = b.subarray(o, o + n); ' + damage + ' return w(fd, b, 0, b.length, p); };');
    const r = spawnSync('node', ['--import', hook, KEEPER, 'backup'], { env: x.env, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(says);
    expect(x.copies()).toEqual([]);
    expect(x.status().tasks[0].files_with_copy).toBe(0);
    expect(fs.existsSync(f)).toBe(true);
  }
});

test('a prune that was stopped halfway puts its file back, and a cut-off record spoils nothing', () => {
  const x = box();
  x.put('t/a.txt', 'body');
  x.finished('t');
  x.put(MOVING + '/one/t/sub/lost.txt', 'was being deleted');
  const newer = x.put('t/b.txt', 'newer');
  const older = x.put(MOVING + '/two/t/b.txt', 'older');
  fs.appendFileSync(join(x.b, 'home', 'ledger.jsonl'), '\n{"file":"t/b.t');
  expect(x.ok('status')).toContain('its old name is taken');
  expect(fs.readFileSync(join(x.work, 't', 'sub', 'lost.txt'), 'utf8')).toBe('was being deleted');
  expect(fs.readFileSync(newer, 'utf8')).toBe('newer');
  expect(fs.readFileSync(older, 'utf8')).toBe('older');
  x.ok('backup');
  x.ok('allow-delete', 'on');
  x.ok('finish', 't');
  expect(x.ok('prune', 't')).toContain('kept 0');
});

test('commands that overlap lose neither a file nor a record, also when one is killed', async () => {
  const x = box();
  const count = 300;
  for (let i = 0; i < count; i += 1) x.put('t/part-' + i, 'body ' + i);
  const go = (...args) => { const c = spawn('node', [KEEPER, ...args], { env: x.env, stdio: 'ignore' }); return { c, done: new Promise((r) => c.once('exit', r)) }; };
  x.put('t/METHOD.md', METHOD);
  await Promise.all([go('finish', 't'), go('backup'), go('start', 'other', 'a different task')].map((p) => p.done));
  expect(x.ok('find', 'different')).toContain('other');
  expect(x.status().tasks.find((t) => t.name === 't').no_copy).toEqual([]);
  x.ok('allow-delete', 'on');
  const killed = go('prune', 't');
  const both = [go('prune', 't'), go('backup')];
  const until = Date.now() + 20_000;
  while (fs.existsSync(join(x.work, 't', 'part-0')) && Date.now() < until) await new Promise((r) => setTimeout(r, 2));
  killed.c.kill('SIGKILL');
  await Promise.all([killed, ...both].map((p) => p.done));
  x.run('restore', 't');
  for (let i = 0; i < count; i += 1) expect(fs.readFileSync(join(x.work, 't', 'part-' + i), 'utf8')).toBe('body ' + i);
}, 60_000);

test('it is suggested for its own requests, and its neighbours keep theirs', async () => {
  const REPO = join(import.meta.dir, '..', '..', '..');
  const { buildSkillIndex, resolveSkills } = await import(join(REPO, 'lib/core/resolver.js'));
  const b = fs.mkdtempSync(join(tmpdir(), 'keeper-'));
  boxes.push(b);
  const state = join(b, 'state');
  fs.mkdirSync(state);
  const runtime = {
    hostId: 'gskills', hostVersion: '1.0.0', rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'],
    paths: {
      stateRoot: state, configFile: join(state, 'config.json'), claudeUserSettings: join(b, 'c', 'settings.json'), claudeManagedSettings: [],
      claudeUserSkillsDir: join(b, 'c', 'skills'), codexHooksFile: join(b, 'x', 'hooks.json'), codexConfigFile: join(b, 'x', 'config.toml'), codexManagedHooks: [],
    },
  };
  const json = (f) => JSON.parse(fs.readFileSync(join(REPO, f), 'utf8'));
  const modes = json('brain-modes.json').skills;
  const { sets } = json('sets.json');
  const standalone = Object.keys(modes).filter((s) => modes[s].brain_mode !== 'required');
  const installs = {
    everything: Object.keys(modes),
    ordinary: standalone.filter((s) => !Object.values(sets).some((set) => set.opt_in_only && set.skills.includes(s))),
    'self-host': standalone.filter((s) => sets.default.skills.includes(s) || sets['self-host'].skills.includes(s)),
  };
  for (const [install, skills] of Object.entries(installs)) {
    for (const suffix of ['', '-without']) {
      const dir = join(b, install + suffix);
      for (const s of skills) if (!suffix || s !== 'task-keeper') fs.cpSync(join(REPO, 'skills', s), join(dir, s), { recursive: true });
      await buildSkillIndex({ catalog: install + suffix, harness: 'codex', dirs: [dir] }, { runtime });
    }
  }
  const suggest = async (message, catalog) => (await resolveSkills({ message, harness: 'codex' }, { runtime, catalogs: [catalog], router: false })).output.suggestions.map((s) => s.id);
  const rows = (skill) => fs.readFileSync(join(REPO, 'skills', skill, 'routing-eval.jsonl'), 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  for (const install of Object.keys(installs)) {
    const has = (skill) => installs[install].includes(skill);
    for (const { intent, expected_skill } of rows('task-keeper')) {
      if (expected_skill && !has(expected_skill)) continue;
      const first = (await suggest(intent, install))[0];
      if (expected_skill === 'task-keeper') expect(first, intent + ' in ' + install).toBe('task-keeper');
      else expect(first, intent + ' in ' + install).not.toBe('task-keeper');
    }
    for (const skill of ['archive-data', 'brain-backup', 'brain-export', 'brain-restore', 'brain-storage', 'daily-task-manager', 'repo-dev', 'restore-data', 'scratch-space', 'task-hygiene']) {
      for (const { intent, expected_skill } of rows(skill)) {
        if (!has(expected_skill)) continue;
        const first = (await suggest(intent, install))[0];
        expect(first, intent + ' in ' + install).not.toBe('task-keeper');
        if ((await suggest(intent, install + '-without'))[0] === expected_skill) expect(first, intent + ' in ' + install).toBe(expected_skill);
      }
    }
  }
}, 60_000);
