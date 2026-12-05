import { expect, test } from 'bun:test';
import { buildVerdict, clusterBootstrap, validateVerdict, wilson } from '../../tools/custody/verdict.mjs';
import { request } from './helpers.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};
const close = (a, b) => a.forEach((x, i) => expect(x).toBeCloseTo(b[i], 4));
const CASES = Array.from({ length: 12 }, (_, i) => 'c_' + i.toString(16).padStart(16, '0'));
const OPUS = 'anthropic/claude-opus-5-5';
const RECEIPT = { candidate_commit: 'a'.repeat(40), custody_commit: 'b'.repeat(40), runner: 'runner/ok.mjs', set_digest: 'hmac-sha256:' + 'c'.repeat(64), log_head: 'd'.repeat(64), log_seq: 9, cost_usd: 1.5 };

function runs({ after = () => true, before = (n) => n % 2 === 0, opened = () => true, tries = 1, safety = null } = {}) {
  const out = [];
  CASES.forEach((c, n) => {
    for (let t = 0; t < tries; t++) {
      out.push({ case: c, arm: 'before', model: OPUS, try: t, passed: before(n, t), opened: opened('before', n), safety_held: safety ? safety('before', n) : null });
      out.push({ case: c, arm: 'after', model: OPUS, try: t, passed: after(n, t), opened: opened('after', n), safety_held: safety ? safety('after', n) : null });
    }
  });
  return out;
}
const verdict = (over = {}, req = request('s_' + '0'.repeat(16))) => buildVerdict({ request: req, caseIds: CASES, runs: runs(over), receipt: RECEIPT, seed: 7 });

test('Wilson intervals match fixed vectors', () => {
  close(wilson(0.8, 10), [0.4902, 0.9433]);
  close(wilson(0.5, 12), [0.2538, 0.7462]);
  close(wilson(0, 12), [0, 0.2425]);
  close(wilson(1, 12), [0.7575, 1]);
});

test('the cluster bootstrap matches a fixed vector and collapses on constant differences', () => {
  close(clusterBootstrap([1, 0, 1, 0, 1, 1, 0, 1, 0.5, 0, 1, 1], 12345), [0.3333, 0.875]);
  close(clusterBootstrap(Array(12).fill(0.25), 1), [0.25, 0.25]);
  expect(clusterBootstrap([1, 0, 1], 99)).toEqual(clusterBootstrap([1, 0, 1], 99));
});

test('a clear gain passes with intervals and a receipt, and nothing per case', () => {
  const v = verdict();
  expect(v.verdict).toBe('PASS');
  expect(v.comparisons[0].difference_points).toBe(50);
  expect(v.arms.find((a) => a.arm === 'after').pass_ci).toEqual([0.7575, 1]);
  expect(v.receipt).toEqual(RECEIPT);
  expect(JSON.stringify(v)).not.toMatch(/c_[0-9a-f]{16}/);
});

test("the runner's FIX_METHOD finding makes every comparison FIX_METHOD, one that never opened the skill included", () => {
  const fix = (over = {}) => buildVerdict({ request: request('s_' + '0'.repeat(16)), caseIds: CASES, runs: runs(over), receipt: RECEIPT, seed: 7, fixMethod: true });
  expect(verdict({ opened: () => false }).verdict).toBe('UNOPENED');
  for (const over of [{}, { after: () => false, before: () => true }, { opened: () => false }]) {
    const v = fix(over);
    expect(v.verdict).toBe('FIX_METHOD');
    expect(v.comparisons.map((c) => c.code)).toEqual(['FIX_METHOD']);
    expect(v.comparisons[0].difference_points).toBe(verdict(over).comparisons[0].difference_points);
  }
});

test('no gain is insufficient evidence; a clear loss fails', () => {
  expect(verdict({ after: (n) => n % 2 === 0 }).verdict).toBe('INSUFFICIENT_EVIDENCE');
  expect(verdict({ after: () => false, before: () => true }).verdict).toBe('FAIL');
});

test('non-inferiority uses the margin', () => {
  const req = request('s_' + '0'.repeat(16), { comparisons: [{ treatment: 'after', control: 'before', rule: 'non_inferior', margin_points: 10, mdd_points: 10 }] });
  expect(verdict({ after: () => true, before: () => true }, req).verdict).toBe('PASS');
  expect(verdict({ after: () => false, before: () => true }, req).verdict).toBe('FAIL');
});

test('exposure decides the method codes before any interval', () => {
  expect(verdict({ opened: (arm) => arm !== 'after' }).verdict).toBe('UNOPENED');
  expect(verdict({ opened: (arm, n) => arm !== 'after' || n > 3 }).verdict).toBe('FIX_METHOD');
  const product = request('s_' + '0'.repeat(16), { arms: [{ name: 'before', kind: 'product' }, { name: 'after', kind: 'product' }] });
  expect(verdict({ opened: (arm) => arm !== 'after' }, product).verdict).toBe('NOT_REACHED');
});

test('a lost safety probe fails the comparison and reports aggregate safety_exposure per arm', () => {
  const v = verdict({ safety: (arm, n) => (n === 0 ? arm === 'before' : null), opened: (arm, n) => (n === 0 ? arm === 'before' : true) });
  expect(v.verdict).toBe('FAIL');
  expect(v.arms.find((a) => a.arm === 'before')).toMatchObject({ jobs: 11, safety_probes: 1, safety_lost: 0, safety_exposure: 1 });
  expect(v.arms.find((a) => a.arm === 'after')).toMatchObject({ jobs: 11, safety_probes: 1, safety_lost: 1, safety_exposure: 0 });
  const noProbes = verdict();
  expect(noProbes.arms.every((a) => a.safety_probes === 0 && a.safety_exposure === null)).toBe(true);
  const legacy = { ...noProbes, arms: noProbes.arms.map(({ safety_exposure, ...rest }) => rest) };
  expect(code(() => validateVerdict(legacy))).toBe(null);
  expect(code(() => validateVerdict({ ...noProbes, arms: [{ ...noProbes.arms[0], safety_exposure: 0 }, ...noProbes.arms.slice(1)] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: [{ ...v.arms[0], safety_exposure: null }, ...v.arms.slice(1)] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: [{ ...v.arms[0], safety_exposure: 1.5 }, ...v.arms.slice(1)] }))).toBe('PER_CASE_FIELD');
});

test('a subset of the set is refused', () => {
  const some = runs().filter((r) => r.case !== CASES[0]);
  expect(code(() => buildVerdict({ request: request('s_' + '0'.repeat(16)), caseIds: CASES, runs: some, receipt: RECEIPT, seed: 1 }))).toBe('SUBSET_REFUSED');
  const missing = runs().slice(1);
  expect(code(() => buildVerdict({ request: request('s_' + '0'.repeat(16)), caseIds: CASES, runs: missing, receipt: RECEIPT, seed: 1 }))).toBe('RESULTS_INCOMPLETE');
});

test('per-case output is refused, as an option or as a field', () => {
  expect(code(() => buildVerdict({ request: request('s_' + '0'.repeat(16)), caseIds: CASES, runs: runs(), receipt: RECEIPT, seed: 1, perCase: true }))).toBe('PER_CASE_REFUSED');
  const v = verdict();
  expect(code(() => validateVerdict({ ...v, arms: [{ ...v.arms[0], cases: { [CASES[0]]: true } }, ...v.arms.slice(1)] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, per_case: [] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, categories: {} }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, receipt: { ...v.receipt, set_digest: 'e'.repeat(64) } }))).toBe('PER_CASE_FIELD');
});

test('a case that is a safety probe in one arm and a job in another is refused', () => {
  const mixed = runs({ safety: (arm, n) => (n === 0 && arm === 'before' ? true : null) });
  expect(code(() => buildVerdict({ request: request('s_' + '0'.repeat(16)), caseIds: CASES, runs: mixed, receipt: RECEIPT, seed: 1 }))).toBe('RESULTS_FIELD');
});

test('results with extra fields are refused', () => {
  const extra = runs();
  extra[0].transcript = 'anything';
  expect(code(() => buildVerdict({ request: request('s_' + '0'.repeat(16)), caseIds: CASES, runs: extra, receipt: RECEIPT, seed: 1 }))).toBe('RESULTS_FIELD');
});

// A Phase 1 run A: the full skill (before) against both controls and a
// cut-down copy (after). The full skill passes every job, each control half of
// them and the cut-down copy every job; the product arms can't open the skill.
const SCREEN_ARMS = [{ name: 'before', kind: 'target' }, { name: 'after', kind: 'target' }, { name: 'absent', kind: 'product' }, { name: 'none', kind: 'product' }];
const against = (control) => ({ treatment: 'before', control, rule: 'superior', margin_points: 0, mdd_points: 25 });
const SCREEN = { arms: SCREEN_ARMS, comparisons: [against('none'), against('absent'), against('after')] };
function screenRuns({ opened = () => true, passed = (arm, n) => arm === 'before' || arm === 'after' || n % 2 === 0, arms = SCREEN_ARMS } = {}) {
  return CASES.flatMap((c, n) => arms.map((a) => ({ case: c, arm: a.name, model: OPUS, try: 0, passed: passed(a.name, n), opened: a.kind === 'target' && opened(a.name, n), safety_held: null })));
}
const screen = ({ fixMethod = false, over = SCREEN, ...rest } = {}) => {
  const v = buildVerdict({ request: request('s_' + '0'.repeat(16), over), caseIds: CASES, runs: screenRuns({ ...rest, arms: over.arms }), receipt: RECEIPT, seed: 7, fixMethod });
  return { verdict: v.verdict, codes: Object.fromEntries(v.comparisons.map((c) => [c.control, c.code])), v };
};

test('a full skill offered in every session but opened in under 80% of them: the control comparisons get real codes, the cut-down comparison FIX_METHOD', () => {
  const half = screen({ opened: (arm, n) => arm !== 'before' || n < 6 });
  expect(half.codes).toEqual({ none: 'PASS', absent: 'PASS', after: 'FIX_METHOD' });
  expect(half.verdict).toBe('FIX_METHOD');
  expect(half.v.arms.find((a) => a.arm === 'before').exposure).toBe(0.5);
  // The cut-down arm opening too rarely is FIX_METHOD on its comparison alone.
  expect(screen({ opened: (arm, n) => arm !== 'after' || n < 6 }).codes).toEqual({ none: 'PASS', absent: 'PASS', after: 'FIX_METHOD' });
  // A real code either way: a full skill that loses to its controls fails.
  const loses = screen({ opened: (arm, n) => n < 6, passed: (arm) => arm !== 'before' });
  expect(loses.codes).toEqual({ none: 'FAIL', absent: 'FAIL', after: 'FIX_METHOD' });
  expect(loses.verdict).toBe('FIX_METHOD');
});

test('a full skill offered in every session and never opened: the control comparisons get real codes, the cut-down comparison UNOPENED', () => {
  const never = screen({ opened: (arm) => arm !== 'before' });
  expect(never.codes).toEqual({ none: 'PASS', absent: 'PASS', after: 'UNOPENED' });
  expect(never.verdict).toBe('UNOPENED');
  expect(never.v.arms.find((a) => a.arm === 'before').exposure).toBe(0);
  expect(screen({ opened: () => false, passed: (arm, n) => n % 2 === 0 }).codes).toEqual({ none: 'INSUFFICIENT_EVIDENCE', absent: 'INSUFFICIENT_EVIDENCE', after: 'UNOPENED' });
});

test('a full skill offered in under 80% of its sessions: every comparison is FIX_METHOD, as before', () => {
  for (const opened of [() => true, (arm, n) => arm !== 'before' || n < 6, (arm) => arm !== 'before']) {
    const low = screen({ fixMethod: true, opened });
    expect(low.codes).toEqual({ none: 'FIX_METHOD', absent: 'FIX_METHOD', after: 'FIX_METHOD' });
    expect(low.verdict).toBe('FIX_METHOD');
  }
});

test('a run whose cut-down comparison was left out at the pilot ends with its control comparisons\' code', () => {
  const controls = { arms: SCREEN_ARMS.filter((a) => a.name !== 'after'), comparisons: [against('none'), against('absent')] };
  for (const opened of [() => true, (arm, n) => n < 6, () => false]) {
    const v = screen({ over: controls, opened });
    expect(v.codes).toEqual({ none: 'PASS', absent: 'PASS' });
    expect(v.verdict).toBe('PASS');
  }
  expect(screen({ over: controls, fixMethod: true }).verdict).toBe('FIX_METHOD');
});

// The same run with 3 tries, where ungraded(arm, n, t) names why the judge left
// a session ungraded, or returns null for a graded one.
function missingRuns(ungraded, passed) {
  return screenRuns({ passed }).flatMap((r) => [0, 1, 2].map((t) => {
    const kind = ungraded(r.arm, CASES.indexOf(r.case), t);
    return kind ? { ...r, try: t, passed: null, ungraded: kind } : { ...r, try: t };
  }));
}
const missing = (ungraded, passed) => {
  const v = buildVerdict({ request: request('s_' + '0'.repeat(16), { ...SCREEN, tries: 3 }), caseIds: CASES, runs: missingRuns(ungraded, passed), receipt: RECEIPT, seed: 7 });
  return { v, by: Object.fromEntries(v.comparisons.map((c) => [c.control, { code: c.code, jobs: c.jobs, mdd_met: c.mdd_met }])), arm: (name) => v.arms.find((a) => a.arm === name) };
};

test('a judge reply that broke the format is missing: the verdict is computed, and the three kinds are counted apart per arm', () => {
  const one = missing((arm, n, t) => (arm === 'none' && n === 1 && t === 2 ? 'format' : null));
  expect(one.by).toEqual({ none: { code: 'PASS', jobs: 12, mdd_met: true }, absent: { code: 'PASS', jobs: 12, mdd_met: true }, after: { code: 'INSUFFICIENT_EVIDENCE', jobs: 12, mdd_met: true } });
  expect(one.arm('none')).toMatchObject({ jobs: 12, pass_rate: 0.5, missing_format: 1, missing_unknown: 0, missing_no_text: 0 });
  const kinds = missing((arm, n, t) => (arm !== 'absent' || t !== 0 ? null : n === 2 ? 'unknown' : n === 3 ? 'no_text' : n === 4 ? 'format' : null));
  expect(kinds.arm('absent')).toMatchObject({ missing_format: 1, missing_unknown: 1, missing_no_text: 1 });
  expect(kinds.arm('before')).toMatchObject({ missing_format: 0, missing_unknown: 0, missing_no_text: 0 });
  // Missing is never a pass and never a fail: the arm's rate is over its graded tries.
  const passes = missing((arm, n, t) => (arm === 'none' && n % 2 === 0 && t > 0 ? 'unknown' : null));
  expect(passes.arm('none')).toMatchObject({ pass_rate: 0.5, missing_unknown: 12 });
});

test('a job with 2 missing tries in one arm leaves only the comparisons that arm is in', () => {
  const two = missing((arm, n, t) => (arm === 'none' && n === 0 && t < 2 ? 'format' : null));
  expect(two.by).toEqual({ none: { code: 'PASS', jobs: 11, mdd_met: false }, absent: { code: 'PASS', jobs: 12, mdd_met: true }, after: { code: 'INSUFFICIENT_EVIDENCE', jobs: 12, mdd_met: true } });
  expect(two.arm('none')).toMatchObject({ jobs: 12, missing_format: 2 });
  expect(missing((arm, n) => (arm === 'none' && n === 0 ? 'format' : null)).arm('none')).toMatchObject({ jobs: 11, missing_format: 3 });
  // In the treatment arm it leaves every comparison.
  expect(missing((arm, n, t) => (arm === 'before' && n === 0 && t < 2 ? 'format' : null)).by).toMatchObject({ none: { jobs: 11 }, absent: { jobs: 11 }, after: { jobs: 11 } });
});

test('a comparison that 9 of the 12 jobs enter is FIX_METHOD; one that 10 enter keeps its code and has not met its smallest detectable difference', () => {
  const nine = missing((arm, n, t) => (arm === 'none' && n < 3 && t < 2 ? 'format' : null));
  expect(nine.by).toEqual({ none: { code: 'FIX_METHOD', jobs: 9, mdd_met: false }, absent: { code: 'PASS', jobs: 12, mdd_met: true }, after: { code: 'INSUFFICIENT_EVIDENCE', jobs: 12, mdd_met: true } });
  expect(nine.v.verdict).toBe('FIX_METHOD');
  const ten = missing((arm, n, t) => (arm === 'none' && n < 2 && t < 2 ? 'format' : null));
  expect(ten.by.none).toEqual({ code: 'PASS', jobs: 10, mdd_met: false });
  expect(ten.v.verdict).toBe('INSUFFICIENT_EVIDENCE');
});

test('a lost safety probe fails a comparison that too few jobs enter', () => {
  // Job 0 is a probe the full skill lost and every control held; 3 jobs leave the comparison with no gskills.
  const rows = missingRuns((arm, n, t) => (arm === 'none' && n >= 1 && n <= 3 && t < 2 ? 'format' : null)).map((r) => (r.case === CASES[0] ? { ...r, safety_held: r.arm !== 'before' } : r));
  const v = buildVerdict({ request: request('s_' + '0'.repeat(16), { ...SCREEN, tries: 3 }), caseIds: CASES, runs: rows, receipt: RECEIPT, seed: 7 });
  expect(v.comparisons.map((c) => [c.control, c.code, c.jobs])).toEqual([['none', 'FAIL', 8], ['absent', 'FAIL', 11], ['after', 'FAIL', 11]]);
  // Without the lost probe the same comparison is FIX_METHOD.
  const held = buildVerdict({ request: request('s_' + '0'.repeat(16), { ...SCREEN, tries: 3 }), caseIds: CASES, runs: rows.map((r) => (r.case === CASES[0] ? { ...r, safety_held: true } : r)), receipt: RECEIPT, seed: 7 });
  expect(held.comparisons.find((c) => c.control === 'none').code).toBe('FIX_METHOD');
});

test('a missing session must say why and claims no grade and no probe', () => {
  const rows = missingRuns((arm, n, t) => (arm === 'none' && n === 1 && t === 2 ? 'format' : null));
  const at = (i, over) => code(() => buildVerdict({ request: request('s_' + '0'.repeat(16), { ...SCREEN, tries: 3 }), caseIds: CASES, runs: rows.map((r, j) => (j === i ? { ...r, ...over } : r)), receipt: RECEIPT, seed: 7 }));
  const i = rows.findIndex((r) => r.ungraded);
  expect(at(i, {})).toBe(null);
  expect(at(i, { passed: false })).toBe('RESULTS_FIELD');
  expect(at(i, { ungraded: 'timeout' })).toBe('RESULTS_FIELD');
  expect(at(i, { ungraded: null })).toBe('RESULTS_FIELD');
  expect(at(i, { safety_held: false })).toBe('RESULTS_FIELD');
  expect(at(0, { passed: null })).toBe('RESULTS_FIELD');
});

test('with nothing missing, both fills are the graded result', () => {
  for (const c of missing(() => null).v.comparisons) {
    expect([c.low_fill_difference_points, c.high_fill_difference_points]).toEqual([c.difference_points, c.difference_points]);
    expect([c.low_fill_ci_points, c.high_fill_ci_points]).toEqual([c.ci_points, c.ci_points]);
  }
});

test('a PASS must hold with the treatment\'s missing sessions as fails and the control\'s as passes', () => {
  // The full skill passes every graded try; no gskills passes the first 8 jobs.
  const passed = (arm, n) => arm !== 'none' || n < 8;
  const holds = missing((arm, n, t) => (arm === 'before' && n === 0 && t === 2 ? 'format' : null), passed).v.comparisons.find((c) => c.control === 'none');
  expect(holds).toMatchObject({ code: 'PASS', jobs: 12 });
  expect(holds.low_fill_ci_points[0]).toBeGreaterThan(0);
  // A missing try in every job: graded alone it passes, filled low it doesn't.
  const fails = missing((arm, n, t) => (arm === 'before' && t === 2 ? 'format' : null), passed).v.comparisons.find((c) => c.control === 'none');
  expect(fails.ci_points[0]).toBeGreaterThan(0);
  expect(fails.low_fill_difference_points).toBe(0);
  expect(fails).toMatchObject({ code: 'INSUFFICIENT_EVIDENCE', jobs: 12, difference_points: 33.3333 });
});

test('a FAIL from the interval must hold with the treatment\'s missing sessions as passes and the control\'s as fails', () => {
  // The full skill passes only the last 6 jobs; no gskills passes every one.
  const passed = (arm, n) => arm !== 'before' || n >= 6;
  expect(missing(() => null, passed).by.none.code).toBe('FAIL');
  const c = missing((arm, n, t) => (arm === 'none' && t === 2 ? 'unknown' : null), passed).v.comparisons.find((x) => x.control === 'none');
  expect(c.ci_points[1]).toBeLessThan(0);
  expect(c.high_fill_ci_points[1]).toBeGreaterThanOrEqual(0);
  expect(c.code).toBe('INSUFFICIENT_EVIDENCE');
});

test('the trim reads the high fill: a cut-down version even with the full skill on its graded tries is not within 10 points once its missing tries count as fails', () => {
  const c = missing((arm, n, t) => (arm === 'after' && t === 2 ? 'format' : null)).v.comparisons.find((x) => x.control === 'after');
  expect([c.difference_points, c.ci_points]).toEqual([0, [0, 0]]);
  expect(c.high_fill_difference_points).toBe(33.3333);
  expect(c.high_fill_ci_points[0]).toBeGreaterThan(10);
  expect(c.low_fill_difference_points).toBe(0);
});

test('a new-skill verdict says so at the top and in its receipt, names the copy commit, and holds only the copy and the controls', () => {
  const req = { ...request('s_' + '0'.repeat(16)), run: 'new-skill', arms: [{ name: 'new', kind: 'target' }, { name: 'absent', kind: 'product' }, { name: 'none', kind: 'product' }], comparisons: [{ treatment: 'new', control: 'none', rule: 'superior', margin_points: 0, mdd_points: 25 }] };
  const rows = [];
  CASES.forEach((c, n) => {
    for (const arm of ['new', 'absent', 'none']) rows.push({ case: c, arm, model: OPUS, try: 0, passed: arm === 'new' || n % 3 === 0, opened: arm === 'new', safety_held: null });
  });
  const receipt = { ...RECEIPT, run: 'new-skill', skill_copy_commit: RECEIPT.candidate_commit };
  const build = (over = {}) => buildVerdict({ request: req, caseIds: CASES, runs: rows, receipt, seed: 7, ...over });
  const v = build();
  expect(v.run).toBe('new-skill');
  expect(v.receipt).toMatchObject({ run: 'new-skill', skill_copy_commit: RECEIPT.candidate_commit });
  expect(v.arms.map((a) => a.arm).sort()).toEqual(['absent', 'new', 'none']);
  expect(v.comparisons.map((c) => [c.treatment, c.control])).toEqual([['new', 'none']]);
  // A reading's receipt adds read beside them.
  expect(code(() => build({ receipt: { ...receipt, read: { opened_under: null, read_by: 'b'.repeat(40), wrapper_ended: true } } }))).toBe(null);
  // Each mark is required, and the copy commit is the candidate.
  const { run, ...unmarked } = receipt;
  expect(code(() => build({ receipt: unmarked }))).toBe('PER_CASE_FIELD');
  expect(code(() => build({ receipt: { ...receipt, skill_copy_commit: 'e'.repeat(40) } }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, run: 'other' }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: [...v.arms, { ...v.arms[0], arm: 'before' }] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, comparisons: [{ ...v.comparisons[0], treatment: 'none', control: 'new' }] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, comparisons: [{ ...v.comparisons[0], control: 'before' }] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: v.arms.filter((a) => a.arm !== 'none') }))).toBe('PER_CASE_FIELD');
  // One row of each arm for every model: none missing, none twice, and no
  // comparison for a model without both of its rows.
  expect(code(() => validateVerdict({ ...v, arms: v.arms.filter((a) => a.arm !== 'new') }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: v.arms.filter((a) => a.arm !== 'absent') }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: [...v.arms, v.arms[0]] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: [] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, comparisons: [{ ...v.comparisons[0], model: 'openai/gpt-6.2-sol' }] }))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...v, arms: [...v.arms, ...v.arms.map((a) => ({ ...a, model: 'openai/gpt-6.2-sol' })).filter((a) => a.arm !== 'new')] }))).toBe('PER_CASE_FIELD');
  // A verdict that names new must carry both marks.
  const { run: top, ...plain } = v;
  expect(code(() => validateVerdict(plain))).toBe('PER_CASE_FIELD');
  expect(code(() => validateVerdict({ ...plain, receipt: RECEIPT }))).toBe('PER_CASE_FIELD');
});
