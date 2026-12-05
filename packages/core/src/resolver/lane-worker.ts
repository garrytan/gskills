import { Worker } from 'node:worker_threads';

let started: Worker | null = null;
const readiness = new WeakMap<Worker, Promise<boolean>>();
const failed = new WeakSet<Worker>();

/** Start the worker (once per process). Null when it cannot start; the lane then reports skill_resolver_internal. */
export function startLaneWorker(workerEntryUrl: URL | string, env: NodeJS.ProcessEnv = process.env): Worker | null {
  if (started) return started;
  try {
    const worker = new Worker(workerEntryUrl, { workerData: { stall: env.GBRAIN_TEST_SKILL_LANE_STALL } });
    worker.unref();
    readiness.set(worker, new Promise<boolean>((resolve) => {
      const onMessage = (m: unknown) => { if ((m as { ready?: unknown } | null)?.ready === true) { worker.off('message', onMessage); resolve(true); } };
      worker.on('message', onMessage);
      const stopped = () => {
        if (started === worker) started = null;
        failed.add(worker);
        resolve(false);
      };
      worker.once('error', stopped);
      worker.once('exit', stopped);
    }));
    started = worker;
  } catch { started = null; }
  return started;
}

/** True once the started worker has failed or exited, which can happen before the lane is ready to listen. */
export const laneWorkerFailed = (worker: Worker): boolean => failed.has(worker);

/** Settles true once the started worker has loaded, false if it fails first or none was started. */
export const laneWorkerReady = (worker: Worker): Promise<boolean> => readiness.get(worker) ?? Promise.resolve(false);

export function takeLaneWorker(entry: URL | string, env: NodeJS.ProcessEnv): Worker | null {
  const worker = startLaneWorker(entry, env);
  started = null;
  return worker;
}
