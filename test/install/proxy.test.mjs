import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { proxyFor } from '../../lib/install/proxy.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { bun, jsonError, makeEnv, REPO, run, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const ORIGIN = 'https://releases.invalid/gskills.git';
const gskills = (args, env) => run(bun(), [path.join(REPO, 'lib', 'install', 'cli.mjs'), ...args], env);
const SECRET = 'madeup-pw';
let proxies;
let ports;

// Two proxies in a process of their own, since the commands under test block this one.
beforeAll(async () => {
  proxies = Bun.spawn([process.execPath, '-e', `
    const net = require('node:net');
    const ask = 'HTTP/1.1 407 Proxy Authentication Required\\r\\nProxy-Authenticate: Basic realm="x"\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n';
    const start = (reply) => new Promise((done) => { const s = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => (reply ? c.end(reply) : c.destroy())); }).listen(0, '127.0.0.1', () => done(s.address().port)); });
    Promise.all([start(ask), start(null)]).then((p) => console.log(JSON.stringify(p)));
  `], { stdout: 'pipe' });
  const { value } = await proxies.stdout.getReader().read();
  ports = JSON.parse(new TextDecoder().decode(value));
});
afterAll(() => proxies?.kill());

test('an update that fails at a proxy names the proxy, and never its password', () => {
  const root = testDir('proxy');
  const env = Object.fromEntries(Object.entries(makeEnv(root)).filter(([k]) => !/_proxy$/i.test(k)));
  const home = gskillsPaths(env).gskills;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'state.json'), '{}\n');
  const [asks, drops] = ports;
  for (const [port, name, asksSignIn] of [[asks, 'HTTPS_PROXY', true], [drops, 'https_proxy', false]]) {
    const through = { ...env, [name]: 'http://someone:' + SECRET + '@127.0.0.1:' + port, GSKILLS_ORIGIN: ORIGIN };
    for (const args of [['sync'], ['sync', '--check'], ['updates']]) {
      const r = gskills([...args, '--json'], through);
      const e = jsonError(r);
      expect(e.code).toBe(args[0] === 'sync' ? 'GSKILLS_SYNC_OFFLINE' : 'GSKILLS_RELEASE_FETCH_FAILED');
      expect(e.message).toContain(ORIGIN + ' through the proxy http://127.0.0.1:' + port + ' (' + name + ')');
      expect(e.message.includes('asks for a user name and password')).toBe(asksSignIn);
      expect(e.fix).toContain(name);
      expect(r.out + gskills(args, through).out).not.toMatch(new RegExp(SECRET + '|someone'));
    }
  }
});

test('the proxy for an address follows git\'s and curl\'s settings, and its password is never kept', () => {
  const at = (env, configured, url = ORIGIN) => proxyFor(url, env, configured)?.address;
  expect(at({ ALL_PROXY: 'socks5://a:b@proxy.invalid:1080' })).toBe('socks5://proxy.invalid:1080');
  expect(at({ HTTPS_PROXY: 'proxy.invalid:8080' }, 'http://u:p@other.invalid:3128/')).toBe('http://other.invalid:3128');
  for (const none of [at({}), at({ HTTPS_PROXY: 'proxy.invalid:1' }, ''), at({ https_proxy: '', HTTPS_PROXY: 'proxy.invalid:1' }), at({ HTTPS_PROXY: 'proxy.invalid:1', NO_PROXY: 'x.test, .invalid' }), at({ HTTPS_PROXY: 'proxy.invalid:1' }, null, '/srv/gskills.git')]) expect(none).toBeUndefined();
  for (const odd of ['http://some:pa/ss#1@proxy.invalid:1', 'some:pa/ss#1@proxy.invalid:1', 'http://some:pa ss@1@bad host:1']) {
    const p = proxyFor(ORIGIN, { HTTPS_PROXY: odd });
    expect(JSON.stringify([p.address, p.label, p.fix, p.hide('git: cannot use ' + odd)])).not.toMatch(/some|pa.ss/);
  }
});
