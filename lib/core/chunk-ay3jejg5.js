import {
  ResolverError2,
  formatCliPrefix
} from "./chunk-zhmy5kbk.js";
import {
  buildSkillIndex2
} from "./chunk-7bkehbj1.js";

// packages/core/src/resolver/build-thread.ts
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
var BUILD_THREAD_MARKER = "gbrain-skill-resolver-build-thread-v1";
function revive(f) {
  if (f.resolver)
    return new ResolverError2(f.code, f.message, f.fix, f.context);
  return Object.assign(new Error(f.message), { name: f.name, ...f.code ? { code: f.code } : {} });
}
function buildSkillIndexOffThread2(input, opts) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn) => {
      if (!settled) {
        settled = true;
        fn();
      }
    };
    const job = { [BUILD_THREAD_MARKER]: true, input, runtime: opts.runtime };
    const worker = new Worker(opts.workerEntryUrl ?? new URL("./build-entry.js", import.meta.url), { workerData: job });
    worker.once("message", (m) => settle(() => ("receipt" in m) ? resolve(m.receipt) : reject(revive(m.failure))));
    worker.once("error", (e) => settle(() => reject(e)));
    worker.once("exit", () => settle(() => reject(new ResolverError2("skill_resolver_internal", "The skill index build thread exited without a result.", { suggestion: `Run the build again; if it repeats, run ${formatCliPrefix(opts.runtime.rebuildCommandPrefix)}skills index build in a shell to see the error.` }))));
  });
}
function startBuildWorker2(adapters = {}) {
  if (isMainThread || workerData?.[BUILD_THREAD_MARKER] !== true)
    return;
  const { input, runtime } = workerData;
  buildSkillIndex2(input, { runtime, adapters }).then((receipt) => parentPort.postMessage({ receipt }), (e) => {
    const failure = e instanceof ResolverError2 ? { resolver: true, code: e.code, message: e.message, fix: e.fix, context: e.context } : { resolver: false, name: e?.name ?? "Error", message: String(e?.message ?? e), ...typeof e?.code === "string" ? { code: e.code } : {} };
    parentPort.postMessage({ failure });
  });
}

export { buildSkillIndexOffThread2, startBuildWorker2 };
