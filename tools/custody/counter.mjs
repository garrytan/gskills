// Opening counters, rebuilt from the decryption log on every start, and the
// rules that retire a case. The limits file is required: its numbers are set
// in a preregistration, and the tools refuse to run without it.
import { append, actorOf, ID, openKey, readLog, REASONS, verifyLines } from './log.mjs';
import { args, cli, custodyRoot, emit, ensureDir, fail, isMain, layout, readJson, writeCustodyFile } from './paths.mjs';
import { sealedAllowed } from './providers.mjs';

const LIMIT_KEYS = ['retire_after_decisions', 'retire_after_sends', 'max_queries_per_family'];
export const HOLD_AFTER_REFUSALS = 3;

export function loadLimits(root) {
  const v = readJson(layout(root).limits, 'LIMITS_MISSING', 'LIMITS_BAD');
  if (!v || v.version !== 1) fail('LIMITS_BAD');
  for (const k of Object.keys(v)) if (k !== 'version' && k !== 'note' && !LIMIT_KEYS.includes(k)) fail('LIMITS_BAD');
  for (const k of LIMIT_KEYS) if (!Number.isSafeInteger(v[k]) || v[k] < 1) fail('LIMITS_BAD');
  return v;
}

export function rebuild(lines, limits) {
  const cases = {};
  const sets = {};
  const caseOf = (c) => (cases[c] ??= { sends: {}, total: 0, retired: null });
  const setOf = (s) => (sets[s] ??= { skill: null, cases: [], staged: false, decisions: 0, failed: false, state: 'live', queries: {}, refusals: 0, held: false });
  const retire = (c, why) => (caseOf(c).retired ??= why);
  const opens = new Map();
  for (const l of lines) {
    for (const [model, per] of Object.entries(l.sends ?? {})) {
      for (const [c, n] of Object.entries(per)) {
        const k = caseOf(c);
        k.sends[model] = (k.sends[model] ?? 0) + n;
        k.total += n;
        if (n > 0 && !sealedAllowed(model)) retire(c, 'PROVIDER');
      }
    }
    if (l.kind === 'SEAL') Object.assign(setOf(l.set), { skill: l.skill, cases: l.cases });
    if (l.kind === 'STAGED') setOf(l.set).staged = true;
    if (l.kind === 'OPEN' && l.purpose === 'run' && l.family) setOf(l.set).queries[l.family] = (setOf(l.set).queries[l.family] ?? 0) + 1;
    if (l.kind === 'OPEN') opens.set(openKey(l), l);
    // A counted run refused before any key reached the runner sent nothing, so
    // its reservation is given back: the family's query and the planned sends.
    // Three such refusals in a row hold the set until a CLEAR line.
    if (l.kind === 'CLOSE' && l.purpose === 'run') {
      const s = setOf(l.set);
      const open = opens.get(openKey(l));
      if (l.refusal && open) {
        for (const [model, per] of Object.entries(open.sends ?? {})) {
          for (const [c, n] of Object.entries(per)) {
            caseOf(c).sends[model] -= n;
            caseOf(c).total -= n;
          }
        }
        if (open.family) s.queries[open.family] -= 1;
        s.refusals += 1;
        if (s.refusals >= HOLD_AFTER_REFUSALS) s.held = true;
      } else s.refusals = 0;
    }
    if (l.kind === 'CLEAR') Object.assign(setOf(l.set), { refusals: 0, held: false });
    if (l.kind === 'VERDICT') {
      setOf(l.set).decisions += 1;
      if (l.verdict === 'FAIL') setOf(l.set).failed = true;
    }
    if (l.kind === 'SPENT' && setOf(l.set).state === 'live') setOf(l.set).state = 'spent';
    if (l.kind === 'LOST') setOf(l.set).state = 'lost';
    if (l.kind === 'RETIRE') for (const c of l.cases) retire(c, l.reason === 'transcript' ? 'TRANSCRIPT' : 'LEAK');
  }
  for (const s of Object.values(sets)) {
    if (s.state === 'live' && (s.failed || s.decisions >= limits.retire_after_decisions)) s.state = 'spent';
    for (const c of s.cases) {
      if (s.state !== 'live') retire(c, s.state === 'lost' ? 'SET_LOST' : 'SET_SPENT');
      if (caseOf(c).total >= limits.retire_after_sends) retire(c, 'SEND_LIMIT');
    }
  }
  return { cases, sets };
}

// The check before a set is opened for a run: the set is live, its manifest
// was staged (a STAGED line follows its SEAL line), no case in it
// is retired, the planned sends fit under the limit, and the family has not
// used up its queries on this set.
export function checkOpen(state, limits, { set, sends = {}, family }) {
  const s = state.sets[set];
  if (!s || !s.skill) fail('SET_UNKNOWN');
  if (s.state === 'lost') fail('SET_LOST');
  if (s.state === 'spent') fail('SET_SPENT');
  if (!s.staged) fail('SET_NOT_STAGED');
  if (s.held) fail('SET_HELD');
  const planned = {};
  for (const per of Object.values(sends)) for (const [c, n] of Object.entries(per)) planned[c] = (planned[c] ?? 0) + n;
  for (const c of s.cases) {
    const k = state.cases[c];
    if (k?.retired) fail('CASE_RETIRED');
    if ((k?.total ?? 0) + (planned[c] ?? 0) > limits.retire_after_sends) fail('SEND_LIMIT');
  }
  if (family && (s.queries[family] ?? 0) >= limits.max_queries_per_family) fail('QUERY_CAP');
  return s;
}

export function loadState(root) {
  const limits = loadLimits(root);
  const lines = readLog(root);
  verifyLines(lines);
  const state = rebuild(lines, limits);
  ensureDir(layout(root).state, root);
  writeCustodyFile(layout(root).counters, root, JSON.stringify(state) + '\n');
  return { limits, lines, state };
}

function summary(state) {
  const sets = Object.values(state.sets);
  const cases = Object.values(state.cases);
  return { sets: sets.length, live_sets: sets.filter((s) => s.state === 'live').length, unstaged: sets.filter((s) => s.skill && !s.staged && s.state === 'live').length, cases: cases.length, retired: cases.filter((c) => c.retired).length };
}

const REASON_FLAG = (r) => (REASONS.includes(r) ? r : fail('USAGE'));

async function main(argv) {
  const { command, flags } = args(argv, {
    show: {},
    retire: { set: 'str', cases: 'str', reason: 'str' },
    spend: { set: 'str', reason: 'str' },
    'spend-all': { reason: 'str' },
    'lose-all': { reason: 'str' },
    clear: { set: 'str', reason: 'str' },
  });
  const root = custodyRoot();
  const { state } = loadState(root);
  if (command === 'show') return emit(summary(state));
  const actor = actorOf();
  const reason = REASON_FLAG(flags.reason);
  if (command === 'retire') {
    const cases = String(flags.cases ?? '').split(',');
    if (!ID.set.test(flags.set ?? '') || !state.sets[flags.set] || !cases.every((c) => state.sets[flags.set].cases.includes(c))) fail('USAGE');
    append(root, { kind: 'RETIRE', set: flags.set, cases, reason }, actor);
  } else if (command === 'clear') {
    if (reason !== 'operator') fail('USAGE');
    if (!state.sets[flags.set ?? '']?.held) fail('SET_NOT_HELD');
    append(root, { kind: 'CLEAR', set: flags.set, reason }, actor);
  } else if (command === 'spend') {
    if (reason === 'key-leak') fail('KEY_LEAK_ALL_SETS');
    if (!state.sets[flags.set ?? '']) fail('SET_UNKNOWN');
    append(root, { kind: 'SPENT', set: flags.set, reason }, actor);
  } else {
    const kind = command === 'spend-all' ? 'SPENT' : 'LOST';
    const every = kind === 'LOST' || reason === 'key-leak';
    for (const [set, s] of Object.entries(state.sets)) if (s.state === 'live' || (every && s.state !== 'lost')) append(root, { kind, set, reason }, actor);
  }
  emit(summary(loadState(root).state));
}

if (isMain(import.meta.url)) cli(main);
