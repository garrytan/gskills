import {
  parseCredentialRequirements
} from "./chunk-JXEY6TBK.js";
import {
  CORE_SCHEMA,
  load
} from "./chunk-B4ZKPO7F.js";

// dist/util/bounded-yaml.js
var MAX_YAML_FRONTMATTER_BYTES = 64 * 1024;
var MAX_YAML_DEPTH = 8;
var MAX_YAML_ALIAS_EXPANSION = 65536;
var YamlLimitError = class extends Error {
  code;
  reason;
  mark;
  constructor(code, reason, mark = { line: 0, column: 0 }) {
    super(reason);
    this.name = "YamlLimitError";
    this.code = code;
    this.reason = reason;
    this.mark = mark;
  }
};
var YamlAliasBoundError = class extends YamlLimitError {
  constructor(mark, reason = "yaml aliases are not allowed in bounded YAML") {
    super("yaml_alias_rejected", reason, mark);
    this.name = "YamlAliasBoundError";
  }
};
function loadBoundedYaml(text, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_YAML_FRONTMATTER_BYTES;
  const maxDepth = opts.maxDepth ?? MAX_YAML_DEPTH;
  const rejectAliases = opts.rejectAliases ?? true;
  if (Number.isFinite(maxBytes) && Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new YamlLimitError("yaml_size_limit", `YAML frontmatter exceeds the ${maxBytes}-byte limit`, { line: 0, column: 0 });
  }
  let anchorRejected = null;
  let value;
  const jsYamlMaxDepth = Number.isFinite(maxDepth) ? Math.max(maxDepth + 1, 100) : 512;
  try {
    const loadOpts = {
      schema: opts.schema,
      json: opts.json,
      maxDepth: jsYamlMaxDepth,
      listener(_eventType, state) {
        if (!rejectAliases || anchorRejected)
          return;
        const anchors = state.anchorMap;
        if (anchors && Object.keys(anchors).length > 0) {
          anchorRejected = {
            line: Math.max(0, state.line ?? 0),
            column: Math.max(0, (state.position ?? 0) - (state.lineStart ?? 0))
          };
          throw new YamlAliasBoundError(anchorRejected);
        }
      }
    };
    value = load(text, loadOpts);
  } catch (err) {
    if (err instanceof YamlLimitError)
      throw err;
    const reason = err && typeof err === "object" && typeof err.reason === "string" ? err.reason : "";
    const depthDiag = reason || (err instanceof RangeError ? err.message : "");
    if (err instanceof RangeError || /nesting exceeded maxDepth|maximum call stack|stack size exceeded/i.test(depthDiag)) {
      const limitLabel = Number.isFinite(maxDepth) ? maxDepth : jsYamlMaxDepth;
      throw new YamlLimitError("yaml_depth_limit", `YAML nesting depth exceeds the maximum of ${limitLabel}`, { line: 0, column: 0 });
    }
    throw err;
  }
  const limit = text.length + MAX_YAML_ALIAS_EXPANSION;
  const memo = /* @__PURE__ */ new Map();
  const active = /* @__PURE__ */ new Set();
  const inspect = (node, depth) => {
    if (typeof node === "string")
      return { size: node.length, height: 0 };
    if (node === null || typeof node !== "object")
      return { size: 1, height: 0 };
    if (ArrayBuffer.isView(node))
      return { size: node.byteLength, height: 0 };
    const nextDepth = depth + 1;
    if (Number.isFinite(maxDepth) && nextDepth > maxDepth) {
      throw new YamlLimitError("yaml_depth_limit", `YAML nesting depth exceeds the maximum of ${maxDepth}`, { line: 0, column: 0 });
    }
    if (active.has(node)) {
      throw new YamlAliasBoundError({ line: 0, column: 0 }, "yaml aliases expand past the frontmatter size limit");
    }
    const known = memo.get(node);
    if (known !== void 0) {
      if (rejectAliases) {
        throw new YamlAliasBoundError({ line: 0, column: 0 });
      }
      if (Number.isFinite(maxDepth) && depth + known.height > maxDepth) {
        throw new YamlLimitError("yaml_depth_limit", `YAML nesting depth exceeds the maximum of ${maxDepth}`, { line: 0, column: 0 });
      }
      return known;
    }
    active.add(node);
    let total = 1;
    let maxChildHeight = 0;
    if (Array.isArray(node)) {
      for (const child of node) {
        const res = inspect(child, nextDepth);
        total += res.size;
        if (res.height > maxChildHeight)
          maxChildHeight = res.height;
        if (total > limit)
          break;
      }
    } else {
      for (const [key, child] of Object.entries(node)) {
        const res = inspect(child, nextDepth);
        total += key.length + res.size;
        if (res.height > maxChildHeight)
          maxChildHeight = res.height;
        if (total > limit)
          break;
      }
    }
    active.delete(node);
    const entry = { size: total, height: 1 + maxChildHeight };
    memo.set(node, entry);
    return entry;
  };
  if (inspect(value, 0).size <= limit)
    return value;
  const lines = text.split("\n");
  const line = Math.max(0, lines.findIndex((row) => ALIAS_TOKEN.test(row.replace(QUOTED_SCALAR, ""))));
  const at = ALIAS_TOKEN.exec((lines[line] ?? "").replace(QUOTED_SCALAR, ""));
  throw new YamlAliasBoundError({ line, column: at ? at.index + at[0].indexOf("*") : 0 }, "yaml aliases expand past the frontmatter size limit");
}
var ALIAS_TOKEN = /(?:^|[\s,[{])\*[^\s,[\]{}]/;
var QUOTED_SCALAR = /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g;

// dist/util/skill-description.js
function parseDescriptionField(raw) {
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^description:[ \t]*(.*)$/);
    if (!m)
      continue;
    const inline = m[1].trim();
    if (/^[|>][+-]?\d*$/.test(inline)) {
      const block = [];
      let baseIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim().length === 0) {
          block.push("");
          continue;
        }
        const indent = line.length - line.trimStart().length;
        if (baseIndent === null) {
          if (indent === 0)
            break;
          baseIndent = indent;
        }
        if (indent < baseIndent)
          break;
        block.push(line.slice(baseIndent));
      }
      const folded = block.join(" ").replace(/\s+/g, " ").trim();
      return folded.length > 0 ? folded : void 0;
    }
    const unq = inline.replace(/^(['"])([\s\S]*)\1$/, "$2").trim();
    return unq.length > 0 ? unq : void 0;
  }
  return void 0;
}
function firstProseLine(body) {
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (t.length === 0)
      continue;
    if (t.startsWith("#"))
      continue;
    if (t.startsWith("<!--"))
      continue;
    return t.replace(/^[*_>`-]+\s*/, "").trim();
  }
  return "";
}
function oneLineDescription(raw, body) {
  return parseDescriptionField(raw) ?? firstProseLine(body);
}

// dist/resolver/frontmatter.js
var SKILL_FILE_CAP_BYTES = 64 * 1024;
var BODY_CAP_BYTES = 4 * 1024;
var REF_FILE_CAP_BYTES = 16 * 1024;
var REF_EXCERPT_BYTES = 1024;
var MAX_REF_HEADINGS = 8;
var MAX_REF_SECTION_CHARS = 512;
var GENERIC_REF_STEMS = /* @__PURE__ */ new Set(["index", "readme", "overview", "notes", "guide", "reference", "references"]);
var GENERIC_REF_HEADINGS = /* @__PURE__ */ new Set([
  "overview",
  "usage",
  "when to use",
  "triggers",
  "steps",
  "examples",
  "example",
  "notes",
  "parameters",
  "arguments",
  "options",
  "output",
  "prerequisites",
  "references",
  "table of contents",
  "troubleshooting",
  "install",
  "installation",
  "setup",
  "configuration"
]);
var SKILL_JOB_REQUIRES = ["gmail", "calendar", "transcripts"];
var SKILL_JOBS_MAX = 16;
var SKILL_JOB_TEXT_MAX = 80;
var SKILL_JOB_MINUTES_MAX = 600;
var SIGNAL_ID = /^[a-z][a-z0-9_]{0,63}$/;
var CONTROL = /\u001b\[[0-9;?]*[ -\/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
function parseSkillJobs(v) {
  if (v === void 0 || v === null)
    return { jobs: [], problems: [] };
  if (!Array.isArray(v))
    return { jobs: [], problems: ["gbrain_jobs is not a list of jobs."] };
  const jobs = [];
  const problems = [];
  v.forEach((e, i) => {
    const o = e && typeof e === "object" && !Array.isArray(e) ? e : null;
    const bad = (why) => problems.push(`gbrain_jobs entry ${i + 1} ${why}`);
    if (!o)
      return bad("is not an object.");
    if (typeof o.signal !== "string" || !SIGNAL_ID.test(o.signal))
      return bad("has no signal id (lowercase letters, digits and underscores).");
    const job = typeof o.job === "string" ? o.job.replace(CONTROL, " ").replace(/\s+/g, " ").trim() : "";
    if (!job)
      return bad("has no job line.");
    if ([...job].length > SKILL_JOB_TEXT_MAX)
      return bad(`has a job line over ${SKILL_JOB_TEXT_MAX} characters.`);
    const requires = o.requires === void 0 ? [] : o.requires;
    if (!Array.isArray(requires) || requires.some((r) => !SKILL_JOB_REQUIRES.includes(r)))
      return bad(`has requires other than ${SKILL_JOB_REQUIRES.join(", ")}.`);
    const minutes = o.est_minutes_per_unit;
    if (minutes !== void 0 && !(typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 && minutes <= SKILL_JOB_MINUTES_MAX))
      return bad(`has est_minutes_per_unit outside 0 to ${SKILL_JOB_MINUTES_MAX}.`);
    if (o.install !== void 0 && typeof o.install !== "string")
      return bad("has an install that is not a string.");
    if (jobs.some((j) => j.signal === o.signal))
      return bad(`repeats the signal ${o.signal}.`);
    if (jobs.length >= SKILL_JOBS_MAX)
      return bad(`is past the first ${SKILL_JOBS_MAX} jobs.`);
    jobs.push({ signal: o.signal, job, requires: [...new Set(requires)].sort(), ...minutes !== void 0 ? { est_minutes_per_unit: minutes } : {} });
  });
  return { jobs, problems };
}
var SKILL_COMPOSES_MAX = 8;
var SKILL_COMPOSES_SECTIONS_MAX = 16;
var SKILL_COMPOSES_SECTION_CHARS_MAX = 64;
var SKILL_COMPOSES_ROLE_CHARS_MAX = 120;
var COMPOSE_SKILL_ID_RE = /^(?:[a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9]+(?:-[a-z0-9]+)*$/;
var COMPOSE_KEYS = /* @__PURE__ */ new Set(["skill", "mode", "sections", "role"]);
var COMPOSE_SECTION_BAD = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/;
function parseComposes(v) {
  if (v === void 0)
    return { composes: [], problems: [], present: false };
  if (!Array.isArray(v)) {
    return {
      composes: [],
      problems: ["composes must be a list of skill references (slug strings or {skill, mode?, sections?, role?} entries)."],
      present: true
    };
  }
  const problems = [];
  if (v.length > SKILL_COMPOSES_MAX) {
    problems.push(`composes has ${v.length} entries; at most ${SKILL_COMPOSES_MAX} direct dependencies are allowed.`);
  }
  const composes = [];
  const seen = /* @__PURE__ */ new Set();
  const limit = Math.min(v.length, SKILL_COMPOSES_MAX);
  for (let i = 0; i < limit; i++) {
    const e = v[i];
    const at = `composes entry ${i + 1}`;
    if (typeof e === "string") {
      if (!COMPOSE_SKILL_ID_RE.test(e)) {
        problems.push(`${at} has invalid skill id "${e.slice(0, 64)}" (expected lowercase kebab-case slug, optionally prefixed with namespace:).`);
        continue;
      }
      if (seen.has(e)) {
        problems.push(`composes/duplicate: ${at} repeats skill "${e}".`);
        continue;
      }
      seen.add(e);
      composes.push({ skill: e, mode: "required" });
      continue;
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      problems.push(`${at} must be a skill slug string or an object with keys skill, mode, sections, role.`);
      continue;
    }
    const o = e;
    const extraKeys = Object.keys(o).filter((k) => !COMPOSE_KEYS.has(k));
    if (extraKeys.length > 0) {
      problems.push(`${at} has unknown key(s): ${extraKeys.join(", ")} (allowed: skill, mode, sections, role).`);
    }
    if (typeof o.skill !== "string" || !COMPOSE_SKILL_ID_RE.test(o.skill)) {
      problems.push(`${at} must set skill to a lowercase kebab-case slug (optionally prefixed with namespace:).`);
      continue;
    }
    const skill = o.skill;
    if (seen.has(skill)) {
      problems.push(`composes/duplicate: ${at} repeats skill "${skill}".`);
      continue;
    }
    let mode = "required";
    if (o.mode !== void 0) {
      if (o.mode !== "required" && o.mode !== "optional") {
        problems.push(`${at} has invalid mode (expected "required" or "optional").`);
        continue;
      }
      mode = o.mode;
    }
    let sections;
    if (o.sections !== void 0) {
      if (!Array.isArray(o.sections)) {
        problems.push(`${at} sections must be a list of strings.`);
        continue;
      }
      if (o.sections.length > SKILL_COMPOSES_SECTIONS_MAX) {
        problems.push(`${at} has ${o.sections.length} sections; at most ${SKILL_COMPOSES_SECTIONS_MAX} are allowed.`);
        continue;
      }
      const parsedSec = [];
      const seenSec = /* @__PURE__ */ new Set();
      let secBad = false;
      for (const rawSec of o.sections) {
        if (typeof rawSec !== "string") {
          problems.push(`${at} sections must contain only strings.`);
          secBad = true;
          break;
        }
        const trimmed = rawSec.trim();
        if (!trimmed || [...trimmed].length > SKILL_COMPOSES_SECTION_CHARS_MAX || COMPOSE_SECTION_BAD.test(trimmed)) {
          problems.push(`${at} has invalid section "${rawSec.slice(0, 40)}" (1..${SKILL_COMPOSES_SECTION_CHARS_MAX} visible characters, no control characters or angle brackets).`);
          secBad = true;
          break;
        }
        if (!seenSec.has(trimmed)) {
          seenSec.add(trimmed);
          parsedSec.push(trimmed);
        }
      }
      if (secBad)
        continue;
      if (parsedSec.length > 0)
        sections = parsedSec;
    }
    let role;
    if (o.role !== void 0) {
      if (typeof o.role !== "string") {
        problems.push(`${at} role must be a string.`);
        continue;
      }
      const cleaned = o.role.replace(CONTROL, " ").replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();
      if (!cleaned) {
        problems.push(`${at} role must contain visible text.`);
        continue;
      }
      if ([...cleaned].length > SKILL_COMPOSES_ROLE_CHARS_MAX) {
        problems.push(`${at} role exceeds ${SKILL_COMPOSES_ROLE_CHARS_MAX} characters.`);
        continue;
      }
      role = cleaned;
    }
    seen.add(skill);
    composes.push({
      skill,
      mode,
      ...sections ? { sections } : {},
      ...role ? { role } : {}
    });
  }
  if (problems.length > 0)
    return { composes: [], problems, present: true };
  return { composes, problems: [], present: true };
}
var cleanText = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
function sliceUtf8(text, maxBytes) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes)
    return text;
  return buf.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/, "");
}
var FRONTMATTER_RE = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;
function boundBody(text) {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const body = normalized.replace(FRONTMATTER_RE, "").trim();
  return sliceUtf8(body, BODY_CAP_BYTES);
}
function yamlFields(raw, opts = {}) {
  try {
    const v = loadBoundedYaml(raw, { schema: CORE_SCHEMA, json: false, ...opts });
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
function extractFrontmatter(input, opts = {}) {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = FRONTMATTER_RE.exec(text);
  if (!m) {
    return { present: false, raw: "", data: null, body: text, frontmatterBytes: 0 };
  }
  const raw = m[1] ?? "";
  const body = text.slice(m[0].length);
  const frontmatterBytes = Buffer.byteLength(raw, "utf8");
  try {
    const v = loadBoundedYaml(raw, {
      schema: CORE_SCHEMA,
      json: false,
      maxBytes: MAX_YAML_FRONTMATTER_BYTES,
      ...opts
    });
    const data = v && typeof v === "object" && !Array.isArray(v) ? v : null;
    return { present: true, raw, data, body, frontmatterBytes };
  } catch (err) {
    return {
      present: true,
      raw,
      data: null,
      body,
      frontmatterBytes,
      error: err instanceof Error ? err : new Error(String(err))
    };
  }
}
var DEPRECATED_LINE = /^deprecated:\s*["']?true["']?\s*(?:#.*)?$/im;
var DISABLE_MODEL_INVOCATION_LINE = /^\s*["']?disable-model-invocation["']?\s*:\s*["']?true["']?\s*(?:#.*)?$/im;
var INELIGIBLE_LINE = /^\s*["']?eligible["']?\s*:\s*["']?false["']?\s*(?:#.*)?$/im;
var COMPOSES_LINE = /^\s*["']?composes["']?\s*:/im;
var isDeprecated = (fm, raw) => fm ? fm.deprecated === true || fm.deprecated === "true" : DEPRECATED_LINE.test(raw);
function restricted(v) {
  if (v === void 0 || v === null)
    return false;
  if (typeof v === "string")
    return cleanText(v) !== "";
  if (Array.isArray(v))
    return v.some((x) => restricted(x));
  return true;
}
var AUDIENCE_LINE = /^\s*["']?audience["']?\s*:/im;
function ownerOnly(text, raw, fm) {
  if (fm)
    return Object.entries(fm).some(([k, v]) => k.toLowerCase() === "audience" && restricted(v));
  if (raw !== null)
    return AUDIENCE_LINE.test(raw);
  return /^\s*---[ \t]*\n/.test(text) && AUDIENCE_LINE.test(text);
}
function stringList(v) {
  if (typeof v === "string")
    return [cleanText(v)].filter(Boolean);
  if (!Array.isArray(v))
    return [];
  return v.filter((x) => typeof x === "string" || typeof x === "number").map(cleanText).filter(Boolean);
}
function parseSkillDoc(input) {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = FRONTMATTER_RE.exec(text);
  const unclosedFence = !m && /^---[ \t]*\n/.test(text);
  const raw = m ? m[1] ?? "" : unclosedFence ? text.slice(text.indexOf("\n") + 1) : "";
  let fm = null;
  let fmRejectedByLimit = unclosedFence;
  if (m) {
    try {
      const v = loadBoundedYaml(raw, { schema: CORE_SCHEMA, json: false });
      fm = v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch (err) {
      fm = null;
      const reason = err && typeof err === "object" && typeof err.reason === "string" ? err.reason : "";
      if (err instanceof YamlLimitError || /duplicated mapping key/i.test(reason))
        fmRejectedByLimit = true;
    }
  }
  const bodyText = m ? text.slice(m[0].length) : text;
  const yamlDescription = fm && typeof fm.description === "string" ? cleanText(fm.description) : "";
  const description = yamlDescription || cleanText(oneLineDescription(raw, bodyText.replace(/^\n/, "")));
  const whenToUse = fm ? cleanText(fm.when_to_use ?? fm["when-to-use"] ?? "") : "";
  const replacedBy = fm && typeof fm.replaced_by === "string" ? cleanText(fm.replaced_by) : "";
  const jobs = fm ? parseSkillJobs(fm.gbrain_jobs).jobs : [];
  const mutating = fm && typeof fm.mutating === "boolean" ? fm.mutating : fm && (fm.mutating === "true" || fm.mutating === "false") ? fm.mutating === "true" : void 0;
  const pinLine = fm && typeof fm["pin-line"] === "string" ? cleanText(fm["pin-line"]) : "";
  const proactive = fm && typeof fm.proactive === "string" ? cleanText(fm.proactive) : "";
  const env = fm && Array.isArray(fm.env) ? stringList(fm.env) : [];
  const parsedCreds = fm && fm.credentials !== void 0 && fm.credentials !== null ? parseCredentialRequirements(fm.credentials, { skillEnv: env }) : { credentials: [], problems: [] };
  const credentials = parsedCreds.problems.length === 0 ? parsedCreds.credentials : [];
  const credentialsProblems = parsedCreds.problems;
  let composes = [];
  let composesProblems = [];
  if (fm) {
    if (Object.hasOwn(fm, "composes")) {
      const parsedComposes = parseComposes(fm.composes);
      composes = parsedComposes.composes;
      composesProblems = parsedComposes.problems;
    }
  } else if ((m || unclosedFence) && COMPOSES_LINE.test(raw)) {
    composesProblems = ["composes frontmatter failed YAML parsing (malformed YAML, alias, or unclosed frontmatter fence); fix composes: syntax."];
  }
  const modelInvocable = fmRejectedByLimit ? false : fm ? !(fm["disable-model-invocation"] === true || fm["disable-model-invocation"] === "true") : !(m && DISABLE_MODEL_INVOCATION_LINE.test(raw));
  const eligible = fmRejectedByLimit ? false : fm ? !(fm.eligible === false || fm.eligible === "false") : !(m && INELIGIBLE_LINE.test(raw));
  return {
    name: fm && (typeof fm.name === "string" || typeof fm.name === "number") ? cleanText(fm.name) || void 0 : void 0,
    description,
    ...whenToUse ? { whenToUse } : {},
    triggers: fm ? stringList(fm.triggers) : [],
    modelInvocable,
    eligible,
    deprecated: isDeprecated(fm, raw),
    ...replacedBy ? { replacedBy } : {},
    ...ownerOnly(text, m ? raw : null, fm) ? { audience: "owner" } : {},
    ...jobs.length ? { jobs } : {},
    ...mutating !== void 0 ? { mutating } : {},
    ...pinLine ? { pinLine } : {},
    ...proactive ? { proactive } : {},
    ...env.length ? { env } : {},
    ...credentials.length ? { credentials } : {},
    ...credentialsProblems.length ? { credentialsProblems } : {},
    ...composes.length ? { composes } : {},
    ...composesProblems.length ? { composesProblems } : {},
    body: boundBody(text)
  };
}
function parseReferenceDoc(input, stemName) {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const raw = m ? m[1] : "";
  const fm = m ? yamlFields(raw) : null;
  const bodyText = (m ? text.slice(m[0].length) : text).trim();
  const triggers = [];
  const seen = /* @__PURE__ */ new Set();
  const addTrigger = (v) => {
    const t = cleanText(v);
    if (!t)
      return;
    const key = t.toLowerCase();
    if (seen.has(key))
      return;
    seen.add(key);
    triggers.push(t);
  };
  const stemClean = cleanText(stemName.replace(/[-_]+/g, " "));
  if (stemClean && !GENERIC_REF_STEMS.has(stemClean.toLowerCase()))
    addTrigger(stemClean);
  if (fm && (typeof fm.name === "string" || typeof fm.name === "number"))
    addTrigger(String(fm.name).replace(/[-_:]+/g, " "));
  if (fm)
    for (const t of stringList(fm.triggers))
      addTrigger(t);
  const headings = [];
  const triggerSectionLines = [];
  const bodyLines = [];
  let fenceChar = "";
  let fenceLen = 0;
  let inTriggerSection = false;
  let sawTriggerLine = false;
  let sawTriggerBullet = false;
  let lastBulletAdmitted = false;
  let lastWasProseTrigger = false;
  let sawBlankAfterTrigger = false;
  let triggerChars = 0;
  for (const line of bodyText.split("\n")) {
    const trimmed = line.trim();
    if (fenceLen > 0) {
      if (trimmed.startsWith(fenceChar.repeat(fenceLen)) && trimmed.slice(fenceLen).replaceAll(fenceChar, "").trim() === "") {
        fenceChar = "";
        fenceLen = 0;
      }
      bodyLines.push(line);
      continue;
    }
    const fmLine = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fmLine) {
      const marker = fmLine[1];
      const rest = fmLine[2];
      if (!(marker[0] === "`" && rest.includes(marker))) {
        fenceChar = marker[0];
        fenceLen = marker.length;
      }
      bodyLines.push(line);
      continue;
    }
    const hm = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (hm) {
      const level = hm[1].length;
      let rawHeading = hm[2];
      let end = rawHeading.length;
      while (end > 0 && rawHeading[end - 1] === "#")
        end--;
      if (end < rawHeading.length && (end === 0 || /\s/.test(rawHeading[end - 1])))
        rawHeading = rawHeading.slice(0, end);
      const heading = cleanText(rawHeading.replace(/[`*_]/g, ""));
      const lower = heading.toLowerCase();
      inTriggerSection = level <= 3 && (lower === "when to use" || lower === "triggers" || lower === "trigger phrases");
      sawTriggerLine = false;
      sawTriggerBullet = false;
      lastBulletAdmitted = false;
      lastWasProseTrigger = false;
      sawBlankAfterTrigger = false;
      if (level <= 3 && heading && !GENERIC_REF_HEADINGS.has(lower) && headings.length < MAX_REF_HEADINGS)
        headings.push(heading);
      if (!inTriggerSection)
        bodyLines.push(line);
      continue;
    }
    if (!inTriggerSection) {
      bodyLines.push(line);
      continue;
    }
    if (!trimmed) {
      if (sawTriggerLine)
        sawBlankAfterTrigger = true;
      lastWasProseTrigger = false;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const isBullet = /^(?:[-*+]|\d+[.)])\s+/.test(trimmed);
    if (sawTriggerBullet) {
      if (isBullet) {
        sawBlankAfterTrigger = false;
        lastWasProseTrigger = false;
      } else if (!sawBlankAfterTrigger && indent >= 2 && triggerSectionLines.length > 0) {
        if (lastBulletAdmitted && triggerChars < MAX_REF_SECTION_CHARS) {
          const cont = cleanText(trimmed);
          if (cont) {
            const piece = cont.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
            if (piece) {
              triggerSectionLines[triggerSectionLines.length - 1] += ` ${piece}`;
              triggerChars += piece.length + 1;
            }
          }
        }
        continue;
      } else {
        inTriggerSection = false;
        lastBulletAdmitted = false;
        lastWasProseTrigger = false;
        bodyLines.push(line);
        continue;
      }
    } else if (sawBlankAfterTrigger && !isBullet) {
      inTriggerSection = false;
      lastWasProseTrigger = false;
      bodyLines.push(line);
      continue;
    } else if (!isBullet && !lastWasProseTrigger && trimmed.endsWith(":")) {
      sawBlankAfterTrigger = false;
      continue;
    } else if (!isBullet && lastWasProseTrigger && !sawBlankAfterTrigger && triggerSectionLines.length > 0) {
      if (triggerChars < MAX_REF_SECTION_CHARS) {
        const cont = cleanText(trimmed);
        if (cont) {
          const piece = cont.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
          if (piece) {
            triggerSectionLines[triggerSectionLines.length - 1] += ` ${piece}`;
            triggerChars += piece.length + 1;
          }
        }
      }
      continue;
    }
    if (isBullet)
      lastBulletAdmitted = false;
    if (triggerChars < MAX_REF_SECTION_CHARS) {
      const cleaned = cleanText(trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ""));
      if (cleaned) {
        const piece = cleaned.slice(0, MAX_REF_SECTION_CHARS - triggerChars);
        if (piece) {
          triggerSectionLines.push(piece);
          triggerChars += piece.length + 1;
          sawTriggerLine = true;
          sawBlankAfterTrigger = false;
          if (isBullet) {
            sawTriggerBullet = true;
            lastBulletAdmitted = true;
            lastWasProseTrigger = false;
          } else {
            lastWasProseTrigger = true;
          }
        }
      }
    }
  }
  if (headings.length > 0)
    addTrigger(headings[0]);
  const primaryTriggerCount = triggers.length;
  for (let i = 1; i < headings.length; i++)
    addTrigger(headings[i]);
  for (const line of triggerSectionLines)
    addTrigger(line);
  const proseBody = bodyLines.join("\n").trim();
  const yamlDesc = fm && typeof fm.description === "string" ? cleanText(fm.description) : "";
  const whenToUse = fm ? cleanText(fm.when_to_use ?? fm["when-to-use"] ?? "") : "";
  const firstDesc = yamlDesc || (proseBody ? cleanText(oneLineDescription(raw, proseBody)) : "");
  const description = whenToUse ? `${firstDesc} ${whenToUse}`.trim() : firstDesc;
  return { triggers, description, body: sliceUtf8(proseBody, REF_EXCERPT_BYTES), primaryTriggerCount };
}

export {
  MAX_YAML_FRONTMATTER_BYTES,
  MAX_YAML_DEPTH,
  MAX_YAML_ALIAS_EXPANSION,
  YamlLimitError,
  YamlAliasBoundError,
  loadBoundedYaml,
  SKILL_FILE_CAP_BYTES,
  BODY_CAP_BYTES,
  REF_FILE_CAP_BYTES,
  parseSkillJobs,
  SKILL_COMPOSES_MAX,
  SKILL_COMPOSES_SECTIONS_MAX,
  SKILL_COMPOSES_SECTION_CHARS_MAX,
  SKILL_COMPOSES_ROLE_CHARS_MAX,
  COMPOSE_SKILL_ID_RE,
  parseComposes,
  cleanText,
  boundBody,
  yamlFields,
  extractFrontmatter,
  restricted,
  parseSkillDoc,
  parseReferenceDoc
};
