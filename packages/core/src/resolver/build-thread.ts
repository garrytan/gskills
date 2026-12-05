import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { buildSkillIndex, type BuildInput, type BuildReceipt } from './build.js';
import { formatCliPrefix, ResolverError, type ResolverErrorCode, type ResolverFix } from './errors.js';
import type { HostAdapters, HostRuntimeData } from '../host.js';

export const BUILD_THREAD_MARKER = 'gbrain-skill-resolver-build-thread-v1';

export interface WorkerBuildJob { [BUILD_THREAD_MARKER]: true; input: BuildInput; runtime: HostRuntimeData }
type Failure = { resolver: true; code: ResolverErrorCode; message: string; fix: ResolverFix; context: Record<string, string | number | boolean> } | { resolver: false; name: string; message: string; code?: string };
type Reply = { receipt: BuildReceipt } | { failure: Failure };

function revive(f: Failure): Error {
  if (f.resolver) return new ResolverError(f.code, f.message, f.fix, f.context);
  return Object.assign(new Error(f.message), { name: f.name, ...(f.code ? { code: f.code } : {}) });
}

/** Build a catalog's index on a worker thread; same input, receipt and errors as buildSkillIndex. */
export function buildSkillIndexOffThread(input: BuildInput, opts: { runtime: HostRuntimeData; workerEntryUrl?: string | URL }): Promise<BuildReceipt> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    const job: WorkerBuildJob = { [BUILD_THREAD_MARKER]: true, input, runtime: opts.runtime };
    const worker = new Worker(opts.workerEntryUrl ?? new URL('./build-entry.js', import.meta.url), { workerData: job });
    worker.once('message', (m: Reply) => settle(() => ('receipt' in m ? resolve(m.receipt) : reject(revive(m.failure)))));
    worker.once('error', e => settle(() => reject(e)));
    worker.once('exit', () => settle(() => reject(new ResolverError('skill_resolver_internal', 'The skill index build thread exited without a result.', { suggestion: `Run the build again; if it repeats, run ${formatCliPrefix(opts.runtime.rebuildCommandPrefix)}skills index build in a shell to see the error.` }))));
  });
}

export function startBuildWorker(adapters: HostAdapters = {}): void {
  if (isMainThread || workerData?.[BUILD_THREAD_MARKER] !== true) return;
  const { input, runtime } = workerData as WorkerBuildJob;
  buildSkillIndex(input, { runtime, adapters }).then(
    receipt => parentPort!.postMessage({ receipt } satisfies Reply),
    (e: unknown) => {
      const failure: Failure = e instanceof ResolverError ? { resolver: true, code: e.code, message: e.message, fix: e.fix, context: e.context }
        : { resolver: false, name: (e as Error)?.name ?? 'Error', message: String((e as Error)?.message ?? e), ...(typeof (e as NodeJS.ErrnoException)?.code === 'string' ? { code: (e as NodeJS.ErrnoException).code } : {}) };
      parentPort!.postMessage({ failure } satisfies Reply);
    },
  );
}
