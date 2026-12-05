import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from '../install/errors.mjs';
import { which } from '../install/util.mjs';

// What a fetch may take from the caller's environment: the command path, time
// zone, temp folder, and proxy and certificate settings, passed on on purpose.
// Every GIT_ variable, askpass program, git config, credential helper and
// locale the caller has stays behind: git always runs with LC_ALL=C, so the
// messages gskills reads are never translated.
const PASS = ['PATH', 'TZ', 'TMPDIR', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE'];

const ISOLATION = [
  'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.attributesFile=/dev/null', 'core.askPass=', 'core.quotePath=false',
  'credential.helper=', 'credential.interactive=false', 'credential.useHttpPath=false',
  'protocol.allow=never', 'http.followRedirects=false', 'http.emptyAuth=false', 'http.lowSpeedLimit=1024', 'http.lowSpeedTime=30',
  'transfer.fsckObjects=true', 'fetch.fsckObjects=true', 'transfer.bundleURI=false',
  'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'fetch.writeCommitGraph=false', 'fetch.unpackLimit=1', 'fetch.prune=false',
  'gc.auto=0', 'maintenance.auto=false', 'init.templateDir=',
];

// 2.45.1 is the first release whose upload-pack and pack-objects can't be made
// to run a command by a local repository's own settings (CVE-2024-32465).
export const GIT_MIN = [2, 45, 1];

// git runs in a process group of its own, so a stop kills git and its helpers
// together. Ctrl-C or a kill reaches only gskills, so the groups still running
// are killed before gskills exits; none keeps writing to the cache unwatched.
const running = new Set();
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const killRunning = () => { for (const pid of running) try { process.kill(-pid, 'SIGKILL'); } catch {} };
const onSignal = (sig) => {
  killRunning();
  for (const s of SIGNALS) process.removeListener(s, onSignal);
  if (!process.listenerCount(sig)) process.kill(process.pid, sig);
};
const track = (pid) => {
  if (!running.size) { for (const s of SIGNALS) process.on(s, onSignal); process.on('exit', killRunning); }
  running.add(pid);
};
const untrack = (pid) => {
  if (!running.delete(pid) || running.size) return;
  for (const s of SIGNALS) process.removeListener(s, onSignal);
  process.removeListener('exit', killRunning);
};

// A git runner for one source. home is an empty folder gskills owns, so no
// user or system git configuration is read; token, when given, reaches git
// only through the environment of this one runner, for a credential helper
// scoped to the source's host.
export function gitFor({ env = process.env, home, local = false, host, token, timeoutMs = 120_000, deadline = Infinity }) {
  const bin = which('git', env);
  if (!bin) throw new GskillsError('GSKILLS_FOLLOW_FETCH_FAILED', 'git is not installed, so gskills can not fetch the source.', { fix: 'Install git 2.45.1 or newer, then run the same command again.', outcome: 'refused', exit: 5, retries: 0, context: { cause: 'no-git' } });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const base = {};
  for (const k of PASS) if (env[k] !== undefined) base[k] = env[k];
  Object.assign(base, {
    HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1',
    GIT_ALLOW_PROTOCOL: local ? 'file' : 'https', GCM_INTERACTIVE: 'never', LC_ALL: 'C',
  });
  const flags = [...ISOLATION, local ? 'protocol.file.allow=always' : 'protocol.https.allow=always'];
  if (token) {
    if (!/^[A-Za-z0-9_.-]{8,512}$/.test(token)) throw new GskillsError('GSKILLS_FOLLOW_GH_SIGNED_OUT', 'gh gave back something that is not a token, so gskills did not use it.', { fix: 'gh auth login --hostname ' + host + ', then run the same command again.' });
    base.GSKILLS_FOLLOW_TOKEN = token;
    flags.push('credential.https://' + host + '.helper=!f() { test "$1" = get || exit 0; printf "username=x-access-token\\npassword=%s\\n" "$GSKILLS_FOLLOW_TOKEN"; }; f');
  }
  const args = flags.flatMap((f) => ['-c', f]);

  // Runs git with the isolation above. stdout comes back as bytes, stderr as
  // text with the token removed. limit caps stdout; watch stops git when a
  // folder grows past maxBytes (the bytes downloaded); both kill the whole
  // process group, as does the timeout. deadline is one time for every git
  // call of this runner together: past it, run rejects with a DeadlineError
  // and starts nothing more. trace adds GIT_TRACE_PACKET for one call.
  const run = (gitArgs, { input, limit = 64 << 20, watch, timeout = timeoutMs, trace = false } = {}) => new Promise((resolve, reject) => {
    const left = deadline - Date.now();
    if (left <= 0) { reject(new DeadlineError()); return; }
    const child = cp.spawn(bin, [...args, ...gitArgs], { env: trace ? { ...base, GIT_TRACE_PACKET: '1' } : base, cwd: home, detached: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (child.pid) track(child.pid);
    const out = []; let outBytes = 0; let err = ''; let stop = null; let peak = 0;
    const kill = (why) => { if (stop) return; stop = why; try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    child.stdout.on('data', (b) => { outBytes += b.length; if (outBytes > limit) kill('limit'); else out.push(b); });
    child.stderr.on('data', (b) => { if (err.length < (trace ? 65536 : 16384)) err += b.toString('utf8'); });
    child.on('error', (e) => { err += e.message; });
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    const timer = setTimeout(() => kill(left < timeout ? 'deadline' : 'timeout'), Math.min(timeout, left));
    const poll = watch && setInterval(() => { const n = dirBytes(watch.dir); peak = Math.max(peak, n); if (n > watch.maxBytes) kill('watch'); }, 50);
    child.on('close', (status) => {
      untrack(child.pid);
      clearTimeout(timer); if (poll) clearInterval(poll);
      if (watch) peak = Math.max(peak, dirBytes(watch.dir));
      if (stop === 'deadline') { reject(new DeadlineError()); return; }
      const stderr = (token ? err.split(token).join('***') : err).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
      resolve({ status: stop ? -1 : status, stop, stdout: Buffer.concat(out), stderr, peak });
    });
  });
  return { run, bin };
}

// Thrown by a runner's run once its one deadline has passed.
export class DeadlineError extends Error {
  constructor() { super('the fetch ran past its deadline'); this.deadline = true; }
}

export async function gitVersion(git) {
  const r = await git.run(['version']);
  const m = r.stdout.toString().match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

export function dirBytes(dir) {
  let n = 0;
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else try { n += fs.lstatSync(p).size; } catch {}
    }
  };
  walk(dir);
  return n;
}

// Sizes and types of objects, read with cat-file --batch-check, which reads
// no object body. A missing object comes back as type 'missing'.
export async function objectInfo(git, gitDir, oids) {
  if (!oids.length) return new Map();
  const r = await git.run(['--git-dir=' + gitDir, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: oids.join('\n') + '\n' });
  if (r.status !== 0) throw new Error('git cat-file --batch-check failed: ' + r.stderr.slice(0, 300));
  const info = new Map();
  for (const line of r.stdout.toString('latin1').split('\n')) {
    const [oid, type, size] = line.split(' ');
    if (oid) info.set(oid, { type, size: type === 'missing' ? 0 : Number(size) });
  }
  return info;
}

// Reads object bodies as bytes, never decoded as text, so a binary file keeps
// its exact bytes and blob id. maxBytes bounds everything read at once; check
// sizes with objectInfo first.
export async function readObjects(git, gitDir, oids, { maxBytes = 64 << 20 } = {}) {
  const out = new Map();
  if (!oids.length) return out;
  const r = await git.run(['--git-dir=' + gitDir, 'cat-file', '--batch'], { input: oids.join('\n') + '\n', limit: maxBytes + oids.length * 128 });
  if (r.status !== 0) throw new Error(r.stop === 'limit' ? 'objects larger than ' + maxBytes + ' bytes in total' : 'git cat-file --batch failed: ' + r.stderr.slice(0, 300));
  const buf = r.stdout;
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const [oid, type, size] = buf.subarray(at, nl).toString('latin1').split(' ');
    if (type === 'missing') { at = nl + 1; continue; }
    const n = Number(size);
    out.set(oid, buf.subarray(nl + 1, nl + 1 + n));
    at = nl + 1 + n + 1;
  }
  return out;
}
