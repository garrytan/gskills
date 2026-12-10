import {
  recordPathSkillActivation
} from "./chunk-7ZR6MKTR.js";
import {
  openCatalog
} from "./chunk-UMR4PAMD.js";
import {
  parsePins,
  sessionStartPinnedBlock
} from "./chunk-54EPMFH4.js";
import {
  applyBookIndexSurfacing
} from "./chunk-T6OVR4LT.js";
import {
  appendDailyLog
} from "./chunk-TLCK6ITJ.js";
import "./chunk-66R6EO7X.js";
import "./chunk-K7DL4EQ4.js";
import {
  commitSessionAsync
} from "./chunk-TGMAPMSJ.js";
import {
  MATCH_STRENGTHS
} from "./chunk-7SY3K5HC.js";
import "./chunk-Y456R6FY.js";
import "./chunk-JXEY6TBK.js";
import "./chunk-KK3WHJRD.js";
import {
  effectivePathRouted,
  logsDir
} from "./chunk-POWCST42.js";
import "./chunk-OK4363PQ.js";
import {
  noteSurfaced
} from "./chunk-U445T2AW.js";
import "./chunk-DJ35NZBS.js";

// dist/resolver/inproc-worker-host.js
import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
function handleKey(catalogs, runtime) {
  return JSON.stringify([catalogs, runtime.paths.stateRoot, runtime.paths.configFile, runtime.pathRouted ?? null, runtime.hiddenSkills ?? null]);
}
function startInprocWorker(adapters = {}) {
  const port = parentPort;
  if (!port)
    return;
  const init = workerData ?? {};
  const generation = typeof init.generation === "number" ? init.generation : 1;
  if (init.testStall === "load-error") {
    throw new Error("forced inproc worker load failure");
  }
  let currentRuntime = init.runtime;
  let currentCatalogs = Array.isArray(init.catalogs) ? [...init.catalogs] : [];
  const defaultHarness = init.harness ?? "openclaw";
  let currentKey = "";
  let handle = null;
  const sessionSeen = /* @__PURE__ */ new Set();
  const ensureHandle = (catalogs, runtime) => {
    const key = handleKey(catalogs, runtime);
    if (handle && key === currentKey)
      return handle;
    handle?.close();
    currentRuntime = runtime;
    currentCatalogs = [...catalogs];
    currentKey = key;
    handle = openCatalog(currentCatalogs, {
      runtime: currentRuntime,
      adapters,
      failOpen: true,
      offline: true,
      router: false
    });
    return handle;
  };
  let queue = Promise.resolve();
  const processRequest = async (req) => {
    const base = { generation, seq: req.seq, turnId: req.turnId };
    if (req.type === "close") {
      handle?.close();
      handle = null;
      port.postMessage({ ...base, ok: true, drained: true });
      return;
    }
    if (req.type === "retire") {
      handle?.close();
      handle = null;
      port.postMessage({ ...base, ok: true, drained: true });
      return;
    }
    if (req.type === "commit") {
      try {
        const rt = req.runtime ?? currentRuntime;
        const h = req.harness ?? defaultHarness;
        if (req.pending) {
          await commitSessionAsync(rt.paths.stateRoot, req.pending.key, req.pending.delta).catch(() => {
          });
        }
        if (req.surfacedNames?.length) {
          await noteSurfaced(rt.paths.stateRoot, req.surfacedNames, h).catch(() => {
          });
        }
        if (req.logRow) {
          const dir = logsDir(rt.paths.stateRoot);
          mkdirSync(dir, { recursive: true, mode: 448 });
          await appendDailyLog(dir, { prefix: h, ext: ".jsonl" }, JSON.stringify(req.logRow) + "\n").catch(() => {
          });
        }
        port.postMessage({ ...base, ok: true, committed: Boolean(req.pending || req.surfacedNames?.length) });
      } catch (err) {
        const code = typeof err?.code === "string" ? err.code : "skill_resolver_internal";
        const message = err instanceof Error ? err.message : String(err);
        port.postMessage({ ...base, ok: false, error: { code, message } });
      }
      return;
    }
    if (init.testStall === "crash") {
      process.exit(1);
    }
    if (init.testStall === "block") {
      const end = Date.now() + 1e4;
      while (Date.now() < end) {
      }
    }
    if (init.testStall === "hang") {
      await new Promise(() => {
      });
    }
    if (init.testStall === "late") {
      await new Promise((r) => setTimeout(r, init.testDelayMs ?? 120));
    }
    try {
      if (req.type === "pins") {
        const rt2 = req.runtime ?? currentRuntime;
        const h2 = req.harness ?? defaultHarness;
        const pinned = sessionStartPinnedBlock(rt2.paths.stateRoot, h2, parsePins(req.pins), rt2.paths.claudeUserSkillsDir, { pathRouted: effectivePathRouted(h2, rt2), ...currentCatalogs[0] ? { catalog: currentCatalogs[0] } : {} });
        port.postMessage({ ...base, ok: true, pinned });
        return;
      }
      if (req.type === "activate") {
        const rt2 = req.runtime ?? currentRuntime;
        const h2 = req.harness ?? defaultHarness;
        const cats2 = req.catalogs ?? currentCatalogs;
        const res = await recordPathSkillActivation(rt2.paths.stateRoot, h2, cats2, req.event, {
          authorizedIds: req.authorizedIds ? new Set(req.authorizedIds) : void 0,
          hiddenIds: req.hiddenIds ? new Set(req.hiddenIds) : rt2.hiddenSkills?.length ? new Set(rt2.hiddenSkills) : void 0,
          sessionSeen
        });
        port.postMessage({ ...base, ok: true, activated: res });
        return;
      }
      const rt = req.runtime ?? currentRuntime;
      const cats = req.catalogs ?? currentCatalogs;
      const h = ensureHandle(cats, rt);
      const t0 = performance.now();
      const r = await h.resolve(req.input, {
        deadlineMs: req.deadlineMs,
        failOpen: true,
        offline: true,
        router: false,
        ...req.shadow ? { shadow: true } : {},
        ...req.preloaded?.length ? { preloaded: req.preloaded } : {}
      });
      let output = r.output;
      let pending = req.shadow ? null : r.pending ?? null;
      if (req.bookSurfacing?.enabled) {
        const remainingMs = req.deadlineMs - (performance.now() - t0);
        if (remainingMs >= 5) {
          try {
            const turnInput = req.input;
            const prompt = typeof turnInput?.message === "string" ? turnInput.message : "";
            const harness = typeof turnInput?.harness === "string" ? turnInput.harness : defaultHarness;
            const pathRouted = effectivePathRouted(harness, rt);
            const exclude = Array.isArray(turnInput?.exclude) ? turnInput.exclude.filter((x) => typeof x === "string") : void 0;
            const minMatchStrength = typeof turnInput?.min_match_strength === "string" && MATCH_STRENGTHS.includes(turnInput.min_match_strength) ? turnInput.min_match_strength : void 0;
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
              bookSurfacing: req.bookSurfacing
            });
            output = augmented.output;
            pending = req.shadow ? null : augmented.pending;
          } catch {
          }
        }
      }
      const surfaced = !req.shadow && output.block && output.suggestions.length > 0 ? output.suggestions.flatMap((s) => [s.name, ...s.path ? [basename(dirname(s.path))] : []]) : void 0;
      void surfaced;
      port.postMessage({ ...base, ok: true, output, pending });
    } catch (err) {
      const code = typeof err?.code === "string" ? err.code : "skill_resolver_internal";
      const message = err instanceof Error ? err.message : String(err);
      port.postMessage({ ...base, ok: false, error: { code, message } });
    }
  };
  port.on("message", (req) => {
    queue = queue.then(() => processRequest(req)).catch(() => {
    });
  });
  port.postMessage({ ready: true, generation });
}

// dist/resolver/inproc-entry.js
startInprocWorker();
