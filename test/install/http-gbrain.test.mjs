// Claude Code or Codex reaches GBrain through an HTTP entry that gbrain setup
// did not write. GBrain refuses the full setup there, and the install must
// finish without touching that entry.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { Gbrain } from '../../lib/install/gbrain.mjs';
import { bun, makeEnv, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const REFUSAL = {
  error: 'setup_hosted_connection', code: 'setup_hosted_connection',
  message: 'This machine already reaches a hosted brain (http://127.0.0.1:3131/mcp).',
  suggestion: 'Nothing to do: the hosted connection is wired.',
  fix: { argv: ['gbrain', 'doctor'] }, class: 'caller', retryable: false, contract_version: 1,
};

// A gbrain that logs its arguments, answers a full setup with `full` and a
// --skills-index-only one with `indexOnly`.
function fakeGbrain(label, { full, indexOnly, stream = 'stdout', before = '' }) {
  const dir = testDir('http-gbrain-' + label);
  const env = makeEnv(dir);
  const log = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'gbrain.mjs');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    'const args = process.argv.slice(2);',
    'fs.appendFileSync(' + JSON.stringify(log) + ", JSON.stringify(args) + '\\n');",
    "const doc = args.includes('--skills-index-only') ? " + JSON.stringify(indexOnly ?? null) + ' : ' + JSON.stringify(full) + ';',
    'const failed = Boolean(doc.code);',
    'process[failed ? ' + JSON.stringify(stream) + " : 'stdout'].write((failed ? " + JSON.stringify(before) + " : '') + JSON.stringify(doc, null, 2) + '\\n');",
    'process.exitCode = failed ? 1 : 0;',
  ].join('\n') + '\n');
  const bin = path.join(dir, 'gbrain');
  fs.writeFileSync(bin, '#!/bin/sh\nexec "' + bun() + '" "' + script + '" "$@"\n', { mode: 0o755 });
  return { gb: new Gbrain(bin, env), calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

const ON = { skill_resolver: { mode: 'on', status: 'ok' } };
const failure = (fn) => { try { fn(); } catch (e) { return e; } return null; };

describe('gbrain setup where the harness reaches GBrain over HTTP', () => {
  test.each([
    ['claude-code', 'stdout', ''],
    ['codex', 'stdout', ''],
    ['claude-code', 'stderr', 'UPGRADE_AVAILABLE 1.0.0 1.0.1\n'],
  ])('%s, refusal on %s: turns on only the skill resolver', (harness, stream, before) => {
    const { gb, calls } = fakeGbrain(harness + '-' + stream, { full: REFUSAL, indexOnly: ON, stream, before });
    expect(gb.setup(harness)).toEqual(ON);
    expect(calls()).toEqual([
      ['setup', harness, '--skill-loading', 'resolve', '--json'],
      ['setup', harness, '--skills-index-only', '--skill-loading', 'resolve', '--json'],
    ]);
  });

  test('any other refusal is not tried again, and its reason is in the error', () => {
    const { gb, calls } = fakeGbrain('other', { full: { ...REFUSAL, code: 'config_unreadable', message: 'config.json is not valid JSON.', suggestion: 'Repair it.' } });
    const e = failure(() => gb.setup('claude-code'));
    expect(e.code).toBe('GSKILLS_RESOLVER_SETUP_FAILED');
    expect(e.cause.message).toBe('config_unreadable: config.json is not valid JSON. Repair it.');
    expect(calls()).toHaveLength(1);
  });

  test('when the second try fails too, the error names that command and its reason', () => {
    const { gb, calls } = fakeGbrain('twice', { full: REFUSAL, indexOnly: { ...REFUSAL, code: 'skill_resolver_setup_incomplete', message: 'No skill folder.', suggestion: '' } });
    const e = failure(() => gb.setup('claude-code'));
    expect(e.message).toContain('gbrain setup claude-code --skills-index-only --skill-loading resolve');
    expect(e.cause.message).toBe('skill_resolver_setup_incomplete: No skill folder.');
    expect(calls()).toHaveLength(2);
  });
});
