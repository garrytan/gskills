import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { ensureDir, writeFileDurable } from './fsutil.js';
import { releaseLeaseAsync, tryAcquireLeaseAsync } from './lock.js';
import { skillIndexRoot } from './paths.js';

export type LedgerTerminalReason =
  | 'settled'
  | 'pre_dispatch_abort'
  | 'client_error_4xx'
  | 'dispatched_timeout'
  | 'ttl_expired';
export interface ReserveRequest {
  reservationId: string;
  model: string;
  estimateUsd: number;
  dispatchedTimeoutFallbackUsd: number;
  maxUsdPerDay: number;
  ttlMs: number;
  nowMs: number;
}
type Admission =
  | { ok: true; day: string; spentUsd: number }
  | { ok: false; reason: 'daily_cap' | 'ledger_unavailable' | 'aborted'; day: string; spentUsd: number };
export interface BudgetLedgerAdapter {
  readSpend(
    nowMs?: number,
  ): Promise<{ day: string; settled_usd: number; active_reserved_usd: number; charged_usd: number }>;
  reserve(req: ReserveRequest, signal?: AbortSignal): Promise<Admission>;
  finalize(id: string, day: string, reason: LedgerTerminalReason, chargeUsd: number, nowMs?: number): Promise<boolean>;
}
type V1Doc = { v: 1; day: string; charged_usd: number };
type Hold = { est_usd: number; fallback_usd: number; at_ms: number; exp_ms: number };
type PendingProjection = {
  from_day: string | null;
  from_usd: number | null;
  to_day: string;
  to_usd: number;
};
type State = {
  v: 1;
  day: string;
  settled_usd: number;
  last_projected_charged_usd: number;
  reservations: Record<string, Hold>;
  recent_finalized: Record<string, number>;
  pending_projection?: PendingProjection;
};
type LoadResult =
  | { kind: 'missing' }
  | { kind: 'ok'; data: Record<string, unknown> }
  | { kind: 'corrupt'; error: Error }
  | { kind: 'unsafe'; error: Error };
type V1Status =
  | { kind: 'missing' }
  | { kind: 'ok'; doc: V1Doc }
  | { kind: 'malformed_day' }
  | { kind: 'corrupt' }
  | { kind: 'unsafe'; error: Error };

export type BudgetLedgerWriteStage = 'side-pending' | 'v1';
let stageHookForTests: ((stage: BudgetLedgerWriteStage) => void) | null = null;
export function __setBudgetLedgerStageHookForTests(fn: ((stage: BudgetLedgerWriteStage) => void) | null): void {
  stageHookForTests = fn;
}

const MAX_LEDGER_BYTES = 1024 * 1024;
const LOCK_WAIT_BUDGET_MS = 450;
const LOCK_BACKOFF_BASE_MS = 2;
const LOCK_BACKOFF_CAP_MS = 32;
const DAY_RE = /^\d{4}-\d\d-\d\d$/;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const money = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const active = (s: State) => round6(Object.values(s.reservations).reduce((sum, h) => sum + h.est_usd, 0));
const charged = (s: State) => round6(s.settled_usd + active(s));
const keyOK = (id: string) => /^[\w-]{1,128}$/.test(id) && !(id in Object.prototype);

function isValidDay(s: unknown): s is string {
  if (typeof s !== 'string' || !DAY_RE.test(s)) return false;
  const ms = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

function loadRegular(filePath: string): LoadResult {
  let raw: string;
  try {
    const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_LEDGER_BYTES) {
        return { kind: 'unsafe', error: new Error('Not a bounded regular budget ledger file.') };
      }
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unsafe', error: e instanceof Error ? e : new Error(String(e)) };
  }
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { kind: 'corrupt', error: new Error('Unreadable budget record.') };
    }
    return { kind: 'ok', data: data as Record<string, unknown> };
  } catch (e) {
    return { kind: 'corrupt', error: e instanceof Error ? e : new Error(String(e)) };
  }
}

function parseV1Status(loaded: LoadResult): V1Status {
  if (loaded.kind === 'missing') return { kind: 'missing' };
  if (loaded.kind === 'unsafe') return { kind: 'unsafe', error: loaded.error };
  if (loaded.kind === 'corrupt') return { kind: 'corrupt' };
  const d = loaded.data;
  if (d.v !== 1 || !money(d.charged_usd) || typeof d.day !== 'string') return { kind: 'corrupt' };
  if (!isValidDay(d.day)) return { kind: 'malformed_day' };
  return { kind: 'ok', doc: { v: 1, day: d.day, charged_usd: d.charged_usd } };
}

function parsePendingProjection(raw: unknown): PendingProjection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (!isValidDay(p.to_day) || !money(p.to_usd)) return null;
  const fromNull = p.from_day === null && p.from_usd === null;
  const fromValid = isValidDay(p.from_day) && money(p.from_usd);
  if (!fromNull && !fromValid) return null;
  return {
    from_day: fromNull ? null : (p.from_day as string),
    from_usd: fromNull ? null : (p.from_usd as number),
    to_day: p.to_day,
    to_usd: p.to_usd,
  };
}

function parseSide(loaded: LoadResult): State | null {
  if (loaded.kind !== 'ok') return null;
  const d = loaded.data;
  if (
    d.v !== 1 ||
    !money(d.settled_usd) ||
    !money(d.last_projected_charged_usd) ||
    !isValidDay(d.day) ||
    !d.reservations ||
    typeof d.reservations !== 'object' ||
    Array.isArray(d.reservations) ||
    !d.recent_finalized ||
    typeof d.recent_finalized !== 'object' ||
    Array.isArray(d.recent_finalized)
  ) {
    return null;
  }
  let pending_projection: PendingProjection | undefined;
  if (Object.hasOwn(d, 'pending_projection') && d.pending_projection !== undefined) {
    const parsed = parsePendingProjection(d.pending_projection);
    if (!parsed) return null;
    pending_projection = parsed;
  }
  const reservations: Record<string, Hold> = {};
  for (const [id, rawHold] of Object.entries(d.reservations as Record<string, unknown>)) {
    const h = rawHold as Partial<Hold> | null;
    if (
      !keyOK(id) ||
      !h ||
      typeof h !== 'object' ||
      Array.isArray(h) ||
      !money(h.est_usd) ||
      !money(h.fallback_usd) ||
      typeof h.exp_ms !== 'number' ||
      !Number.isFinite(h.exp_ms) ||
      typeof h.at_ms !== 'number' ||
      !Number.isFinite(h.at_ms)
    ) {
      return null;
    }
    reservations[id] = { est_usd: h.est_usd, fallback_usd: h.fallback_usd, at_ms: h.at_ms, exp_ms: h.exp_ms };
  }
  const recent_finalized: Record<string, number> = {};
  for (const [id, t] of Object.entries(d.recent_finalized as Record<string, unknown>)) {
    if (!keyOK(id) || typeof t !== 'number' || !Number.isFinite(t)) return null;
    recent_finalized[id] = t;
  }
  return {
    v: 1,
    day: d.day,
    settled_usd: d.settled_usd,
    last_projected_charged_usd: d.last_projected_charged_usd,
    reservations,
    recent_finalized,
    ...(pending_projection ? { pending_projection } : {}),
  };
}

function stripPending(s: State): State {
  const { pending_projection: _pending, ...clean } = s;
  return clean;
}

type PendingResolution =
  | { kind: 'ok'; effectiveV1: V1Doc | null }
  | { kind: 'ambiguous'; conservativeV1: V1Doc };

function resolvePending(actualV1: V1Doc | null, prev: State | null, now: number): PendingResolution {
  const pp = prev?.pending_projection;
  if (!pp) return { kind: 'ok', effectiveV1: actualV1 };
  if (actualV1 && actualV1.day === pp.to_day && actualV1.charged_usd === pp.to_usd) {
    return { kind: 'ok', effectiveV1: actualV1 };
  }
  const matchesFrom =
    pp.from_day === null
      ? actualV1 === null
      : actualV1 !== null && actualV1.day === pp.from_day && actualV1.charged_usd === pp.from_usd;
  if (matchesFrom) return { kind: 'ok', effectiveV1: { v: 1, day: pp.to_day, charged_usd: pp.to_usd } };
  if (actualV1 !== null && actualV1.day === pp.to_day && pp.to_day >= dayOf(now)) {
    const baseFrom = pp.from_day === null ? 0 : pp.from_day === pp.to_day && pp.from_usd !== null ? pp.from_usd : null;
    const interveningDelta =
      baseFrom !== null && actualV1.charged_usd > baseFrom ? round6(actualV1.charged_usd - baseFrom) : 0;
    const bound = Math.max(actualV1.charged_usd, round6(pp.to_usd + interveningDelta));
    return { kind: 'ambiguous', conservativeV1: { v: 1, day: pp.to_day, charged_usd: bound } };
  }
  return { kind: 'ok', effectiveV1: actualV1 };
}

function reconcile(v1: V1Doc | null, prev: State | null, now: number): { day: string; legacy: number; state: State } {
  const today = dayOf(now);
  const tomorrow = dayOf(now + 86400000);
  const day = v1 && v1.day > today && v1.day <= tomorrow ? v1.day : today;
  const legacy = v1 && v1.day === day ? v1.charged_usd : 0;
  let state: State;
  if (!v1 || v1.day !== day || !prev || prev.day !== day) {
    state = {
      v: 1,
      day,
      settled_usd: legacy,
      last_projected_charged_usd: legacy,
      reservations: {},
      recent_finalized: {},
    };
  } else {
    state = {
      v: 1,
      day: prev.day,
      settled_usd: prev.settled_usd,
      last_projected_charged_usd: prev.last_projected_charged_usd,
      reservations: { ...prev.reservations },
      recent_finalized: { ...prev.recent_finalized },
    };
    const delta = round6(legacy - state.last_projected_charged_usd);
    if (delta > 0) {
      state.settled_usd = round6(state.settled_usd + delta);
    } else if (delta < 0) {
      const activeNow = active(state);
      if (legacy >= activeNow) {
        state.settled_usd = round6(legacy - activeNow);
      } else {
        state.settled_usd = legacy;
        state.reservations = {};
        state.recent_finalized = {};
      }
    }
  }
  for (const [id, h] of Object.entries(state.reservations)) {
    if (h.exp_ms <= now || h.at_ms > now + 60000) {
      state.settled_usd = round6(state.settled_usd + h.fallback_usd);
      delete state.reservations[id];
      state.recent_finalized[id] = now;
    }
  }
  return { day, legacy, state };
}

export function createBudgetLedger(home: string): BudgetLedgerAdapter {
  const dir = skillIndexRoot(home),
    path = join(dir, 'router-spend.json'),
    side = join(dir, 'router-reservations.json');
  async function locked<T>(
    now: number,
    fn: (s: State, waitedMs: number) => T,
    signal?: AbortSignal,
    maxWaitMs = LOCK_WAIT_BUDGET_MS,
  ): Promise<T> {
    signal?.throwIfAborted();
    ensureDir(dir);
    const startedAt = performance.now();
    const waitDeadline = startedAt + Math.min(LOCK_WAIT_BUDGET_MS, Math.max(0, maxWaitMs));
    let lease;
    let waited = false;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      lease = await tryAcquireLeaseAsync(path + '.lock', { purpose: 'router-spend', leaseMs: 2000 });
      if (lease) break;
      const remaining = waitDeadline - performance.now();
      if (remaining <= 0) break;
      waited = true;
      const base = Math.min(LOCK_BACKOFF_CAP_MS, LOCK_BACKOFF_BASE_MS * 2 ** Math.min(attempt, 4));
      const delay = Math.min(Math.ceil(base * (0.75 + Math.random() * 0.5)), Math.ceil(remaining));
      await sleep(delay, undefined, { signal });
    }
    if (!lease) throw new Error('Spend ledger is busy.');
    const waitedMs = waited ? performance.now() - startedAt : 0;
    try {
      signal?.throwIfAborted();
      const v1Status = parseV1Status(loadRegular(path));
      if (v1Status.kind === 'unsafe') throw v1Status.error;
      if (v1Status.kind === 'corrupt') throw new Error('Invalid spend ledger.');
      const sideLoaded = loadRegular(side);
      if (sideLoaded.kind === 'unsafe') throw sideLoaded.error;
      const prev = sideLoaded.kind === 'missing' ? null : parseSide(sideLoaded);
      if (sideLoaded.kind !== 'missing' && !prev) throw new Error('Invalid reservation ledger.');
      const actualV1 = v1Status.kind === 'ok' ? v1Status.doc : null;
      const resolved = resolvePending(actualV1, prev, now);
      if (resolved.kind === 'ambiguous') throw new Error('Ambiguous interrupted spend ledger.');
      const prevClean = prev ? stripPending(prev) : null;
      const { day, state } = reconcile(resolved.effectiveV1, prevClean, now);
      const result = fn(state, waitedMs);
      const recent = Object.entries(state.recent_finalized)
        .filter(([, t]) => t > now - 600000)
        .sort((a, b) => b[1] - a[1]);
      state.recent_finalized = Object.fromEntries(recent.slice(0, 512));
      state.last_projected_charged_usd = charged(state);
      const v1NeedsWrite =
        !actualV1 || actualV1.day !== day || actualV1.charged_usd !== state.last_projected_charged_usd;
      const finalSideJson = JSON.stringify(state);
      const finalSideText = finalSideJson + '\n';
      if (Buffer.byteLength(finalSideText, 'utf8') > MAX_LEDGER_BYTES) {
        throw new Error('Budget ledger size limit exceeded.');
      }
      const sideNeedsWrite =
        prev === null || prev.pending_projection !== undefined || JSON.stringify(prevClean) !== finalSideJson;
      if (v1NeedsWrite) {
        const pendingState: State = {
          ...state,
          pending_projection: {
            from_day: actualV1 ? actualV1.day : null,
            from_usd: actualV1 ? actualV1.charged_usd : null,
            to_day: day,
            to_usd: state.last_projected_charged_usd,
          },
        };
        const pendingText = JSON.stringify(pendingState) + '\n';
        const v1Text = JSON.stringify({ v: 1, day, charged_usd: state.last_projected_charged_usd }) + '\n';
        if (
          Buffer.byteLength(pendingText, 'utf8') > MAX_LEDGER_BYTES ||
          Buffer.byteLength(v1Text, 'utf8') > MAX_LEDGER_BYTES
        ) {
          throw new Error('Budget ledger size limit exceeded.');
        }
        writeFileDurable(side, pendingText);
        stageHookForTests?.('side-pending');
        writeFileDurable(path, v1Text);
        stageHookForTests?.('v1');
        writeFileDurable(side, finalSideText);
      } else if (sideNeedsWrite) {
        writeFileDurable(side, finalSideText);
      }
      return result;
    } finally {
      await releaseLeaseAsync(lease);
    }
  }
  return {
    async readSpend(now = Date.now()) {
      const today = dayOf(now);
      const v1Status = parseV1Status(loadRegular(path));
      if (v1Status.kind === 'unsafe' || v1Status.kind === 'corrupt') {
        return { day: today, settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 };
      }
      const actualV1 = v1Status.kind === 'ok' ? v1Status.doc : null;
      const sideLoaded = loadRegular(side);
      const prev = parseSide(sideLoaded);
      const resolved = resolvePending(actualV1, prev, now);
      const effectiveV1 = resolved.kind === 'ambiguous' ? resolved.conservativeV1 : resolved.effectiveV1;
      if (!effectiveV1) return { day: today, settled_usd: 0, active_reserved_usd: 0, charged_usd: 0 };
      const { state } = reconcile(effectiveV1, prev ? stripPending(prev) : null, now);
      return {
        day: state.day,
        settled_usd: state.settled_usd,
        active_reserved_usd: active(state),
        charged_usd: charged(state),
      };
    },
    async reserve(req, signal) {
      try {
        if (
          !keyOK(req.reservationId) ||
          ![req.estimateUsd, req.dispatchedTimeoutFallbackUsd, req.maxUsdPerDay, req.ttlMs].every(money) ||
          req.dispatchedTimeoutFallbackUsd > req.estimateUsd
        )
          throw new Error('Invalid reservation.');
        const ttlMs = Math.min(300000, Math.max(1, req.ttlMs));
        return await locked<Admission>(
          req.nowMs,
          (s, waitedMs) => {
            if (waitedMs >= ttlMs) throw new Error('Reservation expired while waiting for spend ledger.');
            const spentUsd = charged(s),
              day = s.day,
              id = req.reservationId;
            if (Object.hasOwn(s.reservations, id) || Object.hasOwn(s.recent_finalized, id))
              return { ok: false, reason: 'ledger_unavailable', day, spentUsd };
            if (round6(spentUsd + req.estimateUsd) > req.maxUsdPerDay)
              return { ok: false, reason: 'daily_cap', day, spentUsd };
            s.reservations[id] = {
              est_usd: round6(req.estimateUsd),
              fallback_usd: round6(req.dispatchedTimeoutFallbackUsd),
              at_ms: req.nowMs,
              exp_ms: req.nowMs + ttlMs,
            };
            return { ok: true, day, spentUsd: charged(s) };
          },
          signal,
          ttlMs,
        );
      } catch {
        return {
          ok: false,
          reason: signal?.aborted ? 'aborted' : 'ledger_unavailable',
          day: dayOf(req.nowMs),
          spentUsd: 0,
        };
      }
    },
    async finalize(id, day, reason, charge, now = Date.now()) {
      try {
        return await locked(now, (s) => {
          if (s.day !== day || !Object.hasOwn(s.reservations, id) || !money(charge)) return false;
          const cost =
            reason === 'settled'
              ? charge
              : reason === 'dispatched_timeout' || reason === 'ttl_expired'
                ? s.reservations[id].fallback_usd
                : 0;
          s.settled_usd = round6(s.settled_usd + cost);
          delete s.reservations[id];
          s.recent_finalized[id] = now;
          return true;
        });
      } catch {
        return false;
      }
    },
  };
}
