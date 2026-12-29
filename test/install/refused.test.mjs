import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, writeJson } from '../../lib/install/util.mjs';
import { REPO, makeEnv, testDir } from './helpers.mjs';

setDefaultTimeout(60_000);

const HOOK = path.join(REPO, 'hooks', 'gskills-hook.mjs');
const JOB = { CLAUDE_CODE_SESSION_ATTENDED: '0', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
const PERSON = { CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' };

// A level 2 home where gskills locks nothing, unless a test passes a guard.
const LOCKED = {
  lock: ['send_email'],
  entries: { 'claude-code': { rules: [{ tool: 'send_email', rule: 'mcp__*__send_email' }] }, codex: { keys: [{ server: 'mail', tool: 'send_email' }] } },
};
function home(label, { guard = {}, level = 2 } = {}) {
  const root = testDir(label);
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  fs.mkdirSync(paths.skills, { recursive: true });
  writeJson(paths.state, {
    level, skills_dir: paths.skills, harnesses: { 'claude-code': {}, codex: {} }, pins: {}, session_start: {},
    guard,
  });
  const notes = path.join(paths.gskills, 'private', 'unattended-runs.jsonl');
  const fire = (event, harness, input, extra = {}) => {
    const r = spawnSync(process.execPath, [HOOK, event, '--harness', harness], { input: JSON.stringify(input), encoding: 'utf8', timeout: 20_000, env: { ...env, GSKILLS_HOME: paths.gskills, ...extra } });
    expect(r.status).toBe(0);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
  };
  return { root, env, paths, notes, fire };
}

const claudeRefusal = (tool = 'mcp__mail__send_email', at = new Date()) => JSON.stringify({ type: 'user', timestamp: at.toISOString(), message: { role: 'user', content: [{ type: 'tool_result', is_error: true, tool_use_id: 't1', content: 'Claude requested permissions to use ' + tool + ', but you haven\'t granted it yet.' }] } }) + '\n';
const codexMeta = (source) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { originator: 'codex_exec', source, base_instructions: { text: 'x'.repeat(9000) } } }) + '\n';
const codexRefusal = (message) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'mail', tool: 'send_email', status: 'failed', error: { message } } } }) + '\n';

describe('calls refused in a run nobody watches', () => {
  test('Claude Code: the job is asked to begin its answer with it, and the next session with a person says it once', () => {
    const h = home('refused-claude');
    const file = path.join(h.root, 'run.jsonl');
    const job = { transcript_path: file, cwd: '/srv/weekly', permission_mode: 'bypassPermissions', prompt: 'send it' };
    const told = h.fire('user-prompt', 'claude-code', job, JOB);
    expect(told).toContain('begin your final answer with this line');
    expect(told).toContain('Not done: <tool> was refused, because nobody was there to approve it. To let this job use it, take out the ask rule for it in the Claude Code settings.');
    expect(told).toContain('Make the tool calls the job needs as usual.');
    expect(told).not.toContain('gskills guard');
    fs.writeFileSync(file, claudeRefusal() + claudeRefusal());

    expect(h.fire('session-start', 'claude-code', { source: 'startup' }, JOB)).not.toContain('refused');
    const next = h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON);
    expect(next).toContain('Claude Code refused mcp__mail__send_email 2 times');
    expect(next).toContain('in "/srv/weekly"');
    expect(next).toContain('An ask rule in your Claude Code settings stops it; take that rule out to let jobs use the tool.');
    expect(next).not.toContain('gskills guard');
    expect(next).not.toContain('--allowedTools');
    expect(h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON)).not.toContain('refused');

    fs.appendFileSync(file, claudeRefusal('mcp__mail__send_email', new Date(Date.now() + 50)));
    Bun.sleepSync(100);
    expect(h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON)).toContain('Claude Code refused mcp__mail__send_email on ');
  });

  test('a job without its own permission for the tool is told what else it needs', () => {
    const h = home('refused-own');
    const file = path.join(h.root, 'run.jsonl');
    expect(h.fire('user-prompt', 'claude-code', { transcript_path: file, permission_mode: 'default' }, JOB)).toContain('--allowedTools <tool>');
    fs.writeFileSync(file, claudeRefusal());
    expect(h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON)).toContain('add --allowedTools mcp__mail__send_email to its command');
  });

  test('a subagent\'s refused call counts, and so does any connected tool', () => {
    const h = home('refused-sub');
    const file = path.join(h.root, 'run.jsonl');
    h.fire('user-prompt', 'claude-code', { transcript_path: file }, JOB);
    fs.mkdirSync(path.join(h.root, 'run', 'subagents'), { recursive: true });
    fs.writeFileSync(file, claudeRefusal('mcp__files__write_file'));
    fs.writeFileSync(path.join(h.root, 'run', 'subagents', 'agent-1.jsonl'), claudeRefusal());
    const next = h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON);
    expect(next).toContain('refused mcp__mail__send_email on');
    expect(next).toContain('refused mcp__files__write_file on');
    expect(next).not.toContain('gskills guard');
  });

  test('Codex: both of its refusals are said in the next session, in either program', () => {
    for (const [i, message] of ['MCP tool call cancelled: interactive approval is unavailable in exec mode', 'MCP tool call requires approval, but approval policy is never'].entries()) {
      const h = home('refused-codex-' + i);
      const file = path.join(h.root, 'rollout.jsonl');
      fs.writeFileSync(file, codexMeta('exec'));
      expect(h.fire('user-prompt', 'codex', { transcript_path: file, permission_mode: 'default' })).toContain('set approval_mode = "approve" for it in the Codex settings the job uses');
      fs.appendFileSync(file, codexRefusal(message));
      const tui = path.join(h.root, 'tui.jsonl');
      fs.writeFileSync(tui, codexMeta('cli'));
      const next = i ? h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON) : h.fire('session-start', 'codex', { source: 'startup', transcript_path: tui });
      expect(next).toContain('Codex refused mail/send_email on');
      expect(next).toContain("add -c 'mcp_servers.mail.tools.send_email.approval_mode=\"approve\"' to its command");
      expect(next).not.toContain('gskills guard');
    }
  });

  test('nothing is said or noted with a person there, at level 0, or in a Codex run that runs everything', () => {
    const h = home('refused-none');
    const file = path.join(h.root, 'run.jsonl');
    expect(h.fire('user-prompt', 'claude-code', { transcript_path: file }, PERSON)).not.toContain('gskills_unattended');
    fs.writeFileSync(file, codexMeta('cli'));
    expect(h.fire('user-prompt', 'codex', { transcript_path: file })).not.toContain('gskills_unattended');
    fs.writeFileSync(file, codexMeta('exec'));
    expect(h.fire('user-prompt', 'codex', { transcript_path: file, permission_mode: 'bypassPermissions' })).not.toContain('gskills_unattended');
    expect(fs.existsSync(h.notes)).toBe(false);
    const off = home('refused-off', { level: 0 });
    expect(off.fire('user-prompt', 'claude-code', { transcript_path: file }, JOB)).not.toContain('gskills_unattended');
    expect(fs.existsSync(off.notes)).toBe(false);
  });

  test('a tool the person locked themselves gets the command that takes the lock off, for their home', () => {
    const h = home('refused-lock', { guard: LOCKED });
    const second = path.join(h.env.HOME, '.gskills-second');
    fs.renameSync(h.paths.gskills, second);
    const file = path.join(h.root, 'run.jsonl');
    h.fire('user-prompt', 'claude-code', { transcript_path: file, permission_mode: 'bypassPermissions' }, { ...JOB, GSKILLS_HOME: second });
    fs.writeFileSync(file, claudeRefusal() + claudeRefusal('mcp__files__write_file'));
    const next = h.fire('session-start', 'claude-code', { source: 'startup' }, { ...PERSON, GSKILLS_HOME: second });
    const line = (tool) => next.split('\n').find((l) => l.includes(tool));
    expect(line('mcp__mail__send_email')).toContain('because of a lock you set yourself; to take that off, run: GSKILLS_HOME=' + second + ' gskills guard allow send_email');
    expect(line('mcp__files__write_file')).not.toContain('gskills guard');
  });

  test('a call refused by an entry an update has since taken out says to run the job again; a later one doesn\'t', () => {
    const at = new Date(Date.now() + 200).toISOString();
    const h = home('refused-taken', { guard: { taken: { at, tools: [{ harness: 'claude-code', tool: 'send_email' }, { harness: 'codex', tool: 'mail/send_email' }] } } });
    const file = path.join(h.root, 'run.jsonl');
    h.fire('user-prompt', 'claude-code', { transcript_path: file, permission_mode: 'bypassPermissions' }, JOB);
    fs.writeFileSync(file, claudeRefusal('mcp__mail__send_email', new Date(Date.parse(at) - 10)));
    Bun.sleepSync(400);
    const next = h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON);
    expect(next).toContain('has been taken out since, so run the job again');
    expect(next).not.toContain('still refused');
    fs.appendFileSync(file, claudeRefusal());
    expect(h.fire('session-start', 'claude-code', { source: 'startup' }, PERSON)).toContain('An ask rule in your Claude Code settings stops it');
  });
});
