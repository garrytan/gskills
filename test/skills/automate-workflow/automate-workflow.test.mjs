import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintSkillFolder } from '../../../lib/install/mine-lint.mjs';
import { copyLib } from '../../../lib/install/shared.mjs';
import { brainMode } from '../../../tools/check/rules/brain-modes.mjs';
import {
  claimActionAtomic,
  initSpec,
  parseCronMinInterval,
  runCli,
  runConditionWatcher,
  scaffoldSkill,
  updateClaimStateAtomic,
  validateSkill,
  validateSpec,
  writeSanitizedTrace,
} from '../../../skills/automate-workflow/scripts/automate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'automate-workflow');
const CLI_PATH = path.join(SKILL_DIR, 'scripts', 'automate.mjs');

const tmpDirs = [];
function makeTmp(prefix = 'aw-test-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterAll(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function lightSpec(overrides = {}) {
  return {
    schema_version: 1,
    name: 'weekly-notes-digest',
    description: 'Summarize local project notes every Friday into one concise markdown digest for owner review.',
    triggers: ['summarize my weekly project notes'],
    workflow_kind: 'digest_or_alert',
    risk_tier: 'light',
    data_sensitivity: 'public',
    apps: ['local-markdown'],
    goal: {
      outcome: 'Produce a scannable weekly summary of decisions and open items.',
      success_metric: 'Digest covers every changed note from the past 7 days.',
      process_reviewed_against_goal: true,
    },
    process: {
      steps: [
        { id: 'collect', description: 'Read markdown files modified in the last 7 days.', kind: 'deterministic_script', side_effect: 'none' },
        { id: 'write-digest', description: 'Write summary to local digest file.', kind: 'llm_judgment', side_effect: 'local_write', destination: 'local-digest' },
      ],
    },
    tacit_knowledge: {
      done_criteria: {
        destination: 'local-digest',
        read_method: 'Read back local digest file and verify headings plus run-log entry.',
        expected: 'Digest exists with current week heading and source list.',
        delivery_confirmation: 'Run-log records bytes written and file digest.',
      },
    },
    trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'trusted' },
    data_and_feedback: { run_log: '~/.local/state/gskills/run-logs/weekly-notes-digest/runs.jsonl' },
    graduation: { current_stage: 1 },
    examples: [
      { name: 'standard-week', kind: 'normal', input: 'Three notes from team@example.com.', expected_outcome: 'Writes one digest.' },
    ],
    ...overrides,
  };
}

function fullSpec(overrides = {}) {
  return {
    schema_version: 1,
    name: 'intake-triage-drafts',
    description: 'Extract incoming client intake requests, check CRM conflicts, and prepare owner-reviewed response drafts.',
    triggers: ['triage new client intake requests', 'draft intake follow-ups'],
    workflow_kind: 'action',
    risk_tier: 'full',
    data_sensitivity: 'private_owner',
    apps: ['mail-inbox', 'crm-tracker'],
    goal: {
      outcome: 'Respond to qualified intake requests within one business day with zero duplicate replies.',
      success_metric: 'Every qualified inquiry has one matched CRM entry and reviewed draft.',
      process_reviewed_against_goal: true,
    },
    process: {
      steps: [
        {
          id: 'read-inbound',
          description: 'Extract sender domain, requested slot, and inquiry ID without side-effect tools.',
          kind: 'isolated_reader',
          side_effect: 'none',
          isolated_reader: true,
          zero_side_effect_tools: true,
          allowed_side_effect_tools: [],
        },
        { id: 'check-crm', description: 'Join inquiry_id against crm-tracker and check conflicts.', kind: 'deterministic_script', side_effect: 'none' },
        { id: 'owner-review', description: 'Present conflict summary and reply draft for owner approval.', kind: 'human_gate', side_effect: 'none' },
        {
          id: 'stage-reply',
          description: 'Write verified reply draft for owner approval and send handoff.',
          kind: 'deterministic_script',
          side_effect: 'send',
          enforcement: 'draft_only_artifact',
          destination: 'crm-tracker',
        },
      ],
    },
    tacit_knowledge: {
      decision_rules: ['Escalate inquiries missing budget or timeline.'],
      source_of_truth: 'crm-tracker overrides inbound email text when dates disagree.',
      done_criteria: {
        destination: 'crm-tracker',
        read_method: 'Query crm-tracker by inquiry_id and confirm draft hash.',
        expected: 'CRM status equals draft_ready with matching artifact hash.',
      },
      escalation_boundaries: ['Unknown sender domain or conflicting CRM status.'],
    },
    idempotency: {
      strategy: 'claim_before_act',
      atomic_lock: 'wx',
      key_template: 'intake-triage-drafts:{inquiry_id}:{message_id}',
      state_store: '~/.local/state/gskills/claims/intake-triage-drafts',
      pending_states: ['pending', 'awaiting_info', 'unknown_outcome', 'verified_done'],
      reconcile_unknown_outcome: true,
    },
    trigger: {
      kind: 'condition_watcher',
      harness: 'claude-code',
      payload_trust: 'untrusted',
      concurrency: 'single_flight',
      precheck_script: '<slug>/scripts/precheck.mjs',
      on_observation_error: 'alert',
    },
    data_and_feedback: {
      entity_id: 'inquiry_id',
      run_log: '~/.local/state/gskills/run-logs/intake-triage-drafts/runs.jsonl',
      feedback_channel: 'run-log + owner draft edits',
      auto_apply_rule_changes: false,
    },
    graduation: { current_stage: 2 },
    examples: [
      { name: 'valid-intake', kind: 'normal', input: 'Email from client@example.com (555-0142) for INQ-104.', expected_outcome: 'One draft created and CRM marked draft_ready.' },
      { name: 'duplicate-conflict', kind: 'failure_or_edge', input: 'Redelivered webhook for INQ-104 after slot taken.', expected_outcome: 'Atomic wx claim skips duplicate; conflict escalated.' },
    ],
    ...overrides,
  };
}

describe('automate-workflow CLI & validator', () => {
  test('Light-tier happy path: init template rejected until populated, then scaffolds and passes validate-skill + lintSkillFolder', async () => {
    const dir = makeTmp('aw-light-');
    const specFile = path.join(dir, 'light.spec.json');
    const initRes = await initSpec(specFile, { name: 'weekly-notes-digest', tier: 'light' });
    expect(initRes.ok).toBe(true);
    expect(initRes.template_status).toBe('incomplete_template');

    // Unpopulated template MUST fail validate-spec
    const rawTpl = JSON.parse(fs.readFileSync(specFile, 'utf8'));
    const unpopRes = await validateSpec(rawTpl);
    expect(unpopRes.ok).toBe(false);
    expect(unpopRes.errors.some((e) => e.code === 'AW_TEMPLATE_INCOMPLETE')).toBe(true);

    // Populated light spec passes cleanly without Full-tier fields
    fs.writeFileSync(specFile, JSON.stringify(lightSpec(), null, 2));
    const valRes = await validateSpec(lightSpec());
    expect(valRes.ok).toBe(true);
    expect(valRes.effective_tier).toBe('light');

    const outParent = path.join(dir, 'staging');
    const scafRes = await scaffoldSkill(specFile, { out: outParent });
    expect(scafRes.ok).toBe(true);
    expect(scafRes.precheck_stub_generated).toBe(false);
    expect(scafRes.canonical_lint).toBe('in-repo');

    const skillRes = await validateSkill(scafRes.skill_dir);
    expect(skillRes.ok).toBe(true);
    expect(skillRes.errors).toEqual([]);
    const lint = lintSkillFolder(scafRes.skill_dir);
    expect(lint.errors).toBe(0);
  });

  test('Full-tier happy path: staging passes with allowUnimplementedStub, precheck stub exits 1 until implemented, then passes validate-skill + lintSkillFolder', async () => {
    const dir = makeTmp('aw-full-');
    const specFile = path.join(dir, 'full.spec.json');
    fs.writeFileSync(specFile, JSON.stringify(fullSpec(), null, 2));

    const outParent = path.join(dir, 'staging');
    const scafRes = await scaffoldSkill(specFile, { out: outParent });
    expect(scafRes.ok).toBe(true);
    expect(scafRes.precheck_stub_generated).toBe(true);
    expect(scafRes.warnings.some((w) => w.code === 'AW_WARN_PRECHECK_STUB')).toBe(true);

    // Generated precheck stub throws AW_PRECHECK_UNIMPLEMENTED and exits 1
    const precheckFile = path.join(scafRes.skill_dir, 'scripts', 'precheck.mjs');
    expect(fs.existsSync(precheckFile)).toBe(true);
    const stubRun = spawnSync(process.execPath, [precheckFile], { encoding: 'utf8' });
    expect(stubRun.status).toBe(1);
    expect(stubRun.stderr).toContain('AW_PRECHECK_UNIMPLEMENTED');

    // Regular validate-skill MUST reject the unimplemented stub
    const beforeImpl = await validateSkill(scafRes.skill_dir);
    expect(beforeImpl.ok).toBe(false);
    expect(beforeImpl.errors.some((e) => e.code === 'AW_PRECHECK_UNIMPLEMENTED')).toBe(true);

    // Implement real fail-closed precheck and verify validate-skill + mine-lint exit 0
    fs.writeFileSync(
      precheckFile,
      [
        'export async function checkSource() { return { fire: false }; }',
        'try { const r = await checkSource(); console.log(JSON.stringify(r)); }',
        'catch (e) { console.error(JSON.stringify({ on_observation_error: "alert", error: String(e) })); process.exit(1); }',
        '',
      ].join('\n'),
    );
    const afterImpl = await validateSkill(scafRes.skill_dir);
    expect(afterImpl.ok).toBe(true);
    expect(afterImpl.errors).toEqual([]);
    expect(lintSkillFolder(scafRes.skill_dir).errors).toBe(0);
    // Verify private_owner generated audience: owner
    expect(fs.readFileSync(path.join(scafRes.skill_dir, 'SKILL.md'), 'utf8')).toContain('audience: owner');
  });

  test('Item 1: real installed copy OUTSIDE repo checkout (with lib/install/ stripped + space in path) never crashes and reports canonical_lint: "unavailable" without gskills CLI', () => {
    const extRoot = makeTmp('aw-installed-');
    const spacedRoot = path.join(extRoot, 'my staging dir');
    const installedLib = path.join(spacedRoot, 'lib');
    const installedSkill = path.join(spacedRoot, 'skills', 'automate-workflow');
    fs.mkdirSync(path.dirname(installedSkill), { recursive: true });

    // Mirror exact installer copyLib() behavior (strips lib/install/!)
    copyLib(REPO, installedLib);
    expect(fs.existsSync(path.join(installedLib, 'install'))).toBe(false);
    expect(fs.existsSync(path.join(installedLib, 'content-policy.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(installedLib, 'privacy-check.mjs'))).toBe(true);
    fs.cpSync(SKILL_DIR, installedSkill, { recursive: true });

    const installedCli = path.join(installedSkill, 'scripts', 'automate.mjs');
    const workDir = path.join(spacedRoot, 'workspace');
    fs.mkdirSync(workDir, { recursive: true });
    const specFile = path.join(workDir, 'notes.spec.json');
    fs.writeFileSync(specFile, JSON.stringify(lightSpec(), null, 2));

    // Empty PATH (no gskills CLI) -> portable fallback with explicit canonical_lint: "unavailable"
    const cleanEnv = { HOME: extRoot, TMPDIR: os.tmpdir(), PATH: path.dirname(process.execPath) };
    const scaf = spawnSync(process.execPath, [installedCli, 'scaffold-skill', specFile, '--out', workDir, '--json'], {
      cwd: workDir,
      env: cleanEnv,
      encoding: 'utf8',
    });
    expect(scaf.status, scaf.stderr + scaf.stdout).toBe(0);
    const scafJson = JSON.parse(scaf.stdout);
    expect(scafJson.ok).toBe(true);
    expect(scafJson.canonical_lint).toBe('unavailable');

    const val = spawnSync(process.execPath, [installedCli, 'validate-skill', scafJson.skill_dir, '--json'], {
      cwd: workDir,
      env: cleanEnv,
      encoding: 'utf8',
    });
    expect(val.status, val.stderr + val.stdout).toBe(0);
    const valJson = JSON.parse(val.stdout);
    expect(valJson.ok).toBe(true);
    expect(valJson.canonical_lint).toBe('unavailable');
    expect(valJson.warnings.some((w) => w.code === 'AW_CANONICAL_LINT_UNAVAILABLE')).toBe(true);

    // With gskills CLI on PATH -> invokes gskills mine lint <dir> --json -> canonical_lint: "cli"
    const binDir = path.join(spacedRoot, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const gskillsShim = path.join(binDir, 'gskills');
    fs.writeFileSync(
      gskillsShim,
      '#!/bin/sh\nexec "' + path.join(REPO, 'bin', 'gskills') + '" "$@"\n',
      { mode: 0o755 },
    );
    const cliEnv = {
      HOME: extRoot,
      TMPDIR: os.tmpdir(),
      PATH: binDir + path.delimiter + path.dirname(process.execPath) + path.delimiter + '/usr/bin:/bin',
    };
    const valCli = spawnSync(process.execPath, [installedCli, 'validate-skill', scafJson.skill_dir, '--json'], {
      cwd: workDir,
      env: cliEnv,
      encoding: 'utf8',
    });
    expect(valCli.status, valCli.stderr + valCli.stdout).toBe(0);
    const valCliJson = JSON.parse(valCli.stdout);
    expect(valCliJson.ok).toBe(true);
    expect(valCliJson.canonical_lint).toBe('cli');
  });

  test('Item 3: crash-recoverable --force swap rolls back cleanly on fault and refuses silent clobber when recovery marker or orphaned backup exists', async () => {
    const dir = makeTmp('aw-swap-');
    const specFile = path.join(dir, 'light.spec.json');
    fs.writeFileSync(specFile, JSON.stringify(lightSpec(), null, 2));
    const outParent = path.join(dir, 'out');

    const first = await scaffoldSkill(specFile, { out: outParent });
    expect(first.ok).toBe(true);
    const markerNote = path.join(first.skill_dir, 'custom-user-note.txt');
    fs.writeFileSync(markerNote, 'keep-my-bytes');

    // Without --force -> AW_TARGET_EXISTS
    const blocked = await scaffoldSkill(specFile, { out: outParent });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe('AW_TARGET_EXISTS');

    // Injected publish failure -> clean automatic rollback preserving user bytes
    const rolledBack = await scaffoldSkill(specFile, { out: outParent, force: true, _faultInject: 'before_publish' });
    expect(rolledBack.ok).toBe(false);
    expect(rolledBack.side_effects).toBe('none');
    expect(fs.readFileSync(markerNote, 'utf8')).toBe('keep-my-bytes');
    expect(fs.existsSync(path.join(outParent, '.aw-swap-weekly-notes-digest.json'))).toBe(false);

    // Simulated hard crash leaving .aw-swap-<slug>.json -> subsequent run refuses clobber with AW_RECOVERY_REQUIRED
    const crashed = await scaffoldSkill(specFile, { out: outParent, force: true, _faultInject: 'crash_leaving_marker' });
    expect(crashed.ok).toBe(false);
    expect(crashed.side_effects).toBe('partial');
    expect(crashed.backup_path).toBeTruthy();
    expect(fs.existsSync(path.join(outParent, '.aw-swap-weekly-notes-digest.json'))).toBe(true);

    const refusedAfterCrash = await scaffoldSkill(specFile, { out: outParent, force: true });
    expect(refusedAfterCrash.ok).toBe(false);
    expect(refusedAfterCrash.code).toBe('AW_RECOVERY_REQUIRED');
    expect(refusedAfterCrash.errors[0].fix).toContain('mv ');

    // Remove marker while target is still missing and backup remains -> orphaned backup ALSO triggers AW_RECOVERY_REQUIRED
    fs.rmSync(path.join(outParent, '.aw-swap-weekly-notes-digest.json'));
    const refusedOrphan = await scaffoldSkill(specFile, { out: outParent, force: true });
    expect(refusedOrphan.ok).toBe(false);
    expect(refusedOrphan.code).toBe('AW_RECOVERY_REQUIRED');
  });

  test('Item 4: workflow_kind distinguishes action vs digest_or_alert done_criteria', async () => {
    const badAction = await validateSpec(
      lightSpec({
        workflow_kind: 'action',
        tacit_knowledge: {
          done_criteria: { destination: 'email', read_method: 'email sent', expected: 'sent' },
        },
      }),
    );
    expect(badAction.ok).toBe(false);
    expect(badAction.errors.some((e) => e.code === 'AW_DONE_CRITERIA_INVALID')).toBe(true);

    const unverifiedDigest = await validateSpec(
      lightSpec({
        workflow_kind: 'digest_or_alert',
        tacit_knowledge: {
          done_criteria: { destination: 'slack', read_method: 'message sent', expected: 'posted' },
        },
      }),
    );
    expect(unverifiedDigest.ok).toBe(false);
    expect(unverifiedDigest.errors.some((e) => e.code === 'AW_DONE_CRITERIA_INVALID')).toBe(true);

    const verifiedDigest = await validateSpec(
      lightSpec({
        workflow_kind: 'digest_or_alert',
        tacit_knowledge: {
          done_criteria: {
            destination: 'slack',
            read_method: 'Verify Slack message_id and append delivery receipt to run_log.',
            expected: 'Delivery receipt logged with channel ts.',
            delivery_confirmation: 'Slack post ts recorded in run-log JSONL.',
          },
        },
      }),
    );
    expect(verifiedDigest.ok).toBe(true);
  });

  test('Item 5 & 6: Decision F1 Stage 1/2/3 caps, policy actions, guard harness honesty, and untrusted reader isolation', async () => {
    // Stage 3 forbidden for external send/delete/publish (Decision F1)
    const stage3Send = await validateSpec(fullSpec({ graduation: { current_stage: 3, cost_or_turn_cap: 5 } }));
    expect(stage3Send.ok).toBe(false);
    expect(stage3Send.errors.some((e) => e.code === 'AW_STAGE3_EXTERNAL_FORBIDDEN')).toBe(true);

    // Stage 3 allowed for read-only / local-write ONLY when cost_or_turn_cap > 0
    const roStage3NoCap = await validateSpec(
      lightSpec({
        risk_tier: 'full',
        graduation: { current_stage: 3 },
        data_and_feedback: {
          run_log: '~/.local/state/gskills/run-logs/weekly-notes-digest/runs.jsonl',
          feedback_channel: 'run-log review',
        },
        examples: [
          { name: 'ok', kind: 'normal', input: 'A', expected_outcome: 'B' },
          { name: 'edge', kind: 'failure_or_edge', input: 'C', expected_outcome: 'D' },
        ],
      }),
    );
    expect(roStage3NoCap.ok).toBe(false);
    expect(roStage3NoCap.errors.some((e) => e.code === 'AW_STAGE3_MISSING_CAP')).toBe(true);

    const roStage3WithCap = await validateSpec(
      lightSpec({
        risk_tier: 'full',
        graduation: { current_stage: 3, cost_or_turn_cap: 15 },
        data_and_feedback: {
          run_log: '~/.local/state/gskills/run-logs/weekly-notes-digest/runs.jsonl',
          feedback_channel: 'run-log review',
        },
        examples: [
          { name: 'ok', kind: 'normal', input: 'A', expected_outcome: 'B' },
          { name: 'edge', kind: 'failure_or_edge', input: 'C', expected_outcome: 'D' },
        ],
      }),
    );
    expect(roStage3WithCap.ok).toBe(true);

    // guard_mcp_tool rejected on OpenClaw / cloud / os-cron
    const guardOpenclaw = await validateSpec(
      fullSpec({
        trigger: { ...fullSpec().trigger, harness: 'openclaw', kind: 'manual' },
        process: {
          steps: fullSpec().process.steps.map((s) =>
            s.side_effect === 'send' ? { ...s, enforcement: 'guard_mcp_tool' } : s,
          ),
        },
      }),
    );
    expect(guardOpenclaw.ok).toBe(false);
    expect(guardOpenclaw.errors.some((e) => e.code === 'AW_GUARD_UNSUPPORTED_HARNESS')).toBe(true);

    // Untrusted payload without isolated zero-side-effect reader -> AW_UNTRUSTED_PAYLOAD
    const noReader = await validateSpec(
      fullSpec({
        process: {
          steps: fullSpec().process.steps.map((s) =>
            s.id === 'read-inbound' ? { ...s, kind: 'llm_judgment', isolated_reader: false, zero_side_effect_tools: false, allowed_side_effect_tools: ['send_email'] } : s,
          ),
        },
      }),
    );
    expect(noReader.ok).toBe(false);
    expect(noReader.errors.some((e) => e.code === 'AW_UNTRUSTED_PAYLOAD')).toBe(true);

    // Policy-restricted action (pay invoice) rejected unless draft_only_artifact
    const paySpec = await validateSpec(
      fullSpec({
        process: {
          steps: fullSpec().process.steps.map((s) =>
            s.id === 'stage-reply'
              ? { ...s, description: 'Pay the vendor invoice directly via API.', enforcement: 'harness_approval' }
              : s,
          ),
        },
      }),
    );
    expect(paySpec.ok).toBe(false);
    expect(paySpec.errors.some((e) => e.code === 'AW_POLICY_ACTION')).toBe(true);
  });

  test('Item 7: atomic wx claim-before-act prevents concurrent duplicates on a fake sink and supports unknown_outcome reconciliation', async () => {
    const stateDir = makeTmp('aw-claims-');
    const sink = [];

    const deliver = async (entityId, eventId) => {
      const key = 'intake:' + entityId + ':' + eventId;
      const claim = claimActionAtomic(stateDir, key, { entity_id: entityId });
      if (!claim.claimed) return { skipped: true };
      sink.push({ entityId, eventId });
      updateClaimStateAtomic(claim.claim_path, 'verified_done', { sink_index: sink.length - 1 });
      return { skipped: false };
    };

    // 20 overlapping concurrent deliveries across 2 distinct entities -> exactly 2 sink writes, 0 duplicates
    const batch = [];
    for (let i = 0; i < 10; i++) {
      batch.push(deliver('INQ-101', 'EV-1'));
      batch.push(deliver('INQ-102', 'EV-2'));
    }
    const outcomes = await Promise.all(batch);
    expect(sink).toHaveLength(2);
    expect(outcomes.filter((o) => !o.skipped)).toHaveLength(2);
    expect(outcomes.filter((o) => o.skipped)).toHaveLength(18);

    // Simulate crash leaving unknown_outcome after destination write, then reconcile by reading sink
    const c3 = claimActionAtomic(stateDir, 'intake:INQ-103:EV-3', { entity_id: 'INQ-103' });
    expect(c3.claimed).toBe(true);
    sink.push({ entityId: 'INQ-103', eventId: 'EV-3' });
    updateClaimStateAtomic(c3.claim_path, 'unknown_outcome');

    const redelivery = claimActionAtomic(stateDir, 'intake:INQ-103:EV-3', { entity_id: 'INQ-103' });
    expect(redelivery.claimed).toBe(false);
    expect(redelivery.existing.state).toBe('unknown_outcome');
    // Reconcile against destination before retrying
    const alreadyInSink = sink.some((x) => x.entityId === 'INQ-103' && x.eventId === 'EV-3');
    expect(alreadyInSink).toBe(true);
    updateClaimStateAtomic(redelivery.claim_path, 'verified_done', { reconciled: true });
    expect(sink.filter((x) => x.entityId === 'INQ-103')).toHaveLength(1);
  });

  test('Item 7: Full-tier completeness, secret/PII redaction inside JSON keys & paths, and trace write fallback', async () => {
    // Missing entity_id, source_of_truth, feedback_channel, timestamp-only key
    const incomplete = await validateSpec(
      fullSpec({
        tacit_knowledge: { ...fullSpec().tacit_knowledge, source_of_truth: '' },
        data_and_feedback: { run_log: '~/.local/state/gskills/run-logs/x/runs.jsonl', auto_apply_rule_changes: true },
        idempotency: { ...fullSpec().idempotency, key_template: 'flow:{now}:{timestamp}' },
      }),
    );
    const codes = new Set(incomplete.errors.map((e) => e.code));
    expect(codes.has('AW_ENTITY_ID_REQUIRED')).toBe(true);
    expect(codes.has('AW_SOURCE_OF_TRUTH_REQUIRED')).toBe(true);
    expect(codes.has('AW_FEEDBACK_CHANNEL_REQUIRED')).toBe(true);
    expect(codes.has('AW_AUTO_APPLY_UNSAFE')).toBe(true);
    expect(codes.has('AW_IDEMPOTENCY_INVALID')).toBe(true);

    // Runtime-assembled secret & PII inside value AND JSON key -> zero leakage in JSON/stdout/stderr
    const fakeToken = ['sk', 'ant', 'live9876543210abcdefghijklm'].join('-');
    const fakeEmail = ['private', 'person'].join('.') + '@' + ['acme', 'corp'].join('') + '.org';
    const leakySpec = lightSpec({
      metadata_extra: { [fakeEmail]: fakeToken },
    });
    const dir = makeTmp('aw-secret-');
    const specFile = path.join(dir, 'spec.json');
    fs.writeFileSync(specFile, JSON.stringify(leakySpec, null, 2));

    const outLines = [];
    const errLines = [];
    const code = await runCli(['validate-spec', specFile, '--json'], {
      stdout: (s) => outLines.push(s),
      stderr: (s) => errLines.push(s),
    });
    expect(code).toBe(1);
    const combined = outLines.join('\n') + '\n' + errLines.join('\n');
    expect(combined).toContain('AW_SECRET_FOUND');
    expect(combined).toContain('[REDACTED_KEY]');
    expect(combined).not.toContain(fakeToken);
    expect(combined).not.toContain(fakeEmail);

    // Trace write failure falls back safely without leaking secrets
    const traceRes = writeSanitizedTrace(new Error('Boom with ' + fakeToken), null, {
      traceDir: path.join(dir, 'nonexistent-parent', 'missing-child'),
    });
    expect(traceRes.ok).toBe(false);
    expect(traceRes.fallback).toContain('AW_TRACE_FALLBACK');
    expect(traceRes.fallback).not.toContain(fakeToken);
  });

  test('Item 8 (Critical): fail-closed condition watchers & polling waste detection', async () => {
    // Missing or silent on_observation_error -> AW_WATCHER_FAIL_OPEN
    const silentWatcher = await validateSpec(
      fullSpec({ trigger: { ...fullSpec().trigger, on_observation_error: 'silent' } }),
    );
    expect(silentWatcher.ok).toBe(false);
    expect(silentWatcher.errors.some((e) => e.code === 'AW_WATCHER_FAIL_OPEN')).toBe(true);

    // runConditionWatcher helper fails closed (exitCode 1, on_observation_error: "alert") on throw
    const alerts = [];
    const idle = await runConditionWatcher(async () => ({ fire: false }));
    expect(idle).toMatchObject({ ok: true, exitCode: 0, fire: false });

    const broken = await runConditionWatcher(
      async () => { throw new Error('HTTP 401 token expired'); },
      { onAlert: (a) => alerts.push(a) },
    );
    expect(broken.ok).toBe(false);
    expect(broken.exitCode).toBe(1);
    expect(broken.on_observation_error).toBe('alert');
    expect(broken.fire).toBeUndefined();
    expect(alerts).toHaveLength(1);

    // validate-skill catches fail-open precheck script returning fire: false in catch block
    const dir = makeTmp('aw-failopen-');
    const specFile = path.join(dir, 'full.spec.json');
    fs.writeFileSync(specFile, JSON.stringify(fullSpec(), null, 2));
    const scaf = await scaffoldSkill(specFile, { out: dir });
    expect(scaf.ok).toBe(true);
    fs.writeFileSync(
      path.join(scaf.skill_dir, 'scripts', 'precheck.mjs'),
      'try { console.log(1); } catch (e) { console.log(JSON.stringify({ fire: false })); }\n',
    );
    const badWatcherSkill = await validateSkill(scaf.skill_dir);
    expect(badWatcherSkill.ok).toBe(false);
    expect(badWatcherSkill.errors.some((e) => e.code === 'AW_WATCHER_FAIL_OPEN')).toBe(true);

    // Polling waste check: 5-minute cron + llm_judgment without precheck -> AW_POLLING_WASTE
    expect(parseCronMinInterval('*/5 * * * *')).toBe(5);
    expect(parseCronMinInterval('7 * * * *')).toBe(60);
    expect(parseCronMinInterval('@daily')).toBe(1440);
    expect(parseCronMinInterval('bad-cron')).toBeNull();

    const wasteful = await validateSpec(
      lightSpec({
        trigger: { kind: 'schedule', harness: 'claude-code', payload_trust: 'trusted', schedule_expr: '*/5 * * * *' },
      }),
    );
    expect(wasteful.ok).toBe(false);
    expect(wasteful.errors.some((e) => e.code === 'AW_POLLING_WASTE')).toBe(true);
  });

  test('Waivers, spec mismatch, audience checks, symlink/FIFO refusal, and self-validation', async () => {
    // Non-advisory error waiver refused
    const badWaiver = await validateSpec(
      lightSpec({ waivers: [{ rule: 'AW_POLLING_WASTE', reason: 'trying to skip safety' }] }),
    );
    expect(badWaiver.ok).toBe(false);
    expect(badWaiver.errors.some((e) => e.code === 'AW_WAIVER_FORBIDDEN')).toBe(true);

    // Bundled spec mismatch & audience mismatch
    const dir = makeTmp('aw-mismatch-');
    const specA = path.join(dir, 'a.spec.json');
    const specB = path.join(dir, 'b.spec.json');
    fs.writeFileSync(specA, JSON.stringify(lightSpec(), null, 2));
    fs.writeFileSync(specB, JSON.stringify(lightSpec({ description: 'Different valid description text for mismatch testing here.' }), null, 2));
    const scaf = await scaffoldSkill(specA, { out: dir });
    expect(scaf.ok).toBe(true);
    const mis = await validateSkill(scaf.skill_dir, { specPath: specB });
    expect(mis.ok).toBe(false);
    expect(mis.errors.some((e) => e.code === 'AW_SPEC_MISMATCH')).toBe(true);

    // Symlink inside skill dir refused
    fs.symlinkSync('/etc/hosts', path.join(scaf.skill_dir, 'link.md'));
    const symRes = await validateSkill(scaf.skill_dir);
    expect(symRes.ok).toBe(false);
    expect(symRes.errors.some((e) => e.code === 'AW_PATH_UNSAFE')).toBe(true);
    fs.rmSync(path.join(scaf.skill_dir, 'link.md'));

    // FIFO / named pipe inside skill dir refused without blocking
    const fifoPath = path.join(scaf.skill_dir, 'pipe.txt');
    const mkfifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    if (mkfifo.status === 0) {
      const fifoRes = await validateSkill(scaf.skill_dir);
      expect(fifoRes.ok).toBe(false);
      expect(fifoRes.errors.some((e) => e.code === 'AW_PATH_UNSAFE')).toBe(true);
      fs.rmSync(fifoPath);
    }

    // Node.js CLI smoke check (in addition to Bun)
    const nodeRun = spawnSync('node', [CLI_PATH, 'validate-skill', SKILL_DIR, '--json'], { encoding: 'utf8' });
    expect(nodeRun.status, nodeRun.stderr + nodeRun.stdout).toBe(0);
    expect(JSON.parse(nodeRun.stdout).ok).toBe(true);

    // Regression: CLI invoked through a symlink executes instead of silently exiting 0
    const linkDir = makeTmp('aw-cli-link-');
    const cliLink = path.join(linkDir, 'automate-link.mjs');
    fs.symlinkSync(CLI_PATH, cliLink);
    const symCli = spawnSync('node', [cliLink, 'validate-spec', path.join(linkDir, 'missing.json'), '--json'], { encoding: 'utf8' });
    expect(symCli.status).toBe(3);
    expect(JSON.parse(symCli.stdout).ok).toBe(false);

    // Regression: generated precheck.mjs runs and fails closed under paths with spaces AND via symlink
    const spaceRoot = path.join(makeTmp('aw-precheck-space-'), 'My Projects Dir');
    fs.mkdirSync(spaceRoot, { recursive: true });
    const watchSpecFile = path.join(spaceRoot, 'watch.spec.json');
    fs.writeFileSync(watchSpecFile, JSON.stringify(fullSpec({
      trigger: {
        kind: 'condition_watcher',
        harness: 'openclaw',
        payload_trust: 'untrusted',
        concurrency: 'single_flight',
        on_observation_error: 'alert',
        precheck_script: 'scripts/precheck.mjs',
      },
    }), null, 2));
    const watchScaf = await scaffoldSkill(watchSpecFile, { out: spaceRoot });
    expect(watchScaf.ok).toBe(true);
    const spacePrecheck = path.join(watchScaf.skill_dir, 'scripts', 'precheck.mjs');
    const spaceRun = spawnSync('node', [spacePrecheck], { encoding: 'utf8' });
    expect(spaceRun.status).toBe(1);
    expect(spaceRun.stderr).toContain('AW_PRECHECK_UNIMPLEMENTED');
    const symPrecheck = path.join(linkDir, 'precheck-link.mjs');
    fs.symlinkSync(spacePrecheck, symPrecheck);
    const symPrecheckRun = spawnSync('node', [symPrecheck], { encoding: 'utf8' });
    expect(symPrecheckRun.status).toBe(1);
    expect(symPrecheckRun.stderr).toContain('AW_PRECHECK_UNIMPLEMENTED');

    // Regression: malformed optional spec.idempotency on non-external Full tier is rejected by validateSpec
    const badOptionalIdem = await validateSpec(lightSpec({
      risk_tier: 'full',
      trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'untrusted' },
      process: {
        steps: [
          { id: 'read-untrusted', description: 'Extract safe JSON from untrusted input.', kind: 'isolated_reader', side_effect: 'none', zero_side_effect_tools: true },
          { id: 'write-local', description: 'Write local note.', kind: 'llm_judgment', side_effect: 'local_write', destination: 'local-digest' },
        ],
      },
      tacit_knowledge: {
        decision_rules: ['Skip empty notes.'],
        escalation_boundaries: ['Ask owner on malformed input.'],
        done_criteria: {
          destination: 'local-digest',
          read_method: 'Read back local digest file and verify headings plus run-log entry.',
          expected: 'Digest exists with current week heading.',
          delivery_confirmation: 'Run-log records bytes written.',
        },
      },
      data_and_feedback: {
        run_log: '~/.local/state/gskills/run-logs/weekly-notes-digest/runs.jsonl',
        feedback_channel: 'local-review',
      },
      examples: [
        { name: 'ok-case', kind: 'normal', input: 'Note from team@example.com', expected_outcome: 'Writes digest.' },
        { name: 'bad-case', kind: 'failure_or_edge', input: 'Malformed note', expected_outcome: 'Escalates.' },
      ],
      idempotency: { strategy: 'claim_before_act', key_template: '{item_id}', state_store: '~/.local/state/x', pending_states: 'pending', reconcile_unknown_outcome: true },
    }));
    expect(badOptionalIdem.ok).toBe(false);
    expect(badOptionalIdem.errors.some((e) => e.code === 'AW_IDEMPOTENCY_INVALID')).toBe(true);

    // Self-validation of skills/automate-workflow itself + brainMode === "none"
    const selfVal = await validateSkill(SKILL_DIR);
    expect(selfVal.ok).toBe(true);
    expect(selfVal.errors).toEqual([]);
    expect(lintSkillFolder(SKILL_DIR).errors).toBe(0);

    const walkFiles = (d) =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(d, e.name);
        return e.isDirectory() ? walkFiles(p) : [p];
      });
    for (const f of walkFiles(SKILL_DIR)) {
      expect(brainMode(fs.readFileSync(f, 'utf8')), f).toBe('none');
    }
  });

  test('Item 11: standalone (63) and full-catalog (127) discovery via resolveSkills hits >=80% positive activation and 0 neighbor hijack', async () => {
    const resolverMod = await import(path.join(REPO, 'lib', 'core', 'resolver.js'));
    const { buildSkillIndex, catalogStatus, resolveSkills } = resolverMod;

    const root = makeTmp('aw-discover-');
    const standaloneDir = path.join(root, 'standalone');
    const fullDir = path.join(root, 'full');
    fs.mkdirSync(standaloneDir, { recursive: true });
    fs.mkdirSync(fullDir, { recursive: true });
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    for (const name of Object.keys(modes)) {
      fs.cpSync(path.join(REPO, 'skills', name), path.join(fullDir, name), { recursive: true });
      if (modes[name].brain_mode === 'none') {
        fs.cpSync(path.join(REPO, 'skills', name), path.join(standaloneDir, name), { recursive: true });
      }
    }

    const stateRoot = path.join(root, 'state');
    fs.mkdirSync(stateRoot, { recursive: true });
    const runtime = {
      hostId: 'gskills',
      hostVersion: '1.0.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: {
        stateRoot,
        configFile: path.join(stateRoot, 'config.json'),
        claudeUserSettings: path.join(root, '.claude', 'settings.json'),
        claudeManagedSettings: [],
        claudeUserSkillsDir: path.join(root, '.claude', 'skills'),
        codexHooksFile: path.join(root, '.codex', 'hooks.json'),
        codexConfigFile: path.join(root, '.codex', 'config.toml'),
        codexManagedHooks: [],
      },
    };
    await buildSkillIndex({ catalog: 'standalone-test', harness: 'codex', dirs: [standaloneDir] }, { runtime });
    await buildSkillIndex({ catalog: 'full-test', harness: 'codex', dirs: [fullDir] }, { runtime });
    expect((await catalogStatus('standalone-test', { runtime })).receipt.skill_count).toBe(63);
    expect((await catalogStatus('full-test', { runtime })).receipt.skill_count).toBe(127);

    const evalLines = fs
      .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('//'))
      .map((l) => JSON.parse(l));

    const positives = evalLines.filter((r) => r.expected_skill === 'automate-workflow');
    const standaloneNeighbors = evalLines.filter((r) => ['browser-use', 'cron-script-first', 'skill-promise-audit'].includes(r.expected_skill));
    const allNeighbors = evalLines.filter((r) => ['cronify', 'browser-use', 'idea-miner', 'cron-script-first', 'skill-promise-audit', 'brain-plan'].includes(r.expected_skill));
    const nulls = evalLines.filter((r) => r.expected_skill === null);

    // Standalone (63 skills)
    let standaloneHits = 0;
    for (const row of positives) {
      const { output } = await resolveSkills(
        { message: row.intent, harness: 'codex' },
        { runtime, catalogs: ['standalone-test'], router: false },
      );
      if ((output.suggestions ?? []).map((s) => s.id).includes('automate-workflow')) standaloneHits++;
    }
    expect(standaloneHits / positives.length).toBeGreaterThanOrEqual(0.8);
    for (const row of standaloneNeighbors) {
      const { output } = await resolveSkills(
        { message: row.intent, harness: 'codex' },
        { runtime, catalogs: ['standalone-test'], router: false },
      );
      expect(output.suggestions?.[0]?.id).toBe(row.expected_skill);
    }
    for (const row of nulls) {
      const { output } = await resolveSkills(
        { message: row.intent, harness: 'codex' },
        { runtime, catalogs: ['standalone-test'], router: false },
      );
      expect(output.suggestions ?? []).toEqual([]);
    }

    // Full catalog (127 skills, linked GBrain with scheduled-jobs)
    let fullHits = 0;
    for (const row of positives) {
      const { output } = await resolveSkills(
        { message: row.intent, harness: 'codex' },
        { runtime, catalogs: ['full-test'], router: false },
      );
      if ((output.suggestions ?? []).map((s) => s.id).includes('automate-workflow')) fullHits++;
    }
    expect(fullHits / positives.length).toBeGreaterThanOrEqual(0.8);
    for (const row of allNeighbors) {
      const { output } = await resolveSkills(
        { message: row.intent, harness: 'codex' },
        { runtime, catalogs: ['full-test'], router: false },
      );
      expect(output.suggestions?.[0]?.id).toBe(row.expected_skill);
    }
    for (const row of nulls) {
      const { output } = await resolveSkills(
        { message: row.intent, harness: 'codex' },
        { runtime, catalogs: ['full-test'], router: false },
      );
      expect(output.suggestions ?? []).toEqual([]);
    }
  });
});
