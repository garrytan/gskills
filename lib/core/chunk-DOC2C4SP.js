// dist/resolver/lane-worker.js
import { Worker } from "node:worker_threads";
var started = null;
var readiness = /* @__PURE__ */ new WeakMap();
var failed = /* @__PURE__ */ new WeakSet();
function startLaneWorker(workerEntryUrl, env = process.env) {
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
var laneWorkerFailed = (worker) => failed.has(worker);
var laneWorkerReady = (worker) => readiness.get(worker) ?? Promise.resolve(false);
function takeLaneWorker(entry, env) {
  const worker = startLaneWorker(entry, env);
  started = null;
  return worker;
}

export {
  startLaneWorker,
  laneWorkerFailed,
  laneWorkerReady,
  takeLaneWorker
};
