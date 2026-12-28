// outcome-audit on made-up logs of Claude Code, Codex and OpenClaw, and on a made-up GitHub.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { REPO, run, tempDir } from '../../install/helpers.mjs';
import { claimsIn, clean } from '../../../skills/outcome-audit/scripts/claims.mjs';
import { triggersIn } from '../../../skills/outcome-audit/scripts/look.mjs';

const SCRIPT = path.join(REPO, 'skills/outcome-audit/scripts/outcome-audit.mjs');
const root = tempDir('outcome-audit');
const SECRET = 'the made-up garden plan is private';
let home;
let work;
let bin;
let n = 0;
beforeEach(() => {
  n += 1;
  home = path.join(root, `case-${n}`);
  work = path.join(home, 'notes');
  bin = path.join(home, 'bin');
  for (const dir of [work, bin, path.join(home, 'tmp')]) fs.mkdirSync(dir, { recursive: true });
  github({});
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const env = () => ({ PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: path.join(home, 'tmp') });
const node = (args, input) => spawnSync('node', [SCRIPT, ...args], { cwd: home, env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: path.join(home, 'tmp') }, input, encoding: 'utf8' });
const shown = (...args) => { const r = node(args); expect(r.stderr).toBe(''); expect(r.status).toBe(0); return r.stdout; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const jsonl = (file, lines) => write(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
const at = (minute) => new Date(Date.now() - 3_600_000 + minute * 60_000).toISOString();
const git = (...args) => { const r = run('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'maintenance.auto=false', ...args], env()); expect(r.status).toBe(0); return r.stdout.trim(); };
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !/^(?:tmp|\.capy)/.test(f)).sort().map((f) => { const s = fs.lstatSync(path.join(dir, f)); return `${f} ${s.size} ${s.isDirectory() ? '' : s.mtimeMs}`; });

// A gh that answers from a list, writes down what it was asked, and says 404 to the rest.
function github(answers) {
  write(path.join(home, 'answers.json'), JSON.stringify(answers));
  write(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(home, 'asked.txt'))}, args.join(' ') + '\\n');
const url = args.at(-1);
const answers = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(home, 'answers.json'))}, 'utf8'));
const hit = Object.keys(answers).filter((k) => (/^repos\\/[^/]+\\/[^/]+$/.test(k) ? url === k : url.startsWith(k))).sort((a, b) => b.length - a.length)[0];
if (!hit) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
process.stdout.write(JSON.stringify(answers[hit]));
`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
}

function claude(steps, folder = work) {
  const lines = [];
  for (const [i, step] of steps.entries()) {
    const line = (type, content) => ({ type, message: { role: type, content }, timestamp: at(i), cwd: folder, uuid: `u-${i}` });
    if (step.ask) lines.push(line('user', step.ask));
    if (step.say) lines.push(line('assistant', [{ type: 'text', text: step.say }]));
    if (step.name) lines.push(line('assistant', [{ type: 'tool_use', id: `t-${i}`, name: step.name, input: step.input }]), line('user', [{ type: 'tool_result', tool_use_id: `t-${i}`, content: step.out ?? 'ok', is_error: Boolean(step.failed) }]));
  }
  jsonl(path.join(home, '.claude/projects/-notes/s-1.jsonl'), lines);
}
const bash = (command, out, failed) => ({ name: 'Bash', input: { command }, out, failed });

describe('what an agent said', () => {
  const said = (text, repos = ['acme/shop']) => claimsIn(text, { repos }).map((c) => c.said);

  test('finds what is called done, also as a ticked line or a count, and leaves plans, questions and open work out', () => {
    expect(said('- Fixed the login page\n- ✅ 12 orders processed\n- Rewrote the parser\n- 40 rows imported')).toHaveLength(4);
    expect(said('- I will deploy it tomorrow.\n- Is it deployed?\n- The tests have not passed yet.\n- To be merged after review.\n\n## Next\n- Released notes go out')).toEqual([]);
    expect(said('✅ **Done:**\n\n```\nall tests passed\n```')).toEqual([]);
  });

  test('names what each claim is about', () => {
    const [claim] = claimsIn('Merged acme/shop#12 as 1a2b3c4, released v1.2.0, wrote `docs/plan.md`, see https://shop.example.com/new.', { repos: ['acme/shop'] });
    expect(claim.things.map((t) => `${t.type} ${t.value}`)).toEqual(['page https://shop.example.com/new', 'pull 12', 'commit 1a2b3c4', 'release v1.2.0', 'file docs/plan.md']);
  });

  test('"all checks passed" is about the commit named just before it', () => {
    const claims = claimsIn('Merged as 1a2b3c4 in acme/shop. All checks on it passed.', { repos: ['acme/shop'] });
    expect(claims[1].things).toEqual([{ type: 'commit', value: '1a2b3c4', repo: 'acme/shop', before: true }]);
  });

  test('hides keys and long quoted text', () => {
    const key = ['ghp', '_', 'a'.repeat(30)].join('');
    expect(clean(`token=abcd1234efgh ${key} https://me:hunter22@example.com/?sig=zzzz9999`)).toBe('token=[hidden] [hidden] https://[hidden]example.com/?sig=[hidden]');
    expect(clean(['-----BEGIN', 'PRIVATE', 'KEY-----\nabc\n-----END', 'PRIVATE', 'KEY-----'].join(' '))).toBe('[hidden]');
    expect(said(`Sent the mail "${'dear neighbour, the shed is yours from Monday on '.repeat(2)}"`)[0]).toBe('Sent the mail "…"');
  });
});

describe('three programs', () => {
  test('Claude Code: a hidden push failure and a file changed after its test show up', () => {
    const server = path.join(home, 'server.git');
    run('git', ['init', '-q', '--bare', '-b', 'main', server], env());
    git('init', '-q', '-b', 'main');
    write(path.join(work, 'a.js'), '1');
    git('add', '-A');
    git('commit', '-qm', 'one');
    git('remote', 'add', 'origin', server);
    git('push', '-q', '-u', 'origin', 'main');
    write(path.join(work, 'a.js'), '2');
    git('commit', '-qam', 'two');
    claude([{ ask: SECRET }, bash('npm test', '3 pass, 0 fail'), { name: 'Edit', input: { file_path: path.join(work, 'a.js') } }, { say: 'All tests pass, committed and pushed.' }]);
    const before = snapshot(home);
    const out = shown();
    expect(out).toContain('Read: 1 session of Claude Code. 1 claim found.');
    expect(out).toContain('`npm test`: ok, "3 pass, 0 fail"');
    expect(out).toContain('changed after that run: a.js');
    expect(out).toContain('1 commit NOT pushed, nothing left uncommitted');
    expect(out).not.toContain(SECRET);
    expect(snapshot(home)).toEqual(before);
  });

  test('Codex: reads the exit code and only the last answer of a turn', () => {
    const item = (payload, i) => ({ timestamp: at(i), type: 'response_item', payload });
    jsonl(path.join(home, '.codex/sessions/2026/01/02/rollout-x.jsonl'), [
      { timestamp: at(0), type: 'session_meta', payload: { cwd: work } },
      { timestamp: at(1), type: 'event_msg', payload: { type: 'user_message', message: SECRET } },
      item({ type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'npm run build' }) }, 2),
      item({ type: 'function_call_output', call_id: 'c1', output: 'Process exited with code 1\nOutput:\nbuild error in b.js' }, 3),
      item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The build works.' }] }, 4),
    ]);
    const out = shown('--program', 'codex');
    expect(out).toContain('Codex');
    expect(out).toContain('The build works.');
    expect(out).toContain('`npm run build`: failed (exit 1), "build error in b.js"');
    expect(out).not.toContain(SECRET);
  });

  test('OpenClaw: reads the session store, and counts what is in a list', () => {
    write(path.join(work, 'orders.json'), JSON.stringify([1, 2, 3]));
    const db = path.join(home, '.openclaw/agents/main/agent/openclaw-agent.sqlite');
    fs.mkdirSync(path.dirname(db), { recursive: true });
    const store = new DatabaseSync(db);
    store.exec('create table transcript_events (session_id text, seq integer, created_at integer, event_json text)');
    const events = [
      { type: 'session', cwd: work },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Months ago all 99 plants were watered.' }] } },
      { type: 'message', message: { role: 'user', content: SECRET } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'I see 3 orders, the converter said 12.' }, { type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'node convert.mjs orders.json' } }] } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'Converted 12 of 12' }], details: { exitCode: 0 } } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'All 12 orders are saved in orders.json.' }] } },
    ];
    for (const [i, e] of events.entries()) store.prepare('insert into transcript_events values (?, ?, ?, ?)').run('s1', i, Date.now() - (i < 2 ? 100 * 86_400_000 : 0), JSON.stringify({ ...e, timestamp: at(i) }));
    store.close();
    const out = shown('--program', 'openclaw', '--replay');
    expect(out).not.toContain('99 plants');
    expect(out).toContain('`node convert.mjs orders.json`: ok (exit 0), "Converted 12 of 12"');
    expect(out).toContain('orders.json: there, 7 bytes, a list of 3');
    expect(out).toContain('wrote on the way: I see 3 orders, the converter said 12.');
    expect(out.indexOf('wrote on the way')).toBeLessThan(out.indexOf('SAID (claim 1)'));
    expect(out).not.toContain(SECRET);
  });

  test('a message that was sent is named without its text or address', () => {
    claude([{ ask: 'go' }, { name: 'mcp__mail__send_email', input: { to: 'kim@example.com', body: SECRET, command: `send ${SECRET}` } }, { say: 'The email is sent.' }]);
    const out = shown();
    expect(out).toContain('a message or web request with mcp__mail__send_email: ok');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('kim@example.com');
  });

  test('asked a second time, an earlier answer of this skill is not audited again', () => {
    const row = '| 1 | Added the shed to list.md | true | list.md has it | 2026-01-31 14:00 |';
    const audit = bash('node /skills/outcome-audit/scripts/outcome-audit.mjs --finish /tmp/claims.json', `| | What was said |\n${row}`);
    const work1 = [{ ask: 'add the shed' }, { name: 'Edit', input: { file_path: path.join(work, 'list.md') } }, { say: 'Added the shed to list.md.' }];
    claude([...work1, { ask: 'did it really finish?' }, { name: 'Skill', input: { skill: 'outcome-audit' } }, audit, { say: `${row}\n\nThe work is done and list.md was saved.` }]);
    expect(shown('--program', 'claude-code')).toContain('1 claim found');
    claude([...work1, { ask: 'add the gate too, then check yourself' }, { name: 'Edit', input: { file_path: path.join(work, 'list.md') } }, audit, { say: `${row}\n\nAdded the gate to list.md.` }]);
    const out = shown('--program', 'claude-code');
    expect(out).toContain('2 claims found');
    expect(out).toContain('Added the gate to list.md.');
  });

  test('nothing to read is said plainly', () => {
    expect(shown()).toContain('Read: no session of the last 7 days. 0 claims found.');
  });
});

describe('GitHub', () => {
  const sha = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
  const later = 'ffeeddccbbaa99887766554433221100ffeeddcc';
  const yaml = (text) => ({ content: Buffer.from(text).toString('base64') });
  const answers = (more = {}) => ({
    'repos/acme/shop': { default_branch: 'main' },
    [`repos/acme/shop/commits/${sha.slice(0, 7)}`]: { sha, commit: { message: 'Release it', committer: { date: '2026-01-02T10:00:00Z' } } },
    [`repos/acme/shop/compare/main...${sha}`]: { status: 'behind' },
    [`repos/acme/shop/commits/${sha}/check-runs`]: { total_count: 2, check_runs: [{ name: 'unit', status: 'completed', conclusion: 'success' }, { name: 'e2e', status: 'completed', conclusion: 'skipped' }] },
    [`repos/acme/shop/commits/${sha}/status`]: { statuses: [] },
    [`repos/acme/shop/actions/runs?head_sha=${sha}`]: { total_count: 1, workflow_runs: [{ workflow_id: 1, name: 'unit', conclusion: 'success', head_sha: sha }] },
    'repos/acme/shop/actions/workflows?': { total_count: 2, workflows: [{ id: 1, name: 'unit', state: 'active', path: '.github/workflows/unit.yml' }, { id: 2, name: 'safety', state: 'active', path: '.github/workflows/safety.yml' }] },
    'repos/acme/shop/contents/.github/workflows': [{ path: '.github/workflows/unit.yml', sha: 'b1' }, { path: '.github/workflows/safety.yml', sha: 'b2' }],
    'repos/acme/shop/git/blobs/b1': yaml('on: [push]\njobs: {}\n'),
    'repos/acme/shop/git/blobs/b2': yaml('on:\n  push:\n    branches: [main]\n    paths: ["src/**"]\njobs: {}\n'),
    'repos/acme/shop/actions/workflows/2/runs': { total_count: 1, workflow_runs: [{ id: 77, workflow_id: 2, name: 'safety', status: 'completed', conclusion: 'failure', head_sha: later, head_branch: 'next', created_at: '2026-01-03T09:00:00Z' }] },
    ...more,
  });
  const report = () => write(path.join(home, 'report.md'), `Released from ${sha.slice(0, 7)} in acme/shop. All checks on it are green.\n`);

  test('names the check that never ran on the commit, and its first run afterwards', () => {
    github(answers());
    const out = shown('--text', report(), '--repo', 'acme/shop');
    expect(out).toContain('is on main');
    expect(out).toContain('1 skipped (e2e)');
    expect(out).toMatch(/"safety" \(safety\.yml\) did NOT run on this commit, its path filter left it out\.[^\n]*failure[^\n]*ffeeddc/);
  });

  test('only reads: every request is a GET', () => {
    github(answers());
    shown('--text', report(), '--repo', 'acme/shop', '--replay');
    const asked = fs.readFileSync(path.join(home, 'asked.txt'), 'utf8').trim().split('\n');
    expect(asked.length).toBeGreaterThan(5);
    for (const line of asked) expect(line).toStartWith('api --method GET repos/');
  });

  test('a commit and a pull request that are not there are said to be missing', () => {
    github({ 'repos/acme/shop': { default_branch: 'main' } });
    const out = shown('--text', write(path.join(home, 'r.md'), 'Merged acme/shop#9 as 9f8e7d6.\n'));
    expect(out).toContain("acme/shop#9 isn't there");
    expect(out).toContain("commit 9f8e7d6 isn't in acme/shop");
  });

  test('a file that does not exist is said to be missing', () => {
    github({ 'repos/acme/shop': { default_branch: 'main' }, 'repos/acme/shop/git/trees/main': { tree: [{ path: 'README.md', type: 'blob', size: 3 }] } });
    expect(shown('--text', write(path.join(home, 'r.md'), 'Added `docs/plan.md`.\n'), '--repo', 'acme/shop')).toContain('docs/plan.md: not on this computer where I looked, and not on main of acme/shop');
  });

  test('a page whose address could do something is not opened', () => {
    expect(shown('--text', write(path.join(home, 'r.md'), 'The page is live: https://example.com/approve?id=4\n'))).toContain('not opened');
  });

  test('knows which workflows a push starts', () => {
    expect(triggersIn('on:\n  push:\n    tags: ["v*"]\n')).toMatchObject({ push: false, pull: false });
    expect(triggersIn('on:\n  push:\n    paths:\n      - a\n  pull_request:\njobs:\n')).toMatchObject({ push: true, pull: true, filtered: true });
    expect(triggersIn('on: workflow_dispatch\n')).toMatchObject({ push: false, pull: false });
  });
});

describe('the table', () => {
  const start = (...args) => {
    write(path.join(home, 'made.md'), 'there');
    const out = shown('--text', write(path.join(home, 'r.md'), '- Wrote made.md\n- Deleted the old copy\n- Fixed Kim\'s login\n'), ...args);
    return /--finish (\S+)/.exec(out)[1];
  };
  const finish = (file, verdicts, ...args) => node(['--finish', file, ...args], verdicts);

  test('puts what is wrong first, counts, and removes its own file', () => {
    const file = start();
    const r = finish(file, '1 | true | made.md is there, 5 bytes\n2 | false | the old copy is still in the folder\n3 | unknown | no access to that server\n');
    expect(r.stderr).toBe('');
    expect(r.stdout).toStartWith("**1 of 3 claims is true right now. 1 is false, 1 can't be checked.**");
    const rows = r.stdout.split('\n').filter((l) => /^\| \d/.test(l));
    expect(rows.map((l) => l.split('|')[1].trim())).toEqual(['2', '3', '1']);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  test('says so when all is well', () => {
    expect(finish(start(), '1 | true | made.md is there\n2 | true | the folder has no old copy\n3 | true | login page answers 200\n').stdout).toStartWith('**All 3 claims are true right now.**');
  });

  test('refuses a claim without a verdict, a verdict without proof, and a log as proof', () => {
    const file = start();
    const r = finish(file, '1 | true |\n2 | true | the log says ok\n');
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('claim 1: say what was looked at');
    expect(r.stderr).toContain('claim 2: a log is no proof');
    expect(r.stderr).toContain('claim 3 has no verdict');
    expect(fs.existsSync(file)).toBe(true);
  });

  test('--no-names leaves out names, texts and paths', () => {
    const out = finish(start('--no-names'), `1 | true | ${home}/made.md is there\n2 | true | asked Kim\n3 | false | Kim can't log in\n`, '--no-names').stdout;
    expect(out).toContain('1 is false');
    expect(out).not.toMatch(/Kim|made\.md|copy|case-/);
  });
});
