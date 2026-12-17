import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode as encodeQr, toSvg } from '../../skills/qr-code/scripts/qr.mjs';
import { scaffoldSkill } from '../../skills/automate-workflow/scripts/automate.mjs';
import { EXITS, formatErrorEnvelope, HarnessProofError } from '../../tools/harness-proof/errors.mjs';
import {
  parseClaudeEvents,
  parseCodexEvents,
  parseGrokEvents,
  parseHarnessEvents,
  parseHermesEvents,
  parseHermesHooksDoctor,
  parseMuseEvents,
} from '../../tools/harness-proof/parsers.mjs';
import {
  ALLOWED_RECEIPT_FIELDS,
  escapeHtml,
  escapeMarkdownCell,
  renderMatrixMarkdown,
  renderProofHtml,
  reRenderFromRawDir,
  sanitizeReceiptRow,
  writeProofOutputs,
} from '../../tools/harness-proof/render.mjs';
import {
  buildDockerRunSpec,
  buildDockerVersionProbeScript,
  buildSandboxEnv,
  estimateModelUsd,
  estimateUsd,
  formatRunSummary,
  parseArgs,
  parseDockerVersionProbeOutput,
  readLatestCodexHookLog,
  runProcessWithTimeout,
  scrubTransientAuth,
  snapshotCodexHookLog,
  verifyCleanUninstall,
} from '../../tools/harness-proof/run.mjs';
import {
  BASELINE_QR_URL,
  buildLiveInvocation,
  expandScenarios,
  HERMES_FLOOR_COMMIT,
  HERMES_PINNED_COMMIT,
  parseHarnessList,
  SCENARIOS,
  qrProofUrl,
  upsertGrokOpenRouterConfig,
} from '../../tools/harness-proof/scenarios.mjs';
import {
  assertContainedNoSymlinks,
  assertRedacted,
  redactText,
  secretCommitment,
  secretEncodings,
  verifyAutomateWorkflow,
  verifyGbrainPersonalAgent,
  verifyHermesFloorCompat,
  verifyNegativeControl,
  verifyQrSvg,
} from '../../tools/harness-proof/verify.mjs';

setDefaultTimeout(60_000);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN_SCRIPT = path.join(REPO_ROOT, 'tools', 'harness-proof', 'run.mjs');
const RENDER_SCRIPT = path.join(REPO_ROOT, 'tools', 'harness-proof', 'render.mjs');
const TMP_DIRS = [];

function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('CLI & scenario config', () => {
  test('parses harness aliases, --harnesses alias, and RFC 2606 URLs only', () => {
    expect(parseHarnessList('claude,codex,grok-build,muse-code')).toEqual(['claude-code', 'codex', 'grok', 'muse']);
    const opts = parseArgs(['--live', '--harnesses', 'grok-build,muse-code', '--scenario', 'all', '--trials', '3']);
    expect(opts.mode).toBe('live');
    expect(opts.harnesses).toEqual(['grok', 'muse']);
    expect(opts.scenarios).toEqual(['qr-code', 'automate-workflow', 'negative-control']);
    expect(opts.trials).toBe(3);
    expect(qrProofUrl('grok-build')).toBe('https://example.com/gskills-proof-grok');
    expect(BASELINE_QR_URL).toBe('https://example.com/gskills-proof-baseline');
    expect(expandScenarios('qr-code,negative-control')).toEqual(['qr-code', 'negative-control']);
  });

  test('upsertGrokOpenRouterConfig preserves [plugins] enabled and updates idempotently', () => {
    const initial = '[plugins]\nenabled = ["gsk"]\n\n[compat.claude]\nhooks = true\n';
    const once = upsertGrokOpenRouterConfig(initial, { modelName: 'x-ai/grok-4.20' });
    expect(once).toContain('[plugins]\nenabled = ["gsk"]');
    expect(once).toContain('[model.or-grok]');
    expect(once).toContain('model = "x-ai/grok-4.20"');
    const twice = upsertGrokOpenRouterConfig(once, { modelName: 'x-ai/grok-4.20' });
    expect(twice).toBe(once);
    const inv = buildLiveInvocation('grok', { prompt: 'hi', grokBackend: 'openrouter' });
    expect(inv.args).toContain('--model');
    expect(inv.args).toContain('or-grok');
    expect(inv.backend).toBe('live_openrouter');
  });
});

describe('all 4 harness event-log parsers', () => {
  test('Claude Code parser: success, max-turns, malformed, truncated, nonzero exit', () => {
    const good = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', plugins: ['gsk@gsk-local'] }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'gsk:qr-code' } }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 8200, num_turns: 4, total_cost_usd: 0.112, usage: { input_tokens: 1000, cache_read_input_tokens: 500, output_tokens: 200 } }),
    ].join('\n');
    const p = parseClaudeEvents(good, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(p.terminalOk).toBe(true);
    expect(p.expectedLoaded).toBe(true);
    expect(p.modelObserved).toBe('claude-opus-5-5');
    expect(p.costStatus).toBe('actual');
    expect(p.costUsd).toBe(0.112);

    const maxTurns = JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true });
    expect(parseClaudeEvents(maxTurns, { exitCode: 0 }).terminalStatus).toBe('max_turns');
    expect(parseClaudeEvents(maxTurns, { exitCode: 0 }).terminalOk).toBe(false);

    const truncated = JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
    expect(parseClaudeEvents(truncated, { exitCode: 0 }).terminalStatus).toBe('missing_terminal');

    expect(parseClaudeEvents('{broken-json', { exitCode: 0 }).malformed).toBe(true);
    expect(parseClaudeEvents(good, { exitCode: 1 }).terminalOk).toBe(false);
  });

  test('Codex parser: success with hook log + command_execution, failure, truncated, malformed', () => {
    const good = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1', model: 'gpt-5.4' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat ~/.gskills/skills/qr-code/SKILL.md' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 48000, cached_input_tokens: 30000, output_tokens: 270 } }),
    ].join('\n');
    const hookLog = JSON.stringify({ harness: 'codex', event: 'user-prompt', outcome: 'delivered', latency_ms: 34, skills: ['qr-code', 'live-state-check'] });
    const p = parseCodexEvents(good, { exitCode: 0, expectedSkill: 'qr-code', hookLogText: hookLog });
    expect(p.terminalOk).toBe(true);
    expect(p.expectedLoaded).toBe(true);
    expect(p.skillInvocations).toEqual(['qr-code']); // standalone pin excluded from task skills
    expect(p.hookLatencyMs).toBe(34);
    expect(p.tokens.input).toBe(48000);

    const failed = JSON.stringify({ type: 'turn.failed', error: { message: 'max turns exceeded' } });
    expect(parseCodexEvents(failed, { exitCode: 0 }).terminalStatus).toBe('max_turns');
    expect(parseCodexEvents(JSON.stringify({ type: 'turn.started' }), { exitCode: 0 }).terminalStatus).toBe('missing_terminal');
    expect(parseCodexEvents('not-json\n', { exitCode: 0 }).malformed).toBe(true);
  });

  test('Grok Build parser: readToolCall + shellToolCall success, max-turns, malformed, truncated', () => {
    const good = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'x-ai/grok-4.20' }),
      JSON.stringify({ type: 'tool_call', readToolCall: { path: '/proof-home/.grok/installed-plugins/gsk-1234/skills/qr-code/SKILL.md' } }),
      JSON.stringify({ type: 'tool_call', shellToolCall: { command: 'node /proof-home/.grok/installed-plugins/gsk-1234/skills/qr-code/scripts/qr.mjs https://example.com/gskills-proof-grok --svg ./proof.svg' } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { inputTokens: 19000, cacheReadTokens: 10000, outputTokens: 240 } }),
    ].join('\n');
    const p = parseGrokEvents(good, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(p.terminalOk).toBe(true);
    expect(p.expectedLoaded).toBe(true);
    expect(p.modelObserved).toBe('x-ai/grok-4.20');
    expect(p.tokens.input).toBe(29000);
    expect(p.tokens.cached_input).toBe(10000);
    expect(p.tokens.output).toBe(240);

    const maxTurns = JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true });
    expect(parseGrokEvents(maxTurns, { exitCode: 0 }).terminalStatus).toBe('max_turns');
    expect(parseGrokEvents(JSON.stringify({ type: 'init' }), { exitCode: 0 }).terminalStatus).toBe('missing_terminal');
    expect(parseGrokEvents('{bad', { exitCode: 0 }).malformed).toBe(true);
  });

  test('Muse Code parser: read-skill-result + run.terminal.completed, max_steps, failed, truncated', () => {
    const good = [
      JSON.stringify({ payload_type: 'runtime.command.accepted', recorded_at: 1000000, payload: {} }),
      JSON.stringify({ payload_type: 'tool.result', recorded_at: 2000000, payload: { output: '<read-skill-result name="qr-code">...</read-skill-result>' } }),
      JSON.stringify({ payload_type: 'run.usage', recorded_at: 3000000, payload: { models: [{ model: 'muse-spark-1.3-contributor', calls: 3, input_tokens: 12000, cached_tokens: 4000, output_tokens: 300 }] } }),
      JSON.stringify({ payload_type: 'run.terminal.completed', recorded_at: 4000000, payload: { terminal: 'completed', reason: null } }),
    ].join('\n');
    const p = parseMuseEvents(good, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(p.terminalOk).toBe(true);
    expect(p.expectedLoaded).toBe(true);
    expect(p.modelObserved).toBe('muse-spark-1.3-contributor');
    expect(p.durationMs).toBe(3000);

    const maxSteps = JSON.stringify({ payload_type: 'run.terminal.failed', payload: { terminal: 'failed', reason: 'max_model_steps reached' } });
    expect(parseMuseEvents(maxSteps, { exitCode: 0 }).terminalStatus).toBe('max_turns');
    expect(parseMuseEvents(JSON.stringify({ payload_type: 'run.lifecycle.started', payload: {} }), { exitCode: 0 }).terminalStatus).toBe('missing_terminal');
    expect(parseMuseEvents('truncated{', { exitCode: 0 }).malformed).toBe(true);
  });
});

describe('QR normalized-grid verifier', () => {
  test('accepts valid QR SVGs across varying --scale, --border, and EC levels L|M|Q|H', () => {
    const url = 'https://example.com/gskills-proof-claude-code';
    for (const ecl of ['L', 'M', 'Q', 'H']) {
      for (const [border, scale] of [[0, 1], [2, 5], [4, 10], [8, 12]]) {
        const qr = encodeQr(url, { ecl });
        const svg = toSvg(qr.modules, { border, scale });
        const res = verifyQrSvg(svg, url, { isFile: false });
        expect(res.ok).toBe(true);
        expect(res.ecl).toBe(ecl);
        expect(res.size).toBe(qr.modules.length);
      }
    }
  });

  test('rejects tampered single-module QR SVG, wrong URL, decorative SVG, and stale file', () => {
    const url = 'https://example.com/gskills-proof-codex';
    const qr = encodeQr(url, { ecl: 'M' });
    const tampered = qr.modules.map((row) => [...row]);
    // Flip a center data module
    const mid = Math.floor(tampered.length / 2);
    tampered[mid][mid] = !tampered[mid][mid];
    const badSvg = toSvg(tampered, { border: 4, scale: 8 });
    const badRes = verifyQrSvg(badSvg, url, { isFile: false });
    expect(badRes.ok).toBe(false);
    expect(badRes.verdict).toBe('grid_mismatch');

    const wrongUrlSvg = toSvg(encodeQr('https://example.com/other', { ecl: 'M' }).modules);
    expect(verifyQrSvg(wrongUrlSvg, url, { isFile: false }).ok).toBe(false);

    const decorative = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#000"/></svg>';
    expect(verifyQrSvg(decorative, url, { isFile: false }).ok).toBe(false);

    // Stale file check
    const dir = mkTmp('hp-qr-stale-');
    const file = path.join(dir, 'proof.svg');
    fs.writeFileSync(file, toSvg(qr.modules), 'utf8');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(file, past, past);
    expect(verifyQrSvg(file, url, { isFile: true, notBeforeMs: Date.now() }).verdict).toBe('stale');
  });
});

describe('real automate.mjs validate-skill good and bad fixtures', () => {
  test('accepts a real valid Light-tier scaffolded skill and rejects an unimplemented Full-tier stub', async () => {
    const dir = mkTmp('hp-aw-');
    const goodWork = path.join(dir, 'good');
    fs.mkdirSync(goodWork, { recursive: true });
    const specFile = path.join(goodWork, 'workflow.spec.json');
    const spec = {
      schema_version: 1,
      name: 'daily-log-triage',
      description: 'Review local daily error logs into one concise read-only triage digest.',
      triggers: ['triage daily local error logs'],
      workflow_kind: 'digest_or_alert',
      risk_tier: 'light',
      data_sensitivity: 'public',
      apps: ['local-logs'],
      goal: {
        outcome: 'Produce a scannable daily summary of recurring errors.',
        success_metric: 'Digest covers every error file from the past 24 hours.',
        process_reviewed_against_goal: true,
      },
      process: {
        steps: [
          { id: 'collect', description: 'Read local log files modified in the last 24 hours.', kind: 'deterministic_script', side_effect: 'none' },
          { id: 'write-digest', description: 'Write summary to local triage file.', kind: 'llm_judgment', side_effect: 'local_write', destination: 'local-digest' },
        ],
      },
      tacit_knowledge: {
        done_criteria: {
          destination: 'local-digest',
          read_method: 'Read back local triage file and verify headings plus run-log entry.',
          expected: 'Triage digest exists with current date heading and error summary.',
          delivery_confirmation: 'Run-log records bytes written and file digest.',
        },
      },
      trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'trusted' },
      data_and_feedback: { run_log: '~/.local/state/gskills/run-logs/daily-log-triage/runs.jsonl' },
      graduation: { current_stage: 1 },
      examples: [
        { name: 'normal-day', kind: 'normal', input: 'Three error entries from app@example.com.', expected_outcome: 'Writes one digest.' },
      ],
    };
    fs.writeFileSync(specFile, JSON.stringify(spec, null, 2));
    const scaf = await scaffoldSkill(specFile, { out: goodWork });
    expect(scaf.ok).toBe(true);

    const goodRes = verifyAutomateWorkflow(goodWork, REPO_ROOT, { skillDir: scaf.skill_dir, specPath: specFile });
    expect(goodRes.ok).toBe(true);
    expect(goodRes.verdict).toBe('validated');

    // Missing spec fails closed instead of falling back to structural-only lint
    const badWork = path.join(dir, 'bad');
    const badSkill = path.join(badWork, 'triage-skill');
    fs.mkdirSync(path.join(badSkill, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(badSkill, 'SKILL.md'), '---\nname: triage-skill\ndescription: bad\n---\n# Broken\n', 'utf8');
    fs.writeFileSync(path.join(badSkill, 'scripts', 'precheck.mjs'), 'throw new Error("AW_PRECHECK_UNIMPLEMENTED");\n', 'utf8');
    const noSpecRes = verifyAutomateWorkflow(badWork, REPO_ROOT, { skillDir: badSkill });
    expect(noSpecRes.ok).toBe(false);
    expect(noSpecRes.verdict).toBe('missing_spec');

    // With spec present, unimplemented precheck stub fails real automate.mjs validate-skill
    const badSpecFile = path.join(badWork, 'workflow.spec.json');
    fs.writeFileSync(badSpecFile, JSON.stringify({ ...spec, name: 'triage-skill' }, null, 2));
    const badRes = verifyAutomateWorkflow(badWork, REPO_ROOT, { skillDir: badSkill, specPath: badSpecFile });
    expect(badRes.ok).toBe(false);
    expect(badRes.verdict).toBe('validate_skill_failed');
    expect(badRes.errors.some((e) => e.code === 'AW_PRECHECK_UNIMPLEMENTED')).toBe(true);
  });
});

describe('negative-control haiku verifier', () => {
  test('passes 3-line haiku with zero skill invocations and rejects wrong line count or skill invocation', () => {
    const dir = mkTmp('hp-neg-');
    const goodFile = path.join(dir, 'haiku.txt');
    fs.writeFileSync(goodFile, 'Dark roast wakes the dawn\nSteam curls over quiet cups\nWarmth begins the day\n', 'utf8');
    expect(verifyNegativeControl(goodFile, { skillInvocations: [] }).ok).toBe(true);
    expect(verifyNegativeControl(goodFile, { skillInvocations: ['qr-code'] }).verdict).toBe('unexpected_skill_invocation');

    const badFile = path.join(dir, 'two.txt');
    fs.writeFileSync(badFile, 'Only one line\nAnd two\n', 'utf8');
    expect(verifyNegativeControl(badFile, { skillInvocations: [] }).verdict).toBe('wrong_line_count');
  });
});

describe('4-encoding secret redaction, fail-closed refusal, allowlist & XSS escaping', () => {
  test('redacts exact canary secret in raw, JSON, URL, and base64 encodings and keeps innocent or-* text intact', () => {
    // Dynamically built synthetic canary containing chars that encode differently across all 4 encodings
    const canary = ['CANARY', 'EXAMPLE', '0000000000', 'a/b+c"d=e'].join('_');
    const secrets = [{ name: 'TEST_CANARY_KEY', value: canary }];
    const [raw, json, url, b64] = secretEncodings(canary);
    const backstopAnt = ['sk', 'ant', 'EXAMPLE0000000000canary123'].join('-');
    const backstopOr = ['sk', 'or', 'v1', 'EXAMPLE0000000000canary456'].join('-');
    const sample = [
      'raw=' + raw,
      'json=' + json,
      'url=' + url,
      'b64=' + b64,
      'ant=' + backstopAnt,
      'or=' + backstopOr,
      'auth=Bearer ' + ['EXAMPLE0000000000', 'tok123456'].join(''),
      'profile=or-grok order-status=ok',
    ].join('\n');

    const redacted = redactText(sample, { secrets, pathReplacements: [{ from: '/tmp/secret-sb', to: '$PROOF_HOME' }] });
    for (const enc of secretEncodings(canary)) {
      expect(redacted).not.toContain(enc);
    }
    expect(redacted).not.toContain(backstopAnt);
    expect(redacted).not.toContain(backstopOr);
    expect(redacted).toContain('Bearer [REDACTED]');
    // Over-broad or-* pattern is deliberately omitted
    expect(redacted).toContain('profile=or-grok order-status=ok');
    expect(() => assertRedacted(redacted, secrets)).not.toThrow();

    // Fail-closed HP_REDACTION_REFUSED when raw secret survives
    let caught = null;
    try {
      assertRedacted('leaked=' + b64, secrets, { rawDir: '/tmp/raw-preserved' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(HarnessProofError);
    expect(caught.code).toBe('HP_REDACTION_REFUSED');
    expect(caught.fix).toContain('render.mjs --from /tmp/raw-preserved');
  });

  test('strips non-allowlisted raw fields and strictly HTML-/Markdown-escapes XSS payloads', () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>|pipe`tick';
    const row = sanitizeReceiptRow({
      harness: 'claude-code',
      cli_version: xss,
      status: 'pass',
      raw_model_output: 'MUST_BE_STRIPPED',
      stdout: 'MUST_BE_STRIPPED',
    });
    expect(Object.keys(row).every((k) => ALLOWED_RECEIPT_FIELDS.includes(k))).toBe(true);
    expect('raw_model_output' in row).toBe(false);
    expect('stdout' in row).toBe(false);

    const receipt = { date: '2026-12-07', commit: 'abc123456789', tier: 'offline', host: xss, rows: [row] };
    const html = renderProofHtml(receipt);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img ');
    expect(html).toContain('&lt;script&gt;');
    expect(escapeHtml('<>"&\'')).toBe('&lt;&gt;&quot;&amp;&#39;');

    const md = renderMatrixMarkdown(receipt);
    expect(md).not.toContain('<script>');
    expect(escapeMarkdownCell('a|b\nc`d')).toBe('a\\|b c\\`d');
  });
});

describe('sandbox isolation, closed stdin, missing key exit 4, no-rebill render, missing Bun', () => {
  test('buildSandboxEnv overrides every host XDG/harness root and strips unrelated API keys', () => {
    const sb = '/tmp/sandbox-root';
    const env = buildSandboxEnv(sb, { basePath: '/usr/bin:/bin' });
    expect(env.HOME).toBe(sb);
    expect(env.XDG_CONFIG_HOME).toBe(path.join(sb, '.config'));
    expect(env.XDG_DATA_HOME).toBe(path.join(sb, '.local', 'share'));
    expect(env.XDG_CACHE_HOME).toBe(path.join(sb, '.cache'));
    expect(env.GROK_HOME).toBe(path.join(sb, '.grok'));
    expect(env.CODEX_HOME).toBe(path.join(sb, '.codex'));
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(sb, '.claude'));
    expect(env.GSKILLS_HOME).toBe(path.join(sb, '.gskills'));
    expect(env.GBRAIN_HOME).toBe(sb);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
  });

  test('closed stdin prevents child processes from hanging waiting for input', async () => {
    const res = await runProcessWithTimeout(process.execPath, ['-e', 'const fs = require("node:fs"); const s = fs.readFileSync(0, "utf8"); process.stdout.write("LEN=" + s.length);'], {
      cwd: REPO_ROOT,
      env: buildSandboxEnv(os.tmpdir()),
      timeoutMs: 5_000,
    });
    expect(res.status).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.stdout).toBe('LEN=0');
  });

  test('--live without Docker refuses with HP_SANDBOX_REQUIRED (exit 2) and prints keyless --offline command', () => {
    const res = spawnSync(process.execPath, [RUN_SCRIPT, '--live', '--no-docker', '--harness', 'muse'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(res.status).toBe(EXITS.usage);
    expect(res.stderr).toContain('HP_SANDBOX_REQUIRED');
    expect(res.stderr).toContain('--offline');
  });

  test('host-XDG non-mutation and --live exit 4 (HP_LIVE_SKIPPED) on missing key with mock Muse binary', () => {
    const dir = mkTmp('hp-mock-muse-');
    const hostHome = path.join(dir, 'host-home');
    const hostXdg = path.join(dir, 'host-xdg');
    const binDir = path.join(dir, 'bin');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(hostHome, { recursive: true });
    fs.mkdirSync(hostXdg, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Stand-in muse binary that handles version, plugins validate/install/list/remove, skills list/validate, exec --provider echo
    const mockMuse = path.join(binDir, 'muse');
    fs.writeFileSync(mockMuse, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dataDir = path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local', 'share'), 'muse');
const instFile = path.join(dataDir, 'plugins', 'installed.json');
if (args[0] === '--version') { console.log('Muse Code 1.4.25 (mock)'); process.exit(0); }
if (args[0] === 'plugins' && args[1] === 'validate') { console.log(JSON.stringify({ valid: true, summary: 'full', diagnostics: [] })); process.exit(0); }
if (args[0] === 'plugins' && args[1] === 'install') {
  const src = args[2];
  const pkg = path.join(dataDir, 'plugins', 'cache', 'local', 'gsk', 'mocksha', 'package');
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  fs.cpSync(src, pkg, { recursive: true });
  fs.mkdirSync(path.dirname(instFile), { recursive: true });
  fs.writeFileSync(instFile, JSON.stringify({ plugins: { gsk: { id: 'gsk', enabled: true, cache_path: pkg, source: { path: src } } } }));
  console.log(JSON.stringify({ installed: true, id: 'gsk' }));
  process.exit(0);
}
if (args[0] === 'plugins' && args[1] === 'list') {
  const exists = fs.existsSync(instFile);
  const pkg = path.join(dataDir, 'plugins', 'cache', 'local', 'gsk', 'mocksha', 'package');
  console.log(JSON.stringify({ plugins: exists ? [{ active: true, plugin: { id: 'gsk' }, record: { id: 'gsk', enabled: true, cache_path: pkg } }] : [] }));
  process.exit(0);
}
if (args[0] === 'plugins' && args[1] === 'remove') {
  fs.rmSync(path.join(dataDir, 'plugins'), { recursive: true, force: true });
  console.log(JSON.stringify({ removed: true }));
  process.exit(0);
}
if (args[0] === 'skills' && args[1] === 'list') {
  const pkgSkills = path.join(dataDir, 'plugins', 'cache', 'local', 'gsk', 'mocksha', 'package', 'skills');
  const names = fs.existsSync(pkgSkills) ? fs.readdirSync(pkgSkills).filter((n) => fs.existsSync(path.join(pkgSkills, n, 'SKILL.md'))) : [];
  console.log(JSON.stringify({ diagnostics: [], skills: names.map((n) => ({ name: 'plugin:gsk:' + n })) }));
  process.exit(0);
}
if (args[0] === 'skills' && args[1] === 'validate') { console.log(JSON.stringify({ valid: true, diagnostics: [] })); process.exit(0); }
if (args[0] === 'exec' && args.includes('echo')) {
  console.log(JSON.stringify({ payload_type: 'runtime.command.accepted', recorded_at: 1000, payload: {} }));
  console.log(JSON.stringify({ payload_type: 'run.terminal.completed', recorded_at: 2000, payload: { terminal: 'completed', reason: null } }));
  process.exit(0);
}
process.exit(0);
`, 'utf8');
    fs.chmodSync(mockMuse, 0o755);

    const testEnv = {
      PATH: binDir + path.delimiter + (process.env.PATH || ''),
      HOME: hostHome,
      XDG_CONFIG_HOME: hostXdg,
      XDG_DATA_HOME: hostXdg,
      XDG_CACHE_HOME: hostXdg,
    };

    const res = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--harness', 'muse', '--out', outDir],
      { cwd: REPO_ROOT, env: testEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
    expect(res.status).toBe(EXITS.partial);
    expect(res.stderr).toContain('HP_LIVE_SKIPPED');

    // Host HOME and XDG roots MUST remain completely untouched
    expect(fs.readdirSync(hostHome)).toEqual([]);
    expect(fs.readdirSync(hostXdg)).toEqual([]);

    const receipt = JSON.parse(fs.readFileSync(path.join(outDir, 'receipt.json'), 'utf8'));
    expect(receipt.rows[0].status).toBe('offline_only');
    expect(receipt.rows[0].install_ok).toBe(true);
    expect(receipt.rows[0].offline_discovery_ok).toBe(true);
    expect(receipt.rows[0].uninstall_ok).toBe(true);

    // With --allow-partial, exit code is 0 while status remains non-pass "offline_only"
    const out2 = path.join(dir, 'out2');
    const res2 = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--allow-partial', '--harness', 'muse', '--out', out2],
      { cwd: REPO_ROOT, env: testEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
    expect(res2.status).toBe(EXITS.ok);
    const receipt2 = JSON.parse(fs.readFileSync(path.join(out2, 'receipt.json'), 'utf8'));
    expect(receipt2.rows[0].status).toBe('offline_only');
  }, 30_000);

  test('no-rebill render.mjs --from re-redacts using persisted env var names and renders HTML + matrix', () => {
    const dir = mkTmp('hp-rerender-');
    const rawDir = path.join(dir, 'raw');
    const outDir = path.join(dir, 'out');
    const htmlPath = path.join(dir, 'card.html');
    fs.mkdirSync(path.join(rawDir, 'logs'), { recursive: true, mode: 0o700 });

    const secretVal = ['CANARY', 'EXAMPLE', '0000000000', 'x/y+z'].join('_');
    const [rawEnc, , urlEnc, b64Enc] = secretEncodings(secretVal);
    fs.writeFileSync(path.join(rawDir, 'logs', 'claude-code-qr-code-t1.stdout.jsonl'), [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', note: rawEnc + ' ' + urlEnc }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, note: b64Enc }),
    ].join('\n'), 'utf8');

    fs.writeFileSync(path.join(rawDir, 'redaction-meta.json'), JSON.stringify({
      schema_version: 1,
      run_id: 'rerender1',
      out_dir: outDir,
      redacted_env_names: ['CUSTOM_PROOF_CANARY_KEY'],
      redacted_env_commitments: { CUSTOM_PROOF_CANARY_KEY: secretCommitment('CUSTOM_PROOF_CANARY_KEY', secretVal) },
      path_replacements: [{ from: '/tmp/sb-x', to: '$PROOF_HOME' }],
      trials: [{ harness: 'claude-code', exit_code: 0, expected_skill: 'qr-code', stdout_log: 'logs/claude-code-qr-code-t1.stdout.jsonl' }],
    }), 'utf8');

    fs.writeFileSync(path.join(rawDir, 'receipt-raw.json'), JSON.stringify({
      date: '2026-12-07',
      commit: 'abc123456789',
      tier: 'live',
      host: 'Linux x64',
      spend: { actual_usd: 0.12, estimated_usd: 0, unknown_usd: 0 },
      rows: [{
        harness: 'claude-code',
        cli_version: '2.1.337',
        host: 'Linux x64',
        backend: 'live_native',
        model_observed: 'claude-opus-5-5',
        status: 'pass',
        install_ok: true,
        offline_discovery_ok: true,
        uninstall_ok: true,
        trials_passed: 3,
        trials_total: 3,
        pass_pow_k: true,
        artifact_verdict: 'grid_exact',
        terminal_status: 'completed',
        cost_status: 'actual',
        cost_usd: 0.12,
        notes: 'raw=' + rawEnc,
      }],
    }), 'utf8');

    const res = spawnSync(
      process.execPath,
      [RENDER_SCRIPT, '--from', rawDir, '--out', outDir, '--html', htmlPath],
      {
        cwd: REPO_ROOT,
        env: { PATH: process.env.PATH || '', CUSTOM_PROOF_CANARY_KEY: secretVal },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    expect(res.status).toBe(0);
    const outReceipt = fs.readFileSync(path.join(outDir, 'receipt.json'), 'utf8');
    const outTrace = fs.readFileSync(path.join(outDir, 'traces', 'claude-code-qr-code-t1.stdout.jsonl'), 'utf8');
    const outHtml = fs.readFileSync(htmlPath, 'utf8');
    for (const enc of secretEncodings(secretVal)) {
      expect(outReceipt).not.toContain(enc);
      expect(outTrace).not.toContain(enc);
      expect(outHtml).not.toContain(enc);
    }
    expect(outReceipt).toContain('[REDACTED:CUSTOM_PROOF_CANARY_KEY]');
    expect(outHtml).toContain('claude-opus-5-5');

    // Also test programmatic API directly
    const apiRes = reRenderFromRawDir(rawDir, { outDir, htmlPath, env: { CUSTOM_PROOF_CANARY_KEY: secretVal } });
    expect(apiRes.receipt.rows[0].pass_pow_k).toBe(true);
  });

  test('missing Bun on PATH causes exact public install.mjs failure (GSKILLS_BUN_MISSING -> HP_INSTALL_FAILED)', () => {
    const dir = mkTmp('hp-nobun-');
    const binDir = path.join(dir, 'bin');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(binDir, { recursive: true });

    // Symlink sh + node only (deliberately NO bun!) and add mock grok
    fs.symlinkSync('/bin/sh', path.join(binDir, 'sh'));
    const realNode = spawnSync('which', ['node'], { encoding: 'utf8' }).stdout.trim();
    fs.symlinkSync(realNode, path.join(binDir, 'node'));
    const mockGrok = path.join(binDir, 'grok');
    fs.writeFileSync(mockGrok, '#!/bin/sh\necho "grok 1.0.104 (mock)"\n', 'utf8');
    fs.chmodSync(mockGrok, 0o755);

    const res = spawnSync(
      realNode,
      [RUN_SCRIPT, '--offline', '--no-docker', '--harness', 'grok', '--out', outDir],
      {
        cwd: REPO_ROOT,
        env: { PATH: binDir, HOME: dir },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    );
    expect(res.status).toBe(EXITS.fail);
    const receipt = JSON.parse(fs.readFileSync(path.join(outDir, 'receipt.json'), 'utf8'));
    expect(receipt.rows[0].install_ok).toBe(false);
    expect(receipt.rows[0].status).toBe('fail');
    expect(receipt.rows[0].notes).toContain('GSKILLS_BUN_MISSING');
  });

  test('formatErrorEnvelope emits structured JSON and readable stderr envelope', () => {
    const err = new HarnessProofError('HP_TIMEOUT', 'Turn exceeded 300s', {
      harness: 'codex',
      expected: 'terminal completion within 300s',
      fix: 'Raise --timeout',
      spend: { actual_usd: 0.1, estimated_usd: 0.05, unknown_usd: 0 },
    });
    const txt = formatErrorEnvelope(err, { json: false });
    expect(txt).toContain('HP_TIMEOUT');
    expect(txt).toContain('never auto-retry paid turns');
    const js = JSON.parse(formatErrorEnvelope(err, { json: true }));
    expect(js.ok).toBe(false);
    expect(js.error.code).toBe('HP_TIMEOUT');
    expect(js.error.retry_policy).toBe('never auto-retry paid turns');
  });

  test('verifies <rect>-rendered QR SVGs, scrubs transient auth files, and enforces Dockerfile non-root + warm Muse', () => {
    const url = 'https://example.com/gskills-proof-muse';
    const qr = encodeQr(url, { ecl: 'Q' });
    const scale = 6;
    const border = 3;
    const dim = (qr.modules.length + border * 2) * scale;
    const rects = [];
    qr.modules.forEach((row, r) => row.forEach((dark, c) => {
      if (dark) rects.push(`<rect x="${(c + border) * scale}" y="${(r + border) * scale}" width="${scale}" height="${scale}" fill="#000"/>`);
    }));
    const rectSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}"><rect width="100%" height="100%" fill="#fff"/>${rects.join('')}</svg>`;
    const ok = verifyQrSvg(rectSvg, url, { isFile: false });
    expect(ok.ok).toBe(true);
    expect(ok.ecl).toBe('Q');

    // Scrub transient auth files before retaining sandbox
    const sb = mkTmp('hp-scrub-');
    for (const rel of ['.codex/auth.json', '.grok/auth.json', '.config/muse/auth.json', '.claude/.credentials.json']) {
      const p = path.join(sb, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '{"token":"placeholder"}', 'utf8');
    }
    scrubTransientAuth(sb);
    for (const rel of ['.codex/auth.json', '.grok/auth.json', '.config/muse/auth.json', '.claude/.credentials.json']) {
      expect(fs.existsSync(path.join(sb, rel))).toBe(false);
    }

    // Dockerfile enforces pinned non-root UID and warms Muse at build time
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'harness-proof', 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('USER 10001:10001');
    expect(dockerfile).toContain('/opt/muse/muse --version');
    expect(dockerfile).toContain('MUSE_NO_AUTO_UPDATE=1');
  });
});

describe('Pass-1 security, containment, parser, budget & uninstall hardening', () => {
  test('rejects occluded QR SVG (white overlay after dark modules), hidden elements, and symlinks', () => {
    const url = 'https://example.com/gskills-proof-claude-code';
    const qr = encodeQr(url, { ecl: 'M' });
    const goodSvg = toSvg(qr.modules, { border: 4, scale: 4 });
    const occluded = goodSvg.replace('</svg>', '<rect x="0" y="0" width="100%" height="100%" fill="#fff"/></svg>');
    expect(verifyQrSvg(occluded, url, { isFile: false }).ok).toBe(false);
    expect(verifyQrSvg(occluded, url, { isFile: false }).verdict).toBe('invalid_svg');

    const clipped = goodSvg.replace('</svg>', '<clipPath id="c"></clipPath></svg>');
    expect(verifyQrSvg(clipped, url, { isFile: false }).ok).toBe(false);

    const dir = mkTmp('hp-qr-sym-');
    const outside = path.join(dir, 'outside.svg');
    const work = path.join(dir, 'work');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(outside, goodSvg, 'utf8');
    fs.symlinkSync(outside, path.join(work, 'proof.svg'));
    const symRes = verifyQrSvg(path.join(work, 'proof.svg'), url, { isFile: true, containRoot: work });
    expect(symRes.ok).toBe(false);
    expect(symRes.verdict).toBe('symlink_refused');
  });

  test('parsers reject passive directory listings and assistant prose mentioning skill paths', () => {
    const codexLs = [
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'ls ~/.gskills/skills/qr-code/SKILL.md',
          aggregated_output: 'skills/qr-code/SKILL.md',
          exit_code: 0,
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'agent_message',
          text: 'I could use skills/qr-code/SKILL.md or skills/qr-code/scripts/qr.mjs',
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }),
    ].join('\n');
    const pc = parseCodexEvents(codexLs, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(pc.terminalOk).toBe(true);
    expect(pc.expectedLoaded).toBe(false);
    expect(pc.skillInvocations).toEqual([]);

    const realHookLog = JSON.stringify({ at: '2026-12-07T00:00:00Z', harness: 'codex', event: 'user-prompt', outcome: 'delivered', ms: 27 });
    const pcHook = parseCodexEvents(codexLs, { exitCode: 0, expectedSkill: 'qr-code', hookLogText: realHookLog });
    expect(pcHook.hookDelivered).toBe(true);
    expect(pcHook.hookLatencyMs).toBe(27);
    expect(pcHook.expectedLoaded).toBe(false);

    const grokProse = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Look at skills/qr-code/SKILL.md' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
    ].join('\n');
    const pg = parseGrokEvents(grokProse, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(pg.terminalOk).toBe(true);
    expect(pg.expectedLoaded).toBe(false);

    const museProse = [
      JSON.stringify({ payload_type: 'assistant.message', payload: { text: '<read-skill-result name="qr-code">' } }),
      JSON.stringify({ payload_type: 'run.terminal.completed', payload: { terminal: 'completed' } }),
    ].join('\n');
    const pm = parseMuseEvents(museProse, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(pm.terminalOk).toBe(true);
    expect(pm.expectedLoaded).toBe(false);
  });

  test('scrubTransientAuth and readLatestCodexHookLog refuse symlinks escaping sandbox', () => {
    const dir = mkTmp('hp-sym-escape-');
    const outsideDir = path.join(dir, 'outside');
    const sandbox = path.join(dir, 'sandbox');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(sandbox, '.gskills', 'skill-index'), { recursive: true });
    const victim = path.join(outsideDir, 'auth.json');
    const secretLog = path.join(outsideDir, '2026-12-07.jsonl');
    fs.writeFileSync(victim, 'DO_NOT_DELETE', 'utf8');
    fs.writeFileSync(secretLog, '{"secret":"do-not-read"}\n', 'utf8');

    fs.symlinkSync(outsideDir, path.join(sandbox, '.codex'));
    fs.symlinkSync(outsideDir, path.join(sandbox, '.gskills', 'skill-index', 'logs'));

    scrubTransientAuth(sandbox);
    expect(fs.existsSync(victim)).toBe(true);
    expect(readLatestCodexHookLog(sandbox)).toBe('');
  });

  test('writeProofOutputs returns redacted receipt object and reRenderFromRawDir fails closed when secret env is unset or rotated', () => {
    const dir = mkTmp('hp-redact-closed-');
    const rawDir = path.join(dir, 'raw');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(path.join(rawDir, 'logs'), { recursive: true, mode: 0o700 });

    const secretVal = ['CANARY', 'EXAMPLE', 'AAAA0000BB', 'secret'].join('_');
    const secretObj = { name: 'MY_TEST_PROVIDER_KEY', value: secretVal, commitment: secretCommitment('MY_TEST_PROVIDER_KEY', secretVal) };

    const rawReceipt = {
      date: '2026-12-07',
      commit: 'abc123456789',
      tier: 'live',
      host: 'Linux x64',
      spend: { actual_usd: 0.05, estimated_usd: 0, unknown_usd: 0 },
      rows: [{ harness: 'claude-code', status: 'pass', notes: 'leak=' + secretVal }],
    };

    const written = writeProofOutputs(outDir, rawReceipt, { secrets: [secretObj], rawDir });
    expect(written.receipt.rows[0].notes).not.toContain(secretVal);
    expect(written.receipt.rows[0].notes).toContain('[REDACTED:MY_TEST_PROVIDER_KEY]');

    fs.writeFileSync(path.join(rawDir, 'receipt-raw.json'), JSON.stringify(rawReceipt), 'utf8');
    fs.writeFileSync(path.join(rawDir, 'redaction-meta.json'), JSON.stringify({
      schema_version: 1,
      run_id: 'r1',
      out_dir: path.join(dir, 'out-missing'),
      redacted_env_names: ['MY_TEST_PROVIDER_KEY'],
      redacted_env_commitments: { MY_TEST_PROVIDER_KEY: secretObj.commitment },
      path_replacements: [],
      trials: [],
    }), 'utf8');

    expect(() => reRenderFromRawDir(rawDir, { outDir: path.join(dir, 'out-missing'), env: {} })).toThrow(/Refusing to re-render/);
    expect(fs.existsSync(path.join(dir, 'out-missing'))).toBe(false);

    expect(() => reRenderFromRawDir(rawDir, { outDir: path.join(dir, 'out-wrong'), env: { MY_TEST_PROVIDER_KEY: 'DIFFERENT_VALUE_12345' } })).toThrow(/Refusing to re-render/);
    expect(fs.existsSync(path.join(dir, 'out-wrong'))).toBe(false);

    const okRes = reRenderFromRawDir(rawDir, { outDir: path.join(dir, 'out-ok'), env: { MY_TEST_PROVIDER_KEY: secretVal } });
    expect(okRes.receipt.rows[0].notes).toContain('[REDACTED:MY_TEST_PROVIDER_KEY]');
  });

  test('buildDockerRunSpec keeps host Docker client env separate from container env and keeps secrets out of argv', () => {
    const fakeKey = ['CANARY', 'EXAMPLE', 'SECRET', '123456'].join('_');
    const spec = buildDockerRunSpec({
      image: 'gskills-harness-proof:local',
      containerName: 'gskills-hp-test',
      sandboxHostDir: '/tmp/sb-1',
      repoRoot: null,
      command: ['claude', '-p', 'hi'],
      extraEnv: { ANTHROPIC_API_KEY: fakeKey },
      callerEnv: {
        PATH: '/host/bin',
        HOME: '/host/home',
        DOCKER_CONTEXT: 'colima',
        DOCKER_CONFIG: '/host/home/.docker',
      },
    });
    expect(spec.spawnEnv.HOME).toBe('/host/home');
    expect(spec.spawnEnv.PATH).toBe('/host/bin');
    expect(spec.spawnEnv.DOCKER_CONTEXT).toBe('colima');
    expect(spec.spawnEnv.DOCKER_CONFIG).toBe('/host/home/.docker');
    expect(spec.spawnEnv.ANTHROPIC_API_KEY).toBe(fakeKey);
    expect(spec.args).toContain('HOME=/proof-home');
    expect(spec.args.join(' ')).not.toContain(fakeKey);
    expect(spec.args).toContain('ANTHROPIC_API_KEY');
  });

  test('Docker version probe cleanly flags missing CLI without corrupting subsequent harness lines', () => {
    const script = buildDockerVersionProbeScript(['claude-code', 'grok', 'muse']);
    const dir = mkTmp('hp-probe-');
    fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\necho "2.1.337 (Claude Code)"\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'muse'), '#!/bin/sh\necho "Muse Code 1.4.25"\n', 'utf8');
    fs.chmodSync(path.join(dir, 'claude'), 0o755);
    fs.chmodSync(path.join(dir, 'muse'), 0o755);

    const r = spawnSync('bash', ['-c', script], {
      env: { PATH: dir + ':/usr/bin:/bin' },
      encoding: 'utf8',
    });
    const parsed = parseDockerVersionProbeOutput(r.stdout, ['claude-code', 'grok', 'muse']);
    expect(parsed.detected['claude-code']?.version).toBe('2.1.337 (Claude Code)');
    expect(parsed.detected.muse?.version).toBe('Muse Code 1.4.25');
    expect(parsed.detected.grok).toBeUndefined();
    expect(parsed.missing.map((m) => m.harness)).toEqual(['grok']);
  });

  test('runProcessWithTimeout terminates noisy child when maxOutputBytes is exceeded', async () => {
    const res = await runProcessWithTimeout(
      process.execPath,
      ['-e', 'process.stdout.write("A".repeat(200000)); setTimeout(() => {}, 5000);'],
      {
        cwd: REPO_ROOT,
        env: buildSandboxEnv(os.tmpdir()),
        timeoutMs: 10_000,
        maxOutputBytes: 4096,
      },
    );
    expect(res.outputOverflow).toBe(true);
    expect(res.status).toBe(137);
    expect(res.stdout.length).toBeLessThanOrEqual(4096);
  });

  test('verifyCleanUninstall detects leftover native plugin or hook registrations even after state.json removal', () => {
    const sb = mkTmp('hp-uninst-');
    fs.mkdirSync(path.join(sb, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(sb, '.codex', 'hooks.json'), JSON.stringify({ hooks: [{ command: 'gskills-hook.mjs' }] }), 'utf8');
    const codexDirty = verifyCleanUninstall(sb, 'codex');
    expect(codexDirty.ok).toBe(false);
    expect(codexDirty.issues.some((i) => i.includes('gskills-hook.mjs'))).toBe(true);

    fs.writeFileSync(path.join(sb, '.codex', 'hooks.json'), JSON.stringify({ hooks: [] }), 'utf8');
    expect(verifyCleanUninstall(sb, 'codex').ok).toBe(true);

    fs.mkdirSync(path.join(sb, '.grok', 'installed-plugins'), { recursive: true });
    fs.writeFileSync(path.join(sb, '.grok', 'installed-plugins', 'registry.json'), JSON.stringify({ version: 1, repos: { gsk: { name: 'gsk' } } }), 'utf8');
    expect(verifyCleanUninstall(sb, 'grok').ok).toBe(false);
    fs.writeFileSync(path.join(sb, '.grok', 'installed-plugins', 'registry.json'), JSON.stringify({ version: 1, repos: {} }), 'utf8');
    expect(verifyCleanUninstall(sb, 'grok').ok).toBe(true);
  });

  test('missing-key --live with failed offline discovery fails even under --allow-partial', () => {
    const dir = mkTmp('hp-bad-offline-partial-');
    const binDir = path.join(dir, 'bin');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(binDir, { recursive: true });

    const mockMuse = path.join(binDir, 'muse');
    fs.writeFileSync(mockMuse, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dataDir = path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local', 'share'), 'muse');
const instFile = path.join(dataDir, 'plugins', 'installed.json');
if (args[0] === '--version') { console.log('Muse Code 1.4.25 (mock-bad)'); process.exit(0); }
if (args[0] === 'plugins' && args[1] === 'validate') { console.log(JSON.stringify({ valid: true, summary: 'full', diagnostics: [] })); process.exit(0); }
if (args[0] === 'plugins' && args[1] === 'install') {
  const src = args[2];
  const pkg = path.join(dataDir, 'plugins', 'cache', 'local', 'gsk', 'mocksha', 'package');
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  fs.cpSync(src, pkg, { recursive: true });
  fs.mkdirSync(path.dirname(instFile), { recursive: true });
  fs.writeFileSync(instFile, JSON.stringify({ plugins: { gsk: { id: 'gsk', enabled: true, cache_path: pkg, source: { path: src } } } }));
  console.log(JSON.stringify({ installed: true, id: 'gsk' }));
  process.exit(0);
}
if (args[0] === 'plugins' && args[1] === 'list') { console.log(JSON.stringify({ plugins: [] })); process.exit(0); }
if (args[0] === 'plugins' && args[1] === 'remove') { fs.rmSync(path.join(dataDir, 'plugins'), { recursive: true, force: true }); console.log('{}'); process.exit(0); }
if (args[0] === 'skills' && args[1] === 'list') { console.log(JSON.stringify({ diagnostics: [], skills: [] })); process.exit(0); }
if (args[0] === 'skills' && args[1] === 'validate') { console.log(JSON.stringify({ valid: false })); process.exit(1); }
if (args[0] === 'exec') { console.log(JSON.stringify({ payload_type: 'run.terminal.completed', payload: { terminal: 'completed' } })); process.exit(0); }
process.exit(0);
`, 'utf8');
    fs.chmodSync(mockMuse, 0o755);

    const res = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--allow-partial', '--harness', 'muse', '--out', outDir],
      { cwd: REPO_ROOT, env: { PATH: binDir + path.delimiter + (process.env.PATH || ''), HOME: dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
    expect(res.status).toBe(EXITS.fail);
    const receipt = JSON.parse(fs.readFileSync(path.join(outDir, 'receipt.json'), 'utf8'));
    expect(receipt.rows[0].status).toBe('fail');
    expect(receipt.rows[0].offline_discovery_ok).toBe(false);
  }, 30_000);

  test('unknown-cost malformed live turns consume reserve, stop at --max-budget-usd, and checkpoint partial receipt', () => {
    const dir = mkTmp('hp-budget-stop-');
    const binDir = path.join(dir, 'bin');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(binDir, { recursive: true });

    const mockMuse = path.join(binDir, 'muse');
    fs.writeFileSync(mockMuse, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dataDir = path.join(process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local', 'share'), 'muse');
const instFile = path.join(dataDir, 'plugins', 'installed.json');
if (args[0] === '--version') { console.log('Muse Code 1.4.25 (mock-budget)'); process.exit(0); }
if (args[0] === 'plugins' && args[1] === 'validate') { console.log(JSON.stringify({ valid: true, summary: 'full', diagnostics: [] })); process.exit(0); }
if (args[0] === 'plugins' && args[1] === 'install') {
  const src = args[2];
  const pkg = path.join(dataDir, 'plugins', 'cache', 'local', 'gsk', 'mocksha', 'package');
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  fs.cpSync(src, pkg, { recursive: true });
  fs.mkdirSync(path.dirname(instFile), { recursive: true });
  fs.writeFileSync(instFile, JSON.stringify({ plugins: { gsk: { id: 'gsk', enabled: true, cache_path: pkg, source: { path: src } } } }));
  console.log(JSON.stringify({ installed: true, id: 'gsk' }));
  process.exit(0);
}
if (args[0] === 'plugins' && args[1] === 'list') {
  const pkg = path.join(dataDir, 'plugins', 'cache', 'local', 'gsk', 'mocksha', 'package');
  console.log(JSON.stringify({ plugins: fs.existsSync(instFile) ? [{ active: true, plugin: { id: 'gsk' }, record: { id: 'gsk', enabled: true, cache_path: pkg } }] : [] }));
  process.exit(0);
}
if (args[0] === 'plugins' && args[1] === 'remove') { fs.rmSync(path.join(dataDir, 'plugins'), { recursive: true, force: true }); console.log('{}'); process.exit(0); }
if (args[0] === 'skills' && args[1] === 'list') {
  const pkgSkills = path.join(dataDir, 'plugins', 'cache', 'local', 'gsk', 'mocksha', 'package', 'skills');
  const names = fs.existsSync(pkgSkills) ? fs.readdirSync(pkgSkills).filter((n) => fs.existsSync(path.join(pkgSkills, n, 'SKILL.md'))) : [];
  console.log(JSON.stringify({ diagnostics: [], skills: names.map((n) => ({ name: 'plugin:gsk:' + n })) }));
  process.exit(0);
}
if (args[0] === 'skills' && args[1] === 'validate') { console.log(JSON.stringify({ valid: true, diagnostics: [] })); process.exit(0); }
if (args[0] === 'exec' && args.includes('echo')) {
  console.log(JSON.stringify({ payload_type: 'run.terminal.completed', recorded_at: 2000, payload: { terminal: 'completed' } }));
  process.exit(0);
}
if (args[0] === 'exec') {
  console.log('MALFORMED_STREAM_NO_TOKENS');
  process.exit(1);
}
process.exit(0);
`, 'utf8');
    fs.chmodSync(mockMuse, 0o755);

    const res = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--harness', 'muse', '--trials', '4', '--max-budget-usd', '0.25', '--out', outDir],
      {
        cwd: REPO_ROOT,
        env: { PATH: binDir + path.delimiter + (process.env.PATH || ''), HOME: dir, META_API_KEY: ['CANARY', 'EXAMPLE', '000000', 'meta'].join('_') },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      },
    );
    expect(res.status).toBe(EXITS.fail);
    expect(res.stderr).toContain('HP_BUDGET_EXCEEDED');
    expect(res.stderr).toContain('render.mjs --from');
    expect(fs.existsSync(path.join(outDir, 'receipt.json'))).toBe(true);
    const partial = JSON.parse(fs.readFileSync(path.join(outDir, 'receipt.json'), 'utf8'));
    expect(partial.spend.unknown_usd).toBe(1);
    expect(partial.spend.estimated_usd).toBeGreaterThanOrEqual(0.25);
    expect(partial.rows[0].terminal_status).toBe('budget_exceeded');
  }, 30_000);
});

describe('Pass-2 macOS symlink-root, Claude tool_result, Codex wrapper, Grok repos map & SVG defs hardening', () => {
  test('assertContainedNoSymlinks, verifyQrSvg, and scrubTransientAuth work under a symlinked tmp root (macOS /var -> /private/var)', () => {
    const base = mkTmp('hp-macos-root-');
    const realParent = path.join(base, 'private-var');
    const linkParent = path.join(base, 'var');
    fs.mkdirSync(realParent, { recursive: true });
    fs.symlinkSync(realParent, linkParent);

    const sandboxViaLink = path.join(linkParent, 'sb-1');
    fs.mkdirSync(path.join(sandboxViaLink, '.codex'), { recursive: true });
    const url = 'https://example.com/gskills-proof-claude-code';
    const svgPath = path.join(sandboxViaLink, 'proof.svg');
    fs.writeFileSync(svgPath, toSvg(encodeQr(url, { ecl: 'M' }).modules), 'utf8');
    fs.writeFileSync(path.join(sandboxViaLink, '.codex', 'auth.json'), '{"k":"v"}', 'utf8');

    // Both relative and absolute (via symlinked parent) paths inside sandbox MUST pass
    expect(assertContainedNoSymlinks(sandboxViaLink, 'proof.svg').exists).toBe(true);
    expect(assertContainedNoSymlinks(sandboxViaLink, svgPath).exists).toBe(true);
    expect(verifyQrSvg(svgPath, url, { isFile: true, containRoot: sandboxViaLink }).ok).toBe(true);

    const scrub = scrubTransientAuth(sandboxViaLink);
    expect(scrub.ok).toBe(true);
    expect(fs.existsSync(path.join(sandboxViaLink, '.codex', 'auth.json'))).toBe(false);

    // A symlink planted INSIDE the symlink-parented sandbox MUST still be refused
    const outside = path.join(base, 'outside.svg');
    fs.writeFileSync(outside, toSvg(encodeQr(url, { ecl: 'M' }).modules), 'utf8');
    fs.symlinkSync(outside, path.join(sandboxViaLink, 'evil.svg'));
    expect(verifyQrSvg(path.join(sandboxViaLink, 'evil.svg'), url, { isFile: true, containRoot: sandboxViaLink }).verdict).toBe('symlink_refused');
  });

  test('rejects unrendered <defs> QR SVG and ignores failed Claude Read tool_result + wrapped Codex ls + .gskills/app/skills', () => {
    const url = 'https://example.com/gskills-proof-grok';
    const goodSvg = toSvg(encodeQr(url, { ecl: 'M' }).modules);
    const defsSvg = goodSvg.replace('<path ', '<defs><path ').replace('</svg>', '</defs></svg>');
    expect(verifyQrSvg(defsSvg, url, { isFile: false }).ok).toBe(false);

    // Claude: Read tool_use whose matching tool_result has is_error: true MUST NOT count
    const claudeFailedRead = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/proof-home/.gskills/skills/qr-code/SKILL.md' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', is_error: true, content: 'File not found' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.02 }),
    ].join('\n');
    const pc = parseClaudeEvents(claudeFailedRead, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(pc.terminalOk).toBe(true);
    expect(pc.expectedLoaded).toBe(false);

    // Codex: shell-wrapped ls and internal .gskills/app/skills/ MUST NOT count
    const codexWrapped = [
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: "/bin/bash -lc 'ls /proof-home/.gskills/skills/qr-code/SKILL.md'", exit_code: 0 } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat /proof-home/.gskills/app/skills/qr-code/SKILL.md', exit_code: 0 } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10 } }),
    ].join('\n');
    const pcodex = parseCodexEvents(codexWrapped, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(pcodex.expectedLoaded).toBe(false);
    expect(pcodex.skillInvocations).toEqual([]);
  });

  test('verifyCleanUninstall catches Grok object-valued repos[hash].plugins.gsk and Codex leftover .gskills/skills', () => {
    const sb = mkTmp('hp-uninst-p2-');
    fs.mkdirSync(path.join(sb, '.grok', 'installed-plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(sb, '.grok', 'installed-plugins', 'registry.json'),
      JSON.stringify({ version: 1, repos: { 'gsk-39504e29': { path: path.join(sb, '.grok/installed-plugins/gsk-39504e29'), plugins: { gsk: { version: '1.0.0' } } } } }),
      'utf8',
    );
    expect(verifyCleanUninstall(sb, 'grok').ok).toBe(false);

    fs.mkdirSync(path.join(sb, '.gskills', 'skills'), { recursive: true });
    expect(verifyCleanUninstall(sb, 'codex').ok).toBe(false);
  });
});

describe('Pass-3 Captain-ruled polish (#1-#5, #7)', () => {
  test('#1 buildDockerRunSpec passes --rm so containers auto-remove even on abrupt host kill', () => {
    const spec = buildDockerRunSpec({
      image: 'gskills-harness-proof:local',
      containerName: 'gskills-hp-rm-check',
      sandboxHostDir: '/tmp/sb-rm',
      command: ['echo', 'ok'],
    });
    expect(spec.args[0]).toBe('run');
    expect(spec.args).toContain('--rm');
  });

  test('#2 post-turn verification anchored at sandboxHostDir refuses a trial work dir replaced with a symlink', () => {
    const base = mkTmp('hp-anchor-sb-');
    const outside = path.join(base, 'outside');
    const sb = path.join(base, 'sandbox');
    const trialParent = path.join(sb, 'trials', 'codex-qr-code-t1');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(trialParent, { recursive: true });
    const url = 'https://example.com/gskills-proof-codex';
    fs.writeFileSync(path.join(outside, 'proof.svg'), toSvg(encodeQr(url, { ecl: 'M' }).modules), 'utf8');
    fs.writeFileSync(path.join(outside, 'haiku.txt'), 'One\nTwo\nThree\n', 'utf8');
    // Simulate agent replacing trials/<slug>/work with a symlink to outside host dir
    fs.symlinkSync(outside, path.join(trialParent, 'work'));

    const qrRes = verifyQrSvg(path.join(trialParent, 'work', 'proof.svg'), url, { isFile: true, containRoot: sb });
    expect(qrRes.ok).toBe(false);
    expect(qrRes.verdict).toBe('symlink_refused');

    const negRes = verifyNegativeControl(path.join(trialParent, 'work', 'haiku.txt'), { skillInvocations: [], containRoot: sb });
    expect(negRes.ok).toBe(false);
    expect(negRes.verdict).toBe('symlink_refused');
  });

  test('#3 reRenderFromRawDir refuses when redacted_env_names entry has no commitment', () => {
    const dir = mkTmp('hp-nocommit-');
    const rawDir = path.join(dir, 'raw');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(rawDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(rawDir, 'receipt-raw.json'), JSON.stringify({ date: '2026-12-07', rows: [] }), 'utf8');
    fs.writeFileSync(path.join(rawDir, 'redaction-meta.json'), JSON.stringify({
      schema_version: 1,
      redacted_env_names: ['LEGACY_NO_COMMITMENT_KEY'],
      path_replacements: [],
      trials: [],
    }), 'utf8');
    expect(() => reRenderFromRawDir(rawDir, { outDir, env: { LEGACY_NO_COMMITMENT_KEY: 'ANY_REPLACEMENT_123456' } })).toThrow(/redacted_env_commitments/);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  test('#4 estimateUsd returns null on non-numeric or negative token counters instead of NaN', () => {
    expect(estimateUsd('codex', { input: 'not-a-number', cached_input: 0, output: 10 })).toBeNull();
    expect(estimateUsd('codex', { input: NaN, cached_input: 0, output: 10 })).toBeNull();
    expect(estimateUsd('codex', { input: -5, cached_input: 0, output: 10 })).toBeNull();
    expect(estimateUsd('codex', { input: Infinity, cached_input: 0, output: 10 })).toBeNull();
    expect(estimateUsd('codex', { input: 1000, cached_input: 0, output: 500 })).toBeGreaterThan(0);
  });

  test('#5 timed-out uncapped Grok trial with partial cost_usd still triggers budget halt before trial 2', () => {
    const dir = mkTmp('hp-grok-partial-timeout-');
    const binDir = path.join(dir, 'bin');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(binDir, { recursive: true });

    const mockGrok = path.join(binDir, 'grok');
    fs.writeFileSync(mockGrok, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const grokHome = process.env.GROK_HOME || path.join(process.env.HOME, '.grok');
const regFile = path.join(grokHome, 'installed-plugins', 'registry.json');
if (args[0] === '--version') { console.log('grok 1.0.104 (mock-timeout)'); process.exit(0); }
if (args[0] === 'plugin' && args[1] === 'install') {
  const src = args[2];
  const dst = path.join(grokHome, 'installed-plugins', 'gsk-mock');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
  fs.writeFileSync(regFile, JSON.stringify({ version: 1, repos: { 'gsk-mock': { path: dst, plugins: { gsk: { version: '1.0.0' } }, kind: { type: 'local', source_path: src } } } }));
  console.log('installed');
  process.exit(0);
}
if (args[0] === 'plugin' && args[1] === 'uninstall') {
  fs.writeFileSync(regFile, JSON.stringify({ version: 1, repos: {} }));
  process.exit(0);
}
if (args[0] === 'inspect') {
  const skillsDir = path.join(grokHome, 'installed-plugins', 'gsk-mock', 'skills');
  const names = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).filter((n) => fs.existsSync(path.join(skillsDir, n, 'SKILL.md'))) : [];
  console.log(JSON.stringify({ plugins: [{ name: 'gsk', enabled: true, provides: { skills: names.length } }], skills: names, collisions: [] }));
  process.exit(0);
}
if (args[0] === '-p') {
  // Emit a tiny partial cost_usd event, then hang past --timeout 5
  console.log(JSON.stringify({ type: 'step', stats: { cost_usd: 0.01 } }));
  setTimeout(() => {}, 30_000);
  return;
}
process.exit(0);
`, 'utf8');
    fs.chmodSync(mockGrok, 0o755);

    const res = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--harness', 'grok', '--trials', '3', '--timeout', '5', '--max-budget-usd', '1.00', '--out', outDir],
      {
        cwd: REPO_ROOT,
        env: { PATH: binDir + path.delimiter + (process.env.PATH || ''), HOME: dir, XAI_API_KEY: ['CANARY', 'EXAMPLE', 'AAAA0000', 'xai'].join('_') },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      },
    );
    expect(res.status).toBe(EXITS.fail);
    expect(res.stderr).toContain('HP_BUDGET_EXCEEDED');
    const partial = JSON.parse(fs.readFileSync(path.join(outDir, 'receipt.json'), 'utf8'));
    expect(partial.spend.unknown_usd).toBe(1);
    expect(partial.spend.estimated_usd).toBeGreaterThanOrEqual(1.0);
    expect(partial.rows[0].terminal_status).toBe('budget_exceeded');
  }, 30_000);

  test('#7 snapshotCodexHookLog + zero-slack readLatestCodexHookLog never credit pre-trial dry-run rows to trial 1', () => {
    const sb = mkTmp('hp-hook-snap-');
    const logsDir = path.join(sb, '.gskills', 'skill-index', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, '2026-12-07.jsonl');
    const dryRunTs = Date.now();
    fs.writeFileSync(
      logFile,
      JSON.stringify({ at: new Date(dryRunTs).toISOString(), harness: 'codex', event: 'user-prompt', outcome: 'delivered', ms: 12 }) + '\n',
      'utf8',
    );
    const snap = snapshotCodexHookLog(sb);
    const trialStart = dryRunTs + 10;
    const afterEmptyTrial = readLatestCodexHookLog(sb, { notBeforeMs: trialStart, afterSnapshot: snap });
    expect(afterEmptyTrial).toBe('');

    fs.appendFileSync(
      logFile,
      JSON.stringify({ at: new Date(trialStart + 5).toISOString(), harness: 'codex', event: 'user-prompt', outcome: 'delivered', ms: 19 }) + '\n',
      'utf8',
    );
    const afterRealTrial = readLatestCodexHookLog(sb, { notBeforeMs: trialStart, afterSnapshot: snap });
    expect(afterRealTrial.split('\n').filter(Boolean).length).toBe(1);
    expect(afterRealTrial).toContain('"ms":19');
  });
});

describe('Pass-4 regression fixes', () => {
  test('Codex hook parser accepts producer event "user-prompt", rejects unrelated/missing events', () => {
    const turn = [
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat /proof-home/.gskills/skills/qr-code/SKILL.md', exit_code: 0 } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }),
    ].join('\n');
    const prodRow = JSON.stringify({ at: '2026-12-07T06:01:19.160Z', harness: 'codex', event: 'user-prompt', outcome: 'delivered', ms: 42.1, catalogs: ['codex-user'] });
    const ok = parseCodexEvents(turn, { exitCode: 0, expectedSkill: 'qr-code', hookLogText: prodRow });
    expect(ok.hookDelivered).toBe(true);
    expect(ok.hookLatencyMs).toBe(42.1);
    expect(ok.expectedLoaded).toBe(true);

    const wrongEvent = JSON.stringify({ at: '2026-12-07T06:01:19.160Z', harness: 'codex', event: 'session-start', outcome: 'delivered', ms: 10 });
    expect(parseCodexEvents(turn, { exitCode: 0, expectedSkill: 'qr-code', hookLogText: wrongEvent }).hookDelivered).toBe(false);

    const missingEvent = JSON.stringify({ at: '2026-12-07T06:01:19.160Z', harness: 'codex', outcome: 'delivered', ms: 10 });
    expect(parseCodexEvents(turn, { exitCode: 0, expectedSkill: 'qr-code', hookLogText: missingEvent }).hookDelivered).toBe(false);
  });

  test('Per-segment passive filter rejects compound pwd && ls, while accepting multi-statement SKILL.md read with trailing failed probe', () => {
    const compoundLs = [
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: "/usr/bin/bash -lc 'pwd && ls /proof-home/.gskills/skills/qr-code/SKILL.md'",
          exit_code: 0,
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10 } }),
    ].join('\n');
    expect(parseCodexEvents(compoundLs, { exitCode: 0, expectedSkill: 'qr-code' }).expectedLoaded).toBe(false);

    const realTrailingProbe = [
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: "/usr/bin/bash -lc 'cat /proof-home/.gskills/skills/qr-code/SKILL.md; ls -a; command -v qrencode'",
          aggregated_output: '---\nname: qr-code\nversion: 1.0.0\n---\n',
          exit_code: 1,
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10 } }),
    ].join('\n');
    expect(parseCodexEvents(realTrailingProbe, { exitCode: 0, expectedSkill: 'qr-code' }).expectedLoaded).toBe(true);

    const failedCat = [
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: "/usr/bin/bash -lc 'cat /proof-home/.gskills/skills/qr-code/SKILL.md; false'",
          aggregated_output: 'cat: /proof-home/.gskills/skills/qr-code/SKILL.md: No such file or directory\n',
          exit_code: 1,
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10 } }),
    ].join('\n');
    expect(parseCodexEvents(failedCat, { exitCode: 0, expectedSkill: 'qr-code' }).expectedLoaded).toBe(false);
  });

  test('reRenderFromRawDir rejects malformed redacted_env_names and mismatched commitment keys', () => {
    const dir = mkTmp('hp-rerender-meta-');
    const rawDir = path.join(dir, 'raw');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(path.join(rawDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(rawDir, 'receipt-raw.json'), JSON.stringify({ schema_version: 1, rows: [] }), 'utf8');

    fs.writeFileSync(path.join(rawDir, 'redaction-meta.json'), JSON.stringify({
      redacted_env_commitments: { META_API_KEY: 'a'.repeat(64) },
    }), 'utf8');
    expect(() => reRenderFromRawDir(rawDir, { outDir, env: {} })).toThrow(/redacted_env_names/);

    fs.writeFileSync(path.join(rawDir, 'redaction-meta.json'), JSON.stringify({
      redacted_env_names: [],
      redacted_env_commitments: { META_API_KEY: 'a'.repeat(64) },
    }), 'utf8');
    expect(() => reRenderFromRawDir(rawDir, { outDir, env: {} })).toThrow(/commitment key\(s\) missing/);
  });

  test('writeProofOutputs redacts secrets BEFORE truncating fields and removes stale traces on --out reuse', () => {
    const dir = mkTmp('hp-redact-trunc-');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(path.join(outDir, 'traces'), { recursive: true });
    fs.writeFileSync(path.join(outDir, 'receipt.json'), JSON.stringify({
      schema_version: 1,
      date: '2026-12-06',
      commit: '0000000',
      tier: 'live',
      scenario: 'qr-code',
      host: 'test',
      spend: { actual_usd: 0, estimated_usd: 0, unknown_usd: 0 },
      rows: [],
    }), 'utf8');
    fs.writeFileSync(path.join(outDir, 'traces', 'stale-old-run.log'), 'old paid trial trace', 'utf8');

    const opaqueSecret = 'OPAQUE_CANARY_9876543210_SECRET_TOKEN_XYZ';
    const rawReceipt = {
      schema_version: 1,
      date: '2026-12-07',
      commit: 'abc1234',
      tier: 'live',
      scenario: 'qr-code',
      host: 'test',
      spend: { actual_usd: 0, estimated_usd: 0, unknown_usd: 0 },
      rows: [{
        harness: 'muse',
        status: 'fail',
        notes: 'A'.repeat(185) + opaqueSecret + ' trailing text',
      }],
    };
    const res = writeProofOutputs(outDir, rawReceipt, {
      secrets: [{ name: 'META_API_KEY', value: opaqueSecret }],
      rawTraces: [{ name: 'fresh.log', content: 'clean trace' }],
    });
    expect(res.receipt.rows[0].notes).not.toContain('OPAQUE_CANARY');
    expect(res.receipt.rows[0].notes).toContain('[REDACTED:');
    expect(fs.existsSync(path.join(outDir, 'traces', 'stale-old-run.log'))).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'traces', 'fresh.log'))).toBe(true);
  });

  test('verifyQrSvg rejects QR SVG clipped outside its viewBox', () => {
    const dir = mkTmp('hp-vb-');
    const svgPath = path.join(dir, 'valid.svg');
    const clippedPath = path.join(dir, 'clipped.svg');
    const url = 'https://example.com/vb-test';
    spawnSync('node', [path.join(REPO_ROOT, 'skills/qr-code/scripts/qr.mjs'), url, '--svg', svgPath], { encoding: 'utf8' });
    const validSvg = fs.readFileSync(svgPath, 'utf8');
    expect(verifyQrSvg(svgPath, url, { isFile: true }).ok).toBe(true);

    const clippedSvg = validSvg.replace(/viewBox="[^"]+"/, 'viewBox="200 200 37 37"');
    fs.writeFileSync(clippedPath, clippedSvg, 'utf8');
    const bad = verifyQrSvg(clippedPath, url, { isFile: true });
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain('outside SVG viewBox');
  });

  test('conflicting --docker and --allow-unsandboxed flags are refused with HP_USAGE', () => {
    const res = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--docker', '--allow-unsandboxed', '--harness', 'claude-code'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 },
    );
    expect(res.status).toBe(EXITS.usage);
    expect(res.stderr).toContain('HP_USAGE');
    expect(res.stderr).toContain('--docker with --allow-unsandboxed');
  });

  test('crashed CLI (exit 137 / missing_terminal) with intermediate cost event halts further uncapped spend', () => {
    const dir = mkTmp('hp-oom-budget-');
    const binDir = path.join(dir, 'bin');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(binDir, { recursive: true });
    const mockGrok = path.join(binDir, 'grok');
    fs.writeFileSync(mockGrok, "#!/usr/bin/env node\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst args = process.argv.slice(2);\nconst grokHome = process.env.GROK_HOME || path.join(process.env.HOME, '.grok');\nconst regFile = path.join(grokHome, 'installed-plugins', 'registry.json');\nif (args[0] === '--version') { console.log('grok 1.0.104 (mock-oom)'); process.exit(0); }\nif (args[0] === 'plugin' && args[1] === 'install') {\n  const src = args[2];\n  const dst = path.join(grokHome, 'installed-plugins', 'gsk-mock');\n  fs.mkdirSync(path.dirname(dst), { recursive: true });\n  fs.cpSync(src, dst, { recursive: true });\n  fs.writeFileSync(regFile, JSON.stringify({ version: 1, repos: { 'gsk-mock': { path: dst, plugins: { gsk: { version: '1.0.0' } }, kind: { type: 'local', source_path: src } } } }));\n  process.exit(0);\n}\nif (args[0] === 'plugin' && args[1] === 'uninstall') { fs.writeFileSync(regFile, JSON.stringify({ version: 1, repos: {} })); process.exit(0); }\nif (args[0] === 'inspect') {\n  const skillsDir = path.join(grokHome, 'installed-plugins', 'gsk-mock', 'skills');\n  const names = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).filter((n) => fs.existsSync(path.join(skillsDir, n, 'SKILL.md'))) : [];\n  console.log(JSON.stringify({ plugins: [{ name: 'gsk', enabled: true, provides: { skills: names.length } }], skills: names, collisions: [] }));\n  process.exit(0);\n}\nif (args[0] === '-p') {\n  console.log(JSON.stringify({ type: 'step', total_cost_usd: 0.02, usage: { inputTokens: 1000, outputTokens: 100 } }));\n  process.exit(137);\n}\nprocess.exit(0);", 'utf8');
    fs.chmodSync(mockGrok, 0o755);

    const res = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--harness', 'grok', '--trials', '3', '--max-budget-usd', '1.00', '--out', outDir],
      {
        cwd: REPO_ROOT,
        env: { PATH: binDir + path.delimiter + (process.env.PATH || ''), HOME: dir, XAI_API_KEY: ['CANARY', 'EXAMPLE', 'OOM0000', 'xai'].join('_') },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
      },
    );
    expect(res.status).toBe(EXITS.fail);
    expect(res.stderr).toContain('HP_BUDGET_EXCEEDED');
    const receipt = JSON.parse(fs.readFileSync(path.join(outDir, 'receipt.json'), 'utf8'));
    expect(receipt.spend.unknown_usd).toBe(1);
    expect(receipt.spend.estimated_usd).toBeGreaterThanOrEqual(1.0);
  }, 30_000);
});

describe('Hermes harness-proof: pinning, strict parser, normalized pricing, and floor smoke', () => {
  test('Dockerfile pins Hermes v2026.9.24 + Python 3.12 and v2026.8.3 hermes-floor-smoke stage', () => {
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'harness-proof', 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain(HERMES_PINNED_COMMIT);
    expect(dockerfile).toContain(HERMES_FLOOR_COMMIT);
    expect(dockerfile).toContain('python3.12');
    expect(dockerfile).toContain('AS hermes-floor-smoke');
    expect(dockerfile).toContain('hermes --version && hermes config path');
    expect(dockerfile).toContain('USER 10001:10001');
  });

  test('CLI parses hermes aliases, --hermes-mode, --hermes-floor-smoke, and gbrain-personal-agent scenario', () => {
    expect(parseHarnessList('hermes,hermes-agent')).toEqual(['hermes']);
    const opts = parseArgs([
      '--offline',
      '--harness', 'hermes',
      '--hermes-mode', 'resolver-only',
      '--hermes-floor-smoke',
      '--scenario', 'qr-code,gbrain-personal-agent',
      '--model', 'hermes=anthropic:claude-opus-5-5',
    ]);
    expect(opts.harnesses).toEqual(['hermes']);
    expect(opts.hermesMode).toBe('resolver-only');
    expect(opts.hermesFloorSmoke).toBe(true);
    expect(opts.dockerImage).toBe('gskills-hermes-floor:local');
    expect(opts.scenarios).toEqual(['qr-code', 'gbrain-personal-agent']);
    // Personal-agent scenario MUST target a real shipped skill on disk
    const gbSkill = SCENARIOS['gbrain-personal-agent'].expectedSkill;
    expect(gbSkill).toBe('briefing');
    expect(fs.existsSync(path.join(REPO_ROOT, 'skills', gbSkill, 'SKILL.md'))).toBe(true);
    expect(opts.models.hermes).toBe('anthropic:claude-opus-5-5');

    const invDefault = buildLiveInvocation('hermes', { prompt: 'hello', maxTurns: 6, model: 'anthropic:claude-opus-5-5' });
    expect(invDefault.cmd).toBe('hermes');
    expect(invDefault.args).toContain('stream-json');
    expect(invDefault.supportsHardBudgetCap).toBe(false);
    expect(invDefault.budgetCapKind).toBe('soft_per_runner_cap');
    expect(invDefault.authEnvVar).toBe('ANTHROPIC_API_KEY');
    expect(invDefault.trustMode).toBe('allowlisted_hooks');

    const invRes = buildLiveInvocation('hermes', { prompt: 'hello', model: 'openai:gpt-6.2-sol', hermesMode: 'resolver-only' });
    expect(invRes.authEnvVar).toBe('OPENAI_API_KEY');
    expect(invRes.trustMode).toBe('allowlisted_hooks_resolver_only');

    const invOr = buildLiveInvocation('hermes', { prompt: 'hello', model: 'openrouter:qwen/qwen3.6-plus', hermesMode: 'gbrain' });
    expect(invOr.authEnvVar).toBe('OPENROUTER_API_KEY');
    expect(invOr.backend).toBe('live_openrouter');
    expect(invOr.trustMode).toBe('gbrain_split_allowlisted_hooks');
  });

  test('parseHermesEvents tracks skill_view, path-routed read_file, brain queries, and ignores failed calls & prose', () => {
    const stream = [
      JSON.stringify({ type: 'session', model: 'anthropic:claude-opus-5-5' }),
      // Errored skill_view must NOT count
      JSON.stringify({ type: 'tool_call', id: 'tc-fail', name: 'skill_view', arguments: { name: 'qr-code' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'tc-fail', output: "Skill 'qr-code' not found", is_error: true }),
      // Successful path-routed read_file MUST count
      JSON.stringify({ type: 'tool_call', id: 'tc-read', name: 'read_file', arguments: { path: '/home/runner/.gskills/skills/qr-code/SKILL.md' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'tc-read', output: '---\nname: qr-code\n---' }),
      // Assistant prose mentioning another skill MUST NOT count
      JSON.stringify({ type: 'assistant', text: 'I could also read /home/runner/.gskills/skills/pdf-builder/SKILL.md later.' }),
      JSON.stringify({
        type: 'result',
        model: 'anthropic:claude-opus-5-5',
        response: 'Created ./proof.svg.',
        duration_ms: 4200,
        num_turns: 2,
        tokens: { input: 1200, cache_read: 4000, cache_write: 500, output: 300 },
      }),
    ].join('\n');

    const parsed = parseHarnessEvents('hermes', stream, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(parsed.terminalOk).toBe(true);
    expect(parsed.terminalStatus).toBe('completed');
    expect(parsed.expectedLoaded).toBe(true);
    expect(parsed.skillInvocations).toEqual(['qr-code']);
    expect(parsed.skillLoadedFrom).toContain('skills/qr-code/SKILL.md');
    expect(parsed.tokens).toEqual({
      input: 1200,
      cached_input: 4000,
      cache_read: 4000,
      cache_write: 500,
      output: 300,
      total: 6000,
    });
    expect(parsed.spendUnknown).toBe(false);

    // Unconfirmed tool_call without a matching successful tool_result MUST NOT earn recall credit
    const unconfirmedStream = [
      JSON.stringify({ type: 'session', model: 'anthropic:claude-opus-5-5' }),
      JSON.stringify({ type: 'tool_call', id: 'tc-orphan', name: 'skill_view', arguments: { name: 'qr-code' } }),
      JSON.stringify({ type: 'tool_call', id: 'tc-nores', name: 'read_file', arguments: { path: '/home/runner/.gskills/skills/qr-code/SKILL.md' } }),
      JSON.stringify({ type: 'result', model: 'anthropic:claude-opus-5-5', response: 'Done', tokens: { input: 500, output: 100 } }),
    ].join('\n');
    const unconfParsed = parseHermesEvents(unconfirmedStream, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(unconfParsed.expectedLoaded).toBe(false);
    expect(unconfParsed.skillInvocations).toEqual([]);
    expect(unconfParsed.unconfirmedToolCalls.length).toBe(2);

    // Brain query + skill_view success (positively correlated by tool_call_id)
    const brainStream = [
      JSON.stringify({ type: 'tool_call', id: 'b1', name: 'skill_view', arguments: { name: 'briefing' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'b1', output: 'loaded' }),
      JSON.stringify({ type: 'tool_call', id: 'b2', name: 'terminal', arguments: { command: 'gbrain query "Acme Corp sync"' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'b2', output: 'Acme Corp Q4 notes' }),
      JSON.stringify({ type: 'result', model: 'anthropic:claude-opus-5-5', response: 'Wrote brief.md', tokens: { input: 900, output: 250 } }),
    ].join('\n');
    const brainParsed = parseHermesEvents(brainStream, { exitCode: 0, expectedSkill: 'briefing' });
    expect(brainParsed.terminalOk).toBe(true);
    expect(brainParsed.expectedLoaded).toBe(true);
    expect(brainParsed.brainQueries).toEqual(['terminal']);

    // Generic bare search or mutating gbrain tool MUST NOT count as a GBrain read query
    const nonReadBrainStream = [
      JSON.stringify({ type: 'tool_call', id: 'nr1', name: 'search', arguments: { q: 'hello' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'nr1', output: 'ok' }),
      JSON.stringify({ type: 'tool_call', id: 'nr2', name: 'mcp__gbrain__put_page', arguments: { slug: 'x' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'nr2', output: 'ok' }),
      JSON.stringify({ type: 'tool_call', id: 'nr3', name: 'mcp__gbrain__query', arguments: { q: 'Acme' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'nr3', output: 'Acme Q4' }),
      JSON.stringify({ type: 'result', model: 'anthropic:claude-opus-5-5', response: 'Done', tokens: { input: 500, output: 100 } }),
    ].join('\n');
    const nrParsed = parseHermesEvents(nonReadBrainStream, { exitCode: 0 });
    expect(nrParsed.brainQueries).toEqual(['mcp__gbrain__query']);
  });

  test('parseHermesEvents distinguishes missing_result_event, timeout_incomplete, malformed_jsonl, and zero-token non-empty response', () => {
    const noResult = [
      JSON.stringify({ type: 'session', model: 'anthropic:claude-opus-5-5' }),
      JSON.stringify({ type: 'assistant', text: 'Working on it...' }),
    ].join('\n');
    const pMissing = parseHermesEvents(noResult, { exitCode: 0 });
    expect(pMissing.terminalOk).toBe(false);
    expect(pMissing.terminalStatus).toBe('missing_result_event');
    expect(pMissing.errorCode).toBe('HP_MISSING_RESULT_EVENT');
    expect(pMissing.spendUnknown).toBe(true);

    const pTimeout = parseHermesEvents(noResult, { exitCode: null, timedOut: true });
    expect(pTimeout.terminalOk).toBe(false);
    expect(pTimeout.terminalStatus).toBe('timeout_incomplete');
    expect(pTimeout.errorCode).toBe('HP_TIMEOUT_INCOMPLETE');
    expect(pTimeout.spendUnknown).toBe(true);

    const pBad = parseHermesEvents('{"type":"session"}\nnot-json-at-all\n', { exitCode: 0 });
    expect(pBad.terminalOk).toBe(false);
    expect(pBad.terminalStatus).toBe('malformed_jsonl');
    expect(pBad.errorCode).toBe('HP_EVENT_MALFORMED');
    expect(pBad.spendUnknown).toBe(true);

    // Non-empty response with 0 total tokens MUST be rejected as unknown spend
    const zeroTok = JSON.stringify({
      type: 'result',
      model: 'anthropic:claude-opus-5-5',
      response: 'Here is your finished output.',
      tokens: { input: 0, cache_read: 0, cache_write: 0, output: 0 },
    });
    const pZero = parseHermesEvents(zeroTok, { exitCode: 0 });
    expect(pZero.terminalOk).toBe(false);
    expect(pZero.terminalStatus).toBe('unknown_spend_zero_tokens');
    expect(pZero.spendUnknown).toBe(true);
  });

  test('parseHermesHooksDoctor fails on ✗, non-zero issue count, or No shell hooks configured regardless of exit 0', () => {
    const okOut = 'Checking shell hooks...\n  ✓ pre_llm_call: approved and executable\n  ✓ post_tool_call: approved and executable\n0 issues found\n';
    expect(parseHermesHooksDoctor(okOut).ok).toBe(true);

    const badCross = 'Checking shell hooks...\n  ✗ pre_llm_call: command not in allowlist\n';
    const rCross = parseHermesHooksDoctor(badCross);
    expect(rCross.ok).toBe(false);
    expect(rCross.code).toBe('HP_HOOKS_DOCTOR_FAILED');

    const badCount = 'Checking shell hooks...\n  ✓ pre_llm_call\n2 issues found\n';
    expect(parseHermesHooksDoctor(badCount).ok).toBe(false);

    const noneConfigured = 'No shell hooks configured.\n';
    expect(parseHermesHooksDoctor(noneConfigured, { expectHooks: true }).ok).toBe(false);
    expect(parseHermesHooksDoctor('').ok).toBe(false);
  });

  test('estimateModelUsd normalizes Anthropic vs OpenAI cache semantics, long-prompt tiers, and halts on unknown model', () => {
    // Anthropic Opus 5.5 ($4/M input, $0.20/M cache_read, $5/M cache_write, $20/M output): separate input/cache_read/cache_write
    const anthro = estimateModelUsd('anthropic:claude-opus-5-5', {
      input: 100_000,
      cache_read: 500_000,
      cache_write: 100_000,
      output: 10_000,
    });
    expect(anthro.ok).toBe(true);
    // 0.1*4 + 0.5*0.2 + 0.1*5 + 0.01*20 = 0.4 + 0.1 + 0.5 + 0.2 = $1.20
    expect(anthro.usd).toBeCloseTo(1.2, 5);
    expect(estimateUsd('hermes', { input: 100_000, cache_read: 500_000, cache_write: 100_000, output: 10_000 }, 'anthropic:claude-opus-5-5')).toBeCloseTo(1.2, 5);

    // OpenAI GPT-6.2 Sol: input INCLUDES cached_input (so uncached = input - cached)
    const oai = estimateModelUsd('openai:gpt-6.2-sol', { input: 1_000_000, cache_read: 500_000, output: 0 });
    expect(oai.ok).toBe(true);
    expect(oai.promptTokens).toBe(1_000_000);
    expect(oai.usd).toBeGreaterThan(0);

    // Unknown model MUST refuse (never fall back to flat rate for Hermes)
    const unk = estimateModelUsd('unknown-provider:mystery-model-9', { input: 1000, output: 500 });
    expect(unk.ok).toBe(false);
    expect(unk.code).toBe('HP_UNKNOWN_MODEL_PRICING');
    expect(unk.usd).toBeNull();
    expect(estimateUsd('hermes', { input: 1000, output: 500 }, 'unknown-provider:mystery-model-9')).toBeNull();

    // Zero tokens MUST refuse
    expect(estimateModelUsd('anthropic:claude-opus-5-5', { input: 0, output: 0 }).ok).toBe(false);
  });

  test('Hermes prices GPT-6.3 Astra per request, counting cached input once at the 272K boundary', () => {
    const short = { input: 100_000, cache_read: 40_000, output: 10_000 };
    const turn = { input: 200_000, cache_read: 50_000, output: 1_000 };
    const multi = { input: 400_000, cache_read: 100_000, output: 2_000 };
    const aggregate = { input: 300_000, output: 1_000 };
    for (const model of ['openai:gpt-6.3-astra', 'openai/gpt-6.3-astra', 'gpt-6.3-astra']) {
      for (const [tokens, opts, usd, longPromptTier] of [
        [short, {}, 0.896, false],
        [{ input: 272_000, cache_read: 72_000, output: 5_000 }, {}, 1.8288, false],
        [{ input: 272_001, cache_read: 72_001, output: 5_000 }, { numTurns: 1 }, 3.557601, true],
      ]) {
        expect(estimateModelUsd(model, tokens, opts)).toMatchObject({ ok: true, longPromptTier, usd });
        expect(estimateUsd('hermes', tokens, model, opts)).toBe(usd);
      }
      const opts = { requestUsages: [turn, turn], numTurns: 2 };
      expect(estimateModelUsd(model, multi, opts)).toMatchObject({
        ok: true, longPromptTier: false, pricingBasis: 'per_request', usd: 2.52,
      });
      expect(estimateUsd('hermes', multi, model, opts)).toBe(2.52);
      expect(estimateModelUsd(model, aggregate, { numTurns: 2 })).toMatchObject({
        ok: false, code: 'HP_TIERED_AGGREGATE_INDETERMINATE',
      });
      expect(estimateUsd('hermes', aggregate, model, { numTurns: 2 })).toBeNull();
    }
    expect(estimateModelUsd('openai:gpt-6.2-astra', short)).toMatchObject({
      ok: true, longPromptTier: false, usd: 0.896,
    });
    for (const writeCase of [
      { input: 100_000, cache_write: 100_000, output: 1_000 },
      { input: 0, cache_write: 100_000, output: 10_000 },
    ]) {
      expect(estimateModelUsd('openai:gpt-6.3-astra', writeCase)).toMatchObject({
        ok: false, code: 'HP_UNKNOWN_MODEL_PRICING', usd: null,
      });
      expect(estimateUsd('hermes', writeCase, 'openai:gpt-6.3-astra')).toBeNull();
    }
  });

  test('verifyGbrainPersonalAgent, verifyHermesFloorCompat, scrubTransientAuth, and verifyCleanUninstall cover Hermes', () => {
    const dir = mkTmp('hp-hermes-verify-');
    const brief = path.join(dir, 'brief.md');
    fs.writeFileSync(brief, '# Acme Corp Sync Brief\n\n- Open action items from Q4 review\n- Risks to raise today\n', 'utf8');
    expect(verifyGbrainPersonalAgent(brief, { brainQueries: [], containRoot: dir }).ok).toBe(false);
    expect(verifyGbrainPersonalAgent(brief, { brainQueries: [], containRoot: dir }).verdict).toBe('no_brain_query');
    // Missing seeded marker/citation MUST fail
    expect(verifyGbrainPersonalAgent(brief, { brainQueries: ['terminal'], skillInvocations: ['briefing'], containRoot: dir }).verdict).toBe('missing_seeded_citation');
    fs.writeFileSync(brief, '# Daily Briefing\n\n- Northstar Q4 Launch Review (deal NORTHSTAR-4821)\n- Source: projects/northstar-q4\n', 'utf8');
    expect(verifyGbrainPersonalAgent(brief, { brainQueries: ['terminal'], brainQueryOutputs: ['no matching notes'], skillInvocations: ['briefing'], containRoot: dir }).verdict).toBe('empty_brain_query');
    expect(verifyGbrainPersonalAgent(brief, { brainQueries: ['terminal'], brainQueryOutputs: ['Found NORTHSTAR-4821 in projects/northstar-q4'], skillInvocations: ['briefing'], containRoot: dir }).ok).toBe(true);

    // Floor compat check MUST require v2026.8.3 and reject v2026.9.24
    const floorOk = verifyHermesFloorCompat({
      versionOutput: 'hermes 2026.8.3 (mock)',
      configPathOutput: '/home/runner/.hermes/config.yaml\n',
      configYaml: 'skills:\n  external_dirs:\n    - /home/runner/.gskills/skills\nhooks:\n  pre_llm_call:\n    - command: bun hook\n',
      expectedSkillsDir: '.gskills/skills',
      expectHooks: true,
    });
    expect(floorOk.ok).toBe(true);
    const floorWrongVer = verifyHermesFloorCompat({
      versionOutput: 'hermes 2026.9.24 (v0.21.5)',
      configPathOutput: '/home/runner/.hermes/config.yaml\n',
      configYaml: 'skills:\n  external_dirs:\n    - /home/runner/.gskills/skills\nhooks:\n  pre_llm_call:\n    - command: bun hook\n',
      expectedSkillsDir: '.gskills/skills',
      expectHooks: true,
    });
    expect(floorWrongVer.ok).toBe(false);
    expect(floorWrongVer.issues.join(' ')).toContain('2026.8.3');
    expect(verifyHermesFloorCompat({ versionOutput: '', configPathOutput: '', configYaml: 'skills: {}\n' }).ok).toBe(false);

    // Sandbox env + transient auth scrubbing + clean uninstall checks for Hermes
    const sb = mkTmp('hp-hermes-sb-');
    const env = buildSandboxEnv(sb);
    expect(env.HERMES_HOME).toBe(path.join(sb, '.hermes'));
    fs.mkdirSync(path.join(sb, '.hermes'), { recursive: true });
    fs.writeFileSync(path.join(sb, '.hermes', '.env'), 'ANTHROPIC_API_KEY=placeholder\n', 'utf8');
    fs.writeFileSync(path.join(sb, '.hermes', 'auth.json'), '{"token":"placeholder"}', 'utf8');
    scrubTransientAuth(sb);
    expect(fs.existsSync(path.join(sb, '.hermes', '.env'))).toBe(false);
    expect(fs.existsSync(path.join(sb, '.hermes', 'auth.json'))).toBe(false);

    fs.writeFileSync(path.join(sb, '.hermes', 'config.yaml'), 'skills:\n  external_dirs:\n    - /tmp/.gskills/skills\nhooks:\n  pre_llm_call: [gskills-hook.mjs]\n', 'utf8');
    fs.writeFileSync(path.join(sb, '.hermes', 'shell-hooks-allowlist.json'), '{"approvals":[{"command":"bun gskills-hook.mjs"}]}', 'utf8');
    const dirty = verifyCleanUninstall(sb, 'hermes');
    expect(dirty.ok).toBe(false);
    expect(dirty.issues.length).toBeGreaterThanOrEqual(2);
    fs.writeFileSync(path.join(sb, '.hermes', 'config.yaml'), 'skills:\n  external_dirs: []\n', 'utf8');
    fs.writeFileSync(path.join(sb, '.hermes', 'shell-hooks-allowlist.json'), '{"approvals":[]}', 'utf8');
    expect(verifyCleanUninstall(sb, 'hermes').ok).toBe(true);
  });

  test('mock Hermes offline + --hermes-floor-smoke + --hard-cap + unknown-model fail-fast run cleanly at $0', () => {
    const dir = mkTmp('hp-hermes-e2e-');
    const binDir = path.join(dir, 'bin');
    const outOff = path.join(dir, 'out-offline');
    const outHard = path.join(dir, 'out-hardcap');
    fs.mkdirSync(binDir, { recursive: true });
    const mockHermes = path.join(binDir, 'hermes');
    fs.writeFileSync(mockHermes, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const args = process.argv.slice(2);',
      "const hh = process.env.HERMES_HOME || path.join(process.env.HOME, '.hermes');",
      "if (args[0] === '--version') { console.log(process.env.MOCK_HERMES_VER || 'hermes 2026.9.24 (v0.21.5 mock)'); process.exit(0); }",
      "if (args[0] === 'config' && args[1] === 'path') { console.log(path.join(hh, 'config.yaml')); process.exit(0); }",
      "if (args[0] === 'hooks' && args[1] === 'list') { console.log('pre_llm_call'); console.log('post_tool_call'); process.exit(0); }",
      "if (args[0] === 'hooks' && args[1] === 'doctor') { console.log('  ✓ pre_llm_call approved'); console.log('  ✓ post_tool_call approved'); console.log('0 issues found'); process.exit(0); }",
      "if (args[0] === 'skills' && args[1] === 'list') { console.log('qr-code'); process.exit(0); }",
      "if (args[0] === 'chat') { console.log(JSON.stringify({ type: 'result', model: 'anthropic:claude-opus-5-5', response: 'Generated proof.', tokens: { input: 0, output: 0 } })); process.exit(0); }",
      'process.exit(0);',
    ].join('\n'), 'utf8');
    fs.chmodSync(mockHermes, 0o755);

    const baseEnv = {
      PATH: binDir + path.delimiter + (process.env.PATH || ''),
      HOME: dir,
    };

    // 1a. --hermes-floor-smoke MUST fail when observed Hermes version is 2026.9.24 (not 2026.8.3)
    const outFloorWrong = path.join(dir, 'out-floor-wrong');
    const floorWrongRes = spawnSync(
      'node',
      [RUN_SCRIPT, '--offline', '--no-docker', '--harness', 'hermes', '--hermes-mode', 'resolver-only', '--hermes-floor-smoke', '--out', outFloorWrong],
      { cwd: REPO_ROOT, env: baseEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 },
    );
    expect(floorWrongRes.status).toBe(EXITS.fail);
    const floorWrongRec = JSON.parse(fs.readFileSync(path.join(outFloorWrong, 'receipt.json'), 'utf8'));
    expect(floorWrongRec.rows[0].offline_discovery_ok).toBe(false);
    expect(floorWrongRec.rows[0].notes).toContain('2026.8.3');

    // 1b. Offline + --hermes-floor-smoke passes when observed Hermes is 2026.8.3
    const binDirFloor = path.join(dir, 'bin-floor');
    fs.mkdirSync(binDirFloor, { recursive: true });
    const mockHermesFloor = path.join(binDirFloor, 'hermes');
    fs.writeFileSync(mockHermesFloor, fs.readFileSync(mockHermes, 'utf8').replace('hermes 2026.9.24 (v0.21.5 mock)', 'hermes 2026.8.3 (floor mock)'), 'utf8');
    fs.chmodSync(mockHermesFloor, 0o755);
    const offRes = spawnSync(
      'node',
      [RUN_SCRIPT, '--offline', '--no-docker', '--harness', 'hermes', '--hermes-mode', 'resolver-only', '--hermes-floor-smoke', '--out', outOff],
      { cwd: REPO_ROOT, env: { PATH: binDirFloor + path.delimiter + (process.env.PATH || ''), HOME: dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 },
    );
    expect(offRes.status).toBe(EXITS.ok);
    const offReceipt = JSON.parse(fs.readFileSync(path.join(outOff, 'receipt.json'), 'utf8'));
    expect(offReceipt.rows[0].harness).toBe('hermes');
    expect(offReceipt.rows[0].install_ok).toBe(true);
    expect(offReceipt.rows[0].offline_discovery_ok).toBe(true);
    expect(offReceipt.rows[0].uninstall_ok).toBe(true);
    expect(offReceipt.rows[0].status).toBe('pass');

    // 1c. --hermes-mode gbrain AND --scenario gbrain-personal-agent refuse without GBrain (HP_GBRAIN_REQUIRED, $0 spent)
    const gbModeRes = spawnSync(
      'node',
      [RUN_SCRIPT, '--offline', '--no-docker', '--harness', 'hermes', '--hermes-mode', 'gbrain', '--out', path.join(dir, 'out-gb-mode')],
      { cwd: REPO_ROOT, env: baseEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 },
    );
    expect(gbModeRes.status).toBe(EXITS.fail);
    expect(gbModeRes.stderr).toContain('HP_GBRAIN_REQUIRED');

    const gbScenRes = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--harness', 'hermes', '--scenario', 'gbrain-personal-agent', '--out', path.join(dir, 'out-gb-scen')],
      { cwd: REPO_ROOT, env: { ...baseEnv, ANTHROPIC_API_KEY: ['CANARY', 'EXAMPLE', 'GBRAIN0', 'ant'].join('_') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 },
    );
    expect(gbScenRes.status).toBe(EXITS.fail);
    expect(gbScenRes.stderr).toContain('HP_GBRAIN_REQUIRED');

    // 2. --hard-cap excludes Hermes live turns (soft per-runner cap) while keeping offline verification green
    const hardRes = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--hard-cap', '--allow-partial', '--harness', 'hermes', '--out', outHard],
      { cwd: REPO_ROOT, env: { ...baseEnv, ANTHROPIC_API_KEY: ['CANARY', 'EXAMPLE', 'HERMES0', 'ant'].join('_') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 },
    );
    expect(hardRes.status).toBe(EXITS.ok);
    const hardReceipt = JSON.parse(fs.readFileSync(path.join(outHard, 'receipt.json'), 'utf8'));
    expect(hardReceipt.rows[0].terminal_status).toBe('skipped_hard_cap');
    expect(hardReceipt.rows[0].status).toBe('offline_only');

    // 3. Unknown model ID fails fast with HP_UNKNOWN_MODEL_PRICING at $0 spent
    const unkRes = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--harness', 'hermes', '--model', 'hermes=unknown-vendor:mystery-9', '--out', path.join(dir, 'out-unk')],
      { cwd: REPO_ROOT, env: { ...baseEnv, ANTHROPIC_API_KEY: ['CANARY', 'EXAMPLE', 'HERMES1', 'ant'].join('_') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 },
    );
    expect(unkRes.status).toBe(EXITS.fail);
    expect(unkRes.stderr).toContain('HP_UNKNOWN_MODEL_PRICING');

    // 4. Non-empty Hermes response with 0 total tokens halts further uncapped trials (HP_BUDGET_EXCEEDED)
    const outZero = path.join(dir, 'out-zero-tok');
    const zeroRes = spawnSync(
      'node',
      [RUN_SCRIPT, '--live', '--allow-unsandboxed', '--no-docker', '--harness', 'hermes', '--trials', '2', '--max-budget-usd', '1.00', '--out', outZero],
      { cwd: REPO_ROOT, env: { ...baseEnv, ANTHROPIC_API_KEY: ['CANARY', 'EXAMPLE', 'HERMES2', 'ant'].join('_') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 },
    );
    expect(zeroRes.status).toBe(EXITS.fail);
    expect(zeroRes.stderr).toContain('HP_BUDGET_EXCEEDED');
    const zeroReceipt = JSON.parse(fs.readFileSync(path.join(outZero, 'receipt.json'), 'utf8'));
    expect(zeroReceipt.spend.unknown_usd).toBe(1);
    expect(zeroReceipt.spend.estimated_usd).toBeGreaterThanOrEqual(1.0);
  }, 60_000);

  test('Voices fixes: JSON error tool_result rejected, zero-cost nonzero-token unknown, exact floor semver, doctor exit/stderr, --help rejected, and per-request tiered pricing', () => {
    // A5: read_file whose tool_result output is JSON {"error":"File not found"} MUST NOT credit recall
    const errReadStream = [
      JSON.stringify({ type: 'tool_call', id: 'e1', name: 'read_file', arguments: { path: '/proof-home/.gskills/skills/qr-code/SKILL.md' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'e1', output: '{"error":"File not found"}' }),
      JSON.stringify({ type: 'result', model: 'anthropic:claude-opus-5-5', response: 'Done', tokens: { input: 500, output: 100 } }),
    ].join('\n');
    const errReadParsed = parseHermesEvents(errReadStream, { exitCode: 0, expectedSkill: 'qr-code' });
    expect(errReadParsed.expectedLoaded).toBe(false);
    expect(errReadParsed.skillInvocations).toEqual([]);

    // T1: total_cost_usd: 0 with nonzero tokens MUST NOT be marked costStatus='actual'
    const zeroCostStream = JSON.stringify({
      type: 'result',
      model: 'anthropic:claude-opus-5-5',
      response: 'ok',
      total_cost_usd: 0,
      tokens: { input: 1000, output: 200 },
    });
    const zeroCostParsed = parseHermesEvents(zeroCostStream, { exitCode: 0 });
    expect(zeroCostParsed.costStatus).not.toBe('actual');
    expect(zeroCostParsed.tokens.total).toBe(1200);

    // A6: gbrain search --help MUST NOT count as a real GBrain query
    const helpStream = [
      JSON.stringify({ type: 'tool_call', id: 'h1', name: 'terminal', arguments: { command: 'gbrain search --help' } }),
      JSON.stringify({ type: 'tool_result', tool_call_id: 'h1', output: 'Usage: gbrain search <query>' }),
      JSON.stringify({ type: 'result', model: 'anthropic:claude-opus-5-5', response: 'Done', tokens: { input: 500, output: 100 } }),
    ].join('\n');
    expect(parseHermesEvents(helpStream, { exitCode: 0 }).brainQueries).toEqual([]);

    // T2: floor smoke exact version check MUST reject 2026.8.30 / 2026.8.31
    const f30 = verifyHermesFloorCompat({
      versionOutput: 'Hermes Agent v2026.8.30',
      configPathOutput: '/h/config.yaml',
      configYaml: 'skills:\n  external_dirs: []\nhooks:\n',
      expectExternalDirs: false,
    });
    expect(f30.ok).toBe(false);

    // A7: parseHermesHooksDoctor MUST fail on nonzero exitCode or stderr error even when stdout has a passing line
    const docExit = parseHermesHooksDoctor('  ✓ pre_llm_call approved\n', { expectHooks: true, exitCode: 1, stderr: 'Error: allowlist parse error' });
    expect(docExit.ok).toBe(false);
    expect(docExit.errors.some((e) => e.includes('exited 1'))).toBe(true);
    expect(docExit.errors.some((e) => e.includes('stderr:'))).toBe(true);

    // A8: per-request pricing avoids misapplying long_prompt threshold (100k on claude-haiku-5-5) to aggregate multi-turn tokens
    const singleLong = estimateModelUsd('anthropic:claude-haiku-5-5', { input: 120_000, output: 100 }, { numTurns: 1 });
    expect(singleLong.ok).toBe(true);
    expect(singleLong.longPromptTier).toBe(true);
    expect(singleLong.usd).toBeCloseTo(0.06025, 5);

    const perReq = estimateModelUsd('anthropic:claude-haiku-5-5', { input: 120_000, output: 100 }, {
      requestUsages: [
        { input: 60_000, output: 50 },
        { input: 60_000, output: 50 },
      ],
    });
    expect(perReq.ok).toBe(true);
    expect(perReq.pricingBasis).toBe('per_request');
    expect(perReq.longPromptTier).toBe(false);
    expect(perReq.usd).toBeCloseTo(0.01205, 5);

    const aggMulti = estimateModelUsd('anthropic:claude-haiku-5-5', { input: 120_000, output: 100 }, { numTurns: 2 });
    expect(aggMulti.ok).toBe(false);
    expect(aggMulti.code).toBe('HP_TIERED_AGGREGATE_INDETERMINATE');

    // Final-fix regressions:
    // 1) Partial / inconsistent requestUsages MUST NOT understate spend (reconciles against terminal aggregate)
    const partialMismatch = estimateModelUsd('anthropic:claude-haiku-5-5', { input: 120_000, output: 100 }, {
      requestUsages: [{ input: 60_000, output: 50 }],
      numTurns: 2,
    });
    expect(partialMismatch.ok).toBe(false);
    expect(partialMismatch.code).toBe('HP_REQUEST_USAGE_MISMATCH');

    const incompleteFlag = estimateModelUsd('anthropic:claude-haiku-5-5', { input: 60_000, output: 50 }, {
      requestUsages: [{ input: 60_000, output: 50 }],
      requestUsageIncomplete: true,
    });
    expect(incompleteFlag.ok).toBe(false);
    expect(incompleteFlag.code).toBe('HP_REQUEST_USAGE_MISMATCH');

    // 2) parseHermesEvents prefers terminal per_turn_usage over partial intermediate usage and flags invalid entries
    const streamWithTerminal = [
      JSON.stringify({ type: 'assistant', usage: { input: 60_000, output: 50 }, text: 'working' }),
      JSON.stringify({
        type: 'result',
        model: 'anthropic:claude-haiku-5-5',
        response: 'done',
        tokens: { input: 120_000, output: 100 },
        per_turn_usage: [{ input: 60_000, output: 50 }, { input: 60_000, output: 50 }],
      }),
    ].join('\n');
    const pTerm = parseHermesEvents(streamWithTerminal, { exitCode: 0 });
    expect(pTerm.requestUsages.length).toBe(2);
    expect(pTerm.requestUsageIncomplete).toBe(false);
    expect(estimateModelUsd('anthropic:claude-haiku-5-5', pTerm.tokens, { requestUsages: pTerm.requestUsages, requestUsageIncomplete: pTerm.requestUsageIncomplete }).ok).toBe(true);

    const streamWithBadRow = [
      JSON.stringify({ type: 'assistant', usage: { input: 60_000, output: 50 }, text: 'working' }),
      JSON.stringify({ type: 'assistant', usage: { input: -5, output: 10 }, text: 'bad' }),
      JSON.stringify({ type: 'result', model: 'anthropic:claude-haiku-5-5', response: 'done', tokens: { input: 120_000, output: 100 } }),
    ].join('\n');
    const pBadRow = parseHermesEvents(streamWithBadRow, { exitCode: 0 });
    expect(pBadRow.requestUsageIncomplete).toBe(true);
    expect(estimateModelUsd('anthropic:claude-haiku-5-5', pBadRow.tokens, { requestUsages: pBadRow.requestUsages, requestUsageIncomplete: pBadRow.requestUsageIncomplete }).code).toBe('HP_REQUEST_USAGE_MISMATCH');

    // 3) parseHermesEvents recognizes shared hook-lane outcome: 'delivered' in hookLogText
    const pHook = parseHermesEvents(
      JSON.stringify({ type: 'result', model: 'anthropic:claude-opus-5-5', response: 'ok', tokens: { input: 100, output: 20 } }),
      { exitCode: 0, hookLogText: JSON.stringify({ harness: 'hermes', event: 'pre-llm-call', outcome: 'delivered', ms: 14 }) + '\n' },
    );
    expect(pHook.hookDelivered).toBe(true);
    expect(pHook.hookLatencyMs).toBe(14);
  });

  test('verifyAutomateWorkflow isolates cwd/node from untrusted workDir, writeProofOutputs checks receipt.json before clearing traces/, and formatRunSummary prints Raw diagnostics', async () => {
    // 1. verifyAutomateWorkflow uses trusted node and empty safe cwd even with poison files in workDir
    const poisonWork = mkTmp('hp-poison-work-');
    fs.writeFileSync(path.join(poisonWork, 'package.json'), '{ invalid json');
    const poisonNode = path.join(poisonWork, 'node');
    fs.writeFileSync(poisonNode, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const specFile = path.join(poisonWork, 'workflow.spec.json');
    const spec = {
      schema_version: 1,
      name: 'proof-isolated-skill',
      description: 'Use when validating isolated cwd behavior for automated workflows.',
      triggers: ['validate isolated automated workflow'],
      workflow_kind: 'digest_or_alert',
      risk_tier: 'light',
      data_sensitivity: 'public',
      apps: ['local-logs'],
      goal: {
        outcome: 'Produce a scannable daily summary of recurring errors.',
        success_metric: 'Digest covers every error file from the past 24 hours.',
        process_reviewed_against_goal: true,
      },
      process: {
        steps: [
          { id: 'collect', description: 'Read local log files modified in the last 24 hours.', kind: 'deterministic_script', side_effect: 'none' },
          { id: 'write-digest', description: 'Write summary to local triage file.', kind: 'llm_judgment', side_effect: 'local_write', destination: 'local-digest' },
        ],
      },
      tacit_knowledge: {
        done_criteria: {
          destination: 'local-digest',
          read_method: 'Read back local triage file and verify headings plus run-log entry.',
          expected: 'Triage digest exists with current date heading and error summary.',
          delivery_confirmation: 'Run-log records bytes written and file digest.',
        },
      },
      trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'trusted' },
      data_and_feedback: { run_log: '~/.local/state/gskills/run-logs/proof-isolated-skill/runs.jsonl' },
      graduation: { current_stage: 1 },
      examples: [
        { name: 'normal-day', kind: 'normal', input: 'Three error entries from app@example.com.', expected_outcome: 'Writes one digest.' },
      ],
    };
    fs.writeFileSync(specFile, JSON.stringify(spec, null, 2));
    const scaf = await scaffoldSkill(specFile, { out: poisonWork });
    expect(scaf.ok).toBe(true);
    // Also test a PATH directory outside poisonWork containing a symlink pointing to poisonWork/node
    const symlinkBinDir = mkTmp('hp-sym-bin-');
    fs.symlinkSync(poisonNode, path.join(symlinkBinDir, 'node'));
    const prevPath = process.env.PATH;
    process.env.PATH = poisonWork + path.delimiter + symlinkBinDir + path.delimiter + (prevPath || '');
    let vRes;
    try {
      vRes = verifyAutomateWorkflow(poisonWork, REPO_ROOT, { skillDir: scaf.skill_dir, specPath: specFile });
    } finally {
      process.env.PATH = prevPath;
    }
    expect(vRes.ok, vRes.reason || '').toBe(true);
    expect(vRes.verdict).toBe('validated');

    // 2. writeProofOutputs refuses overwriting unrelated traces/, receipt.json, matrix.md, generic v1 JSON, or non-proof HTML
    const unrelatedOut = mkTmp('hp-unrelated-out-');
    const userTrace = path.join(unrelatedOut, 'traces', 'keep-me.txt');
    fs.mkdirSync(path.dirname(userTrace), { recursive: true });
    fs.writeFileSync(userTrace, 'important user file\n');
    const sampleReceipt = {
      schema_version: 1,
      commit: 'abc1234',
      date: '2026-12-09',
      tier: 'offline',
      scenario: 'offline',
      host: 'test',
      spend: { actual_usd: 0, estimated_usd: 0, unknown_usd: 0 },
      rows: [sanitizeReceiptRow({ harness: 'claude-code', cli_version: '2.1.337', tier: 'offline', scenario: 'offline', status: 'pass' })],
    };
    expect(() =>
      writeProofOutputs(unrelatedOut, sampleReceipt, { rawTraces: [] }),
    ).toThrow(/receipt\.json marker/);
    expect(fs.readFileSync(userTrace, 'utf8')).toBe('important user file\n');

    // Generic { schema_version: 1, rows: [] } without harness-proof fields is also refused
    fs.writeFileSync(path.join(unrelatedOut, 'receipt.json'), JSON.stringify({ schema_version: 1, rows: [] }));
    expect(() =>
      writeProofOutputs(unrelatedOut, sampleReceipt, { rawTraces: [] }),
    ).toThrow(/receipt\.json marker/);
    expect(fs.readFileSync(userTrace, 'utf8')).toBe('important user file\n');

    // Unrelated matrix.md without traces/ is also refused
    const matrixOnlyOut = mkTmp('hp-matrix-only-');
    fs.writeFileSync(path.join(matrixOnlyOut, 'matrix.md'), '# My notes\n');
    expect(() =>
      writeProofOutputs(matrixOnlyOut, sampleReceipt, { rawTraces: [] }),
    ).toThrow(/receipt\.json marker/);
    expect(fs.readFileSync(path.join(matrixOnlyOut, 'matrix.md'), 'utf8')).toBe('# My notes\n');

    // Unrelated HTML file is refused
    const freshOut = mkTmp('hp-fresh-html-');
    const unrelatedHtml = path.join(freshOut, 'other.html');
    fs.writeFileSync(unrelatedHtml, '<html><title>User Page</title></html>');
    expect(() =>
      writeProofOutputs(path.join(freshOut, 'out'), sampleReceipt, { htmlPath: unrelatedHtml, rawTraces: [] }),
    ).toThrow(/non-harness-proof HTML/);
    expect(fs.readFileSync(unrelatedHtml, 'utf8')).toContain('User Page');

    // Once a valid harness-proof receipt.json marker exists, writeProofOutputs cleanly replaces traces/
    fs.writeFileSync(path.join(unrelatedOut, 'receipt.json'), JSON.stringify(sampleReceipt, null, 2));
    const written = writeProofOutputs(unrelatedOut, sampleReceipt, { rawTraces: [{ name: 't1.log', content: 'ok\n' }] });
    expect(fs.existsSync(userTrace)).toBe(false);
    expect(fs.existsSync(path.join(unrelatedOut, 'traces', 't1.log'))).toBe(true);
    expect(written.receiptPath).toBe(path.join(unrelatedOut, 'receipt.json'));

    // Re-rendering over 0600 proof outputs preserves existing file modes and leaves no temp/backup artifacts
    const modeHtml = path.join(unrelatedOut, 'proof.html');
    writeProofOutputs(unrelatedOut, sampleReceipt, { htmlPath: modeHtml, rawTraces: [{ name: 't1.log', content: 'v1\n' }] });
    fs.chmodSync(path.join(unrelatedOut, 'receipt.json'), 0o600);
    fs.chmodSync(path.join(unrelatedOut, 'matrix.md'), 0o600);
    fs.chmodSync(modeHtml, 0o600);
    fs.chmodSync(path.join(unrelatedOut, 'traces', 't1.log'), 0o600);
    writeProofOutputs(unrelatedOut, sampleReceipt, { htmlPath: modeHtml, rawTraces: [{ name: 't1.log', content: 'v2\n' }] });
    expect(fs.statSync(path.join(unrelatedOut, 'receipt.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(unrelatedOut, 'matrix.md')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(modeHtml).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(unrelatedOut, 'traces', 't1.log')).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(unrelatedOut, 'traces', 't1.log'), 'utf8')).toBe('v2\n');
    expect(fs.readdirSync(unrelatedOut).filter((n) => n.includes('.tmp-') || n.includes('.bak-'))).toEqual([]);

    // 3. formatRunSummary prints Raw diagnostics path when rawDir is kept (--keep-raw)
    const summaryWithRaw = formatRunSummary({
      outDir: '/out',
      receiptPath: '/out/receipt.json',
      matrixPath: '/out/matrix.md',
      htmlPath: '/out/proof.html',
      rawDir: '/tmp/gskills-proof-raw-1234',
      receipt: { rows: [] },
    });
    expect(summaryWithRaw).toContain('Raw diagnostics:  /tmp/gskills-proof-raw-1234');
    const summaryWithoutRaw = formatRunSummary({
      outDir: '/out',
      receiptPath: '/out/receipt.json',
      matrixPath: '/out/matrix.md',
      htmlPath: null,
      rawDir: null,
      receipt: { rows: [] },
    });
    expect(summaryWithoutRaw).not.toContain('Raw diagnostics:');
  });

  test('CLI parses --claude-mode, --muse-mode, and --muse-settings-smoke and verifyCleanUninstall flags leftover Muse hooks', () => {
    const opts = parseArgs([
      '--offline',
      '--harness', 'claude-code,muse',
      '--claude-mode', 'resolver-only',
      '--muse-mode', 'resolver-only',
      '--muse-settings-smoke',
    ]);
    expect(opts.claudeMode).toBe('resolver-only');
    expect(opts.museMode).toBe('resolver-only');
    expect(opts.museSettingsSmoke).toBe(true);
    expect(() => parseArgs(['--claude-mode', 'bogus'])).toThrow(/Invalid --claude-mode/);
    expect(() => parseArgs(['--muse-mode', 'bogus'])).toThrow(/Invalid --muse-mode/);

    const sb = mkTmp('hp-muse-clean-');
    fs.mkdirSync(path.join(sb, '.config', 'muse'), { recursive: true });
    fs.writeFileSync(
      path.join(sb, '.config', 'muse', 'settings.json'),
      JSON.stringify({ schema_version: 1, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'bun gskills-hook.mjs session-start --harness muse', timeout: 10 }] }] } }),
      'utf8',
    );
    const dirty = verifyCleanUninstall(sb, 'muse');
    expect(dirty.ok).toBe(false);
    expect(dirty.issues.some((x) => x.includes('muse settings.json still references gskills-hook'))).toBe(true);

    fs.writeFileSync(path.join(sb, '.config', 'muse', 'settings.json'), JSON.stringify({ schema_version: 1, hooks: {} }), 'utf8');
    expect(verifyCleanUninstall(sb, 'muse').ok).toBe(true);
  });
});
