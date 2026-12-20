/**
 * Per-session dedupe and budget state: `skill-index/sessions/<key>.json`,
 * keyed by sha256(scope, harness, session id) and never by catalog, so a
 * session merging a user and a project catalog has one no-repeat set and
 * one budget. The file holds canonical skill ids and turn counters only:
 * no turn text, no clock.
 *
 * Preparing a turn reads the state; committing it is separate and happens
 * only after the caller confirms delivery (the CLI after stdout is written,
 * the library through commit()). Shadow mode uses its own scope, so its
 * recorded blocks follow the same rules without touching real state.
 * Commits are serialized per file under a short lease with a bounded wait;
 * a lost commit only means a skill may be suggested again.
 *
 * Every commit (either kind) then starts a session GC pass, at most once per
 * GC_INTERVAL_MS per home (the mtime of logs/session-gc.stamp, touched when a
 * pass finishes its slice), after the commit has settled and with async I/O
 * only, so it never costs a turn's deadline; without it, past
 * MAX_SESSION_FILES new sessions would never dedupe. A short-lived process
 * (the hook lane) passes a GcBound and awaits sessionGcSettled() before it
 * exits: at most LANE_GC_FILES files, stopping at its deadline, and a pass the
 * deadline cut leaves no stamp, so the next turn tries again.
 */
import { createHash } from 'node:crypto';
import { promises, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
const { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } = promises;
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ensureDir, writeFileDurable } from './fsutil.js';
import { acquireLease, type Lease, releaseLease, releaseLeaseAsync, tryAcquireLeaseAsync } from './lock.js';
import { logsDir, sessionsDir } from './paths.js';

export const MAX_SESSION_FILES = 10_000;
export const MAX_SESSION_IDS = 10_000;
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const GC_WORK_BOUND = 1000;
export const GC_INTERVAL_MS = 10 * 60 * 1000;
export const LANE_GC_FILES = 64;

/** A GC pass for a short-lived process: at most `files` files, none started after `until` (performance.now()). */
export interface GcBound { files: number; until: number }
const gcStamp = (home: string) => join(logsDir(home), 'session-gc.stamp');
const STATE_CAP_BYTES = 2 * 1024 * 1024;

export type ActiveTaskStatus = 'active' | 'paused' | 'cancelled';

/** Bounded per-session active workflow pointer (canonical ids, normalized constraint tags, opaque topic hashes & manifest guardrails only; NEVER raw prompt text). */
export interface ActiveTaskState {
  /** Canonical skill id, or '' when holding turn-scoped constraints without a matched skill or a cancelled tombstone. */
  skill_id: string;
  catalog?: string;
  turn: number;
  updated_at: number;
  ttl_ms: number;
  status: ActiveTaskStatus;
  guardrails?: string[];
  /** Normalized non-PII turn-scoped user constraint tags (e.g. read_only, no_purchase). */
  constraints?: string[];
  /** Opaque 12-hex SHA-256 digests of significant topic terms (never raw user words). */
  topic_hashes?: string[];
  read_confirmed?: boolean;
  /** Opaque SHA-256 prefix scoping the task to its originating actor in shared sessions (never raw PII). */
  actor_hash?: string;
  /** Audience scope ('owner' | 'others') under which the task was established. */
  audience?: 'owner' | 'others';
}

/** Deterministic non-PII actor digest for shared-session user isolation. */
export function actorDigest(actorId: string | undefined): string | undefined {
  if (typeof actorId !== 'string') return undefined;
  const trimmed = actorId.trim();
  if (!trimmed) return undefined;
  return createHash('sha256').update(JSON.stringify(['gbrain-skill-resolver-actor', 1, trimmed])).digest('hex').slice(0, 32);
}

export interface CacheReceipt { hash: string; at: number }
export interface SessionState {
  picker_cache?: CacheReceipt;
  v: 1;
  /** Turns committed so far. */
  turn: number;
  /** Block tokens delivered so far. */
  spent: number;
  /** Skill id -> the turn it was last suggested. */
  last: Record<string, number>;
  /** Skill ids already re-suggested once. */
  again: Record<string, 1>;
  /** Composed-only dependency skill id -> turn it was last surfaced as a dependency (separate from primary `last`, omitted when empty). */
  dep_last?: Record<string, number>;
  /** Per-worker-context activated skill ids for PostToolUse:Skill dedupe (omitted when empty). */
  activated?: Record<string, string[]>;
  /** Hermes: the conversation history length the last committed turn saw (a shorter one means Hermes compacted in place). */
  history?: number;
  /** Mandatory check skill id -> failure_mode ids already surfaced in this session (omitted when empty). */
  checks_seen?: Record<string, string[]>;
  /** Number of mandatory-check resurfaces performed in this session (capped at 2; omitted when 0). */
  checks_resurfaced?: number;
  /** Opt-in set names already hinted in this session (omitted when empty). */
  hinted_sets?: string[];
  /** Bounded active-task continuity state (omitted when absent or cleared). */
  active_task?: ActiveTaskState;
  /** Monotonic compare-and-set revision counter for active_task mutations (omitted when 0). */
  active_task_rev?: number;
}

export const freshState = (): SessionState => ({ v: 1, turn: 0, spent: 0, last: {}, again: {} });

export function sessionKey(scope: 'on' | 'shadow', harness: string | undefined, sessionId: string): string {
  return createHash('sha256').update(JSON.stringify(['gbrain-skill-resolver-session', 1, scope, harness ?? '', sessionId])).digest('hex');
}

const statePath = (home: string, key: string) => join(sessionsDir(home), `${key}.json`);

export function loadSession(home: string, key: string): SessionState {
  try {
    const p = statePath(home, key);
    if (statSync(p).size > STATE_CAP_BYTES) return freshState();
    const s = JSON.parse(readFileSync(p, 'utf8')) as SessionState;
    if (s?.v !== 1 || typeof s.turn !== 'number' || typeof s.spent !== 'number' || !s.last || typeof s.last !== 'object') return freshState();
    return { v: 1, turn: s.turn, spent: s.spent, last: s.last, again: s.again && typeof s.again === 'object' ? s.again : {}, ...depLastOf(s), ...activatedOf(s), ...historyOf(s), ...applicabilitySessionOf(s), picker_cache:s.picker_cache };
  } catch {
    return freshState();
  }
}

export interface TurnDelta {
  picker_cache?: CacheReceipt;
  tokens: number;
  suggested: string[];
  resuggested: string[];
  dep_suggested?: string[];
  activated?: { ctx: string; ids: string[] };
  activationOnly?: boolean;
  reset: boolean;
  history?: number;
  /** Mandatory checks surfaced this turn: [skillId, failureModeId] pairs. */
  checks_surfaced?: Array<[string, string]>;
  /** Number of resurfaces consumed this turn (incremented onto checks_resurfaced). */
  checks_resurfaced_inc?: number;
  /** Opt-in set hinted this turn (deduped in hinted_sets). */
  hinted_set?: string;
  /** Active-task continuity state update (null explicitly clears active_task). */
  active_task?: ActiveTaskState | null;
  /** Expected active_task_rev observed when computing active_task; mismatches skip the stale active_task write under lease. */
  expected_active_task_rev?: number;
}

const MAX_ACTIVATED_CONTEXTS = 64;
const MAX_ACTIVATED_IDS_PER_CTX = 256;

const historyOf = (s: { history?: unknown }) => (Number.isSafeInteger(s.history) && (s.history as number) >= 0 ? { history: s.history as number } : {});

function sanitizeActiveTask(raw: unknown): ActiveTaskState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const skillId = typeof o.skill_id === 'string' ? o.skill_id.trim() : '';
  if (skillId.length > 256 || /[\u0000-\u001f\u007f<>]/.test(skillId)) return undefined;
  const status = o.status === 'active' || o.status === 'paused' || o.status === 'cancelled' ? o.status : null;
  if (!status) return undefined;
  const constraints = Array.isArray(o.constraints)
    ? [...new Set(
        o.constraints
          .filter((x): x is string => typeof x === 'string' && /^[a-z][a-z0-9_]{1,39}$/.test(x.trim().toLowerCase()))
          .map(x => x.trim().toLowerCase()),
      )].slice(0, 12)
    : [];
  if (!skillId && status !== 'cancelled' && constraints.length === 0) return undefined;
  const topicHashes = Array.isArray(o.topic_hashes)
    ? [...new Set(
        o.topic_hashes.filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{12}$/.test(x)),
      )].slice(0, 24)
    : [];
  const turn = typeof o.turn === 'number' && Number.isSafeInteger(o.turn) && o.turn >= 0 ? o.turn : 0;
  const updatedAt = typeof o.updated_at === 'number' && Number.isFinite(o.updated_at) && o.updated_at >= 0 ? o.updated_at : 0;
  const ttlMs = typeof o.ttl_ms === 'number' && Number.isFinite(o.ttl_ms) && o.ttl_ms > 0 ? Math.min(o.ttl_ms, SESSION_TTL_MS) : 30 * 60 * 1000;
  const catalog = typeof o.catalog === 'string' && o.catalog.length > 0 && o.catalog.length <= 128 && !/[\u0000-\u001f\u007f<>]/.test(o.catalog)
    ? o.catalog
    : undefined;
  const guardrails = Array.isArray(o.guardrails)
    ? o.guardrails
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0 && x.trim().length <= 96 && !/[\u0000-\u001f\u007f<>]/.test(x))
        .map(x => x.trim())
        .slice(0, 4)
    : [];
  const actorHash = typeof o.actor_hash === 'string' && /^[0-9a-f]{32}$/.test(o.actor_hash) ? o.actor_hash : undefined;
  const audience = o.audience === 'owner' || o.audience === 'others' ? o.audience : undefined;
  return {
    skill_id: skillId,
    ...(catalog ? { catalog } : {}),
    turn,
    updated_at: updatedAt,
    ttl_ms: ttlMs,
    status,
    ...(guardrails.length ? { guardrails } : {}),
    ...(constraints.length ? { constraints } : {}),
    ...(topicHashes.length ? { topic_hashes: topicHashes } : {}),
    ...(o.read_confirmed === true ? { read_confirmed: true } : {}),
    ...(actorHash ? { actor_hash: actorHash } : {}),
    ...(audience ? { audience } : {}),
  };
}

function applicabilitySessionOf(s: { checks_seen?: unknown; checks_resurfaced?: unknown; hinted_sets?: unknown; active_task?: unknown; active_task_rev?: unknown }): Pick<SessionState, 'checks_seen' | 'checks_resurfaced' | 'hinted_sets' | 'active_task' | 'active_task_rev'> {
  const out: Pick<SessionState, 'checks_seen' | 'checks_resurfaced' | 'hinted_sets' | 'active_task' | 'active_task_rev'> = {};
  if (s.checks_seen && typeof s.checks_seen === 'object' && !Array.isArray(s.checks_seen)) {
    const clean: Record<string, string[]> = {};
    let count = 0;
    for (const [k, v] of Object.entries(s.checks_seen as Record<string, unknown>)) {
      if (count >= 256 || !k || k.length > 256 || !Array.isArray(v)) continue;
      const list = v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 64).slice(0, 32);
      if (list.length) { clean[k] = list; count++; }
    }
    if (count > 0) out.checks_seen = clean;
  }
  if (typeof s.checks_resurfaced === 'number' && Number.isSafeInteger(s.checks_resurfaced) && s.checks_resurfaced > 0) {
    out.checks_resurfaced = Math.min(s.checks_resurfaced, 64);
  }
  if (Array.isArray(s.hinted_sets)) {
    const sets = [...new Set(s.hinted_sets.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 64))].slice(0, 32);
    if (sets.length) out.hinted_sets = sets;
  }
  const activeTask = sanitizeActiveTask(s.active_task);
  if (activeTask) out.active_task = activeTask;
  if (typeof s.active_task_rev === 'number' && Number.isSafeInteger(s.active_task_rev) && s.active_task_rev > 0) {
    out.active_task_rev = s.active_task_rev;
  }
  return out;
}

function depLastOf(s: { dep_last?: unknown }): { dep_last?: Record<string, number> } {
  const raw = s.dep_last;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_SESSION_IDS) break;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) { out[k] = v; count++; }
  }
  return count > 0 ? { dep_last: out } : {};
}

function activatedOf(s: { activated?: unknown }): { activated?: Record<string, string[]> } {
  const raw = s.activated;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  let contexts = 0;
  for (const [ctx, list] of Object.entries(raw as Record<string, unknown>)) {
    if (contexts >= MAX_ACTIVATED_CONTEXTS) break;
    if (!Array.isArray(list)) continue;
    const clean = list.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 256).slice(0, MAX_ACTIVATED_IDS_PER_CTX);
    if (clean.length > 0) { out[ctx] = clean; contexts++; }
  }
  return contexts > 0 ? { activated: out } : {};
}

/**
 * Whether a Hermes turn must start the session fresh: Hermes compacts in
 * place (same session id) and sends hooks no compaction event, so a history
 * shorter than the one the last committed turn saw is the compaction. A
 * session with no stored length (a new one, or state from before this field)
 * or a turn whose length is unknown never resets.
 */
export async function historyShrank(home: string, key: string, length: number | undefined): Promise<boolean> {
  if (length === undefined) return false;
  try {
    const p = statePath(home, key);
    if ((await stat(p)).size > STATE_CAP_BYTES) return false;
    const stored = historyOf(JSON.parse(await readFile(p, 'utf8')) as { history?: unknown }).history;
    return stored !== undefined && length < stored;
  } catch {
    return false;
  }
}

/** Apply one delivered turn. False when the commit was skipped (busy lock, file cap). */
export async function commitSession(home: string, key: string, delta: TurnDelta): Promise<boolean> {
  try { return await commitSync(home, key, delta); } finally { scheduleSessionGc(home); }
}

/**
 * Atomically check remaining session budget and reserve tokens + worker-context
 * activation IDs under the session lease BEFORE stdout delivery, preventing
 * concurrent PostToolUse:Skill workers from overspending session_token_budget.
 */
export async function reserveActivationSession(
  home: string,
  key: string,
  opts: { tokens: number; budget: number; ctx: string; ids: string[] },
): Promise<{ ok: boolean; rollback: () => Promise<void> }> {
  const noop = async () => {};
  const dir = sessionsDir(home);
  ensureDir(dir);
  const p = statePath(home, key);
  let exists = true;
  try { statSync(p); } catch { exists = false; }
  if (!exists) { try { if (readdirSync(dir).length >= MAX_SESSION_FILES) return { ok: false, rollback: noop }; } catch { return { ok: false, rollback: noop }; } }
  let lease;
  try { lease = await acquireLease(`${p}.lock`, { purpose: 'session-reserve', leaseMs: 2000, retries: 15, waitMs: 5 }); } catch { return { ok: false, rollback: noop }; }
  try {
    const cur = loadSession(home, key);
    if (opts.tokens > 0 && cur.spent + opts.tokens > opts.budget) return { ok: false, rollback: noop };
    const readMatch = Boolean(
      cur.active_task
      && cur.active_task.status === 'active'
      && cur.active_task.actor_hash === undefined
      && opts.ids.includes(cur.active_task.skill_id),
    );
    const next = applyDelta(cur, {
      tokens: opts.tokens,
      suggested: [],
      resuggested: [],
      activated: { ctx: opts.ctx, ids: opts.ids },
      ...(readMatch && cur.active_task ? { active_task: { ...cur.active_task, read_confirmed: true } } : {}),
      activationOnly: true,
      reset: false,
    });
    writeFileDurable(p, JSON.stringify(next));
  } finally {
    releaseLease(lease);
  }
  scheduleSessionGc(home);
  const rollback = async () => {
    if (opts.tokens <= 0) return;
    let rLease;
    try { rLease = await acquireLease(`${p}.lock`, { purpose: 'session-rollback', leaseMs: 2000, retries: 10, waitMs: 5 }); } catch { return; }
    try {
      const cur = loadSession(home, key);
      cur.spent = Math.max(0, cur.spent - opts.tokens);
      writeFileDurable(p, JSON.stringify(cur));
    } finally {
      releaseLease(rLease);
    }
  };
  return { ok: true, rollback };
}

async function commitSync(home: string, key: string, delta: TurnDelta): Promise<boolean> {
  const dir = sessionsDir(home);
  ensureDir(dir);
  const p = statePath(home, key);
  let exists = true;
  try { statSync(p); } catch { exists = false; }
  if (!exists) { try { if (readdirSync(dir).length >= MAX_SESSION_FILES) return false; } catch { return false; } }
  let lease;
  try { lease = await acquireLease(`${p}.lock`, { purpose: 'session-commit', leaseMs: 2000, retries: 3, waitMs: 5 }); } catch { return false; }
  try {
    writeFileDurable(p, JSON.stringify(applyDelta(delta.reset ? freshState() : loadSession(home, key), delta)));
    return true;
  } finally {
    releaseLease(lease);
  }
}

function applyDelta(s: SessionState, delta: TurnDelta): SessionState {
  if (!delta.activationOnly) s.turn += 1;
  s.spent += delta.tokens;
  for (const id of delta.resuggested) s.again[id] = 1;
  for (const id of delta.suggested) if (id in s.last || Object.keys(s.last).length < MAX_SESSION_IDS) s.last[id] = s.turn;
  if (delta.dep_suggested?.length) {
    const dep = (s.dep_last ??= {});
    for (const id of delta.dep_suggested) {
      if (id in dep || Object.keys(dep).length < MAX_SESSION_IDS) dep[id] = s.turn;
    }
  }
  if (delta.activated && delta.activated.ids.length > 0) {
    const act = (s.activated ??= {});
    const ctx = delta.activated.ctx.slice(0, 256);
    if (!(ctx in act)) {
      const keys = Object.keys(act);
      if (keys.length >= MAX_ACTIVATED_CONTEXTS) delete act[keys[0]!];
      act[ctx] = [];
    }
    const existing = new Set(act[ctx]!);
    for (const id of delta.activated.ids) {
      if (!existing.has(id) && act[ctx]!.length < MAX_ACTIVATED_IDS_PER_CTX) {
        existing.add(id);
        act[ctx]!.push(id);
      }
    }
  }
  if (delta.checks_surfaced?.length) {
    const seen = (s.checks_seen ??= {});
    for (const [id, fmId] of delta.checks_surfaced) {
      if (!(id in seen) && Object.keys(seen).length >= 256) continue;
      const list = (seen[id] ??= []);
      if (!list.includes(fmId) && list.length < 32) list.push(fmId);
    }
  }
  if (delta.checks_resurfaced_inc && delta.checks_resurfaced_inc > 0) {
    s.checks_resurfaced = (s.checks_resurfaced ?? 0) + delta.checks_resurfaced_inc;
  }
  if (delta.hinted_set) {
    const sets = (s.hinted_sets ??= []);
    if (!sets.includes(delta.hinted_set) && sets.length < 32) sets.push(delta.hinted_set);
  }
  if (delta.active_task !== undefined) {
    const currentRev = s.active_task_rev ?? 0;
    const revMatches = delta.expected_active_task_rev === undefined || delta.expected_active_task_rev === currentRev;
    const incoming = delta.active_task;
    const diskTask = s.active_task;
    const sameTaskScope =
      Boolean(diskTask)
      && incoming !== null
      && diskTask!.skill_id === incoming.skill_id
      && (diskTask!.actor_hash ?? '') === (incoming.actor_hash ?? '');
    const isMonotonicStopUpgrade =
      !revMatches
      && sameTaskScope
      && incoming !== null
      && (
        (incoming.status === 'cancelled' && (diskTask!.status === 'active' || diskTask!.status === 'paused'))
        || (incoming.status === 'paused' && diskTask!.status === 'active')
      );
    if (revMatches || isMonotonicStopUpgrade) {
      if (incoming === null) {
        delete s.active_task;
        s.active_task_rev = currentRev + 1;
      } else {
        const mergedIncoming =
          isMonotonicStopUpgrade && diskTask?.read_confirmed && !incoming.read_confirmed
            ? { ...incoming, read_confirmed: true }
            : incoming;
        const cleanTask = sanitizeActiveTask(mergedIncoming);
        if (cleanTask) {
          s.active_task = cleanTask;
          s.active_task_rev = currentRev + 1;
        }
      }
    }
  }
  if (delta.picker_cache) s.picker_cache = delta.picker_cache;
  if (delta.history !== undefined) s.history = delta.history;
  return s;
}

/** Read the current session's active_task state (returns null if missing, cancelled, or expired past TTL). */
export function getSessionActiveTask(home: string, key: string, now: number = Date.now()): ActiveTaskState | null {
  const s = loadSession(home, key);
  const t = s.active_task;
  if (!t) return null;
  if (t.status === 'cancelled') return null;
  if (t.status === 'active' && now - t.updated_at > t.ttl_ms) return null;
  return t;
}

/**
 * Host lifecycle transition for a session's active task under the session lease:
 * - 'paused' transitions the task to status='paused' (fail-closed against scheduled auto-resume).
 * - 'cancelled' clears active_task immediately so follow-ups and scheduled ticks see zero active state.
 */
export async function setSessionActiveTaskStatus(
  home: string,
  key: string,
  status: 'paused' | 'cancelled',
  now: number = Date.now(),
): Promise<boolean> {
  const dir = sessionsDir(home);
  ensureDir(dir);
  const p = statePath(home, key);
  let exists = true;
  try { statSync(p); } catch { exists = false; }
  if (!exists) return false;
  let lease;
  try { lease = await acquireLease(`${p}.lock`, { purpose: 'session-task-status', leaseMs: 2000, retries: 5, waitMs: 5 }); } catch { return false; }
  try {
    const cur = loadSession(home, key);
    if (!cur.active_task) return false;
    const expectedRev = cur.active_task_rev ?? 0;
    const cancelledTombstone: ActiveTaskState = {
      skill_id: '',
      turn: cur.turn,
      updated_at: now,
      ttl_ms: cur.active_task.ttl_ms,
      status: 'cancelled',
      ...(cur.active_task.actor_hash ? { actor_hash: cur.active_task.actor_hash } : {}),
      ...(cur.active_task.audience ? { audience: cur.active_task.audience } : {}),
    };
    const next = status === 'cancelled'
      ? applyDelta(cur, { tokens: 0, suggested: [], resuggested: [], activationOnly: true, reset: false, active_task: cancelledTombstone, expected_active_task_rev: expectedRev })
      : applyDelta(cur, { tokens: 0, suggested: [], resuggested: [], activationOnly: true, reset: false, active_task: { ...cur.active_task, status: 'paused', updated_at: now }, expected_active_task_rev: expectedRev });
    writeFileDurable(p, JSON.stringify(next));
    return true;
  } finally {
    releaseLease(lease);
  }
}

/**
 * Record confirmed SKILL.md read/activation for an EXISTING matching active task
 * (separating actual reading from selection/injection). Strictly actor- and audience-scoped:
 * NEVER creates an unscoped active_task, NEVER overwrites a different skill's active_task,
 * NEVER touches another actor's or owner-only task, and NEVER resurrects a paused/cancelled task.
 */
export async function confirmSessionTaskRead(
  home: string,
  key: string,
  skillId: string,
  opts: { catalog?: string; guardrails?: string[]; now?: number; actorId?: string; audience?: 'owner' | 'others' } = {},
): Promise<boolean> {
  const dir = sessionsDir(home);
  const p = statePath(home, key);
  let exists = true;
  try { statSync(p); } catch { exists = false; }
  if (!exists) return false;
  let lease;
  try { lease = await acquireLease(`${p}.lock`, { purpose: 'session-task-read', leaseMs: 2000, retries: 5, waitMs: 5 }); } catch { return false; }
  try {
    const cur = loadSession(home, key);
    const task = cur.active_task;
    if (!task || task.status !== 'active' || task.skill_id !== skillId) return false;
    if (task.audience === 'owner' && opts.audience === 'others') return false;
    const reqActorHash = actorDigest(opts.actorId);
    if (task.actor_hash !== undefined && reqActorHash !== task.actor_hash) return false;
    if (task.actor_hash === undefined && reqActorHash !== undefined) return false;
    const now = opts.now ?? Date.now();
    const nextTask: ActiveTaskState = {
      ...task,
      read_confirmed: true,
      updated_at: now,
      ...(opts.guardrails?.length && !task.guardrails?.length ? { guardrails: opts.guardrails } : {}),
    };
    const next = applyDelta(cur, { tokens: 0, suggested: [], resuggested: [], activationOnly: true, reset: false, active_task: nextTask, expected_active_task_rev: cur.active_task_rev ?? 0 });
    writeFileDurable(p, JSON.stringify(next));
    return true;
  } finally {
    releaseLease(lease);
  }
}

/**
 * commitSession with async I/O only (no sync file call), for the hook lane,
 * whose event loop owns its deadline. Same file, lease and rules; a busy
 * lease is retried a few times over at most ~15 ms, then the commit is
 * skipped (a skipped commit only means a repeat).
 */
export interface CommitHold { lease?: Lease | null; tmp?: string | null; at?: (stage: 'held' | 'written') => Promise<void> }

export async function commitSessionAsync(home: string, key: string, delta: TurnDelta, hold: CommitHold = {}, gc?: GcBound): Promise<boolean> {
  try { return await commitAsync(home, key, delta, hold); } finally { scheduleSessionGc(home, gc); }
}

async function commitAsync(home: string, key: string, delta: TurnDelta, hold: CommitHold): Promise<boolean> {
  const dir = sessionsDir(home);
  const p = statePath(home, key);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let exists = true;
    try { await stat(p); } catch { exists = false; }
    if (!exists && (await readdir(dir)).length >= MAX_SESSION_FILES) return false;
    let lease = null;
    for (let attempt = 0; attempt < 4 && !lease; attempt++) {
      lease = await tryAcquireLeaseAsync(`${p}.lock`, { purpose: 'session-commit', leaseMs: 2000 });
      if (!lease && attempt < 3) await new Promise(r => setTimeout(r, 2 ** attempt * 2));
    }
    if (!lease) return false;
    hold.lease = lease;
    try {
      await hold.at?.('held');
      let s = freshState();
      if (!delta.reset) {
        try {
          if ((await stat(p)).size <= STATE_CAP_BYTES) {
            const raw = JSON.parse(await readFile(p, 'utf8')) as SessionState;
            if (raw?.v === 1 && typeof raw.turn === 'number' && typeof raw.spent === 'number' && raw.last && typeof raw.last === 'object') s = { v: 1, turn: raw.turn, spent: raw.spent, last: raw.last, again: raw.again && typeof raw.again === 'object' ? raw.again : {}, ...depLastOf(raw), ...activatedOf(raw), ...historyOf(raw), ...applicabilitySessionOf(raw), picker_cache:raw.picker_cache };
          }
        } catch { /* none or unreadable: fresh */ }
      }
      const tmp = join(dir, `.${key}.json.tmp-${randomBytes(6).toString('hex')}`);
      hold.tmp = tmp;
      const fh = await open(tmp, 'wx', 0o600);
      try { await fh.writeFile(JSON.stringify(applyDelta(s, delta))); await fh.sync(); } finally { await fh.close(); }
      await hold.at?.('written');
      try { await rename(tmp, p); } catch (e) { await unlink(tmp).catch(() => {}); throw e; } finally { hold.tmp = null; }
      return true;
    } finally {
      await releaseLeaseAsync(lease);
      hold.lease = null;
    }
  } catch {
    return false;
  }
}

export async function resetSession(home: string, key: string): Promise<void> {
  try { await unlink(statePath(home, key)); } catch { /* none */ }
}

/** At most `bound` of a directory's names, from a random start once there are more. */
function gcSlice(names: string[], bound = GC_WORK_BOUND): string[] {
  const start = names.length > bound ? Math.floor(Math.random() * names.length) : 0;
  return Array.from({ length: Math.min(names.length, bound) }, (_, i) => names[(start + i) % names.length]!);
}

/** Delete session files idle for 7 days, examining at most GC_WORK_BOUND files per run. */
export function gcSessions(home: string, now: number = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(sessionsDir(home)); } catch { return 0; }
  for (const name of gcSlice(names)) {
    const p = join(sessionsDir(home), name);
    try { if (now - statSync(p).mtimeMs > SESSION_TTL_MS) { unlinkSync(p); removed++; } } catch { /* raced */ }
  }
  return removed;
}

/**
 * gcSessions with async I/O only. An idle session file is deleted only under
 * its commit lease and after a second stat, so a commit landing between the
 * first stat and the unlink keeps its file; a held lease skips it. A pass
 * that finishes its slice touches the GC stamp, so the commit-path pass skips
 * the next interval; a bounded pass its deadline cut does not.
 */
export async function gcSessionsAsync(home: string, now: number = Date.now(), bound?: GcBound): Promise<number> {
  const dir = sessionsDir(home);
  let names: string[];
  try { names = await readdir(dir); } catch { return 0; }
  let removed = 0;
  const idle = async (p: string) => now - (await stat(p)).mtimeMs > SESSION_TTL_MS;
  for (const name of gcSlice(names, bound?.files)) {
    if (bound && performance.now() > bound.until) return removed;
    const p = join(dir, name);
    try {
      if (!(await idle(p))) continue;

      if (!name.endsWith('.json')) { await unlink(p); removed++; continue; }
      const lease = await tryAcquireLeaseAsync(`${p}.lock`, { purpose: 'session-gc', leaseMs: 2000 });
      if (!lease) continue;
      try { if (await idle(p)) { await unlink(p); removed++; } } finally { await releaseLeaseAsync(lease); }
    } catch { /* raced */ }
  }
  try {
    await mkdir(logsDir(home), { recursive: true, mode: 0o700 });
    await writeFile(gcStamp(home), '', { mode: 0o600 });
  } catch { /* unwritable: the next commit tries again */ }
  return removed;
}

let gcPass: Promise<number> | null = null;

/** Start a GC pass once the current task ends, unless one finished in this home within GC_INTERVAL_MS. Never throws; a long-lived host never waits on it. */
export function scheduleSessionGc(home: string, bound?: GcBound): void {
  const prev = gcPass;
  gcPass = new Promise<void>(r => setImmediate(r)).then(async () => {
    await prev;
    try { if (Date.now() - (await stat(gcStamp(home))).mtimeMs < GC_INTERVAL_MS) return 0; } catch { /* none yet */ }
    return gcSessionsAsync(home, Date.now(), bound);
  }).catch(() => 0);
}

/** Resolves once the GC passes started so far have finished (tests, and the hook lane before it exits). */
export const sessionGcSettled = async (): Promise<void> => { await gcPass; };

export const HERMES_PIN_EPOCH_MAX = 64;
const HERMES_PIN_EPOCHS_FILE = 'hermes-pin-epochs.json';
const HERMES_PIN_EPOCHS_CAP_BYTES = 64 * 1024;

export interface HermesPinEpochEntry {
  historyCount: number;
  updatedAt: number;
}

interface HermesPinEpochStore {
  v: 1;
  sessions: Record<string, HermesPinEpochEntry>;
}

export interface HermesPinEpochDecision {
  deliver: boolean;
  reason: 'first_turn' | 'unseen_session' | 'history_shrank' | 'repeat';
  commit: () => Promise<boolean>;
}

const pinEpochsPath = (home: string) => join(sessionsDir(home), HERMES_PIN_EPOCHS_FILE);

function readPinEpochStoreSync(file: string): HermesPinEpochStore {
  try {
    if (statSync(file).size > HERMES_PIN_EPOCHS_CAP_BYTES) return { v: 1, sessions: {} };
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<HermesPinEpochStore>;
    if (raw?.v !== 1 || !raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) {
      return { v: 1, sessions: {} };
    }
    const clean: Record<string, HermesPinEpochEntry> = {};
    for (const [k, v] of Object.entries(raw.sessions)) {
      if (v && typeof v === 'object' && Number.isSafeInteger(v.historyCount) && v.historyCount >= 0 && typeof v.updatedAt === 'number') {
        clean[k] = { historyCount: v.historyCount, updatedAt: v.updatedAt };
      }
    }
    return { v: 1, sessions: clean };
  } catch {
    return { v: 1, sessions: {} };
  }
}

function pruneLru(sessions: Record<string, HermesPinEpochEntry>, maxEntries: number): Record<string, HermesPinEpochEntry> {
  const entries = Object.entries(sessions);
  if (entries.length <= maxEntries) return sessions;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, maxEntries));
}

/**
 * Multi-session bounded LRU compression-epoch tracker for standalone Hermes <pinned_skills> delivery.
 * Delivers pins strictly once per compression epoch per session_id (first turn, unseen session, or history shrank)
 * so concurrent gateway sessions never clobber each other and long sessions stay O(1) pinned tokens per epoch.
 */
export async function shouldDeliverHermesPins(
  home: string,
  sessionId: string | undefined,
  opts: { isFirstTurn?: boolean; historyCount?: number; maxEntries?: number; nowMs?: number } = {},
): Promise<HermesPinEpochDecision> {
  const historyCount = Number.isSafeInteger(opts.historyCount) && (opts.historyCount as number) >= 0 ? (opts.historyCount as number) : 0;
  const maxEntries = opts.maxEntries ?? HERMES_PIN_EPOCH_MAX;
  const nowMs = opts.nowMs ?? Date.now();
  if (!sessionId || !sessionId.trim()) {
    return { deliver: true, reason: 'first_turn', commit: async () => true };
  }
  const key = sessionId.trim().slice(0, 256);
  const file = pinEpochsPath(home);
  const store = readPinEpochStoreSync(file);
  const prev = store.sessions[key];

  let deliver = false;
  let reason: HermesPinEpochDecision['reason'] = 'repeat';
  if (opts.isFirstTurn === true) {
    deliver = true;
    reason = 'first_turn';
  } else if (!prev) {
    deliver = true;
    reason = 'unseen_session';
  } else if (historyCount < prev.historyCount) {
    deliver = true;
    reason = 'history_shrank';
  }

  const commit = async (): Promise<boolean> => {
    const dir = sessionsDir(home);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      let lease = null;
      for (let attempt = 0; attempt < 4 && !lease; attempt++) {
        lease = await tryAcquireLeaseAsync(`${file}.lock`, { purpose: 'hermes-pin-epoch', leaseMs: 2000 });
        if (!lease && attempt < 3) await new Promise((r) => setTimeout(r, 2 ** attempt * 2));
      }
      if (!lease) return false;
      try {
        const latest = readPinEpochStoreSync(file);
        const existing = latest.sessions[key];
        const nextCount = deliver ? historyCount : Math.max(existing?.historyCount ?? 0, historyCount);
        latest.sessions[key] = { historyCount: nextCount, updatedAt: nowMs };
        latest.sessions = pruneLru(latest.sessions, maxEntries);
        const tmp = join(dir, `.${HERMES_PIN_EPOCHS_FILE}.tmp-${randomBytes(6).toString('hex')}`);
        const fh = await open(tmp, 'wx', 0o600);
        try {
          await fh.writeFile(JSON.stringify(latest) + '\n');
          await fh.sync();
        } finally {
          await fh.close();
        }
        try {
          await rename(tmp, file);
        } catch (e) {
          await unlink(tmp).catch(() => {});
          throw e;
        }
        return true;
      } finally {
        await releaseLeaseAsync(lease);
      }
    } catch {
      return false;
    }
  };

  return { deliver, reason, commit };
}

