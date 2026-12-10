import { mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { noteSurfaced } from '../dormancy.js';
import { recordPathSkillActivation, type PathActivationEvent } from '../hooks.js';
import { effectivePathRouted, type HostAdapters, type HostRuntimeData } from '../host.js';
import type { Harness } from './block.js';
import { applyBookIndexSurfacing, type BookSurfacingContext } from './book-index.js';
import { appendDailyLog } from './daily-log.js';
import { logsDir } from './paths.js';
import { openCatalog, type CatalogHandle } from './handle.js';
import { MATCH_STRENGTHS, type MatchStrength } from './limits.js';
import { parsePins, sessionStartPinnedBlock, type PinnedBlock } from './pinned-block.js';
import type { TurnOutput } from './resolve.js';
import { commitSessionAsync, type TurnDelta } from './session.js';

export interface InprocWorkerData {
  generation: number;
  runtime: HostRuntimeData;
  catalogs: string[];
  harness: Harness;
  testStall?: 'hang' | 'block' | 'crash' | 'load-error' | 'late';
  testDelayMs?: number;
}

export interface InprocPendingCommit {
  key: string;
  delta: TurnDelta;
}

export type InprocWorkerRequest =
  | {
      generation: number;
      seq: number;
      turnId: string;
      type: 'resolve';
      input: unknown;
      deadlineMs: number;
      shadow?: boolean;
      preloaded?: readonly string[];
      bookSurfacing?: BookSurfacingContext;
      catalogs?: string[];
      runtime?: HostRuntimeData;
    }
  | {
      generation: number;
      seq: number;
      turnId: string;
      type: 'commit';
      pending: InprocPendingCommit | null;
      surfacedNames?: string[];
      harness?: Harness;
      runtime?: HostRuntimeData;
      logRow?: Record<string, unknown>;
    }
  | {
      generation: number;
      seq: number;
      turnId: string;
      type: 'pins';
      pins: unknown;
      harness?: Harness;
      runtime?: HostRuntimeData;
    }
  | {
      generation: number;
      seq: number;
      turnId: string;
      type: 'activate';
      event: PathActivationEvent;
      catalogs?: string[];
      harness?: Harness;
      runtime?: HostRuntimeData;
      authorizedIds?: string[];
      hiddenIds?: string[];
    }
  | {
      generation: number;
      seq: number;
      turnId: string;
      type: 'retire';
    }
  | {
      generation: number;
      seq: number;
      turnId: string;
      type: 'close';
    };

export type InprocWorkerResponse =
  | {
      generation: number;
      seq: number;
      turnId: string;
      ok: true;
      output?: TurnOutput;
      pending?: InprocPendingCommit | null;
      committed?: boolean;
      pinned?: PinnedBlock;
      activated?: { activated: boolean; id: string | null };
      drained?: boolean;
    }
  | {
      generation: number;
      seq: number;
      turnId: string;
      ok: false;
      error: { code: string; message: string };
    };

function handleKey(catalogs: readonly string[], runtime: HostRuntimeData): string {
  return JSON.stringify([catalogs, runtime.paths.stateRoot, runtime.paths.configFile, runtime.pathRouted ?? null, runtime.hiddenSkills ?? null]);
}

export function startInprocWorker(adapters: HostAdapters = {}): void {
  const port = parentPort;
  if (!port) return;
  const init = (workerData ?? {}) as InprocWorkerData;
  const generation = typeof init.generation === 'number' ? init.generation : 1;
  if (init.testStall === 'load-error') {
    throw new Error('forced inproc worker load failure');
  }

  let currentRuntime: HostRuntimeData = init.runtime;
  let currentCatalogs: string[] = Array.isArray(init.catalogs) ? [...init.catalogs] : [];
  const defaultHarness: Harness = init.harness ?? 'openclaw';
  let currentKey = '';
  let handle: CatalogHandle | null = null;
  const sessionSeen = new Set<string>();

  const ensureHandle = (catalogs: readonly string[], runtime: HostRuntimeData): CatalogHandle => {
    const key = handleKey(catalogs, runtime);
    if (handle && key === currentKey) return handle;
    handle?.close();
    currentRuntime = runtime;
    currentCatalogs = [...catalogs];
    currentKey = key;
    handle = openCatalog(currentCatalogs, {
      runtime: currentRuntime,
      adapters,
      failOpen: true,
      offline: true,
      router: false,
    });
    return handle;
  };

  let queue: Promise<void> = Promise.resolve();

  const processRequest = async (req: InprocWorkerRequest): Promise<void> => {
    const base = { generation, seq: req.seq, turnId: req.turnId };

    if (req.type === 'close') {
      handle?.close();
      handle = null;
      port.postMessage({ ...base, ok: true, drained: true } satisfies InprocWorkerResponse);
      return;
    }

    if (req.type === 'retire') {
      handle?.close();
      handle = null;
      port.postMessage({ ...base, ok: true, drained: true } satisfies InprocWorkerResponse);
      return;
    }

    if (req.type === 'commit') {
      try {
        const rt = req.runtime ?? currentRuntime;
        const h = req.harness ?? defaultHarness;
        if (req.pending) {
          await commitSessionAsync(rt.paths.stateRoot, req.pending.key, req.pending.delta).catch(() => {});
        }
        if (req.surfacedNames?.length) {
          await noteSurfaced(rt.paths.stateRoot, req.surfacedNames, h).catch(() => {});
        }
        if (req.logRow) {
          const dir = logsDir(rt.paths.stateRoot);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          await appendDailyLog(dir, { prefix: h, ext: '.jsonl' }, JSON.stringify(req.logRow) + '\n').catch(() => {});
        }
        port.postMessage({ ...base, ok: true, committed: Boolean(req.pending || req.surfacedNames?.length) } satisfies InprocWorkerResponse);
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'skill_resolver_internal';
        const message = err instanceof Error ? err.message : String(err);
        port.postMessage({ ...base, ok: false, error: { code, message } } satisfies InprocWorkerResponse);
      }
      return;
    }

    if (init.testStall === 'crash') {
      process.exit(1);
    }
    if (init.testStall === 'block') {
      const end = Date.now() + 10_000;
      while (Date.now() < end) { /* forced synchronous stall */ }
    }
    if (init.testStall === 'hang') {
      await new Promise(() => { /* forced async hang */ });
    }
    if (init.testStall === 'late') {
      await new Promise((r) => setTimeout(r, init.testDelayMs ?? 120));
    }

    try {
      if (req.type === 'pins') {
        const rt = req.runtime ?? currentRuntime;
        const h = req.harness ?? defaultHarness;
        const pinned = sessionStartPinnedBlock(
          rt.paths.stateRoot,
          h,
          parsePins(req.pins),
          rt.paths.claudeUserSkillsDir,
          { pathRouted: effectivePathRouted(h, rt), ...(currentCatalogs[0] ? { catalog: currentCatalogs[0] } : {}) },
        );
        port.postMessage({ ...base, ok: true, pinned } satisfies InprocWorkerResponse);
        return;
      }

      if (req.type === 'activate') {
        const rt = req.runtime ?? currentRuntime;
        const h = req.harness ?? defaultHarness;
        const cats = req.catalogs ?? currentCatalogs;
        const res = await recordPathSkillActivation(rt.paths.stateRoot, h, cats, req.event, {
          authorizedIds: req.authorizedIds ? new Set(req.authorizedIds) : undefined,
          hiddenIds: req.hiddenIds ? new Set(req.hiddenIds) : (rt.hiddenSkills?.length ? new Set(rt.hiddenSkills) : undefined),
          sessionSeen,
        });
        port.postMessage({ ...base, ok: true, activated: res } satisfies InprocWorkerResponse);
        return;
      }

      // req.type === 'resolve' — resolves offline WITHOUT committing yet; host commits ONLY if reply lands active & on time
      const rt = req.runtime ?? currentRuntime;
      const cats = req.catalogs ?? currentCatalogs;
      const h = ensureHandle(cats, rt);
      const t0 = performance.now();
      const r = await h.resolve(req.input, {
        deadlineMs: req.deadlineMs,
        failOpen: true,
        offline: true,
        router: false,
        ...(req.shadow ? { shadow: true } : {}),
        ...(req.preloaded?.length ? { preloaded: req.preloaded } : {}),
      });
      let output = r.output;
      let pending = req.shadow ? null : (r.pending ?? null);

      if (req.bookSurfacing?.enabled) {
        const remainingMs = req.deadlineMs - (performance.now() - t0);
        if (remainingMs >= 5) {
          try {
            const turnInput = req.input as { message?: unknown; harness?: unknown; exclude?: unknown; min_match_strength?: unknown } | null;
            const prompt = typeof turnInput?.message === 'string' ? turnInput.message : '';
            const harness = (typeof turnInput?.harness === 'string' ? turnInput.harness : defaultHarness) as Harness;
            const pathRouted = effectivePathRouted(harness, rt);
            const exclude = Array.isArray(turnInput?.exclude)
              ? turnInput.exclude.filter((x): x is string => typeof x === 'string')
              : undefined;
            const minMatchStrength: MatchStrength | undefined =
              typeof turnInput?.min_match_strength === 'string' &&
              (MATCH_STRENGTHS as readonly string[]).includes(turnInput.min_match_strength)
                ? (turnInput.min_match_strength as MatchStrength)
                : undefined;
            const augmented = applyBookIndexSurfacing(output, pending, {
              stateRoot: rt.paths.stateRoot,
              runtime: rt,
              prompt,
              harness,
              catalogs: cats,
              pathRouted,
              exclude,
              hidden: rt.hiddenSkills,
              preloaded: req.preloaded,
              minMatchStrength,
              deadlineMs: Math.max(1, remainingMs - 2),
              bookSurfacing: req.bookSurfacing,
            });
            output = augmented.output;
            pending = req.shadow ? null : augmented.pending;
          } catch {
            // Fail-open on book index surfacing error
          }
        }
      }

      // Compute surfaced names inside response metadata if needed by host commit
      const surfaced = !req.shadow && output.block && output.suggestions.length > 0
        ? output.suggestions.flatMap((s) => [s.name, ...(s.path ? [basename(dirname(s.path))] : [])])
        : undefined;
      void surfaced;
      port.postMessage({ ...base, ok: true, output, pending } satisfies InprocWorkerResponse);
    } catch (err) {
      const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'skill_resolver_internal';
      const message = err instanceof Error ? err.message : String(err);
      port.postMessage({ ...base, ok: false, error: { code, message } } satisfies InprocWorkerResponse);
    }
  };

  port.on('message', (req: InprocWorkerRequest) => {
    queue = queue.then(() => processRequest(req)).catch(() => {});
  });

  port.postMessage({ ready: true, generation });
}
