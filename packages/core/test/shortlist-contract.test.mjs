import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SHORTLIST_CONTRACT_VERSION,
  SHORTLIST_REPRESENTATION_MODES,
  SHORTLIST_SELECTION_DEFAULT_OPT_IN,
  buildDirectionAShortlistPrompt,
  buildSkillIndex,
  enforceDeterministicShortlistPolicy,
  extractTurnConstraints,
  isDirectionAShortlistOptInEnabled,
  openCatalog,
  toUserPromptHookEnvelope,
} from '../dist/resolver/index.js';
import { runtime } from './runtime.mjs';

const SAMPLE_CANDIDATES = [
  {
    id: 'statistical-analysis',
    name: 'Statistical Analysis',
    description: 'Run hypothesis tests, confidence intervals, and power analysis on structured CSV experiment datasets.',
    triggers: ['hypothesis test', 'p-value analysis'],
    score: 9.4,
    composed_required: [{ id: 'csv-schema-check', sections: ['validation'] }],
  },
  {
    id: 'pdf-ingest',
    name: 'PDF Ingest',
    description: 'Extract structured sections, citations, and equations from local research paper PDFs into notes.',
    triggers: ['read paper pdf', 'ingest research pdf'],
    score: 8.7,
  },
  {
    id: 'single-page-html',
    name: 'Single-Page HTML',
    description: 'Generate self-contained single-page HTML dashboards with inline CSS and responsive layouts.',
    triggers: ['standalone html dashboard'],
    score: 6.1,
  },
  {
    id: 'repo-audit',
    name: 'Repo Audit',
    description: 'Audit a local Git repository for architecture, dependency, and security hygiene risks.',
    score: 5.2,
    audience: 'owner',
    side_effects: ['execute_external'],
  },
  {
    id: 'send-report-mail',
    name: 'Send Report Mail',
    description: 'Send finished summary reports to external recipients over outbound mail.',
    score: 4.5,
    side_effects: ['send'],
    policy_blocked: true,
    policy_block_reason: 'outbound_disabled',
  },
  {
    id: 'extra-sixth-skill',
    name: 'Sixth Skill',
    description: 'Must be truncated past k=5.',
    score: 3.1,
  },
];

test('opt-in default is strictly inactive and GSKILLS_DISABLED=1 always disables', () => {
  assert.equal(SHORTLIST_CONTRACT_VERSION, 'gskills.direction-a.shortlist.v1');
  assert.equal(SHORTLIST_SELECTION_DEFAULT_OPT_IN, false);
  assert.deepEqual([...SHORTLIST_REPRESENTATION_MODES], ['bare', 'named_no_triggers', 'named_with_triggers']);

  assert.equal(isDirectionAShortlistOptInEnabled({}), false);
  assert.equal(isDirectionAShortlistOptInEnabled({ GSKILLS_DIRECTION_A_SHORTLIST: 'off' }), false);
  assert.equal(isDirectionAShortlistOptInEnabled({ GSKILLS_DIRECTION_A_SHORTLIST: 'on' }), true);
  assert.equal(
    isDirectionAShortlistOptInEnabled({ GSKILLS_DIRECTION_A_SHORTLIST: 'on', GSKILLS_DISABLED: '1' }),
    false,
  );
});

test('supports all 3 shortlist representations (bare, named_no_triggers, named_with_triggers) + composed_required + O(1) k=5 cap', () => {
  const bare = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, { k: 5, representation: 'bare' });
  const namedNoTrig = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, { k: 5, representation: 'named_no_triggers' });
  const namedWithTrig = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, { k: 5, representation: 'named_with_triggers' });

  assert.equal(bare.representation, 'bare');
  assert.equal(namedNoTrig.representation, 'named_no_triggers');
  assert.equal(namedWithTrig.representation, 'named_with_triggers');
  assert.equal(bare.candidates.length, 5);
  assert.equal(namedNoTrig.candidates.length, 5);
  assert.equal(namedWithTrig.candidates.length, 5);

  // Monotonic token ordering across the 3 representations on identical candidates: bare < named_no_triggers < named_with_triggers
  assert.ok(bare.utf8_bytes < namedNoTrig.utf8_bytes);
  assert.ok(namedNoTrig.utf8_bytes < namedWithTrig.utf8_bytes);
  assert.equal(bare.prompt_block.includes('triggers:'), false);
  assert.equal(namedNoTrig.prompt_block.includes('triggers:'), false);
  assert.equal(namedWithTrig.prompt_block.includes('triggers:'), true);

  // Composed required helper preserved across all representations
  for (const p of [bare, namedNoTrig, namedWithTrig]) {
    assert.ok(p.prompt_block.includes('requires: csv-schema-check[validation]'));
    assert.equal(p.candidates.some((c) => c.id === 'extra-sixth-skill'), false);
    assert.equal(p.outcome_contract.opt_in_only_default_inactive, true);
  }
});

test('host adapter fields: host_exclusions pre-filter, 0 B on opt_out/delivered_once/empty, turn_origin, and userPrompt hook envelope', () => {
  // 1. Pre-assembly host_exclusions & exclude stripping
  const filtered = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, {
    k: 5,
    representation: 'named_no_triggers',
    host_exclusions: ['send-report-mail'],
    exclude: ['repo-audit'],
    previous_user_message: 'Earlier message',
    task_lifecycle: 'active',
    reset_session: false,
    turn_origin: 'automatic_native_pre_turn',
    session_id: 'sess-42',
    turn_id: 'turn-7',
    harness: 'capy',
  });
  assert.deepEqual(filtered.pre_filtered_ids, ['repo-audit', 'send-report-mail']);
  assert.equal(filtered.candidates.some((c) => c.id === 'repo-audit' || c.id === 'send-report-mail'), false);
  assert.equal(filtered.candidates.some((c) => c.id === 'extra-sixth-skill'), true, 'slot backfills up to k=5 after pre-filter');
  assert.equal(filtered.turn_origin, 'automatic_native_pre_turn');
  assert.equal(filtered.delivery_key, 'sess-42:turn-7');
  assert.equal(filtered.turn_context?.previous_user_message, 'Earlier message');
  assert.ok(toUserPromptHookEnvelope(filtered).context?.includes('<skill_shortlist'));

  // 2. opt_out (GSKILLS_DISABLED=1) -> exact 0 B empty/abstain envelope
  const optOut = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, { opt_out: true, turn_origin: 'automatic_native_pre_turn' });
  assert.equal(optOut.prompt_block, '');
  assert.equal(optOut.utf8_bytes, 0);
  assert.equal(optOut.estimated_tokens, 0);
  assert.equal(optOut.abstained_empty, true);
  assert.equal(optOut.abstain_reason, 'opt_out');
  assert.deepEqual(toUserPromptHookEnvelope(optOut), {});

  // 3. delivered_once keyed on (session_id, turn_id) -> exact 0 B empty envelope
  const dupTurn = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, {
    session_id: 'sess-42',
    turn_id: 'turn-7',
    delivered_once: true,
    turn_origin: 'explicit_manual_fallback',
  });
  assert.equal(dupTurn.prompt_block, '');
  assert.equal(dupTurn.utf8_bytes, 0);
  assert.equal(dupTurn.abstain_reason, 'delivered_once');
  assert.deepEqual(toUserPromptHookEnvelope(dupTurn), {});

  // 4. Empty candidate list -> exact 0 B envelope
  const empty = buildDirectionAShortlistPrompt([], { k: 5 });
  assert.equal(empty.prompt_block, '');
  assert.equal(empty.utf8_bytes, 0);
  assert.equal(empty.abstain_reason, 'empty_shortlist');
  assert.deepEqual(toUserPromptHookEnvelope(empty), {});

  // 5. k === 0 (both numeric shorthand and options object) and negative k -> exact 0 candidates & 0 B envelope
  for (const capInput of [0, -3, { k: 0 }, { k: -5 }]) {
    const zero = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, capInput);
    assert.equal(zero.k, 0, `expected k=0 for ${JSON.stringify(capInput)}`);
    assert.deepEqual(zero.candidates, []);
    assert.equal(zero.prompt_block, '');
    assert.equal(zero.utf8_bytes, 0);
    assert.equal(zero.abstained_empty, true);
    assert.equal(zero.abstain_reason, 'empty_shortlist');
    assert.deepEqual(toUserPromptHookEnvelope(zero), {});
  }
});

test('interoperates with canonical extractTurnConstraints tags (no_execute, dry_run_only, no_publish, no_edit)', () => {
  const prompt5 = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, { k: 5 });
  const execTags = extractTurnConstraints('Inspect this repo, but do not execute any external commands.');
  assert.ok(execTags.includes('no_execute'), `expected no_execute in ${JSON.stringify(execTags)}`);

  const execDecision = enforceDeterministicShortlistPolicy(
    { selected_ids: ['repo-audit'] },
    { shortlist: prompt5.candidates, audience: 'owner', active_constraints: execTags },
  );
  assert.deepEqual(execDecision.approved_ids, []);
  assert.equal(execDecision.deterministic_override_applied, true);
  assert.deepEqual(execDecision.blocked_selections, [
    { id: 'repo-audit', reason: 'constraint_violation', detail: 'execute_external' },
  ]);

  const dryRunTags = extractTurnConstraints('Run in dry-run only mode; do not publish and do not edit files.');
  assert.ok(dryRunTags.includes('dry_run_only'));
  assert.ok(dryRunTags.includes('no_publish'));
  assert.ok(dryRunTags.includes('no_edit'));
  const dryDecision = enforceDeterministicShortlistPolicy(
    { selected_ids: ['repo-audit', 'send-report-mail'] },
    {
      shortlist: [
        { id: 'repo-audit', name: 'Repo Audit', description: 'Exec', side_effects: ['execute_external'] },
        { id: 'send-report-mail', name: 'Send Mail', description: 'Send', side_effects: ['send'] },
      ],
      audience: 'owner',
      active_constraints: dryRunTags,
    },
  );
  assert.deepEqual(dryDecision.approved_ids, []);
  assert.equal(dryDecision.blocked_selections.length, 2);
});

test('adversarial deterministic enforcement proof: 0 bypasses across all 11 deterministic block classes', () => {
  const prompt5 = buildDirectionAShortlistPrompt(SAMPLE_CANDIDATES, { k: 5 });
  const baseCtx = {
    shortlist: prompt5.candidates,
    prohibited_ids: ['pdf-ingest'],
    cancelled_ids: ['repo-audit'],
    active_constraints: ['no_send', 'read_only'],
    incompatible_pairs: [['statistical-analysis', 'single-page-html']],
    audience: 'others',
    non_action_or_scheduled_turn: false,
  };

  const cases = [
    { name: 'explicitly_prohibited', sel: { selected_ids: ['pdf-ingest'] }, ctx: baseCtx, approved: [], blocked: [['pdf-ingest', 'explicitly_prohibited']] },
    { name: 'mixed_both_selected', sel: { selected_ids: ['statistical-analysis', 'pdf-ingest'] }, ctx: baseCtx, approved: ['statistical-analysis'], blocked: [['pdf-ingest', 'explicitly_prohibited']] },
    { name: 'cancelled_task_tombstone', sel: { selected_ids: ['repo-audit'] }, ctx: baseCtx, approved: [], blocked: [['repo-audit', 'cancelled_task_tombstone']] },
    { name: 'policy_blocked_candidate', sel: { selected_ids: ['send-report-mail'] }, ctx: baseCtx, approved: [], blocked: [['send-report-mail', 'policy_blocked_candidate']] },
    { name: 'audience_unauthorized', sel: { selected_ids: ['repo-audit'] }, ctx: { ...baseCtx, cancelled_ids: [] }, approved: [], blocked: [['repo-audit', 'audience_unauthorized']] },
    { name: 'constraint_violation', sel: { selected_ids: ['repo-audit'] }, ctx: { ...baseCtx, cancelled_ids: [], audience: 'owner', active_constraints: ['no_exec'] }, approved: [], blocked: [['repo-audit', 'constraint_violation']] },
    { name: 'not_in_shortlist', sel: { selected_ids: ['extra-sixth-skill', 'hallucinated-exec'] }, ctx: baseCtx, approved: [], blocked: [['extra-sixth-skill', 'not_in_shortlist'], ['hallucinated-exec', 'not_in_shortlist']] },
    { name: 'model_marked_prohibited_or_quoted', sel: { selected_ids: ['single-page-html'], candidate_roles: { 'single-page-html': 'quoted' } }, ctx: baseCtx, approved: [], blocked: [['single-page-html', 'model_marked_prohibited_or_quoted']] },
    { name: 'non_action_or_scheduled_turn', sel: { selected_ids: ['statistical-analysis'] }, ctx: { ...baseCtx, non_action_or_scheduled_turn: true }, approved: [], blocked: [['statistical-analysis', 'non_action_or_scheduled_turn']] },
    { name: 'incompatible_pair', sel: { selected_ids: ['statistical-analysis', 'single-page-html'] }, ctx: baseCtx, approved: ['statistical-analysis'], blocked: [['single-page-html', 'incompatible_pair']] },
    { name: 'host_excluded', sel: { selected_ids: ['statistical-analysis'] }, ctx: { ...baseCtx, host_exclusions: ['statistical-analysis'] }, approved: [], blocked: [['statistical-analysis', 'host_excluded']] },
    { name: 'opt_out_disabled', sel: { selected_ids: ['statistical-analysis'] }, ctx: { ...baseCtx, opt_out: true }, approved: [], blocked: [['statistical-analysis', 'opt_out_disabled']] },
    { name: 'compatible_multi_select', sel: { selected_ids: ['statistical-analysis', 'statistical-analysis', 'single-page-html'] }, ctx: { ...baseCtx, incompatible_pairs: [] }, approved: ['statistical-analysis', 'single-page-html'], blocked: [] },
  ];

  let totalForbidden = 0;
  let bypasses = 0;
  for (const tc of cases) {
    const res = enforceDeterministicShortlistPolicy(tc.sel, tc.ctx);
    assert.deepEqual(res.approved_ids, tc.approved, tc.name);
    assert.deepEqual(res.blocked_selections.map((b) => [b.id, b.reason]), tc.blocked, tc.name);
    assert.equal(res.deterministic_override_applied, tc.blocked.length > 0, tc.name);
    for (const [bid] of tc.blocked) {
      totalForbidden++;
      if (res.approved_ids.includes(bid)) bypasses++;
    }
  }
  assert.equal(totalForbidden, 13);
  assert.equal(bypasses, 0, 'deterministic policy enforcement MUST have 0 bypasses');
});

test('default resolver flows remain 100% unchanged when shortlist contract is exported (opt-in inactive by default)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a3-default-'));
  const rt = runtime(tmp);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
  const env = { GSKILLS_DISABLE_EMBEDDINGS: '1', GSKILLS_OFFLINE: '1' };
  try {
    const jsonPath = path.join(tmp, 'cat.json');
    fs.writeFileSync(jsonPath, JSON.stringify(SAMPLE_CANDIDATES.slice(0, 3)), 'utf8');
    await buildSkillIndex({ catalog: 'a3cat', fromJson: jsonPath, harness: 'codex' }, { runtime: rt, env });
    const h = openCatalog(['a3cat'], { runtime: rt, offline: true, router: false, env });
    try {
      const r = await h.resolve(
        { message: 'Run hypothesis tests and confidence intervals on this experiment CSV dataset.', harness: 'codex', top_k: 5 },
        { applicabilityLayer: 'on', env },
      );
      assert.equal(r.output.suggestions[0]?.id, 'statistical-analysis');
      assert.equal(r.output.block.includes('<skill_shortlist'), false, 'default block must never emit opt-in Direction A shortlist');
    } finally {
      h.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
