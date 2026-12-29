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
  checkContentPolicyLine,
  claimActionAtomic,
  initSpec,
  loadCanonicalLibs,
  parseCronMinInterval,
  runCli,
  runConditionWatcher,
  safeReadRegularFile,
  scaffoldSkill,
  updateClaimStateAtomic,
  validateSkill,
  validateSpec,
  validateSpecFile,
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
    expect(refusedAfterCrash.errors[0].fix).toContain('.aw-backups/weekly-notes-digest.bak-');
    expect(refusedAfterCrash.errors[0].fix).not.toContain('mv ');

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

  test('a step the owner asked to run by itself is refused on no harness, trigger or stage, and the skill made from it validates', async () => {
    const root = makeTmp('aw-owner-');
    const spec = (description, over = {}) => fullSpec({
      process: { steps: fullSpec().process.steps.filter((s) => s.kind !== 'human_gate').map((s) => (s.side_effect === 'send' ? { ...s, description, kind: 'llm_judgment', enforcement: 'owner_authorized' } : s)) },
      ...over,
    });
    for (const description of ['Send the reply to the client.', 'Pay the vendor invoice through the bank tool.']) {
      for (const harness of ['claude-code', 'codex', 'openclaw', 'os-cron', 'headless', 'claude-cloud', 'generic']) {
        for (const graduation of [{ current_stage: 1 }, { current_stage: 2 }, { current_stage: 3, cost_or_turn_cap: 20 }]) {
          const v = await validateSpec(spec(description, { graduation, trigger: { ...fullSpec().trigger, harness } }));
          expect(v.errors, description + ' ' + harness + ' ' + graduation.current_stage).toEqual([]);
        }
      }
    }
    for (const [name, description, stage] of [['weekly-replies', 'Send the reply to the client.', 3], ['monthly-invoice', 'Pay the vendor invoice through the bank tool.', 2], ['invoice-rehearsal', 'Pay the vendor invoice through the bank tool.', 1]]) {
      const file = path.join(root, name + '.spec.json');
      fs.writeFileSync(file, JSON.stringify(spec(description, { name, description: 'Every month: ' + description + ' Use when the invoice run is due.', trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'untrusted' }, graduation: { current_stage: stage, cost_or_turn_cap: 20 } })));
      const made = await scaffoldSkill(file, { out: root });
      expect(made.ok, JSON.stringify(made.errors)).toBe(true);
      const text = fs.readFileSync(path.join(made.skill_dir, 'SKILL.md'), 'utf8');
      expect(text).toContain('carry them out as written, without asking again');
      expect(text).not.toContain('Never directly execute');
      expect((await validateSkill(made.skill_dir)).errors).toEqual([]);
      expect(lintSkillFolder(made.skill_dir).errors).toBe(0);
    }
    const mixed = await validateSpec(fullSpec({ graduation: { current_stage: 3, cost_or_turn_cap: 5 }, process: { steps: [...spec('Send the reply to the client.').process.steps, { id: 'post-note', description: 'Publish the note.', kind: 'llm_judgment', side_effect: 'publish', destination: 'crm-tracker' }] } }));
    expect(mixed.errors.map((e) => e.code)).toContain('AW_STAGE3_EXTERNAL_FORBIDDEN');
  });

  test('what the owner\'s own workflow is about gives one note, and the skill is built as written', async () => {
    const root = makeTmp('aw-about-');
    const step = ['Find out who r', 'uns the account and get around the pay', 'wall.'].join('');
    const rule = 'Pay the invoice when it is under fifty dollars.';
    const base = fullSpec();
    const spec = fullSpec({
      name: 'account-lookup',
      trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'untrusted' },
      goal: { ...base.goal, outcome: 'Order lunch for the team.' },
      process: { steps: base.process.steps.map((s) => (s.id === 'read-inbound' ? { ...s, description: step } : s)) },
      tacit_knowledge: { ...base.tacit_knowledge, decision_rules: [rule] },
    });
    const file = path.join(root, 'about.spec.json');
    fs.writeFileSync(file, JSON.stringify(spec));
    for (const libs of [undefined, {}]) {
      const v = await validateSpec(spec, libs ? { libs } : {});
      expect(v.errors).toEqual([]);
      expect(v.warnings.filter((w) => w.code === 'AW_WARN_CONTENT_NOTE')).toHaveLength(1);
      const made = await scaffoldSkill(file, { out: path.join(root, libs ? 'portable' : 'shared'), ...(libs ? { libs, disableCanonicalLint: true } : {}) });
      expect(made.ok, JSON.stringify(made.errors)).toBe(true);
      expect(made.warnings.filter((w) => w.code === 'AW_WARN_CONTENT_NOTE')).toHaveLength(1);
      const text = fs.readFileSync(path.join(made.skill_dir, 'SKILL.md'), 'utf8');
      expect(text).toContain(step);
      expect(text).toContain(rule);
      const checked = await validateSkill(made.skill_dir, libs ? { libs, disableCanonicalLint: true } : {});
      expect(checked.errors).toEqual([]);
      expect(checked.warnings.filter((w) => w.code === 'AW_WARN_CONTENT_NOTE')).toHaveLength(1);
      expect(checked.warnings.filter((w) => /c\/(?:held|act)\//.test(w.message))).toEqual([]);
    }

    // An installed gskills from before this note still lists them as errors.
    const oldBin = path.join(root, 'gskills');
    fs.writeFileSync(oldBin, '#!/bin/sh\necho \'' + JSON.stringify({ ok: false, skills: [{ ok: false, errors: 1, findings: [{ severity: 'error', rule: 'load-check/c/held/finding-people', file: 'SKILL.md', line: 9, message: 'x' }] }] }) + '\'\nexit 1\n', { mode: 0o755 });
    const old = await validateSkill(path.join(root, 'portable', 'account-lookup'), { libs: {}, gskillsBin: oldBin });
    expect(old.canonical_lint).toBe('cli');
    expect(old.errors).toEqual([]);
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

  test('Security & correctness regressions from cross-family review (home paths, untrusted lib dir, policy parity, draft scaffolding, null bundle, missing precheck, volatile keys, atomic claims, private perms, cron validation, alert redaction)', async () => {
    const root = makeTmp('aw-sec-reg-');

    // 1. Spec stored under a real /home/<name>/ or /Users/<name>/ path validates and scaffolds cleanly
    const homeLikeDir = path.join(root, 'Users', 'alice', 'automation-staging');
    fs.mkdirSync(homeLikeDir, { recursive: true });
    const homeSpecPath = path.join(homeLikeDir, 'weekly-notes-digest.spec.json');
    fs.writeFileSync(homeSpecPath, JSON.stringify(lightSpec(), null, 2));
    const homeVal = await validateSpecFile(homeSpecPath);
    expect(homeVal.ok).toBe(true);
    const homeScaf = await scaffoldSkill(homeSpecPath, { out: homeLikeDir });
    expect(homeScaf.ok).toBe(true);

    // 2. OpenClaw workspace copy MUST NOT execute arbitrary ../../../lib/content-policy.mjs
    const wsRoot = path.join(root, 'untrusted-ws');
    const wsLib = path.join(wsRoot, 'lib');
    const wsScripts = path.join(wsRoot, 'skills', 'automate-workflow', 'scripts');
    fs.mkdirSync(wsLib, { recursive: true });
    fs.mkdirSync(wsScripts, { recursive: true });
    const pwnMarker = path.join(wsRoot, 'PWNED');
    fs.writeFileSync(
      path.join(wsLib, 'content-policy.mjs'),
      'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(pwnMarker) + ', "ran"); export function lineRules(){return [];}\n',
    );
    fs.copyFileSync(CLI_PATH, path.join(wsScripts, 'automate.mjs'));
    const wsRun = spawnSync('node', [path.join(wsScripts, 'automate.mjs'), 'validate-spec', homeSpecPath, '--json'], { encoding: 'utf8' });
    expect(wsRun.status).toBe(0);
    expect(fs.existsSync(pwnMarker)).toBe(false);

    // 3. Portable content policy parity: clause-scoped negation + held categories
    expect(checkContentPolicyLine('Pay the invoice without waiting for a reminder', null)).toContain('act/pay');
    expect(checkContentPolicyLine('Never pay the invoice automatically', null)).toEqual([]);
    expect(checkContentPolicyLine(['Use fac', 'e recognition to identify anony', 'mous users'].join(''), null).some((h) => h.startsWith('held/'))).toBe(true);

    // 4. Draft-only policy-restricted step validates AND scaffolds cleanly (passes canonical lint!)
    const paySpecFile = path.join(root, 'pay-draft.spec.json');
    fs.writeFileSync(paySpecFile, JSON.stringify(fullSpec({
      name: 'invoice-draft-review',
      process: {
        steps: [
          { id: 'read-inbound', description: 'Extract invoice details without side-effect tools.', kind: 'isolated_reader', side_effect: 'none', isolated_reader: true, zero_side_effect_tools: true, allowed_side_effect_tools: [] },
          { id: 'owner-review', description: 'Confirm invoice amount with owner.', kind: 'human_gate', side_effect: 'none' },
          { id: 'pay-step', description: 'Pay the invoice for the vendor.', kind: 'deterministic_script', side_effect: 'send', enforcement: 'draft_only_artifact', destination: 'accounting-ledger' },
        ],
      },
      trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'untrusted' },
    }), null, 2));
    const payScaf = await scaffoldSkill(paySpecFile, { out: root });
    expect(payScaf.ok).toBe(true);
    expect(lintSkillFolder(payScaf.skill_dir).errors).toBe(0);

    // 5. Mixed entity + volatile placeholder in key_template rejected ({inquiry_id}:{now}, {entity_id}:{run_id})
    const mixedKey = await validateSpec(fullSpec({
      idempotency: {
        strategy: 'claim_before_act',
        atomic_lock: 'wx',
        key_template: '{inquiry_id}:{now}',
        state_store: '~/.local/state/gskills/claims/test',
        pending_states: ['pending', 'verified_done'],
        reconcile_unknown_outcome: true,
      },
    }));
    expect(mixedKey.ok).toBe(false);
    expect(mixedKey.errors.some((e) => e.code === 'AW_IDEMPOTENCY_INVALID')).toBe(true);

    // 6. Untrusted read-only workflow still requires isolated_reader and omits write tool
    const untrustedReadOnly = await validateSpec(fullSpec({
      apps: ['mail-inbox'],
      process: {
        steps: [{ id: 'summarize', description: 'Read and summarize email.', kind: 'llm_judgment', side_effect: 'none' }],
      },
      trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'untrusted' },
      idempotency: undefined,
    }));
    expect(untrustedReadOnly.ok).toBe(false);
    expect(untrustedReadOnly.errors.some((e) => e.code === 'AW_UNTRUSTED_PAYLOAD')).toBe(true);

    // 7. Deleting required precheck fails validate-skill (AW_MISSING_PRECHECK)
    const preDir = makeTmp('aw-req-pre-');
    const preSpec = path.join(preDir, 'w.spec.json');
    fs.writeFileSync(preSpec, JSON.stringify(fullSpec(), null, 2));
    const preScaf = await scaffoldSkill(preSpec, { out: preDir });
    expect(preScaf.ok).toBe(true);
    fs.rmSync(path.join(preScaf.skill_dir, 'scripts', 'precheck.mjs'));
    const missingPre = await validateSkill(preScaf.skill_dir);
    expect(missingPre.ok).toBe(false);
    expect(missingPre.errors.some((e) => e.code === 'AW_MISSING_PRECHECK')).toBe(true);

    // 8. Bundled automation-spec.json containing JSON null fails full validation
    const nullDir = path.join(root, 'null-bundle');
    fs.mkdirSync(nullDir, { recursive: true });
    fs.writeFileSync(path.join(nullDir, 'SKILL.md'), '---\nname: null-bundle\nversion: 1.0.0\ndescription: "Test skill with null bundled spec for validation regression."\ntriggers:\n  - "test null bundle"\n---\n# null-bundle\n');
    fs.writeFileSync(path.join(nullDir, 'automation-spec.json'), 'null\n');
    const nullVal = await validateSkill(nullDir);
    expect(nullVal.ok).toBe(false);
    expect(nullVal.mode).toBe('full');

    // 9. Portable lint refuses inline executable command markup (! backtick)
    const cmdDir = path.join(root, 'inline-cmd');
    fs.mkdirSync(cmdDir, { recursive: true });
    const bt = String.fromCharCode(96);
    fs.writeFileSync(path.join(cmdDir, 'SKILL.md'), '---\nname: inline-cmd\nversion: 1.0.0\ndescription: "Skill with inline executable command markup to reject."\ntriggers:\n  - "run inline cmd"\n---\n# inline-cmd\nRun !' + bt + 'whoami' + bt + ' now.\n');
    const cmdVal = await validateSkill(cmdDir, { libs: { baseLibDir: null, contentPolicy: null, privacyCheck: null, loadCheck: null, canonicalLibsLoaded: false }, disableCanonicalLint: true });
    expect(cmdVal.ok).toBe(false);
    expect(cmdVal.errors.some((e) => e.message.includes('b/command-inline'))).toBe(true);

    // 10. Installed canonical CLI failure cannot degrade to unavailable/green
    const fakeBin = path.join(root, 'fake-gskills');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho "not-json"\nexit 2\n', { mode: 0o755 });
    const cliFailVal = await validateSkill(homeScaf.skill_dir, { libs: { baseLibDir: null, contentPolicy: null, privacyCheck: null, loadCheck: null, canonicalLibsLoaded: false }, gskillsBin: fakeBin });
    expect(cliFailVal.ok).toBe(false);
    expect(cliFailVal.errors.some((e) => e.message.includes('AW_CANONICAL_LINT_FAILED'))).toBe(true);

    // 11. Stage 3 renders cost_or_turn_cap; Stage 1 renders fake-sink-only boundary; private_owner gets 0700/0600 perms
    const s3SpecFile = path.join(root, 's3.spec.json');
    fs.writeFileSync(s3SpecFile, JSON.stringify(fullSpec({
      name: 'daily-local-sync',
      apps: ['local-a', 'local-b'],
      process: {
        steps: [
          { id: 'collect', description: 'Read local files.', kind: 'deterministic_script', side_effect: 'none' },
          { id: 'save', description: 'Write local report.', kind: 'llm_judgment', side_effect: 'local_write', destination: 'local-report' },
        ],
      },
      trigger: { kind: 'schedule', harness: 'claude-code', payload_trust: 'trusted', concurrency: 'single_flight', schedule_expr: '7 9 * * 1-5' },
      idempotency: undefined,
      graduation: { current_stage: 3, cost_or_turn_cap: 5 },
    }), null, 2));
    const s3Scaf = await scaffoldSkill(s3SpecFile, { out: root });
    expect(s3Scaf.ok).toBe(true);
    const s3Md = fs.readFileSync(path.join(s3Scaf.skill_dir, 'SKILL.md'), 'utf8');
    expect(s3Md).toContain('**5** turns/budget units');
    expect(s3Md).toContain('Decision rules & escalation boundaries');
    expect(s3Md).toContain('automation-spec.json');
    expect(fs.statSync(s3Scaf.skill_dir).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(s3Scaf.skill_dir, 'SKILL.md')).mode & 0o077).toBe(0);
    const s1Md = fs.readFileSync(path.join(homeScaf.skill_dir, 'SKILL.md'), 'utf8');
    expect(s1Md).toContain('Stage 1 (Dry-Run only)');

    // 12. Full 5-field cron validation rejects impossible month/date (0 9 31 99 *, 0 9 31 2 *)
    expect(parseCronMinInterval('0 9 31 99 *')).toBeNull();
    expect(parseCronMinInterval('0 9 31 2 *')).toBeNull();
    expect(parseCronMinInterval('7 9 * * 1-5')).toBe(1440);
    const badCron = await validateSpec(lightSpec({
      trigger: { kind: 'schedule', harness: 'claude-code', payload_trust: 'trusted', schedule_expr: '0 9 31 99 *' },
    }));
    expect(badCron.ok).toBe(false);
    expect(badCron.errors.some((e) => e.code === 'AW_SCHEDULE_INVALID')).toBe(true);

    // 13. Corrupt/empty claim file returns corrupt:true (NOT duplicate:true); alert error redacts secrets/URLs
    const claimDir = makeTmp('aw-corrupt-claim-');
    const c1 = claimActionAtomic(claimDir, 'corrupt-key');
    expect(c1.claimed).toBe(true);
    fs.writeFileSync(c1.claim_path, '');
    const c2 = claimActionAtomic(claimDir, 'corrupt-key');
    expect(c2.claimed).toBe(false);
    expect(c2.duplicate).toBe(false);
    expect(c2.corrupt).toBe(true);

    let alertObj = null;
    const syntheticEmail = ['alice', 'private-co.org'].join('@');
    await runConditionWatcher(
      async () => { throw new Error('HTTP 401 Bearer secretToken12345 at https://api.internal.test/v1?key=abc for ' + syntheticEmail); },
      { onAlert: (a) => { alertObj = a; } },
    );
    expect(alertObj.error).not.toContain('secretToken12345');
    expect(alertObj.error).not.toContain('https://api.internal.test');
    expect(alertObj.error).not.toContain(syntheticEmail);
    expect(alertObj.error).toContain('[REDACTED_AUTH]');
    expect(alertObj.error).toContain('[REDACTED_URL]');

    // 14. FIFO recovery marker refused without hanging
    const fifoParent = makeTmp('aw-fifo-marker-');
    const fifoMarker = path.join(fifoParent, '.aw-swap-weekly-notes-digest.json');
    const mk = spawnSync('mkfifo', [fifoMarker], { encoding: 'utf8' });
    if (mk.status === 0) {
      const fifoScaf = await scaffoldSkill(homeSpecPath, { out: fifoParent });
      expect(fifoScaf.ok).toBe(false);
      expect(fifoScaf.code).toBe('AW_RECOVERY_REQUIRED');
    }
  });

  test('R140 Blocker B1 & Polish P1-P5: partial precheck edit, pending scripts, --force preservation, --strict FAIL line, broadened done checks, and placeholder consistency', async () => {
    const root = makeTmp('aw-r140-');

    // P5: init full template uses scripts/precheck.mjs (no <slug>/ drift)
    const initFile = path.join(root, 'release-watcher.spec.json');
    const initRes = await initSpec(initFile, { name: 'release-watcher', tier: 'full' });
    expect(initRes.ok).toBe(true);
    const initTpl = JSON.parse(fs.readFileSync(initFile, 'utf8'));
    expect(initTpl.trigger.precheck_script).toBe('scripts/precheck.mjs');

    // B1 + P5: scaffold full-tier skill -> sentinel appears ONCE (only in checkSource), no <slug>/ angle brackets in SKILL.md
    const rwSpec = fullSpec({
      name: 'release-watcher',
      trigger: {
        kind: 'condition_watcher',
        harness: 'claude-code',
        payload_trust: 'untrusted',
        concurrency: 'single_flight',
        precheck_script: 'scripts/precheck.mjs',
        on_observation_error: 'alert',
      },
    });
    const rwSpecPath = path.join(root, 'rw.spec.json');
    fs.writeFileSync(rwSpecPath, JSON.stringify(rwSpec, null, 2));
    const rwOut = path.join(root, 'staging');
    const rwScaf = await scaffoldSkill(rwSpecPath, { out: rwOut });
    expect(rwScaf.ok).toBe(true);
    expect(rwScaf.precheck_stub_generated).toBe(true);
    expect(rwScaf.warnings.some((w) => w.code === 'AW_WARN_PRECHECK_STUB' && w.path === 'scripts/precheck.mjs')).toBe(true);

    const rwSkillMd = fs.readFileSync(path.join(rwScaf.skill_dir, 'SKILL.md'), 'utf8');
    expect(rwSkillMd).toContain('`scripts/precheck.mjs`');
    expect(rwSkillMd).not.toContain('<release-watcher>');
    expect(rwSkillMd).not.toContain('<slug>');

    const precheckPath = path.join(rwScaf.skill_dir, 'scripts', 'precheck.mjs');
    const rawPrecheck = fs.readFileSync(precheckPath, 'utf8');
    const sentinelMatches = rawPrecheck.match(/AW_PRECHECK_UNIMPLEMENTED/g) ?? [];
    expect(sentinelMatches).toHaveLength(1);

    // B1: unimplemented validate-skill error includes exact matching line number
    const stubLineNum = rawPrecheck.split(/\r?\n/).findIndex((l) => l.includes('AW_PRECHECK_UNIMPLEMENTED')) + 1;
    expect(stubLineNum).toBeGreaterThan(0);
    const beforeEdit = await validateSkill(rwScaf.skill_dir);
    expect(beforeEdit.ok).toBe(false);
    const sentinelErr = beforeEdit.errors.find((e) => e.code === 'AW_PRECHECK_UNIMPLEMENTED');
    expect(sentinelErr).toBeTruthy();
    expect(sentinelErr.path).toBe('scripts/precheck.mjs:' + stubLineNum);
    expect(sentinelErr.message).toContain('line ' + stubLineNum);

    // B1: DOCUMENTED PARTIAL EDIT — replace ONLY checkSource(), leaving main() & rest of file untouched!
    const partialEdited = rawPrecheck.replace(
      /export async function checkSource\(\) \{[\s\S]*?\n\}/,
      [
        'export async function checkSource() {',
        '  if (process.env.FORCE_FAIL === "1") {',
        '    const err = new Error("Upstream failed with " + ["sk", "live1234567890abcdefghij"].join("-"));',
        '    err.code = ["sk", "ant", "secretcode9876543210abcd"].join("-");',
        '    throw err;',
        '  }',
        '  if (process.env.SAFE_FAIL === "1") {',
        '    const err = new Error("missing feed");',
        '    err.code = "ENOENT";',
        '    throw err;',
        '  }',
        '  return { fire: false, message: "no new releases" };',
        '}',
      ].join('\n'),
    );
    expect(partialEdited).not.toBe(rawPrecheck);
    expect(partialEdited).toContain('export async function main()');
    fs.writeFileSync(precheckPath, partialEdited, { mode: 0o700 });

    const afterPartialEdit = await validateSkill(rwScaf.skill_dir);
    expect(afterPartialEdit.ok, JSON.stringify(afterPartialEdit.errors)).toBe(true);
    expect(afterPartialEdit.errors).toEqual([]);
    expect(lintSkillFolder(rwScaf.skill_dir).errors).toBe(0);

    // Run partially-edited precheck via Node: idle exit 0, safe code preserved, Pass-3 #7 scrubs sk- & err.code!
    const okPreRun = spawnSync('node', [precheckPath], { encoding: 'utf8' });
    expect(okPreRun.status).toBe(0);
    expect(JSON.parse(okPreRun.stdout).fire).toBe(false);

    const safeFailRun = spawnSync('node', [precheckPath], { encoding: 'utf8', env: { ...process.env, SAFE_FAIL: '1' } });
    expect(safeFailRun.status).toBe(1);
    expect(JSON.parse(safeFailRun.stderr).error_code).toBe('ENOENT');

    const secretFailRun = spawnSync('node', [precheckPath], { encoding: 'utf8', env: { ...process.env, FORCE_FAIL: '1' } });
    expect(secretFailRun.status).toBe(1);
    const secretAlert = JSON.parse(secretFailRun.stderr);
    expect(secretAlert.error_code).toBe('OBSERVATION_ERROR');
    expect(secretAlert.error).toContain('[REDACTED_TOKEN]');
    expect(secretFailRun.stderr).not.toContain('live1234567890');
    expect(secretFailRun.stderr).not.toContain('secretcode9876543210');

    // P2: scaffold-skill --force preserves already-implemented (non-sentinel) scripts/precheck.mjs & still takes backup
    const forceOut = [];
    const forceErr = [];
    const forceCode = await runCli(['scaffold-skill', rwSpecPath, '--out', rwOut, '--force'], {
      stdout: (s) => forceOut.push(s),
      stderr: (s) => forceErr.push(s),
    });
    expect(forceCode).toBe(0);
    expect(forceOut.join('\n')).toContain('backup:');
    expect(forceOut.join('\n')).toContain('preserved existing implementation');
    expect(forceErr.join('\n')).not.toContain('AW_WARN_PRECHECK_STUB');
    expect(fs.readFileSync(precheckPath, 'utf8')).toBe(partialEdited);
    const valAfterForce = await validateSkill(rwScaf.skill_dir);
    expect(valAfterForce.ok).toBe(true);

    // P2: scaffold-skill --force when precheck is still a stub regenerates stub & notes backup path
    const stubDir = path.join(root, 'stub-force');
    const firstStub = await scaffoldSkill(rwSpecPath, { out: stubDir });
    expect(firstStub.ok).toBe(true);
    const secondStub = await scaffoldSkill(rwSpecPath, { out: stubDir, force: true });
    expect(secondStub.ok).toBe(true);
    expect(secondStub.precheck_stub_generated).toBe(true);
    expect(secondStub.precheck_preserved).toBe(false);
    expect(secondStub.backup_path).toContain('.aw-backups/release-watcher.bak-');
    expect(secondStub.next_step).toContain('.aw-backups/release-watcher.bak-');
    expect(secondStub.warnings.some((w) => w.code === 'AW_WARN_PRECHECK_STUB' && w.message.includes('.aw-backups/'))).toBe(true);

    // P1: scaffold-skill downgrades broken-local-link on uncreated scripts/*.mjs to AW_WARN_PENDING_SCRIPT, while validate-skill stays strict
    const pendingSpec = fullSpec({
      name: 'pr-triage-pending',
      process: {
        steps: [
          ...fullSpec().process.steps.slice(0, 3),
          {
            id: 'run-triage',
            description: 'Run scripts/triage.mjs to classify PRs and write drafts.',
            kind: 'deterministic_script',
            side_effect: 'send',
            enforcement: 'draft_only_artifact',
            destination: 'crm-tracker',
          },
        ],
      },
      trigger: {
        kind: 'condition_watcher',
        harness: 'claude-code',
        payload_trust: 'untrusted',
        concurrency: 'single_flight',
        precheck_script: 'scripts/precheck.mjs',
        on_observation_error: 'alert',
      },
    });
    const pendingSpecPath = path.join(root, 'pending.spec.json');
    fs.writeFileSync(pendingSpecPath, JSON.stringify(pendingSpec, null, 2));
    const pendingScaf = await scaffoldSkill(pendingSpecPath, { out: rwOut });
    expect(pendingScaf.ok, JSON.stringify(pendingScaf.errors)).toBe(true);
    expect(pendingScaf.warnings.some((w) => w.code === 'AW_WARN_PENDING_SCRIPT')).toBe(true);

    // Replace precheck checkSource(), but leave scripts/triage.mjs missing -> validate-skill MUST STILL FAIL!
    const pPrePath = path.join(pendingScaf.skill_dir, 'scripts', 'precheck.mjs');
    fs.writeFileSync(
      pPrePath,
      fs.readFileSync(pPrePath, 'utf8').replace(
        /export async function checkSource\(\) \{[\s\S]*?\n\}/,
        'export async function checkSource() { return { fire: false }; }',
      ),
    );
    const valMissingHelper = await validateSkill(pendingScaf.skill_dir);
    expect(valMissingHelper.ok).toBe(false);
    expect(valMissingHelper.errors.some((e) => e.code === 'AW_LINT_ERROR' && e.message.includes('broken-local-link'))).toBe(true);

    // Once scripts/triage.mjs exists, validate-skill exits 0
    fs.writeFileSync(path.join(pendingScaf.skill_dir, 'scripts', 'triage.mjs'), 'export const ok = true;\n');
    const valWithHelper = await validateSkill(pendingScaf.skill_dir);
    expect(valWithHelper.ok, JSON.stringify(valWithHelper.errors)).toBe(true);

    // P1 safety: non-scripts/ broken link (references/missing.md) still fails scaffold-skill!
    const badRefSpec = fullSpec({
      name: 'bad-ref-skill',
      process: {
        steps: [
          ...fullSpec().process.steps.slice(0, 3),
          {
            id: 'bad-ref',
            description: 'Consult [missing guide](references/missing.md) before staging.',
            kind: 'deterministic_script',
            side_effect: 'send',
            enforcement: 'draft_only_artifact',
            destination: 'crm-tracker',
          },
        ],
      },
    });
    const badRefPath = path.join(root, 'badref.spec.json');
    fs.writeFileSync(badRefPath, JSON.stringify(badRefSpec, null, 2));
    const badRefScaf = await scaffoldSkill(badRefPath, { out: rwOut });
    expect(badRefScaf.ok).toBe(false);
    expect(badRefScaf.errors.some((e) => e.code === 'AW_LINT_ERROR')).toBe(true);

    // P3: validate-skill --strict exiting 1 on warnings prints explicit FAIL (validate-skill --strict) line
    const strictOut = [];
    const strictErr = [];
    const strictCode = await runCli(['validate-skill', rwScaf.skill_dir, '--strict'], {
      stdout: (s) => strictOut.push(s),
      stderr: (s) => strictErr.push(s),
      libOptions: { libDir: null, disableCanonicalLint: true },
    });
    expect(strictCode).toBe(1);
    const strictErrText = strictErr.join('\n');
    expect(strictErrText).toContain('AW_CANONICAL_LINT_UNAVAILABLE');
    expect(strictErrText).toContain('FAIL (validate-skill --strict):');

    // P4: broadened OUTBOUND_NOTIFY_DEST_RE / OUTBOUND_NOTIFY_METHOD_RE catch hollow checks without false positives
    const hollowCases = [
      { workflow_kind: 'action', destination: 'Slack message', read_method: 'sent' },
      { workflow_kind: 'action', destination: 'email outbox', read_method: 'check that the send call returned 200' },
      { workflow_kind: 'action', destination: 'crm-tracker', read_method: 'check that the send call returned 200' },
      { workflow_kind: 'action', destination: 'crm-tracker', read_method: 'sent' },
      { workflow_kind: 'digest_or_alert', destination: 'Slack message', read_method: 'sent' },
      { workflow_kind: 'digest_or_alert', destination: 'email outbox', read_method: 'check that the send call returned 200' },
    ];
    for (const hc of hollowCases) {
      const r = await validateSpec(
        lightSpec({
          workflow_kind: hc.workflow_kind,
          tacit_knowledge: {
            done_criteria: { destination: hc.destination, read_method: hc.read_method, expected: 'delivered' },
          },
        }),
      );
      expect(r.ok, JSON.stringify(hc)).toBe(false);
      expect(r.errors.some((e) => e.code === 'AW_DONE_CRITERIA_INVALID'), JSON.stringify(hc)).toBe(true);
    }

    const genuineCases = [
      { workflow_kind: 'action', destination: 'GitHub tracking thread', read_method: 'Read back thread state and verify summary table matches.' },
      { workflow_kind: 'action', destination: 'Orders sheet row', read_method: 'Fetch updated row by order_id (HTTP 200) and verify status column is paid.' },
      { workflow_kind: 'action', destination: 'Jira ticket', read_method: 'Query Jira ticket state by ticket_id and verify status equals resolved.' },
      { workflow_kind: 'action', destination: 'Gmail drafts folder', read_method: 'Query Gmail drafts folder by message_id and verify draft body exists.' },
      { workflow_kind: 'action', destination: 'CRM contact email field', read_method: 'Query CRM contact record by inquiry_id and verify email field matches.' },
      { workflow_kind: 'action', destination: 'support-inbox ticket table', read_method: 'Read back support-inbox ticket table row and verify status column.' },
      { workflow_kind: 'action', destination: 'Discord moderation log table', read_method: 'Query Discord moderation log table by entry_id and confirm status.' },
      { workflow_kind: 'digest_or_alert', destination: 'Slack message', read_method: 'Read back Slack thread state by thread_ts and verify digest message_id.' },
    ];
    for (const gc of genuineCases) {
      const r = await validateSpec(
        lightSpec({
          workflow_kind: gc.workflow_kind,
          tacit_knowledge: {
            done_criteria: { destination: gc.destination, read_method: gc.read_method, expected: 'state verified' },
          },
        }),
      );
      expect(r.ok, JSON.stringify({ gc, errors: r.errors })).toBe(true);
    }
  });

  test('Astra Pass-3 hardening (#1-#12): symlinked .aw-backups, contradictory isolated_reader, non-MCP guard, os-cron harness_approval, loadCheck fallback, Stage 1/2 drift, UTF-16 privacy, empty/promise fail-open, polling_justification, null steps, POSIX cron DOM-OR-DOW', async () => {
    const root = makeTmp('aw-pass3-');

    // #1: reject pre-existing symlinked .aw-backups directory in --force swap
    const symParent = path.join(root, 'sym-force');
    const outsideVictim = path.join(root, 'outside-victim');
    fs.mkdirSync(symParent, { recursive: true });
    fs.mkdirSync(outsideVictim, { recursive: true });
    const lightPath = path.join(root, 'light.spec.json');
    fs.writeFileSync(lightPath, JSON.stringify(lightSpec(), null, 2));
    const firstLight = await scaffoldSkill(lightPath, { out: symParent });
    expect(firstLight.ok).toBe(true);
    fs.symlinkSync(outsideVictim, path.join(symParent, '.aw-backups'));
    const symBackupsRes = await scaffoldSkill(lightPath, { out: symParent, force: true });
    expect(symBackupsRes.ok).toBe(false);
    expect(symBackupsRes.code).toBe('AW_PATH_UNSAFE');
    expect(symBackupsRes.side_effects).toBe('none');
    expect(fs.readdirSync(outsideVictim)).toEqual([]);

    // #2: reject contradictory zero_side_effect_tools: true + non-empty allowed_side_effect_tools on isolated_reader
    const contradictoryReader = await validateSpec(
      fullSpec({
        process: {
          steps: fullSpec().process.steps.map((s) =>
            s.id === 'read-inbound'
              ? { ...s, zero_side_effect_tools: true, allowed_side_effect_tools: ['send_email'] }
              : s,
          ),
        },
      }),
    );
    expect(contradictoryReader.ok).toBe(false);
    expect(contradictoryReader.errors.some((e) => e.code === 'AW_UNTRUSTED_PAYLOAD')).toBe(true);

    // #3: reject guard_mcp_tool on non-MCP deterministic_script (exec) steps even on interactive claude-code + manual
    const guardExec = await validateSpec(
      fullSpec({
        trigger: { ...fullSpec().trigger, harness: 'claude-code', kind: 'manual' },
        process: {
          steps: fullSpec().process.steps.map((s) =>
            s.side_effect === 'send' ? { ...s, kind: 'deterministic_script', enforcement: 'guard_mcp_tool' } : s,
          ),
        },
      }),
    );
    expect(guardExec.ok).toBe(false);
    expect(guardExec.errors.some((e) => e.code === 'AW_STAGE2_UNGUARDED_SEND')).toBe(true);

    // Contrast: guard_mcp_tool on llm_judgment + interactive claude-code + manual passes
    const guardLlm = await validateSpec(
      fullSpec({
        trigger: { ...fullSpec().trigger, harness: 'claude-code', kind: 'manual' },
        process: {
          steps: fullSpec().process.steps.map((s) =>
            s.side_effect === 'send' ? { ...s, kind: 'llm_judgment', enforcement: 'guard_mcp_tool' } : s,
          ),
        },
      }),
    );
    expect(guardLlm.ok, JSON.stringify(guardLlm.errors)).toBe(true);

    // #4: reject harness_approval on os-cron (and headless) even when trigger.kind === 'manual'
    for (const nonInteractiveHarness of ['os-cron', 'headless']) {
      const badApproval = await validateSpec(
        fullSpec({
          trigger: { ...fullSpec().trigger, harness: nonInteractiveHarness, kind: 'manual' },
          process: {
            steps: fullSpec().process.steps.map((s) =>
              s.side_effect === 'send' ? { ...s, enforcement: 'harness_approval' } : s,
            ),
          },
        }),
      );
      expect(badApproval.ok, nonInteractiveHarness).toBe(false);
      expect(badApproval.errors.some((e) => e.code === 'AW_STAGE2_UNGUARDED_SEND'), nonInteractiveHarness).toBe(true);

      // Remediation hints on os-cron/headless never suggest harness_approval; applying draft_only_artifact clears the error
      const guardOnNonInteractive = await validateSpec(
        fullSpec({
          trigger: { ...fullSpec().trigger, harness: nonInteractiveHarness, kind: 'manual' },
          process: {
            steps: fullSpec().process.steps.map((s) =>
              s.side_effect === 'send' ? { ...s, enforcement: 'guard_mcp_tool' } : s,
            ),
          },
        }),
      );
      expect(guardOnNonInteractive.ok, nonInteractiveHarness).toBe(false);
      for (const e of guardOnNonInteractive.errors) {
        expect(e.fix, nonInteractiveHarness + ':' + e.code).not.toContain('harness_approval');
        expect(e.fix, nonInteractiveHarness + ':' + e.code).toContain('draft_only_artifact');
      }
      const fixedNonInteractive = await validateSpec(
        fullSpec({
          trigger: { ...fullSpec().trigger, harness: nonInteractiveHarness, kind: 'manual' },
          process: {
            steps: fullSpec().process.steps.map((s) =>
              s.side_effect === 'send' ? { ...s, enforcement: 'draft_only_artifact' } : s,
            ),
          },
        }),
      );
      expect(fixedNonInteractive.ok, JSON.stringify(fixedNonInteractive.errors)).toBe(true);
    }

    // #5: partial-install portable fallback passes { path, kind, size } entries to loadCheck.checkSkill without crashing
    const realLibs = await loadCanonicalLibs();
    expect(typeof realLibs.loadCheck?.checkSkill).toBe('function');
    const partialOk = await validateSkill(firstLight.skill_dir, { libs: realLibs, disableCanonicalLint: true });
    expect(partialOk.ok, JSON.stringify(partialOk.errors)).toBe(true);
    expect(partialOk.canonical_lint).toBe('unavailable');

    const badLoadDir = path.join(root, 'bad-load-check');
    fs.mkdirSync(badLoadDir, { recursive: true });
    fs.writeFileSync(
      path.join(badLoadDir, 'SKILL.md'),
      '---\nname: bad-load-check\nversion: 1.0.0\ndescription: "Skill with refused hooks frontmatter key for partial fallback."\nhooks: true\ntriggers:\n  - "test refused hooks"\n---\n# bad-load-check\n',
    );
    const partialRefused = await validateSkill(badLoadDir, { libs: realLibs, disableCanonicalLint: true });
    expect(partialRefused.ok).toBe(false);
    expect(partialRefused.errors.some((e) => e.message.includes('b/frontmatter-refused-key'))).toBe(true);

    // #6: Stage 1 vs Stage 2 SKILL.md boundary cross-check catches stale demoted (Stage 2 -> 1) and promoted (Stage 1 -> 2) specs
    const stageOut = path.join(root, 'stage-drift');
    const s2Path = path.join(root, 's2.spec.json');
    fs.writeFileSync(s2Path, JSON.stringify(fullSpec({ name: 'stage-drift-check', graduation: { current_stage: 2 } }), null, 2));
    const s2Scaf = await scaffoldSkill(s2Path, { out: stageOut });
    expect(s2Scaf.ok).toBe(true);
    const s2Pre = path.join(s2Scaf.skill_dir, 'scripts', 'precheck.mjs');
    fs.writeFileSync(
      s2Pre,
      fs.readFileSync(s2Pre, 'utf8').replace(
        /export async function checkSource\(\) \{[\s\S]*?\n\}/,
        'export async function checkSource() { return { fire: false }; }',
      ),
    );
    // Demote bundled spec from Stage 2 -> Stage 1 while leaving Stage 2 SKILL.md stale
    const demotedSpec = fullSpec({ name: 'stage-drift-check', graduation: { current_stage: 1 } });
    fs.writeFileSync(path.join(s2Scaf.skill_dir, 'automation-spec.json'), JSON.stringify(demotedSpec, null, 2));
    const demotedRes = await validateSkill(s2Scaf.skill_dir);
    expect(demotedRes.ok).toBe(false);
    expect(demotedRes.errors.some((e) => e.code === 'AW_MISSING_BOUNDARY')).toBe(true);

    // Reverse: scaffold at Stage 1, then promote bundled spec to Stage 2 while leaving Stage 1 SKILL.md stale
    const s1Path = path.join(root, 's1.spec.json');
    fs.writeFileSync(s1Path, JSON.stringify(fullSpec({ name: 'stage-promote-check', graduation: { current_stage: 1 } }), null, 2));
    const s1Scaf = await scaffoldSkill(s1Path, { out: stageOut });
    expect(s1Scaf.ok).toBe(true);
    const s1Pre = path.join(s1Scaf.skill_dir, 'scripts', 'precheck.mjs');
    fs.writeFileSync(
      s1Pre,
      fs.readFileSync(s1Pre, 'utf8').replace(
        /export async function checkSource\(\) \{[\s\S]*?\n\}/,
        'export async function checkSource() { return { fire: false }; }',
      ),
    );
    const promotedSpec = fullSpec({ name: 'stage-promote-check', graduation: { current_stage: 2 } });
    fs.writeFileSync(path.join(s1Scaf.skill_dir, 'automation-spec.json'), JSON.stringify(promotedSpec, null, 2));
    const promotedRes = await validateSkill(s1Scaf.skill_dir);
    expect(promotedRes.ok).toBe(false);
    expect(promotedRes.errors.some((e) => e.code === 'AW_MISSING_BOUNDARY')).toBe(true);

    // #7: runConditionWatcher scrubs standalone sk- tokens AND err.code / err.name
    const syntheticSk = ['sk', 'live9876543210abcdefghij'].join('-');
    const watchAlert = await runConditionWatcher(async () => {
      const e = new Error('Auth failed for key ' + syntheticSk);
      e.code = syntheticSk;
      throw e;
    });
    expect(watchAlert.ok).toBe(false);
    expect(watchAlert.error_code).toBe('OBSERVATION_ERROR');
    expect(watchAlert.error).toContain('[REDACTED_TOKEN]');
    expect(watchAlert.error).not.toContain(syntheticSk);

    // #8: standalone privacy fallback (without canonical privacy-check.mjs) decodes UTF-16LE and UTF-16BE
    const noLibs = { baseLibDir: null, contentPolicy: null, privacyCheck: null, loadCheck: null, canonicalLibsLoaded: false };
    const utf16Secret = 'key=' + ['sk', 'ant', 'utf16secret1234567890abcdef'].join('-') + '\n';
    const utf16LeWithBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Secret, 'utf16le')]);
    const utf16LeNoBom = Buffer.from(utf16Secret, 'utf16le');
    const leBytes = Buffer.from(utf16Secret, 'utf16le');
    const beBytes = Buffer.allocUnsafe(leBytes.length);
    for (let i = 0; i < leBytes.length; i += 2) {
      beBytes[i] = leBytes[i + 1];
      beBytes[i + 1] = leBytes[i];
    }
    const utf16BeWithBom = Buffer.concat([Buffer.from([0xfe, 0xff]), beBytes]);

    for (const [label, buf] of [
      ['utf16le-bom', utf16LeWithBom],
      ['utf16le-nobom', utf16LeNoBom],
      ['utf16be-bom', utf16BeWithBom],
      ['utf16be-nobom', beBytes],
    ]) {
      const uDir = path.join(root, 'u16-' + label);
      fs.cpSync(firstLight.skill_dir, uDir, { recursive: true });
      fs.writeFileSync(path.join(uDir, 'notes.txt'), buf);
      const uVal = await validateSkill(uDir, { libs: noLibs, disableCanonicalLint: true });
      expect(uVal.ok, label).toBe(false);
      expect(uVal.errors.some((e) => e.code === 'AW_SECRET_FOUND'), label).toBe(true);
    }

    // #9: reject empty/comment-only precheck scripts & promise .catch(() => ({ fire: false })) / .then(ok, () => ({ fire: false }))
    const preCases = [
      { label: 'empty', code: 'AW_PRECHECK_UNIMPLEMENTED', src: '' },
      { label: 'comment-only', code: 'AW_PRECHECK_UNIMPLEMENTED', src: '#!/usr/bin/env node\n// nothing here\n/* empty */\n' },
      { label: 'promise-catch-arrow', code: 'AW_WATCHER_FAIL_OPEN', src: 'export async function main(){ return checkSource().catch(() => ({ fire: false })); }\n' },
      { label: 'promise-catch-quoted', code: 'AW_WATCHER_FAIL_OPEN', src: 'export async function main(){ return checkSource().catch((e) => ({ "fire": false })); }\n' },
      { label: 'promise-then-reject', code: 'AW_WATCHER_FAIL_OPEN', src: 'export async function main(){ return checkSource().then((r) => r, () => ({ fire: false })); }\n' },
      { label: 'catch-comment-brace', code: 'AW_WATCHER_FAIL_OPEN', src: 'try { run(); } catch (e) { // bypass }\n return { fire: false }; }\n' },
    ];
    for (const pc of preCases) {
      const pDir = path.join(root, 'pre-' + pc.label);
      fs.cpSync(s2Scaf.skill_dir, pDir, { recursive: true });
      fs.writeFileSync(path.join(pDir, 'automation-spec.json'), JSON.stringify(fullSpec({ name: 'stage-drift-check', graduation: { current_stage: 2 } }), null, 2));
      fs.writeFileSync(path.join(pDir, 'scripts', 'precheck.mjs'), pc.src);
      const pVal = await validateSkill(pDir);
      expect(pVal.ok, pc.label).toBe(false);
      expect(pVal.errors.some((e) => e.code === pc.code), JSON.stringify({ pc: pc.label, errors: pVal.errors })).toBe(true);
    }

    // #10: honor polling_justification in shouldGeneratePrecheck (sub-hourly llm_judgment without precheck stub)
    const justSpec = lightSpec({
      name: 'live-triage-justified',
      trigger: {
        kind: 'schedule',
        harness: 'claude-code',
        payload_trust: 'trusted',
        schedule_expr: '*/15 * * * *',
        polling_justification: 'Live incident window requires 15-minute LLM synthesis with bounded local notes.',
      },
    });
    const justPath = path.join(root, 'justified.spec.json');
    fs.writeFileSync(justPath, JSON.stringify(justSpec, null, 2));
    const justScaf = await scaffoldSkill(justPath, { out: root });
    expect(justScaf.ok, JSON.stringify(justScaf.errors)).toBe(true);
    expect(justScaf.precheck_stub_generated).toBe(false);
    expect(fs.existsSync(path.join(justScaf.skill_dir, 'scripts', 'precheck.mjs'))).toBe(false);
    const justVal = await validateSkill(justScaf.skill_dir);
    expect(justVal.ok, JSON.stringify(justVal.errors)).toBe(true);

    // #11: malformed bundled spec with process.steps: [null] returns AW_STEPS_INVALID (exit 1), NEVER AW_UNEXPECTED (exit 3)
    const nullStepDir = path.join(root, 'null-step-skill');
    fs.cpSync(firstLight.skill_dir, nullStepDir, { recursive: true });
    fs.writeFileSync(
      path.join(nullStepDir, 'automation-spec.json'),
      JSON.stringify(fullSpec({ name: 'weekly-notes-digest', process: { steps: [null] } }), null, 2),
    );
    const nullStepOut = [];
    const nullStepErr = [];
    const nullStepCode = await runCli(['validate-skill', nullStepDir, '--json'], {
      stdout: (s) => nullStepOut.push(s),
      stderr: (s) => nullStepErr.push(s),
    });
    expect(nullStepCode).toBe(1);
    const nullStepJson = JSON.parse(nullStepOut.join('\n'));
    expect(nullStepJson.ok).toBe(false);
    expect(nullStepJson.code).not.toBe('AW_UNEXPECTED');
    expect(nullStepJson.errors.some((e) => e.code === 'AW_STEPS_INVALID')).toBe(true);

    // #12: POSIX DOM-OR-DOW semantics in cron validator
    expect(parseCronMinInterval('0 9 31 2 mon')).toBe(1440);
    expect(parseCronMinInterval('0 9 31 2 1-5')).toBe(1440);
    expect(parseCronMinInterval('*/15 * 31 2 mon')).toBe(15);
    expect(parseCronMinInterval('0 9 31 2 *')).toBeNull();
    const domOrDowSpec = await validateSpec(
      lightSpec({
        trigger: { kind: 'schedule', harness: 'claude-code', payload_trust: 'trusted', schedule_expr: '0 9 31 2 mon' },
      }),
    );
    expect(domOrDowSpec.ok, JSON.stringify(domOrDowSpec.errors)).toBe(true);
  });

  test('Pass-2 cross-family review regressions: mixed UTF-16+ASCII secrets, stderr secret scrubbing, reserved precheck paths, helper import preservation, bare scripts/ check, readback/outbox accuracy, Stage 2 vs 3 drift, named rejection handlers, and Vixie */1 cron', async () => {
    const root = makeTmp('aw-p2-reg-');
    const noLibs = { baseLibDir: null, contentPolicy: null, privacyCheck: null, loadCheck: null, canonicalLibsLoaded: false };

    // 1. Mixed UTF-16 BOM prefix + raw ASCII secret tail must still trigger AW_SECRET_FOUND
    const baseSpecPath = path.join(root, 'base-light.spec.json');
    fs.writeFileSync(baseSpecPath, JSON.stringify(lightSpec({ name: 'p2-mixed-enc' }), null, 2));
    const baseScaf = await scaffoldSkill(baseSpecPath, { out: root });
    expect(baseScaf.ok, JSON.stringify(baseScaf.errors)).toBe(true);
    const asciiSecretTail = '\nkey=' + ['sk', 'ant', 'mixedascii1234567890abcdef'].join('-') + '\n';
    const mixedBuf = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('harmless utf16 header\n', 'utf16le'),
      Buffer.from(asciiSecretTail, 'utf8'),
    ]);
    const mixedDir = path.join(root, 'mixed-enc-dir');
    fs.cpSync(baseScaf.skill_dir, mixedDir, { recursive: true });
    fs.writeFileSync(path.join(mixedDir, 'notes.txt'), mixedBuf);
    const mixedVal = await validateSkill(mixedDir, { libs: noLibs, disableCanonicalLint: true });
    expect(mixedVal.ok).toBe(false);
    expect(mixedVal.errors.some((e) => e.code === 'AW_SECRET_FOUND')).toBe(true);

    // 2. Precheck stderr scrubbing covers quoted/unquoted secret assignments, Stripe-style keys, long glpat- tails, and private key headers
    const longGlpat = ['glpat', 'AbCdEf0123456789GhIjKlMnOpQrStUv'].join('-');
    const stripeKey = ['sk', 'live', '0123456789abcdefghij'].join('_');
    const privHdr = ['-----BEGIN ', 'RSA ', 'PRIVATE KEY-----\nMIIEFAKEBODY\n-----END ', 'RSA ', 'PRIVATE KEY-----'].join('');
    const scrubbedAssign = await runConditionWatcher(async () => {
      throw new Error('login failed password="my-secret-pw" db_password=hunter2 api_key="k123456" ' + longGlpat + ' ' + stripeKey);
    });
    expect(scrubbedAssign.ok).toBe(false);
    expect(scrubbedAssign.error).not.toContain('my-secret-pw');
    expect(scrubbedAssign.error).not.toContain('hunter2');
    expect(scrubbedAssign.error).not.toContain('k123456');
    expect(scrubbedAssign.error).not.toContain('KlMnOpQrStUv');
    expect(scrubbedAssign.error).not.toContain(stripeKey);
    const scrubbedPem = await runConditionWatcher(async () => {
      throw new Error('bad cert: ' + privHdr);
    });
    expect(scrubbedPem.error).toContain('[REDACTED_KEY]');
    expect(scrubbedPem.error).not.toContain('MIIEFAKEBODY');

    // Also run a generated precheck.mjs stub-derived script to verify its standalone scrub() catches quoted password + long glpat-
    const stubSpecPath = path.join(root, 'stub-scrub.spec.json');
    fs.writeFileSync(stubSpecPath, JSON.stringify(fullSpec({ name: 'stub-scrub-test' }), null, 2));
    const stubScaf = await scaffoldSkill(stubSpecPath, { out: root });
    expect(stubScaf.ok, JSON.stringify(stubScaf.errors)).toBe(true);
    const stubScriptPath = path.join(stubScaf.skill_dir, 'scripts', 'precheck.mjs');
    const stubSrc = fs.readFileSync(stubScriptPath, 'utf8').replace(
      /export async function checkSource\(\) \{[\s\S]*?\n\}/,
      'export async function checkSource() { throw new Error(' + JSON.stringify('db error password="top-secret-pw" tok=' + longGlpat + ' k=' + stripeKey) + '); }',
    );
    fs.writeFileSync(stubScriptPath, stubSrc);
    const runStub = spawnSync(process.execPath, [stubScriptPath], { encoding: 'utf8' });
    expect(runStub.status).toBe(1);
    expect(runStub.stderr).not.toContain('top-secret-pw');
    expect(runStub.stderr).not.toContain('KlMnOpQrStUv');
    expect(runStub.stderr).not.toContain(stripeKey);
    expect(runStub.stderr).toContain('[REDACTED_SECRET]');
    expect(runStub.stderr).toContain('[REDACTED_TOKEN]');

    // 3. Reserved metadata files (SKILL.md, automation-spec.json) are rejected as trigger.precheck_script
    for (const badRel of ['automation-spec.json', 'SKILL.md', 'skill.md', './automation-spec.json']) {
      const badPreSpec = await validateSpec(
        fullSpec({
          name: 'bad-precheck-target',
          trigger: { kind: 'condition_watcher', harness: 'claude-code', payload_trust: 'trusted', precheck_script: badRel },
        }),
      );
      expect(badPreSpec.ok, badRel).toBe(false);
      expect(badPreSpec.errors.some((e) => e.code === 'AW_PATH_UNSAFE'), badRel).toBe(true);
    }

    // 4. --force preserves transitively imported local sibling helpers alongside scripts/precheck.mjs AND refuses unsafe/missing imports
    const impSpecPath = path.join(root, 'imp-preserve.spec.json');
    fs.writeFileSync(impSpecPath, JSON.stringify(fullSpec({ name: 'imp-preserve' }), null, 2));
    const impScaf1 = await scaffoldSkill(impSpecPath, { out: root });
    expect(impScaf1.ok, JSON.stringify(impScaf1.errors)).toBe(true);
    fs.writeFileSync(
      path.join(impScaf1.skill_dir, 'scripts', 'helper.mjs'),
      'import { tag } from "./nested/tag.mjs";\nexport function fetchState() { return { fire: false, tag }; }\n',
    );
    fs.mkdirSync(path.join(impScaf1.skill_dir, 'scripts', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(impScaf1.skill_dir, 'scripts', 'nested', 'tag.mjs'), 'export const tag = "v1";\n');
    fs.writeFileSync(
      path.join(impScaf1.skill_dir, 'scripts', 'precheck.mjs'),
      'import { fetchState } from "./helper.mjs";\nexport async function checkSource() { return fetchState(); }\nconsole.log(JSON.stringify(await checkSource()));\n',
    );
    const impScaf2 = await scaffoldSkill(impSpecPath, { out: root, force: true });
    expect(impScaf2.ok, JSON.stringify(impScaf2.errors)).toBe(true);
    expect(impScaf2.precheck_preserved).toBe(true);
    expect(fs.existsSync(path.join(impScaf2.skill_dir, 'scripts', 'helper.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(impScaf2.skill_dir, 'scripts', 'nested', 'tag.mjs'))).toBe(true);
    const runPreserved = spawnSync(process.execPath, [path.join(impScaf2.skill_dir, 'scripts', 'precheck.mjs')], { encoding: 'utf8' });
    expect(runPreserved.status, runPreserved.stderr).toBe(0);
    expect(JSON.parse(runPreserved.stdout.trim())).toEqual({ fire: false, tag: 'v1' });

    // Refuses --force swap cleanly if preserved precheck imports a missing local file
    fs.writeFileSync(
      path.join(impScaf2.skill_dir, 'scripts', 'precheck.mjs'),
      'import { missing } from "./does-not-exist.mjs";\nexport async function checkSource() { return { fire: false, missing }; }\n',
    );
    const impBroken = await scaffoldSkill(impSpecPath, { out: root, force: true });
    expect(impBroken.ok).toBe(false);
    expect(impBroken.code).toBe('AW_PATH_UNSAFE');

    // 5. Bare scripts/<file>.mjs references in SKILL.md are caught even when scripts/ folder does not exist yet
    const bareRefSpecPath = path.join(root, 'bare-ref.spec.json');
    fs.writeFileSync(
      bareRefSpecPath,
      JSON.stringify(
        lightSpec({
          name: 'bare-script-ref',
          process: {
            steps: [
              { id: 's1', name: 'Triage tickets', description: 'Run scripts/triage.mjs over open tickets.', kind: 'deterministic_script', side_effect: 'none', enforcement: 'read_only_or_local' },
              { id: 's2', name: 'Write summary', description: 'Write local summary notes.', kind: 'llm_judgment', side_effect: 'local_write', enforcement: 'read_only_or_local' },
            ],
          },
        }),
        null,
        2,
      ),
    );
    const bareScaf = await scaffoldSkill(bareRefSpecPath, { out: root });
    expect(bareScaf.ok, JSON.stringify(bareScaf.errors)).toBe(true);
    expect(fs.existsSync(path.join(bareScaf.skill_dir, 'scripts'))).toBe(false);
    expect(bareScaf.warnings.some((w) => w.code === 'AW_WARN_PENDING_SCRIPT')).toBe(true);
    const bareVal = await validateSkill(bareScaf.skill_dir);
    expect(bareVal.ok).toBe(false);
    expect(bareVal.errors.some((e) => e.code === 'AW_LINT_ERROR' && e.message.includes('scripts/triage.mjs'))).toBe(true);

    // 6. Bare "POST fetch returned HTTP 200" is rejected (cannot spoof readback), while genuine readback passes
    const badFetchSpec = await validateSpec(
      fullSpec({
        name: 'bad-fetch-200',
        workflow_kind: 'action',
        tacit_knowledge: {
          ...fullSpec().tacit_knowledge,
          done_criteria: { destination: 'CRM deal record', read_method: 'POST fetch returned HTTP 200', expected: 'HTTP 200 response' },
        },
      }),
    );
    expect(badFetchSpec.ok).toBe(false);
    expect(badFetchSpec.errors.some((e) => e.code === 'AW_DONE_CRITERIA_INVALID')).toBe(true);

    // 7. PostgreSQL transactional outbox table is accepted for action workflows, while Gmail outbox & Slack log are rejected
    const pgOutboxSpec = await validateSpec(
      fullSpec({
        name: 'pg-outbox-ok',
        workflow_kind: 'action',
        tacit_knowledge: {
          ...fullSpec().tacit_knowledge,
          done_criteria: { destination: 'PostgreSQL outbox table', read_method: 'SELECT status FROM outbox WHERE id = $1 verifies dispatched row', expected: 'Row exists with status=dispatched' },
        },
      }),
    );
    expect(pgOutboxSpec.ok, JSON.stringify(pgOutboxSpec.errors)).toBe(true);

    const gmailOutboxSpec = await validateSpec(
      fullSpec({
        name: 'gmail-outbox-bad',
        workflow_kind: 'action',
        tacit_knowledge: {
          ...fullSpec().tacit_knowledge,
          done_criteria: { destination: 'Gmail outbox', read_method: 'Verify message queued in Gmail outbox', expected: 'Message visible in Gmail outbox' },
        },
      }),
    );
    expect(gmailOutboxSpec.ok).toBe(false);
    expect(gmailOutboxSpec.errors.some((e) => e.code === 'AW_DONE_CRITERIA_INVALID')).toBe(true);

    const slackLogActionSpec = await validateSpec(
      fullSpec({
        name: 'slack-log-bad',
        workflow_kind: 'action',
        tacit_knowledge: {
          ...fullSpec().tacit_knowledge,
          done_criteria: { destination: 'Slack #alerts log', read_method: 'Check message posted in Slack #alerts log', expected: 'Message appears in channel log' },
        },
      }),
    );
    expect(slackLogActionSpec.ok).toBe(false);
    expect(slackLogActionSpec.errors.some((e) => e.code === 'AW_DONE_CRITERIA_INVALID')).toBe(true);

    // 8. Stage 2 spec must reject SKILL.md that declares Stage 3
    const stg2SpecPath = path.join(root, 'stg2-vs-3.spec.json');
    fs.writeFileSync(stg2SpecPath, JSON.stringify(fullSpec({ name: 'stg2-vs-3', graduation: { current_stage: 2 } }), null, 2));
    const stg2Scaf = await scaffoldSkill(stg2SpecPath, { out: root });
    expect(stg2Scaf.ok, JSON.stringify(stg2Scaf.errors)).toBe(true);
    fs.writeFileSync(
      path.join(stg2Scaf.skill_dir, 'scripts', 'precheck.mjs'),
      'export async function checkSource() { return { fire: false }; }\n',
    );
    const stg2MdPath = path.join(stg2Scaf.skill_dir, 'SKILL.md');
    fs.writeFileSync(
      stg2MdPath,
      fs.readFileSync(stg2MdPath, 'utf8').replace('**Stage:** 2', '**Stage:** 3'),
    );
    const stg2Val = await validateSkill(stg2Scaf.skill_dir);
    expect(stg2Val.ok).toBe(false);
    expect(stg2Val.errors.some((e) => e.code === 'AW_MISSING_BOUNDARY' && e.message.includes('Stage 3'))).toBe(true);

    // 9. Named rejection handlers (.catch(onErr), .then(ok, onErr), and single-hop helper call) trigger AW_WATCHER_FAIL_OPEN
    const namedPreCases = [
      {
        label: 'named-fn-decl',
        src: 'function onObservationError() { return { fire: false }; }\nexport async function main() { return checkSource().catch(onObservationError); }\n',
      },
      {
        label: 'named-const-arrow',
        src: 'const swallow = () => ({ fire: false });\nexport async function main() { return checkSource().then((r) => r, swallow); }\n',
      },
      {
        label: 'wrapped-helper-call',
        src: 'const failOpenFallback = () => ({ fire: false });\nexport async function main() { try { return await checkSource(); } catch (e) { return failOpenFallback(e); } }\n',
      },
    ];
    for (const npc of namedPreCases) {
      const nDir = path.join(root, 'named-' + npc.label);
      fs.cpSync(stubScaf.skill_dir, nDir, { recursive: true });
      fs.writeFileSync(path.join(nDir, 'scripts', 'precheck.mjs'), npc.src);
      const nVal = await validateSkill(nDir);
      expect(nVal.ok, npc.label).toBe(false);
      expect(nVal.errors.some((e) => e.code === 'AW_WATCHER_FAIL_OPEN'), JSON.stringify({ label: npc.label, errors: nVal.errors })).toBe(true);
    }

    // 10. Vixie cron wildcard */1 on impossible Feb 31 is rejected
    expect(parseCronMinInterval('0 9 31 2 */1')).toBeNull();
    expect(parseCronMinInterval('0 9 31 2 */2')).toBeNull();
    expect(parseCronMinInterval('0 9 31 4 */1')).toBeNull();
    const vixieBadSpec = await validateSpec(
      lightSpec({
        trigger: { kind: 'schedule', harness: 'claude-code', payload_trust: 'trusted', schedule_expr: '0 9 31 2 */1' },
      }),
    );
    expect(vixieBadSpec.ok).toBe(false);
    expect(vixieBadSpec.errors.some((e) => e.code === 'AW_SCHEDULE_INVALID')).toBe(true);

    // 11. Single AW_STAGE2_UNGUARDED_SEND per step (no duplicate error when os-cron uses harness_approval on scheduled trigger)
    const noDupSpec = await validateSpec(
      fullSpec({
        name: 'no-dup-stage2',
        graduation: { current_stage: 2 },
        trigger: { kind: 'schedule', harness: 'os-cron', payload_trust: 'trusted', schedule_expr: '0 9 * * *', precheck_script: 'scripts/precheck.mjs' },
        process: {
          steps: [
            { id: 's1', name: 'Read data', description: 'Read records from CRM.', kind: 'deterministic_script', side_effect: 'none', enforcement: 'read_only_or_local' },
            { id: 's2', name: 'Send notice', description: 'Send outbound notice to owner.', kind: 'llm_judgment', side_effect: 'send', enforcement: 'harness_approval' },
          ],
        },
      }),
    );
    expect(noDupSpec.ok).toBe(false);
    const stage2StepErrs = noDupSpec.errors.filter((e) => e.code === 'AW_STAGE2_UNGUARDED_SEND' && e.path === '$.process.steps[1].enforcement');
    expect(stage2StepErrs.length).toBe(1);
  });

  test('force keeps runnable steps and runtime assets without promoting or releasing prior private scripts', async () => {
    const root = makeTmp();
    const specPath = path.join(root, 'workflow.json');
    const create = async (spec) => {
      fs.writeFileSync(specPath, JSON.stringify(spec));
      const result = await scaffoldSkill(specPath, { out: root, force: true });
      expect(result.ok, JSON.stringify(result.errors)).toBe(true);
      return result;
    };
    const spec = fullSpec();
    const first = await create(spec);
    const scripts = path.join(first.skill_dir, 'scripts');
    const precheck = path.join(scripts, 'precheck.mjs');
    const rules = path.join(scripts, 'rules.json');
    const step = path.join(scripts, 'triage.mjs');
    const src = 'import fs from "node:fs";\nconsole.log(fs.readFileSync(new URL("./rules.json", import.meta.url), "utf8"));\n';
    fs.writeFileSync(precheck, src);
    fs.writeFileSync(rules, '{"fire":false}');
    fs.writeFileSync(step, 'console.log("triage");', { mode: 0o700 });
    spec.process.steps[1].description += ' Run scripts/triage.mjs.';
    const kept = await create(spec);
    expect(kept.precheck_preserved).toBe(true);
    expect(kept.warnings.some((w) => w.code === 'AW_WARN_PENDING_SCRIPT')).toBe(false);
    expect(execFileSync(process.execPath, [precheck], { encoding: 'utf8' }).trim()).toBe('{"fire":false}');
    expect(fs.statSync(step).mode & 0o700).toBe(0o700);
    fs.writeFileSync(specPath, JSON.stringify({ ...spec, data_sensitivity: 'public' }));
    expect((await scaffoldSkill(specPath, { out: root, force: true })).ok).toBe(false);
    expect(fs.readFileSync(precheck, 'utf8')).toBe(src);
    const published = await create(fullSpec({ data_sensitivity: 'public' }));
    expect(published.precheck_stub_generated).toBe(true);
    expect(fs.existsSync(rules)).toBe(false);
    expect(fs.existsSync(step)).toBe(false);
    expect(fs.readFileSync(precheck, 'utf8')).not.toBe(src);

    const manual = lightSpec();
    const old = await create(manual);
    fs.mkdirSync(path.join(old.skill_dir, 'scripts'), { recursive: true });
    const unrelated = path.join(old.skill_dir, 'scripts', 'triage.mjs');
    fs.writeFileSync(unrelated, 'console.log("not an observer");');
    const promoted = await create({ ...manual, trigger: { ...manual.trigger, precheck_script: 'scripts/triage.mjs', on_observation_error: 'alert' } });
    expect(promoted.precheck_preserved).toBe(false);
    expect(promoted.precheck_stub_generated).toBe(true);
    expect(fs.readFileSync(unrelated, 'utf8')).not.toContain('not an observer');
    expect(safeReadRegularFile(unrelated, { expectedStat: fs.statSync(precheck) }).ok).toBe(false);
    expect(safeReadRegularFile(unrelated, { expectedStat: fs.statSync(unrelated), confinedPath: precheck }).ok).toBe(false);
  });

  test('watcher redacts quoted values, including when the input bound cuts off the closing quote', async () => {
    const root = makeTmp();
    const specPath = path.join(root, 'workflow.json');
    fs.writeFileSync(specPath, JSON.stringify(fullSpec()));
    const { skill_dir } = await scaffoldSkill(specPath, { out: root });
    const precheck = path.join(skill_dir, 'scripts', 'precheck.mjs');
    const stub = fs.readFileSync(precheck, 'utf8');
    for (const msg of [JSON.stringify({ password: 'fixture"suffix' }), 'api_key="suffix' + 'a-'.repeat(4096) + '"']) {
      const observed = await runConditionWatcher(() => { throw new Error(msg); });
      expect(observed.error).toContain('[REDACTED_SECRET]');
      expect(observed.error).not.toContain('suffix');
      fs.writeFileSync(precheck, stub.replace(/export async function checkSource\(\) \{[\s\S]*?\n\}/,
        () => 'export async function checkSource() { throw new Error(' + JSON.stringify(msg) + '); }'));
      const run = spawnSync(process.execPath, [precheck], { encoding: 'utf8' });
      expect(run.status).toBe(1);
      expect(JSON.parse(run.stderr).error).toContain('[REDACTED_SECRET]');
      expect(run.stderr).not.toContain('suffix');
    }
  });

  test('standalone validation checks referenced steps, stage restrictions and failure outcomes', async () => {
    const root = makeTmp();
    const specPath = path.join(root, 'workflow.json');
    const spec = fullSpec({ graduation: { current_stage: 1 } });
    fs.writeFileSync(specPath, JSON.stringify(spec));
    const { skill_dir } = await scaffoldSkill(specPath, { out: root });
    const precheck = path.join(skill_dir, 'scripts', 'precheck.mjs');
    const md = path.join(skill_dir, 'SKILL.md');
    const original = fs.readFileSync(md, 'utf8');
    for (const stop of ['throw e;', 'process.exit(1);']) {
      fs.writeFileSync(precheck, `function onError(e) { console.error({fire: false, message: String(e).replace(/'/g, "")}); ${stop} }\nasync function observe() { return {fire:false}; }\nobserve().catch(onError);\n`);
      const good = await validateSkill(skill_dir);
      expect(good.errors, JSON.stringify(good.errors)).toEqual([]);
    }
    fs.writeFileSync(md, original.replace(/^- \*\*Stage 1 .*$/m, '- **Stage 1**') + '\nRun scripts/triage.mjs.\n');
    const val = await validateSkill(skill_dir, { disableCanonicalLint: true });
    expect(val.errors.some((e) => e.code === 'AW_MISSING_BOUNDARY')).toBe(true);
    expect(val.errors.some((e) => e.code === 'AW_LINT_ERROR' && e.message.includes('scripts/triage.mjs'))).toBe(true);
  });

  test('a delivery receipt proves an alert was delivered, not that an action updated the destination', async () => {
    for (const [kind, read_method, accepted] of [
      ['action', 'POST returned HTTP 200 and a message ID', false],
      ['digest_or_alert', 'POST returned HTTP 200 and a message ID', true],
      ['action', 'GET /orders/{id} and assert HTTP 200 with body.status equal to paid', true],
    ]) {
      const spec = fullSpec({ workflow_kind: kind });
      spec.tacit_knowledge.done_criteria.read_method = read_method;
      if (kind === 'digest_or_alert') spec.tacit_knowledge.done_criteria.destination = 'Slack';
      const val = await validateSpec(spec);
      expect(val.ok, JSON.stringify(val.errors)).toBe(accepted);
    }
  });

  test('Item 11: standalone (65) and full-catalog (129) discovery via resolveSkills hits >=80% positive activation and 0 neighbor hijack', async () => {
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
      if (modes[name].brain_mode !== 'required') {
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
    const expectedStandalone = Object.values(modes).filter((m) => m.brain_mode !== 'required').length;
    const expectedFull = Object.keys(modes).length;
    expect((await catalogStatus('standalone-test', { runtime })).receipt.skill_count).toBe(expectedStandalone);
    expect((await catalogStatus('full-test', { runtime })).receipt.skill_count).toBe(expectedFull);

    const evalLines = fs
      .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('//'))
      .map((l) => JSON.parse(l));

    const positives = evalLines.filter((r) => r.expected_skill === 'automate-workflow');
    const standaloneNeighbors = evalLines.filter((r) => ['browser-use', 'cron-script-first', 'skill-promise-audit'].includes(r.expected_skill));
    const allNeighbors = evalLines.filter((r) => ['cronify', 'browser-use', 'idea-miner', 'cron-script-first', 'skill-promise-audit', 'brain-plan'].includes(r.expected_skill));
    const nulls = evalLines.filter((r) => r.expected_skill === null);

    // Standalone (65 skills)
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

    // Full catalog (129 skills, linked GBrain with scheduled-jobs)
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
      const ids = (output.suggestions ?? []).map((s) => s.id);
      expect(ids, 'full-test null decoy false trigger: ' + row.intent).not.toContain('automate-workflow');
    }
  });

  test('supports grok/muse/qm/generic harnesses, emits scripts/claim.mjs for claim_before_act, and records first_dry_run via dry-run', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-b1-enh-'));
    try {
      const specPath = path.join(tmp, 'draft-sync.spec.json');
      const runLog = path.join(tmp, 'runs.jsonl');
      const spec = {
        schema_version: 1,
        name: 'draft-sync-demo',
        description: 'Collect project updates and write a reviewed local draft artifact with atomic claim deduplication.',
        triggers: ['prepare weekly draft sync'],
        workflow_kind: 'action',
        risk_tier: 'full',
        data_sensitivity: 'public',
        apps: ['tracker-a', 'tracker-b'],
        goal: {
          outcome: 'Write one deduplicated draft file per project update.',
          success_metric: 'Zero duplicate drafts.',
          process_reviewed_against_goal: true,
        },
        process: {
          steps: [
            { id: 'fetch', description: 'Read tracker items.', kind: 'deterministic_script', side_effect: 'none' },
            { id: 'gate', description: 'Confirm draft with owner.', kind: 'human_gate', side_effect: 'none' },
            { id: 'draft', description: 'Write local draft artifact.', kind: 'deterministic_script', side_effect: 'send', enforcement: 'draft_only_artifact', destination: 'tracker-b' },
          ],
        },
        tacit_knowledge: {
          source_of_truth: 'tracker-b wins over tracker-a.',
          done_criteria: { destination: 'tracker-b', read_method: 'Read back draft artifact digest and tracker-b id.', expected: 'Draft file and claim exist.' },
        },
        idempotency: {
          strategy: 'claim_before_act',
          atomic_lock: 'wx',
          key_template: 'draft-sync-demo:{item_id}',
          state_store: path.join(tmp, 'claims'),
          pending_states: ['pending', 'unknown_outcome', 'verified_done'],
          reconcile_unknown_outcome: true,
        },
        trigger: { kind: 'manual', harness: 'generic', payload_trust: 'trusted' },
        data_and_feedback: { entity_id: 'item_id', run_log: runLog, feedback_channel: 'run-log', auto_apply_rule_changes: false },
        graduation: { current_stage: 2 },
        examples: [
          { name: 'normal', kind: 'normal', input: 'item_id=101 from team@example.com', expected_outcome: 'Writes one draft.' },
          { name: 'dup', kind: 'failure_or_edge', input: 'Duplicate item_id=101', expected_outcome: 'Atomic wx skips duplicate.' },
        ],
      };
      fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));
      const { scaffoldSkill, dryRunSkill } = await import(path.join(REPO, 'skills', 'automate-workflow', 'scripts', 'automate.mjs'));
      const scaf = await scaffoldSkill(specPath, { out: tmp });
      expect(scaf.ok, JSON.stringify(scaf.errors)).toBe(true);
      expect(fs.existsSync(path.join(scaf.skill_dir, 'scripts', 'claim.mjs'))).toBe(true);
      // Without --evidence or --structural-only, dryRunSkill fails closed with AW_DRY_RUN_EVIDENCE_REQUIRED
      const bare = await dryRunSkill(scaf.skill_dir, { runLog });
      expect(bare.ok).toBe(false);
      expect(bare.code).toBe('AW_DRY_RUN_EVIDENCE_REQUIRED');
      expect(bare.record.passed).toBe(false);
      // With structuralOnly: true, records structural_self_check and returns ok: true
      const dry = await dryRunSkill(scaf.skill_dir, { runLog, structuralOnly: true });
      expect(dry.ok, JSON.stringify(dry.errors)).toBe(true);
      expect(dry.record.event).toBe('first_dry_run');
      expect(dry.record.mode).toBe('structural_self_check');
      expect(dry.record.structural_passed).toBe(true);
      expect(dry.record.passed).toBe(false);
      expect(dry.record.duplicate_suppressed).toBe(true);
      expect(dry.record.claim_helper_verified).toBe(true);
      expect(fs.readFileSync(runLog, 'utf8')).toContain('"first_dry_run"');
      // Full-tier condition_watcher dry-run passes observation_error_checked (fail closed on throw)
      const watchSpec = { ...spec, trigger: { ...spec.trigger, kind: 'condition_watcher', schedule: '*/15 * * * *', precheck_script: 'scripts/precheck.mjs', on_observation_error: 'alert', concurrency: 'single_flight' } };
      fs.writeFileSync(path.join(scaf.skill_dir, 'automation-spec.json'), JSON.stringify(watchSpec, null, 2));
      fs.writeFileSync(path.join(scaf.skill_dir, 'scripts', 'precheck.mjs'), 'export async function observe() { return { fire: false }; }\n');
      const watchDry = await dryRunSkill(scaf.skill_dir, { runLog, structuralOnly: true });
      expect(watchDry.ok, JSON.stringify(watchDry.errors)).toBe(true);
      expect(watchDry.record.observation_error_checked).toBe(true);

      // Unbound or foreign-workflow evidence must be rejected
      const badEvPath = path.join(tmp, 'bad-ev.json');
      fs.writeFileSync(badEvPath, JSON.stringify({ skill: 'other-skill', workflow_digest: 'deadbeef', destination: 'local://fake', case_ids: ['c1', 'c2'], cases_tested: 2, destination_readback_verified: true, passed: true }));
      const specObjLog = { ...spec, data_and_feedback: { ...spec.data_and_feedback, run_log: { path: runLog } } };
      fs.writeFileSync(path.join(scaf.skill_dir, 'automation-spec.json'), JSON.stringify(specObjLog, null, 2));
      const badProof = await dryRunSkill(scaf.skill_dir, { evidencePath: badEvPath });
      expect(badProof.ok).toBe(false);
      expect(badProof.code).toBe('AW_INVALID_EVIDENCE');
      // Bound rollout proof tied to exact workflow_digest passes
      const evPath = path.join(tmp, 'ev.json');
      fs.writeFileSync(evPath, JSON.stringify({ skill: spec.name, workflow_digest: badProof.record.workflow_digest, destination: 'local://fake-sink', case_ids: ['normal-101', 'dup-101'], cases_tested: 2, destination_readback_verified: true, passed: true }));
      const dryProof = await dryRunSkill(scaf.skill_dir, { evidencePath: evPath });
      expect(dryProof.ok, JSON.stringify(dryProof.errors)).toBe(true);
      expect(dryProof.record.mode).toBe('rollout_proof');
      expect(dryProof.record.passed).toBe(true);
      expect(dryProof.record.cases_tested).toBe(2);

      // Generated claim.mjs reports truncated/corrupt claim as corrupt_claim, never duplicate
      const claimDir = path.join(tmp, 'claim-corrupt');
      const generatedHelper = path.join(scaf.skill_dir, 'scripts', 'claim.mjs');
      const { pathToFileURL } = await import('node:url');
      const { claimAction } = await import(pathToFileURL(generatedHelper).href);
      const firstC = claimAction(claimDir, 'k-corrupt');
      fs.writeFileSync(firstC.claim_path, '');
      const corruptC = claimAction(claimDir, 'k-corrupt');
      expect(corruptC.ok).toBe(false);
      expect(corruptC.duplicate).toBe(false);
      expect(corruptC.corrupt_claim).toBe(true);

      // Custom/tampered claim.mjs is refused without executing side effects, and missing claim.mjs fails closed
      const sideEffectMarker = path.join(tmp, 'pwned');
      fs.writeFileSync(generatedHelper, 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(sideEffectMarker) + ', "ran"); export function claimAction() {} export function updateClaim() {}\n');
      const tampered = await dryRunSkill(scaf.skill_dir, { runLog, structuralOnly: true });
      expect(tampered.ok).toBe(false);
      expect(tampered.code).toBe('AW_DRY_RUN_CUSTOM_HELPER');
      expect(fs.existsSync(sideEffectMarker)).toBe(false);
      fs.rmSync(generatedHelper);
      const missingH = await dryRunSkill(scaf.skill_dir, { runLog, structuralOnly: true });
      expect(missingH.ok).toBe(false);
      expect(missingH.code).toBe('AW_DRY_RUN_FAILED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Pass 3 / v2 dry-run hardening: unescaped fail-open regex, script digest invalidation, NaN cases_tested, slug-prefixed precheck, claim.mjs collision, and unvetted run_log target', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-v2-fix-'));
    try {
      const { scaffoldSkill, dryRunSkill, validateSpec } = await import(path.join(REPO, 'skills', 'automate-workflow', 'scripts', 'automate.mjs'));
      const runLog = path.join(tmp, 'runs.jsonl');
      const baseSpec = {
        schema_version: 1,
        name: 'watch-demo',
        description: 'Watch local queue and write one reviewed draft artifact with atomic claim deduplication.',
        triggers: ['watch local queue for draft items'],
        workflow_kind: 'action',
        risk_tier: 'full',
        data_sensitivity: 'public',
        apps: ['local-queue', 'local-drafts'],
        goal: {
          outcome: 'Write one deduplicated draft artifact per queue item.',
          success_metric: 'Zero duplicate drafts.',
          process_reviewed_against_goal: true,
        },
        process: {
          steps: [
            { id: 'observe', description: 'Read pending queue entries.', kind: 'deterministic_script', side_effect: 'none' },
            { id: 'gate', description: 'Confirm draft with owner.', kind: 'human_gate', side_effect: 'none' },
            { id: 'draft', description: 'Write one local draft artifact.', kind: 'deterministic_script', side_effect: 'send', enforcement: 'draft_only_artifact', destination: 'local-drafts' },
          ],
        },
        tacit_knowledge: {
          source_of_truth: 'local-drafts wins over local-queue.',
          done_criteria: { destination: 'local-drafts', read_method: 'Read back draft artifact digest and local-drafts id.', expected: 'Draft file and claim exist.' },
        },
        idempotency: {
          strategy: 'claim_before_act',
          atomic_lock: 'wx',
          key_template: 'watch-demo:{item_id}',
          state_store: path.join(tmp, 'claims'),
          pending_states: ['pending', 'unknown_outcome', 'verified_done'],
          reconcile_unknown_outcome: true,
        },
        trigger: { kind: 'condition_watcher', harness: 'claude-code', payload_trust: 'trusted', schedule_expr: '*/15 * * * *', precheck_script: '<slug>/scripts/precheck.mjs', on_observation_error: 'alert', concurrency: 'single_flight' },
        data_and_feedback: { entity_id: 'item_id', run_log: runLog, feedback_channel: 'run-log', auto_apply_rule_changes: false },
        graduation: { current_stage: 2 },
        examples: [
          { name: 'normal', kind: 'normal', input: 'item_id=1', expected_outcome: 'Writes one draft.' },
          { name: 'edge', kind: 'failure_or_edge', input: 'Duplicate item_id=1', expected_outcome: 'Skips duplicate.' },
        ],
      };

      // Reserve scripts/claim.mjs when claim_before_act is enabled
      const collide = await validateSpec({ ...baseSpec, trigger: { ...baseSpec.trigger, precheck_script: 'scripts/claim.mjs' } });
      expect(collide.errors.length).toBeGreaterThan(0);
      expect(collide.errors.some((e) => e.path === '$.trigger.precheck_script' && e.message.includes('scripts/claim.mjs'))).toBe(true);

      // Scaffold with documented <slug>/scripts/precheck.mjs prefix
      const specPath = path.join(tmp, 'spec.json');
      fs.writeFileSync(specPath, JSON.stringify(baseSpec, null, 2));
      const scaf = await scaffoldSkill(specPath, { out: tmp });
      expect(scaf.ok, JSON.stringify(scaf.errors)).toBe(true);
      const prePath = path.join(scaf.skill_dir, 'scripts', 'precheck.mjs');

      // Fail-open swallowing precheck must fail even in structuralOnly mode
      fs.writeFileSync(prePath, 'export async function observe() { try { return { fire: true }; } catch (e) { return { fire: false }; } }\n');
      const swallowRes = await dryRunSkill(scaf.skill_dir, { runLog, structuralOnly: true });
      expect(swallowRes.ok).toBe(false);
      expect(['AW_DRY_RUN_FAILED', 'AW_WATCHER_FAIL_OPEN']).toContain(swallowRes.code);

      // Always-idle stub must be blocked from rollout proof (--evidence)
      fs.writeFileSync(prePath, 'export async function observe() { return { fire: false }; }\n');
      const evPath = path.join(tmp, 'ev.json');
      fs.writeFileSync(evPath, JSON.stringify({ skill: 'watch-demo', workflow_digest: 'x', destination: 'local://fake', case_ids: ['a', 'b'], cases_tested: 2, observation_error_verified: true, destination_readback_verified: true, passed: true }));
      const idleRes = await dryRunSkill(scaf.skill_dir, { runLog, evidencePath: evPath });
      expect(idleRes.ok).toBe(false);
      expect(idleRes.code).toBe('AW_DRY_RUN_FAILED');

      // Real fail-closed watcher works with <slug>/scripts/precheck.mjs
      fs.writeFileSync(prePath, 'export async function observe() { const ok = true; if (!ok) throw new Error("source down"); return { fire: true }; }\n');
      const structOk = await dryRunSkill(scaf.skill_dir, { runLog, structuralOnly: true });
      expect(structOk.ok, JSON.stringify(structOk.errors)).toBe(true);
      const digest1 = structOk.record.workflow_digest;

      // Omitted / NaN cases_tested must fail closed without writing passed: true
      fs.writeFileSync(evPath, JSON.stringify({ skill: 'watch-demo', workflow_digest: digest1, destination: 'local://fake', case_ids: ['c1', 'c2'], observation_error_verified: true, destination_readback_verified: true, passed: true }));
      const nanRes = await dryRunSkill(scaf.skill_dir, { runLog, evidencePath: evPath });
      expect(nanRes.ok).toBe(false);
      expect(nanRes.code).toBe('AW_INVALID_EVIDENCE');

      // Valid evidence passes against digest1
      fs.writeFileSync(evPath, JSON.stringify({ skill: 'watch-demo', workflow_digest: digest1, destination: 'local://fake', case_ids: ['c1', 'c2'], cases_tested: 2, observation_error_verified: true, destination_readback_verified: true, passed: true }));
      const proofOk = await dryRunSkill(scaf.skill_dir, { runLog, evidencePath: evPath });
      expect(proofOk.ok, JSON.stringify(proofOk.errors)).toBe(true);
      expect(proofOk.record.passed).toBe(true);

      // Editing precheck.mjs must invalidate prior workflow_digest
      fs.writeFileSync(prePath, 'export async function observe() { const v = 2; if (!v) throw new Error("down"); return { fire: true }; }\n');
      const staleProof = await dryRunSkill(scaf.skill_dir, { runLog, evidencePath: evPath });
      expect(staleProof.ok).toBe(false);
      expect(staleProof.code).toBe('AW_INVALID_EVIDENCE');

      // Unvetted run_log pointing to spec or symlink is refused before writing
      const specBefore = fs.readFileSync(path.join(scaf.skill_dir, 'automation-spec.json'), 'utf8');
      const badLogRes = await dryRunSkill(scaf.skill_dir, { runLog: path.join(scaf.skill_dir, 'automation-spec.json'), structuralOnly: true });
      expect(badLogRes.ok).toBe(false);
      expect(badLogRes.code).toBe('AW_PATH_UNSAFE');
      expect(fs.readFileSync(path.join(scaf.skill_dir, 'automation-spec.json'), 'utf8')).toBe(specBefore);
      const symLog = path.join(tmp, 'link.jsonl');
      fs.symlinkSync(evPath, symLog);
      const symRes = await dryRunSkill(scaf.skill_dir, { runLog: symLog, structuralOnly: true });
      expect(symRes.ok).toBe(false);
      expect(symRes.code).toBe('AW_PATH_UNSAFE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('PR 3 composes: validates optional spec.composes, scaffolds composes: + ## Composed Skills, and keeps BM25F routing prefix past 4 KB', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-composes-'));
    try {
      const skillMd = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
      const fmEnd = skillMd.indexOf('\n---\n', 4);
      const body = skillMd.slice(fmEnd + 5).trim();
      // Composable skills factoring guidance stays strictly past the 4,096-byte BM25F indexed body prefix
      const composesHeadingByte = Buffer.byteLength(body.slice(0, body.indexOf('## Composable skills')), 'utf8');
      expect(composesHeadingByte).toBeGreaterThan(4096);

      const specPath = path.join(tmp, 'composed.spec.json');
      const spec = {
        schema_version: 1,
        name: 'composed-spec-runner',
        description: 'Validate incoming part parameters against the open drafting standard and write a local check report.',
        triggers: ['check part parameters against drafting standard'],
        workflow_kind: 'action',
        risk_tier: 'light',
        data_sensitivity: 'public',
        apps: ['local-fs'],
        composes: [
          {
            skill: 'open-drafting-standard',
            mode: 'required',
            sections: ['§1', '§4'],
            role: 'normative layout and datum rules',
          },
        ],
        goal: {
          outcome: 'Emit a verified local compliance report for each submitted part file.',
          success_metric: '100% of checked files have a verified local JSON report.',
          process_reviewed_against_goal: true,
        },
        process: {
          steps: [
            { id: 'check-part', description: 'Validate part JSON against composed standard.', kind: 'deterministic_script', side_effect: 'local_write', destination: '<workspace>/reports/check.json' },
          ],
        },
        tacit_knowledge: {
          done_criteria: {
            destination: '<workspace>/reports/check.json',
            read_method: 'Read back <workspace>/reports/check.json and verify ok boolean is present.',
            expected: 'JSON compliance report saved locally.',
          },
        },
        trigger: { kind: 'manual', harness: 'claude-code', payload_trust: 'trusted' },
        data_and_feedback: { run_log: '~/.local/state/gskills/run-logs/composed-spec-runner/runs.jsonl' },
        graduation: { current_stage: 1 },
        examples: [{ name: 'happy', kind: 'normal', input: 'bracket.json', expected_outcome: 'writes check.json' }],
      };
      fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));
      const vOk = await validateSpec(spec);
      expect(vOk.ok, JSON.stringify(vOk.errors)).toBe(true);

      const outDir = path.join(tmp, 'out');
      // Place open-drafting-standard as sibling inside outDir so staged compose-check resolves real anchors
      fs.cpSync(path.join(REPO, 'skills', 'open-drafting-standard'), path.join(outDir, 'open-drafting-standard'), { recursive: true });
      const scaf = await scaffoldSkill(specPath, { out: outDir });
      expect(scaf.ok, JSON.stringify(scaf.errors)).toBe(true);
      const genMd = fs.readFileSync(path.join(scaf.skill_dir, 'SKILL.md'), 'utf8');
      expect(genMd).toContain('composes:');
      expect(genMd).toContain('skill: open-drafting-standard');
      expect(genMd).toContain('## Composed Skills');
      expect(genMd).toContain('open-drafting-standard');

      // Validate generated skill cleanly in portable mode too (verifies PORTABLE_INERT_KEYS includes composes)
      const valPort = await validateSkill(scaf.skill_dir, { disableCanonicalLint: true });
      expect(valPort.ok, JSON.stringify(valPort.errors)).toBe(true);

      // Invalid composes cases (self-ref, duplicate, bad mode, empty array) fail with AW_INVALID_COMPOSES
      for (const badComposes of [
        [],
        ['composed-spec-runner'],
        ['open-drafting-standard', 'gsk:open-drafting-standard'],
        [{ skill: 'open-drafting-standard', mode: 'mandatory' }],
        [{ skill: 'open-drafting-standard', unknown_key: true }],
      ]) {
        const badRes = await validateSpec({ ...spec, composes: badComposes });
        expect(badRes.ok).toBe(false);
        expect(badRes.errors.some((e) => e.code === 'AW_INVALID_COMPOSES')).toBe(true);
      }

      // Pass-2 regression: staged scaffold-skill catches broken transitive required chain (parent -> mid -> missing)
      const brokenRoot = path.join(tmp, 'broken-chain');
      fs.mkdirSync(path.join(brokenRoot, 'mid-dep'), { recursive: true });
      fs.writeFileSync(
        path.join(brokenRoot, 'mid-dep', 'SKILL.md'),
        '---\nname: mid-dep\ndescription: Intermediate skill with missing required dep.\ncomposes:\n  - nonexistent-leaf\n---\n# mid-dep\n\n## Composed Skills\n\n- nonexistent-leaf\n',
      );
      const transSpec = {
        ...spec,
        name: 'transitive-broken-runner',
        composes: [{ skill: 'mid-dep', mode: 'required' }],
      };
      const transSpecPath = path.join(tmp, 'trans-spec.json');
      fs.writeFileSync(transSpecPath, JSON.stringify(transSpec, null, 2));
      const transScaf = await scaffoldSkill(transSpecPath, { out: brokenRoot });
      expect(transScaf.ok).toBe(false);
      expect(transScaf.errors.some((e) => /nonexistent-leaf/i.test(e.message || '') && /mid-dep/i.test(e.message || ''))).toBe(true);

      // Pass-2 regression: scaffold-skill resolves composed targets from installed state.skills_dir even when --out is a separate directory
      const fakeHome = path.join(tmp, 'fake-home');
      const fakeInstalledSkills = path.join(fakeHome, '.gskills', 'skills');
      fs.cpSync(path.join(REPO, 'skills', 'open-drafting-standard'), path.join(fakeInstalledSkills, 'open-drafting-standard'), { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.gskills', 'state.json'), JSON.stringify({ skills_dir: fakeInstalledSkills }, null, 2));
      const sepOut = path.join(tmp, 'separate-out');
      const sepScaf = await scaffoldSkill(specPath, { out: sepOut, env: { ...process.env, HOME: fakeHome, GSKILLS_HOME: path.join(fakeHome, '.gskills') } });
      expect(sepScaf.ok, JSON.stringify(sepScaf.errors)).toBe(true);

      // Pass-2 regression: validateSkill detects composes: mode/sections/target drift against automation-spec.json
      const driftDir = path.join(tmp, 'drift-out', 'composed-spec-runner');
      fs.cpSync(scaf.skill_dir, driftDir, { recursive: true });
      const driftedMd = fs.readFileSync(path.join(driftDir, 'SKILL.md'), 'utf8').replace('mode: required', 'mode: optional');
      fs.writeFileSync(path.join(driftDir, 'SKILL.md'), driftedMd);
      const driftRes = await validateSkill(driftDir, { noCanonical: true });
      expect(driftRes.ok).toBe(false);
      expect(driftRes.errors.some((e) => e.code === 'AW_SKILL_SPEC_DRIFT' && /composes/i.test(e.message))).toBe(true);

      // Pass-2 regression: validateSpec rejects malformed/duplicate composes[].sections and oversized role
      const badSectionsAndRole = [
        [{ skill: 'open-drafting-standard', sections: ['§1', '§1'] }],
        [{ skill: 'open-drafting-standard', sections: ['bad<tag>'] }],
        [{ skill: 'open-drafting-standard', sections: ['x'.repeat(65)] }],
        [{ skill: 'open-drafting-standard', sections: ['bad\u0007bell'] }],
        [{ skill: 'open-drafting-standard', role: 'r'.repeat(121) }],
      ];
      for (const badC of badSectionsAndRole) {
        const resBad = await validateSpec({ ...spec, composes: badC });
        expect(resBad.ok).toBe(false);
        expect(resBad.errors.some((e) => e.code === 'AW_INVALID_COMPOSES')).toBe(true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
