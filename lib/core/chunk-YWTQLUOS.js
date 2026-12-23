import {
  parsePins,
  sessionStartPinnedBlock
} from "./chunk-WYM55HAA.js";
import {
  applyBookIndexSurfacing
} from "./chunk-C4CES3KB.js";
import {
  resolveSkills
} from "./chunk-YMDVFP74.js";
import {
  MATCH_STRENGTHS
} from "./chunk-Z6PNBYRP.js";
import {
  effectivePathRouted
} from "./chunk-RMTLTUJJ.js";

// dist/resolver/hook-worker.js
import { parentPort, workerData } from "node:worker_threads";
async function startHookWorker(adapters = {}, opts = {}) {
  const { stall } = workerData ?? {};
  if (stall === "load-error")
    throw new Error("forced worker load failure");
  if (stall === "slow-start")
    await new Promise((r) => setTimeout(r, 1500));
  if (stall === "start-hang")
    await new Promise(() => setInterval(() => {
    }, 6e4));
  parentPort.postMessage({ ready: true });
  const message = await new Promise((resolve) => parentPort.once("message", resolve));
  if (stall === "block") {
    const end = Date.now() + 1e4;
    while (Date.now() < end) {
    }
  }
  if (stall === "hang")
    await new Promise(() => setInterval(() => {
    }, 6e4));
  if (stall === "exit")
    await new Promise(() => {
    });
  if (stall === "late") {
    const dl = "deadlineMs" in message && typeof message.deadlineMs === "number" && Number.isFinite(message.deadlineMs) ? Math.ceil(message.deadlineMs) + 250 : 750;
    await new Promise((r) => setTimeout(r, Math.max(300, dl)));
  }
  try {
    if ("pins" in message) {
      parentPort.postMessage({
        pinned: sessionStartPinnedBlock(message.runtime.paths.stateRoot, message.harness, parsePins(message.pins), message.runtime.paths.claudeUserSkillsDir, { pathRouted: effectivePathRouted(message.harness, message.runtime), ...message.runtime.hostShadowedSkills?.length ? { hostShadowed: message.runtime.hostShadowedSkills } : {}, ...message.disabledClaudePlugins !== void 0 ? { disabledClaudePlugins: message.disabledClaudePlugins } : {}, ...message.callerScope ? { callerScope: message.callerScope } : {} }).block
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
        ...message.offline ? { offline: true } : {},
        ...message.audience ? { audience: message.audience } : {},
        ...message.callerScope ? { callerScope: message.callerScope } : {},
        ...message.preloaded?.length ? { preloaded: message.preloaded } : {},
        ...message.disabledClaudePlugins?.length ? { disabledClaudePlugins: message.disabledClaudePlugins } : {},
        ...message.applicabilityEnv ? { env: { ...process.env, ...message.applicabilityEnv } } : {},
        ...message.allowOptInHint !== void 0 ? { allowOptInHint: message.allowOptInHint } : {},
        ...message.actorId ? { actorId: message.actorId } : {},
        ...message.disallowUnidentifiedConstraintLift ? { disallowUnidentifiedConstraintLift: true } : {}
      });
      let output = r.output;
      let pending = r.pending ?? null;
      if (opts.bookIndexSurfacing !== false && message.bookSurfacing?.enabled) {
        const remainingMs = message.deadlineMs - (performance.now() - turnT0);
        if (remainingMs >= 5) {
          try {
            const turnInput = message.input;
            const prompt = typeof turnInput?.message === "string" ? turnInput.message : "";
            const harness = typeof turnInput?.harness === "string" ? turnInput.harness : "claude-code";
            const pathRouted = effectivePathRouted(harness, message.runtime);
            const exclude = Array.isArray(turnInput?.exclude) ? turnInput.exclude.filter((x) => typeof x === "string") : void 0;
            const minMatchStrength = typeof turnInput?.min_match_strength === "string" && MATCH_STRENGTHS.includes(turnInput.min_match_strength) ? turnInput.min_match_strength : void 0;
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
              ...message.disabledClaudePlugins?.length ? { disabledClaudePlugins: message.disabledClaudePlugins } : {},
              ...message.callerScope ? { callerScope: message.callerScope } : {},
              minMatchStrength,
              deadlineMs: Math.max(1, remainingMs - 2),
              bookSurfacing: message.bookSurfacing
            });
            output = augmented.output;
            pending = augmented.pending;
          } catch {
          }
        }
      }
      parentPort.postMessage({ output, pending });
    }
  } catch (e) {
    const code = e.code;
    parentPort.postMessage({ error: { code: typeof code === "string" ? code : "skill_resolver_internal" } });
  }
}

export {
  startHookWorker
};
