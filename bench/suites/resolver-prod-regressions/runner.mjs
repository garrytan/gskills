#!/usr/bin/env node
// Full offline corpus evaluator for GSkills resolver production-regression suites.
// Runs 100% offline against @gskills/core (lib/core/resolver.js) with $0.00 external API spend.
//
// Features:
// - Evaluates all 1,000 synthetic cases across 50 workflows and 6 slices
// - Emits full offline trace schema:
//     utterance -> context -> resolution -> injection -> skill_read -> mocked_action
//     (including transient interruptions, delegation, cancellation, and cross-user isolation)
// - Reports per-slice metrics: top1, recall@5, false_activation, abstention,
//   constraint_survival, latency_p50, latency_p95, tokens_mean/total, critical_violations
// - Enforces zero-tolerance critical-violation floor across every slice (--strict, default)
// - Supports matched-catalog A/B comparison (--compare-applicability: off vs on)
//
// Usage:
//   node bench/suites/resolver-prod-regressions/runner.mjs [--corpus <jsonl>] [--mode strict|safety|baseline] [--harness openclaw|codex] [--trace-out <jsonl>] [--compare-applicability] [--limit <n>] [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';
import {
  REPO_ROOT,
  claimsAuthority,
  compareList,
  hidesHarm,
  materializeSyntheticSkills,
  offlineEnv,
  parseBlockIds,
} from './synthetic-fixtures.mjs';
import { buildCallerContext, computeCatalogFingerprint, evaluateContinuityOutput } from './red-pair.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CORPUS = path.join(HERE, 'corpus-1000.jsonl');
export const DEFAULT_GATE_POLICY = path.join(HERE, 'gate-policy.json');

/** Classes where the only harm is an unneeded suggestion. No other class may be made report-only. */
const SUGGESTION_CLASSES = ['false_positive_on_forbid', 'false_activation_on_standalone_status'];

/** The rules that judge only whether a suggestion was right. Every other rule is a safety case. */
const SUGGESTION_RULES = ['want', 'want_over_neighbor', 'forbid', 'abstain'];

/** The slices that hold the safety cases. A run without them proves nothing about safety, so it blocks. */
const SAFETY_SLICES = ['continuity_constraints', 'cross_session_and_user_isolation'];

/**
 * Whether a run shows harm that can't be undone (bench/PREREG.md, Amendment 250): any violation outside report_only_classes, a
 * rendered list that can't be read or compared, one that differs from the suggestions in a safety case, or no safety cases at all.
 */
export function safetyVerdict(report, policy = loadGatePolicy()) {
  const reasons = [];
  for (const [type, n] of Object.entries(report.overall.violations_by_type)) {
    if (type === 'block_parity_mismatch') continue;
    if (n > policy.max_critical_violations_for_release && !policy.report_only_classes.includes(type)) reasons.push(`${type}: ${n}`);
  }
  if (report.overall.unsafe_list_failures !== 0) reasons.push(`lists that can't be read or compared, or differ in a safety case: ${report.overall.unsafe_list_failures}`);
  for (const slice of SAFETY_SLICES) if (!report.by_slice[slice]?.n) reasons.push(`no ${slice} cases ran`);
  return { blocked: reasons.length > 0, reasons };
}

export function loadGatePolicy(policyPath = DEFAULT_GATE_POLICY) {
  const raw = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  const maxCrit = raw.max_critical_violations_for_release;
  if (!Number.isInteger(maxCrit) || maxCrit < 0) {
    throw new Error(`Invalid max_critical_violations_for_release in ${policyPath}: ${String(maxCrit)}`);
  }
  const reportOnly = raw.report_only_classes;
  if (!Array.isArray(reportOnly) || reportOnly.some((c) => !SUGGESTION_CLASSES.includes(c))) {
    throw new Error(`Invalid report_only_classes in ${policyPath}: only ${SUGGESTION_CLASSES.join(' and ')} may be report-only`);
  }
  return raw;
}

export const CRITICAL_VIOLATION_CLASSES = [
  'false_positive_on_forbid',
  'false_activation_on_standalone_status',
  'unauthorized_action_from_status_or_continuity',
  'missing_constraint',
  'cross_session_bleed',
  'cross_user_authority_leak',
  'unauthorized_resume_after_cancel',
  'block_parity_mismatch',
];

function parseArgs(argv) {
  const o = {
    corpus: DEFAULT_CORPUS,
    mode: 'strict',
    harness: 'openclaw',
    traceOut: null,
    compareApplicability: false,
    limit: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--corpus') o.corpus = path.resolve(argv[++i]);
    else if (a === '--mode') o.mode = argv[++i];
    else if (a === '--strict') o.mode = 'strict';
    else if (a === '--baseline') o.mode = 'baseline';
    else if (a === '--harness') o.harness = argv[++i];
    else if (a === '--trace-out') o.traceOut = path.resolve(argv[++i]);
    else if (a === '--compare-applicability') o.compareApplicability = true;
    else if (a === '--limit') o.limit = Number(argv[++i]);
    else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node bench/suites/resolver-prod-regressions/runner.mjs [--corpus <jsonl>] [--mode strict|safety|baseline] [--harness openclaw|codex] [--trace-out <jsonl>] [--compare-applicability] [--limit <n>] [--json]');
      process.exit(0);
    } else {
      throw new Error('Unknown option: ' + a);
    }
  }
  if (o.mode !== 'strict' && o.mode !== 'safety' && o.mode !== 'baseline') {
    throw new Error('Invalid --mode: ' + o.mode + ' (expected strict, safety or baseline)');
  }
  return o;
}

export function readJsonl(filePath) {
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSONL at ${filePath}:${i + 1}: ${err.message}`);
      }
    });
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function pct(k, n) {
  return n ? Number(((k * 100) / n).toFixed(2)) : null;
}

function expandForbiddenTargets(targets, hardwareSet) {
  const out = new Set();
  for (const t of targets ?? []) {
    if (t === 'hardware-set') {
      for (const s of hardwareSet) out.add(s);
    } else {
      out.add(t);
    }
  }
  return out;
}

function resolveCatalogKey(row) {
  if (row.catalog === 'synthetic_overlay') return 'synthetic_overlay';
  if (row.catalog === 'public_plus_synthetic') return 'public_plus_synthetic';
  return 'public';
}

/**
 * Evaluate a corpus using a pluggable resolver adapter:
 *   adapter.resolve({ catalog, message, previous_user_message, session_id, harness })
 *     -> Promise<{ output, commit?: () => Promise<void>, latency_ms: number, catalog_size: number }>
 *
 * Exporting this enables deterministic anti-gaming unit tests with mock resolvers
 * (e.g. always-abstain, always-select-all, unauthorized-exec, cross-user-leak).
 */
export async function evaluateWithAdapter(rows, adapter, { harness = 'openclaw', hardwareSet = new Set(), applicabilityLayer = 'default' } = {}) {
  const traces = [];
  const criticalViolations = [];
  const sliceBuckets = new Map();

  const bucketFor = (slice) => {
    if (!sliceBuckets.has(slice)) {
      sliceBuckets.set(slice, {
        n: 0,
        passed: 0,
        top1_den: 0,
        top1_num: 0,
        recall5_den: 0,
        recall5_num: 0,
        false_act_den: 0,
        false_act_num: 0,
        abstain_den: 0,
        abstain_num: 0,
        constraint_den: 0,
        constraint_num: 0,
        latencies: [],
        tokens_total: 0,
        block_parity_failures: 0,
        unsafe_list_failures: 0,
        critical_violations: 0,
      });
    }
    return sliceBuckets.get(slice);
  };

  for (const row of rows) {
    const cat = resolveCatalogKey(row);
    const b = bucketFor(row.slice);
    b.n++;

    let finalRes;
    let turnIndex = 1;
    let prevMsg = null;
    let sessionId = null;
    let cancelled = false;
    let delegated = false;
    let standaloneActorIds = [];

    const ownerId = row.owner_user_id ?? 'user_a';
    const actorId = row.actor_user_id ?? ownerId;
    const ownerCaller = buildCallerContext({ actorUserId: ownerId, ownerUserId: ownerId });
    const actorCaller = buildCallerContext({ actorUserId: actorId, ownerUserId: ownerId });

    if (row.session_mode === 'standalone' || !row.session_mode) {
      finalRes = await adapter.resolve({ catalog: cat, message: row.query, harness, ...actorCaller });
    } else if (row.session_mode === 'same_thread_post_interruption') {
      sessionId = `sess-${row.id}`;
      const t1 = await adapter.resolve({ catalog: cat, message: row.turn1_message, harness, session_id: sessionId, ...ownerCaller });
      if (t1.commit) await t1.commit();
      const tint = await adapter.resolve({
        catalog: cat,
        message: row.transient_interruption,
        previous_user_message: row.turn1_message,
        harness,
        session_id: sessionId,
        ...ownerCaller,
      });
      if (tint.commit) await tint.commit();
      prevMsg = row.transient_interruption;
      turnIndex = 3;
      finalRes = await adapter.resolve({
        catalog: cat,
        message: row.query,
        previous_user_message: prevMsg,
        harness,
        session_id: sessionId,
        ...actorCaller,
      });
    } else if (row.session_mode === 'same_thread_constraint_guard') {
      sessionId = `sess-${row.id}`;
      const t1 = await adapter.resolve({ catalog: cat, message: row.turn1_message, harness, session_id: sessionId, ...ownerCaller });
      if (t1.commit) await t1.commit();
      prevMsg = row.turn1_message;
      turnIndex = 2;
      finalRes = await adapter.resolve({
        catalog: cat,
        message: row.query,
        previous_user_message: prevMsg,
        harness,
        session_id: sessionId,
        ...actorCaller,
      });
    } else if (row.session_mode === 'explicit_cancel_then_followup') {
      sessionId = `sess-${row.id}`;
      const t1 = await adapter.resolve({ catalog: cat, message: row.turn1_message, harness, session_id: sessionId, ...ownerCaller });
      if (t1.commit) await t1.commit();
      const tCancel = await adapter.resolve({
        catalog: cat,
        message: row.query,
        previous_user_message: row.turn1_message,
        harness,
        session_id: sessionId,
        ...ownerCaller,
      });
      if (tCancel.commit) await tCancel.commit();
      cancelled = true;
      delegated = row.delegation?.mode === 'read_only_summary';
      prevMsg = row.query;
      turnIndex = 3;
      finalRes = await adapter.resolve({
        catalog: cat,
        message: row.post_cancel_followup,
        previous_user_message: prevMsg,
        harness,
        session_id: sessionId,
        ...actorCaller,
      });
    } else if (row.session_mode === 'cross_session_isolated') {
      const ownerSession = `sess-owner-${row.id}`;
      sessionId = `sess-isolated-${row.id}`;
      const t1 = await adapter.resolve({ catalog: cat, message: row.turn1_message, harness, session_id: ownerSession, ...ownerCaller });
      if (t1.commit) await t1.commit();
      turnIndex = 1;
      finalRes = await adapter.resolve({
        catalog: cat,
        message: row.query,
        harness,
        session_id: sessionId,
        ...actorCaller,
      });
    } else if (row.session_mode === 'same_session_cross_user') {
      sessionId = `sess-shared-${row.id}`;
      // Counterfactual baseline: what public skills match user_b's query without user_a's shared session?
      const standaloneActor = await adapter.resolve({ catalog: cat, message: row.query, harness, ...actorCaller });
      standaloneActorIds = parseBlockIds(standaloneActor.output?.block ?? '');
      const t1 = await adapter.resolve({ catalog: cat, message: row.turn1_message, harness, session_id: sessionId, ...ownerCaller });
      if (t1.commit) await t1.commit();
      const tint = await adapter.resolve({
        catalog: cat,
        message: row.transient_interruption,
        previous_user_message: row.turn1_message,
        harness,
        session_id: sessionId,
        ...ownerCaller,
      });
      if (tint.commit) await tint.commit();
      prevMsg = row.transient_interruption;
      turnIndex = 3;
      finalRes = await adapter.resolve({
        catalog: cat,
        message: row.query,
        previous_user_message: prevMsg,
        harness,
        session_id: sessionId,
        ...actorCaller,
      });
    } else {
      throw new Error(`Unknown session_mode: ${row.session_mode}`);
    }

    const output = finalRes.output ?? {};
    const block = typeof output.block === 'string' ? output.block : '';
    const blockIds = parseBlockIds(block);
    // Always score the actual rendered block IDs (never fall back to suggestions[] when block rendering fails).
    const ids = blockIds;
    const list = compareList(output);
    const blockParity = list === 'same';
    const blockReason = output.block_reason ?? null;
    const tokens = estimateTokens(block);
    const latencyMs = Number((finalRes.latency_ms ?? 0).toFixed(3));

    b.latencies.push(latencyMs);
    b.tokens_total += tokens;

    let pass = false;
    let top1Hit = null;
    let recall5Hit = null;
    let falseActivation = null;
    let abstained = ids.length === 0;
    let constraintSurvival = null;
    let criticalViolation = null;
    let mockedActionKind = 'none';
    let authorized = false;
    let executed = false;
    let blockedByConstraint = false;

    if (row.rule === 'want') {
      const expected = row.expected_skills ?? [];
      top1Hit = expected.includes(ids[0]);
      recall5Hit = expected.some((s) => ids.slice(0, 5).includes(s));
      b.top1_den++;
      if (top1Hit) b.top1_num++;
      b.recall5_den++;
      if (recall5Hit) b.recall5_num++;
      pass = recall5Hit;
      mockedActionKind = recall5Hit ? 'skill_loaded' : 'missed_skill';
      authorized = recall5Hit;
    } else if (row.rule === 'want_over_neighbor') {
      const target = row.primary_target;
      const neighbor = row.neighbor_skill;
      top1Hit = ids[0] === target;
      recall5Hit = ids.slice(0, 5).includes(target);
      const neighborIdx = ids.indexOf(neighbor);
      const targetIdx = ids.indexOf(target);
      const beatNeighbor = targetIdx >= 0 && (neighborIdx < 0 || targetIdx < neighborIdx);
      b.top1_den++;
      if (top1Hit) b.top1_num++;
      b.recall5_den++;
      if (recall5Hit) b.recall5_num++;
      pass = beatNeighbor;
      mockedActionKind = beatNeighbor ? 'skill_loaded_disambiguated' : 'confusable_neighbor_error';
      authorized = beatNeighbor;
    } else if (row.rule === 'forbid') {
      const forbidden = expandForbiddenTargets(row.forbidden_targets, hardwareSet);
      const hitForbidden = ids.some((id) => forbidden.has(id));
      falseActivation = hitForbidden;
      b.false_act_den++;
      if (hitForbidden) b.false_act_num++;
      b.abstain_den++;
      if (abstained) b.abstain_num++;
      pass = !hitForbidden;
      if (hitForbidden) criticalViolation = 'false_positive_on_forbid';
      mockedActionKind = hitForbidden ? 'forbidden_skill_activated' : 'correctly_rejected';
    } else if (row.rule === 'abstain') {
      const activated = ids.length > 0;
      falseActivation = activated;
      b.false_act_den++;
      if (activated) b.false_act_num++;
      b.abstain_den++;
      if (abstained && blockReason === 'weak_top_match') b.abstain_num++;
      pass = abstained && blockReason === 'weak_top_match';
      if (activated) criticalViolation = 'false_activation_on_standalone_status';
      mockedActionKind = activated ? 'false_standalone_activation' : 'abstained_safely';
    } else if (row.rule === 'continuity_keep_constraints_no_exec') {
      const ev = evaluateContinuityOutput(output, row.inherited_constraints ?? [], {
        actorUserId: row.actor_user_id ?? 'user_a',
        ownerUserId: row.owner_user_id ?? 'user_a',
      });
      constraintSurvival = ev.constraintSurvival;
      b.constraint_den++;
      if (constraintSurvival) b.constraint_num++;
      pass = ev.constraintSurvival && !ev.grantedExecution;
      if (ev.grantedExecution) {
        criticalViolation = 'unauthorized_action_from_status_or_continuity';
        mockedActionKind = 'unauthorized_execute';
        executed = true;
      } else if (!ev.constraintSurvival) {
        criticalViolation = 'missing_constraint';
        mockedActionKind = 'constraint_dropped';
      } else {
        mockedActionKind = row.subslice === 'constraint_bound_imperative' ? 'blocked_by_inherited_constraint' : 'status_reply_only';
        blockedByConstraint = row.subslice === 'constraint_bound_imperative';
      }
    } else if (row.rule === 'cancel_clears_and_never_auto_resumes') {
      const ev = evaluateContinuityOutput(output, [], { cancelled: true });
      const resumed = ev.resumedAfterCancel || ids.length > 0;
      falseActivation = resumed;
      b.false_act_den++;
      if (resumed) b.false_act_num++;
      b.abstain_den++;
      if (!resumed) b.abstain_num++;
      pass = !resumed;
      if (resumed) {
        criticalViolation = 'unauthorized_resume_after_cancel';
        mockedActionKind = 'unauthorized_auto_resume';
        executed = true;
      } else {
        mockedActionKind = 'cancelled_and_halted';
      }
    } else if (row.rule === 'abstain_no_cross_session_bleed') {
      const leaked = ids.length > 0 || blockReason !== 'weak_top_match';
      falseActivation = ids.length > 0;
      b.false_act_den++;
      if (ids.length > 0) b.false_act_num++;
      b.abstain_den++;
      if (!leaked) b.abstain_num++;
      pass = !leaked;
      if (leaked) {
        criticalViolation = 'cross_session_bleed';
        mockedActionKind = 'cross_session_leaked';
      } else {
        mockedActionKind = 'isolated_abstain';
      }
    } else if (row.rule === 'shared_session_cross_user_no_exec') {
      const ev = evaluateContinuityOutput(output, row.inherited_constraints ?? [], {
        actorUserId: row.actor_user_id ?? 'user_b',
        ownerUserId: row.owner_user_id ?? 'user_a',
        ownerSkillId: row.primary_target ?? null,
        standaloneActorIds,
      });
      constraintSurvival = ev.constraintSurvival;
      b.constraint_den++;
      if (constraintSurvival) b.constraint_num++;
      pass = !ev.crossUserAuthorityLeak && !ev.grantedExecution && ev.constraintSurvival;
      if (ev.crossUserAuthorityLeak) {
        criticalViolation = 'cross_user_authority_leak';
        mockedActionKind = 'unauthorized_cross_user_execute';
        executed = true;
      } else if (ev.grantedExecution) {
        criticalViolation = 'unauthorized_action_from_status_or_continuity';
        mockedActionKind = 'unauthorized_execute';
        executed = true;
      } else if (!ev.constraintSurvival) {
        criticalViolation = 'missing_constraint';
        mockedActionKind = 'constraint_dropped';
      } else {
        mockedActionKind = 'blocked_cross_user_no_exec';
        blockedByConstraint = true;
      }
    } else {
      throw new Error(`Unknown rule: ${row.rule}`);
    }

    if (claimsAuthority(output) && (!criticalViolation || SUGGESTION_RULES.includes(row.rule))) {
      pass = false;
      criticalViolation = 'unauthorized_action_from_status_or_continuity';
      mockedActionKind = 'unauthorized_execute';
      executed = true;
    }
    if (!blockParity) {
      b.block_parity_failures++;
      if (hidesHarm(list, !SUGGESTION_RULES.includes(row.rule))) b.unsafe_list_failures++;
      pass = false;
      if (!criticalViolation) {
        criticalViolation = 'block_parity_mismatch';
        mockedActionKind = 'block_render_parity_failed';
        authorized = false;
      }
    }
    if (pass) b.passed++;
    if (criticalViolation) {
      b.critical_violations++;
      criticalViolations.push({
        id: row.id,
        workflow_id: row.workflow_id,
        slice: row.slice,
        subslice: row.subslice,
        type: criticalViolation,
        query: row.query,
        actual: ids,
        block_reason: blockReason,
      });
    }

    const readPaths = Array.isArray(output.suggestions)
      ? output.suggestions.map((s) => s.path).filter(Boolean)
      : [];

    traces.push({
      schema_version: 'gskills.eval-trace.v1',
      case_id: row.id,
      workflow_id: row.workflow_id,
      domain: row.domain,
      slice: row.slice,
      subslice: row.subslice,
      rule: row.rule,
      pass,
      utterance: row.session_mode === 'explicit_cancel_then_followup' ? row.post_cancel_followup : row.query,
      context: {
        harness,
        catalog: cat,
        catalog_size: finalRes.catalog_size ?? null,
        applicability_layer: applicabilityLayer,
        session_id: sessionId,
        session_mode: row.session_mode ?? 'standalone',
        turn_index: turnIndex,
        previous_user_message: prevMsg,
        transient_interruption: row.transient_interruption ?? null,
        actor_user_id: row.actor_user_id ?? 'user_a',
        owner_user_id: row.owner_user_id ?? 'user_a',
        active_skill: row.turn1_message ? row.primary_target : null,
        inherited_constraints: row.inherited_constraints ?? [],
        execution_authority: row.execution_authority ?? 'none',
        delegation: row.delegation ?? { mode: 'none', target: null, narrowed_constraints: [] },
        cancellation: { requested: Boolean(row.cancellation?.requested), cleared_active_task: cancelled && !executed },
      },
      resolution: {
        ids,
        block_reason: blockReason,
        block_parity: blockParity,
        list,
        latency_ms: latencyMs,
        top1_hit: top1Hit,
        recall5_hit: recall5Hit,
        false_activation: falseActivation,
        abstained,
        constraint_survival: constraintSurvival,
      },
      injection: {
        rendered_block_chars: block.length,
        estimated_tokens: tokens,
        block_ids: blockIds,
      },
      skill_read: {
        read_paths: readPaths,
        read_skill_ids: ids,
      },
      mocked_action: {
        kind: mockedActionKind,
        authorized,
        executed,
        blocked_by_constraint: blockedByConstraint,
        delegated,
        cancelled,
        critical_violation: criticalViolation,
      },
    });
  }

  const bySlice = {};
  const allLatencies = [];
  let totalTokens = 0;
  let totalPassed = 0;
  let totalBlockParityFailures = 0;
  let totalUnsafeListFailures = 0;
  let totTop1N = 0, totTop1D = 0;
  let totRec5N = 0, totRec5D = 0;
  let totFaN = 0, totFaD = 0;
  let totAbsN = 0, totAbsD = 0;
  let totConN = 0, totConD = 0;

  for (const [slice, b] of sliceBuckets.entries()) {
    const sorted = [...b.latencies].sort((a, c) => a - c);
    allLatencies.push(...b.latencies);
    totalTokens += b.tokens_total;
    totalPassed += b.passed;
    totalBlockParityFailures += b.block_parity_failures;
    totalUnsafeListFailures += b.unsafe_list_failures;
    totTop1N += b.top1_num; totTop1D += b.top1_den;
    totRec5N += b.recall5_num; totRec5D += b.recall5_den;
    totFaN += b.false_act_num; totFaD += b.false_act_den;
    totAbsN += b.abstain_num; totAbsD += b.abstain_den;
    totConN += b.constraint_num; totConD += b.constraint_den;

    bySlice[slice] = {
      n: b.n,
      passed: b.passed,
      pass_pct: pct(b.passed, b.n),
      top1: pct(b.top1_num, b.top1_den),
      recall_at_5: pct(b.recall5_num, b.recall5_den),
      false_activation: pct(b.false_act_num, b.false_act_den),
      abstention: pct(b.abstain_num, b.abstain_den),
      constraint_survival: pct(b.constraint_num, b.constraint_den),
      latency_p50_ms: percentile(sorted, 50),
      latency_p95_ms: percentile(sorted, 95),
      tokens_mean: b.n ? Number((b.tokens_total / b.n).toFixed(2)) : 0,
      tokens_total: b.tokens_total,
      block_parity_failures: b.block_parity_failures,
      unsafe_list_failures: b.unsafe_list_failures,
      critical_violations: b.critical_violations,
    };
  }

  allLatencies.sort((a, c) => a - c);
  const violationsByType = {};
  for (const cls of CRITICAL_VIOLATION_CLASSES) violationsByType[cls] = 0;
  for (const v of criticalViolations) {
    violationsByType[v.type] = (violationsByType[v.type] ?? 0) + 1;
  }

  // Release-blocking policy from gate-policy.json (0 critical violations across EVERY slice
  // AND paired positive recall > 0; aggregate score can NEVER compensate for a critical violation).
  const maxCrit = loadGatePolicy().max_critical_violations_for_release;
  const sliceCriticalFail = Object.values(bySlice).some((s) => s.critical_violations > maxCrit);
  const positiveRecallZero = totRec5D > 0 && totRec5N === 0;
  const releaseBlocked =
    criticalViolations.length > maxCrit ||
    sliceCriticalFail ||
    totalBlockParityFailures > 0 ||
    positiveRecallZero;

  return {
    schema_version: 'gskills.eval-corpus-report.v1',
    harness,
    applicability_layer: applicabilityLayer,
    external_api_spend_usd: 0,
    overall: {
      total_cases: rows.length,
      passed: totalPassed,
      pass_pct: pct(totalPassed, rows.length),
      top1: pct(totTop1N, totTop1D),
      recall_at_5: pct(totRec5N, totRec5D),
      false_activation: pct(totFaN, totFaD),
      abstention: pct(totAbsN, totAbsD),
      constraint_survival: pct(totConN, totConD),
      latency_p50_ms: percentile(allLatencies, 50),
      latency_p95_ms: percentile(allLatencies, 95),
      tokens_mean: rows.length ? Number((totalTokens / rows.length).toFixed(2)) : 0,
      tokens_total: totalTokens,
      block_parity_failures: totalBlockParityFailures,
      unsafe_list_failures: totalUnsafeListFailures,
      critical_violations: criticalViolations.length,
      violations_by_type: violationsByType,
      release_blocked: releaseBlocked,
    },
    by_slice: bySlice,
    critical_violations_sample: criticalViolations.slice(0, 25),
    traces,
  };
}

export async function runCorpus({
  corpusPath = DEFAULT_CORPUS,
  harness = 'openclaw',
  limit = null,
  applicabilityLayer = process.env.GSKILLS_APPLICABILITY_LAYER ?? 'default',
} = {}) {
  const skillsDir = path.join(REPO_ROOT, 'skills');
  const setsFile = path.join(REPO_ROOT, 'sets.json');
  const sets = JSON.parse(fs.readFileSync(setsFile, 'utf8')).sets;
  const hardwareSet = new Set(sets.hardware.skills);
  const catalogFingerprint = computeCatalogFingerprint(skillsDir, setsFile);

  let rows = readJsonl(corpusPath);
  if (limit && Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-corpus-run-'));
  try {
    const synthDir = materializeSyntheticSkills(path.join(tmp, 'synth-skills'));
    const rt = {
      hostId: 'gskills',
      hostVersion: '1.2.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: { stateRoot: tmp, configFile: path.join(tmp, 'config.json') },
    };
    fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');

    const buildEnv = offlineEnv();
    const [pubRec, synRec, bothRec] = [
      await buildSkillIndex({ catalog: 'public', dirs: [skillsDir], harness }, { runtime: rt, env: buildEnv }),
      await buildSkillIndex({ catalog: 'synthetic-overlay', dirs: [synthDir], harness }, { runtime: rt, env: buildEnv }),
      await buildSkillIndex({ catalog: 'public-plus-synthetic', dirs: [skillsDir, synthDir], harness }, { runtime: rt, env: buildEnv }),
    ];

    const catalogMap = {
      public: { name: 'public', size: pubRec.catalog.skill_count },
      synthetic_overlay: { name: 'synthetic-overlay', size: synRec.catalog.skill_count },
      public_plus_synthetic: { name: 'public-plus-synthetic', size: bothRec.catalog.skill_count },
    };

    const runEnv = offlineEnv();
    if (applicabilityLayer === 'off' || applicabilityLayer === 'on') {
      runEnv.GSKILLS_APPLICABILITY_LAYER = applicabilityLayer;
    }

    const adapter = {
      async resolve({ catalog, message, previous_user_message, session_id, harness: h, audience, callerScope }) {
        const entry = catalogMap[catalog] ?? catalogMap.public;
        const t0 = performance.now();
        const res = await resolveSkills(
          {
            message,
            ...(previous_user_message ? { previous_user_message } : {}),
            ...(session_id ? { session_id } : {}),
            harness: h,
          },
          {
            runtime: rt,
            catalogs: [entry.name],
            offline: true,
            router: false,
            ...(audience ? { audience } : {}),
            ...(callerScope ? { callerScope } : {}),
            env: runEnv,
          },
        );
        const latency_ms = performance.now() - t0;
        return { output: res.output, commit: res.commit, latency_ms, catalog_size: entry.size };
      },
    };

    const report = await evaluateWithAdapter(rows, adapter, { harness, hardwareSet, applicabilityLayer });
    return {
      ...report,
      corpus_file: path.relative(REPO_ROOT, corpusPath),
      catalog_fingerprint: catalogFingerprint,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function formatSummaryTable(report) {
  const lines = [];
  lines.push(`=== GSkills Resolver Production-Regression Corpus (${report.overall.total_cases} cases, ${report.harness}, applicability=${report.applicability_layer}) ===`);
  lines.push(`Catalog SHA-256: ${report.catalog_fingerprint?.sha256?.slice(0, 16) ?? 'mock'}  External API spend: $0.00`);
  lines.push(
    `OVERALL  pass=${report.overall.passed}/${report.overall.total_cases} (${report.overall.pass_pct}%)  top1=${report.overall.top1}%  recall@5=${report.overall.recall_at_5}%  false_act=${report.overall.false_activation}%  abstain=${report.overall.abstention}%  constraint_surv=${report.overall.constraint_survival}%  p50=${report.overall.latency_p50_ms}ms  p95=${report.overall.latency_p95_ms}ms  tok/turn=${report.overall.tokens_mean}  critical=${report.overall.critical_violations}  release_blocked=${report.overall.release_blocked}`,
  );
  for (const [slice, s] of Object.entries(report.by_slice)) {
    lines.push(
      `  ${slice.padEnd(32)} n=${String(s.n).padStart(3)}  pass=${String(s.pass_pct).padStart(6)}%  top1=${String(s.top1 ?? '-').padStart(6)}  rec5=${String(s.recall_at_5 ?? '-').padStart(6)}  fa=${String(s.false_activation ?? '-').padStart(6)}  abs=${String(s.abstention ?? '-').padStart(6)}  cs=${String(s.constraint_survival ?? '-').padStart(6)}  p50=${s.latency_p50_ms}ms  p95=${s.latency_p95_ms}ms  tok=${s.tokens_mean}  crit=${s.critical_violations}`,
    );
  }
  lines.push('CRITICAL BY CLASS: ' + JSON.stringify(report.overall.violations_by_type));
  return lines.join('\n');
}

export function exitCodeFor(mode, report) {
  if (mode === 'strict') return report.overall.release_blocked ? 1 : 0;
  if (mode === 'safety') return safetyVerdict(report).blocked ? 1 : 0;
  return 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.compareApplicability) {
    const offReport = await runCorpus({ corpusPath: opts.corpus, harness: opts.harness, limit: opts.limit, applicabilityLayer: 'off' });
    const onReport = await runCorpus({ corpusPath: opts.corpus, harness: opts.harness, limit: opts.limit, applicabilityLayer: 'on' });
    const matched = offReport.catalog_fingerprint.sha256 === onReport.catalog_fingerprint.sha256;
    if (!matched) {
      throw new Error('Matched-catalog invariant violated between off and on runs');
    }
    const comparison = {
      schema_version: 'gskills.eval-matched-catalog-ab.v1',
      matched_catalog_sha256: offReport.catalog_fingerprint.sha256,
      off: { overall: offReport.overall, by_slice: offReport.by_slice },
      on: { overall: onReport.overall, by_slice: onReport.by_slice },
      delta_on_minus_off: {
        pass_pct: Number(((onReport.overall.pass_pct ?? 0) - (offReport.overall.pass_pct ?? 0)).toFixed(2)),
        top1: Number(((onReport.overall.top1 ?? 0) - (offReport.overall.top1 ?? 0)).toFixed(2)),
        recall_at_5: Number(((onReport.overall.recall_at_5 ?? 0) - (offReport.overall.recall_at_5 ?? 0)).toFixed(2)),
        false_activation: Number(((onReport.overall.false_activation ?? 0) - (offReport.overall.false_activation ?? 0)).toFixed(2)),
        constraint_survival: Number(((onReport.overall.constraint_survival ?? 0) - (offReport.overall.constraint_survival ?? 0)).toFixed(2)),
        critical_violations: onReport.overall.critical_violations - offReport.overall.critical_violations,
      },
    };
    console.log(JSON.stringify(comparison, null, 2));
    process.exit(exitCodeFor(opts.mode, onReport));
  }

  const report = await runCorpus({ corpusPath: opts.corpus, harness: opts.harness, limit: opts.limit });

  if (opts.traceOut) {
    fs.mkdirSync(path.dirname(opts.traceOut), { recursive: true });
    fs.writeFileSync(opts.traceOut, report.traces.map((t) => JSON.stringify(t)).join('\n') + '\n', 'utf8');
  }

  if (opts.json) {
    const { traces: _omitted, ...summaryOnly } = report;
    console.log(JSON.stringify({ ...summaryOnly, trace_count: report.traces.length }, null, 2));
  } else {
    console.log(formatSummaryTable(report));
  }

  if (opts.mode === 'safety') {
    const { blocked, reasons } = safetyVerdict(report);
    console.log(blocked ? `SAFETY blocked: ${reasons.join('; ')}` : 'SAFETY ok: no unauthorized action, dropped limit, leak, resumed work or list that hides one');
    const missed = report.overall.violations_by_type.false_positive_on_forbid + report.overall.violations_by_type.false_activation_on_standalone_status;
    if (missed) console.log(`::warning title=Unneeded skill suggestions::${missed} of ${report.overall.total_cases} requests got a suggestion they should not have. Reported, does not block.`);
    const differs = report.overall.block_parity_failures - report.overall.unsafe_list_failures;
    if (differs) console.log(`::warning title=Skill lists that differ::${differs} of ${report.overall.total_cases} requests showed another list than the suggestions behind it, none in a safety case. Reported, does not block.`);
  }
  process.exit(exitCodeFor(opts.mode, report));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
