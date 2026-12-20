import { basename, dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { PathActivationEvent } from '../hooks.js';
import type { HostRuntimeData } from '../host.js';
import { pickApplicabilityEnv } from './applicability.js';
import type { Harness } from './block.js';
import type { BookSurfacingContext } from './book-index.js';
import type { CallerScope } from './lesson-policy.js';
import type { InprocPendingCommit, InprocSkillReadError, InprocSkillReadResult, InprocWorkerData, InprocWorkerRequest, InprocWorkerResponse } from './inproc-worker-host.js';
import type { PinnedBlock } from './pinned-block.js';
import type { Suggestion, TurnInput, TurnOutput } from './resolve.js';

export const RETIRE_GRACE_MS = 1000;
export const STUCK_AFTER = 3;

export interface InprocResolverWorkerOptions {
  /** Content-addressed bundle directory containing inproc-entry.js (optional: defaults to sibling inproc-entry.js). */
  bundleDir?: string;
  /** Explicit worker entry path or URL override (takes precedence over bundleDir). */
  workerEntryUrl?: URL | string;
  /** Host runtime paths & metadata. */
  runtime: HostRuntimeData;
  /** Catalog names to resolve against (e.g., ['openclaw-user'], ['gskills-pi-user']). */
  catalogs: string[];
  /** Harness identifier (e.g., 'openclaw', 'pi'). */
  harness: Harness;
  /** Strict per-turn deadline in milliseconds (default: 200). */
  deadlineMs?: number;
  /** Pre-warm worker on creation (default: true unless GSKILLS_RESOLVER=off). */
  preWarm?: boolean;
  /** Environment snapshot used only for kill-switch check (worker always spawns with env: {}). */
  env?: NodeJS.ProcessEnv;
  /** Grace period in ms to drain pending commits when retiring a generation (default: RETIRE_GRACE_MS = 1000). */
  retireGraceMs?: number;
  /** Consecutive in-worker turn timeouts before recycling a stuck worker (default: STUCK_AFTER = 3). */
  stuckAfter?: number;
  /** Crash backoff base in ms (default: 1000, exponential up to maxBackoffMs). */
  baseBackoffMs?: number;
  /** Maximum backoff in ms (default: 30000). */
  maxBackoffMs?: number;
  /** Circuit-breaker window in ms (default: 60000). */
  circuitWindowMs?: number;
  /** Consecutive crashes within circuitWindowMs to trip the breaker (default: 3). */
  circuitThreshold?: number;
  /** Circuit-breaker open cooldown in ms (default: 30000). */
  circuitCooldownMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Test-only stall/crash injection passed to the worker. */
  testStall?: InprocWorkerData['testStall'];
  /** Test-only delay in ms when testStall === 'late'. */
  testDelayMs?: number;
}

export interface InprocResolveResult {
  block: string;
  suggestions: Suggestion[];
  meta: TurnOutput['meta'] | null;
  output: TurnOutput | null;
  shadowOutput?: TurnOutput | null;
  generation: number;
  turnId: string;
  failedOpen: boolean;
  reason?: 'kill_switch' | 'circuit_open' | 'backoff' | 'timeout' | 'worker_error' | 'closed' | 'superseded';
}

export interface InprocSelfTestResult {
  ok: boolean;
  shadowOutput: TurnOutput | null;
  timingMs: number;
  error?: string;
}

export interface InprocResolverStats {
  alive: boolean;
  closed: boolean;
  generation: number;
  spawns: number;
  recycles: number;
  timeouts: number;
  inWorkerTimeouts: number;
  droppedLateReplies: number;
  committedTurns: number;
  crashes: number;
  consecutiveCrashes: number;
  circuitOpenUntil: number;
  backoffUntil: number;
}

export interface InprocReloadOptions {
  bundleDir?: string;
  workerEntryUrl?: URL | string;
  runtime?: HostRuntimeData;
  catalogs?: string[];
  retireGraceMs?: number;
  readyTimeoutMs?: number;
  testStall?: InprocWorkerData['testStall'];
  testDelayMs?: number;
}

export interface InprocResolverWorker {
  resolve(
    input: Partial<TurnInput> & { message: string },
    opts?: {
      turnId?: string;
      deadlineMs?: number;
      shadow?: boolean;
      readRoot?: string;
      audience?: 'owner' | 'others';
      callerScope?: CallerScope;
      hidden?: readonly string[];
      pathRouted?: boolean;
      loadHint?: string;
      awaitCommit?: boolean;
      preloaded?: readonly string[];
      bookSurfacing?: BookSurfacingContext;
      catalogs?: string[];
      runtime?: HostRuntimeData;
      applicabilityLayer?: 'on' | 'off';
      allowOptInHint?: boolean;
      actorId?: string;
    },
  ): Promise<InprocResolveResult>;
  sessionStartPins(pins: unknown, opts?: { deadlineMs?: number; runtime?: HostRuntimeData; disabledClaudePlugins?: readonly string[]; callerScope?: CallerScope }): Promise<{ block: string; pinned: PinnedBlock | null; failedOpen: boolean }>;
  recordActivation(
    event: PathActivationEvent,
    opts?: { deadlineMs?: number; catalogs?: string[]; runtime?: HostRuntimeData; authorizedIds?: readonly string[]; hiddenIds?: readonly string[]; audience?: 'owner' | 'others' },
  ): Promise<{ activated: boolean; id: string | null; failedOpen: boolean }>;
  readSkill(
    req: {
      id: string;
      allowedRoot: string;
      audience?: 'owner' | 'others';
      callerScope?: CallerScope;
      hidden?: readonly string[];
      authorizedIds?: readonly string[];
      maxBytes?: number;
      sessionId?: string;
      actorId?: string;
    },
    opts?: { deadlineMs?: number; catalogs?: string[]; runtime?: HostRuntimeData },
  ): Promise<InprocSkillReadResult | InprocSkillReadError>;
  resetSession(sessionId: string, opts?: { deadlineMs?: number; runtime?: HostRuntimeData }): Promise<boolean>;
  logEvent(row: Record<string, unknown>, opts?: { runtime?: HostRuntimeData }): Promise<void>;
  selfTest(sampleMessage?: string, opts?: { deadlineMs?: number }): Promise<InprocSelfTestResult>;
  reload(next?: InprocReloadOptions): Promise<{ generation: number; retiredDrained: boolean; ready: boolean }>;
  flushCommits(): Promise<void>;
  stats(): InprocResolverStats;
  close(): Promise<void>;
}

function isKillSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return String(env.GSKILLS_RESOLVER ?? '').trim().toLowerCase() === 'off';
}

/**
 * Create a pre-warmed, worker_threads-isolated resolver client for long-lived
 * in-process hosts (OpenClaw plugin, Pi). Spawns with env: {} and execArgv: [],
 * enforces offline: true / router: false, correlates every turn by
 * (generation, seq, turnId), drops late replies, commits ONLY active delivered
 * turns, drains commits during RETIRE_GRACE on bundle upgrade, recycles stuck
 * workers after STUCK_AFTER in-worker timeouts, logs daily JSONL stats, and
 * unrefs its worker so it never holds the host event loop alive.
 */
export function createInprocResolverWorker(opts: InprocResolverWorkerOptions): InprocResolverWorker {
  const defaultDeadlineMs = Math.max(10, Math.floor(opts.deadlineMs ?? 200));
  const defaultRetireGraceMs = Math.max(0, Math.floor(opts.retireGraceMs ?? RETIRE_GRACE_MS));
  const stuckAfter = Math.max(1, Math.floor(opts.stuckAfter ?? STUCK_AFTER));
  const baseBackoffMs = Math.max(0, opts.baseBackoffMs ?? 1000);
  const maxBackoffMs = Math.max(baseBackoffMs, opts.maxBackoffMs ?? 30_000);
  const circuitWindowMs = Math.max(100, opts.circuitWindowMs ?? 60_000);
  const circuitThreshold = Math.max(1, opts.circuitThreshold ?? 3);
  const circuitCooldownMs = Math.max(0, opts.circuitCooldownMs ?? 30_000);
  const nowFn = opts.now ?? (() => Date.now());
  const getEnv = () => opts.env ?? process.env;

  let currentEntryUrl: URL | string =
    opts.workerEntryUrl ??
    (opts.bundleDir ? join(opts.bundleDir, 'inproc-entry.js') : new URL('./inproc-entry.js', import.meta.url));
  let currentRuntime: HostRuntimeData = opts.runtime;
  let currentCatalogs: string[] = [...opts.catalogs];
  let currentTestStall = opts.testStall;
  let currentTestDelayMs = opts.testDelayMs;

  interface GenSlot {
    generation: number;
    worker: Worker;
    spawnedAt: number;
    awaitingReady: number;
    awaitingControl: number;
    ready: Promise<boolean>;
    pending: Map<number, { resolve: (res: InprocWorkerResponse | null) => void; timer: ReturnType<typeof setTimeout> }>;
    pendingCommits: Map<number, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>;
    retired: boolean;
    exited: boolean;
  }

  const syncSlotRef = (slot: GenSlot) => {
    if (slot.exited) return;
    if (slot.pending.size > 0 || slot.pendingCommits.size > 0 || slot.awaitingReady > 0 || slot.awaitingControl > 0) slot.worker.ref();
    else slot.worker.unref();
  };

  let active: GenSlot | null = null;
  const retiring = new Set<GenSlot>();
  let generation = 0;
  let nextSeq = 1;
  let closed = false;
  let spawns = 0;
  let recycles = 0;
  let timeouts = 0;
  let inWorkerTimeouts = 0;
  let consecutiveInWorkerTimeouts = 0;
  let droppedLateReplies = 0;
  let committedTurns = 0;
  let crashes = 0;
  let consecutiveCrashes = 0;
  let crashTimestamps: number[] = [];
  let backoffUntil = 0;
  let circuitOpenUntil = 0;

  const failSlotPending = (slot: GenSlot) => {
    for (const [seq, entry] of slot.pending) {
      clearTimeout(entry.timer);
      slot.pending.delete(seq);
      entry.resolve(null);
    }
    for (const [seq, entry] of slot.pendingCommits) {
      clearTimeout(entry.timer);
      slot.pendingCommits.delete(seq);
      entry.resolve();
    }
  };

  const recordCrash = (at: number) => {
    crashes += 1;
    consecutiveCrashes += 1;
    crashTimestamps = crashTimestamps.filter((t) => at - t <= circuitWindowMs);
    crashTimestamps.push(at);
    const delay = baseBackoffMs === 0 ? 0 : Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.max(0, consecutiveCrashes - 1));
    backoffUntil = at + delay;
    if (crashTimestamps.length >= circuitThreshold) {
      circuitOpenUntil = at + circuitCooldownMs;
    }
  };

  const resetHealth = () => {
    consecutiveCrashes = 0;
    consecutiveInWorkerTimeouts = 0;
    backoffUntil = 0;
  };

  const terminateSlot = (slot: GenSlot, countCrash: boolean) => {
    if (active === slot) active = null;
    retiring.delete(slot);
    slot.exited = true;
    failSlotPending(slot);
    if (countCrash && !closed && !slot.retired) recordCrash(nowFn());
    slot.worker.removeAllListeners();
    slot.worker.on('error', () => {});
    void slot.worker.terminate().catch(() => {});
  };

  const spawnSlot = (): GenSlot | null => {
    if (closed) return null;
    const t = nowFn();
    if (circuitOpenUntil > t || backoffUntil > t) return null;
    generation += 1;
    const gen = generation;
    try {
      const workerData: InprocWorkerData = {
        generation: gen,
        runtime: currentRuntime,
        catalogs: [...currentCatalogs],
        harness: opts.harness,
        ...(currentTestStall ? { testStall: currentTestStall } : {}),
        ...(currentTestDelayMs !== undefined ? { testDelayMs: currentTestDelayMs } : {}),
      };
      // Strictly isolated worker: empty env (zero ambient API keys) and empty execArgv.
      const w = new Worker(currentEntryUrl, { workerData, env: {}, execArgv: [] });
      spawns += 1;

      let settledReady = false;
      let resolveReady!: (ok: boolean) => void;
      const ready = new Promise<boolean>((r) => { resolveReady = r; });
      const slot: GenSlot = {
        generation: gen,
        worker: w,
        spawnedAt: t,
        awaitingReady: 0,
        awaitingControl: 0,
        ready,
        pending: new Map(),
        pendingCommits: new Map(),
        retired: false,
        exited: false,
      };
      const finishReady = (ok: boolean) => {
        if (settledReady) return;
        settledReady = true;
        resolveReady(ok);
      };

      w.on('message', (msg: unknown) => {
        const m = msg as { ready?: boolean; generation?: number; seq?: number; committed?: boolean; drained?: boolean } & Partial<InprocWorkerResponse>;
        if (m?.ready === true) {
          finishReady(true);
          return;
        }
        if (typeof m?.seq !== 'number') return;
        const commitWait = slot.pendingCommits.get(m.seq);
        if (commitWait) {
          clearTimeout(commitWait.timer);
          slot.pendingCommits.delete(m.seq);
          syncSlotRef(slot);
          if (m.ok && m.committed) committedTurns += 1;
          commitWait.resolve();
          return;
        }
        const call = slot.pending.get(m.seq);
        if (!call) {
          // Late reply after timeout or retirement: explicitly drop without committing!
          droppedLateReplies += 1;
          return;
        }
        if (m.generation !== slot.generation || slot !== active) {
          clearTimeout(call.timer);
          slot.pending.delete(m.seq);
          syncSlotRef(slot);
          droppedLateReplies += 1;
          call.resolve(null);
          return;
        }
        clearTimeout(call.timer);
        slot.pending.delete(m.seq);
        syncSlotRef(slot);
        call.resolve(m as InprocWorkerResponse);
      });

      w.once('error', () => {
        finishReady(false);
        const unexpected = !closed && !slot.retired && active === slot;
        slot.exited = true;
        if (active === slot) active = null;
        retiring.delete(slot);
        failSlotPending(slot);
        if (unexpected) recordCrash(nowFn());
      });

      w.once('exit', () => {
        finishReady(false);
        const unexpected = !closed && !slot.retired && active === slot;
        slot.exited = true;
        if (active === slot) active = null;
        retiring.delete(slot);
        failSlotPending(slot);
        if (unexpected) recordCrash(nowFn());
      });

      // Unref AFTER attaching message/error/exit listeners so Node does not re-ref the worker MessagePort.
      w.unref();
      active = slot;
      return slot;
    } catch {
      recordCrash(nowFn());
      return null;
    }
  };

  const ensureSlot = (): GenSlot | null => {
    if (closed) return null;
    if (active && !active.exited) return active;
    return spawnSlot();
  };

  const retireSlotGracefully = async (slot: GenSlot, graceMs: number): Promise<boolean> => {
    slot.retired = true;
    retiring.add(slot);
    // Cancel any unresolved non-commit turns on the retiring slot
    for (const [seq, entry] of slot.pending) {
      clearTimeout(entry.timer);
      slot.pending.delete(seq);
      entry.resolve(null);
    }
    if (slot.exited) {
      retiring.delete(slot);
      return true;
    }
    const drained = await new Promise<boolean>((resolve) => {
      const seq = nextSeq++;
      const timer = setTimeout(() => {
        slot.pendingCommits.delete(seq);
        syncSlotRef(slot);
        resolve(false);
      }, graceMs);
      timer.unref?.();
      slot.pendingCommits.set(seq, {
        timer,
        resolve: () => resolve(true),
      });
      syncSlotRef(slot);
      try {
        slot.worker.postMessage({
          generation: slot.generation,
          seq,
          turnId: 'retire-' + slot.generation,
          type: 'retire',
        } satisfies InprocWorkerRequest);
      } catch {
        clearTimeout(timer);
        slot.pendingCommits.delete(seq);
        syncSlotRef(slot);
        resolve(false);
      }
    });
    terminateSlot(slot, false);
    return drained;
  };

  const dispatchCommit = (
    slot: GenSlot,
    turnId: string,
    pendingCommit: InprocPendingCommit | null,
    surfacedNames: string[] | undefined,
    runtime: HostRuntimeData | undefined,
    logRow: Record<string, unknown> | undefined,
  ): Promise<void> => {
    if (slot.exited || closed) return Promise.resolve();
    const seq = nextSeq++;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        slot.pendingCommits.delete(seq);
        syncSlotRef(slot);
        resolve();
      }, Math.max(500, defaultRetireGraceMs));
      timer.unref?.();
      slot.pendingCommits.set(seq, { timer, resolve });
      syncSlotRef(slot);
      try {
        slot.worker.postMessage({
          generation: slot.generation,
          seq,
          turnId,
          type: 'commit',
          pending: pendingCommit,
          ...(surfacedNames?.length ? { surfacedNames } : {}),
          harness: opts.harness,
          ...(runtime ? { runtime } : {}),
          ...(logRow ? { logRow } : {}),
        } satisfies InprocWorkerRequest);
      } catch {
        clearTimeout(timer);
        slot.pendingCommits.delete(seq);
        syncSlotRef(slot);
        resolve();
      }
    });
  };

  const sendRequest = async (
    turnId: string,
    buildReq: (gen: number, seq: number, tid: string) => InprocWorkerRequest,
    deadlineMs: number,
  ): Promise<{
    slot: GenSlot | null;
    generation: number;
    response: InprocWorkerResponse | null;
    timedOut: boolean;
    superseded?: boolean;
    blockedBy?: 'kill_switch' | 'circuit_open' | 'backoff' | 'closed';
  }> => {
    if (closed) return { slot: null, generation, response: null, timedOut: false, blockedBy: 'closed' };
    if (isKillSwitchOn(getEnv())) return { slot: null, generation, response: null, timedOut: false, blockedBy: 'kill_switch' };
    const t = nowFn();
    if (circuitOpenUntil > t) return { slot: null, generation, response: null, timedOut: false, blockedBy: 'circuit_open' };
    if (backoffUntil > t) return { slot: null, generation, response: null, timedOut: false, blockedBy: 'backoff' };

    const slot = ensureSlot();
    if (!slot) return { slot: null, generation, response: null, timedOut: false, blockedBy: 'backoff' };

    const t0 = nowFn();
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    slot.awaitingReady += 1;
    syncSlotRef(slot);
    let isReady: boolean | 'timeout';
    try {
      isReady = await Promise.race([
        slot.ready,
        new Promise<'timeout'>((resolve) => {
          readyTimer = setTimeout(() => resolve('timeout'), deadlineMs);
          readyTimer.unref?.();
        }),
      ]);
    } finally {
      if (readyTimer) clearTimeout(readyTimer);
      slot.awaitingReady = Math.max(0, slot.awaitingReady - 1);
      syncSlotRef(slot);
    }

    // Slow startup: fail-open this turn WITHOUT killing a still-starting worker or tripping crash backoff.
    // Only recycle a worker that has been stuck starting past the startup grace window.
    if (isReady === 'timeout') {
      timeouts += 1;
      const startupGraceMs = Math.max(defaultDeadlineMs * 10, 5000);
      if (active === slot && nowFn() - slot.spawnedAt >= startupGraceMs) {
        recycles += 1;
        terminateSlot(slot, true);
      }
      return { slot, generation: slot.generation, response: null, timedOut: true };
    }
    if (!isReady || active !== slot || slot.exited) {
      return { slot, generation: slot.generation, response: null, timedOut: false };
    }

    const elapsed = Math.max(0, nowFn() - t0);
    const remaining = Math.max(1, deadlineMs - elapsed);
    const seq = nextSeq++;

    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        slot.pending.delete(seq);
        syncSlotRef(slot);
        timeouts += 1;
        inWorkerTimeouts += 1;
        consecutiveInWorkerTimeouts += 1;
        if (consecutiveInWorkerTimeouts >= stuckAfter && active === slot) {
          consecutiveInWorkerTimeouts = 0;
          recycles += 1;
          terminateSlot(slot, false);
        }
        resolve({ slot, generation: slot.generation, response: null, timedOut: true });
      }, remaining);
      timer.unref?.();
      slot.pending.set(seq, {
        timer,
        resolve: (res) => {
          if (!res) {
            resolve({ slot, generation: slot.generation, response: null, timedOut: false, superseded: slot !== active });
            return;
          }
          if (res.ok) resetHealth();
          resolve({ slot, generation: slot.generation, response: res, timedOut: false });
        },
      });
      syncSlotRef(slot);
      try {
        slot.worker.postMessage(buildReq(slot.generation, seq, turnId));
      } catch {
        clearTimeout(timer);
        slot.pending.delete(seq);
        syncSlotRef(slot);
        if (active === slot) terminateSlot(slot, true);
        resolve({ slot, generation: slot.generation, response: null, timedOut: false });
      }
    });
  };

  // Pre-warm on init unless explicitly disabled or kill switch is on
  if (opts.preWarm !== false && !isKillSwitchOn(getEnv())) {
    ensureSlot();
  }

  return {
    async resolve(input, callOpts = {}) {
      const deadline = Math.max(10, Math.floor(callOpts.deadlineMs ?? defaultDeadlineMs));
      const turnId = callOpts.turnId ?? `turn-${generation || 1}-${nextSeq}`;
      const shadow = Boolean(callOpts.shadow);
      const tStart = performance.now();
      const payload = { harness: opts.harness, ...input };
      const applicabilityEnv = pickApplicabilityEnv(getEnv());
      const { slot, generation: reqGen, response, timedOut, superseded, blockedBy } = await sendRequest(
        turnId,
        (gen, seq, tid) => ({
          generation: gen,
          seq,
          turnId: tid,
          type: 'resolve',
          input: payload,
          deadlineMs: deadline,
          ...(shadow ? { shadow: true } : {}),
          ...(callOpts.readRoot !== undefined ? { readRoot: callOpts.readRoot } : {}),
          ...(callOpts.audience ? { audience: callOpts.audience } : {}),
          ...(callOpts.callerScope ? { callerScope: callOpts.callerScope } : {}),
          ...(callOpts.hidden ? { hidden: callOpts.hidden } : {}),
          ...(callOpts.pathRouted !== undefined ? { pathRouted: callOpts.pathRouted } : {}),
          ...(callOpts.loadHint !== undefined ? { loadHint: callOpts.loadHint } : {}),
          ...(callOpts.preloaded ? { preloaded: callOpts.preloaded } : {}),
          ...(callOpts.bookSurfacing ? { bookSurfacing: callOpts.bookSurfacing } : {}),
          ...(callOpts.catalogs ? { catalogs: callOpts.catalogs } : {}),
          ...(callOpts.runtime ? { runtime: callOpts.runtime } : {}),
          ...(applicabilityEnv ? { applicabilityEnv } : {}),
          ...(callOpts.applicabilityLayer ? { applicabilityLayer: callOpts.applicabilityLayer } : {}),
          ...(callOpts.allowOptInHint !== undefined ? { allowOptInHint: callOpts.allowOptInHint } : {}),
          ...(callOpts.actorId ? { actorId: callOpts.actorId } : {}),
        }),
        deadline,
      );
      const timingMs = Math.round((performance.now() - tStart) * 100) / 100;
      const empty = (reason: InprocResolveResult['reason']): InprocResolveResult => ({
        block: '',
        suggestions: [],
        meta: null,
        output: null,
        generation: reqGen,
        turnId,
        failedOpen: true,
        reason,
      });

      if (blockedBy) return empty(blockedBy);
      if (timedOut) {
        if (slot && !slot.exited && !shadow) {
          void dispatchCommit(slot, turnId, null, undefined, callOpts.runtime ?? currentRuntime, {
            ts: new Date().toISOString(),
            harness: opts.harness,
            event: 'resolve',
            outcome: 'timeout',
            timing_ms: timingMs,
            generation: reqGen,
            turn_id: turnId,
          });
        }
        return empty('timeout');
      }
      if (superseded || (slot && slot !== active)) return empty('superseded');
      if (!response || !response.ok || !response.output) return empty('worker_error');

      const out = response.output;
      const effectiveRt = callOpts.runtime ?? currentRuntime;
      const hasCoreError = Boolean(out.error);
      if (!shadow && slot && slot === active && !slot.exited) {
        const surfacedNames = !hasCoreError && out.block && out.suggestions.length > 0
          ? out.suggestions.flatMap((s) => [s.name, ...(s.path ? [basename(dirname(s.path))] : [])])
          : undefined;
        const commitPromise = dispatchCommit(slot, turnId, hasCoreError ? null : (response.pending ?? null), surfacedNames, effectiveRt, {
          ts: new Date().toISOString(),
          harness: opts.harness,
          event: 'resolve',
          outcome: hasCoreError ? 'error' : (out.block ? 'suggested' : (out.block_reason ?? 'no_match')),
          ...(hasCoreError && out.error ? { error_code: out.error.code } : {}),
          timing_ms: timingMs,
          generation: reqGen,
          turn_id: turnId,
          suggestions: out.suggestions.map((s) => s.id),
        });
        if (callOpts.awaitCommit === true) {
          const remainingCommitMs = Math.max(5, deadline - Math.round(performance.now() - tStart));
          let commitWaitTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            commitPromise,
            new Promise<void>((resolve) => {
              commitWaitTimer = setTimeout(resolve, remainingCommitMs);
              commitWaitTimer.unref?.();
            }),
          ]);
          if (commitWaitTimer) clearTimeout(commitWaitTimer);
        } else {
          void commitPromise;
        }
      }

      if (hasCoreError) {
        return {
          block: out.block,
          suggestions: out.suggestions,
          meta: out.meta,
          output: out,
          generation: reqGen,
          turnId,
          failedOpen: true,
          reason: 'worker_error',
        };
      }

      return {
        block: out.block,
        suggestions: out.suggestions,
        meta: out.meta,
        output: out,
        ...(response.shadowOutput ? { shadowOutput: response.shadowOutput } : {}),
        generation: reqGen,
        turnId,
        failedOpen: false,
      };
    },

    async sessionStartPins(pins, callOpts = {}) {
      const deadline = Math.max(10, Math.floor(callOpts.deadlineMs ?? defaultDeadlineMs));
      const { response } = await sendRequest(
        `pins-${nextSeq}`,
        (gen, seq, tid) => ({
          generation: gen,
          seq,
          turnId: tid,
          type: 'pins',
          pins,
          harness: opts.harness,
          ...(callOpts.runtime ? { runtime: callOpts.runtime } : {}),
          ...(callOpts.disabledClaudePlugins !== undefined ? { disabledClaudePlugins: callOpts.disabledClaudePlugins } : {}),
          ...(callOpts.callerScope ? { callerScope: callOpts.callerScope } : {}),
        }),
        deadline,
      );
      if (!response || !response.ok || !response.pinned) {
        return { block: '', pinned: null, failedOpen: true };
      }
      return { block: response.pinned.block, pinned: response.pinned, failedOpen: false };
    },

    async recordActivation(event, callOpts = {}) {
      const deadline = Math.max(10, Math.floor(callOpts.deadlineMs ?? defaultDeadlineMs));
      const { response } = await sendRequest(
        `act-${nextSeq}`,
        (gen, seq, tid) => ({
          generation: gen,
          seq,
          turnId: tid,
          type: 'activate',
          event,
          harness: opts.harness,
          ...(callOpts.catalogs ? { catalogs: callOpts.catalogs } : {}),
          ...(callOpts.runtime ? { runtime: callOpts.runtime } : {}),
          ...(callOpts.authorizedIds ? { authorizedIds: [...callOpts.authorizedIds] } : {}),
          ...(callOpts.hiddenIds ? { hiddenIds: [...callOpts.hiddenIds] } : {}),
          ...(callOpts.audience ? { audience: callOpts.audience } : {}),
        }),
        deadline,
      );
      if (!response || !response.ok || !response.activated) {
        return { activated: false, id: null, failedOpen: true };
      }
      return { ...response.activated, failedOpen: false };
    },

    async readSkill(req, callOpts = {}) {
      const deadline = Math.max(50, Math.floor(callOpts.deadlineMs ?? Math.max(defaultDeadlineMs, 500)));
      const { response, blockedBy, timedOut } = await sendRequest(
        `read-${nextSeq}`,
        (gen, seq, tid) => ({
          generation: gen,
          seq,
          turnId: tid,
          type: 'read_skill',
          id: req.id,
          allowedRoot: req.allowedRoot,
          ...(req.audience ? { audience: req.audience } : {}),
          ...(req.callerScope ? { callerScope: req.callerScope } : {}),
          ...(req.hidden ? { hidden: req.hidden } : {}),
          ...(req.authorizedIds ? { authorizedIds: [...req.authorizedIds] } : {}),
          ...(req.maxBytes !== undefined ? { maxBytes: req.maxBytes } : {}),
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          ...(req.actorId ? { actorId: req.actorId } : {}),
          harness: opts.harness,
          ...(callOpts.catalogs ? { catalogs: callOpts.catalogs } : {}),
          ...(callOpts.runtime ? { runtime: callOpts.runtime } : {}),
        }),
        deadline,
      );
      if (blockedBy === 'kill_switch') {
        return {
          ok: false,
          code: 'GSKILLS_READ_DISABLED',
          error: 'gskills resolver is disabled via GSKILLS_RESOLVER=off.',
          hint: 'Unset GSKILLS_RESOLVER=off to re-enable gskills_read.',
        };
      }
      if (timedOut) {
        return {
          ok: false,
          code: 'GSKILLS_READ_TIMEOUT',
          error: 'Reading SKILL.md timed out inside the resolver worker.',
          hint: 'Retry gskills_read({ id }) once, or run gskills doctor if the catalog is unhealthy.',
        };
      }
      if (!response || !response.ok || !response.skillRead) {
        return {
          ok: false,
          code: 'GSKILLS_READ_UNAVAILABLE',
          error: 'gskills resolver worker could not complete gskills_read.',
          hint: 'Run gskills doctor to verify the OpenClaw plugin and openclaw-user catalog.',
        };
      }
      return response.skillRead;
    },

    async resetSession(sessionId, callOpts = {}) {
      const deadline = Math.max(50, Math.floor(callOpts.deadlineMs ?? defaultDeadlineMs));
      const { response } = await sendRequest(
        `reset-${nextSeq}`,
        (gen, seq, tid) => ({
          generation: gen,
          seq,
          turnId: tid,
          type: 'reset_session',
          sessionId,
          harness: opts.harness,
          ...(callOpts.runtime ? { runtime: callOpts.runtime } : {}),
        }),
        deadline,
      );
      return Boolean(response && response.ok && response.reset);
    },

    async logEvent(row, callOpts = {}) {
      if (closed || isKillSwitchOn(getEnv())) return;
      const slot = ensureSlot();
      if (!slot || slot.exited) return;
      await dispatchCommit(slot, `log-${nextSeq}`, null, undefined, callOpts.runtime ?? currentRuntime, row);
    },

    async selfTest(sampleMessage = 'make a QR code', callOpts = {}) {
      const t0 = performance.now();
      const deadline = Math.max(100, Math.floor(callOpts.deadlineMs ?? Math.max(defaultDeadlineMs, 1000)));
      const res = await this.resolve(
        { message: sampleMessage, session_id: 'gskills-selftest' },
        { deadlineMs: deadline, shadow: true, awaitCommit: false, turnId: 'selftest' },
      );
      const timingMs = Math.round((performance.now() - t0) * 100) / 100;
      const shadowOut = res.shadowOutput ?? res.output ?? null;
      if (res.failedOpen || !shadowOut || shadowOut.error) {
        return {
          ok: false,
          shadowOutput: shadowOut,
          timingMs,
          error: shadowOut?.error?.code ?? res.reason ?? 'self_test_failed',
        };
      }
      return { ok: true, shadowOutput: shadowOut, timingMs };
    },

    async reload(next = {}) {
      if (closed) return { generation, retiredDrained: true, ready: false };
      const oldSlot = active;
      if (next.workerEntryUrl !== undefined) currentEntryUrl = next.workerEntryUrl;
      else if (next.bundleDir !== undefined) currentEntryUrl = join(next.bundleDir, 'inproc-entry.js');
      if (next.runtime !== undefined) currentRuntime = next.runtime;
      if (next.catalogs !== undefined) currentCatalogs = [...next.catalogs];
      if (next.testStall !== undefined) currentTestStall = next.testStall;
      if (next.testDelayMs !== undefined) currentTestDelayMs = next.testDelayMs;
      active = null;
      consecutiveInWorkerTimeouts = 0;
      backoffUntil = 0;
      circuitOpenUntil = 0;
      const newSlot = !isKillSwitchOn(getEnv()) ? spawnSlot() : null;
      const grace = next.retireGraceMs ?? defaultRetireGraceMs;
      if (oldSlot) { oldSlot.awaitingControl += 1; syncSlotRef(oldSlot); }
      const retiredDrained = oldSlot
        ? await retireSlotGracefully(oldSlot, grace).finally(() => {
            oldSlot.awaitingControl = Math.max(0, oldSlot.awaitingControl - 1);
            syncSlotRef(oldSlot);
          })
        : true;
      let ready = newSlot !== null;
      if (newSlot) {
        const readyTimeoutMs = Math.max(50, Math.floor(next.readyTimeoutMs ?? Math.max(defaultDeadlineMs * 5, 2000)));
        let readyTimer: ReturnType<typeof setTimeout> | undefined;
        newSlot.awaitingReady += 1;
        syncSlotRef(newSlot);
        let r: boolean | 'timeout';
        try {
          r = await Promise.race([
            newSlot.ready.catch(() => false),
            new Promise<'timeout'>((resolve) => {
              readyTimer = setTimeout(() => resolve('timeout'), readyTimeoutMs);
              readyTimer.unref?.();
            }),
          ]);
        } finally {
          if (readyTimer) clearTimeout(readyTimer);
          newSlot.awaitingReady = Math.max(0, newSlot.awaitingReady - 1);
          syncSlotRef(newSlot);
        }
        if (r !== true) {
          ready = false;
          if (active === newSlot) terminateSlot(newSlot, false);
        }
      }
      return { generation, retiredDrained, ready };
    },

    async flushCommits() {
      const slots = [active, ...retiring].filter((s): s is GenSlot => Boolean(s && !s.exited));
      await Promise.all(
        slots.map((s) => {
          if (s.pendingCommits.size === 0) return Promise.resolve();
          s.awaitingControl += 1;
          syncSlotRef(s);
          return new Promise<void>((resolve) => {
            const done = () => {
              s.awaitingControl = Math.max(0, s.awaitingControl - 1);
              syncSlotRef(s);
              resolve();
            };
            const seq = nextSeq++;
            const timer = setTimeout(() => { s.pendingCommits.delete(seq); done(); }, Math.max(500, defaultRetireGraceMs));
            timer.unref?.();
            s.pendingCommits.set(seq, { timer, resolve: done });
            try {
              s.worker.postMessage({
                generation: s.generation,
                seq,
                turnId: 'flush-' + seq,
                type: 'commit',
                pending: null,
              } satisfies InprocWorkerRequest);
            } catch {
              clearTimeout(timer);
              s.pendingCommits.delete(seq);
              done();
            }
          });
        }),
      );
    },

    stats(): InprocResolverStats {
      return {
        alive: active !== null && !active.exited && !closed,
        closed,
        generation,
        spawns,
        recycles,
        timeouts,
        inWorkerTimeouts,
        droppedLateReplies,
        committedTurns,
        crashes,
        consecutiveCrashes,
        circuitOpenUntil,
        backoffUntil,
      };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const slots = [active, ...retiring].filter((s): s is GenSlot => Boolean(s));
      active = null;
      retiring.clear();
      await Promise.all(
        slots.map(async (slot) => {
          if (slot.exited) return;
          for (const [seq, entry] of slot.pending) {
            clearTimeout(entry.timer);
            slot.pending.delete(seq);
            entry.resolve(null);
          }
          slot.awaitingControl += 1;
          syncSlotRef(slot);
          await new Promise<void>((resolve) => {
            const done = () => {
              slot.awaitingControl = Math.max(0, slot.awaitingControl - 1);
              terminateSlot(slot, false);
              resolve();
            };
            const seq = nextSeq++;
            const timer = setTimeout(() => {
              slot.pendingCommits.delete(seq);
              done();
            }, 500);
            timer.unref?.();
            slot.pendingCommits.set(seq, {
              timer,
              resolve: () => {
                clearTimeout(timer);
                done();
              },
            });
            try {
              slot.worker.postMessage({
                generation: slot.generation,
                seq,
                turnId: 'close-' + slot.generation,
                type: 'close',
              } satisfies InprocWorkerRequest);
            } catch {
              clearTimeout(timer);
              terminateSlot(slot, false);
              resolve();
            }
          });
        }),
      );
    },
  };
}
