import {
  recordPathSkillActivation
} from "./chunk-RUL6V4TY.js";
import {
  openCatalog
} from "./chunk-PBLAO6UU.js";
import "./chunk-OZJGK7NM.js";
import {
  catalogSkills,
  parsePins,
  sessionStartPinnedBlock
} from "./chunk-XMDPKPAK.js";
import {
  applyBookIndexSurfacing
} from "./chunk-HHAJGKRX.js";
import "./chunk-D27BPFCR.js";
import {
  isHostShadowedId,
  isMarketplaceDisambiguatedRecord,
  isTrustedHostShadowedSkill,
  isUnreceiptedProjectCatalog
} from "./chunk-XD3VJOLK.js";
import "./chunk-K7DL4EQ4.js";
import {
  commitSessionAsync,
  confirmSessionTaskRead,
  resetSession,
  sessionKey
} from "./chunk-Y5PXU5UW.js";
import {
  MATCH_STRENGTHS,
  assertNoSymlinkPath,
  computeCanonicalLessonTreeSha256,
  createRevocationWatcher,
  evaluateLessonBoundary,
  expandStockSkillIds,
  lessonsTenantVaultDir,
  readLessonMetaForSkillDir,
  readReceipt,
  readResolverSettings,
  resolveEffectiveCatalogsWithVault
} from "./chunk-ZLXXL3D6.js";
import {
  parseSkillDoc
} from "./chunk-N7BOP7PL.js";
import "./chunk-JXEY6TBK.js";
import {
  appendDailyLog,
  lookupTrustedMandatoryCheck,
  recordMandatoryCheckTelemetry
} from "./chunk-NMT4HASE.js";
import "./chunk-KK3WHJRD.js";
import {
  effectivePathRouted,
  logsDir
} from "./chunk-RMTLTUJJ.js";
import "./chunk-OK4363PQ.js";
import {
  noteActivated,
  noteSurfaced
} from "./chunk-OK6DKQHK.js";
import "./chunk-DJ35NZBS.js";

// dist/resolver/inproc-worker-host.js
import { closeSync, constants as fsConstants, fstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
var SKILL_READ_DEFAULT_MAX_BYTES = 65536;
var MAX_WORKER_SESSION_SEEN = 4096;
function isWithinRoot(targetPath, rootPath) {
  const rel = relative(rootPath, targetPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}
function readSkillBounded(realSkillPath, maxBytes) {
  let fd;
  try {
    const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    fd = openSync(realSkillPath, flags);
  } catch (err) {
    return {
      ok: false,
      code: "GSKILLS_READ_UNAVAILABLE",
      error: "Could not open SKILL.md: " + (err instanceof Error ? err.message : String(err)),
      hint: "Run gskills doctor or reinstall gskills if the skill file was moved or removed."
    };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return {
        ok: false,
        code: "GSKILLS_READ_OUTSIDE_ROOT",
        error: "Target SKILL.md path is not a regular file.",
        hint: "Only regular SKILL.md files inside GSKILLS_HOME/skills may be read."
      };
    }
    if (st.size > maxBytes) {
      return {
        ok: false,
        code: "GSKILLS_READ_TOO_LARGE",
        error: `Skill file exceeds the ${maxBytes}-byte read cap (${st.size} bytes).`,
        hint: "Trim or split the SKILL.md file so it stays within 64 KB, then rebuild the catalog."
      };
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = readSync(fd, buf, total, maxBytes + 1 - total, null);
      if (n <= 0)
        break;
      total += n;
    }
    if (total > maxBytes) {
      return {
        ok: false,
        code: "GSKILLS_READ_TOO_LARGE",
        error: `Skill file exceeds the ${maxBytes}-byte read cap.`,
        hint: "Trim or split the SKILL.md file so it stays within 64 KB, then rebuild the catalog."
      };
    }
    return { ok: true, content: buf.subarray(0, total).toString("utf8"), bytes: total };
  } finally {
    try {
      closeSync(fd);
    } catch {
    }
  }
}
function handleKey(catalogs, runtime) {
  return JSON.stringify([catalogs, runtime.paths.stateRoot, runtime.paths.configFile, runtime.pathRouted ?? null, runtime.hiddenSkills ?? null, runtime.hostShadowedSkills ?? null, runtime.hostShadowedReasons ?? null]);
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
  const defaultRuntime = init.runtime;
  const defaultCatalogs = Array.isArray(init.catalogs) ? [...init.catalogs] : [];
  const defaultHarness = init.harness ?? "openclaw";
  let currentKey = "";
  let handle = null;
  const sessionSeen = /* @__PURE__ */ new Set();
  const revWatchers = /* @__PURE__ */ new Map();
  const getRevocations = (stateRoot, scope) => {
    const rPath = scope?.revocations_path;
    const authId = scope?.authority_id;
    const wKey = `${stateRoot}|${rPath ?? ""}|${authId ?? ""}`;
    let watcher = revWatchers.get(wKey);
    if (!watcher) {
      watcher = createRevocationWatcher(stateRoot, { ...rPath ? { path: rPath } : {}, ...authId ? { authorityId: authId } : {} });
      revWatchers.set(wKey, watcher);
    }
    return watcher.current(Date.now(), scope?.revocations_max_age_s);
  };
  const ensureHandle = (catalogs, runtime) => {
    const key = handleKey(catalogs, runtime);
    if (handle && key === currentKey)
      return handle;
    handle?.close();
    currentKey = key;
    handle = openCatalog([...catalogs], {
      runtime,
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
      revWatchers.clear();
      port.postMessage({ ...base, ok: true, drained: true });
      return;
    }
    if (req.type === "retire") {
      handle?.close();
      handle = null;
      revWatchers.clear();
      port.postMessage({ ...base, ok: true, drained: true });
      return;
    }
    if (req.type === "commit") {
      try {
        const rt = req.runtime ?? defaultRuntime;
        const h = req.harness ?? defaultHarness;
        let sessionCommitted = false;
        let surfacedCommitted = false;
        let commitErr = null;
        if (req.pending) {
          try {
            sessionCommitted = Boolean(await commitSessionAsync(rt.paths.stateRoot, req.pending.key, req.pending.delta));
          } catch (err) {
            commitErr = err;
            sessionCommitted = false;
          }
        }
        if (req.surfacedNames?.length) {
          try {
            await noteSurfaced(rt.paths.stateRoot, req.surfacedNames, h);
            surfacedCommitted = true;
          } catch (err) {
            if (!commitErr)
              commitErr = err;
          }
        }
        if (req.pending?.delta.checks_surfaced?.length) {
          for (const [skillId, fmId] of req.pending.delta.checks_surfaced) {
            let gateIds = [];
            for (const c of defaultCatalogs) {
              const info = lookupTrustedMandatoryCheck(rt.paths.stateRoot, c, skillId);
              if (info.mandatory) {
                gateIds = info.gate_ids;
                break;
              }
            }
            await recordMandatoryCheckTelemetry(rt.paths.stateRoot, h, {
              event: "mandatory_check_surfaced",
              skill_id: skillId,
              failure_mode_id: fmId,
              ...gateIds.length ? { gate_ids: gateIds } : {}
            });
          }
        }
        if (req.logRow) {
          const dir = logsDir(rt.paths.stateRoot);
          mkdirSync(dir, { recursive: true, mode: 448 });
          await appendDailyLog(dir, { prefix: h, ext: ".jsonl" }, JSON.stringify(req.logRow) + "\n").catch(() => {
          });
        }
        if (commitErr) {
          const code = typeof commitErr?.code === "string" ? commitErr.code : "skill_resolver_commit_failed";
          const message = commitErr instanceof Error ? commitErr.message : String(commitErr);
          port.postMessage({ ...base, ok: false, committed: sessionCommitted || surfacedCommitted, error: { code, message } });
        } else {
          const committed = req.pending ? sessionCommitted : surfacedCommitted;
          port.postMessage({ ...base, ok: true, committed });
        }
      } catch (err) {
        const code = typeof err?.code === "string" ? err.code : "skill_resolver_internal";
        const message = err instanceof Error ? err.message : String(err);
        port.postMessage({ ...base, ok: false, committed: false, error: { code, message } });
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
        const rt2 = req.runtime ?? defaultRuntime;
        const h2 = req.harness ?? defaultHarness;
        const pinned = sessionStartPinnedBlock(rt2.paths.stateRoot, h2, parsePins(req.pins), rt2.paths.claudeUserSkillsDir, { pathRouted: effectivePathRouted(h2, rt2), ...defaultCatalogs[0] ? { catalog: defaultCatalogs[0] } : {}, ...rt2.hostShadowedSkills?.length ? { hostShadowed: rt2.hostShadowedSkills } : {}, ...req.disabledClaudePlugins !== void 0 ? { disabledClaudePlugins: req.disabledClaudePlugins } : {}, ...req.callerScope ? { callerScope: req.callerScope } : {} });
        port.postMessage({ ...base, ok: true, pinned });
        return;
      }
      if (req.type === "reset_session") {
        const rt2 = req.runtime ?? defaultRuntime;
        const h2 = req.harness ?? defaultHarness;
        const sid = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
        if (sid) {
          await resetSession(rt2.paths.stateRoot, sessionKey("on", h2, sid));
          for (const k of [...sessionSeen]) {
            const parts = k.split("\0");
            if (parts[1] === sid)
              sessionSeen.delete(k);
          }
        }
        port.postMessage({ ...base, ok: true, reset: Boolean(sid) });
        return;
      }
      if (req.type === "read_skill") {
        const rt2 = req.runtime ?? defaultRuntime;
        const h2 = req.harness ?? defaultHarness;
        const cats2 = resolveEffectiveCatalogsWithVault(rt2.paths.stateRoot, req.catalogs ?? defaultCatalogs, req.callerScope);
        const rawId = typeof req.id === "string" ? req.id.trim() : "";
        if (!rawId || rawId.includes("/") || rawId.includes("\\") || rawId.includes("..") || rawId.includes("\0")) {
          port.postMessage({
            ...base,
            ok: true,
            skillRead: {
              ok: false,
              code: "GSKILLS_READ_INVALID_ID",
              error: "Skill id must be a non-empty catalog identifier without path separators.",
              hint: 'Pass an exact skill id listed in <relevant_skills>, such as "qr-code".'
            }
          });
          return;
        }
        if (req.authorizedIds && !req.authorizedIds.includes(rawId)) {
          port.postMessage({
            ...base,
            ok: true,
            skillRead: {
              ok: false,
              code: "GSKILLS_READ_NOT_AUTHORIZED",
              error: `Skill "${rawId}" is not in this agent's allowed skill list.`,
              hint: "Choose an allowed skill from <relevant_skills>, or add this skill to the agent allowlist."
            }
          });
          return;
        }
        const emptyCanon = /* @__PURE__ */ new Map();
        const hiddenSet = expandStockSkillIds([...req.hidden ?? [], ...rt2.hiddenSkills ?? []]);
        const hostShadowedSet = expandStockSkillIds(rt2.hostShadowedSkills);
        const isHiddenRaw = isHostShadowedId(rawId, hiddenSet, emptyCanon);
        const others = req.audience !== "owner";
        const replyHidden = () => {
          port.postMessage({
            ...base,
            ok: true,
            skillRead: {
              ok: false,
              code: "GSKILLS_READ_HIDDEN",
              error: `Skill "${rawId}" is disabled or hidden for this agent.`,
              hint: "Use only skills listed in <relevant_skills> for this turn, or re-enable the skill with gskills skills on."
            }
          });
        };
        if (!others && isHiddenRaw) {
          replyHidden();
          return;
        }
        let foundPath = null;
        let foundCatalog = null;
        let foundCanon = null;
        let foundMeta = null;
        let foundReceipt = null;
        let isOwnerOnly = false;
        let isShadowedMatch = false;
        let shadowedFallback = null;
        let audiencesMissing = false;
        for (const cat of cats2) {
          const rc = readReceipt(rt2.paths.stateRoot, cat);
          if (others && (!rc || rc.catalog.audiences !== 1)) {
            audiencesMissing = true;
            continue;
          }
          const catData = catalogSkills(rt2.paths.stateRoot, cat);
          if (!catData)
            continue;
          if (catData.paths.has(rawId)) {
            const cPath = catData.paths.get(rawId) || "";
            const cMeta = catData.metas.get(rawId) ?? null;
            const catView = rc ? { name: cat, receipt: rc } : null;
            const cCanon = cMeta && isMarketplaceDisambiguatedRecord(cMeta, catView) ? catData.canonicalIds.get(rawId) ?? null : null;
            const cOwnerOnly = catData.ownerOnly.has(rawId);
            const cHostShadowed = !rc && isUnreceiptedProjectCatalog(cat) ? false : cMeta ? isTrustedHostShadowedSkill(cMeta, catView, hostShadowedSet, [rawId, cCanon]) : isHostShadowedId(rawId, hostShadowedSet, emptyCanon);
            if (cHostShadowed) {
              if (!shadowedFallback) {
                shadowedFallback = { path: cPath, canon: cCanon, ownerOnly: cOwnerOnly, meta: cMeta, receipt: rc ?? null };
              }
              continue;
            }
            foundPath = cPath;
            foundCatalog = cat;
            foundCanon = cCanon;
            foundMeta = cMeta;
            foundReceipt = rc ?? null;
            isOwnerOnly = cOwnerOnly;
            isShadowedMatch = false;
            break;
          }
        }
        if (foundPath === null && shadowedFallback) {
          foundPath = shadowedFallback.path;
          foundCanon = shadowedFallback.canon;
          foundMeta = shadowedFallback.meta;
          foundReceipt = shadowedFallback.receipt;
          isOwnerOnly = shadowedFallback.ownerOnly;
          isShadowedMatch = true;
        }
        if (foundPath === null && audiencesMissing) {
          port.postMessage({
            ...base,
            ok: true,
            skillRead: {
              ok: false,
              code: "GSKILLS_READ_AUDIENCES_MISSING",
              error: "Cannot verify skill audience for non-owner session because the catalog predates audience tracking.",
              hint: "Rebuild the catalog with gskills skills index (or install.mjs --harness openclaw) and retry."
            }
          });
          return;
        }
        if (foundPath === null) {
          if (!others && (isHostShadowedId(rawId, hiddenSet, emptyCanon) || isHostShadowedId(rawId, hostShadowedSet, emptyCanon))) {
            replyHidden();
            return;
          }
          port.postMessage({
            ...base,
            ok: true,
            skillRead: {
              ok: false,
              code: "GSKILLS_READ_NOT_FOUND",
              error: `Skill "${rawId}" was not found in the active OpenClaw gskills catalog.`,
              hint: "Pass an exact id from <relevant_skills> or run gskills skills list to verify installed skill ids."
            }
          });
          return;
        }
        const diskLes = foundPath ? readLessonMetaForSkillDir(dirname(foundPath), { stateRoot: rt2.paths.stateRoot, skipDigestCheck: true }) : void 0;
        const effectiveLes = foundMeta?.les ?? diskLes;
        let lessonReceipt = null;
        if (effectiveLes) {
          const revSnap = getRevocations(rt2.paths.stateRoot, req.callerScope);
          const lDec = evaluateLessonBoundary({ id: rawId, path: foundPath, les: effectiveLes }, {
            callerScope: req.callerScope,
            audience: req.audience,
            revocations: revSnap,
            receipt: foundReceipt,
            verifyDiskDigest: true
          });
          if (!lDec.allow) {
            if (!lDec.authorizedCaller) {
              port.postMessage({
                ...base,
                ok: true,
                skillRead: {
                  ok: false,
                  code: "GSKILLS_READ_NOT_FOUND",
                  error: `Skill "${rawId}" was not found in the active OpenClaw gskills catalog.`,
                  hint: "Pass an exact id from <relevant_skills> or run gskills skills list to verify installed skill ids.",
                  side_effects: "none",
                  retry: "none"
                }
              });
              return;
            }
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_LESSON_UNAVAILABLE",
                error: `Lesson "${rawId}" is currently unavailable (revoked, incompatible, unmediated, or failed integrity verification).`,
                hint: "Continue without this lesson, or run gskills lesson status to inspect revocation and binding health.",
                side_effects: "none",
                retry: "none"
              }
            });
            return;
          }
          if (lDec.isLesson) {
            lessonReceipt = { rev: lDec.rev, sha256: lDec.sha256, vaulted: lDec.vaulted };
          }
        }
        if (others && isOwnerOnly) {
          port.postMessage({
            ...base,
            ok: true,
            skillRead: {
              ok: false,
              code: "GSKILLS_READ_UNAUTHORIZED_AUDIENCE",
              error: `Skill "${rawId}" is restricted to owner sessions and cannot be read in this session.`,
              hint: "Continue without this owner-only skill, or run the task in a verified owner-private session.",
              side_effects: "none",
              retry: "none"
            }
          });
          return;
        }
        const isHiddenMatch = isHiddenRaw || foundCanon !== null && isHostShadowedId(foundCanon, hiddenSet, emptyCanon);
        if (!others && (isHiddenMatch || isShadowedMatch)) {
          replyHidden();
          return;
        }
        let realRoot;
        let realSkill;
        if (lessonReceipt?.vaulted) {
          const tenant = req.callerScope?.tenant_id;
          if (!tenant) {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_READ_NOT_FOUND",
                error: `Skill "${rawId}" was not found in the active OpenClaw gskills catalog.`,
                hint: "Pass an exact id from <relevant_skills> or run gskills skills list to verify installed skill ids.",
                side_effects: "none",
                retry: "none"
              }
            });
            return;
          }
          let tenantVaultDir;
          try {
            tenantVaultDir = lessonsTenantVaultDir(rt2.paths.stateRoot, tenant);
            const symChk = assertNoSymlinkPath(tenantVaultDir, foundPath);
            if (!symChk.ok)
              throw new Error(symChk.reason);
            realRoot = realpathSync(tenantVaultDir);
            realSkill = realpathSync(foundPath);
          } catch {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_LESSON_UNAVAILABLE",
                error: `Lesson "${rawId}" failed vault containment verification.`,
                hint: "Run gskills doctor to inspect the lessons vault.",
                side_effects: "none",
                retry: "none"
              }
            });
            return;
          }
          if (!isWithinRoot(realSkill, realRoot)) {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_LESSON_UNAVAILABLE",
                error: `Lesson "${rawId}" resolves outside the authorized tenant vault.`,
                hint: "Run gskills doctor to inspect the lessons vault.",
                side_effects: "none",
                retry: "none"
              }
            });
            return;
          }
          const liveTree = computeCanonicalLessonTreeSha256(dirname(realSkill));
          if (!liveTree.ok || liveTree.sha256 !== lessonReceipt.sha256) {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_LESSON_UNAVAILABLE",
                error: `Lesson "${rawId}" failed canonical SHA-256 verification on disk.`,
                hint: "Re-admit or revoke the affected lesson with gskills lesson status.",
                side_effects: "none",
                retry: "none"
              }
            });
            return;
          }
        } else {
          try {
            realRoot = realpathSync(req.allowedRoot);
            realSkill = realpathSync(foundPath);
          } catch {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_READ_UNAVAILABLE",
                error: `Skill file for "${rawId}" could not be resolved on disk.`,
                hint: "Run gskills doctor to verify GSKILLS_HOME/skills and rebuild the openclaw-user catalog.",
                side_effects: "none",
                retry: "none"
              }
            });
            return;
          }
          if (!isWithinRoot(realSkill, realRoot)) {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_READ_OUTSIDE_ROOT",
                error: `Skill "${rawId}" resolves outside the allowed gskills skills directory.`,
                hint: "Refused for safety: replace symlinks escaping GSKILLS_HOME/skills with regular skill files.",
                side_effects: "none",
                retry: "none"
              }
            });
            return;
          }
        }
        const maxBytes = typeof req.maxBytes === "number" && req.maxBytes > 0 ? Math.min(req.maxBytes, SKILL_READ_DEFAULT_MAX_BYTES) : SKILL_READ_DEFAULT_MAX_BYTES;
        const readRes = readSkillBounded(realSkill, maxBytes);
        if (!readRes.ok) {
          port.postMessage({ ...base, ok: true, skillRead: readRes });
          return;
        }
        if (others) {
          let liveDoc = null;
          let parseFailed = false;
          try {
            liveDoc = parseSkillDoc(readRes.content);
          } catch {
            parseFailed = true;
          }
          if (liveDoc?.audience === "owner") {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_READ_UNAUTHORIZED_AUDIENCE",
                error: `Skill "${rawId}" is restricted to owner sessions and cannot be read in this session.`,
                hint: "Continue without this owner-only skill, or run the task in a verified owner-private session."
              }
            });
            return;
          }
          if (parseFailed || !liveDoc || liveDoc.frontmatterInvalid) {
            port.postMessage({
              ...base,
              ok: true,
              skillRead: {
                ok: false,
                code: "GSKILLS_READ_UNSAFE_FRONTMATTER",
                error: `Skill "${rawId}" has invalid or unverified SKILL.md frontmatter and cannot be read in a non-owner session.`,
                hint: "Repair the YAML frontmatter in SKILL.md and rebuild the catalog, or run the task in a verified owner-private session."
              }
            });
            return;
          }
          if (isHiddenMatch || isShadowedMatch) {
            replyHidden();
            return;
          }
        }
        const now = /* @__PURE__ */ new Date();
        const sid = typeof req.sessionId === "string" && req.sessionId.trim() ? req.sessionId.trim() : null;
        const dedupeKey = sid ? `${now.toISOString().slice(0, 10)}\0${sid}\0${rawId}` : null;
        let activated = false;
        if (!dedupeKey || !sessionSeen.has(dedupeKey)) {
          activated = await noteActivated(rt2.paths.stateRoot, rawId, h2, now).catch(() => false);
          if (activated === true && dedupeKey) {
            if (sessionSeen.size >= MAX_WORKER_SESSION_SEEN) {
              const oldest = sessionSeen.values().next().value;
              if (oldest !== void 0)
                sessionSeen.delete(oldest);
            }
            sessionSeen.add(dedupeKey);
          }
        }
        const appSettings = readResolverSettings(rt2.paths.configFile, {});
        const appOn = appSettings.applicability.mode === "on" && appSettings.applicability.invalid === null;
        let mandatoryCheck = false;
        if (appOn && foundCatalog) {
          const checkInfo = lookupTrustedMandatoryCheck(rt2.paths.stateRoot, foundCatalog, rawId);
          if (checkInfo.mandatory) {
            mandatoryCheck = true;
            await recordMandatoryCheckTelemetry(rt2.paths.stateRoot, h2, {
              event: "mandatory_check_read",
              skill_id: rawId,
              ...checkInfo.gate_ids.length ? { gate_ids: checkInfo.gate_ids } : {},
              ...sid ? { session_id: sid } : {}
            }, now);
          }
        }
        if (appOn && sid) {
          try {
            await confirmSessionTaskRead(rt2.paths.stateRoot, sessionKey("on", h2, sid), rawId, {
              ...foundCatalog ? { catalog: foundCatalog } : {},
              ...mandatoryCheck ? { mandatoryCheck: true } : {},
              ...req.actorId ? { actorId: req.actorId } : {},
              ...req.audience ? { audience: req.audience } : {},
              now: now.getTime()
            });
          } catch {
          }
        }
        port.postMessage({
          ...base,
          ok: true,
          skillRead: {
            ok: true,
            id: rawId,
            path: realSkill,
            content: readRes.content,
            bytes: readRes.bytes,
            activated,
            ...lessonReceipt ? { rev: lessonReceipt.rev, content_sha256: lessonReceipt.sha256 } : {}
          }
        });
        return;
      }
      if (req.type === "activate") {
        const rt2 = req.runtime ?? defaultRuntime;
        const h2 = req.harness ?? defaultHarness;
        const cats2 = req.catalogs ?? defaultCatalogs;
        const expandedHidden = expandStockSkillIds([...req.hiddenIds ?? [], ...rt2.hiddenSkills ?? []]);
        const expandedHostShadowed = expandStockSkillIds(rt2.hostShadowedSkills);
        const res = await recordPathSkillActivation(rt2.paths.stateRoot, h2, cats2, req.event, {
          authorizedIds: req.authorizedIds ? new Set(req.authorizedIds) : void 0,
          hiddenIds: expandedHidden.size ? expandedHidden : void 0,
          hostShadowedIds: expandedHostShadowed.size ? expandedHostShadowed : void 0,
          sessionSeen,
          configFile: rt2.paths.configFile,
          env: {},
          ...req.audience ? { audience: req.audience } : {}
        });
        port.postMessage({ ...base, ok: true, activated: res });
        return;
      }
      const rt = req.runtime ?? defaultRuntime;
      const cats = req.catalogs ?? defaultCatalogs;
      const h = ensureHandle(cats, rt);
      const t0 = performance.now();
      const r = await h.resolve(req.input, {
        deadlineMs: req.deadlineMs,
        failOpen: true,
        offline: true,
        router: false,
        ...req.shadow ? { shadow: true } : {},
        ...req.readRoot !== void 0 ? { readRoot: req.readRoot } : {},
        ...req.audience ? { audience: req.audience } : {},
        ...req.callerScope ? { callerScope: req.callerScope } : {},
        ...req.hidden ? { hidden: req.hidden } : {},
        ...req.pathRouted !== void 0 ? { pathRouted: req.pathRouted } : {},
        ...req.loadHint !== void 0 ? { loadHint: req.loadHint } : {},
        ...req.preloaded?.length ? { preloaded: req.preloaded } : {},
        ...req.applicabilityEnv ? { env: req.applicabilityEnv } : {},
        ...req.applicabilityLayer ? { applicabilityLayer: req.applicabilityLayer } : {},
        ...req.allowOptInHint !== void 0 ? { allowOptInHint: req.allowOptInHint } : {},
        ...req.actorId ? { actorId: req.actorId } : {}
      });
      let output = r.output;
      const shadowOutput = r.shadowOutput;
      let pending = req.shadow ? null : r.pending ?? null;
      if (req.bookSurfacing?.enabled && req.audience !== "others") {
        const remainingMs = req.deadlineMs - (performance.now() - t0);
        if (remainingMs >= 5) {
          try {
            const turnInput = req.input;
            const prompt = typeof turnInput?.message === "string" ? turnInput.message : "";
            const harness = typeof turnInput?.harness === "string" ? turnInput.harness : defaultHarness;
            const pathRouted = req.pathRouted ?? effectivePathRouted(harness, rt);
            const exclude = Array.isArray(turnInput?.exclude) ? turnInput.exclude.filter((x) => typeof x === "string") : void 0;
            const minMatchStrength = typeof turnInput?.min_match_strength === "string" && MATCH_STRENGTHS.includes(turnInput.min_match_strength) ? turnInput.min_match_strength : void 0;
            const augmented = applyBookIndexSurfacing(output, pending, {
              stateRoot: rt.paths.stateRoot,
              runtime: rt,
              prompt,
              harness,
              catalogs: cats,
              pathRouted,
              ...req.readRoot !== void 0 ? { readRoot: req.readRoot } : {},
              ...req.loadHint !== void 0 ? { loadHint: req.loadHint } : {},
              exclude,
              hidden: [...req.hidden ?? [], ...rt.hiddenSkills ?? []],
              preloaded: req.preloaded,
              ...req.callerScope ? { callerScope: req.callerScope } : {},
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
      port.postMessage({ ...base, ok: true, output, ...shadowOutput ? { shadowOutput } : {}, pending });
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
