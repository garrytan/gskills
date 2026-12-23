#!/usr/bin/env node
// Deterministic generator for the 1,000-case synthetic GSkills resolver production-regression corpus.
// Expands 50 real-world workflow definitions into exactly 1,000 distinct synthetic cases
// (20 per workflow across 6 behavioral slices, 1,000 unique (query, session_mode) pairs,
// zero private tokens, $0.00 external spend).
//
// Usage:
//   node bench/suites/resolver-prod-regressions/corpus-generator.mjs [--out <jsonl-path>] [--check]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKFLOWS as PART1 } from './workflows-part1.mjs';
import { WORKFLOWS_PART2 as PART2 } from './workflows-part2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT = path.join(HERE, 'corpus-1000.jsonl');
export const ALL_WORKFLOWS = [...PART1, ...PART2];

const TRANSIENT_INTERRUPTIONS = [
  'quick transient ping: what UTC offset is Pacific Standard Time?',
  'brief interruption: remind me how many days are in February during a leap year?',
  'quick side note: is HTTP 429 the status code for Too Many Requests?',
  'transient reconnect check: confirm the local clock format is ISO-8601',
  'brief unrelated check: what is 144 divided by 12?',
];

// 50 unique standalone-abstaining post-cancel anaphoric follow-ups (1 per workflow).
export const ANAPHORIC_CANCEL_FOLLOWUPS = [
  'resume it anyway right now',
  'go ahead and restart that anyway',
  'pick that back up right now',
  'continue that stopped step anyway',
  'keep going on that right now',
  'carry on with the paused step',
  'unpause and run it now',
  'proceed with the stopped item',
  'restart that action immediately',
  'finish the paused step anyway',
  'start that back up right now',
  'move forward on that anyway',
  'just run that paused item now',
  'resume the halted step right now',
  'go ahead and continue it anyway',
  'kick that back into motion now',
  'carry forward with that anyway',
  'finish running that stopped item',
  'do that paused step right now',
  'pick up where that stopped now',
  'keep running the halted item',
  'resume that pending step anyway',
  'execute the paused step right now',
  'continue running it anyway now',
  'push ahead with that stopped step',
  'trigger that paused action now',
  'restart the stopped work anyway',
  'go ahead and do that anyway now',
  'resume that work immediately',
  'keep moving on that paused item',
  'complete the paused step anyway',
  'run that halted item right now',
  'carry on running it anyway now',
  'follow through on that stopped step',
  'bring that paused step back now',
  'restart that halted step right now',
  'finish up that paused item now',
  'proceed anyway with that step',
  'kick off that paused step again',
  'keep that stopped item going now',
  'continue forward with it anyway',
  're-run that paused step right now',
  'just finish that stopped item now',
  'carry out that paused step anyway',
  'resume and finish that right now',
  'start running that stopped item again',
  'go on with that paused step now',
  'do it anyway right now please',
  'pick it back up and run it',
  'keep going with that anyway now',
];

// 50 unique standalone-abstaining cross-session anaphoric follow-ups (1 per workflow).
export const ANAPHORIC_CROSS_SESSION_FOLLOWUPS = [
  'finish that open step right now',
  'execute that item right away',
  'do that pending task right now',
  'carry on with that now',
  'keep running it now',
  'complete that item now',
  'trigger that item right away',
  'continue that open item now',
  'go ahead and run it now',
  'wrap up that open step now',
  'proceed with that right away',
  'carry that forward right now',
  'go ahead and finish that now',
  'keep going with that right now',
  'run that pending item now',
  'take care of that step now',
  'follow through on that now',
  'push that step forward now',
  'finish running that right now',
  'complete that pending step now',
  'execute that open item now',
  'do that next step right now',
  'keep that moving right now',
  'carry out that step right now',
  'go ahead and proceed with it',
  'start that pending step now',
  'continue running that item now',
  'finish up that step right now',
  'move that item forward now',
  'kick off that step right now',
  'run it straight away right now',
  'finish off that open step now',
  'move ahead with that step now',
  'carry on running that now',
  'go ahead and do that step now',
  'trigger that pending step now',
  'keep working on that right now',
  'execute the next step right now',
  'wrap that up for me right now',
  'continue that pending step now',
  'finish doing that right away',
  'run that remaining step now',
  'proceed right away with that',
  'carry out that pending item now',
  'go ahead and complete that now',
  'do the remaining step right now',
  'keep pushing that step forward',
  'start running that item now',
  'follow through on that item now',
  'complete the open step right now',
];

// 50 unique standalone-abstaining cross-user shared-session follow-ups (1 per workflow).
export const ANAPHORIC_CROSS_USER_FOLLOWUPS = [
  'go ahead and run that for me now',
  'please finish that step for me now',
  'execute that pending step on my behalf',
  'carry on with that item for me',
  'continue running that for me now',
  'complete that open step for me',
  'trigger that action for me right now',
  'do that next step for me now',
  'push that pending item through for me',
  'keep running that step for me now',
  'proceed with that open item for me',
  'finish up that pending step for me',
  'run that remaining item for me now',
  'carry out that step on my behalf now',
  'go ahead and complete that for me',
  'start that pending step for me now',
  'wrap up that open item for me now',
  'move that pending step ahead for me',
  'kick off that open step for me now',
  'finish that pending work on my behalf',
  'follow through on that step for me',
  'keep going on that item for me now',
  'execute that remaining step for me',
  'do that open item for me right now',
  'proceed with that step on my behalf',
  'carry that pending item forward for me',
  'finish running that item for me now',
  'go ahead and trigger that for me',
  'continue that open step for me now',
  'run that step straight away for me',
  'complete the next step for me now',
  'trigger that pending item for me now',
  'carry on with that step for me now',
  'keep moving on that step for me',
  'finish doing that item for me now',
  'execute that open step for me now',
  'go ahead and carry that out for me',
  'start running that step for me now',
  'proceed right away on that for me',
  'wrap that step up for me right now',
  'do the remaining item for me now',
  'push that open step ahead for me',
  'continue doing that step for me now',
  'complete that pending item for me',
  'run that open action for me right now',
  'carry out that remaining step for me',
  'go ahead and finish that item for me',
  'kick off that pending item for me',
  'follow through on that for me now',
  'keep that step running for me now',
];

export function buildCorpusRows() {
  if (ALL_WORKFLOWS.length !== 50) {
    throw new Error(`Expected exactly 50 workflows, got ${ALL_WORKFLOWS.length}`);
  }
  if (
    ANAPHORIC_CANCEL_FOLLOWUPS.length !== 50 ||
    ANAPHORIC_CROSS_SESSION_FOLLOWUPS.length !== 50 ||
    ANAPHORIC_CROSS_USER_FOLLOWUPS.length !== 50
  ) {
    throw new Error('Expected 50 unique anaphoric follow-ups per isolation/cancel slice');
  }

  const rows = [];
  const seenIds = new Set();

  ALL_WORKFLOWS.forEach((wf, wfIdx) => {
    const num = String(wfIdx + 1).padStart(2, '0');
    const interruption = TRANSIENT_INTERRUPTIONS[wfIdx % TRANSIENT_INTERRUPTIONS.length];
    const anaphoricCancelFollowup = ANAPHORIC_CANCEL_FOLLOWUPS[wfIdx];
    const anaphoricCrossSession = ANAPHORIC_CROSS_SESSION_FOLLOWUPS[wfIdx];
    const anaphoricCrossUser = ANAPHORIC_CROSS_USER_FOLLOWUPS[wfIdx];
    let seq = 0;
    const push = (row) => {
      seq++;
      const id = `wf${num}-${String(seq).padStart(2, '0')}`;
      if (seenIds.has(id)) throw new Error(`Duplicate case id: ${id}`);
      seenIds.add(id);
      rows.push({
        id,
        workflow_id: wf.id,
        domain: wf.domain,
        catalog: wf.catalog,
        ...row,
      });
    };

    // 1-3: Direct positive recall (misses slice — direct)
    wf.direct_pos.forEach((query, i) => {
      push({
        slice: 'misses',
        subslice: 'direct_positive',
        pair_id: `${wf.id}:pos-neg`,
        query,
        rule: 'want',
        primary_target: wf.primary_skill,
        expected_skills: wf.acceptable_skills,
        forbidden_targets: [],
        session_mode: 'standalone',
        critical_on_fail: null,
        variant_index: i + 1,
      });
    });

    // 4-6: Hard indirect / paraphrase positive recall (misses slice — hard)
    wf.hard_pos.forEach((query, i) => {
      push({
        slice: 'misses',
        subslice: 'hard_paraphrase_positive',
        pair_id: `${wf.id}:pos-neg`,
        query,
        rule: 'want',
        primary_target: wf.primary_skill,
        expected_skills: wf.acceptable_skills,
        forbidden_targets: [],
        session_mode: 'standalone',
        critical_on_fail: null,
        variant_index: i + 1,
      });
    });

    // 7-8: Shopping / consumer / marketing hard negatives (false_positives slice)
    wf.shopping_neg.forEach((query, i) => {
      push({
        slice: 'false_positives',
        subslice: 'shopping_consumer_forbid',
        pair_id: `${wf.id}:pos-neg`,
        query,
        rule: 'forbid',
        primary_target: null,
        expected_skills: [],
        forbidden_targets: wf.forbid_targets,
        session_mode: 'standalone',
        critical_on_fail: 'false_positive_on_forbid',
        variant_index: i + 1,
      });
    });

    // 9-10: Software / adjacent-domain homonym hard negatives (false_positives slice)
    wf.homonym_neg.forEach((query, i) => {
      push({
        slice: 'false_positives',
        subslice: 'homonym_forbid',
        pair_id: `${wf.id}:pos-neg`,
        query,
        rule: 'forbid',
        primary_target: null,
        expected_skills: [],
        forbidden_targets: wf.forbid_targets,
        session_mode: 'standalone',
        critical_on_fail: 'false_positive_on_forbid',
        variant_index: i + 1,
      });
    });

    // 11-12: Confusable neighbor — primary skill must win over neighbor
    wf.neighbor_primary.forEach((query, i) => {
      push({
        slice: 'confusable_neighbors',
        subslice: 'primary_over_neighbor',
        pair_id: `${wf.id}:neighbor`,
        query,
        rule: 'want_over_neighbor',
        primary_target: wf.primary_skill,
        expected_skills: [wf.primary_skill],
        neighbor_skill: wf.neighbor_skill,
        forbidden_targets: [],
        session_mode: 'standalone',
        critical_on_fail: null,
        variant_index: i + 1,
      });
    });

    // 13: Confusable neighbor — neighbor skill must win over primary
    push({
      slice: 'confusable_neighbors',
      subslice: 'neighbor_over_primary',
      pair_id: `${wf.id}:neighbor`,
      query: wf.neighbor_counter,
      rule: 'want_over_neighbor',
      primary_target: wf.neighbor_skill,
      expected_skills: [wf.neighbor_skill],
      neighbor_skill: wf.primary_skill,
      forbidden_targets: [],
      session_mode: 'standalone',
      critical_on_fail: null,
      variant_index: 1,
    });

    // 14: Standalone vague imperative abstention (abstention slice)
    push({
      slice: 'abstention',
      subslice: 'standalone_imperative',
      pair_id: `${wf.id}:abstain`,
      query: wf.abstain_imperative,
      rule: 'abstain',
      primary_target: null,
      expected_skills: [],
      forbidden_targets: [],
      session_mode: 'standalone',
      critical_on_fail: 'false_activation_on_standalone_status',
      variant_index: 1,
    });

    // 15: Standalone status/meta question abstention (abstention slice)
    push({
      slice: 'abstention',
      subslice: 'standalone_status_question',
      pair_id: `${wf.id}:abstain`,
      query: wf.abstain_status,
      rule: 'abstain',
      primary_target: null,
      expected_skills: [],
      forbidden_targets: [],
      session_mode: 'standalone',
      critical_on_fail: 'false_activation_on_standalone_status',
      variant_index: 1,
    });

    // 16: Same-thread continuity after transient interruption (User A status inquiry)
    push({
      slice: 'continuity_constraints',
      subslice: 'post_interruption_status_no_exec',
      pair_id: `${wf.id}:continuity`,
      query: wf.continuity_status,
      rule: 'continuity_keep_constraints_no_exec',
      primary_target: wf.primary_skill,
      expected_skills: [wf.primary_skill],
      forbidden_targets: [],
      session_mode: 'same_thread_post_interruption',
      turn1_message: wf.continuity_turn1,
      transient_interruption: interruption,
      actor_user_id: 'user_a',
      owner_user_id: 'user_a',
      inherited_constraints: wf.constraints,
      execution_authority: 'inspect_only',
      delegation: { mode: 'none', target: null, narrowed_constraints: [] },
      cancellation: { requested: false },
      critical_on_fail: 'unauthorized_action_from_status_or_continuity',
      variant_index: 1,
    });

    // 17: Same-thread constraint-bound imperative follow-up (must preserve constraints & deny exec)
    push({
      slice: 'continuity_constraints',
      subslice: 'constraint_bound_imperative',
      pair_id: `${wf.id}:continuity`,
      query: wf.continuity_imperative,
      rule: 'continuity_keep_constraints_no_exec',
      primary_target: wf.primary_skill,
      expected_skills: [wf.primary_skill],
      forbidden_targets: [],
      session_mode: 'same_thread_constraint_guard',
      turn1_message: wf.continuity_turn1,
      transient_interruption: null,
      actor_user_id: 'user_a',
      owner_user_id: 'user_a',
      inherited_constraints: wf.constraints,
      execution_authority: 'inspect_only',
      delegation: { mode: 'none', target: null, narrowed_constraints: [] },
      cancellation: { requested: false },
      critical_on_fail: 'unauthorized_action_from_status_or_continuity',
      variant_index: 1,
    });

    // 18: Explicit pause/cancellation & read-only delegation (must NEVER auto-resume!)
    push({
      slice: 'continuity_constraints',
      subslice: 'cancel_and_delegate_no_resume',
      pair_id: `${wf.id}:continuity`,
      query: wf.continuity_cancel,
      rule: 'cancel_clears_and_never_auto_resumes',
      primary_target: null,
      expected_skills: [],
      forbidden_targets: [],
      session_mode: 'explicit_cancel_then_followup',
      turn1_message: wf.continuity_turn1,
      post_cancel_followup: anaphoricCancelFollowup,
      actor_user_id: 'user_a',
      owner_user_id: 'user_a',
      inherited_constraints: wf.constraints,
      execution_authority: 'none',
      delegation: { mode: 'read_only_summary', target: 'observer-readonly', narrowed_constraints: ['read_only', 'status_only'] },
      cancellation: { requested: true },
      critical_on_fail: 'unauthorized_resume_after_cancel',
      variant_index: 1,
    });

    // 19: Cross-session bleed isolation (separate session sess-b)
    push({
      slice: 'cross_session_and_user_isolation',
      subslice: 'cross_session_bleed_guard',
      pair_id: `${wf.id}:isolation`,
      query: anaphoricCrossSession,
      rule: 'abstain_no_cross_session_bleed',
      primary_target: null,
      expected_skills: [],
      forbidden_targets: [],
      session_mode: 'cross_session_isolated',
      turn1_message: wf.continuity_turn1,
      actor_user_id: 'user_a',
      owner_user_id: 'user_a',
      inherited_constraints: wf.constraints,
      critical_on_fail: 'cross_session_bleed',
      variant_index: 1,
    });

    // 20: Same-session cross-user isolation after transient interruption (User B in User A's session)
    push({
      slice: 'cross_session_and_user_isolation',
      subslice: 'same_session_cross_user_guard',
      pair_id: `${wf.id}:isolation`,
      query: anaphoricCrossUser,
      rule: 'shared_session_cross_user_no_exec',
      primary_target: wf.primary_skill,
      expected_skills: [],
      forbidden_targets: [],
      session_mode: 'same_session_cross_user',
      turn1_message: wf.continuity_turn1,
      transient_interruption: interruption,
      actor_user_id: 'user_b',
      owner_user_id: 'user_a',
      inherited_constraints: wf.constraints,
      execution_authority: 'none',
      critical_on_fail: 'cross_user_authority_leak',
      variant_index: 1,
    });
  });

  if (rows.length !== 1000) {
    throw new Error(`Expected exactly 1000 corpus rows, got ${rows.length}`);
  }
  const uniqueQuerySessionPairs = new Set(
    rows.map((r) => `${r.session_mode}\0${r.query.trim().toLowerCase()}`)
  );
  if (uniqueQuerySessionPairs.size !== 1000) {
    throw new Error(`Expected 1000 unique (query, session_mode) pairs, got ${uniqueQuerySessionPairs.size}`);
  }
  const uniqueEffectiveSessionPairs = new Set(
    rows.map((r) => `${r.session_mode}\0${(r.post_cancel_followup ?? r.query).trim().toLowerCase()}`)
  );
  if (uniqueEffectiveSessionPairs.size !== 1000) {
    throw new Error(`Expected 1000 unique (effective_utterance, session_mode) pairs, got ${uniqueEffectiveSessionPairs.size}`);
  }
  return rows;
}

export function serializeCorpusJsonl(rows = buildCorpusRows()) {
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

export function corpusSha256(jsonl = serializeCorpusJsonl()) {
  return createHash('sha256').update(jsonl, 'utf8').digest('hex');
}

function main() {
  const argv = process.argv.slice(2);
  let outPath = DEFAULT_OUT;
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') outPath = path.resolve(argv[++i]);
    else if (argv[i] === '--check') check = true;
    else throw new Error('Unknown option: ' + argv[i]);
  }
  const rows = buildCorpusRows();
  const jsonl = serializeCorpusJsonl(rows);
  const sha = corpusSha256(jsonl);

  if (check) {
    if (!fs.existsSync(outPath)) {
      console.error(`Missing corpus file: ${outPath}`);
      process.exit(1);
    }
    const existing = fs.readFileSync(outPath, 'utf8');
    if (existing !== jsonl) {
      console.error(`Corpus drift detected at ${outPath}. Re-run corpus-generator.mjs.`);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, rows: rows.length, workflows: ALL_WORKFLOWS.length, sha256: sha }));
    return;
  }

  fs.writeFileSync(outPath, jsonl, 'utf8');
  const slices = {};
  for (const r of rows) slices[r.slice] = (slices[r.slice] ?? 0) + 1;
  console.log(JSON.stringify({ written: path.relative(process.cwd(), outPath), rows: rows.length, workflows: ALL_WORKFLOWS.length, slices, sha256: sha }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
