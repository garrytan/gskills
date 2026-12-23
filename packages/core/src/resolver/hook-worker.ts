import { parentPort, workerData } from 'node:worker_threads';
import type { ApplicabilityEnvSlice } from './applicability.js';
import { applyBookIndexSurfacing, type BookSurfacingContext } from './book-index.js';
import type { Harness } from './block.js';
import { MATCH_STRENGTHS, type MatchStrength } from './limits.js';
import { parsePins, sessionStartPinnedBlock } from './pinned-block.js';
import { resolveSkills } from './resolve.js';

import { effectivePathRouted, type HostAdapters, type HostRuntimeData } from '../host.js';
import type { LaneHarness } from './hook-lane.js';
import type { CallerScope } from './lesson-policy.js';

export interface LaneWorkerData { stall?: string }
export interface LaneWorkerTurn {
  input: unknown;
  runtime: HostRuntimeData;
  catalogs: string[];
  deadlineMs: number;
  router: boolean;
  offline?: boolean;
  audience?: 'owner' | 'others';
  callerScope?: CallerScope;
  preloaded?: readonly string[];
  disabledClaudePlugins?: readonly string[];
  bookSurfacing?: BookSurfacingContext;
  applicabilityEnv?: ApplicabilityEnvSlice;
  allowOptInHint?: boolean;
  actorId?: string;
  disallowUnidentifiedConstraintLift?: boolean;
}
export interface LaneWorkerPins { pins: unknown; harness: LaneHarness; runtime: HostRuntimeData; disabledClaudePlugins?: readonly string[]; callerScope?: CallerScope }
export interface HookWorkerOptions { bookIndexSurfacing?: boolean }

export async function startHookWorker(adapters: HostAdapters = {}, opts: HookWorkerOptions = {}): Promise<void> {
  const { stall } = (workerData ?? {}) as LaneWorkerData;
  if (stall === 'load-error') throw new Error('forced worker load failure');
  if (stall === 'slow-start') await new Promise(r => setTimeout(r, 1500));
  if (stall === 'start-hang') await new Promise(() => setInterval(() => {}, 60_000));
  parentPort!.postMessage({ ready: true });
  const message = await new Promise<LaneWorkerTurn | LaneWorkerPins>(resolve => parentPort!.once('message', resolve));

  if (stall === 'block') { const end = Date.now() + 10_000; while (Date.now() < end) { /* forced synchronous stall */ } }
  if (stall === 'hang') await new Promise(() => setInterval(() => {}, 60_000));
  if (stall === 'exit') await new Promise(() => {});
  if (stall === 'late') {
    const dl = 'deadlineMs' in message && typeof message.deadlineMs === 'number' && Number.isFinite(message.deadlineMs)
      ? Math.ceil(message.deadlineMs) + 250
      : 750;
    await new Promise(r => setTimeout(r, Math.max(300, dl)));
  }

  try {
    if ('pins' in message) {
      parentPort!.postMessage({
        pinned: sessionStartPinnedBlock(
          message.runtime.paths.stateRoot,
          message.harness,
          parsePins(message.pins),
          message.runtime.paths.claudeUserSkillsDir,
          { pathRouted: effectivePathRouted(message.harness, message.runtime), ...(message.runtime.hostShadowedSkills?.length ? { hostShadowed: message.runtime.hostShadowedSkills } : {}), ...(message.disabledClaudePlugins !== undefined ? { disabledClaudePlugins: message.disabledClaudePlugins } : {}), ...(message.callerScope ? { callerScope: message.callerScope } : {}) },
        ).block,
      });
    } else {
      const turnT0 = performance.now();
      const r = await resolveSkills(message.input, {
        runtime: message.runtime,
        adapters,
        catalogs: message.catalogs,
        deadlineMs: message.deadlineMs,
        failOpen: true,
        router: message.offline ? false : message.router,
        ...(message.offline ? { offline: true } : {}),
        ...(message.audience ? { audience: message.audience } : {}),
        ...(message.callerScope ? { callerScope: message.callerScope } : {}),
        ...(message.preloaded?.length ? { preloaded: message.preloaded } : {}),
        ...(message.disabledClaudePlugins?.length ? { disabledClaudePlugins: message.disabledClaudePlugins } : {}),
        ...(message.applicabilityEnv ? { env: { ...process.env, ...message.applicabilityEnv } } : {}),
        ...(message.allowOptInHint !== undefined ? { allowOptInHint: message.allowOptInHint } : {}),
        ...(message.actorId ? { actorId: message.actorId } : {}),
        ...(message.disallowUnidentifiedConstraintLift ? { disallowUnidentifiedConstraintLift: true } : {}),
      });
      let output = r.output;
      let pending = r.pending ?? null;
      if (opts.bookIndexSurfacing !== false && message.bookSurfacing?.enabled) {
        const remainingMs = message.deadlineMs - (performance.now() - turnT0);
        if (remainingMs >= 5) {
          try {
            const turnInput = message.input as { message?: unknown; harness?: unknown; exclude?: unknown; min_match_strength?: unknown } | null;
            const prompt = typeof turnInput?.message === 'string' ? turnInput.message : '';
            const harness = (typeof turnInput?.harness === 'string' ? turnInput.harness : 'claude-code') as Harness;
            const pathRouted = effectivePathRouted(harness, message.runtime);
            const exclude = Array.isArray(turnInput?.exclude)
              ? turnInput.exclude.filter((x): x is string => typeof x === 'string')
              : undefined;
            const minMatchStrength: MatchStrength | undefined =
              typeof turnInput?.min_match_strength === 'string' &&
              (MATCH_STRENGTHS as readonly string[]).includes(turnInput.min_match_strength)
                ? (turnInput.min_match_strength as MatchStrength)
                : undefined;
            const augmented = applyBookIndexSurfacing(output, pending, {
              stateRoot: message.runtime.paths.stateRoot,
              runtime: message.runtime,
              prompt,
              harness,
              catalogs: message.catalogs,
              pathRouted,
              exclude,
              hidden: message.runtime.hiddenSkills,
              preloaded: message.preloaded,
              ...(message.disabledClaudePlugins?.length ? { disabledClaudePlugins: message.disabledClaudePlugins } : {}),
              ...(message.callerScope ? { callerScope: message.callerScope } : {}),
              minMatchStrength,
              deadlineMs: Math.max(1, remainingMs - 2),
              bookSurfacing: message.bookSurfacing,
            });
            output = augmented.output;
            pending = augmented.pending;
          } catch {
            // Fail-open: never drop normal skill-resolver output if book surfacing times out or errors
          }
        }
      }
      parentPort!.postMessage({ output, pending });
    }
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    parentPort!.postMessage({ error: { code: typeof code === 'string' ? code : 'skill_resolver_internal' } });
  }
}
