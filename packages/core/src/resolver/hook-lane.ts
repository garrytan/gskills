import {readJsonFile,readLaneSettings,scanRouterCarriers,LANE_PAYLOAD_CHARS_MAX} from '../util/carriers.js';
export {readLaneSettings,skillResolverOwner,type LaneSettings,LANE_PAYLOAD_CHARS_MAX,LANE_PAYLOAD_CHARS_MIN,LANE_PAYLOAD_CHARS_DEFAULT} from '../util/carriers.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { effectivePathRouted, type HostAdapters, type HostRuntimeData } from '../host.js';
import { laneOwnerSenders, laneSessionStart, laneTurnSettings, routerSettings, type LaneTurnSettings } from './config.js';
import { WARM_DEADLINE_MS, warmDeadlineMs } from './limits.js';
import { routerTimeoutMs } from './router.js';
import { VECTOR_WAIT_MS } from './vectors.js';
import { appendDailyLog, appendDailyLogSync, LANE_LOG } from './daily-log.js';
import { noteSurfaced } from '../dormancy.js';
import { HOOK_FIELD_CAP, readHookFields } from './hook-input.js';
import { assertCatalogName, catalogFile, CLAUDE_PLUGINS_CATALOG, logsDir } from './paths.js';
import { type CommitHold, commitSessionAsync, historyShrank, LANE_GC_FILES, sessionGcSettled, sessionKey, type TurnDelta } from './session.js';
import type { TurnOutput } from './resolve.js';
import type { LaneWorkerPins, LaneWorkerTurn } from './hook-worker.js';
import { laneWorkerFailed, laneWorkerReady, takeLaneWorker } from './lane-worker.js';
import { releaseLease } from './lock.js';
import { extractRebuildSubcommand, isValidReceiptShape, RECEIPT_CAP_BYTES } from './catalog-files.js';
import { RANKER_ID, RANKER_VERSION, SUPPORTED_READ_RANKER_VERSIONS } from './index-format.js';
import { TOKENIZER_ID } from './tokenize.js';
import { lookupTrustedMandatoryCheck, pickApplicabilityEnv, recordMandatoryCheckTelemetry } from './applicability.js';
import { readBookSurfacingGate } from './book-index.js';
import { resolveCallerScopeForWorkspace, type CallerScope } from './lesson-policy.js';
import { readDisabledClaudePlugins } from './sources.js';

export { startLaneWorker } from './lane-worker.js';
export {
  applyBookIndexSurfacing,
  computeBookStoreId,
  matchBookIndex,
  readBookSurfacingGate,
  readMergedBookIndex,
  resolveActiveBookStoreId,
  type BookIndexEntry,
  type BookIndexStore,
  type BookSurfacingContext,
  type BookSurfacingMatch,
  type CatalogSkillInfo,
  type MergedBookIndex,
} from './book-index.js';
export { shouldDeliverHermesPins, HERMES_PIN_EPOCH_MAX, type HermesPinEpochDecision } from './session.js';
export { HOOK_FIELD_CAP, readHookFields } from './hook-input.js';

export const LANE_DEADLINE_MS = 500;
/** Added to the picker's wait when the lane may call it: delivery, the commit and the exit after the reply. */
export const LANE_ROUTER_MARGIN_MS = 150;
export const LANE_WORKER_START_MS = 1000;
export const LANE_STDIN_CAP_BYTES = 256 * 1024;
/** The fields a Hermes pre_llm_call turn is read for, in one streaming pass over a history of any size. */
export const HERMES_HOOK_FIELDS = {
  strings: ['session_id', 'cwd', 'profile', 'extra.user_message', 'extra.sender_id', 'extra.parent_session_id', 'extra.platform', 'extra.kanban_task_id', 'extra.status'],
  counts: ['extra.conversation_history'],
  flags: ['extra.is_first_turn'],
};

export interface ParsedLaneEvent {
  prompt: string;
  sessionId?: unknown;
  cwd?: unknown;
  source?: unknown;
  history?: number;
  firstTurn?: boolean;
  senderId?: string;
  profile?: string;
  parentSessionId?: string;
  platform?: string;
  kanbanTaskId?: string;
  status?: string;
}

/** Decode the context payload emitted by a skill-resolver lane hook line for any supported harness. */
export function decodeLaneOutput(harness: LaneHarness, line: string): string {
  try {
    const doc = JSON.parse(line) as Record<string, unknown>;
    if (!doc || typeof doc !== 'object') return '';
    if (harness === 'hermes') return typeof doc.context === 'string' ? doc.context : '';
    const hs = doc.hookSpecificOutput as Record<string, unknown> | undefined;
    return typeof hs?.additionalContext === 'string' ? hs.additionalContext : '';
  } catch {
    return '';
  }
}
export const REBUILD_RETRY_COOLDOWN_MS = 60_000;
export const MAX_REBUILD_ATTEMPTS = 3;
const SPAWN_INTERVAL_MS = REBUILD_RETRY_COOLDOWN_MS;
const SPAWN_LOCK_STALE_MS = 5_000;
/** Time kept back from the worker's own deadline for delivery and the commit. */
const COMMIT_RESERVE_MS = 10;
/** Time kept back from the deadline after the session GC pass, for the exit. */
const GC_RESERVE_MS = 5;
/** The SessionStart sources that start or restore a context, so get the pinned block and the session_start text. */
const SESSION_START_SOURCES = ['startup', 'resume', 'clear', 'compact'];

export type LaneHarness = 'claude-code' | 'codex' | 'hermes' | 'gemini' | 'muse';
export { CLAUDE_PLUGINS_CATALOG };
export const userCatalogName = (harness: LaneHarness) => `${harness}-user`;
export const projectCatalogPrefix = (harness: LaneHarness) => `${harness}-project-`;

export interface LaneLogLine { at: string; harness: string; event: string; outcome: string; code?: string; ms: number; deadline_ms?: number; worker_ms?: number; catalogs?: string[]; dropped_chars?: number; router?: LaneRouterLog; vectors?: LaneVectorsLog }
/** The picker's part of a turn: who answered, why it fell back, its wait in ms. */
export interface LaneRouterLog { by: 'picker' | 'words'; code?: string; ms: number }
/** The skill vectors' part of a turn: whether it ranked with them, why not, its wait for the message's vector in ms. */
export interface LaneVectorsLog { used: boolean; code?: string; ms: number }

async function appendLaneLog(home: string, line: LaneLogLine): Promise<void> {
  try {
    const dir = logsDir(home);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendDailyLog(dir, LANE_LOG, `${JSON.stringify(line)}\n`);
  } catch { /* logging never fails a turn */ }
}

async function readStdinBounded(stream: NodeJS.ReadableStream & { isTTY?: boolean }, cap: number): Promise<string | null> {
  if (stream.isTTY) return null;
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of stream as AsyncIterable<Buffer | string>) {
    const b = typeof c === 'string' ? Buffer.from(c) : c;
    n += b.length;
    if (n > cap) return null;
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type LaneStdin = NodeJS.ReadableStream & { isTTY?: boolean };
/** One hook event's fields as the harness sent them, not yet checked. */
interface HookEvent { prompt: string; sessionId?: unknown; cwd?: unknown; source?: unknown; history?: number; firstTurn?: boolean; senderId?: string }
/** `stdin` is the injected stream, else undefined for the process's own. */
interface HarnessIo { read: (stdin: LaneStdin | undefined) => Promise<HookEvent | null>; render: (block: string, event?: 'UserPromptSubmit' | 'SessionStart') => string }

const HOOK_SPECIFIC_IO: HarnessIo = {
  read: async (stdin) => {
    let j: unknown;
    try { j = JSON.parse(await readStdinBounded(stdin ?? process.stdin, LANE_STDIN_CAP_BYTES) ?? ''); } catch { return null; }
    if (!j || typeof j !== 'object') return null;
    const o = j as Record<string, unknown>;
    return { prompt: typeof o.prompt === 'string' ? o.prompt : '', sessionId: o.session_id, cwd: o.cwd, source: o.source };
  },
  render: (block, event = 'UserPromptSubmit') => JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: block } }),
};

/** Each lane harness's stdin and stdout shapes. */
const LANE_IO: Record<LaneHarness, HarnessIo> = {
  'claude-code': HOOK_SPECIFIC_IO,
  codex: HOOK_SPECIFIC_IO,
  gemini: {
    read: HOOK_SPECIFIC_IO.read,
    render: (block, event = 'UserPromptSubmit') =>
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: event === 'SessionStart' ? 'SessionStart' : 'BeforeAgent',
          additionalContext: block,
        },
      }),
  },
  muse: HOOK_SPECIFIC_IO,
  hermes: {
    read: async (stdin) => {
      const source = stdin ?? process.stdin;
      const f = await readHookFields(source, HERMES_HOOK_FIELDS, HOOK_FIELD_CAP);
      return f && {
        prompt: f.strings['extra.user_message'] ?? '',
        sessionId: f.strings.session_id,
        cwd: f.strings.cwd,
        history: f.counts['extra.conversation_history'],
        firstTurn: f.flags['extra.is_first_turn'],
        senderId: f.strings['extra.sender_id'] ?? '',
        profile: f.strings.profile,
        parentSessionId: f.strings['extra.parent_session_id'],
        platform: f.strings['extra.platform'],
        kanbanTaskId: f.strings['extra.kanban_task_id'],
        status: f.strings['extra.status'],
      };
    },
    render: (block) => JSON.stringify({ context: block }),
  },
};

/** Start a detached catalog build command at most once per cooldown and at most MAX_REBUILD_ATTEMPTS times per broken/stale index generation (atomic lock + stamp under logs/). */
async function scheduleBuild(
  home: string,
  catalog: string,
  args: string[],
  spawnFn: (argv: string[]) => void,
  opts: { generation?: string; cooldownMs?: number; maxAttempts?: number } = {},
): Promise<boolean> {
  const safeName = assertCatalogName(catalog);
  const dir = logsDir(home);
  const stamp = join(dir, `spawn-${safeName}.stamp`);
  const lock = join(dir, `spawn-${safeName}.lock`);
  const cooldownMs = opts.cooldownMs ?? SPAWN_INTERVAL_MS;
  const maxAttempts = opts.maxAttempts ?? MAX_REBUILD_ATTEMPTS;
  const generation = opts.generation ?? '';
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch { return false; }

  const lockToken = `${process.pid}:${randomBytes(8).toString('hex')}`;
  let locked = false;
  for (let pass = 0; pass < 2 && !locked; pass++) {
    try {
      await writeFile(lock, lockToken, { flag: 'wx', mode: 0o600 });
      locked = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== 'EEXIST') return false;
      try {
        const st = await stat(lock);
        if (Date.now() - st.mtimeMs < SPAWN_LOCK_STALE_MS) return false;
        const stolen = `${lock}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
        try {
          await rename(lock, stolen);
          await unlink(stolen).catch(() => {});
        } catch {
          // Another process already reclaimed or released the stale lock.
        }
      } catch {
        // Lock disappeared between EEXIST and stat; retry once.
      }
    }
  }
  if (!locked) return false;

  let shouldSpawn = false;
  try {
    let prevGen = '';
    let prevAttempts = 0;
    let stampMtime: number | null = null;
    try {
      const st = await stat(stamp);
      stampMtime = st.mtimeMs;
      const raw = (await readFile(stamp, 'utf8')).trim();
      if (raw) {
        const parsed = JSON.parse(raw) as { generation?: unknown; attempts?: unknown };
        if (typeof parsed.generation === 'string') prevGen = parsed.generation;
        if (typeof parsed.attempts === 'number' && Number.isInteger(parsed.attempts) && parsed.attempts >= 0) prevAttempts = parsed.attempts;
      }
    } catch { /* no stamp yet or unreadable legacy stamp */ }

    const ageMs = stampMtime !== null ? Date.now() - stampMtime : Infinity;
    const sameGen = prevGen === generation;
    if (sameGen && prevAttempts >= maxAttempts) return false;
    if (stampMtime !== null && ageMs < cooldownMs) return false;

    const nextAttempts = sameGen ? prevAttempts + 1 : 1;
    const tmp = join(dir, `spawn-${safeName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(tmp, JSON.stringify({ generation, attempts: nextAttempts }), { mode: 0o600 });
    await rename(tmp, stamp);
    shouldSpawn = true;
  } catch {
    return false;
  } finally {
    try {
      if ((await readFile(lock, 'utf8')) === lockToken) await unlink(lock);
    } catch { /* lock already gone */ }
  }
  if (shouldSpawn) spawnFn(args);
  return shouldSpawn;
}

/** Reset exhausted/accumulated fallback rebuild attempts after a healthy turn while preserving the stamp's cooldown mtime. */
async function resetFallbackRebuildBudgets(home: string, catalogs: readonly string[]): Promise<void> {
  const dir = logsDir(home);
  for (const catalog of catalogs) {
    let safeName: string;
    try { safeName = assertCatalogName(catalog); } catch { continue; }
    const stamp = join(dir, `spawn-${safeName}.stamp`);
    const lock = join(dir, `spawn-${safeName}.lock`);
    let raw: string;
    try { raw = (await readFile(stamp, 'utf8')).trim(); } catch { continue; }
    if (!raw) continue;
    let parsed: { generation?: unknown; attempts?: unknown };
    try { parsed = JSON.parse(raw); } catch { continue; }
    if (typeof parsed.generation !== 'string' || !parsed.generation.endsWith(':fallback')) continue;
    const lockToken = `${process.pid}:${randomBytes(8).toString('hex')}`;
    try {
      await writeFile(lock, lockToken, { flag: 'wx', mode: 0o600 });
    } catch { continue; }
    try {
      const st = await stat(stamp);
      const curRaw = (await readFile(stamp, 'utf8')).trim();
      const cur = JSON.parse(curRaw) as { generation?: unknown };
      if (typeof cur.generation === 'string' && cur.generation.endsWith(':fallback')) {
        const tmp = join(dir, `spawn-${safeName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
        await writeFile(tmp, JSON.stringify({ generation: 'recovered', attempts: 0 }), { mode: 0o600 });
        await utimes(tmp, st.atime, st.mtime);
        await rename(tmp, stamp);
      }
    } catch { /* best effort */ } finally {
      try {
        if ((await readFile(lock, 'utf8')) === lockToken) await unlink(lock);
      } catch { /* lock already gone */ }
    }
  }
}

export interface LaneIo {
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  /** Pre-parsed hook event for single-pass dispatchers (avoids re-reading or re-serializing stdin). */
  event?: ParsedLaneEvent;
  /** Resolves once the text was handed to stdout. */
  write?: (s: string) => Promise<void>;
  exit?: (code: number) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  deadlineMs?: number;
  workerStartMs?: number;
  runtime: HostRuntimeData;
  adapters?: HostAdapters;
  workerEntryUrl?: URL | string;
  /** Optional explicit audience override ('owner' | 'others'); Hermes defaults fail-closed unless owner_sender_ids authenticates the sender. */
  audience?: 'owner' | 'others';
  /** Optional explicit host-derived actor identity override for shared-session active-task isolation (defaults to hookEvent.senderId when present). */
  actorId?: string;
  /** Optional explicit owner gate for opt-in set discovery hints (Hermes defaults fail-closed unless owner session). */
  allowOptInHint?: boolean;
  /** Optional trusted host-derived caller scope override; otherwise derived from 0600 scope-bindings.json + cwd. */
  callerScope?: CallerScope;
  /** Force strictly offline lexical matching (offline: true, router: false) regardless of config or stray API keys. */
  offline?: boolean;
}

const writeStdout = (s: string) => new Promise<void>((resolve, reject) => { process.stdout.write(s, (e) => (e ? reject(e) : resolve())); });

interface Turn { outcome: string; code?: string; catalogs?: string[]; dropped_chars?: number; router?: LaneRouterLog; vectors?: LaneVectorsLog }

/** Run one lane event. Always resolves 0; at the deadline it exits the process itself. */
export async function runSkillResolverLane(event: string, harness: LaneHarness, io: LaneIo): Promise<number> {
  const t0 = performance.now();
  if (event !== 'user-prompt' && (event !== 'session-start' || harness === 'hermes')) return 0;
  const env = io.env ?? process.env;
  const home = io.runtime.paths.stateRoot;
  if ((env.GSKILLS_RESOLVER ?? '').trim().toLowerCase() === 'off') {
    await appendLaneLog(home, { at: new Date().toISOString(), harness, event, outcome: 'disabled_by_env', ms: Math.round((performance.now() - t0) * 10) / 10 });
    return 0;
  }
  let deadlineMs = io.deadlineMs ?? (Number(env.GBRAIN_TEST_SKILL_LANE_DEADLINE_MS) || LANE_DEADLINE_MS);
  const startMs = io.workerStartMs ?? (Number(env.GBRAIN_TEST_SKILL_LANE_START_MS) || LANE_WORKER_START_MS);
  const elapsed = () => performance.now() - t0;
  const ctl: LaneCtl = {
    expired: false, worker: null, logged: false, commit: {}, inputRead: () => {},
    extend: (extra) => { if (ctl.expired) return; deadlineMs += extra; if (ctl.turnStart !== undefined) arm(Math.max(0, turnLeft())); },
  };
  const inputRead = new Promise<void>((resolve) => { ctl.inputRead = resolve; });
  ctl.worker = takeLaneWorker(io.workerEntryUrl ?? new URL('./hook-entry.js', import.meta.url), env);
  const turnLeft = () => deadlineMs - (ctl.turnStart === undefined ? 0 : elapsed() - ctl.turnStart);
  const tenths = (ms: number) => Math.round(ms * 10) / 10;
  const line = (t: Turn): LaneLogLine => ({ at: new Date().toISOString(), harness, event, outcome: t.outcome, ...(t.code ? { code: t.code } : {}), ms: tenths(elapsed()), ...(t.outcome === 'timeout' ? { deadline_ms: deadlineMs } : {}), ...(ctl.workerMs !== undefined ? { worker_ms: tenths(ctl.workerMs) } : {}), ...(t.catalogs ? { catalogs: t.catalogs } : {}), ...(t.dropped_chars ? { dropped_chars: t.dropped_chars } : {}), ...(t.router ? { router: t.router } : {}), ...(t.vectors ? { vectors: t.vectors } : {}) });
  const log = (t: Turn) => appendLaneLog(home, line(t));

  const exit = io.exit ?? ((c: number) => process.exit(c));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fired = false;
  let arm: (ms: number) => void = () => {};
  const deadline = new Promise<'deadline'>((resolve) => {
    arm = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => { fired = true; resolve('deadline'); }, ms); };
    if (!ctl.worker) { ctl.turnStart = 0; arm(deadlineMs); return; }
    arm(startMs);
    const loaded = laneWorkerReady(ctl.worker).then((ok) => { if (ok && !fired && elapsed() < startMs) ctl.workerMs = elapsed(); });
    void Promise.all([loaded, inputRead]).then(() => {
      if (fired || elapsed() >= startMs) return;
      ctl.turnStart = elapsed();
      arm(deadlineMs);
    });
    if (env.GBRAIN_TEST_SKILL_LANE_STALL === 'start-race') { const end = performance.now() + startMs + 300; while (performance.now() < end) { /* forced main-thread stall past the start bound */ } }
  });
  const work = laneTurn(event, harness, home, env, io, ctl, turnLeft).catch((): Turn => ({ outcome: 'error', code: 'skill_resolver_internal' }));
  const result = await Promise.race([work, deadline]);
  if (result === 'deadline') {
    ctl.expired = true;
    void ctl.worker?.terminate();
    const { tmp, lease } = ctl.commit;
    if (tmp) try { unlinkSync(tmp); } catch { /* renamed or never created */ }
    if (lease) releaseLease(lease);
    if (ctl.logged) try {
      mkdirSync(logsDir(home), { recursive: true, mode: 0o700 });
      appendDailyLogSync(logsDir(home), LANE_LOG, `${JSON.stringify(line({ outcome: 'timeout', code: 'skill_resolve_timeout' }))}\n`);
    } catch { /* logging never fails a turn */ }
    exit(0);
    return 0;
  }
  void ctl.worker?.terminate();
  if (result.outcome !== 'off' && result.outcome !== 'yield') await log(result);
  const gcDone = env.GBRAIN_TEST_SKILL_LANE_STALL === 'gc' ? new Promise<void>(() => {}) : sessionGcSettled();
  if ((await Promise.race([gcDone, deadline])) === 'deadline') exit(0);
  clearTimeout(timer);
  return 0;
}

/** turnStart: ms after lane entry when the turn deadline started (the worker was ready, or failed, and stdin was read); workerMs: when it was ready; inputRead: stdin has been read; extend: give the turn more time (the model picker's wait). */
interface LaneCtl { expired: boolean; worker: Worker | null; logged: boolean; commit: CommitHold; turnStart?: number; workerMs?: number; inputRead: () => void; extend: (extraMs: number) => void }

async function laneTurn(event: 'user-prompt' | 'session-start', harness: LaneHarness, home: string, env: NodeJS.ProcessEnv, io: LaneIo, ctl: LaneCtl, turnLeft: () => number): Promise<Turn> {
  const spawnRebuild = (args: string[]) => io.adapters?.spawn?.spawnDetached([...io.runtime.rebuildCommandPrefix, ...args], { detached: true, timeout: 120_000, env });
  const settings = await readLaneSettings(io.runtime.paths.configFile, env);
  if (settings.state === 'absent') return { outcome: 'off' };
  if (settings.state === 'unreadable') { ctl.logged = true; return { outcome: 'error', code: 'skill_resolver_config_unreadable' }; }
  if (!settings.enabled || !settings.harnesses.includes(harness)) return { outcome: 'off' };
  ctl.logged = true;
  if (settings.state === 'invalid') return { outcome: 'error', code: 'skill_resolver_config_invalid' };
  let turnSettings: LaneTurnSettings;
  try { turnSettings = laneTurnSettings(settings.section, harness); } catch { return { outcome: 'error', code: 'skill_resolver_config_invalid' }; }

  const hookEvent = io.event ?? (await LANE_IO[harness].read(io.stdin));
  ctl.inputRead();
  if (!hookEvent) return { outcome: 'error', code: 'skill_resolve_no_input' };
  const cwd = io.cwd ?? env.GBRAIN_HOOK_CWD ?? (typeof hookEvent.cwd === 'string' ? hookEvent.cwd : process.cwd());
  const election = await scanRouterCarriers(harness,event,cwd,io.runtime,io.adapters,env);
  if (election.shouldYield) return { outcome: 'yield' };
  const sessionId = typeof hookEvent.sessionId === 'string' && /^[\x21-\x7e]{1,256}$/.test(hookEvent.sessionId) ? hookEvent.sessionId : undefined;

  if (event === 'session-start') {
    if (harness === 'hermes') return { outcome: 'off' };
    const reset = hookEvent.source === 'compact' && !!sessionId;
    if (reset) await Promise.all(['on', 'shadow'].map(scope => unlink(join(home, 'skill-index', 'sessions', `${sessionKey(scope as 'on' | 'shadow', harness, sessionId)}.json`)).catch(() => {})));
    if (!SESSION_START_SOURCES.includes(hookEvent.source as string)) return { outcome: reset ? 'reset' : 'off' };
    await io.adapters?.onSessionStartRefresh?.(harness, home);
    const claudePathRouted = harness === 'claude-code' && effectivePathRouted(harness, io.runtime);
    const sessionCatalogs = harness === 'claude-code' && !claudePathRouted ? [userCatalogName(harness), CLAUDE_PLUGINS_CATALOG] : [userCatalogName(harness)];
    if (settings.autoRebuild && io.adapters?.spawn) await scheduleStaleRebuilds(io.runtime, home, sessionCatalogs, spawnRebuild, { checkIncompatibleReceipt: true });
    const pins = (settings.section.pins as Record<string, unknown> | null | undefined)?.[userCatalogName(harness)];
    let pinned = '';
    if (Array.isArray(pins) && pins.length > 0) {
      const worker = ctl.worker;
      if (!worker || laneWorkerFailed(worker)) return { outcome: 'error', code: 'skill_resolver_internal' };
      const disabledClaudePlugins = harness === 'claude-code' && !claudePathRouted
        ? readDisabledClaudePlugins(env.CLAUDE_PROJECT_DIR || cwd, {
            claudeDir: dirname(io.runtime.paths.claudeUserSkillsDir),
            userHome: env.HOME || env.USERPROFILE || homedir(),
            managedSettingsPath: env.CLAUDE_MANAGED_SETTINGS_PATH === '' ? null : env.CLAUDE_MANAGED_SETTINGS_PATH,
          })
        : undefined;
      const pinCallerScope = io.callerScope ?? resolveCallerScopeForWorkspace(home, cwd, { env }).scope;
      const posted = await askWorker(worker, { pins, harness, runtime: io.runtime, ...(disabledClaudePlugins !== undefined ? { disabledClaudePlugins } : {}), callerScope: pinCallerScope });
      if (posted.error || posted.pinned === undefined) return { outcome: 'error', code: posted.error?.code ?? 'skill_resolver_internal' };
      pinned = posted.pinned;
    }
    const block = [pinned, laneSessionStart(settings.section, harness)].filter(Boolean).join('\n\n');
    if (!block) return { outcome: reset ? 'reset' : 'off' };
    if (ctl.expired) return { outcome: 'timeout', code: 'skill_resolve_timeout' };
    const payload = LANE_IO[harness].render(block, 'SessionStart');
    if (payload.length > LANE_PAYLOAD_CHARS_MAX) return { outcome: 'payload_dropped', dropped_chars: payload.length };
    await (io.write ?? writeStdout)(`${payload}\n`);
    return { outcome: 'delivered' };
  }

  const owners = laneOwnerSenders(settings.section, harness);
  if (owners && !owners.includes(hookEvent.senderId ?? '')) return { outcome: 'skipped_sender' };
  const reset = harness === 'hermes' && !!sessionId && (hookEvent.firstTurn === true || await historyShrank(home, sessionKey('on', harness, sessionId), hookEvent.history));

  const prompt = hookEvent.prompt;
  if (!prompt.trim() || /^\s*<(task-notification|teammate-message)[\s>]/.test(prompt)) return { outcome: 'empty' };
  const spawnFn = spawnRebuild;
  const claudePathRouted = harness === 'claude-code' && effectivePathRouted(harness, io.runtime);
  const [userSkills, pluginsSkills, project] = await Promise.all([
    builtSkills(home, userCatalogName(harness)),
    harness === 'claude-code' && !claudePathRouted ? builtSkills(home, CLAUDE_PLUGINS_CATALOG) : null,
    harness === 'claude-code' || harness === 'codex'
      ? projectCatalog(harness, harness === 'claude-code' ? env.CLAUDE_PROJECT_DIR || cwd : cwd, home, env.HOME || env.USERPROFILE || homedir())
      : null,
  ]);
  const catalogs = [...(userSkills !== null ? [userCatalogName(harness)] : []), ...(pluginsSkills !== null ? [CLAUDE_PLUGINS_CATALOG] : [])];
  const allowProjectBuild = io.runtime.supportsProjectCatalogBuild ?? (io.runtime.hostId !== 'gskills');
  if (project && project.skills !== null) catalogs.push(project.name);
  else if (project && allowProjectBuild && settings.autoRebuild && io.adapters?.spawn) await scheduleBuild(home, project.name, ['skills', 'index', 'build', '--catalog', project.name, ...project.dirs.flatMap(d => ['--dir', d]), '--scope', 'project', '--harness', harness], spawnFn, { generation: 'initial' });
  if (catalogs.length === 0) return { outcome: 'no_catalog' };
  const skills = (userSkills ?? 0) + (pluginsSkills ?? 0) + (project?.skills ?? 0);
  const largeCatalogExtraMs = warmDeadlineMs(skills) - WARM_DEADLINE_MS;
  if (largeCatalogExtraMs > 0) ctl.extend(largeCatalogExtraMs);
  const offline = io.offline ?? (harness === 'gemini' || harness === 'muse');
  const router = !offline && (harness === 'claude-code' || harness === 'codex') && settings.section.router === true;
  if (router) ctl.extend(routerTimeoutMs(harness, routerSettings(settings.section)) + LANE_ROUTER_MARGIN_MS);
  else if (!offline && (harness === 'claude-code' || harness === 'codex') && (await Promise.all(catalogs.map(c => stat(catalogFile(home, c, 'vectors.bin')).then(() => true, () => false)))).some(Boolean)) ctl.extend(VECTOR_WAIT_MS + LANE_ROUTER_MARGIN_MS);

  let bookSurfacing: ReturnType<typeof readBookSurfacingGate> | null = null;
  try {
    bookSurfacing = readBookSurfacingGate(home, settings.section, harness, hookEvent, owners, {
      audience: io.audience,
      hiddenSkills: io.runtime.hiddenSkills,
      hostShadowedSkills: io.runtime.hostShadowedSkills,
      exclude: turnSettings.exclude,
      cwd,
      env,
    });
  } catch {
    bookSurfacing = null;
  }

  const disabledClaudePlugins = harness === 'claude-code' && catalogs.includes(CLAUDE_PLUGINS_CATALOG)
    ? readDisabledClaudePlugins(env.CLAUDE_PROJECT_DIR || cwd, {
        claudeDir: dirname(io.runtime.paths.claudeUserSkillsDir),
        userHome: env.HOME || env.USERPROFILE || homedir(),
        managedSettingsPath: env.CLAUDE_MANAGED_SETTINGS_PATH === '' ? null : env.CLAUDE_MANAGED_SETTINGS_PATH,
      })
    : [];

  const worker = ctl.worker;
  if (!worker || laneWorkerFailed(worker)) return { outcome: 'error', code: 'skill_resolver_internal', catalogs };
  const turnCallerScope = io.callerScope ?? resolveCallerScopeForWorkspace(home, cwd, { env }).scope;
  const applicabilityEnv = pickApplicabilityEnv(env);
  let allowOptInHint: boolean;
  if (io.allowOptInHint !== undefined) {
    allowOptInHint = io.allowOptInHint;
  } else if (io.audience === 'others') {
    allowOptInHint = false;
  } else if (harness === 'hermes') {
    const he = hookEvent as ParsedLaneEvent;
    const delegated = Boolean((he.parentSessionId && he.parentSessionId.trim()) || (he.kanbanTaskId && he.kanbanTaskId.trim()));
    if (delegated) {
      allowOptInHint = false;
    } else if (owners && owners.length > 0) {
      allowOptInHint = owners.includes(hookEvent.senderId ?? '');
    } else if (io.audience === 'owner') {
      allowOptInHint = true;
    } else {
      allowOptInHint = false;
    }
  } else {
    allowOptInHint = true;
  }
  const turnActorId = (typeof io.actorId === 'string' && io.actorId.trim())
    ? io.actorId.trim()
    : (typeof hookEvent.senderId === 'string' && hookEvent.senderId.trim() ? hookEvent.senderId.trim() : undefined);
  const hePlatform = typeof (hookEvent as ParsedLaneEvent).platform === 'string'
    ? (hookEvent as ParsedLaneEvent).platform!.trim().toLowerCase()
    : '';
  // Hermes non-CLI / unknown-platform turns without a senderId cannot distinguish speakers in shared chats.
  const disallowUnidentifiedConstraintLift = Boolean(harness === 'hermes' && !turnActorId && hePlatform !== 'cli');
  const posted = await askWorker(worker, { input: { message: prompt, harness, ...turnSettings, ...(sessionId ? { session_id: sessionId } : {}), ...(reset ? { reset_session: true } : {}) }, runtime: io.runtime, catalogs, deadlineMs: Math.max(1, turnLeft() - COMMIT_RESERVE_MS), router, ...(offline ? { offline: true } : {}), ...(io.audience ? { audience: io.audience } : {}), ...(turnActorId ? { actorId: turnActorId } : {}), ...(disallowUnidentifiedConstraintLift ? { disallowUnidentifiedConstraintLift: true } : {}), callerScope: turnCallerScope, ...(turnSettings.exclude?.length ? { preloaded: turnSettings.exclude } : {}), ...(disabledClaudePlugins.length ? { disabledClaudePlugins } : {}), ...(bookSurfacing?.enabled ? { bookSurfacing } : {}), ...(applicabilityEnv ? { applicabilityEnv } : {}), allowOptInHint });
  if (posted.error || !posted.output) return { outcome: 'error', code: posted.error?.code ?? 'skill_resolver_internal', catalogs };
  const out = posted.output;
  if ((out.meta.index_stale || out.error?.code === 'skill_index_incompatible') && settings.autoRebuild && io.adapters?.spawn) {
    const incompat = out.error?.code === 'skill_index_incompatible';
    const targetCatalogs = incompat && out.catalog && catalogs.includes(out.catalog) ? [out.catalog] : catalogs;
    await scheduleStaleRebuilds(io.runtime, home, targetCatalogs, spawnFn, incompat ? { checkIncompatibleReceipt: true, fallbackAllIfNoneIncompatible: true } : {});
  }
  const routerLog: LaneRouterLog | undefined = out.router ? { by: out.router.answered_by, ...(out.router.fallback ? { code: out.router.fallback.code } : {}), ms: out.router.ms } : undefined;
  const vectors: LaneVectorsLog | undefined = out.vectors ? { used: out.vectors.used, ...(out.vectors.fallback ? { code: out.vectors.fallback.code } : {}), ms: out.vectors.ms } : undefined;
  if (out.error) return { outcome: 'error', code: out.error.code, catalogs, router: routerLog, vectors };
  if (ctl.expired) return { outcome: 'timeout', code: 'skill_resolve_timeout', catalogs, router: routerLog, vectors };
  if (!out.block && out.compose?.error) {
    return {
      outcome: out.compose.error.code === 'compose_deadline' ? 'timeout' : 'error',
      code: out.compose.error.code,
      catalogs,
      router: routerLog,
      vectors,
    };
  }

  const outcome = out.block ? 'delivered' : out.budget_exhausted ? 'budget_exhausted' : out.no_skill ? 'no_skill' : 'empty';
  if (out.block) {
    const payload = LANE_IO[harness].render(out.block);
    if (payload.length > settings.payloadChars) return { outcome: 'payload_dropped', catalogs, dropped_chars: payload.length, router: routerLog, vectors };
    await (io.write ?? writeStdout)(`${payload}\n`);
  }
  const stall = env.GBRAIN_TEST_SKILL_LANE_STALL;
  if (stall === 'commit-held' || stall === 'commit-written') ctl.commit.at = (stage) => (`commit-${stage}` === stall ? new Promise(() => {}) : Promise.resolve());
  if (posted.pending && !ctl.expired) {
    const gc = { files: LANE_GC_FILES, until: performance.now() + turnLeft() - GC_RESERVE_MS };
    await commitSessionAsync(home, posted.pending.key, { ...posted.pending.delta, ...(hookEvent.history !== undefined ? { history: hookEvent.history } : {}) }, ctl.commit, gc);
  }
  if (!ctl.expired) await resetFallbackRebuildBudgets(home, catalogs).catch(() => { /* best-effort recovery bookkeeping */ });
  if (out.block && !ctl.expired) {
    await (io.adapters?.dormancy?.noteSurfaced ?? noteSurfaced)(home, out.suggestions.flatMap(s => [s.name, ...(s.path ? [basename(dirname(s.path))] : [])]), harness, undefined, harness === 'hermes' && io.runtime.hermesActivationObservable !== undefined ? { observable: io.runtime.hermesActivationObservable } : undefined).catch(() => { /* the surfaced record never fails a turn, and runs after the session commit */ });
    if (posted.pending?.delta.checks_surfaced?.length) {
      for (const [skillId, fmId] of posted.pending.delta.checks_surfaced) {
        let gateIds: string[] = [];
        for (const c of catalogs) {
          const info = lookupTrustedMandatoryCheck(home, c, skillId);
          if (info.mandatory) { gateIds = info.gate_ids; break; }
        }
        await recordMandatoryCheckTelemetry(home, harness, {
          event: 'mandatory_check_surfaced',
          skill_id: skillId,
          failure_mode_id: fmId,
          ...(gateIds.length ? { gate_ids: gateIds } : {}),
          ...(sessionId ? { session_id: sessionId } : {}),
        });
      }
    }
  }
  return { outcome, catalogs, router: routerLog, vectors };
}

interface WorkerReply { output?: TurnOutput; pending?: { key: string; delta: TurnDelta } | null; pinned?: string; error?: { code: string } }

/** Post one message to the lane's worker and await its one reply, skipping its ready message (an error when the thread fails or exits first). */
function askWorker(worker: Worker, message: LaneWorkerTurn | LaneWorkerPins): Promise<WorkerReply> {
  return new Promise((resolve) => {
    const onMessage = (m: WorkerReply & { ready?: boolean }) => { if (m?.ready === true) return; worker.off('message', onMessage); resolve(m); };
    worker.on('message', onMessage);
    worker.once('error', () => resolve({ error: { code: 'skill_resolver_internal' } }));
    worker.once('exit', () => resolve({ error: { code: 'skill_resolver_internal' } }));
    worker.postMessage(message);
  });
}

/** A built catalog's skill count from its receipt (0 when the receipt exists but cannot be read or parsed); null when the catalog is not built. */
const builtSkills = (home: string, name: string): Promise<number | null> => readFile(catalogFile(home, name, 'receipt.json'), 'utf8').then(
  (t) => { try { const n = JSON.parse(t).catalog?.skill_count; return Number.isInteger(n) ? n : 0; } catch { return 0; /* silent-read-ok: a receipt being replaced still marks the catalog built and counts no skills, so the turn keeps the tight deadline */ } },
  (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : 0),
);
const isDir = (path: string) => stat(path).then(s => s.isDirectory(), () => false);

/**
 * Codex's repo skill dirs: each existing <dir>/.agents/skills from the
 * project root (the nearest ancestor of `cwd` holding a .git entry, else
 * `cwd`) down to `cwd`, root first, as real paths, without the user's own
 * ~/.agents/skills (the user catalog has it).
 */
async function codexProjectSkillDirs(cwd: string, home: string): Promise<string[]> {
  const chain = [cwd];
  for (let d = cwd; dirname(d) !== d;) chain.push(d = dirname(d));
  const marked = await Promise.all(chain.map(d => stat(join(d, '.git')).then(() => true, () => false)));
  const root = marked.indexOf(true);
  const below = chain.slice(0, root < 0 ? 1 : root + 1).reverse();
  const [user, ...found] = await Promise.all([realpath(join(home, '.agents', 'skills')).catch(() => null),
    ...below.map(async d => (await isDir(join(d, '.agents', 'skills')) ? realpath(join(d, '.agents', 'skills')) : null))]);
  return [...new Set(found.filter((p): p is string => p !== null && p !== user))];
}

/**
 * The project catalog for `root`: Claude Code's .claude/skills, named by the
 * real root; Codex's .agents/skills dirs, named by their real list. Null when
 * there is none (or it is the user's own dir).
 */
async function projectCatalog(harness: 'claude-code' | 'codex', root: string, home: string, userHome: string): Promise<{ name: string; dirs: string[]; skills: number | null } | null> {
  try {
    const real = await realpath(root);
    const user = await realpath(userHome).catch(() => userHome);
    const claudeDir = join(real, '.claude', 'skills');
    const dirs = harness === 'codex' ? await codexProjectSkillDirs(real, user) : real !== user && await isDir(claudeDir) ? [claudeDir] : [];
    if (dirs.length === 0) return null;
    const name = `${projectCatalogPrefix(harness)}${createHash('sha256').update(harness === 'codex' ? dirs.join('\0') : real).digest('hex').slice(0, 16)}`;
    return { name, dirs, skills: await builtSkills(home, name) };
  } catch { return null; }
}

/** Rebuild each host-authorized catalog the turn marked stale (stale.stamp), upgradeable (< RANKER_VERSION), or incompatible, from its receipt's recorded command; linked/sibling catalogs stay untouched. */
async function scheduleStaleRebuilds(
  runtime: HostRuntimeData,
  home: string,
  catalogs: string[],
  spawnFn: (argv: string[]) => void,
  opts: { checkIncompatibleReceipt?: boolean; fallbackAllIfNoneIncompatible?: boolean; cooldownMs?: number } = {},
): Promise<void> {
  interface Candidate { name: string; argv: string[]; generation: string; stale: boolean; incompatible: boolean; upgradeable: boolean }
  const candidates: Candidate[] = [];
  let sawIncompatible = false;
  for (const name of catalogs) {
    try {
      const staleStat = await stat(catalogFile(home, name, 'stale.stamp')).catch(() => null);
      const stale = staleStat !== null;
      if (!opts.checkIncompatibleReceipt && !stale) continue;
      const receipt = await readJsonFile(catalogFile(home, name, 'receipt.json'), RECEIPT_CAP_BYTES);
      const validShape = isValidReceiptShape(receipt);
      if (runtime.supportsProjectCatalogBuild === false && validShape && receipt.catalog.scope === 'project') continue;
      const incompatible = !validShape
        || receipt.schema_version !== 1
        || receipt.ranker.id !== RANKER_ID
        || !(SUPPORTED_READ_RANKER_VERSIONS as readonly number[]).includes(receipt.ranker.version)
        || receipt.ranker.tokenizer !== TOKENIZER_ID;
      const missingApplicability = validShape && !incompatible && receipt.catalog.applicability === undefined;
      const upgradeable = validShape && !incompatible && (receipt.ranker.version < RANKER_VERSION || missingApplicability);
      if (incompatible) sawIncompatible = true;
      const subArgv = extractRebuildSubcommand(receipt, runtime);
      if (!subArgv) continue;
      const recVer = validShape ? String(receipt.ranker.version) : 'invalid';
      const recHash = validShape && typeof receipt.index?.index_hash === 'string' ? receipt.index.index_hash : 'nohash';
      const recBuildGen = validShape && typeof receipt.build?.generation === 'number' && Number.isInteger(receipt.build.generation)
        ? String(receipt.build.generation)
        : 'nogen';
      const recBuiltAt = validShape && typeof receipt.build?.built_at === 'string' && receipt.build.built_at
        ? receipt.build.built_at
        : 'nobuilt';
      const kind = incompatible ? 'incompat' : upgradeable ? 'upgrade' : stale ? 'stale' : 'fallback';
      const generation = kind === 'fallback'
        ? `${recVer}:${recHash}:${kind}`
        : `${recVer}:${recHash}:${recBuildGen}:${recBuiltAt}:${kind}`;
      candidates.push({ name, argv: subArgv, generation, stale, incompatible, upgradeable });
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== 'ENOENT') sawIncompatible = true;
    }
  }
  const toRun = opts.fallbackAllIfNoneIncompatible && !sawIncompatible
    ? candidates
    : candidates.filter(c => c.stale || c.incompatible || c.upgradeable);
  for (const c of toRun) {
    try { await scheduleBuild(home, c.name, c.argv, spawnFn, { generation: c.generation, cooldownMs: opts.cooldownMs }); } catch { /* best effort */ }
  }
}
