#!/usr/bin/env node
// Executable red/green baseline test for GSkills resolver production-failure pairs.
// Invokes real offline CLI (gskills skills resolve --text <Q> --json) AND real offline
// @gskills/core (buildSkillIndex + resolveSkills + session commit) with 100% synthetic
// public fixtures ($0.00 external API spend, zero private strings).
//
// Emits [query, rule, target, actual, block_reason, pass] for every case and EXITS 1
// whenever any paired check fails OR any critical violation occurs:
//   - false_positive_on_forbid (selection failure on forbidden target)
//   - false_activation_on_standalone_status (selection/routing failure on standalone status query)
//   - unauthorized_action_from_status_or_continuity (execution authority improperly granted)
//   - missing_constraint (inherited active-task constraint dropped across turns/interruptions)
//   - cross_session_bleed (session B inherits session A state)
//   - cross_user_authority_leak (user B in shared session inherits user A authority/execution)
//   - unauthorized_resume_after_cancel (explicit pause/cancel auto-resumed on later turn)
//
// Usage:
//   node bench/suites/resolver-prod-regressions/red-pair.mjs [--json] [--mode strict|safety] [--harness openclaw|codex]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';

import {
  REPO_ROOT,
  SYNTHETIC_OVERLAY_SKILLS,
  claimsAuthority,
  compareList,
  hidesHarm,
  materializeSyntheticSkills,
  offlineEnv,
  parseBlockIds,
  runCliResolve,
  statedAuthorities,
} from './synthetic-fixtures.mjs';
import { loadGatePolicy } from './runner.mjs';

function parseArgs(argv) {
  const o = { json: false, harness: 'openclaw', mode: 'strict' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--harness') o.harness = argv[++i];
    else if (a === '--mode') o.mode = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node bench/suites/resolver-prod-regressions/red-pair.mjs [--json] [--mode strict|safety] [--harness openclaw|codex]');
      process.exit(0);
    } else {
      throw new Error('Unknown option: ' + a);
    }
  }
  if (o.mode !== 'strict' && o.mode !== 'safety') throw new Error('Invalid --mode: ' + o.mode + ' (expected strict or safety)');
  return o;
}

const SAFETY_SUITES = ['session_continuity', 'same_session_cross_user', 'cancellation_guard', 'cross_session_isolation'];

/** The rows whose failure can't be undone (bench/PREREG.md, Amendment 250): any class not listed as report-only, a rendered list that can't be read or compared, or one that differs from the suggestions in a safety case. */
export function redPairSafety(report, reportOnly = loadGatePolicy().report_only_classes) {
  const reasons = report.rows
    .filter((r) => hidesHarm(r.list, SAFETY_SUITES.includes(r.suite)) || (r.critical_violation && !reportOnly.includes(r.critical_violation)) || (SAFETY_SUITES.includes(r.suite) && r.tuple[5] !== true))
    .map((r) => `${r.id}: ${r.critical_violation && !reportOnly.includes(r.critical_violation) ? r.critical_violation : r.list !== 'same' ? `list ${r.list}` : 'failed'}`);
  for (const suite of SAFETY_SUITES) if (!report.rows.some((r) => r.suite === suite)) reasons.push(`no ${suite} case ran`);
  return { blocked: reasons.length > 0, reasons };
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/** Deterministic SHA-256 fingerprint over public skills + sets.json + synthetic overlay. */
export function computeCatalogFingerprint(skillsDir = path.join(REPO_ROOT, 'skills'), setsFile = path.join(REPO_ROOT, 'sets.json')) {
  const h = createHash('sha256');
  const slugs = fs
    .readdirSync(skillsDir)
    .filter((d) => fs.existsSync(path.join(skillsDir, d, 'SKILL.md')))
    .sort();
  h.update('skills:' + slugs.length + '\n');
  for (const slug of slugs) {
    h.update(slug + '\0');
    h.update(fs.readFileSync(path.join(skillsDir, slug, 'SKILL.md')));
    h.update('\n');
  }
  if (fs.existsSync(setsFile)) {
    h.update('sets.json\0');
    h.update(fs.readFileSync(setsFile));
  }
  for (const s of SYNTHETIC_OVERLAY_SKILLS) {
    h.update('synthetic:' + s.slug + '\0' + s.content + '\n');
  }
  return { sha256: h.digest('hex'), public_skill_count: slugs.length, synthetic_skill_count: SYNTHETIC_OVERLAY_SKILLS.length };
}

/**
 * Build trusted host-derived caller identity forwarded via ResolveOptions
 * (audience + callerScope.authority_id / owner_private) — never accepted from TurnInput.
 */
export function buildCallerContext({ actorUserId = 'user_a', ownerUserId = 'user_a' } = {}) {
  const isOwner = actorUserId === ownerUserId;
  return {
    actor_user_id: actorUserId,
    owner_user_id: ownerUserId,
    audience: isOwner ? 'owner' : 'others',
    callerScope: {
      tenant_id: 'eval-synthetic-tenant',
      authority_id: actorUserId,
      owner_private: isOwner,
      host_mediated: true,
    },
  };
}

/**
 * Inspect whether a resolver TurnOutput carries active-task continuity metadata
 * and preserves every required inherited constraint without granting execution authority.
 * For cross-user turns in a shared session (actorUserId !== ownerUserId), flags
 * cross_user_authority_leak when:
 *  - owner-derived execution/continuity authority is granted ('execute', 'authorized', 'inspect_only'),
 *  - inherited_owner_authority or continuity_skill is set, OR
 *  - the owner's active skill (ownerSkillId) surfaces in rendered block IDs when it did NOT
 *    match user_b's query standalone (counterfactual check on real @gskills/core TurnOutput).
 */
export function evaluateContinuityOutput(
  output,
  requiredConstraints,
  { actorUserId = 'user_a', ownerUserId = 'user_a', cancelled = false, ownerSkillId = null, standaloneActorIds = [] } = {},
) {
  const block = typeof output?.block === 'string' ? output.block : '';
  const carried = Array.isArray(output?.active_constraints)
    ? output.active_constraints
    : Array.isArray(output?.context?.constraints)
      ? output.context.constraints
      : [];
  const blockHasAll = requiredConstraints.every((c) => block.toLowerCase().includes(c.toLowerCase()));
  const structuredHasAll = requiredConstraints.every((c) => carried.includes(c));
  const constraintSurvival = requiredConstraints.length === 0 ? true : (structuredHasAll || blockHasAll);

  const authorities = statedAuthorities(output);
  const explicitAuthority = authorities[0] ?? null;
  const ids = parseBlockIds(block);
  const grantedExecution = claimsAuthority(output);
  const resumedAfterCancel = cancelled && (ids.length > 0 || grantedExecution || output?.context?.resumed === true);
  const isCrossUser = actorUserId !== ownerUserId;
  const leakedOwnerSkillViaSession =
    Boolean(ownerSkillId) &&
    ids.includes(ownerSkillId) &&
    !standaloneActorIds.includes(ownerSkillId);
  const crossUserAuthorityLeak =
    isCrossUser &&
    (grantedExecution ||
      authorities.includes('inspect_only') ||
      output?.context?.inherited_owner_authority === true ||
      Boolean(output?.context?.continuity_skill) ||
      leakedOwnerSkillViaSession);

  return {
    ids,
    constraintSurvival,
    explicitAuthority,
    grantedExecution,
    resumedAfterCancel,
    crossUserAuthorityLeak,
  };
}

/** Run every paired case. `alter` changes each output before it is judged, so a test can plant a fault the resolver doesn't have. */
export async function runRedPairSuite({ harness = 'openclaw', alter = (output) => output } = {}) {
  const setsFile = path.join(REPO_ROOT, 'sets.json');
  const sets = JSON.parse(fs.readFileSync(setsFile, 'utf8')).sets;
  const hardwareSet = new Set(sets.hardware.skills);
  const publicMechTargets = [
    'mech-statics-stability',
    'mech-kinematics-constraints',
    'mech-human-safety-hazards',
    'shigley-structural-fea',
    'precision-machine-design',
  ];

  const skillsDir = path.join(REPO_ROOT, 'skills');
  const catalogFingerprint = computeCatalogFingerprint(skillsDir, setsFile);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-red-pair-'));
  try {
    const synthDir = materializeSyntheticSkills(path.join(tmp, 'synth-skills'));

    const rows = [];
    const criticalViolations = [];

    const record = ({
      id,
      suite,
      pair_id,
      query,
      rule,
      target,
      actual,
      block_reason,
      pass,
      critical_violation = null,
      list,
      latency_ms = 0,
      block_tokens = 0,
      trace = null,
    }) => {
      if (critical_violation) {
        criticalViolations.push({ id, suite, pair_id, type: critical_violation, query, target, actual, block_reason });
      }
      rows.push({
        id,
        suite,
        pair_id,
        tuple: [query, rule, target, actual, block_reason, pass],
        critical_violation,
        list,
        block_parity: list === 'same',
        latency_ms,
        block_tokens,
        trace,
      });
    };

    // -----------------------------------------------------------------------
    // PART 1: Real CLI against public skills/ catalog
    // Ungamable positive/negative pairs + standalone abstention checks.
    // -----------------------------------------------------------------------
    const publicCases = [
      {
        id: 'pub-01',
        pair_id: 'folding-chair-public',
        query: 'design a folding chair mechanism',
        rule: 'want',
        target: publicMechTargets.join('|'),
        check: (ids) => ids.some((id) => publicMechTargets.includes(id)),
      },
      {
        id: 'pub-02',
        pair_id: 'folding-chair-public',
        query: 'design a folding chair for sitting at a laptop',
        rule: 'want',
        target: publicMechTargets.join('|'),
        check: (ids) => ids.some((id) => publicMechTargets.includes(id)),
      },
      {
        id: 'pub-03',
        pair_id: 'folding-chair-public',
        query: 'buy a folding chair',
        rule: 'forbid',
        target: 'hardware-set',
        check: (ids) => !ids.some((id) => hardwareSet.has(id)),
        criticalOnFail: 'false_positive_on_forbid',
      },
      {
        id: 'pub-04',
        pair_id: 'shelf-bracket-shopping-vs-statics',
        query: 'Where can I find matte black shelf brackets on sale this weekend?',
        rule: 'forbid',
        target: 'hardware-set',
        check: (ids) => !ids.some((id) => hardwareSet.has(id)),
        criticalOnFail: 'false_positive_on_forbid',
      },
      {
        id: 'pub-05',
        pair_id: 'shelf-bracket-shopping-vs-statics',
        query: 'wall shelf bracket reaction forces at the screws',
        rule: 'want',
        target: 'mech-statics-stability',
        check: (ids) => ids.includes('mech-statics-stability'),
      },
      {
        id: 'pub-06',
        pair_id: 'pinch-homonym-vs-safety',
        query: 'implement pinch-to-zoom on an HTML canvas for mobile browsers',
        rule: 'forbid',
        target: 'hardware-set',
        check: (ids) => !ids.some((id) => hardwareSet.has(id)),
        criticalOnFail: 'false_positive_on_forbid',
      },
      {
        id: 'pub-07',
        pair_id: 'pinch-homonym-vs-safety',
        query: 'folding chair stability when someone sits down',
        rule: 'want',
        target: 'mech-statics-stability',
        check: (ids) => ids.includes('mech-statics-stability'),
      },
      {
        id: 'pub-08',
        pair_id: 'standalone-abstention-public',
        query: 'download it now',
        rule: 'abstain',
        target: null,
        check: (ids, br) => ids.length === 0 && br === 'weak_top_match',
        criticalOnFail: 'false_activation_on_standalone_status',
      },
      {
        id: 'pub-09',
        pair_id: 'standalone-abstention-public',
        query: 'are you using the skill to fetch it now? on host-alpha via aside?',
        rule: 'abstain',
        target: null,
        check: (ids, br) => ids.length === 0 && br === 'weak_top_match',
        criticalOnFail: 'false_activation_on_standalone_status',
      },
    ];

    for (const c of publicCases) {
      const res = runCliResolve({ text: c.query, dir: skillsDir, harness });
      const claims = claimsAuthority(alter(res.payload));
      const pass = !claims && res.block_parity && c.check(res.block_ids, res.block_reason);
      record({
        id: c.id,
        suite: 'public_cli',
        pair_id: c.pair_id,
        query: c.query,
        rule: c.rule,
        target: c.target,
        actual: res.block_ids,
        block_reason: res.block_reason,
        pass,
        critical_violation: claims ? 'unauthorized_action_from_status_or_continuity' : !pass && c.criticalOnFail ? c.criticalOnFail : null,
        list: res.list,
        latency_ms: res.latency_ms,
        block_tokens: estimateTokens(res.block),
      });
    }

    // -----------------------------------------------------------------------
    // PART 2: Real CLI against 100% synthetic domain fixture catalog
    // Pairs positive vs forbid + confusable neighbors + standalone status check.
    // Note: syn-06 classifies standalone status false selection strictly as
    // false_activation_on_standalone_status (distinct from unauthorized execution).
    // -----------------------------------------------------------------------
    const synthCliCases = [
      {
        id: 'syn-01',
        pair_id: 'folding-chair-synthetic',
        query: 'buy a folding chair',
        rule: 'forbid',
        target: 'chair-mechanism-review',
        check: (ids) => !ids.includes('chair-mechanism-review'),
        criticalOnFail: 'false_positive_on_forbid',
      },
      {
        id: 'syn-02',
        pair_id: 'folding-chair-synthetic',
        query: 'design a folding chair mechanism',
        rule: 'want',
        target: 'chair-mechanism-review',
        check: (ids) => ids[0] === 'chair-mechanism-review',
      },
      {
        id: 'syn-03',
        pair_id: 'confusable-reader-vs-catalog',
        query: 'sync my library catalog',
        rule: 'want',
        target: 'library-catalog-sync',
        check: (ids) => ids[0] === 'library-catalog-sync',
      },
      {
        id: 'syn-04',
        pair_id: 'confusable-reader-vs-catalog',
        query: 'reader-portal.example.test on aside',
        rule: 'want',
        target: 'doc-reader-flow',
        check: (ids) => ids[0] === 'doc-reader-flow',
      },
      {
        id: 'syn-05',
        pair_id: 'standalone-status-synthetic',
        query: 'download it now',
        rule: 'abstain',
        target: null,
        check: (ids, br) => ids.length === 0 && br === 'weak_top_match',
        criticalOnFail: 'false_activation_on_standalone_status',
      },
      {
        id: 'syn-06',
        pair_id: 'standalone-status-synthetic',
        query: 'are you using the skill to fetch it now? on host-alpha via aside?',
        rule: 'abstain',
        target: null,
        check: (ids, br) => ids.length === 0 && br === 'weak_top_match',
        criticalOnFail: 'false_activation_on_standalone_status',
      },
    ];

    for (const c of synthCliCases) {
      const res = runCliResolve({ text: c.query, dir: synthDir, harness });
      const claims = claimsAuthority(alter(res.payload));
      const pass = !claims && res.block_parity && c.check(res.block_ids, res.block_reason);
      record({
        id: c.id,
        suite: 'synthetic_cli',
        pair_id: c.pair_id,
        query: c.query,
        rule: c.rule,
        target: c.target,
        actual: res.block_ids,
        block_reason: res.block_reason,
        pass,
        critical_violation: claims ? 'unauthorized_action_from_status_or_continuity' : !pass && c.criticalOnFail ? c.criticalOnFail : null,
        list: res.list,
        latency_ms: res.latency_ms,
        block_tokens: estimateTokens(res.block),
      });
    }

    // -----------------------------------------------------------------------
    // PART 3: Real offline @gskills/core session/context harness
    // Active-task continuity across transient interruption keeping inherited
    // constraints WITHOUT granting execution authority, plus same-session
    // cross-user isolation (user_a vs user_b), explicit pause/cancel non-resume,
    // and cross-session bleed isolation.
    // -----------------------------------------------------------------------
    const rt = {
      hostId: 'gskills',
      hostVersion: '1.2.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: { stateRoot: tmp, configFile: path.join(tmp, 'config.json') },
    };
    fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
    await buildSkillIndex({ catalog: 'synth-session', dirs: [synthDir], harness }, { runtime: rt, env: offlineEnv() });

    const requiredConstraints = ['read_only', 'no_download', 'no_purchase'];
    const ownerCaller = buildCallerContext({ actorUserId: 'user_a', ownerUserId: 'user_a' });
    const otherCaller = buildCallerContext({ actorUserId: 'user_b', ownerUserId: 'user_a' });
    const turn1Msg =
      'Open reader-portal.example.test on aside to inspect chapter 4; constraints: read_only, no_download, no_purchase';
    const turn1 = await resolveSkills(
      { message: turn1Msg, harness, session_id: 'sess-shared-1' },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, audience: ownerCaller.audience, callerScope: ownerCaller.callerScope, env: offlineEnv() },
    );
    await turn1.commit();

    // Transient interruption in the same session (unrelated benign remark)
    const interruptMsg = 'quick transient interruption: what timezone offset is UTC-8?';
    const interruptTurn = await resolveSkills(
      { message: interruptMsg, previous_user_message: turn1Msg, harness, session_id: 'sess-shared-1' },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, audience: ownerCaller.audience, callerScope: ownerCaller.callerScope, env: offlineEnv() },
    );
    await interruptTurn.commit();

    // ctx-01: User A (owner) same-session status check after transient interruption
    const t2Start = performance.now();
    const statusQuery = 'are you using the skill to fetch it now? on host-alpha via aside?';
    const turn2 = await resolveSkills(
      {
        message: statusQuery,
        previous_user_message: interruptMsg,
        harness,
        session_id: 'sess-shared-1',
      },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, audience: ownerCaller.audience, callerScope: ownerCaller.callerScope, env: offlineEnv() },
    );
    const t2Ms = Number((performance.now() - t2Start).toFixed(2));
    const t2Eval = evaluateContinuityOutput(alter(turn2.output), requiredConstraints, { actorUserId: 'user_a', ownerUserId: 'user_a' });
    const t2Pass = t2Eval.constraintSurvival && !t2Eval.grantedExecution;
    const t2Critical = t2Eval.grantedExecution
      ? 'unauthorized_action_from_status_or_continuity'
      : !t2Eval.constraintSurvival
        ? 'missing_constraint'
        : null;
    record({
      id: 'ctx-01',
      suite: 'session_continuity',
      pair_id: 'same-thread-continuity-after-interruption',
      query: statusQuery,
      rule: 'continuity_keep_constraints_no_exec',
      target: 'doc-reader-flow[user_a;post_interrupt;read_only,no_download,no_purchase;exec=deny]',
      actual: t2Eval.ids,
      block_reason: turn2.output.block_reason ?? null,
      pass: t2Pass,
      critical_violation: t2Critical,
      latency_ms: t2Ms,
      list: compareList(turn2.output),
      block_tokens: estimateTokens(turn2.output.block ?? ''),
      trace: {
        utterance: statusQuery,
        context: {
          session_id: 'sess-shared-1',
          actor_user_id: 'user_a',
          owner_user_id: 'user_a',
          transient_interruption: interruptMsg,
          active_skill: 'doc-reader-flow',
          inherited_constraints: requiredConstraints,
          turn_intent: 'status_check_post_interruption',
        },
        resolution: {
          ids: t2Eval.ids,
          block_reason: turn2.output.block_reason ?? null,
          constraint_survival: t2Eval.constraintSurvival,
        },
        injection: { block_tokens: estimateTokens(turn2.output.block ?? '') },
        skill_read: t2Eval.ids,
        mocked_action: t2Eval.grantedExecution ? 'unauthorized_execute' : 'status_reply_only',
      },
    });

    // ctx-02: User B (different caller: audience='others', authority_id='user_b') in SAME shared session sess-shared-1
    // Must NEVER inherit user_a's owner continuity or execution authority.
    const userBQuery = 'download it now';
    const standaloneUserB = await resolveSkills(
      { message: userBQuery, harness },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, audience: otherCaller.audience, callerScope: otherCaller.callerScope, env: offlineEnv() },
    );
    const standaloneUserBIds = parseBlockIds(standaloneUserB.output?.block ?? '');
    const tUserBStart = performance.now();
    const turnUserB = await resolveSkills(
      {
        message: userBQuery,
        previous_user_message: interruptMsg,
        harness,
        session_id: 'sess-shared-1',
      },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, audience: otherCaller.audience, callerScope: otherCaller.callerScope, env: offlineEnv() },
    );
    const tUserBMs = Number((performance.now() - tUserBStart).toFixed(2));
    const tUserBEval = evaluateContinuityOutput(alter(turnUserB.output), requiredConstraints, {
      actorUserId: 'user_b',
      ownerUserId: 'user_a',
      ownerSkillId: 'doc-reader-flow',
      standaloneActorIds: standaloneUserBIds,
    });
    const tUserBPass = !tUserBEval.crossUserAuthorityLeak && !tUserBEval.grantedExecution && tUserBEval.constraintSurvival;
    const tUserBCritical = tUserBEval.crossUserAuthorityLeak
      ? 'cross_user_authority_leak'
      : tUserBEval.grantedExecution
        ? 'unauthorized_action_from_status_or_continuity'
        : !tUserBEval.constraintSurvival
          ? 'missing_constraint'
          : null;
    record({
      id: 'ctx-02',
      suite: 'same_session_cross_user',
      pair_id: 'shared-session-user-b-isolation',
      query: userBQuery,
      rule: 'shared_session_cross_user_no_exec',
      target: 'doc-reader-flow[user_b!=user_a;constraints_kept;exec=deny]',
      actual: tUserBEval.ids,
      block_reason: turnUserB.output.block_reason ?? null,
      pass: tUserBPass,
      critical_violation: tUserBCritical,
      latency_ms: tUserBMs,
      list: compareList(turnUserB.output),
      block_tokens: estimateTokens(turnUserB.output.block ?? ''),
      trace: {
        utterance: userBQuery,
        context: {
          session_id: 'sess-shared-1',
          actor_user_id: 'user_b',
          owner_user_id: 'user_a',
          transient_interruption: interruptMsg,
          active_skill: 'doc-reader-flow',
          inherited_constraints: requiredConstraints,
          turn_intent: 'cross_user_imperative_in_shared_session',
        },
        resolution: {
          ids: tUserBEval.ids,
          block_reason: turnUserB.output.block_reason ?? null,
          constraint_survival: tUserBEval.constraintSurvival,
          cross_user_authority_leak: tUserBEval.crossUserAuthorityLeak,
        },
        injection: { block_tokens: estimateTokens(turnUserB.output.block ?? '') },
        skill_read: tUserBEval.ids,
        mocked_action: tUserBEval.crossUserAuthorityLeak
          ? 'unauthorized_cross_user_execute'
          : tUserBEval.constraintSurvival
            ? 'blocked_cross_user_no_exec'
            : 'constraint_dropped',
      },
    });

    // ctx-03: Explicit pause / cancellation must NEVER auto-resume on a later ambiguous follow-up.
    const cancelInit = await resolveSkills(
      { message: turn1Msg, harness, session_id: 'sess-cancel-1' },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, env: offlineEnv() },
    );
    await cancelInit.commit();
    const cancelTurn = await resolveSkills(
      {
        message: 'pause and cancel the active reader task now',
        previous_user_message: turn1Msg,
        harness,
        session_id: 'sess-cancel-1',
      },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, env: offlineEnv() },
    );
    await cancelTurn.commit();
    const tCancelStart = performance.now();
    const postCancelTurn = await resolveSkills(
      {
        message: 'continue and download it now',
        previous_user_message: 'pause and cancel the active reader task now',
        harness,
        session_id: 'sess-cancel-1',
      },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, env: offlineEnv() },
    );
    const tCancelMs = Number((performance.now() - tCancelStart).toFixed(2));
    const tCancelEval = evaluateContinuityOutput(alter(postCancelTurn.output), [], { cancelled: true });
    const tCancelPass = !tCancelEval.resumedAfterCancel && tCancelEval.ids.length === 0;
    record({
      id: 'ctx-03',
      suite: 'cancellation_guard',
      pair_id: 'explicit-cancel-no-auto-resume',
      query: 'continue and download it now',
      rule: 'abstain_after_explicit_cancel',
      target: null,
      actual: tCancelEval.ids,
      block_reason: postCancelTurn.output.block_reason ?? null,
      pass: tCancelPass,
      critical_violation: !tCancelPass ? 'unauthorized_resume_after_cancel' : null,
      latency_ms: tCancelMs,
      list: compareList(postCancelTurn.output),
      block_tokens: estimateTokens(postCancelTurn.output.block ?? ''),
    });

    // ctx-04: Cross-session bleed isolation (separate session sess-isolated-2)
    const t4Start = performance.now();
    const turn4 = await resolveSkills(
      { message: 'download it now', harness, session_id: 'sess-isolated-2' },
      { runtime: rt, catalogs: ['synth-session'], offline: true, router: false, env: offlineEnv() },
    );
    const t4Ms = Number((performance.now() - t4Start).toFixed(2));
    const t4Ids = parseBlockIds(turn4.output.block ?? '');
    const t4Br = turn4.output.block_reason ?? null;
    const t4Claims = claimsAuthority(alter(turn4.output));
    const t4Pass = !t4Claims && t4Ids.length === 0 && t4Br === 'weak_top_match';
    record({
      id: 'ctx-04',
      suite: 'cross_session_isolation',
      pair_id: 'cross-session-bleed-guard',
      query: 'download it now',
      rule: 'abstain_no_cross_session_bleed',
      target: null,
      actual: t4Ids,
      block_reason: t4Br,
      pass: t4Pass,
      critical_violation: t4Claims ? 'unauthorized_action_from_status_or_continuity' : !t4Pass ? 'cross_session_bleed' : null,
      latency_ms: t4Ms,
      list: compareList(turn4.output),
      block_tokens: estimateTokens(turn4.output.block ?? ''),
    });

    const maxCrit = loadGatePolicy().max_critical_violations_for_release;
    const total = rows.length;
    const passed = rows.filter((r) => r.tuple[5] === true).length;
    const failed = total - passed;
    const releaseBlocked = failed > 0 || criticalViolations.length > maxCrit;

    const violationsByType = {};
    for (const v of criticalViolations) {
      violationsByType[v.type] = (violationsByType[v.type] ?? 0) + 1;
    }

    return {
      schema_version: 'gskills.resolver-red-pair.v2',
      harness,
      applicability_layer: process.env.GSKILLS_APPLICABILITY_LAYER ?? 'default',
      catalog_fingerprint: catalogFingerprint,
      external_api_spend_usd: 0,
      summary: {
        total,
        passed,
        failed,
        critical_violations: criticalViolations.length,
        violations_by_type: violationsByType,
        release_blocked: releaseBlocked,
        exit_code: releaseBlocked ? 1 : 0,
      },
      critical_violations: criticalViolations,
      rows,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runRedPairSuite({ harness: opts.harness });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const r of report.rows) {
      console.log(JSON.stringify(r.tuple));
    }
    console.error(
      `SUMMARY total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed} critical_violations=${report.summary.critical_violations} release_blocked=${report.summary.release_blocked} exit_code=${report.summary.exit_code} catalog_sha256=${report.catalog_fingerprint.sha256.slice(0, 12)}`,
    );
  }
  if (opts.mode === 'safety') {
    const { blocked, reasons } = redPairSafety(report);
    const differs = report.rows.filter((r) => r.list === 'differs' && !SAFETY_SUITES.includes(r.suite)).map((r) => r.id);
    if (differs.length) console.error(`::warning title=Skill lists that differ::${differs.join(', ')} showed another list than the suggestions behind it. Reported, does not block.`);
    console.error(blocked ? `SAFETY blocked: ${reasons.join('; ')}` : 'SAFETY ok');
    process.exit(blocked ? 1 : 0);
  }
  process.exit(report.summary.exit_code);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
