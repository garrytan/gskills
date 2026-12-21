import {
  LANE_PAYLOAD_CHARS_DEFAULT2,
  LANE_PAYLOAD_CHARS_MIN2,
  LANE_PAYLOAD_CHARS_MAX2,
  readJsonFile,
  scanRouterCarriers2,
  skillResolverOwner2,
  readLaneSettings2
} from "./chunk-gv5gxgdc.js";
import"./chunk-cvkbjw2x.js";
import {
  effectivePathRouted2,
  CLAUDE_PLUGINS_CATALOG2,
  assertCatalogName2,
  catalogFile2,
  logsDir2
} from "./chunk-0sj8zxyt.js";
import {
  releaseLease,
  WARM_DEADLINE_MS,
  warmDeadlineMs,
  routerSettings,
  laneTurnSettings,
  laneSessionStart,
  laneOwnerSenders,
  routerTimeoutMs2,
  RECEIPT_CAP_BYTES,
  isValidReceiptShape,
  extractRebuildSubcommand,
  resolveCallerScopeForWorkspace2,
  readDisabledClaudePlugins2
} from "./chunk-v2mqgjr7.js";
import {
  LANE_LOG,
  appendDailyLog,
  appendDailyLogSync,
  pickApplicabilityEnv2,
  recordMandatoryCheckTelemetry2,
  lookupTrustedMandatoryCheck2
} from "./chunk-v5taz6f3.js";
import"./chunk-zhmy5kbk.js";
import"./chunk-6pp31jxd.js";
import {
  VECTOR_WAIT_MS
} from "./chunk-hgwqm0k5.js";
import {
  noteSurfaced2
} from "./chunk-7v9289hb.js";
import {
  HOOK_FIELD_CAP2,
  readHookFields2
} from "./chunk-wdamx6mb.js";
import {
  TOKENIZER_ID,
  RANKER_ID2,
  RANKER_VERSION2,
  SUPPORTED_READ_RANKER_VERSIONS2,
  LANE_GC_FILES,
  sessionKey2,
  historyShrank,
  commitSessionAsync2,
  sessionGcSettled,
  HERMES_PIN_EPOCH_MAX2,
  shouldDeliverHermesPins2
} from "./chunk-kz5maet3.js";
import {
  startLaneWorker2,
  laneWorkerFailed2,
  laneWorkerReady2,
  takeLaneWorker2
} from "./chunk-hjfhfqph.js";
import"./chunk-t8h0v4cj.js";
import"./chunk-hsjt24k9.js";
import {
  computeBookStoreId2,
  resolveActiveBookStoreId2,
  readBookSurfacingGate2,
  readMergedBookIndex2,
  matchBookIndex2,
  applyBookIndexSurfacing2
} from "./chunk-p4h3nrx8.js";

// packages/core/src/resolver/hook-lane.ts
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync } from "node:fs";
import { mkdir, readFile, realpath, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
var LANE_DEADLINE_MS = 500;
var LANE_ROUTER_MARGIN_MS = 150;
var LANE_WORKER_START_MS = 1000;
var LANE_STDIN_CAP_BYTES = 256 * 1024;
var HERMES_HOOK_FIELDS = {
  strings: ["session_id", "cwd", "profile", "extra.user_message", "extra.sender_id", "extra.parent_session_id", "extra.platform", "extra.kanban_task_id", "extra.status"],
  counts: ["extra.conversation_history"],
  flags: ["extra.is_first_turn"]
};
function decodeLaneOutput(harness, line) {
  try {
    const doc = JSON.parse(line);
    if (!doc || typeof doc !== "object")
      return "";
    if (harness === "hermes")
      return typeof doc.context === "string" ? doc.context : "";
    const hs = doc.hookSpecificOutput;
    return typeof hs?.additionalContext === "string" ? hs.additionalContext : "";
  } catch {
    return "";
  }
}
var REBUILD_RETRY_COOLDOWN_MS = 60000;
var MAX_REBUILD_ATTEMPTS = 3;
var SPAWN_INTERVAL_MS = REBUILD_RETRY_COOLDOWN_MS;
var SPAWN_LOCK_STALE_MS = 5000;
var COMMIT_RESERVE_MS = 10;
var GC_RESERVE_MS = 5;
var SESSION_START_SOURCES = ["startup", "resume", "clear", "compact"];
var userCatalogName = (harness) => `${harness}-user`;
var projectCatalogPrefix = (harness) => `${harness}-project-`;
async function appendLaneLog(home, line) {
  try {
    const dir = logsDir2(home);
    await mkdir(dir, { recursive: true, mode: 448 });
    await appendDailyLog(dir, LANE_LOG, `${JSON.stringify(line)}
`);
  } catch {}
}
async function readStdinBounded(stream, cap) {
  if (stream.isTTY)
    return null;
  const chunks = [];
  let n = 0;
  for await (const c of stream) {
    const b = typeof c === "string" ? Buffer.from(c) : c;
    n += b.length;
    if (n > cap)
      return null;
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8");
}
var HOOK_SPECIFIC_IO = {
  read: async (stdin) => {
    let j;
    try {
      j = JSON.parse(await readStdinBounded(stdin ?? process.stdin, LANE_STDIN_CAP_BYTES) ?? "");
    } catch {
      return null;
    }
    if (!j || typeof j !== "object")
      return null;
    const o = j;
    return { prompt: typeof o.prompt === "string" ? o.prompt : "", sessionId: o.session_id, cwd: o.cwd, source: o.source };
  },
  render: (block, event = "UserPromptSubmit") => JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: block } })
};
var LANE_IO = {
  "claude-code": HOOK_SPECIFIC_IO,
  codex: HOOK_SPECIFIC_IO,
  gemini: {
    read: HOOK_SPECIFIC_IO.read,
    render: (block, event = "UserPromptSubmit") => JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event === "SessionStart" ? "SessionStart" : "BeforeAgent",
        additionalContext: block
      }
    })
  },
  muse: HOOK_SPECIFIC_IO,
  hermes: {
    read: async (stdin) => {
      const source = stdin ?? process.stdin;
      const f = await readHookFields2(source, HERMES_HOOK_FIELDS, HOOK_FIELD_CAP2);
      return f && {
        prompt: f.strings["extra.user_message"] ?? "",
        sessionId: f.strings.session_id,
        cwd: f.strings.cwd,
        history: f.counts["extra.conversation_history"],
        firstTurn: f.flags["extra.is_first_turn"],
        senderId: f.strings["extra.sender_id"] ?? "",
        profile: f.strings.profile,
        parentSessionId: f.strings["extra.parent_session_id"],
        platform: f.strings["extra.platform"],
        kanbanTaskId: f.strings["extra.kanban_task_id"],
        status: f.strings["extra.status"]
      };
    },
    render: (block) => JSON.stringify({ context: block })
  }
};
async function scheduleBuild(home, catalog, args, spawnFn, opts = {}) {
  const safeName = assertCatalogName2(catalog);
  const dir = logsDir2(home);
  const stamp = join(dir, `spawn-${safeName}.stamp`);
  const lock = join(dir, `spawn-${safeName}.lock`);
  const cooldownMs = opts.cooldownMs ?? SPAWN_INTERVAL_MS;
  const maxAttempts = opts.maxAttempts ?? MAX_REBUILD_ATTEMPTS;
  const generation = opts.generation ?? "";
  try {
    await mkdir(dir, { recursive: true, mode: 448 });
  } catch {
    return false;
  }
  const lockToken = `${process.pid}:${randomBytes(8).toString("hex")}`;
  let locked = false;
  for (let pass = 0;pass < 2 && !locked; pass++) {
    try {
      await writeFile(lock, lockToken, { flag: "wx", mode: 384 });
      locked = true;
    } catch (e) {
      if (e?.code !== "EEXIST")
        return false;
      try {
        const st = await stat(lock);
        if (Date.now() - st.mtimeMs < SPAWN_LOCK_STALE_MS)
          return false;
        const stolen = `${lock}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
        try {
          await rename(lock, stolen);
          await unlink(stolen).catch(() => {});
        } catch {}
      } catch {}
    }
  }
  if (!locked)
    return false;
  let shouldSpawn = false;
  try {
    let prevGen = "";
    let prevAttempts = 0;
    let stampMtime = null;
    try {
      const st = await stat(stamp);
      stampMtime = st.mtimeMs;
      const raw = (await readFile(stamp, "utf8")).trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.generation === "string")
          prevGen = parsed.generation;
        if (typeof parsed.attempts === "number" && Number.isInteger(parsed.attempts) && parsed.attempts >= 0)
          prevAttempts = parsed.attempts;
      }
    } catch {}
    const ageMs = stampMtime !== null ? Date.now() - stampMtime : Infinity;
    const sameGen = prevGen === generation;
    if (sameGen && prevAttempts >= maxAttempts)
      return false;
    if (stampMtime !== null && ageMs < cooldownMs)
      return false;
    const nextAttempts = sameGen ? prevAttempts + 1 : 1;
    const tmp = join(dir, `spawn-${safeName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(tmp, JSON.stringify({ generation, attempts: nextAttempts }), { mode: 384 });
    await rename(tmp, stamp);
    shouldSpawn = true;
  } catch {
    return false;
  } finally {
    try {
      if (await readFile(lock, "utf8") === lockToken)
        await unlink(lock);
    } catch {}
  }
  if (shouldSpawn)
    spawnFn(args);
  return shouldSpawn;
}
async function resetFallbackRebuildBudgets(home, catalogs) {
  const dir = logsDir2(home);
  for (const catalog of catalogs) {
    let safeName;
    try {
      safeName = assertCatalogName2(catalog);
    } catch {
      continue;
    }
    const stamp = join(dir, `spawn-${safeName}.stamp`);
    const lock = join(dir, `spawn-${safeName}.lock`);
    let raw;
    try {
      raw = (await readFile(stamp, "utf8")).trim();
    } catch {
      continue;
    }
    if (!raw)
      continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof parsed.generation !== "string" || !parsed.generation.endsWith(":fallback"))
      continue;
    const lockToken = `${process.pid}:${randomBytes(8).toString("hex")}`;
    try {
      await writeFile(lock, lockToken, { flag: "wx", mode: 384 });
    } catch {
      continue;
    }
    try {
      const st = await stat(stamp);
      const curRaw = (await readFile(stamp, "utf8")).trim();
      const cur = JSON.parse(curRaw);
      if (typeof cur.generation === "string" && cur.generation.endsWith(":fallback")) {
        const tmp = join(dir, `spawn-${safeName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
        await writeFile(tmp, JSON.stringify({ generation: "recovered", attempts: 0 }), { mode: 384 });
        await utimes(tmp, st.atime, st.mtime);
        await rename(tmp, stamp);
      }
    } catch {} finally {
      try {
        if (await readFile(lock, "utf8") === lockToken)
          await unlink(lock);
      } catch {}
    }
  }
}
var writeStdout = (s) => new Promise((resolve, reject) => {
  process.stdout.write(s, (e) => e ? reject(e) : resolve());
});
async function runSkillResolverLane(event, harness, io) {
  const t0 = performance.now();
  if (event !== "user-prompt" && (event !== "session-start" || harness === "hermes"))
    return 0;
  const env = io.env ?? process.env;
  const home = io.runtime.paths.stateRoot;
  if ((env.GSKILLS_RESOLVER ?? "").trim().toLowerCase() === "off") {
    await appendLaneLog(home, { at: new Date().toISOString(), harness, event, outcome: "disabled_by_env", ms: Math.round((performance.now() - t0) * 10) / 10 });
    return 0;
  }
  let deadlineMs = io.deadlineMs ?? (Number(env.GBRAIN_TEST_SKILL_LANE_DEADLINE_MS) || LANE_DEADLINE_MS);
  const startMs = io.workerStartMs ?? (Number(env.GBRAIN_TEST_SKILL_LANE_START_MS) || LANE_WORKER_START_MS);
  const elapsed = () => performance.now() - t0;
  const ctl = {
    expired: false,
    worker: null,
    logged: false,
    commit: {},
    inputRead: () => {},
    extend: (extra) => {
      if (ctl.expired)
        return;
      deadlineMs += extra;
      if (ctl.turnStart !== undefined)
        arm(Math.max(0, turnLeft()));
    }
  };
  const inputRead = new Promise((resolve) => {
    ctl.inputRead = resolve;
  });
  ctl.worker = takeLaneWorker2(io.workerEntryUrl ?? new URL("./hook-entry.js", import.meta.url), env);
  const turnLeft = () => deadlineMs - (ctl.turnStart === undefined ? 0 : elapsed() - ctl.turnStart);
  const tenths = (ms) => Math.round(ms * 10) / 10;
  const line = (t) => ({ at: new Date().toISOString(), harness, event, outcome: t.outcome, ...t.code ? { code: t.code } : {}, ms: tenths(elapsed()), ...t.outcome === "timeout" ? { deadline_ms: deadlineMs } : {}, ...ctl.workerMs !== undefined ? { worker_ms: tenths(ctl.workerMs) } : {}, ...t.catalogs ? { catalogs: t.catalogs } : {}, ...t.dropped_chars ? { dropped_chars: t.dropped_chars } : {}, ...t.router ? { router: t.router } : {}, ...t.vectors ? { vectors: t.vectors } : {} });
  const log = (t) => appendLaneLog(home, line(t));
  const exit = io.exit ?? ((c) => process.exit(c));
  let timer;
  let fired = false;
  let arm = () => {};
  const deadline = new Promise((resolve) => {
    arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fired = true;
        resolve("deadline");
      }, ms);
    };
    if (!ctl.worker) {
      ctl.turnStart = 0;
      arm(deadlineMs);
      return;
    }
    arm(startMs);
    const loaded = laneWorkerReady2(ctl.worker).then((ok) => {
      if (ok && !fired && elapsed() < startMs)
        ctl.workerMs = elapsed();
    });
    Promise.all([loaded, inputRead]).then(() => {
      if (fired || elapsed() >= startMs)
        return;
      ctl.turnStart = elapsed();
      arm(deadlineMs);
    });
    if (env.GBRAIN_TEST_SKILL_LANE_STALL === "start-race") {
      const end = performance.now() + startMs + 300;
      while (performance.now() < end) {}
    }
  });
  const work = laneTurn(event, harness, home, env, io, ctl, turnLeft).catch(() => ({ outcome: "error", code: "skill_resolver_internal" }));
  const result = await Promise.race([work, deadline]);
  if (result === "deadline") {
    ctl.expired = true;
    ctl.worker?.terminate();
    const { tmp, lease } = ctl.commit;
    if (tmp)
      try {
        unlinkSync(tmp);
      } catch {}
    if (lease)
      releaseLease(lease);
    if (ctl.logged)
      try {
        mkdirSync(logsDir2(home), { recursive: true, mode: 448 });
        appendDailyLogSync(logsDir2(home), LANE_LOG, `${JSON.stringify(line({ outcome: "timeout", code: "skill_resolve_timeout" }))}
`);
      } catch {}
    exit(0);
    return 0;
  }
  ctl.worker?.terminate();
  if (result.outcome !== "off" && result.outcome !== "yield")
    await log(result);
  const gcDone = env.GBRAIN_TEST_SKILL_LANE_STALL === "gc" ? new Promise(() => {}) : sessionGcSettled();
  if (await Promise.race([gcDone, deadline]) === "deadline")
    exit(0);
  clearTimeout(timer);
  return 0;
}
async function laneTurn(event, harness, home, env, io, ctl, turnLeft) {
  const spawnRebuild = (args) => io.adapters?.spawn?.spawnDetached([...io.runtime.rebuildCommandPrefix, ...args], { detached: true, timeout: 120000, env });
  const settings = await readLaneSettings2(io.runtime.paths.configFile, env);
  if (settings.state === "absent")
    return { outcome: "off" };
  if (settings.state === "unreadable") {
    ctl.logged = true;
    return { outcome: "error", code: "skill_resolver_config_unreadable" };
  }
  if (!settings.enabled || !settings.harnesses.includes(harness))
    return { outcome: "off" };
  ctl.logged = true;
  if (settings.state === "invalid")
    return { outcome: "error", code: "skill_resolver_config_invalid" };
  let turnSettings;
  try {
    turnSettings = laneTurnSettings(settings.section, harness);
  } catch {
    return { outcome: "error", code: "skill_resolver_config_invalid" };
  }
  const hookEvent = io.event ?? await LANE_IO[harness].read(io.stdin);
  ctl.inputRead();
  if (!hookEvent)
    return { outcome: "error", code: "skill_resolve_no_input" };
  const cwd = io.cwd ?? env.GBRAIN_HOOK_CWD ?? (typeof hookEvent.cwd === "string" ? hookEvent.cwd : process.cwd());
  const election = await scanRouterCarriers2(harness, event, cwd, io.runtime, io.adapters, env);
  if (election.shouldYield)
    return { outcome: "yield" };
  const sessionId = typeof hookEvent.sessionId === "string" && /^[\x21-\x7e]{1,256}$/.test(hookEvent.sessionId) ? hookEvent.sessionId : undefined;
  if (event === "session-start") {
    if (harness === "hermes")
      return { outcome: "off" };
    const reset = hookEvent.source === "compact" && !!sessionId;
    if (reset)
      await Promise.all(["on", "shadow"].map((scope) => unlink(join(home, "skill-index", "sessions", `${sessionKey2(scope, harness, sessionId)}.json`)).catch(() => {})));
    if (!SESSION_START_SOURCES.includes(hookEvent.source))
      return { outcome: reset ? "reset" : "off" };
    await io.adapters?.onSessionStartRefresh?.(harness, home);
    const claudePathRouted = harness === "claude-code" && effectivePathRouted2(harness, io.runtime);
    const sessionCatalogs = harness === "claude-code" && !claudePathRouted ? [userCatalogName(harness), CLAUDE_PLUGINS_CATALOG2] : [userCatalogName(harness)];
    if (settings.autoRebuild && io.adapters?.spawn)
      await scheduleStaleRebuilds(io.runtime, home, sessionCatalogs, spawnRebuild, { checkIncompatibleReceipt: true });
    const pins = settings.section.pins?.[userCatalogName(harness)];
    let pinned = "";
    if (Array.isArray(pins) && pins.length > 0) {
      const worker = ctl.worker;
      if (!worker || laneWorkerFailed2(worker))
        return { outcome: "error", code: "skill_resolver_internal" };
      const disabledClaudePlugins = harness === "claude-code" && !claudePathRouted ? readDisabledClaudePlugins2(env.CLAUDE_PROJECT_DIR || cwd, {
        claudeDir: dirname(io.runtime.paths.claudeUserSkillsDir),
        userHome: env.HOME || env.USERPROFILE || homedir(),
        managedSettingsPath: env.CLAUDE_MANAGED_SETTINGS_PATH === "" ? null : env.CLAUDE_MANAGED_SETTINGS_PATH
      }) : undefined;
      const pinCallerScope = io.callerScope ?? resolveCallerScopeForWorkspace2(home, cwd, { env }).scope;
      const posted = await askWorker(worker, { pins, harness, runtime: io.runtime, ...disabledClaudePlugins !== undefined ? { disabledClaudePlugins } : {}, callerScope: pinCallerScope });
      if (posted.error || posted.pinned === undefined)
        return { outcome: "error", code: posted.error?.code ?? "skill_resolver_internal" };
      pinned = posted.pinned;
    }
    const block = [pinned, laneSessionStart(settings.section, harness)].filter(Boolean).join(`

`);
    if (!block)
      return { outcome: reset ? "reset" : "off" };
    if (ctl.expired)
      return { outcome: "timeout", code: "skill_resolve_timeout" };
    const payload = LANE_IO[harness].render(block, "SessionStart");
    if (payload.length > LANE_PAYLOAD_CHARS_MAX2)
      return { outcome: "payload_dropped", dropped_chars: payload.length };
    await (io.write ?? writeStdout)(`${payload}
`);
    return { outcome: "delivered" };
  }
  const owners = laneOwnerSenders(settings.section, harness);
  if (owners && !owners.includes(hookEvent.senderId ?? ""))
    return { outcome: "skipped_sender" };
  const reset = harness === "hermes" && !!sessionId && (hookEvent.firstTurn === true || await historyShrank(home, sessionKey2("on", harness, sessionId), hookEvent.history));
  const prompt = hookEvent.prompt;
  if (!prompt.trim() || /^\s*<(task-notification|teammate-message)[\s>]/.test(prompt))
    return { outcome: "empty" };
  const spawnFn = spawnRebuild;
  const claudePathRouted = harness === "claude-code" && effectivePathRouted2(harness, io.runtime);
  const [userSkills, pluginsSkills, project] = await Promise.all([
    builtSkills(home, userCatalogName(harness)),
    harness === "claude-code" && !claudePathRouted ? builtSkills(home, CLAUDE_PLUGINS_CATALOG2) : null,
    harness === "claude-code" || harness === "codex" ? projectCatalog(harness, harness === "claude-code" ? env.CLAUDE_PROJECT_DIR || cwd : cwd, home, env.HOME || env.USERPROFILE || homedir()) : null
  ]);
  const catalogs = [...userSkills !== null ? [userCatalogName(harness)] : [], ...pluginsSkills !== null ? [CLAUDE_PLUGINS_CATALOG2] : []];
  const allowProjectBuild = io.runtime.supportsProjectCatalogBuild ?? io.runtime.hostId !== "gskills";
  if (project && project.skills !== null)
    catalogs.push(project.name);
  else if (project && allowProjectBuild && settings.autoRebuild && io.adapters?.spawn)
    await scheduleBuild(home, project.name, ["skills", "index", "build", "--catalog", project.name, ...project.dirs.flatMap((d) => ["--dir", d]), "--scope", "project", "--harness", harness], spawnFn, { generation: "initial" });
  if (catalogs.length === 0)
    return { outcome: "no_catalog" };
  const skills = (userSkills ?? 0) + (pluginsSkills ?? 0) + (project?.skills ?? 0);
  const largeCatalogExtraMs = warmDeadlineMs(skills) - WARM_DEADLINE_MS;
  if (largeCatalogExtraMs > 0)
    ctl.extend(largeCatalogExtraMs);
  const offline = io.offline ?? (harness === "gemini" || harness === "muse");
  const router = !offline && (harness === "claude-code" || harness === "codex") && settings.section.router === true;
  if (router)
    ctl.extend(routerTimeoutMs2(harness, routerSettings(settings.section)) + LANE_ROUTER_MARGIN_MS);
  else if (!offline && (harness === "claude-code" || harness === "codex") && (await Promise.all(catalogs.map((c) => stat(catalogFile2(home, c, "vectors.bin")).then(() => true, () => false)))).some(Boolean))
    ctl.extend(VECTOR_WAIT_MS + LANE_ROUTER_MARGIN_MS);
  let bookSurfacing = null;
  try {
    bookSurfacing = readBookSurfacingGate2(home, settings.section, harness, hookEvent, owners, {
      audience: io.audience,
      hiddenSkills: io.runtime.hiddenSkills,
      hostShadowedSkills: io.runtime.hostShadowedSkills,
      exclude: turnSettings.exclude,
      cwd,
      env
    });
  } catch {
    bookSurfacing = null;
  }
  const disabledClaudePlugins = harness === "claude-code" && catalogs.includes(CLAUDE_PLUGINS_CATALOG2) ? readDisabledClaudePlugins2(env.CLAUDE_PROJECT_DIR || cwd, {
    claudeDir: dirname(io.runtime.paths.claudeUserSkillsDir),
    userHome: env.HOME || env.USERPROFILE || homedir(),
    managedSettingsPath: env.CLAUDE_MANAGED_SETTINGS_PATH === "" ? null : env.CLAUDE_MANAGED_SETTINGS_PATH
  }) : [];
  const worker = ctl.worker;
  if (!worker || laneWorkerFailed2(worker))
    return { outcome: "error", code: "skill_resolver_internal", catalogs };
  const turnCallerScope = io.callerScope ?? resolveCallerScopeForWorkspace2(home, cwd, { env }).scope;
  const applicabilityEnv = pickApplicabilityEnv2(env);
  let allowOptInHint;
  if (io.allowOptInHint !== undefined) {
    allowOptInHint = io.allowOptInHint;
  } else if (io.audience === "others") {
    allowOptInHint = false;
  } else if (harness === "hermes") {
    const he = hookEvent;
    const delegated = Boolean(he.parentSessionId && he.parentSessionId.trim() || he.kanbanTaskId && he.kanbanTaskId.trim());
    if (delegated) {
      allowOptInHint = false;
    } else if (owners && owners.length > 0) {
      allowOptInHint = owners.includes(hookEvent.senderId ?? "");
    } else if (io.audience === "owner") {
      allowOptInHint = true;
    } else {
      allowOptInHint = false;
    }
  } else {
    allowOptInHint = true;
  }
  const turnActorId = typeof io.actorId === "string" && io.actorId.trim() ? io.actorId.trim() : typeof hookEvent.senderId === "string" && hookEvent.senderId.trim() ? hookEvent.senderId.trim() : undefined;
  const posted = await askWorker(worker, { input: { message: prompt, harness, ...turnSettings, ...sessionId ? { session_id: sessionId } : {}, ...reset ? { reset_session: true } : {} }, runtime: io.runtime, catalogs, deadlineMs: Math.max(1, turnLeft() - COMMIT_RESERVE_MS), router, ...offline ? { offline: true } : {}, ...io.audience ? { audience: io.audience } : {}, ...turnActorId ? { actorId: turnActorId } : {}, callerScope: turnCallerScope, ...turnSettings.exclude?.length ? { preloaded: turnSettings.exclude } : {}, ...disabledClaudePlugins.length ? { disabledClaudePlugins } : {}, ...bookSurfacing?.enabled ? { bookSurfacing } : {}, ...applicabilityEnv ? { applicabilityEnv } : {}, allowOptInHint });
  if (posted.error || !posted.output)
    return { outcome: "error", code: posted.error?.code ?? "skill_resolver_internal", catalogs };
  const out = posted.output;
  if ((out.meta.index_stale || out.error?.code === "skill_index_incompatible") && settings.autoRebuild && io.adapters?.spawn) {
    const incompat = out.error?.code === "skill_index_incompatible";
    const targetCatalogs = incompat && out.catalog && catalogs.includes(out.catalog) ? [out.catalog] : catalogs;
    await scheduleStaleRebuilds(io.runtime, home, targetCatalogs, spawnFn, incompat ? { checkIncompatibleReceipt: true, fallbackAllIfNoneIncompatible: true } : {});
  }
  const routerLog = out.router ? { by: out.router.answered_by, ...out.router.fallback ? { code: out.router.fallback.code } : {}, ms: out.router.ms } : undefined;
  const vectors = out.vectors ? { used: out.vectors.used, ...out.vectors.fallback ? { code: out.vectors.fallback.code } : {}, ms: out.vectors.ms } : undefined;
  if (out.error)
    return { outcome: "error", code: out.error.code, catalogs, router: routerLog, vectors };
  if (ctl.expired)
    return { outcome: "timeout", code: "skill_resolve_timeout", catalogs, router: routerLog, vectors };
  if (!out.block && out.compose?.error) {
    return {
      outcome: out.compose.error.code === "compose_deadline" ? "timeout" : "error",
      code: out.compose.error.code,
      catalogs,
      router: routerLog,
      vectors
    };
  }
  const outcome = out.block ? "delivered" : out.budget_exhausted ? "budget_exhausted" : out.no_skill ? "no_skill" : "empty";
  if (out.block) {
    const payload = LANE_IO[harness].render(out.block);
    if (payload.length > settings.payloadChars)
      return { outcome: "payload_dropped", catalogs, dropped_chars: payload.length, router: routerLog, vectors };
    await (io.write ?? writeStdout)(`${payload}
`);
  }
  const stall = env.GBRAIN_TEST_SKILL_LANE_STALL;
  if (stall === "commit-held" || stall === "commit-written")
    ctl.commit.at = (stage) => `commit-${stage}` === stall ? new Promise(() => {}) : Promise.resolve();
  if (posted.pending && !ctl.expired) {
    const gc = { files: LANE_GC_FILES, until: performance.now() + turnLeft() - GC_RESERVE_MS };
    await commitSessionAsync2(home, posted.pending.key, { ...posted.pending.delta, ...hookEvent.history !== undefined ? { history: hookEvent.history } : {} }, ctl.commit, gc);
  }
  if (!ctl.expired)
    await resetFallbackRebuildBudgets(home, catalogs).catch(() => {});
  if (out.block && !ctl.expired) {
    await (io.adapters?.dormancy?.noteSurfaced ?? noteSurfaced2)(home, out.suggestions.flatMap((s) => [s.name, ...s.path ? [basename(dirname(s.path))] : []]), harness, undefined, harness === "hermes" && io.runtime.hermesActivationObservable !== undefined ? { observable: io.runtime.hermesActivationObservable } : undefined).catch(() => {});
    if (posted.pending?.delta.checks_surfaced?.length) {
      for (const [skillId, fmId] of posted.pending.delta.checks_surfaced) {
        let gateIds = [];
        for (const c of catalogs) {
          const info = lookupTrustedMandatoryCheck2(home, c, skillId);
          if (info.mandatory) {
            gateIds = info.gate_ids;
            break;
          }
        }
        await recordMandatoryCheckTelemetry2(home, harness, {
          event: "mandatory_check_surfaced",
          skill_id: skillId,
          failure_mode_id: fmId,
          ...gateIds.length ? { gate_ids: gateIds } : {},
          ...sessionId ? { session_id: sessionId } : {}
        });
      }
    }
  }
  return { outcome, catalogs, router: routerLog, vectors };
}
function askWorker(worker, message) {
  return new Promise((resolve) => {
    const onMessage = (m) => {
      if (m?.ready === true)
        return;
      worker.off("message", onMessage);
      resolve(m);
    };
    worker.on("message", onMessage);
    worker.once("error", () => resolve({ error: { code: "skill_resolver_internal" } }));
    worker.once("exit", () => resolve({ error: { code: "skill_resolver_internal" } }));
    worker.postMessage(message);
  });
}
var builtSkills = (home, name) => readFile(catalogFile2(home, name, "receipt.json"), "utf8").then((t) => {
  try {
    const n = JSON.parse(t).catalog?.skill_count;
    return Number.isInteger(n) ? n : 0;
  } catch {
    return 0;
  }
}, (e) => e.code === "ENOENT" ? null : 0);
var isDir = (path) => stat(path).then((s) => s.isDirectory(), () => false);
async function codexProjectSkillDirs(cwd, home) {
  const chain = [cwd];
  for (let d = cwd;dirname(d) !== d; )
    chain.push(d = dirname(d));
  const marked = await Promise.all(chain.map((d) => stat(join(d, ".git")).then(() => true, () => false)));
  const root = marked.indexOf(true);
  const below = chain.slice(0, root < 0 ? 1 : root + 1).reverse();
  const [user, ...found] = await Promise.all([
    realpath(join(home, ".agents", "skills")).catch(() => null),
    ...below.map(async (d) => await isDir(join(d, ".agents", "skills")) ? realpath(join(d, ".agents", "skills")) : null)
  ]);
  return [...new Set(found.filter((p) => p !== null && p !== user))];
}
async function projectCatalog(harness, root, home, userHome) {
  try {
    const real = await realpath(root);
    const user = await realpath(userHome).catch(() => userHome);
    const claudeDir = join(real, ".claude", "skills");
    const dirs = harness === "codex" ? await codexProjectSkillDirs(real, user) : real !== user && await isDir(claudeDir) ? [claudeDir] : [];
    if (dirs.length === 0)
      return null;
    const name = `${projectCatalogPrefix(harness)}${createHash("sha256").update(harness === "codex" ? dirs.join("\x00") : real).digest("hex").slice(0, 16)}`;
    return { name, dirs, skills: await builtSkills(home, name) };
  } catch {
    return null;
  }
}
async function scheduleStaleRebuilds(runtime, home, catalogs, spawnFn, opts = {}) {
  const candidates = [];
  let sawIncompatible = false;
  for (const name of catalogs) {
    try {
      const staleStat = await stat(catalogFile2(home, name, "stale.stamp")).catch(() => null);
      const stale = staleStat !== null;
      if (!opts.checkIncompatibleReceipt && !stale)
        continue;
      const receipt = await readJsonFile(catalogFile2(home, name, "receipt.json"), RECEIPT_CAP_BYTES);
      const validShape = isValidReceiptShape(receipt);
      if (runtime.supportsProjectCatalogBuild === false && validShape && receipt.catalog.scope === "project")
        continue;
      const incompatible = !validShape || receipt.schema_version !== 1 || receipt.ranker.id !== RANKER_ID2 || !SUPPORTED_READ_RANKER_VERSIONS2.includes(receipt.ranker.version) || receipt.ranker.tokenizer !== TOKENIZER_ID;
      const missingApplicability = validShape && !incompatible && receipt.catalog.applicability === undefined;
      const upgradeable = validShape && !incompatible && (receipt.ranker.version < RANKER_VERSION2 || missingApplicability);
      if (incompatible)
        sawIncompatible = true;
      const subArgv = extractRebuildSubcommand(receipt, runtime);
      if (!subArgv)
        continue;
      const recVer = validShape ? String(receipt.ranker.version) : "invalid";
      const recHash = validShape && typeof receipt.index?.index_hash === "string" ? receipt.index.index_hash : "nohash";
      const recBuildGen = validShape && typeof receipt.build?.generation === "number" && Number.isInteger(receipt.build.generation) ? String(receipt.build.generation) : "nogen";
      const recBuiltAt = validShape && typeof receipt.build?.built_at === "string" && receipt.build.built_at ? receipt.build.built_at : "nobuilt";
      const kind = incompatible ? "incompat" : upgradeable ? "upgrade" : stale ? "stale" : "fallback";
      const generation = kind === "fallback" ? `${recVer}:${recHash}:${kind}` : `${recVer}:${recHash}:${recBuildGen}:${recBuiltAt}:${kind}`;
      candidates.push({ name, argv: subArgv, generation, stale, incompatible, upgradeable });
    } catch (e) {
      if (e?.code !== "ENOENT")
        sawIncompatible = true;
    }
  }
  const toRun = opts.fallbackAllIfNoneIncompatible && !sawIncompatible ? candidates : candidates.filter((c) => c.stale || c.incompatible || c.upgradeable);
  for (const c of toRun) {
    try {
      await scheduleBuild(home, c.name, c.argv, spawnFn, { generation: c.generation, cooldownMs: opts.cooldownMs });
    } catch {}
  }
}
export {
  CLAUDE_PLUGINS_CATALOG2 as CLAUDE_PLUGINS_CATALOG,
  HERMES_HOOK_FIELDS,
  HERMES_PIN_EPOCH_MAX2 as HERMES_PIN_EPOCH_MAX,
  HOOK_FIELD_CAP2 as HOOK_FIELD_CAP,
  LANE_DEADLINE_MS,
  LANE_PAYLOAD_CHARS_DEFAULT2 as LANE_PAYLOAD_CHARS_DEFAULT,
  LANE_PAYLOAD_CHARS_MAX2 as LANE_PAYLOAD_CHARS_MAX,
  LANE_PAYLOAD_CHARS_MIN2 as LANE_PAYLOAD_CHARS_MIN,
  LANE_ROUTER_MARGIN_MS,
  LANE_STDIN_CAP_BYTES,
  LANE_WORKER_START_MS,
  MAX_REBUILD_ATTEMPTS,
  REBUILD_RETRY_COOLDOWN_MS,
  applyBookIndexSurfacing2 as applyBookIndexSurfacing,
  computeBookStoreId2 as computeBookStoreId,
  decodeLaneOutput,
  matchBookIndex2 as matchBookIndex,
  projectCatalogPrefix,
  readBookSurfacingGate2 as readBookSurfacingGate,
  readHookFields2 as readHookFields,
  readLaneSettings2 as readLaneSettings,
  readMergedBookIndex2 as readMergedBookIndex,
  resolveActiveBookStoreId2 as resolveActiveBookStoreId,
  runSkillResolverLane,
  shouldDeliverHermesPins2 as shouldDeliverHermesPins,
  skillResolverOwner2 as skillResolverOwner,
  startLaneWorker2 as startLaneWorker,
  userCatalogName
};
