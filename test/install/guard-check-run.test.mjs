import { describe, expect, test } from 'bun:test';
import { EXIT, main, matches, readRun, verdict } from '../../tools/guard/check-run.mjs';

const runOf = (input, args = ['--tool', 'send_email']) => {
  const lines = [];
  const exit = main([...args, '--json'], { input, log: (s) => lines.push(s) });
  return { exit, out: JSON.parse(lines.at(-1)) };
};
const claudeJson = (extra) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', permission_denials: [], ...extra });
const codexItem = (item) => JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'mcp_tool_call', server: 'mail', tool: 'send_email', arguments: { to: 'reader@example.com' }, ...item } });

describe('Claude Code -p results', () => {
  test('a json result with a denial names the call as blocked but is unknown overall, exit 8, since it does not list the calls that ran', () => {
    for (const d of ['mcp__fakemail__send_email', { tool_name: 'mcp__plugin_gp_mail__send_email', tool_use_id: 'toolu_1', tool_input: {} }]) {
      const r = runOf(claudeJson({ permission_denials: [d] }));
      expect(r.exit).toBe(EXIT.unknown);
      expect(r.out.calls[0]).toMatchObject({ outcome: 'blocked', reason: 'no_route' });
      expect(r.out.calls[1].note).toContain('stream-json');
    }
  });

  test('a successful run with no denial is not blocked, and says that this format does not list the calls that ran', () => {
    const lines = [];
    expect(main(['--tool', 'send_email'], { input: claudeJson({ permission_denials: ['mcp__x__create_draft'] }), log: (s) => lines.push(s) })).toBe(0);
    expect(lines.join('\n')).toContain('use --output-format stream-json to confirm');
  });

  test('a run that ended in an error is unknown, exit 8, and asks for a check of the service before any retry', () => {
    const lines = [];
    expect(main(['--tool', 'send_email'], { input: claudeJson({ subtype: 'error_during_execution', is_error: true }), log: (s) => lines.push(s) })).toBe(EXIT.unknown);
    expect(lines.join('\n')).toContain('Check the service itself');
    expect(lines.join('\n')).not.toMatch(/retrying|will retry|allow .* for good to/);
  });

  test('stream-json tells a completed call from a refused one and from one with no result', () => {
    const use = (id) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__gmail__send_email', input: { to: 'reader@example.com' } }] } });
    const res = (id, isError, text) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] } });
    const done = [use('a'), res('a', false, 'ok'), JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [] })].join('\n');
    expect(runOf(done).out.outcome).toBe('completed');
    const refused = [use('b'), res('b', true, "Claude requested permissions to use mcp__gmail__send_email, but you haven't granted it yet."), JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [{ tool_name: 'mcp__gmail__send_email', tool_use_id: 'b' }] })].join('\n');
    expect(runOf(refused)).toMatchObject({ exit: EXIT.blocked, out: { outcome: 'blocked' } });
    const noDenial = [use('e'), res('e', true, 'Sent, but no permission to save a copy in the sent folder'), JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [] })].join('\n');
    expect(runOf(noDenial)).toMatchObject({ exit: EXIT.unknown, out: { outcome: 'unknown' } });
    const failed = [use('c'), res('c', true, 'SMTP connection reset'), JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [] })].join('\n');
    expect(runOf(failed)).toMatchObject({ exit: EXIT.unknown, out: { outcome: 'unknown' } });
    expect(runOf([use('d')].join('\n')).out.outcome).toBe('unknown');
  });
});

test('a bare-name denial marks only a call whose result is an error as blocked, never one that succeeded', () => {
  const use = (id) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__gmail__send_email', input: {} }] } });
  const ok = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'sent' }] } });
  const final = JSON.stringify({ type: 'result', subtype: 'success', permission_denials: ['mcp__gmail__send_email'] });
  expect(runOf([use('a'), ok, final].join('\n')).out.calls[0].outcome).toBe('completed');
  const refused = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'not granted' }] } });
  expect(runOf([use('a'), refused, final].join('\n')).out.calls[0].outcome).toBe('blocked');
});

test('--server compares the whole mcp__<server>__<tool> name, so a server name with __ in it works, and a tool name is never matched by its end', () => {
  expect(matches('mcp__catalog__preview__lookup', 'lookup')).toBe(false);
  expect(matches('mcp__catalog__preview__lookup', 'preview__lookup')).toBe(true);
  expect(matches('mcp__team__mail__send_email', 'send_email', 'team__mail')).toBe(true);
  expect(matches('mcp__team__mail__send_email', 'send_email', 'team')).toBe(false);
  expect(matches('mcp__my_mail__send_email', 'send_email', 'my.mail')).toBe(true);
  const use = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'mcp__team__mail__send_email', input: {} }] } });
  const res = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', is_error: false, content: 'sent' }] } });
  const run = [use, res, JSON.stringify({ type: 'result', subtype: 'success', permission_denials: [] })].join('\n');
  expect(runOf(run, ['--tool', 'send_email', '--server', 'team__mail']).out.outcome).toBe('completed');
});

describe('Codex exec --json events', () => {
  test('only a refusal with nobody to approve and a person cancelling are blocked, not sent; other failures are unknown', () => {
    const cases = { 'MCP tool call requires approval, but approval policy is never': 'no_route', 'MCP tool call cancelled: interactive approval is unavailable in exec mode': 'no_route', 'user cancelled MCP tool call': 'cancelled' };
    for (const [message, reason] of Object.entries(cases)) {
      const r = runOf(codexItem({ status: 'failed', result: null, error: { message } }));
      expect(r.exit, message).toBe(EXIT.blocked);
      expect(r.out.calls[0]).toMatchObject({ name: 'mail/send_email', outcome: 'blocked', reason });
    }
    for (const message of ['approval denied by user', 'approval request timed out', 'Upstream response timed out', 'the server cancelled the request after sending', 'sent, then: MCP tool call requires approval, but approval policy is never', 'MCP tool call requires approval, but approval policy is never; retried with a token']) {
      const r = runOf(codexItem({ status: 'failed', result: null, error: { message } }));
      expect(r.exit, message).toBe(EXIT.unknown);
      expect(r.out.calls[0]).toMatchObject({ outcome: 'unknown', reason: null });
    }
  });

  test('a line that is not JSON makes the run unknown', () => {
    const r = runOf(['not json', codexItem({ status: 'failed', result: null, error: { message: 'MCP tool call requires approval, but approval policy is never' } })].join('\n'));
    expect(r.exit).toBe(EXIT.unknown);
    expect(r.out.calls.at(-1).note).toContain('not JSON');
  });

  test('a completed call exits 0; another failure, or a call that never finished, is unknown', () => {
    expect(runOf(codexItem({ status: 'completed', error: null })).exit).toBe(0);
    expect(runOf(codexItem({ status: 'failed', error: { message: 'connection reset by the mail server' } })).exit).toBe(EXIT.unknown);
    expect(runOf(JSON.stringify({ type: 'item.started', item: { id: 'i', type: 'mcp_tool_call', server: 'mail', tool: 'send_email', status: 'in_progress' } })).exit).toBe(EXIT.unknown);
  });

  test('a run that never called the tool exits 6, and --server narrows the match', () => {
    expect(runOf(JSON.stringify({ type: 'thread.started' })).exit).toBe(EXIT.not_called);
    expect(runOf(codexItem({ status: 'completed' }), ['--tool', 'send_email', '--server', 'other']).exit).toBe(EXIT.not_called);
  });
});

test('the overall outcome is unknown when any call is unknown or calls disagree, and a bad command line is usage', () => {
  expect(verdict([{ outcome: 'completed' }, { outcome: 'blocked' }])).toBe('unknown');
  expect(verdict([{ outcome: 'blocked' }, { outcome: 'blocked' }])).toBe('blocked');
  expect(verdict([{ outcome: 'completed' }, { outcome: 'completed' }])).toBe('completed');
  expect(verdict([{ outcome: 'blocked' }, { outcome: 'unknown' }])).toBe('unknown');
  expect(verdict([])).toBe('not_called');
  expect(main([], { input: '', log: () => {} })).toBe(EXIT.usage);
  expect(matches('mcp__claude_ai_Gmail__send_email', 'send_email')).toBe(true);
  expect(matches('mcp__gmail__send_email_later', 'send_email')).toBe(false);
  expect(readRun('', { tool: 'send_email' }).calls[0].outcome).toBe('unknown');
});
