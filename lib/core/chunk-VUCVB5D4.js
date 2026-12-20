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
var REQUEST_TO_ACT_RE = /\b(?:please\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract)|can\s+you|could\s+you|would\s+you|help\s+me|how\s+do\s+i|how\s+can\s+i|how\s+to|show\s+me\s+how)\b/i;
var STANDALONE_STATUS_LEAD_RE = /^(?:(?:are|were)\s+(?:you|we)\s+(?:still\s+|currently\s+)?[a-z]{2,}ing\b|(?:did|have)\s+(?:you|we)\s+(?:already\s+|just\s+)?(?:use|used|run|ran|load|loaded|read|start|started|finish|finished|complete|completed|archive|archived|send|sent|export|exported|publish|published|deploy|deployed|delete|deleted|remove|removed|submit|submitted|overwrite|overwrote|push|pushed|merge|merged|open|opened|clear|cleared|place|placed|approve|approved|rewrite|rewrote|sign|signed|upload|uploaded|share|shared|modify|modified|edit|edited|fetch|fetched|download|downloaded|capture|captured|sync|synced|trigger|triggered|execute|executed)\b|(?:is|was|did|has|have)\s+(?:it|that|this|the\s+(?:[a-z0-9_-]+\s+){0,3}(?:skill|agent|workflow|task|job|run|worker|reader|sync|bot|runner))\s+(?:still\s+|currently\s+|already\s+|actively\s+)?(?:[a-z]{2,}ing\b|been\s+[a-z]{2,}ing\b|finish|finished|complete|completed|done|active|running|paused|stopped|clear|cleared|place|placed|approve|approved|remove|removed|rewrite|rewrote|open|opened|merge|merged|send|sent|deploy|deployed|publish|published|export|exported|delete|deleted|update|updated|build|built|compile|compiled|generate|generated|trigger|triggered|execute|executed|run|ran|fail|failed|succeed|succeeded)|what(?:'s|\s+is)\s+(?:the\s+)?status\b|status\s+(?:check|of\s+(?:it|that|this|the\s+(?:[a-z0-9_-]+\s+){0,3}(?:skill|agent|workflow|task|job|run)|[a-z][a-z0-9]*(?:-[a-z0-9]+)+))\b|any\s+(?:status|progress)\s+update\b|how(?:'s|\s+is)\s+(?:it|that|this)\s+(?:going|coming\s+along|progressing)\b)/i;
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
  if (norm.length <= 320 && norm.includes("?") && !REQUEST_TO_ACT_RE.test(norm)) {
    if (STANDALONE_STATUS_LEAD_RE.test(norm))
      return "standalone_status";
    const sm = SLUG_SUBJECT_STATUS_RE.exec(norm);
    if (sm) {
      const subj = sm[1].toLowerCase();
      const verb = sm[2].toLowerCase();
      const isSlugSubj = (hasKnownSlug?.(subj) ?? false) || subj.includes("-") && subj.length >= 4 && !NON_SLUG_PREFIX_RE.test(subj);
      if (isSlugSubj && SLUG_STATUS_VERB_RE.test(verb)) {
        return "standalone_status";
      }
    }
  }
  if (norm.length <= 48 && !norm.includes("?") && !/[\/\\~:@$"'`]|--/.test(norm) && !SCOPE_PREPOSITION_RE.test(norm) && UNSCOPED_HIGH_IMPACT_IMPERATIVE_RE.test(norm)) {
    const words = norm.replace(/[.!]+$/, "").trim().split(/\s+/);
    if (words.length >= 2 && words.length <= 5) {
      if (hasKnownSlug && words.some((w) => hasKnownSlug(w.toLowerCase())))
        return null;
      return "unscoped_imperative";
    }
  }
  return null;
}
var NON_ACTION_FRAMING_RE = /\b(?:just\s+curious|purely\s+(?:hypothetical|theoretical|conceptual|informational|illustrative|academic)|strictly\s+informational|thought\s+experiment|hypothetical\s+scenario|for\s+(?:background\s+reading|reference|context|discussion)\s+only|no\s+action\s+(?:needed|required)|fyi\s+only|heads\s+up\s+only|just\s+letting\s+you\s+know|out\s+of\s+scope|outside\s+(?:the\s+)?scope|not\s+asking\s+(?:you\s+)?to|no\s+need\s+to\s+(?:run|execute|use|invoke|call|do|touch|change|modify|edit|send|deploy|build|create|generate|audit)|without\s+actually\s+(?:running|executing|doing|changing|modifying|editing|sending|deploying|building|buying|purchasing|downloading|creating|generating|auditing)|hold\s+off\s+on\s+(?:running|executing|doing|making|building|deploying|sending|modifying|editing)|do\s+nothing\s+(?:yet|for\s+now)|for\s+a\s+(?:novel|story|fiction|poem|joke|metaphor|riddle|screenplay)|as\s+a\s+metaphor|metaphorically|etymology\s+of|origin\s+of\s+the\s+(?:word|phrase|term)|example\s+sentence\s+(?:with|using))\b/i;
var ACTION_TASK_OVERRIDE_RE = /\b(?:find\s+what|fix\s+it|show\s+me\s+a|please\s+(?:run|use|check|build|create|write|make|fix|audit|review|deploy|generate|render|export|sync|archive|extract)|can\s+you|could\s+you|would\s+you|help\s+me|how\s+do\s+i|how\s+can\s+i|how\s+to|show\s+me\s+how)\b/i;
function hasNonActionFraming(rawMessage) {
  if (!rawMessage || typeof rawMessage !== "string")
    return false;
  const norm = rawMessage.normalize("NFKC").trim();
  if (!norm || norm.length > 600)
    return false;
  if (ACTION_TASK_OVERRIDE_RE.test(norm))
    return false;
  return NON_ACTION_FRAMING_RE.test(norm);
}
var CATALOG_COMMERCE_STRONG_RE = /^(?:please\s+)?(?:buy|purchase)\s+(?:a|an|the|some|this|that)\b|\b(?:to\s+buy|worth\s+buying|before\s+(?:buying|purchasing)|purchasing\s+a\s+gift|shop\s+for|shopping\s+for|online\s+shopping|(?<!tickets?\s+go\s+)on\s+sale|coupon\s+code|promo\s+code|discount\s+code|under\s+\$\d+|price\s+comparison|pricing\s+comparison|pricing\s+per\s+[a-z]+|retail\s+reviews?|one[- ]star\s+reviews?|five[- ]star\s+reviews?|product\s+reviews?|amazon\s+reviews?|for\s+a\s+gift|gift\s+(?:book|idea|guide)|agency\s+retainer\s+packages?|retainer\s+packages?)\b|\bwhere\s+(?:can|to)\s+(?:i\s+)?(?:buy|find|get|order)\b/i;
var CATALOG_COMMERCE_BEST_LEAD_RE = /^(?:best|cheapest|top[- ]rated|most\s+affordable)\s+/i;
var CATALOG_COMMERCE_CONSUMER_SIGNAL_RE = /\b(?:reviews?|comparison|compare|budget|online|cheap|cheapest|products?|packages?|service|plans?|under\s+\$|to\s+buy|that\s+keeps|battery\s+life|for\s+(?:kids|gifts?|weekend|sensitive|damp|printing|small|hobby|a\s+5k|5k|home|kitchen|travel|office)|listing|retail|store|gift|shoes|mug|chair|cot|brush|paper|book|dehumidifier|skin|laptops?|bakeries|recipes?|cookware)\b/i;
var CATALOG_COMMERCE_COMPARE_LEAD_RE = /^compare\s+.*\b(?:pricing|price|reviews?|before\s+(?:purchasing|buying)|(?:prepaid|cell\s+phone|mobile|wireless|internet|broadband|insurance|credit\s+card|streaming)\s+plans?|carriers?|deals?|subscriptions?)\b/i;
var MIXED_CREATION_OVERRIDE_RE = /\b(?:design(?:ing)?|engineer(?:ing)?|build(?:ing)?|prototyping|architect(?:ing)?|calculat(?:e|ing)|comput(?:e|ing)|simulat(?:e|ing)|audit(?:ing)?|verif(?:y|ying)|mechanism|linkage|load\s+path|stability\s+check|reaction\s+forces?|tipping|tolerance\s+stack|dfmea|thermal\s+resistance|implement(?:ing)?|debug(?:ging)?|fix\s+the|standalone\s+html|remind\s+me\s+to|produce\s+a|create\s+a|generate\s+a|render\s+a|draft\s+a|write\s+a)\b/i;
function hasCatalogCommerceIntent(cleanedText) {
  if (!cleanedText)
    return false;
  const isStrongCommerce = CATALOG_COMMERCE_STRONG_RE.test(cleanedText) || CATALOG_COMMERCE_BEST_LEAD_RE.test(cleanedText) && CATALOG_COMMERCE_CONSUMER_SIGNAL_RE.test(cleanedText) || CATALOG_COMMERCE_COMPARE_LEAD_RE.test(cleanedText);
  if (!isStrongCommerce)
    return false;
  if (MIXED_CREATION_OVERRIDE_RE.test(cleanedText))
    return false;
  return true;
}
var HARDWARE_SKILL_ID_RE = /(?:^|-)(?:mech|shigley|precision-machine|reliability-dfmea|incropera|emc|hardware|printed-circuits|kicad|dfm|injection-molding|parametric-cad|blender-cad|art-of-electronics|embedded-systems|spi-bogatin|bms|technical-drawing|image-sensors|engineering-blueprint|chair-mechanism)(?:$|-)/i;
var HARDWARE_SKILL_SUMMARY_RE = /\b(?:rigid[- ]body|static\s+equilibrium|overturning\s+margin|kinematics|grübler|grubler|pcb|printed\s+circuit|schematic|gerber|dfmea|heat\s+transfer|heatsink|emc\b|emi\b|injection\s+molding|sheet\s+metal|mechanical\s+design|folding\s+chair\s+mechanism|scissor\s+linkage|battery\s+management|circuit\s+board|cad\s+prototype|tolerance\s+stack|cmos\s+image\s+sensor|photodiode|asme\s+y14|engineering\s+blueprint)\b/i;
var PHYSICAL_ENG_ANCHOR_RE = /\b(?:newton|torque|moment\s+balance|cantilever|hinge|linkage|four[- ]bar|grübler|grubler|dof\b|pinch\s+clearance|collapse[- ]stop|overturning|center\s+of\s+gravity|support\s+polygon|reaction\s+forces?|shear\s+force|bending\s+moment|fea\b|ansys|solidworks|cad\b|gerber|kicad|pcb\s+(?:layout|routing|stackup|trace|impedance)|schematic|dfm\b|dfmea|thermal\s+resistance|heatsink|watts?\b|emc\b|emi\b|ground\s+plane|injection\s+molding|tolerance\s+stack|rigid[- ]body|static\s+equilibrium|buckling|fatigue\s+life|kinematics|actuator|servo|stepper|bms\b|oscilloscope|op[- ]amp|mosfet|microcontroller|firmware|at\s+the\s+screws|seated\s+load|wall\s+shelf\s+bracket\s+reaction)\b/i;
var DOMAIN_WEB_CSS_RE = /\b(?:css|html|cls\b|cumulative\s+layout\s+shift|accordion\s+menu|flexbox|grid[- ]template|dom\b|react\b|vue\b|svelte\b|tailwind|typescript|javascript|browser\s+fetch|cors\b|preflight|express\b|webpack|vite\b|pinch[- ]to[- ]zoom|touch\s+gesture|wcag|aria-|mobile\s+browsers?)\b/i;
var DOMAIN_NET_INFRA_SRE_RE = /\b(?:nginx|gzip|brotli|load\s+balancer|path[- ]based\s+routing|\/[a-z0-9_-]+\s+and\s+\/[a-z0-9_-]+|bgp\b|route\s+convergence|data\s+centers?|wi-?fi\s+mesh|mesh\s+nodes?|ssid\b|kubernetes|k8s\b|docker|terraform|pagerduty|on[- ]call|escalation\s+policy|sla\s+uptime|uptime\s+target|saas\s+api|site\s+reliability|sre\b|kernel\s+logs?|cpu\s+thermal\s+throttling|linux\s+server|systemd|iptables|reverse\s+proxy|service\s+mesh)\b/i;
var DOMAIN_SOFTWARE_PKG_DB_RE = /\b(?:npm\b|pnpm\b|yarn\b|lockfile|monorepo|package\.json|pip\b|cargo\b|postgresql|postgres\b|mysql|sqlite|supabase|redis|mongodb|connection\s+pool|staging\s+and\s+production\s+replicas?|sql\s+tables?|foreign[- ]key|graphql|finite\s+state\s+machine|transition\s+table|checkout\s+flow|fisher[- ]yates|shuffle\s+algorithm|lapack|numpy|scipy|matrix\s+decomposition|qr\s+matrix|eigenvalue|linear\s+algebra|in\s+(?:python|javascript|typescript|java|go|rust|c\+\+)|cron\s+expression\s+string)\b/i;
var DOMAIN_MARKETING_PR_RE = /\b(?:landing\s+page\s+hero|hero\s+headline|hero\s+banner|color\s+palette|marketing\s+copy|ad\s+copy|press\s+release|seo\s+agency|retainer\s+packages?|one[- ]star\s+reviews?|product\s+listing|brand\s+voice|tagline|social\s+media\s+post|marketing\s+error\s+budget)\b/i;
var DOMAIN_EVERYDAY_LIFE_RE = /\b(?:board\s+meeting|chairing\s+a|living\s+room|arranging\s+plants|styling\s+tips|interior\s+(?:decor|design)|decorating\s+tips|fitness\s+app|daily\s+steps|running\s+miles|running\s+shoes|5k\s+race|personal\s+record|coffee\s+mug|camping\s+cot|facial\s+scrub|sensitive\s+skin|kitchen\s+floor|scrub\s+brush|damp\s+basements?|dehumidifier|primary\s+care\s+doctor|in[- ]network|accepting\s+new\s+patients|urgent\s+care|airport\s+security|tsa\b|liquid\s+carry[- ]on|carry[- ]on\s+size|gift\s+book|for\s+kids|team\s+reading\s+club|book\s+club|set\s+aside\s+\d+\s+minutes|deck\s+of\s+cards|playing\s+cards|prepaid\s+cell\s+phone|cell\s+phone\s+plans?|mobile\s+plans?|5g\s+data|phone\s+carrier|car\s+insurance|health\s+insurance|roasted\s+duck\s+recipes?|cookware\s+pans?)\b/i;
var SOFTWARE_TECH_ANCHOR_RE = /\b(?:repo|repository|git\b|branch|commit|pull\s+request|codebase|script|cli\b|crontab|cron\s+job|sql\b|csv\b|parquet|json\b|yaml\b|html\b|svg\b|pdf\b|docx|pptx|xlsx|endpoint|api\b|server|dockerfile|ci\b|workflow\s+file|markdown|skill\s+directory)\b/i;
var TECHNICAL_SKILL_ID_RE = /^(?:code-|skill-|git-|cron-|archive-data|restore-data|slide-deck|google-slides|doc-reader|library-catalog|firecrawl|browser-use|ui-craft|duckdb-|data-viz-|technical-seo-|verify-release|research-compendium|diagram-design|qr-code|newsletter-crawler|web-screenshot)/i;
var MARKETING_OR_RESEARCH_SKILL_RE = /^(?:landing-page-cro|research-compendium|pricing-model|model-bakeoff|two-tier-extraction|meeting-signal-pass|meeting-gold-standard|page-layout|make-html|ui-craft|data-viz-audit|slack-scan|supabase-hybrid-connections|compendium-export|firecrawl|repo-dev|code-pr|asi-open-source|system-load|statistical-analysis|excalidraw|tldraw-diagram)/i;
function evaluateCatalogDomainAndCommerceVeto(meta, cleanedText, opts) {
  if (opts.explicit || !cleanedText)
    return { vetoed: false };
  const idLow = meta.id.toLowerCase();
  const isHw = HARDWARE_SKILL_ID_RE.test(idLow) || HARDWARE_SKILL_SUMMARY_RE.test(meta.summary);
  const isTech = TECHNICAL_SKILL_ID_RE.test(idLow);
  if (hasNonActionFraming(cleanedText)) {
    return { vetoed: true, reason: "non_action_framing", matched: ["non-action framing"] };
  }
  if (hasCatalogCommerceIntent(cleanedText)) {
    const isSummarizeReviews = /^\s*summarize\b/i.test(cleanedText) && idLow === "research-compendium";
    if (!isSummarizeReviews) {
      return { vetoed: true, reason: "commerce_intent", matched: ["consumer commerce"] };
    }
  }
  const hasPhysAnchor = PHYSICAL_ENG_ANCHOR_RE.test(cleanedText);
  if (isHw && !hasPhysAnchor) {
    const webCss = DOMAIN_WEB_CSS_RE.test(cleanedText);
    const netSre = DOMAIN_NET_INFRA_SRE_RE.test(cleanedText);
    const swDb = DOMAIN_SOFTWARE_PKG_DB_RE.test(cleanedText);
    const mktPr = DOMAIN_MARKETING_PR_RE.test(cleanedText);
    const life = DOMAIN_EVERYDAY_LIFE_RE.test(cleanedText);
    if (webCss || netSre || swDb || mktPr || life) {
      const reasons = [];
      if (webCss)
        reasons.push("web/css");
      if (netSre)
        reasons.push("net/infra/sre");
      if (swDb)
        reasons.push("software/pkg/db");
      if (mktPr)
        reasons.push("marketing/pr");
      if (life)
        reasons.push("everyday/consumer");
      return { vetoed: true, reason: "domain_incoherent", matched: reasons };
    }
  }
  if (DOMAIN_EVERYDAY_LIFE_RE.test(cleanedText) && isTech && !SOFTWARE_TECH_ANCHOR_RE.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["everyday/consumer"] };
  }
  if (idLow.includes("duckdb") && /\b(?:postgresql|postgres|mysql|supabase|mongodb|redis|mssql|oracle)\b/i.test(cleanedText) && !/\b(?:duckdb|parquet|csv)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["non-duckdb database"] };
  }
  if (idLow === "qr-code" && /\b(?:matrix|decomposition|factorization|lapack|eigenvalue|gram[- ]schmidt|householder|linear\s+algebra)\b/i.test(cleanedText) && !/\b(?:barcode|qr\s+code|scan|png|svg|url)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["linear algebra matrix"] };
  }
  if ((idLow === "library-catalog-sync" || idLow === "doc-reader-flow") && (DOMAIN_SOFTWARE_PKG_DB_RE.test(cleanedText) || /\b(?:set\s+aside|reading\s+club|tuesday|calendar\s+invite)\b/i.test(cleanedText))) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["software/db or calendar homonym"] };
  }
  if (idLow === "browser-use" && /\b(?:cors|preflight|express|nginx|fastapi|django|middleware|http\s+header)\b/i.test(cleanedText) && !/\b(?:click|navigate|fill\s+form|scrape|automate\s+browser|headless|playwright|screenshot)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["backend HTTP/CORS coding"] };
  }
  if ((idLow === "archive-data" || idLow === "restore-data") && /\b(?:slack\s+channel|discord\s+channel|teams\s+channel|cloud\s+object\s+storage\s+pricing)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["chat channel or cloud pricing"] };
  }
  if ((idLow === "slide-deck" || idLow === "google-slides-native-build" || idLow === "slide-craft-tufte") && /\b(?:deck\s+of\s+cards|playing\s+cards|fisher[- ]yates|shuffle\s+algorithm|poker|blackjack)\b/i.test(cleanedText) && !/\b(?:slides?|pptx|presentation|keynote)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["playing cards homonym"] };
  }
  if (idLow === "ui-craft" && /\b(?:nginx|apache|haproxy|gzip|brotli|cache[- ]control)\b/i.test(cleanedText) && !/\b(?:component|layout|typography|design\s+system|visual\s+polish|redesign)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["web server compression config"] };
  }
  if ((idLow === "cron-doctor" || idLow === "cron-retrofit" || idLow === "cron-script-first") && /\b(?:parse\s+a\s+cron\s+expression|cron\s+expression\s+string|cron\s+parser|human\s+readable\s+text|in\s+(?:javascript|typescript|python|java|go|rust))\b/i.test(cleanedText) && !/\b(?:crontab|cron\s+job|failed\s+run|silent\s+failure|audit|health)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["cron string parser code"] };
  }
  if (idLow === "git-history-scrub" && /\b(?:git\s+rebase|interactive\s+rebase|squash\s+(?:typo\s+)?commits?)\b/i.test(cleanedText) && !/\b(?:secret|credential|token|api\s+key|password|pii|sensitive|filter[- ]repo|bfg|purge|scrub|leak|large\s+blob|binary)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["routine rebase/squash"] };
  }
  if (idLow === "diagram-design" && /\b(?:mermaid\s+syntax|escaping\s+quotes\s+error|syntax\s+error|plantuml\s+syntax|graphviz\s+syntax)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["DSL syntax debugging"] };
  }
  if (idLow === "technical-seo-audit" && !/\b(?:seo\b|canonical|sitemap|robots\.txt|indexab|meta\s+tags?|structured\s+data|json-ld|hreflang|core\s+web\s+vitals|lighthouse|serp|search\s+engine|crawl\s+budget|schema\.org|open\s+graph)\b/i.test(cleanedText) && /\b(?:firecrawl|clean\s+markdown|into\s+(?:clean\s+)?markdown|scrape\s+into)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["content extraction not SEO"] };
  }
  if (opts.hasDownstreamExportSibling && idLow === "research-compendium" && /\b(?:export|convert)\s+(?:an?\s+|the\s+|my\s+)?(?:already\s+(?:finished|completed|built|generated)|existing)\b/i.test(cleanedText)) {
    return { vetoed: true, reason: "domain_incoherent", matched: ["downstream export of finished artifact"] };
  }
  void MARKETING_OR_RESEARCH_SKILL_RE;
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
  hasCatalogCommerceIntent,
  evaluateCatalogDomainAndCommerceVeto
};
