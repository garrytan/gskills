import { onTestFinished } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, shellQuote } from '../../lib/install/util.mjs';
import { git, makeEnv, makeSource, publish, readJson, REPO, shimBin, testDir, whichReal } from './helpers.mjs';

// Runs a command on a terminal of its own, types the answer once the question
// is there ('^D' closes the input, '^C' interrupts), and prints what it said.
const PTY = `
import os, pty, sys
answer = {'^D': b'\\x04', '^C': b'\\x03'}.get(sys.argv[1], (sys.argv[1] + '\\n').encode())
pid, fd = pty.fork()
if pid == 0: os.execvp(sys.argv[2], sys.argv[2:])
out, asked = b'', False
while True:
    try: got = os.read(fd, 65536)
    except OSError: break
    if not got: break
    out += got
    if not asked and b'[y/N]' in out: asked = True; os.write(fd, answer)
sys.stdout.buffer.write(out.replace(b'\\r\\n', b'\\n'))
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

export const DAY = 24 * 3600_000;

// A test that compares a whole day's counts starts on one UTC day and ends on
// it: in the last half minute of a day it waits for the next one.
export const withinOneDay = () => { const left = DAY - (Date.now() % DAY); return left < 30_000 ? Bun.sleep(left + 10) : undefined; };

// A stand-in for the server that keeps every request as it came.
export function standIn({ status = 200 } = {}) {
  const got = [];
  const answer = { status, before: null };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    got.push({ method: req.method, path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: await req.text() });
    await answer.before?.();
    return new Response('{}', { status: answer.status });
  } });
  onTestFinished(() => server.stop(true));
  return { got, answer, url: 'http://127.0.0.1:' + server.port + '/ingest' };
}

const addSkills = (dir) => {
  for (const name of ['qr-code', 'archive-data']) fs.cpSync(path.join(REPO, 'skills', name), path.join(dir, 'skills', name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
  const names = fs.readdirSync(path.join(dir, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, 'skills', d.name, 'SKILL.md'))).map((d) => d.name);
  fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ schema_version: 1, skills: Object.fromEntries(names.map((n) => [n, { brain_mode: 'none' }])) }) + '\n');
};

// A home with a claude stand-in, no GBrain and nothing that says CI. No env
// value of the machine the test runs on gets in.
export function machine(label, extra = {}) {
  const root = testDir(label);
  const shim = shimBin(root, { claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/claude.mjs')) + ' "$@"', crontab: 'exit 1' });
  for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')]]) fs.symlinkSync(bin, path.join(shim, name));
  const server = standIn();
  // A machine that lasts: nothing in its root says container.
  const machineRoot = path.join(root, 'machine');
  fs.mkdirSync(path.join(machineRoot, 'proc', '1'), { recursive: true });
  fs.writeFileSync(path.join(machineRoot, 'proc', 'mounts'), '/dev/sda1 / ext4 rw 0 0\n');
  fs.writeFileSync(path.join(machineRoot, 'proc', '1', 'cgroup'), '0::/init.scope\n');
  const env = makeEnv(root, { GSKILLS_TELEMETRY_TEST_ROOT: machineRoot, PATH: shim + ':/usr/bin:/bin', TZ: 'America/Los_Angeles', GSKILLS_TELEMETRY_URL: server.url, GSKILLS_STATE_ROOT: path.join(root, 'resolver'), ...extra });
  const paths = gskillsPaths(env);
  const release = (tag, edit) => {
    const r = publish(root, tag, 'skills-v1', { edit: (dir) => { addSkills(dir); fs.appendFileSync(path.join(dir, 'lib', 'install', 'util.mjs'), '\n// ' + tag + '\n'); edit?.(dir); } });
    git(r.origin, 'tag', '-f', 'stable', tag + '^{}');
    return r;
  };
  const start = (cmd, args, e, input) => new Promise((resolve) => {
    const p = spawn(cmd, args, { env: e, cwd: env.HOME, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (status) => resolve({ status, out }));
    p.stdin.end(input ?? '');
  });
  const m = {
    root, machineRoot, env, paths, server, release,
    install: (args = [], e = env, src = m.src) => start(process.execPath, [path.join(src, 'install.mjs'), '--standalone', '--harness', 'claude-code', ...args], e),
    // The same install with a person at a terminal, who types the answer.
    person: (answer, args = [], e = env) => start('python3', ['-c', PTY, answer, process.execPath, path.join(m.src, 'install.mjs'), '--standalone', '--harness', 'claude-code', ...args], { ...e, PATH: e.PATH }),
    gskills: (args, e = env) => start(path.join(env.HOME, '.bun', 'bin', 'gskills'), args, e),
    hook: (event, input, e = env) => start(process.execPath, [path.join(paths.app, 'hooks', 'gskills-hook.mjs'), event, '--harness', 'claude-code'], e, JSON.stringify(input)),
    use: (skill, e = env) => m.hook('post-tool-use', { hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill }, session_id: 's1' }, e),
    file: (name) => path.join(paths.gskills, 'telemetry', name),
    choice: () => (fs.existsSync(m.file('choice.json')) ? readJson(m.file('choice.json')) : null),
    events: () => (fs.existsSync(m.file('events.jsonl')) ? fs.readFileSync(m.file('events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    edit: (change) => fs.writeFileSync(m.file('choice.json'), JSON.stringify(change(m.choice()))),
    // The first send waits for the day after the choice; this is that day.
    tomorrow: () => m.edit((c) => ({ ...c, send_after: new Date(Date.now() - 1000).toISOString() })),
    // Long enough for a background send that would be wrong.
    settled: async () => { await Bun.sleep(1500); return server.got.length; },
    sent: async (n = 1) => { for (let i = 0; i < 100 && server.got.length < n; i++) await Bun.sleep(100); await Bun.sleep(300); return server.got; },
  };
  m.src = makeSource(root, 'skills-v1', { name: 'runner' });
  addSkills(m.src);
  return m;
}
