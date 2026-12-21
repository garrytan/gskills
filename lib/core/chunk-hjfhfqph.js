// packages/core/src/resolver/lane-worker.ts
import { Worker } from "node:worker_threads";
var started = null;
var readiness = new WeakMap;
var failed = new WeakSet;
function startLaneWorker2(workerEntryUrl, env = process.env) {
  if (started)
    return started;
  try {
    const worker = new Worker(workerEntryUrl, { workerData: { stall: env.GBRAIN_TEST_SKILL_LANE_STALL } });
    worker.unref();
    readiness.set(worker, new Promise((resolve) => {
      const onMessage = (m) => {
        if (m?.ready === true) {
          worker.off("message", onMessage);
          resolve(true);
        }
      };
      worker.on("message", onMessage);
      const stopped = () => {
        if (started === worker)
          started = null;
        failed.add(worker);
        resolve(false);
      };
      worker.once("error", stopped);
      worker.once("exit", stopped);
    }));
    started = worker;
  } catch {
    started = null;
  }
  return started;
}
var laneWorkerFailed2 = (worker) => failed.has(worker);
var laneWorkerReady2 = (worker) => readiness.get(worker) ?? Promise.resolve(false);
function takeLaneWorker2(entry, env) {
  const worker = startLaneWorker2(entry, env);
  started = null;
  return worker;
}

export { startLaneWorker2, laneWorkerFailed2, laneWorkerReady2, takeLaneWorker2 };
