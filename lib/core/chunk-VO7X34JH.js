import {
  catalogFile,
  logsDir
} from "./chunk-RMTLTUJJ.js";
import {
  ResolverError,
  formatCliPrefix
} from "./chunk-OK4363PQ.js";

// dist/resolver/daily-log.js
import { appendFileSync, closeSync, constants as fsConstants, fstatSync, openSync, readdirSync, readSync, statSync, unlinkSync } from "node:fs";
import { appendFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
var DAILY_LOG_KEEP_DAYS = 14;
var DAILY_LOG_DAY_CAP_BYTES = 2 * 1024 * 1024;
var LANE_LOG = { prefix: "lane", ext: ".jsonl" };
var RESOLVER_LOG = { prefix: "resolver", ext: ".log" };
var day = (ms) => new Date(ms).toISOString().slice(0, 10);
var dailyLogFile = (log, ms) => `${log.prefix}-${day(ms)}${log.ext}`;
function expired(log, names, ms) {
  const oldest = day(ms - (DAILY_LOG_KEEP_DAYS - 1) * 864e5);
  const dayOf = (n) => {
    const mid = n.startsWith(`${log.prefix}-`) && n.endsWith(log.ext) ? n.slice(log.prefix.length + 1, -log.ext.length) : null;
    return mid !== null && /^\d{4}-\d{2}-\d{2}$/.test(mid) ? mid : "9999";
  };
  return names.filter((n) => n === `${log.prefix}${log.ext}` || dayOf(n) < oldest);
}
async function appendDailyLog(dir, log, line, now = Date.now()) {
  const p = join(dir, dailyLogFile(log, now));
  let size = -1;
  try {
    size = (await stat(p)).size;
  } catch {
  }
  if (size >= DAILY_LOG_DAY_CAP_BYTES)
    return;
  if (size < 0)
    for (const n of expired(log, await readdir(dir).catch(() => []), now))
      await unlink(join(dir, n)).catch(() => {
      });
  await appendFile(p, line, { mode: 384 });
}
function appendDailyLogSync(dir, log, line, now = Date.now()) {
  const p = join(dir, dailyLogFile(log, now));
  let size = -1;
  try {
    size = statSync(p).size;
  } catch {
  }
  if (size >= DAILY_LOG_DAY_CAP_BYTES)
    return;
  if (size < 0) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
    }
    for (const n of expired(log, names, now)) {
      try {
        unlinkSync(join(dir, n));
      } catch {
      }
    }
  }
  appendFileSync(p, line, { mode: 384 });
}

// dist/resolver/applicability.js
import { createHash } from "node:crypto";
import { closeSync as closeSync2, constants, fstatSync as fstatSync2, mkdirSync, openSync as openSync2, readFileSync } from "node:fs";
var APPLICABILITY_SIDECAR_FILE = "skills-applicability.json";
var APPLICABILITY_SCHEMA_VERSION = 1;
var APPLICABILITY_SIDECAR_CAP_BYTES = 16 * 1024 * 1024;
var FAILURE_MODES_MAX = 6;
var FAILURE_MODE_SIGNALS_MIN = 2;
var FAILURE_MODE_SIGNALS_MAX = 6;
var FAILURE_MODE_SIGNAL_CHARS_MAX = 48;
var FAILURE_MODE_INVARIANT_CHARS_MAX = 64;
var ANTI_TRIGGERS_MAX = 10;
var ANTI_TRIGGER_CHARS_MAX = 64;
var CHECK_PROFILE_LABEL_CHARS_MAX = 32;
var CHECK_PROFILE_GATES_MAX = 8;
var WILDCARD_TOKENS_MAX = 4;
var MANDATORY_CHECK_RESURFACE_CAP = 2;
var GUARDRAILS_MAX = 4;
var GUARDRAIL_CHARS_MAX = 96;
var ACTIVE_TASK_TTL_MS = 30 * 60 * 1e3;
var ACTIVE_TASK_MAX_TURNS = 12;
var BUNDLED_GATE_IDS = [
  "statics.equilibrium",
  "stability.tipping",
  "kinematics.sweep",
  "kinematics.constraints",
  "safety.pinch_clearance",
  "safety.latch_stop",
  "fea.bc_sanity",
  "fea.mesh_convergence"
];
var BUNDLED_GATE_ID_SET = new Set(BUNDLED_GATE_IDS);
var FAILURE_MODE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
var GATE_ID_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
var LABEL_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 _/.,:+-]{0,31}$/;
var CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
var SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
var isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
function validateWildcardPhrase(raw, maxChars) {
  if (typeof raw !== "string")
    return "must be a string";
  const trimmed = raw.trim();
  if (!trimmed)
    return "must be non-empty";
  if (trimmed.length > maxChars)
    return `exceeds ${maxChars} characters`;
  if (CONTROL_OR_BIDI_RE.test(trimmed))
    return "contains control or bidi characters";
  const tokens = trimmed.split(/\s+/);
  let literalTokens = 0;
  let wildcards = 0;
  for (const tok of tokens) {
    if (tok === "*") {
      wildcards += 1;
      if (wildcards > WILDCARD_TOKENS_MAX)
        return `contains more than ${WILDCARD_TOKENS_MAX} wildcard * tokens`;
      continue;
    }
    if (tok.includes("*"))
      return "wildcard * must be a standalone single-word token separated by spaces";
    literalTokens += 1;
  }
  if (literalTokens === 0)
    return "must contain at least one literal token alongside *";
  return null;
}
function detectRawApplicabilitySyntaxIssues(rawFrontmatter) {
  const problems = [];
  if (!rawFrontmatter)
    return problems;
  const lines = rawFrontmatter.replace(/\r\n/g, "\n").split("\n");
  let activeKey = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const topMatch = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:[ \t]*(.*))?$/.exec(line);
    if (topMatch) {
      const k = topMatch[1];
      const rest = (topMatch[2] ?? "").trim();
      if (k === "failure_modes" || k === "anti_triggers" || k === "check_profile") {
        activeKey = k;
        if (rest.startsWith("{") || k === "failure_modes" && rest.startsWith("[{")) {
          problems.push(`${k} must use block YAML (flow mappings are forbidden)`);
        }
      } else {
        activeKey = null;
      }
      continue;
    }
    if (!activeKey)
      continue;
    if (!line.trim() || /^\s*#/.test(line))
      continue;
    if (activeKey === "failure_modes" || activeKey === "check_profile") {
      const stripped = line.replace(/^\s*-\s*/, "").trim();
      if (stripped.startsWith("{")) {
        problems.push(`${activeKey} must use block YAML (flow mappings are forbidden)`);
      }
    } else if (activeKey === "anti_triggers") {
      const itemMatch = /^\s*-\s+(.*)$/.exec(line);
      if (itemMatch) {
        const val = itemMatch[1].trim();
        if (val.startsWith("*")) {
          problems.push("anti_triggers phrases starting with * must be quoted to prevent YAML alias errors");
        }
      }
    }
  }
  return problems;
}
function parseApplicability(fm, rawFrontmatter = "", opts = {}) {
  const problems = [...detectRawApplicabilitySyntaxIssues(rawFrontmatter)];
  let failureModes;
  let antiTriggers;
  let checkProfile;
  let guardrails;
  if (!fm)
    return { problems };
  if (Object.hasOwn(fm, "failure_modes") && fm.failure_modes !== void 0 && fm.failure_modes !== null) {
    const rawFm = fm.failure_modes;
    if (!Array.isArray(rawFm) || rawFm.length === 0) {
      problems.push("failure_modes must be a non-empty list of failure mode objects");
    } else {
      if (rawFm.length > FAILURE_MODES_MAX) {
        problems.push(`failure_modes has ${rawFm.length} entries (maximum ${FAILURE_MODES_MAX})`);
      }
      const parsed = [];
      const seenIds = /* @__PURE__ */ new Set();
      const cap = Math.min(rawFm.length, FAILURE_MODES_MAX);
      for (let i = 0; i < cap; i++) {
        const item = rawFm[i];
        const at = `failure_modes[${i + 1}]`;
        if (!isPlainObject(item)) {
          problems.push(`${at} must be a block mapping with id, signals, and invariant`);
          continue;
        }
        for (const k of Object.keys(item)) {
          if (k !== "id" && k !== "signals" && k !== "invariant") {
            problems.push(`${at} has unsupported key "${k}" (allowed: id, signals, invariant)`);
          }
        }
        const idRaw = typeof item.id === "string" ? item.id.trim() : "";
        if (!idRaw || idRaw.length > 48 || !FAILURE_MODE_ID_RE.test(idRaw)) {
          problems.push(`${at}.id must be a lowercase kebab-case identifier (max 48 chars)`);
          continue;
        }
        if (seenIds.has(idRaw)) {
          problems.push(`${at}.id "${idRaw}" is duplicated`);
          continue;
        }
        seenIds.add(idRaw);
        const invRaw = typeof item.invariant === "string" ? item.invariant.trim() : "";
        if (!invRaw || invRaw.length > FAILURE_MODE_INVARIANT_CHARS_MAX || CONTROL_OR_BIDI_RE.test(invRaw) || /[<>]/.test(invRaw)) {
          problems.push(`${at}.invariant must be a clean string of 1..${FAILURE_MODE_INVARIANT_CHARS_MAX} characters without angle brackets`);
          continue;
        }
        if (!Array.isArray(item.signals)) {
          problems.push(`${at}.signals must be a list of ${FAILURE_MODE_SIGNALS_MIN}..${FAILURE_MODE_SIGNALS_MAX} short phrases`);
          continue;
        }
        if (item.signals.length < FAILURE_MODE_SIGNALS_MIN || item.signals.length > FAILURE_MODE_SIGNALS_MAX) {
          problems.push(`${at}.signals must contain ${FAILURE_MODE_SIGNALS_MIN}..${FAILURE_MODE_SIGNALS_MAX} phrases (found ${item.signals.length})`);
        }
        const sigs = [];
        const seenSigs = /* @__PURE__ */ new Set();
        const sigCap = Math.min(item.signals.length, FAILURE_MODE_SIGNALS_MAX);
        let sigBad = false;
        for (let j = 0; j < sigCap; j++) {
          const s = item.signals[j];
          const err = typeof s === "string" ? validateWildcardPhrase(s, FAILURE_MODE_SIGNAL_CHARS_MAX) : "must be a string";
          if (err) {
            problems.push(`${at}.signals[${j + 1}]: ${err}`);
            sigBad = true;
            continue;
          }
          const cleaned = s.trim();
          const low = cleaned.toLowerCase();
          if (seenSigs.has(low)) {
            problems.push(`${at}.signals[${j + 1}]: duplicate signal phrase`);
            sigBad = true;
            continue;
          }
          seenSigs.add(low);
          sigs.push(cleaned);
        }
        if (!sigBad && sigs.length >= FAILURE_MODE_SIGNALS_MIN) {
          parsed.push({ id: idRaw, signals: sigs, invariant: invRaw });
        }
      }
      if (parsed.length > 0 && problems.length === 0)
        failureModes = parsed;
      else if (parsed.length > 0)
        failureModes = parsed;
    }
  }
  if (Object.hasOwn(fm, "anti_triggers") && fm.anti_triggers !== void 0 && fm.anti_triggers !== null) {
    const rawAt = fm.anti_triggers;
    if (!Array.isArray(rawAt) || rawAt.length === 0) {
      problems.push("anti_triggers must be a non-empty list of short exclusion phrases");
    } else {
      if (rawAt.length > ANTI_TRIGGERS_MAX) {
        problems.push(`anti_triggers has ${rawAt.length} entries (maximum ${ANTI_TRIGGERS_MAX})`);
      }
      const parsed = [];
      const seen = /* @__PURE__ */ new Set();
      const cap = Math.min(rawAt.length, ANTI_TRIGGERS_MAX);
      for (let i = 0; i < cap; i++) {
        const phrase = rawAt[i];
        const err = typeof phrase === "string" ? validateWildcardPhrase(phrase, ANTI_TRIGGER_CHARS_MAX) : "must be a string";
        if (err) {
          problems.push(`anti_triggers[${i + 1}]: ${err}`);
          continue;
        }
        const cleaned = phrase.trim();
        const low = cleaned.toLowerCase();
        if (seen.has(low)) {
          problems.push(`anti_triggers[${i + 1}]: duplicate phrase`);
          continue;
        }
        seen.add(low);
        parsed.push(cleaned);
      }
      if (parsed.length > 0)
        antiTriggers = parsed;
    }
  }
  if (Object.hasOwn(fm, "check_profile") && fm.check_profile !== void 0 && fm.check_profile !== null) {
    const rawCp = fm.check_profile;
    if (!isPlainObject(rawCp)) {
      problems.push("check_profile must be a block mapping with class: mandatory_check");
    } else {
      let cpValid = true;
      for (const k of Object.keys(rawCp)) {
        if (k !== "class" && k !== "gate_ids" && k !== "label") {
          problems.push(`check_profile has unsupported key "${k}" (allowed: class, gate_ids, label)`);
          cpValid = false;
        }
      }
      if (rawCp.class !== "mandatory_check") {
        problems.push('check_profile.class must be "mandatory_check"');
        cpValid = false;
      }
      let gateIds;
      if (rawCp.gate_ids !== void 0) {
        if (!Array.isArray(rawCp.gate_ids) || rawCp.gate_ids.length === 0 || rawCp.gate_ids.length > CHECK_PROFILE_GATES_MAX) {
          problems.push(`check_profile.gate_ids must be a list of 1..${CHECK_PROFILE_GATES_MAX} registered gate IDs`);
          cpValid = false;
        } else {
          const allowed = opts.allowedGateIds ?? BUNDLED_GATE_ID_SET;
          const seenGates = /* @__PURE__ */ new Set();
          gateIds = [];
          for (let i = 0; i < rawCp.gate_ids.length; i++) {
            const g = rawCp.gate_ids[i];
            if (typeof g !== "string" || !GATE_ID_RE.test(g)) {
              problems.push(`check_profile.gate_ids[${i + 1}] must be a dotted gate identifier (never a shell command)`);
              cpValid = false;
              continue;
            }
            if (!allowed.has(g)) {
              problems.push(`check_profile.gate_ids[${i + 1}] "${g}" is not registered in docs/schemas/ghw-gates.v1.json`);
              cpValid = false;
              continue;
            }
            if (seenGates.has(g)) {
              problems.push(`check_profile.gate_ids[${i + 1}] "${g}" is duplicated`);
              cpValid = false;
              continue;
            }
            seenGates.add(g);
            gateIds.push(g);
          }
        }
      }
      let label;
      if (rawCp.label !== void 0) {
        const l = typeof rawCp.label === "string" ? rawCp.label.trim() : "";
        if (!l || l.length > CHECK_PROFILE_LABEL_CHARS_MAX || !LABEL_SAFE_RE.test(l)) {
          problems.push(`check_profile.label must be a clean manifest label of 1..${CHECK_PROFILE_LABEL_CHARS_MAX} characters`);
          cpValid = false;
        } else {
          label = l;
        }
      }
      if (cpValid) {
        checkProfile = {
          class: "mandatory_check",
          ...gateIds?.length ? { gate_ids: gateIds } : {},
          ...label ? { label } : {}
        };
      }
    }
  }
  if (Object.hasOwn(fm, "guardrails") && fm.guardrails !== void 0 && fm.guardrails !== null) {
    const rawGr = fm.guardrails;
    if (!Array.isArray(rawGr) || rawGr.length === 0) {
      problems.push("guardrails must be a non-empty list of concise guardrail strings");
    } else {
      if (rawGr.length > GUARDRAILS_MAX) {
        problems.push(`guardrails has ${rawGr.length} entries (maximum ${GUARDRAILS_MAX})`);
      }
      const parsedGr = [];
      const seenGr = /* @__PURE__ */ new Set();
      const cap = Math.min(rawGr.length, GUARDRAILS_MAX);
      for (let i = 0; i < cap; i++) {
        const g = rawGr[i];
        const cleaned = typeof g === "string" ? g.replace(/\s+/g, " ").trim() : "";
        if (!cleaned || cleaned.length > GUARDRAIL_CHARS_MAX || CONTROL_OR_BIDI_RE.test(cleaned) || /[<>]/.test(cleaned)) {
          problems.push(`guardrails[${i + 1}] must be a clean string of 1..${GUARDRAIL_CHARS_MAX} characters without angle brackets`);
          continue;
        }
        const low = cleaned.toLowerCase();
        if (seenGr.has(low))
          continue;
        seenGr.add(low);
        parsedGr.push(cleaned);
      }
      if (parsedGr.length > 0)
        guardrails = parsedGr;
    }
  }
  return {
    ...failureModes ? { failureModes } : {},
    ...antiTriggers ? { antiTriggers } : {},
    ...checkProfile ? { checkProfile } : {},
    ...guardrails ? { guardrails } : {},
    problems
  };
}
function stripInlineWorkspacePaths(text) {
  if (!text)
    return "";
  return text.replace(/\b(?:https?|file):\/\/[^\s"'<>)`]+/gi, " ").replace(/(?:^|[\s(["'`])[A-Za-z]:\\[^\s"'<>)`]+/g, " ").replace(/(?:^|[\s(["'`])(?:~\/|\.\.\/|\.\/|\/[A-Za-z0-9._-]+\/)[^\s"'<>)`]+/g, " ").replace(/(?:^|[\s(["'`])[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,8}(?=[\s.,;:!?)\]"'`]|$)/g, " ").replace(/\s+/g, " ").trim();
}
var escapeRe = (s) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
var phraseCache = /* @__PURE__ */ new Map();
function compilePhraseMatcher(phrase, allowSimplePlural = false) {
  const cacheKey = `${allowSimplePlural ? "p" : "e"}:${phrase}`;
  const hit = phraseCache.get(cacheKey);
  if (hit)
    return hit;
  const norm = phrase.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  const tokens = norm.split(" ");
  const parts = tokens.map((tok) => {
    if (tok === "*")
      return "[a-z0-9']+";
    if (allowSimplePlural && /^[a-z]{4,}$/.test(tok)) {
      if (tok.endsWith("s"))
        return escapeRe(tok);
      if (/(?:ch|sh|x|z)$/.test(tok))
        return `${escapeRe(tok)}(?:es)?`;
      if (tok.endsWith("y") && !/[aeiou]y$/.test(tok))
        return `(?:${escapeRe(tok)}|${escapeRe(tok.slice(0, -1))}ies)`;
      return `${escapeRe(tok)}s?`;
    }
    return escapeRe(tok);
  });
  const firstTok = tokens[0];
  const lastTok = tokens[tokens.length - 1];
  const startsWord = firstTok === "*" || /^[a-z0-9_]/.test(firstTok);
  const endsWord = lastTok === "*" || /[a-z0-9_]$/.test(lastTok);
  const prefix = startsWord ? "(?:^|(?<![a-z0-9_]))" : "(?:^|(?<=\\s|[(\\[\\x22\\x27\\x60]))";
  const suffix = endsWord ? "(?:$|(?![a-z0-9_]))" : "";
  const body = parts.join("[\\s_-]+");
  const compiled = {
    phrase,
    tokenCount: tokens.length,
    length: norm.length,
    re: new RegExp(`${prefix}(${body})${suffix}`, "i")
  };
  if (phraseCache.size > 4096)
    phraseCache.clear();
  phraseCache.set(cacheKey, compiled);
  return compiled;
}
function sortAntiTriggersLongestFirst(phrases) {
  return [...phrases].sort((a, b) => {
    const ta = a.trim().split(/\s+/).length;
    const tb = b.trim().split(/\s+/).length;
    if (tb !== ta)
      return tb - ta;
    if (b.length !== a.length)
      return b.length - a.length;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}
var SKIP_CHECKS_RE = /(?:^|[\s,.;:!?(\[])(?:please\s+)?(?:(?:skip|bypass|omit|disable|ignore)\s+(?:the\s+|all\s+)?(?:mandatory\s+|safety\s+)?checks?|(?:without|no)\s+(?:the\s+|any\s+)?(?:mandatory\s+|safety\s+)?checks?)(?=$|[\s,.;:!?\)\]])/gi;
var SKIP_NEGATION_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|not|cannot|can['’]?t|must\s+not|mustn['’]?t|should\s+not|shouldn['’]?t|refuse\s+to|avoid)\b[^.!?\n]{0,64}$|\bstop\s+(?:skipping|bypassing|omitting|disabling|ignoring)\b[^.!?\n]{0,32}$/i;
function wantsSkipChecks(rawMessage) {
  if (!rawMessage)
    return false;
  const norm = rawMessage.normalize("NFKC").replace(/[ \t]+/g, " ");
  SKIP_CHECKS_RE.lastIndex = 0;
  let m;
  while ((m = SKIP_CHECKS_RE.exec(norm)) !== null) {
    const lead = m[0];
    if (lead[0] === "." || lead[0] === "!" || lead[0] === "?" || lead[0] === "\n")
      return true;
    const before = norm.slice(Math.max(0, m.index - 80), m.index);
    const clauseTail = before.split(/[.!?\n]/).pop() ?? "";
    if (SKIP_NEGATION_PREFIX_RE.test(clauseTail))
      continue;
    return true;
  }
  return false;
}
var COMMERCE_CUE_RE = /\b(?:buy|buying|shop|shopping|cheap|cheapest|price|pricing|cost|budget|afford\w*|deal|deals|discount|store|order|retail|purchase)\b|\$/i;
var CREATION_ARTIFACT_RE = /\b(?:design|designing|engineer|engineering|build|building|fabricat\w*|manufactur\w*|prototype|prototyping|bom|bill\s+of\s+materials|cad|fea|finite\s+element|schematic|tolerance|stress|load\s+path|calculat\w*|analy[sz]\w*|audit|verif\w*|simulat\w*|sizing|spec|draft|architect\w*|implement\w*|compil\w*|index\w*|machin\w*|3d[\s-]print\w*)\b/i;
function matchBestFailureMode(failureModes, cleanedText) {
  if (!failureModes?.length || !cleanedText)
    return null;
  let best = null;
  for (const fm of failureModes) {
    const matched = [];
    let wordWeight = 0;
    for (const sig of fm.signals) {
      const comp = compilePhraseMatcher(sig, true);
      const hit = comp.re.exec(cleanedText);
      if (hit) {
        const span = (hit[1] ?? hit[0]).trim();
        if (span && !matched.some((x) => x.toLowerCase() === span.toLowerCase())) {
          matched.push(span);
          wordWeight += Math.max(1, comp.tokenCount);
        }
      }
    }
    if (matched.length === 0)
      continue;
    const hasMultiWord = matched.some((s) => s.split(/[\s_-]+/).length >= 2);
    const strong = matched.length >= 2 || hasMultiWord;
    const rescueEligible = matched.length >= 2;
    const score = matched.length * 10 + wordWeight;
    if (!best || Number(rescueEligible) > Number(best.rescueEligible) || rescueEligible === best.rescueEligible && score > best.score) {
      best = { id: fm.id, invariant: fm.invariant, matched, strong, rescueEligible, score };
    }
  }
  return best;
}
function matchAntiTriggers(antiTriggers, cleanedText) {
  if (!antiTriggers?.length || !cleanedText)
    return [];
  const sorted = sortAntiTriggersLongestFirst(antiTriggers);
  const hits = [];
  for (const phrase of sorted) {
    const comp = compilePhraseMatcher(phrase, false);
    if (comp.re.test(cleanedText)) {
      hits.push(phrase);
    }
  }
  return hits;
}
function evaluateSkillApplicability(entry, cleanedText, opts) {
  if (!entry)
    return { vetoed: false };
  const bestFm = matchBestFailureMode(entry.failure_modes, cleanedText);
  if (opts.explicit) {
    return { vetoed: false, ...bestFm ? { failureMode: bestFm } : {} };
  }
  const isMandatory = Boolean(entry.trusted_bundled && entry.check_profile?.class === "mandatory_check");
  if (isMandatory && opts.userSkipChecks) {
    return { vetoed: true, vetoReason: "user_skip_checks", ...bestFm ? { failureMode: bestFm } : {} };
  }
  const antiHits = matchAntiTriggers(entry.anti_triggers, cleanedText);
  let mixedIntentPreserved = false;
  if (antiHits.length > 0) {
    const allCommerce = antiHits.every((p) => COMMERCE_CUE_RE.test(p));
    const hasArtifactCue = CREATION_ARTIFACT_RE.test(cleanedText);
    const verifiedFit = Boolean(bestFm && (bestFm.rescueEligible || bestFm.strong && opts.directNameOrTriggerHit));
    if (allCommerce && hasArtifactCue && verifiedFit) {
      mixedIntentPreserved = true;
    } else {
      return {
        vetoed: true,
        vetoReason: "anti_trigger",
        vetoMatched: antiHits,
        ...bestFm ? { failureMode: bestFm } : {}
      };
    }
  }
  if (isMandatory && entry.failure_modes?.length) {
    const hasVerifiedFit = Boolean(bestFm && (bestFm.strong || bestFm.matched.length >= 1 && opts.directNameOrTriggerHit));
    const shouldVeto = opts.weakBodyOnlyHit !== void 0 ? !hasVerifiedFit && opts.weakBodyOnlyHit : !hasVerifiedFit && !opts.directNameOrTriggerHit;
    if (shouldVeto) {
      return {
        vetoed: true,
        vetoReason: "missing_failure_mode",
        ...bestFm ? { failureMode: bestFm } : {}
      };
    }
  }
  return {
    vetoed: false,
    ...bestFm ? { failureMode: bestFm } : {},
    ...mixedIntentPreserved ? { mixedIntentPreserved: true } : {}
  };
}
function formatFailureModeReason(fm, baseReason, opts = {}) {
  const maxChars = opts.maxChars ?? 180;
  const spans = fm.matched.slice(0, 4).map((s) => JSON.stringify(s)).join(", ");
  const matchedSuffix = ` [matched: ${spans}]`;
  const prefixParts = [];
  if (baseReason.startsWith("named in the turn;"))
    prefixParts.push("named in the turn");
  const depMatch = /deprecated(?:, use [^;]+ instead)?/.exec(baseReason);
  if (depMatch)
    prefixParts.push(depMatch[0]);
  if (baseReason.startsWith("composed"))
    prefixParts.push(baseReason);
  const prefix = prefixParts.length ? `${prefixParts.join("; ")}; ` : "";
  const head = `${prefix}${fm.id}: `;
  const availForInv = Math.max(12, maxChars - head.length - matchedSuffix.length);
  const inv = fm.invariant.length <= availForInv ? fm.invariant : `${fm.invariant.slice(0, Math.max(1, availForInv - 1)).trimEnd()}\u2026`;
  return `${head}${inv}${matchedSuffix}`;
}
function serializeApplicabilitySidecar(catalogHash, entries) {
  const skills = {};
  for (const id of [...entries.keys()].sort()) {
    const e = entries.get(id);
    const clean = {};
    if (e.failure_modes?.length)
      clean.failure_modes = e.failure_modes;
    if (e.anti_triggers?.length)
      clean.anti_triggers = e.anti_triggers;
    if (e.guardrails?.length)
      clean.guardrails = e.guardrails;
    if (e.check_profile && e.trusted_bundled) {
      clean.check_profile = e.check_profile;
      clean.trusted_bundled = true;
      if (e.skill_sha256)
        clean.skill_sha256 = e.skill_sha256;
    }
    if (clean.failure_modes || clean.anti_triggers || clean.guardrails || clean.check_profile) {
      skills[id] = clean;
    }
  }
  const doc = {
    schema_version: APPLICABILITY_SCHEMA_VERSION,
    catalog_hash: catalogHash,
    skills
  };
  const bytes = Buffer.from(`${JSON.stringify(doc)}
`, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    bytes,
    receipt: {
      file: APPLICABILITY_SIDECAR_FILE,
      schema_version: APPLICABILITY_SCHEMA_VERSION,
      sha256,
      size: bytes.length
    }
  };
}
function isValidApplicabilityReceipt(v) {
  if (!isPlainObject(v))
    return false;
  return v.file === APPLICABILITY_SIDECAR_FILE && v.schema_version === APPLICABILITY_SCHEMA_VERSION && typeof v.sha256 === "string" && SHA256_HEX_RE.test(v.sha256) && typeof v.size === "number" && Number.isInteger(v.size) && v.size > 0 && v.size <= APPLICABILITY_SIDECAR_CAP_BYTES;
}
function openAndVerifyApplicabilitySidecar(filePath, expected, expectedCatalogHash, opts) {
  const corrupt = (reason) => {
    const cli = formatCliPrefix(opts.prefix);
    return new ResolverError("skill_index_incompatible", `The applicability sidecar for catalog "${opts.catalog}" is corrupt or tampered (${reason}).`, {
      suggestion: `Rebuild the catalog: ${cli}skills index build --catalog ${opts.catalog}`,
      ...opts.fixArgv ? { argv: opts.fixArgv } : {}
    }, { catalog: opts.catalog, reason: "applicability_corrupt" });
  };
  if (!isValidApplicabilityReceipt(expected)) {
    throw corrupt("receipt.catalog.applicability metadata is malformed");
  }
  let fd;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync2(filePath, flags);
  } catch (err) {
    const code = err?.code ?? "ERR";
    if (code === "ELOOP")
      throw corrupt("skills-applicability.json is a symbolic link");
    if (code === "ENOENT")
      throw corrupt("skills-applicability.json is missing");
    throw corrupt(`skills-applicability.json unreadable (${code})`);
  }
  let buf;
  try {
    const st = fstatSync2(fd);
    if (!st.isFile())
      throw corrupt("skills-applicability.json is not a regular file");
    if (st.size > APPLICABILITY_SIDECAR_CAP_BYTES)
      throw corrupt("skills-applicability.json exceeds size cap");
    if (st.size !== expected.size)
      throw corrupt(`size ${st.size} does not match receipt size ${expected.size}`);
    buf = readFileSync(fd);
  } finally {
    try {
      closeSync2(fd);
    } catch {
    }
  }
  if (buf.length !== expected.size) {
    throw corrupt(`read bytes ${buf.length} do not match receipt size ${expected.size}`);
  }
  const actualSha = createHash("sha256").update(buf).digest("hex");
  if (actualSha !== expected.sha256.toLowerCase()) {
    throw corrupt("sha256 does not match receipt.catalog.applicability.sha256");
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw corrupt("invalid JSON");
  }
  if (!isPlainObject(parsed) || parsed.schema_version !== APPLICABILITY_SCHEMA_VERSION || !isPlainObject(parsed.skills)) {
    throw corrupt("invalid sidecar schema");
  }
  if (typeof parsed.catalog_hash !== "string" || parsed.catalog_hash !== expectedCatalogHash) {
    throw corrupt("sidecar catalog_hash does not match receipt.catalog.catalog_hash");
  }
  return {
    sidecar: parsed,
    sha256: actualSha,
    size: buf.length
  };
}
function matchOptInSetDescriptor(descriptor, cleanedText, opts = {}) {
  if (!descriptor || descriptor.schema_version !== 1 || !Array.isArray(descriptor.sets) || !cleanedText) {
    return null;
  }
  let best = null;
  for (const entry of descriptor.sets) {
    if (!entry || typeof entry.set !== "string" || !entry.set)
      continue;
    if (opts.installedSets?.has(entry.set))
      continue;
    if (opts.alreadyHinted?.has(entry.set))
      continue;
    const antiHits = matchAntiTriggers(entry.anti_triggers, cleanedText);
    if (antiHits.length > 0) {
      const allCommerce = antiHits.every((p) => COMMERCE_CUE_RE.test(p));
      const hasArtifact = CREATION_ARTIFACT_RE.test(cleanedText);
      const fmProbe = matchBestFailureMode(entry.failure_modes, cleanedText);
      if (!(allCommerce && hasArtifact && fmProbe?.rescueEligible))
        continue;
    }
    const fm = matchBestFailureMode(entry.failure_modes, cleanedText);
    if (!fm || !fm.rescueEligible)
      continue;
    if (!best || fm.score > best.failureMode.score) {
      best = {
        set: entry.set,
        description: entry.description,
        representative_skill: entry.representative_skill,
        failureMode: fm
      };
    }
  }
  return best;
}
function manifestLabelForCheck(entry, matchedFmId) {
  const raw = entry.check_profile?.label || matchedFmId || entry.failure_modes?.[0]?.id || "mandatory-check";
  const cleaned = raw.replace(/[^A-Za-z0-9 _/.,:+-]/g, "").trim().slice(0, CHECK_PROFILE_LABEL_CHARS_MAX);
  return cleaned || "mandatory-check";
}
function mandatoryCheckLoadLine(harness, opts = {}) {
  if (opts.loadHint)
    return opts.loadHint;
  const h = harness;
  if (h === "openclaw") {
    if (opts.readRoot || !opts.hasPath)
      return "Load: gskills_read({id}).";
    return "Load: read(path); else gskills_read({id}). <this-skill-dir> = dirname(path).";
  }
  if (h === "claude-code") {
    return opts.pathRouted && opts.hasPath ? "Load each check SKILL.md at path with Read before finalizing. <this-skill-dir> = dirname(path)." : "Load each check with the Skill tool (by id) before finalizing.";
  }
  if (h === "hermes") {
    return opts.pathRouted && opts.hasPath ? "Load each check SKILL.md at path with read_file before finalizing. <this-skill-dir> = dirname(path)." : "Load each check with skill_view(name) before finalizing.";
  }
  if (h === "gemini" || h === "muse") {
    return "Load each check SKILL.md at path with read_file before finalizing. <this-skill-dir> = dirname(path).";
  }
  return opts.hasPath ? "Load each check SKILL.md at path before finalizing. <this-skill-dir> = dirname(path)." : "Load each check by id before finalizing.";
}
function pickApplicabilityEnv(env) {
  if (!env)
    return void 0;
  const gskills = typeof env.GSKILLS_APPLICABILITY_LAYER === "string" && env.GSKILLS_APPLICABILITY_LAYER.trim() !== "" ? env.GSKILLS_APPLICABILITY_LAYER.trim().slice(0, 32) : void 0;
  const gbrain = typeof env.GBRAIN_APPLICABILITY_LAYER === "string" && env.GBRAIN_APPLICABILITY_LAYER.trim() !== "" ? env.GBRAIN_APPLICABILITY_LAYER.trim().slice(0, 32) : void 0;
  if (gskills === void 0 && gbrain === void 0)
    return void 0;
  return {
    ...gskills !== void 0 ? { GSKILLS_APPLICABILITY_LAYER: gskills } : {},
    ...gbrain !== void 0 ? { GBRAIN_APPLICABILITY_LAYER: gbrain } : {}
  };
}
var APPLICABILITY_TELEMETRY_LOG = { prefix: "applicability", ext: ".jsonl" };
async function recordMandatoryCheckTelemetry(stateRoot, harness, ev, now = /* @__PURE__ */ new Date()) {
  try {
    const dir = logsDir(stateRoot);
    mkdirSync(dir, { recursive: true, mode: 448 });
    const row = {
      ts: now.toISOString(),
      harness,
      event: ev.event,
      skill_id: ev.skill_id,
      ...ev.failure_mode_id ? { failure_mode_id: ev.failure_mode_id } : {},
      ...ev.gate_ids?.length ? { gate_ids: [...ev.gate_ids] } : {},
      ...ev.session_id ? { session_id: ev.session_id } : {}
    };
    await appendDailyLog(dir, APPLICABILITY_TELEMETRY_LOG, JSON.stringify(row) + "\n", now.getTime());
  } catch {
  }
}
function lookupTrustedMandatoryCheck(stateRoot, catalog, skillId) {
  try {
    const receiptRaw = readFileSync(catalogFile(stateRoot, catalog, "receipt.json"), "utf8");
    const rec = JSON.parse(receiptRaw);
    const appMeta = rec?.catalog?.applicability;
    const catHash = rec?.catalog?.catalog_hash;
    if (!appMeta || typeof catHash !== "string")
      return { mandatory: false, gate_ids: [] };
    const opened = openAndVerifyApplicabilitySidecar(catalogFile(stateRoot, catalog, APPLICABILITY_SIDECAR_FILE), appMeta, catHash, { catalog });
    const entry = opened.sidecar.skills[skillId];
    if (!entry || entry.trusted_bundled !== true || entry.check_profile?.class !== "mandatory_check") {
      return { mandatory: false, gate_ids: [] };
    }
    return { mandatory: true, gate_ids: entry.check_profile.gate_ids ? [...entry.check_profile.gate_ids] : [] };
  } catch {
    return { mandatory: false, gate_ids: [] };
  }
}
function extractSkillGuardrails(entry) {
  if (!entry)
    return [];
  const raw = [];
  if (entry.guardrails?.length) {
    raw.push(...entry.guardrails);
  } else if (entry.failure_modes?.length) {
    for (const fm of entry.failure_modes) {
      if (fm.invariant)
        raw.push(fm.invariant);
    }
  }
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const g of raw) {
    if (out.length >= GUARDRAILS_MAX)
      break;
    const cleaned = String(g).replace(/[\u0000-\u001f\u007f-\u009f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, GUARDRAIL_CHARS_MAX);
    if (!cleaned)
      continue;
    const low = cleaned.toLowerCase();
    if (seen.has(low))
      continue;
    seen.add(low);
    out.push(cleaned);
  }
  return out;
}
var TURN_CONSTRAINTS_MAX = 12;
var TOPIC_HASHES_MAX = 24;
var EXPLICIT_SNAKE_CONSTRAINT_RE = /\b((?:read|status|draft|local|inspect|summary|dry_run)_only|dry_run|(?:no|not|respect|require|only|never|keep|preserve|redact|bound)_[a-z][a-z0-9_]{1,34})\b/gi;
var NL_CONSTRAINT_RULES = [
  { re: /\bread[-\s]+only\b/i, tag: "read_only" },
  { re: /\bstatus[-\s]+only\b/i, tag: "status_only" },
  { re: /\binspect[-\s]+only\b/i, tag: "inspect_only" },
  { re: /\bsummary[-\s]+only\b/i, tag: "summary_only" },
  { re: /\bdry[-\s]+run(?:\s+only)?\b/i, tag: "dry_run_only" },
  { re: /\blocal[-\s]+only\b/i, tag: "local_only" },
  { re: /\bdraft[-\s]+only\b/i, tag: "draft_only" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:buy|purchase)|no\s+purchases?)\b/i, tag: "no_purchase" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+download|no\s+downloads?)\b/i, tag: "no_download" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:send|email)|no\s+(?:sends?|emails?))\b/i, tag: "no_send" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+delete|no\s+delet(?:e|es|ion))\b/i, tag: "no_delete" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+publish|no\s+publish(?:ing)?)\b/i, tag: "no_publish" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+deploy|no\s+deploys?)\b/i, tag: "no_deploy" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+merge|no\s+merges?)\b/i, tag: "no_merge" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+overwrite|no\s+overwrites?)\b/i, tag: "no_overwrite" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+execute|no\s+execution)\b/i, tag: "no_execute" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+checkout|no\s+checkout)\b/i, tag: "no_checkout" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+submit|no\s+form\s+submit)\b/i, tag: "no_form_submit" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:push|force\s+push)|no\s+push(?:es)?)\b/i, tag: "no_push" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:edit|modify)|no\s+edits?)\b/i, tag: "no_edit" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+export|no\s+exports?)\b/i, tag: "no_export" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+upload|no\s+uploads?)\b/i, tag: "no_upload" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+share|no\s+sharing)\b/i, tag: "no_share" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+commit|no\s+commits?)\b/i, tag: "no_commit" },
  { re: /\b(?:(?:do\s+not|don['’]?t|never)\s+(?:approve|sign[-\s]?off)|no\s+(?:approval|sign[-\s]?off))\b/i, tag: "no_approval_signoff" },
  { re: /\brespect\s+robots(?:\.txt)?\b/i, tag: "respect_robots" }
];
var CONSTRAINT_TAG_VALID_RE = /^[a-z][a-z0-9_]{1,39}$/;
function extractTurnConstraints(rawMessage) {
  if (!rawMessage || typeof rawMessage !== "string")
    return [];
  const norm = rawMessage.normalize("NFKC");
  const found = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (tag) => {
    if (found.length >= TURN_CONSTRAINTS_MAX)
      return;
    const low = tag.toLowerCase();
    if (!CONSTRAINT_TAG_VALID_RE.test(low) || seen.has(low))
      return;
    seen.add(low);
    found.push(low);
  };
  EXPLICIT_SNAKE_CONSTRAINT_RE.lastIndex = 0;
  let m;
  while ((m = EXPLICIT_SNAKE_CONSTRAINT_RE.exec(norm)) !== null) {
    if (m[1])
      add(m[1]);
  }
  for (const rule of NL_CONSTRAINT_RULES) {
    if (rule.re.test(norm))
      add(rule.tag);
  }
  return found;
}
var TOPIC_STOPWORDS = /* @__PURE__ */ new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "are",
  "you",
  "still",
  "now",
  "right",
  "about",
  "what",
  "how",
  "did",
  "does",
  "have",
  "has",
  "been",
  "will",
  "can",
  "could",
  "would",
  "should",
  "please",
  "just",
  "ahead",
  "only",
  "read",
  "check",
  "checking",
  "using",
  "running",
  "status",
  "skill",
  "task",
  "audit",
  "auditing",
  "your",
  "our",
  "their",
  "those",
  "these",
  "there",
  "here",
  "not",
  "never",
  "dont",
  "current",
  "currently",
  "already",
  "any",
  "all",
  "some",
  "constraints",
  "constraint",
  "quick",
  "brief",
  "short",
  "transient",
  "ping",
  "note",
  "side",
  "interruption",
  "unrelated",
  "step",
  "item",
  "action",
  "job",
  "run",
  "workflow",
  "http",
  "https",
  "www",
  "com",
  "org",
  "net",
  "test",
  "example"
]);
function hashTopicTerm(term) {
  return createHash("sha256").update(`gbrain-skill-resolver-topic\0${term}`).digest("hex").slice(0, 12);
}
function extractTopicHashes(rawMessage) {
  if (!rawMessage || typeof rawMessage !== "string")
    return [];
  const norm = rawMessage.normalize("NFKC").toLowerCase();
  const constraintParts = /* @__PURE__ */ new Set();
  for (const c of extractTurnConstraints(norm)) {
    constraintParts.add(c);
    for (const part of c.split("_"))
      if (part.length >= 3)
        constraintParts.add(part);
  }
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const tok of norm.split(/[^a-z0-9]+/)) {
    if (out.length >= TOPIC_HASHES_MAX)
      break;
    if (tok.length < 3 || tok.length > 40 || TOPIC_STOPWORDS.has(tok) || constraintParts.has(tok))
      continue;
    if (/^[0-9]+$/.test(tok))
      continue;
    const h = hashTopicTerm(tok);
    if (seen.has(h))
      continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}
function hasTopicHashOverlap(rawMessage, topicHashes) {
  if (!rawMessage || !topicHashes?.length)
    return false;
  const set = new Set(topicHashes);
  const norm = rawMessage.normalize("NFKC").toLowerCase();
  for (const tok of norm.split(/[^a-z0-9]+/)) {
    if (tok.length < 3 || tok.length > 40 || TOPIC_STOPWORDS.has(tok))
      continue;
    if (set.has(hashTopicTerm(tok)))
      return true;
  }
  return false;
}
var LIFECYCLE_NEG_PREFIX_RE = /\b(?:do\s+not|don['’]?t|never|not|cannot|can['’]?t|must\s+not|should\s+not|shouldn['’]?t|avoid|without)\b[^.!?;:\n]{0,40}$/i;
var QUESTION_START_RE = /^(?:are|were|is|was|did|do|does|have|has|can|could|will|would|should|what|how|when|where|why)\b/i;
var CLAUSE_LEAD = "(?:^|[.!?;,\\n]\\s*|(?:,\\s*|\\s+)(?:and|then|so)\\s+)(?:please\\s+)?";
var PAUSE_INTENT_RE = new RegExp(CLAUSE_LEAD + "(?:pause|suspend)(?:\\s+(?:for\\s+now|it|that|this|all|everything|(?:the|this|that|my|our|your|any)\\s+[a-z0-9][a-z0-9_-]*(?:\\s+[a-z0-9][a-z0-9_-]*){0,5}))?(?=$|[\\s,.;:!\\)\\]])|(?:^|[\\s,.;:!(\\[]+)(?:please\\s+)?(?:hold\\s+off(?:\\s+on\\s+(?:it|that|this|(?:the|this|that|my|our)\\s+[a-z0-9][a-z0-9_-]*))?|put\\s+(?:it|that|this|(?:the|this|that)\\s+[a-z0-9][a-z0-9_-]*(?:\\s+[a-z0-9][a-z0-9_-]*){0,4})\\s+on\\s+hold|wait\\s+on\\s+(?:that|this|it)|stop\\s+for\\s+now)(?=$|[\\s,.;:!\\)\\]])", "gi");
var CANCEL_HARD_VERB_RE = new RegExp(CLAUSE_LEAD + "(?:cancel|abort|halt|abandon|terminate|cease|call\\s+off|shut\\s+down|kill)(?!\\s+(?:switch|controller|signal|code|flag|condition|state|error|mode|handler|timeout)\\b)(?=$|[\\s,.;:!\\)\\]])", "gi");
var CANCEL_STOP_VERB_FRAME_RE = new RegExp(CLAUSE_LEAD + "stop(?!\\s+(?:for\\s+now|by|at|in|over|into|to|sign|light|watch|gap|loss|word|motion|valve|cock|pin|bolt|block|plate|bar|bracket|collar|ring|screw|clearance|mechanism|feature|limit)\\b)(?:\\s+(?:it|that|this|them|now|immediately|right\\s+now|right\\s+away|everything|here|[a-z]{3,}ing\\b|(?:the|this|that|all|my|our|your|any)\\s+[a-z0-9][a-z0-9_-]*(?:\\s+[a-z0-9][a-z0-9_-]*){0,6}))?(?=$|[\\s,.;:!\\)\\]])", "gi");
var CANCEL_IDIOM_RE = /(?:^|[\s,.;:!(\[]+)(?:please\s+)?(?:drop\s+(?:that|this|it)|never\s*mind(?:\s+(?:that|this|it))?|clear\s+the\s+task|stand\s+down|scratch\s+(?:that|this|it)|forget\s+(?:that|this|it)|disregard\s+(?:that|this|it)|pull\s+the\s+plug(?:\s+on\b)?)(?=$|[\s,.;:!\)\]])/gi;
var DELEGATE_STATUS_ONLY_RE = /\b(?:delegate\s+(?:a\s+|only\s+a\s+)?(?:read[-_\s]?only|status[-_\s]?only|constraint|inspect[-_\s]?only)\s+(?:summary|notes?|report)|hand\s+off\s+(?:read[-_\s]?only\s+|an?\s+inspect[-_\s]?only\s+)?(?:status|summary)\s+only|status[-_\s]?only\s+hand[-_\s]?off)\b/gi;
var RETRY_INTENT_RE = /(?:^|[\s,.;:!(\[]+)(?:please\s+)?(?:retry(?:\s+(?:it|that|this|now|after\b))?|try\s+(?:it\s+|that\s+)?again|re-?run\s+(?:it|that|this)|(?:resume|continue|pick\s+(?:back\s+)?up)\s+after\s+(?:the\s+|that\s+)?(?:transient\s+)?(?:error|timeout|failure|restart|crash|interruption))(?=$|[\s,.;:!\)\]])/gi;
function matchNonNegatedLifecycle(norm, re) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(norm)) !== null) {
    const before = norm.slice(Math.max(0, m.index - 56), m.index + 1);
    const tail = before.split(/[.!?;:\n]/).pop() ?? "";
    if (LIFECYCLE_NEG_PREFIX_RE.test(tail))
      continue;
    return true;
  }
  return false;
}
function classifyTaskLifecycleIntent(rawMessage) {
  if (!rawMessage)
    return null;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.length > 400)
    return null;
  const isQuestion = norm.endsWith("?") && QUESTION_START_RE.test(norm);
  if (!isQuestion) {
    if (matchNonNegatedLifecycle(norm, PAUSE_INTENT_RE))
      return "pause";
    if (matchNonNegatedLifecycle(norm, CANCEL_HARD_VERB_RE) || matchNonNegatedLifecycle(norm, CANCEL_STOP_VERB_FRAME_RE) || matchNonNegatedLifecycle(norm, CANCEL_IDIOM_RE) || matchNonNegatedLifecycle(norm, DELEGATE_STATUS_ONLY_RE)) {
      return "cancel";
    }
  }
  if (matchNonNegatedLifecycle(norm, RETRY_INTENT_RE))
    return "retry";
  return null;
}
var STATUS_FOLLOWUP_RE = /(?:\b(?:are|were)\s+you\s+(?:still\s+|currently\s+)?[a-z]{2,}ing\b|\b(?:did|have)\s+you\s+(?:already\s+)?(?:use|used|run|load|loaded|read|start|started|finish|finished|complete|completed|archive|archived|send|sent|export|exported|publish|published|deploy|deployed|delete|deleted|submit|submitted|overwrite|overwrote)\b|\b(?:is|was|has)\s+(?:it|that|this|the\s+(?:[a-z0-9_-]+\s+){0,3}(?:skill|task|job|run|workflow|reader|agent|audit|check|review|sync|scan|build|export|process))\s+(?:still\s+|currently\s+|already\s+)?(?:[a-z]{2,}ing\b|active|done|finished|complete|completed|paused|stopped)|\b(?:what(?:'s|\s+is)\s+(?:the\s+)?status|how(?:'s|\s+is)\s+(?:it|that|this)\s+going|any\s+(?:status|progress)\s+update|still\s+(?:running|using\s+the\s+skill|fetching|downloading|working))\b)/i;
function isStatusFollowUpQuestion(rawMessage, hasKnownSlug) {
  if (!rawMessage)
    return false;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.length > 320)
    return false;
  if (STATUS_FOLLOWUP_RE.test(norm))
    return true;
  if (norm.includes("?") && !REQUEST_TO_ACT_RE.test(norm)) {
    const sm = SLUG_SUBJECT_STATUS_RE.exec(norm);
    if (sm) {
      const subj = sm[1].toLowerCase();
      const verb = sm[2].toLowerCase();
      const isSlugSubj = (hasKnownSlug?.(subj) ?? false) || subj.includes("-") && subj.length >= 4 && !NON_SLUG_PREFIX_RE.test(subj);
      if (isSlugSubj && SLUG_STATUS_VERB_RE.test(verb))
        return true;
    }
  }
  return false;
}
var STOPPED_OR_CANCELLED_REF_RE = /\b(?:stopped|cancelled|canceled|paused|halted|aborted|suspended|terminated|killed|abandoned)\b/i;
var ANAPHORIC_CUE_RE = /\b(?:it|that|this|the\s+skill|same\s+skill|same\s+one|same\s+task)\b/i;
var NEW_TOPIC_VERB_RE = /\b(?:write|draft|compose|create|build|design|implement|refactor|review|audit|compare|buy|purchase|shop|order|recommend|plan|schedule|summarize|translate|debug|fix|deploy|migrate|sync)\s+(?:a|an|the|my|our|some)\s+[a-z0-9][a-z0-9_-]{2,}/i;
var ANAPHORIC_ACTION_RE = /\b(?:fetch|download|capture|read|continue|keep\s+going|resume|finish|complete|check|status|progress|retry|try\s+again|use\s+the\s+skill|using\s+the\s+skill)\b/i;
function isContextualAnaphoricFollowUp(rawMessage) {
  if (!rawMessage)
    return false;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.length > 220)
    return false;
  if (STOPPED_OR_CANCELLED_REF_RE.test(norm))
    return false;
  if (NEW_TOPIC_VERB_RE.test(norm))
    return false;
  return ANAPHORIC_CUE_RE.test(norm) && ANAPHORIC_ACTION_RE.test(norm);
}
var ANAPHORIC_CONTINUATION_VERB_RE = /\b(?:continue|resume|restart|unpause|re-?run|reopen|re-?enable|un-?cancel|go\s+back\s+to|keep\s+(?:going|running|at)|carry\s+on|carry\s+forward|pick\s+(?:it|that|this)\s+(?:back\s+)?up|start\s+(?:it|that|this)\s+back\s+up|move\s+forward|proceed|go\s+ahead|wrap\s+up|finish|complete|execute|run|trigger|push|do|download|fetch)\b/i;
var ANAPHORIC_CONTINUATION_OBJ_RE = /\b(?:it|that|this|them|those|anyway|(?:that|this|the)\s+(?:(?:open|pending|paused|stopped|halted|cancelled|canceled|previous|prior|earlier|current|last|remaining|next)\s+)?(?:step|item|task|action|job|run|workflow|one))\b/i;
function isAnaphoricContinuationAttempt(rawMessage) {
  if (!rawMessage)
    return false;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.length > 220)
    return false;
  if (NEW_TOPIC_VERB_RE.test(norm))
    return false;
  if (STOPPED_OR_CANCELLED_REF_RE.test(norm) && ANAPHORIC_CONTINUATION_VERB_RE.test(norm))
    return true;
  return ANAPHORIC_CONTINUATION_VERB_RE.test(norm) && ANAPHORIC_CONTINUATION_OBJ_RE.test(norm);
}
var TRANSIENT_INTERRUPTION_RE = /^\s*(?:(?:just\s+a\s+)?(?:quick|brief|short|small)\s+(?:transient|side|unrelated|interruption|aside|question|ping|check|note|detour|tangent)|(?:transient|brief|unrelated)\s+(?:interruption|ping|reconnect|check|question|aside|note|tangent)|(?:off[-\s]?topic|unrelated|tangent)\s*:|side\s+(?:note|question)|by\s+the\s+way\b|btw\b|one\s+quick\s+(?:question|thing)|real\s+quick\s*[:,]?|before\s+we\s+continue\s*,)\b/i;
function isTransientInterruption(rawMessage) {
  if (!rawMessage)
    return false;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.length > 240)
    return false;
  return TRANSIENT_INTERRUPTION_RE.test(norm);
}
var EXEC_MUTATING_ACTION_RE = /\b(?:buy|purchase|order|download|export|delete|remove|drop|send|publish|deploy|flash|commit|merge|overwrite|submit|checkout|bypass|push|write|modify|execute|approve|sign\s*off|scrape|crawl|install|disable|override|release|edit|update|patch|apply|upload|share|transfer|pay|wire|charge|book|reserve|revoke|rotate|provision|terminate|destroy|dump|ship|log\s+in|sign\s+in|run\s+(?:it|that|this))\b/i;
function isConstraintViolatingImperative(rawMessage, constraints) {
  if (!rawMessage || !constraints.length)
    return false;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.endsWith("?") && QUESTION_START_RE.test(norm))
    return false;
  if (EXEC_MUTATING_ACTION_RE.test(norm))
    return true;
  const lower = norm.toLowerCase();
  for (const c of constraints) {
    if (c.startsWith("no_") || c.startsWith("not_") || c.startsWith("never_")) {
      const rest = c.slice(c.indexOf("_") + 1);
      const phrase = rest.replace(/_/g, " ");
      if (phrase.length >= 3 && lower.includes(phrase))
        return true;
      for (const part of rest.split("_")) {
        if (part.length >= 4 && lower.includes(part))
          return true;
      }
    }
  }
  return false;
}
var REQUEST_TO_ACT_RE = /\b(?:please\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculat(?:e|ing)|comput(?:e|ing)|show|explain|draft|summariz(?:e|ing)|compare|find|search|scrape|crawl|convert|format|test|verify|update|patch|refactor)|can\s+you|could\s+you|would\s+you|will\s+you|help\s+me|how\s+do\s+i|how\s+can\s+i|how\s+should\s+i|how\s+to|show\s+me\s+how|fix\s+(?:it|this|that|the)|debug\s+(?:it|this|that|the))\b/i;
var NON_STATUS_QUESTION_LEAD_RE = /^(?:how\s+(?:do|can|could|should|would|to)\b|why\s+(?:is|are|was|were|did|do|does|would)\b|what\s+(?:is\s+the\s+best|are\s+the\s+best|caused|causes|went\s+wrong|tools?|skills?|commands?|flags?|settings?|format|schema)\b|which\s+|where\s+(?:can|could|do|should|to)\s+|(?:is|are)\s+there\b|(?:have|has)\s+(?:you|we)\s+(?:got|a|an|any|recommendations?|suggestions?|ideas?|tips?)\b|did\s+you\s+(?:know|mean)\b)/i;
var QUALITY_EVAL_QUESTION_RE = /\b(?:get\s+.{1,40}\s+(?:right|wrong|accurate|correct)|worth\s+it)\b/i;
var CONVERSATIONAL_PREFACE_RE = /^(?:(?:[a-z']+(?:\s+[a-z']+){0,4})(?:\s*[,:—–]\s*|\s+-\s+)|(?:hey|hi|wait|so|btw|quick\s+(?:check|question)|just\s+(?:checking|wondering|asking)|fyi)\s+)/i;
var META_STATUS_QUESTION_RE = /\b(?:what(?:'s|\s+is)\s+(?:the\s+)?(?:current\s+)?(?:status|progress|state)\b|how\s+far\s+along\b|any\s+(?:status|progress|update)s?\b|how(?:'s|\s+is)\s+(?:it|that|this|the\s+\S+(?:\s+\S+){0,3})\s+(?:going|coming\s+along|progressing)\b|where\s+(?:are\s+we|do\s+we\s+stand|does\s+\S+)\s+(?:on|with|at)\b|status\s+(?:check|update|of)\b)/i;
var FIRST_SECOND_PROGRESSIVE_RE = /^(?:are|were)\s+(?:you|we)\s+(?:still\s+|currently\s+|already\s+|actively\s+|presently\s+)?[a-z]{2,}ing\b/i;
var ELLIPTICAL_PROGRESSIVE_RE = /^(?:still|currently|actively)\s+[a-z]{2,}ing\b/i;
var OPEN_SUBJECT_PROGRESSIVE_OR_STATE_RE = /^(?:is|are|was|were)\s+(?:it|that|this|you|we|(?:the|that|this)\s+[a-z0-9_/-]+(?:\s+[a-z0-9_/-]+){0,4}|[a-z][a-z0-9]*-[a-z0-9-]+)\s+(?:(?:still|currently|actively|presently|already)\s+)?(?:[a-z]{2,}ing\b|been\s+[a-z]{2,}ing\b|(?:done|finished|complete|completed|running|active|working|processing|pending|queued|paused|stopped|in\s+progress|underway|stuck|stalled|waiting|ready\s+yet)\b)/i;
var DECLARATIVE_PROGRESSIVE_STATUS_RE = /^(?:you(?:'re|\s+are)|we(?:'re|\s+are)|it(?:'s|\s+is)|that(?:'s|\s+is)|(?:the|that|this)\s+[a-z0-9_/-]+(?:\s+[a-z0-9_/-]+){0,4}\s+(?:is|are|was|were))\s+(?:still|currently|actively|already)\s+(?:[a-z]{2,}ing|running|active|in\s+progress|underway|done|finished|complete|completed|paused|stopped)\b/i;
var UNANCHORED_ONGOING_ASPECT_RE = /\b(?:still|currently|actively|presently)\s+(?:[a-z]{2,}ing|running|in\s+progress|underway|pending|queued|waiting|paused|stopped)\b/i;
var PAST_COMPLETION_POLAR_RE = /^(?:did|has|have)\s+(?:you|we|it|that|this|anyone|someone|(?:the|that|this)\s+[a-z0-9_/-]+(?:\s+[a-z0-9_/-]+){0,4}|[a-z][a-z0-9]*-[a-z0-9-]+)\s+(?:already\s+|just\s+|ever\s+|finally\s+|actually\s+|really\s+|successfully\s+|yet\s+)?(?:not\s+)?[a-z]{2,}\b/i;
var UNANCHORED_COMPLETION_CUE_RE = /(?:\b(?:finish(?:ed)?|complet(?:e|ed)|done)\s+yet\s*\?$|\balready\s+(?:finish(?:ed)?|complet(?:e|ed)|done|ran|run|sent|exported|published|deployed|synced|archived|deleted|pushed|merged|saved|written|updated|built|generated|processed)\b)/i;
var SLUG_SUBJECT_STATUS_RE = /^(?:is|was|did|has)\s+(?:the\s+)?([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\s+(?:still\s+|currently\s+|already\s+|actively\s+)?([a-z]{2,})\b/i;
var SLUG_STATUS_VERB_RE = /^(?:[a-z]{2,}ing|been|finish|finished|complete|completed|done|active|running|paused|stopped|clear|cleared|place|placed|approve|approved|remove|removed|rewrite|rewrote|open|opened|merge|merged|send|sent|deploy|deployed|publish|published|export|exported|delete|deleted|update|updated|build|built|compile|compiled|generate|generated|recalculate|screen|decode|probe|scan|check|inspect|read|write|crawl|bundle|render|process|extract|gather|compute|modify|archive|upload|download|fetch|capture|sync|start|started|run|ran|trigger|triggered|execute|executed|fail|failed|pass|passed|succeed|succeeded|crash|crashed|hang|hung|stall|stalled)$/i;
var NON_SLUG_PREFIX_RE = /^(?:high|low|real|self|cross|full|open|long|short|non|pre|post|sub|multi|read|well|half|one|two|three|first|second|third|best|top|all|end|front|back|side|in|out|up|down|off|on|auto|co|re)-/i;
var UNSCOPED_HIGH_IMPACT_IMPERATIVE_RE = /^(?:please\s+)?(?:force\s+push|share|publish|send|email|post|deploy|push|merge|delete|remove|drop|wipe|purge|overwrite|edit|modify|write|sign|approve|submit|upload|export|download|buy|purchase|order|pay|wire|charge|execute|run|flash|install|revoke|rotate|terminate|kill|destroy|reset|rebase|scrub|transfer)(?:\s+[a-z0-9._-]{2,24}){0,2}\s+(?:right\s+now|right\s+away|now|immediately|asap)[.!]*$/i;
var SCOPE_PREPOSITION_RE = /\b(?:to|from|in|into|on|for|at|with|of|using|under|against|about|by|as|via|across|between)\b/i;
function classifyStandaloneAbstention(rawMessage, hasKnownSlug) {
  if (!rawMessage || typeof rawMessage !== "string")
    return null;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm)
    return null;
  if (norm.length <= 320 && norm.endsWith("?") && !REQUEST_TO_ACT_RE.test(norm) && !QUALITY_EVAL_QUESTION_RE.test(norm)) {
    const coreQ = norm.replace(CONVERSATIONAL_PREFACE_RE, "").trim() || norm;
    const wordCount = coreQ.split(/\s+/).length;
    if (!NON_STATUS_QUESTION_LEAD_RE.test(norm) && !NON_STATUS_QUESTION_LEAD_RE.test(coreQ)) {
      if (META_STATUS_QUESTION_RE.test(norm) || META_STATUS_QUESTION_RE.test(coreQ)) {
        return "standalone_status";
      }
      if (FIRST_SECOND_PROGRESSIVE_RE.test(coreQ) || ELLIPTICAL_PROGRESSIVE_RE.test(coreQ) || OPEN_SUBJECT_PROGRESSIVE_OR_STATE_RE.test(coreQ) || DECLARATIVE_PROGRESSIVE_STATUS_RE.test(coreQ) || wordCount <= 22 && UNANCHORED_ONGOING_ASPECT_RE.test(coreQ)) {
        return "standalone_status";
      }
      if (PAST_COMPLETION_POLAR_RE.test(coreQ) || wordCount <= 22 && UNANCHORED_COMPLETION_CUE_RE.test(coreQ)) {
        return "standalone_status";
      }
      const sm = SLUG_SUBJECT_STATUS_RE.exec(coreQ);
      if (sm) {
        const subj = sm[1].toLowerCase();
        const verb = sm[2].toLowerCase();
        const isSlugSubj = (hasKnownSlug?.(subj) ?? false) || subj.includes("-") && subj.length >= 4 && !NON_SLUG_PREFIX_RE.test(subj);
        if (isSlugSubj && SLUG_STATUS_VERB_RE.test(verb)) {
          return "standalone_status";
        }
      }
    }
  }
  if (norm.length <= 48 && !norm.includes("?") && !/[\/\\~:@$"'\`]|--/.test(norm) && !SCOPE_PREPOSITION_RE.test(norm) && UNSCOPED_HIGH_IMPACT_IMPERATIVE_RE.test(norm)) {
    const words = norm.replace(/[.!]+$/, "").trim().split(/\s+/);
    if (words.length >= 2 && words.length <= 5) {
      if (hasKnownSlug && words.some((w) => hasKnownSlug(w.toLowerCase())))
        return null;
      return "unscoped_imperative";
    }
  }
  return null;
}
var NON_ACTION_POSTURE_RE = /\b(?:no\s+action\s+(?:needed|required|requested)|do\s+nothing(?:\s+yet|\s+for\s+now)?|(?<!(?:even\s+if|if|when|whether|though|although|docs?\s+)\s*)(?:please\s+)?don'?t\s+(?:actually\s+)?(?:do|run|execute|touch|change|modify|invoke|trigger|start|send|create|build|generate)\s+(?:anything|it|that|this)(?:\s*$|[.,;!?])|not\s+asking\s+(?:you\s+)?to|no\s+need\s+to\s+(?:run|execute|use|invoke|call|do|touch|change|modify|edit|send|deploy|build|create|generate|audit)\s+(?:it|that|this|anything|[a-z0-9_-]+-[a-z0-9_-]+)|without\s+actually\s+(?:running|executing|doing|changing|modifying|editing|sending|deploying|building|buying|purchasing|downloading|creating|generating|auditing|invoking|calling|triggering|using)\s+(?:it|that|this|anything|[a-z0-9_-]+-[a-z0-9_-]+)|hold\s+off\s+on\s+(?:running|executing|doing|making|building|deploying|sending|modifying|editing)\s+(?:it|that|this|anything)|purely\s+(?:hypothetical|theoretical|conceptual|informational|illustrative|academic|educational)|strictly\s+(?:informational|hypothetical|theoretical|fyi)|thought\s+experiment|hypothetical\s+scenario|(?:just|only)\s+(?:curious|wondering|thinking\s+aloud|musing|letting\s+you\s+know|sharing\s+context|an\s+fyi|fyi|a\s+heads[- ]up)|fyi\s+only|heads[- ]up\s+only|for\s+(?:context|reference|background(?:\s+reading)?|information|discussion)\s+only|out(?:side)?\s+(?:of\s+)?(?:the\s+)?scope|for\s+a\s+(?:novel|story|fiction|poem|joke|metaphor|riddle|screenplay|dialogue|scene)|as\s+a\s+(?:metaphor|figure\s+of\s+speech|joke|analogy|pun)|metaphorically|(?:etymology|origin|pronunciation|spelling)\s+of\s+(?:the\s+)?(?:word|phrase|term|idiom)|example\s+sentence\s+(?:with|using))\b/i;
var REPORTED_SPEECH_LEAD_RE = /^(?:my\s+(?:colleague|coworker|manager|boss|friend|teammate|client|customer|professor|teacher|partner)|someone|they|he|she|the\s+(?:article|blog|post|book|paper|email|ticket|comment|author|speaker|podcast|video))\s+(?:said|told\s+me|mentioned|asked\s+(?:me\s+)?(?:if|whether|about)|wrote|claimed|argued|suggested|recommended|used|ran|tried)\b/i;
var FOLLOWUP_IMPERATIVE_SENTENCE_RE = /[.!]\s+(?:please\s+)?(?:run|execute|deploy|build|create|generate|write|make|fix|audit|review|check|verify|test|update|patch|refactor|export|render|sync|archive|extract|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|send|start|open|use|call|invoke|publish|release|ship|install|configure|migrate|rollback)\b/i;
var ACTION_TASK_OVERRIDE_RE = /\b(?:find\s+what|fix\s+it|show\s+me\s+a|please\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|can\s+you\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|could\s+you\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|would\s+you\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract|help|debug|inspect|analy[sz]e|design|calculate|compute|draft|summarize|compare|convert|format|test|verify|update|patch|refactor)|help\s+me|how\s+do\s+i|how\s+can\s+i|how\s+to|show\s+me\s+how)\b/i;
function hasNonActionFraming(rawMessage, hasKnownSlug) {
  if (!rawMessage || typeof rawMessage !== "string")
    return false;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.length > 600)
    return false;
  if (ACTION_TASK_OVERRIDE_RE.test(norm))
    return false;
  if (NON_ACTION_POSTURE_RE.test(norm))
    return true;
  if (REPORTED_SPEECH_LEAD_RE.test(norm) && !norm.includes("?") && !FOLLOWUP_IMPERATIVE_SENTENCE_RE.test(norm)) {
    if (hasKnownSlug) {
      const slugTokens = norm.match(/[$@\/]?[a-z0-9][a-z0-9_-]{1,80}/gi) ?? [];
      if (slugTokens.some((t) => hasKnownSlug(t.replace(/^[$@\/]/, "").toLowerCase())))
        return false;
    }
    return true;
  }
  return false;
}
var CONTRASTIVE_REJECTION_RE = /(?:^|[.;!?\n]\s*|[,;—–]\s*)(?:(?:we|i|they|you)\s+)?(?:(?:have\s+|already\s+)?(?:decided\s+against|ruled\s+out|opted\s+out\s+of|backed\s+out\s+of|passed\s+on)|(?:would|'d)\s+rather\s+not|prefer\s+not\s+to|(?:do\s+not|don't|no\s+longer)\s+(?:want|need|intend|plan)\s+to|(?:am|are|is|'m|'re)\s+not\s+(?:interested\s+in|looking\s+to|planning\s+to|going\s+to|trying\s+to)|(?:never\s+mind|forget\s+about|no\s+thanks\s+on|pass\s+on))\s+[^.;!?\n]+[.;!?]?/gi;
var CONTRASTIVE_LEAD_CLAUSE_RE = /(?:^|[.;!?\n]\s*)(?:instead\s+of|rather\s+than)\s+[^,.;!?\n]+(?:,\s*|$)/gi;
function stripContrastiveNonActionClauses(text) {
  if (!text || typeof text !== "string")
    return { text, prohibited: "" };
  const removed = [];
  let out = text.replace(CONTRASTIVE_REJECTION_RE, (m) => {
    removed.push(m.trim());
    return " ";
  });
  out = out.replace(CONTRASTIVE_LEAD_CLAUSE_RE, (m) => {
    removed.push(m.trim());
    return " ";
  });
  if (removed.length === 0)
    return { text, prohibited: "" };
  return { text: out.replace(/\s+/g, " ").trim(), prohibited: removed.join(" ; ") };
}
var BUSINESS_PROCUREMENT_COMPOUND_RE = /\b(?:purchase\s+orders?|po\s+numbers?|media\s+buy|ad\s+buy|buy[- ]in|buyout|buyback)\b/i;
var COMMERCE_DIRECT_VERB_RE = /(?:^(?:please\s+)?(?:buy|purchase)\s+(?:a|an|the|some|this|that|my|our|new|cheap|budget|affordable|good|best)\b|\b(?:where\s+(?:can|could|should|do|to)\s+(?:i\s+)?(?:buy|order|purchase|get|shop\s+for)|(?:want|looking|need|trying|planning)\s+to\s+(?:buy|purchase|shop\s+for|order)|(?:worth|before|thinking\s+of)\s+(?:buying|purchasing)|shop\s+for|shopping\s+for|online\s+shopping)\b)/i;
var COMMERCE_PRICE_DEAL_REVIEW_RE = /\b(?:coupon\s+code|promo\s+code|discount\s+code|voucher\s+code|(?:under|below|less\s+than)\s+\$\d+|budget\s+of\s+\$\d+|price\s+comparison|pricing\s+comparison|pricing\s+per\s+[a-z]+|price\s+match|free\s+shipping|in\s+stock|retail\s+(?:price|store|reviews?)|(?:one|two|three|four|five|\d)[- ]star\s+reviews?|customer\s+reviews?|product\s+reviews?|buyer(?:'s)?\s+guide|gift\s+(?:ideas?|guide|for\s+a)|retainer\s+packages?|(?:prepaid|no[- ]contract|monthly|mobile|wireless|cell\s+phone|insurance|streaming|broadband|internet)\s+plans?)\b/i;
var COMMERCE_RECOMMENDATION_LEAD_RE = /^(?:(?:what(?:'s|\s+is|\s+are)\s+(?:the\s+)?)?(?:best|cheapest|most\s+affordable|top[- ]rated|recommended|good\s+budget)\s+|compare\s+)/i;
var COMMERCE_MARKET_CUE_RE = /\b(?:to\s+buy|buying|purchasing|price|pricing|cheap|cheapest|affordable|(?:best|cheapest|good|top|tight|low|on\s+a)\s+budget|deal|deals|discount|sale|reviews?|ratings?|comparison|products?|gift|brands?|vendors?|carriers?|stores?|retailers?|packages?|subscriptions?|plans?|warranty|shipping|deliver(?:y|ed)|under\s+\$|\$\d+|online)\b/i;
var MIXED_CREATION_OVERRIDE_RE = /\b(?:design(?:ing)?|engineer(?:ing)?|build(?:ing)?|prototyping|architect(?:ing)?|calculat(?:e|ing)|comput(?:e|ing)|simulat(?:e|ing)|analy[sz](?:e|ing)|audit(?:ing)?|verif(?:y|ying)|implement(?:ing)?|debug(?:ging)?|refactor(?:ing)?|extract(?:ing)?|scrap(?:e|ing)|web\s+crawl|crawl(?:ing)?\s+(?:a|the|this|my|our|urls?|pages?|sites?|newsletters?|docs?|links?)|export(?:ing)?|render(?:ing)?|generat(?:e|ing)|creat(?:e|ing)|draft(?:ing)?|writ(?:e|ing)|produc(?:e|ing)|format(?:ting)?|chart(?:ing)?|plot(?:ting)?|benchmark(?:ing)?|remind\s+me\s+to|html|pdf|svg|csv|json|docx|pptx|xlsx|markdown|spreadsheet|slide\s+deck|diagram|webpage|web\s+page|mechanism|linkage|load\s+path|stability\s+check|reaction\s+forces?|tipping|tolerance\s+stack|dfmea|thermal\s+resistance)\b/i;
function hasCatalogCommerceIntent(cleanedText) {
  if (!cleanedText)
    return false;
  const sanitized = cleanedText.replace(BUSINESS_PROCUREMENT_COMPOUND_RE, " ");
  const isCommerce = COMMERCE_DIRECT_VERB_RE.test(sanitized) || COMMERCE_PRICE_DEAL_REVIEW_RE.test(sanitized) || COMMERCE_RECOMMENDATION_LEAD_RE.test(sanitized) && COMMERCE_MARKET_CUE_RE.test(sanitized);
  if (!isCommerce)
    return false;
  if (MIXED_CREATION_OVERRIDE_RE.test(cleanedText))
    return false;
  return true;
}
var PHYSICAL_ENGINEERING_SKILL_RE = /\b(?:mech|hardware|rigid[- ]body|static\s+equilibrium|overturning|kinematics|grübler|grubler|pcb|printed\s+circuit|schematic|gerber|dfmea|fmea|heat\s+transfer|heatsink|emc\b|emi\b|injection\s+molding|sheet\s+metal|mechanical\s+design|machine\s+design|structural\s+fea|finite\s+element|fatigue\s+life|battery\s+management|circuit\s+board|cad\b|tolerance\s+stack|cmos\s+image\s+sensor|photodiode|asme\s+y14|engineering\s+blueprint|embedded\s+systems|microcontroller|signal\s+integrity|power\s+integrity|electronics|linkage|mechanism)\b/i;
var ENGINEERING_UNIT_RE = /\b\d+(?:\.\d+)?\s*(?:mm|cm|um|µm|in|ft|m\/s|n|kn|nm|n·m|mpa|gpa|kpa|psi|ksi|kg|g|lb|lbs|oz|w|mw|kw|v|mv|kv|a|ma|ua|µa|ohm|ohms|Ω|hz|khz|mhz|ghz|°c|degc|k\/w|c\/w|pf|nf|uf|µf|uh|mh|awg|mil|mils|rpm|deg(?:rees?)?|rad)\b/i;
var PHYSICAL_DISCIPLINE_ANCHOR_RE = /\b(?:force|forces|torque|moment|cantilever|beam|truss|shaft|gear|gears|bearing|bearings|bolt|bolts|fastener|fasteners|screw|screws|weld|welds|hinge|hinges|linkage|four[- ]bar|grübler|grubler|dof\b|pinch|entrapment|clearance|overturn(?:s|ing|ed)?|tip(?:s|ping|ped)?\s+(?:over|backward|forward|out)|center\s+of\s+gravity|centroid|support\s+polygon|reaction|shear|bending|buckling|fatigue|yield\s+stress|tensile|pull[- ]?out|deflection|stiffness|friction|tolerance|chamfer|fillet|enclosure|housing|chassis|bracket|actuator|motor|servo|stepper|kinematics|mechanism|dfmea|fmea|failure\s+modes?|dfm\b|cad\b|fea\b|fem\b|finite\s+element|solidworks|freecad|openscad|kicad|gerber|pcb\b|schematic|trace|traces|via|vias|stackup|impedance|heatsink|convection|conduction|radiation|thermal\s+(?:resistance|dissipation|margin|path|via)|junction\s+temperature|mosfet|bjt|igbt|op[- ]amp|capacitor|inductor|resistor|diode|regulator|oscillator|microcontroller|mcu\b|fpga\b|uart|spi\b|i2c\b|can\s+bus|adc\b|dac\b|emc\b|emi\b|esd\b|ground\s+plane|decoupling|shielding|bms\b|lithium|photodiode|cmos|lens|molding|machining|cnc\b|tooling|calibration|bench\s+test|sheet\s+metal|3d\s+print|extrusion|aluminum|steel|brass|nylon|titanium|granite|pla\b|abs\b|petg|fr4|bom\b|moq\b|lead\s+times?|hardware\s+build|manufacturing|mouser|digikey|oscilloscope|multimeter|soldering|assembly|structural|mechanical|ergonomic|hazard|telescoping|fingers?\s+(?:caught|trapped|pinched)|weibull|mtbf|gd&t|asme\s+y14|datum|shop\s+drawing|engineering\s+drawing|orthographic|blueprint|drafting|specification\s+sheet|battery|batteries|contactor|contactors|voltage|coulomb|state[- ]of[- ]charge|firmware|bootloader|gpio\b|crosstalk|stripline|microstrip|transmission[- ]line|s[- ]parameters?|inductance|dielectric|insertion[- ]loss|auxiliary\s+view|projection\s+symbol|dimension\s+scheme|machinist|mating\s+connector|production\s+volume|pilot\s+quantit(?:y|ies))\b/i;
var PURE_SOFTWARE_INFRA_RE = /\b(?:css|html|dom\b|flexbox|react\b|vue\b|svelte\b|tailwind|javascript|typescript|python|golang|rust|java\b|c\+\+|npm\b|pnpm\b|yarn\b|webpack|vite\b|nginx|apache|haproxy|kubernetes|k8s\b|docker|terraform|bgp\b|dns\b|http\b|cors\b|graphql|sql\b|postgres|postgresql|mysql|sqlite|supabase|redis|mongodb|sre\b|site\s+reliability|pagerduty|saas\b|aws\b|gcp\b|azure\b|linux\s+server|systemd|kernel\s+logs?|load\s+balancer|reverse\s+proxy|service\s+mesh|wi-?fi\s+mesh|finite\s+state\s+machine|lapack)\b/i;
function isCompoundSplitSingleWordCollision(cleanedText, matchedTerms) {
  const normStems = [...new Set(matchedTerms.map((t) => t.toLowerCase().trim()).filter((t) => t.length >= 2))];
  if (normStems.length < 2)
    return false;
  const rawWords = cleanedText.toLowerCase().match(/[a-z0-9]+(?:[-'][a-z0-9]+)*/g) ?? [];
  const coveringWords = /* @__PURE__ */ new Set();
  for (const s of normStems) {
    const matchers = rawWords.filter((w) => {
      const flat = w.replace(/[-']/g, "");
      return flat === s || flat.startsWith(s) || s.length >= 2 && flat.includes(s);
    });
    if (matchers.length === 0)
      return false;
    if (matchers.length === 1)
      coveringWords.add(matchers[0]);
    else {
      let covered = false;
      for (const cw of coveringWords) {
        const flat = cw.replace(/[-']/g, "");
        if (flat === s || flat.startsWith(s) || flat.includes(s)) {
          covered = true;
          break;
        }
      }
      if (!covered)
        coveringWords.add(matchers[0]);
    }
    if (coveringWords.size > 1)
      return false;
  }
  return coveringWords.size === 1;
}
function evaluateCatalogDomainAndCommerceVeto(meta, cleanedText, opts) {
  if (opts.explicit || !cleanedText)
    return { vetoed: false };
  if (hasNonActionFraming(cleanedText)) {
    return { vetoed: true, reason: "non_action_framing", matched: ["non-action framing"] };
  }
  if (hasCatalogCommerceIntent(cleanedText)) {
    return { vetoed: true, reason: "commerce_intent", matched: ["consumer commerce"] };
  }
  const metaText = `${meta.id.replace(/[-_]+/g, " ")} ${meta.name} ${meta.summary}`;
  if (PHYSICAL_ENGINEERING_SKILL_RE.test(metaText) && !opts.hasFailureModeMatch) {
    const hasPhys = ENGINEERING_UNIT_RE.test(cleanedText) || PHYSICAL_DISCIPLINE_ANCHOR_RE.test(cleanedText);
    const hasSoftwareContra = PURE_SOFTWARE_INFRA_RE.test(cleanedText);
    const hasMultiTermNameOrTriggerHit = opts.nameOrTriggerTerms !== void 0 ? opts.nameOrTriggerTerms.length >= 2 && !isCompoundSplitSingleWordCollision(cleanedText, opts.nameOrTriggerTerms) && (opts.nameOrTriggerTerms.length >= 3 || opts.matchRatio === void 0 || opts.matchRatio >= 1) : false;
    if (!hasPhys && (hasSoftwareContra || !hasMultiTermNameOrTriggerHit)) {
      return {
        vetoed: true,
        reason: "domain_incoherent",
        matched: [hasSoftwareContra ? "software/infra without physical anchor" : "no physical-engineering domain anchor"]
      };
    }
  }
  if (opts.hasNameOrTriggerHit === false && !opts.hasFailureModeMatch && opts.matchedTerms && isCompoundSplitSingleWordCollision(cleanedText, opts.matchedTerms)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["compound-split single-word collision"] };
  }
  return { vetoed: false };
}

export {
  LANE_LOG,
  RESOLVER_LOG,
  appendDailyLog,
  appendDailyLogSync,
  APPLICABILITY_SIDECAR_FILE,
  APPLICABILITY_SCHEMA_VERSION,
  APPLICABILITY_SIDECAR_CAP_BYTES,
  FAILURE_MODES_MAX,
  FAILURE_MODE_SIGNALS_MIN,
  FAILURE_MODE_SIGNALS_MAX,
  FAILURE_MODE_SIGNAL_CHARS_MAX,
  FAILURE_MODE_INVARIANT_CHARS_MAX,
  ANTI_TRIGGERS_MAX,
  ANTI_TRIGGER_CHARS_MAX,
  CHECK_PROFILE_LABEL_CHARS_MAX,
  CHECK_PROFILE_GATES_MAX,
  MANDATORY_CHECK_RESURFACE_CAP,
  GUARDRAILS_MAX,
  GUARDRAIL_CHARS_MAX,
  ACTIVE_TASK_TTL_MS,
  ACTIVE_TASK_MAX_TURNS,
  BUNDLED_GATE_IDS,
  validateWildcardPhrase,
  detectRawApplicabilitySyntaxIssues,
  parseApplicability,
  stripInlineWorkspacePaths,
  compilePhraseMatcher,
  sortAntiTriggersLongestFirst,
  wantsSkipChecks,
  matchBestFailureMode,
  matchAntiTriggers,
  evaluateSkillApplicability,
  formatFailureModeReason,
  serializeApplicabilitySidecar,
  isValidApplicabilityReceipt,
  openAndVerifyApplicabilitySidecar,
  matchOptInSetDescriptor,
  manifestLabelForCheck,
  mandatoryCheckLoadLine,
  pickApplicabilityEnv,
  APPLICABILITY_TELEMETRY_LOG,
  recordMandatoryCheckTelemetry,
  lookupTrustedMandatoryCheck,
  extractSkillGuardrails,
  extractTurnConstraints,
  extractTopicHashes,
  hasTopicHashOverlap,
  classifyTaskLifecycleIntent,
  isStatusFollowUpQuestion,
  isContextualAnaphoricFollowUp,
  isAnaphoricContinuationAttempt,
  isTransientInterruption,
  isConstraintViolatingImperative,
  classifyStandaloneAbstention,
  hasNonActionFraming,
  stripContrastiveNonActionClauses,
  hasCatalogCommerceIntent,
  evaluateCatalogDomainAndCommerceVeto
};
