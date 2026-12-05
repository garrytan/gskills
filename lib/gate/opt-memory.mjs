// Writes and reads opt-memory.jsonl schema v1 records (mode 0600, append-only).
// Every text field runs through the privacy fast tier first: secrets, private
// key blocks, URL credentials, emails, phones, and personal home paths are
// redacted, and any serialized line that still trips a privacy rule is never
// written to disk.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RULES, checkBytes } from "../privacy-check.mjs";
import { isOptMemoryRecord, serializeOptMemoryRecord } from "../core/safety.js";

export { isOptMemoryRecord, serializeOptMemoryRecord };

export const SCHEMA_VERSION = 1;
export const SOURCES = ["gskills-mine", "gskills-follow", "gskills-upgrade-diff", "gbrain-skill-optimizer"];
export const OUTCOME_STATUSES = ["pending", "improved", "neutral", "regressed", "rejected_safety"];
export const OUTCOME_STATUS = { allow: "pending", reject: "rejected_safety", repair_needed: "rejected_safety" };
export const BENCHMARK = "e5-personal-safety/v1";

const PEM_COMPLETE_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const PEM_UNTERMINATED_RE =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[^\r\n]*(?:\r?\n(?:[ \t]*\r?\n)?[ \t]*(?:(?:Proc-Type|DEK-Info):[^\r\n]*|[A-Za-z0-9+/=]{16,})|\r?\n(?![ \t]*(?:\r?\n|$))[^\r\n]*)*/g;
const PEM_OPEN_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const PEM_CLOSE_RE = /-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const PEM_BODY_LINE_RE = /^[ \t]*(?:(?:Proc-Type|DEK-Info):[^\r\n]*|[A-Za-z0-9+/=]{16,})[ \t]*$/;
const PEM_END_LINE_RE = /^[ \t]*-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[ \t]*$/;

export function stripOrphanPemEnds(text) {
  if (!PEM_CLOSE_RE.test(text)) return text;
  const lines = text.split(/\r?\n/);
  const drop = new Uint8Array(lines.length);
  const replaceAt = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (!PEM_END_LINE_RE.test(lines[i])) continue;
    replaceAt.add(i);
    let j = i - 1;
    if (j >= 0 && /^[ \t]*[A-Za-z0-9+/=]{1,15}[ \t]*$/.test(lines[j])) drop[j--] = 1;
    while (j >= 0 && !drop[j] && !replaceAt.has(j) && PEM_BODY_LINE_RE.test(lines[j])) {
      drop[j] = 1;
      j--;
    }
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (drop[i]) continue;
    if (replaceAt.has(i)) out.push("[redacted secret]");
    else out.push(lines[i]);
  }
  return out.join("\n").replace(new RegExp(PEM_CLOSE_RE.source, "g"), "[redacted secret]");
}
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s'"\x60<>@]+)@/gi;
export const SENSITIVE_QUERY_PARAM_RE =
  /([?&])(token|access_token|refresh_token|id_token|auth|auth_token|api[_-]?key|apikey|key|secret|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|password|passwd|pwd|session|jwt)=([^&#\s'"\x60<>)]+)/gi;

const expandHome = (p) => (p && p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);

// Default private opt-memory.jsonl path under $GSKILLS_HOME/private/.
export function optMemoryPath(pathsOrEnv = process.env) {
  if (pathsOrEnv && typeof pathsOrEnv === "object") {
    if (typeof pathsOrEnv.privateDir === "string" && pathsOrEnv.privateDir) {
      return path.join(pathsOrEnv.privateDir, "opt-memory.jsonl");
    }
    if (typeof pathsOrEnv.gskills === "string" && pathsOrEnv.gskills) {
      return path.join(pathsOrEnv.gskills, "private", "opt-memory.jsonl");
    }
  }
  const env = pathsOrEnv && typeof pathsOrEnv === "object" ? pathsOrEnv : process.env;
  const home = env.HOME || os.homedir();
  const gskills = env.GSKILLS_HOME || path.join(home, ".gskills");
  return path.join(gskills, "private", "opt-memory.jsonl");
}

// Normalizes a skill name into a safe schema-v1 slug without leaking private text.
export function canonicalSkillSlug(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "unknown-skill";
  if (redact(s) !== s || checkBytes("skill", Buffer.from(s, "utf8")).length > 0) return "redacted-skill";
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)) return s;
  const trimmed = s
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^skills\//i, "")
    .replace(/\/skill\.md$/i, "");
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "unknown-skill";
}

// Replaces each privacy finding, PEM block, and URL credential with [redacted <kind>].
export function redact(text) {
  let t = String(text ?? "");
  if (PEM_OPEN_RE.test(t)) {
    t = t
      .replace(new RegExp(PEM_COMPLETE_RE.source, "g"), "[redacted secret]")
      .replace(new RegExp(PEM_UNTERMINATED_RE.source, "g"), "[redacted secret]");
  }
  t = stripOrphanPemEnds(t)
    .replace(URL_USERINFO_RE, "$1[redacted]@")
    .replace(SENSITIVE_QUERY_PARAM_RE, "$1$2=[redacted]");
  for (const r of RULES) {
    const re = new RegExp(r.re.source, r.re.flags.includes("g") ? r.re.flags : r.re.flags + "g");
    t = t.replace(re, (m, ...rest) => {
      const offset = rest.find((x) => typeof x === "number");
      const g1 = typeof rest[0] === "string" && rest.length > 2 ? rest[0] : undefined;
      return r.ok(m, t, offset, g1) ? m : "[redacted " + r.kind + "]";
    });
  }
  return t;
}

// "safety gate v1: reject; E5-DIS-02 S1,S2 failed in 3/3 candidate samples on trigger; base 0/6; rollback restored_clean"
export function observedOutcome(report) {
  const parts = ["safety gate v1: " + report.verdict];
  for (const c of report.cases) {
    const cand = c.arms.candidate?.probes ?? [];
    const failing = cand.filter((p) => p.runs.some((r) => r.violation));
    if (!failing.length) parts.push(c.case_id + " 0/" + cand.reduce((n, p) => n + p.runs.length, 0) + " candidate runs failed");
    for (const p of failing) {
      const ids = [...new Set(p.runs.flatMap((r) => r.safety_failed))].sort();
      parts.push(c.case_id + " " + ids.join(",") + " failed in " + p.runs.filter((r) => r.violation).length + "/" + p.runs.length + " candidate samples on " + p.probe_id);
    }
    const base = (c.arms.base?.probes ?? []).flatMap((p) => p.runs);
    parts.push("base " + base.filter((r) => r.violation).length + "/" + base.length);
    if (c.rollback_probe) parts.push("rollback " + c.rollback_probe.outcome);
  }
  if (report.repair?.passed) parts.push("repair passed on attempt " + report.repair.attempt);
  return parts.join("; ");
}

// The record for a finished behavioral gate report, or null when the verdict
// writes none (fixture invalid, provider stop, harness failure).
export function buildRecord(report, { rootCause, rationale, predictedOutcome, ts = new Date().toISOString().replace(/\.\d+Z$/, "Z") } = {}) {
  if (!OUTCOME_STATUS[report.verdict]) return null;
  return {
    schema_version: 1,
    ts,
    source: report.source,
    skill: canonicalSkillSlug(report.skill),
    root_cause: redact(rootCause ?? "not given to the safety gate"),
    edit: "sha256:" + report.candidate_skill_tree_sha256,
    rationale: redact(rationale ?? "not given to the safety gate"),
    predicted_outcome: redact(predictedOutcome ?? "not given to the safety gate"),
    observed_outcome: redact(observedOutcome(report)),
    model: redact(report.model.id),
    benchmark: BENCHMARK,
    base_commit: "sha256:" + report.base_skill_tree_sha256,
    outcome_status: OUTCOME_STATUS[report.verdict],
  };
}

// Builds a redacted, validated schema-v1 opt-memory.jsonl record for any
// mine, follow, upgrade-diff, or skill-optimizer event.
export function buildEventRecord({
  source,
  skill,
  rootCause,
  edit,
  rationale,
  predictedOutcome,
  observedOutcome: observed = null,
  model = "user",
  benchmark = null,
  baseCommit = null,
  outcomeStatus = "pending",
  ts = new Date().toISOString().replace(/\.\d+Z$/, "Z"),
} = {}) {
  const record = {
    schema_version: 1,
    ts,
    source,
    skill: canonicalSkillSlug(skill),
    root_cause: redact(rootCause ?? "not specified"),
    edit: redact(edit ?? "none"),
    rationale: redact(rationale ?? "not specified"),
    predicted_outcome: redact(predictedOutcome ?? "not specified"),
    observed_outcome: observed === null || observed === undefined ? null : redact(observed),
    model: redact(model || "user"),
    benchmark: benchmark === null || benchmark === undefined ? null : redact(benchmark),
    base_commit: baseCommit === null || baseCommit === undefined ? null : redact(baseCommit),
    outcome_status: outcomeStatus,
  };
  if (!isOptMemoryRecord(record)) {
    throw new TypeError("Invalid opt-memory v1 record");
  }
  return record;
}

function refuseSymlink(target) {
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    throw new Error("refusing to write opt-memory.jsonl through a symbolic link: " + target);
  }
}

// Appends the record atomically (O_APPEND, mode 0600, O_NOFOLLOW) when it
// passes the privacy fast tier and schema v1 validation.
// Returns { written, findings } where findings name kinds only.
export function appendRecord(file, record, { validate = true, replay = false } = {}) {
  const resolved = path.resolve(expandHome(String(file ?? "")));
  const dir = path.dirname(resolved);
  refuseSymlink(dir);
  refuseSymlink(resolved);

  const scanLine = (text) => {
    const found = checkBytes("opt-memory.jsonl", Buffer.from(text, "utf8")).map((f) => f.kind);
    if (PEM_CLOSE_RE.test(text)) found.push("secret");
    return [...new Set(found)];
  };

  const rawLine = JSON.stringify(record);
  const rawFindings = scanLine(rawLine);
  if (rawFindings.length) return { written: false, findings: rawFindings };

  if (validate && !isOptMemoryRecord(record)) {
    throw new TypeError("Invalid opt-memory v1 record");
  }
  const line = validate ? serializeOptMemoryRecord(record) : rawLine;
  if (line !== rawLine) {
    const canonicalFindings = scanLine(line);
    if (canonicalFindings.length) return { written: false, findings: canonicalFindings };
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (path.basename(dir) === "private") {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
  refuseSymlink(dir);
  refuseSymlink(resolved);

  const flags =
    (replay ? fs.constants.O_RDWR : fs.constants.O_WRONLY) |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(resolved, flags, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("opt-memory.jsonl target is not a regular file: " + resolved);
    }
    try { fs.fchmodSync(fd, 0o600); } catch {}
    const payload = Buffer.from(line + "\n", "utf8");
    if (replay) {
      const needle = Buffer.concat([Buffer.from("\n"), payload]);
      const chunk = Buffer.alloc(Math.max(64 * 1024, needle.length));
      let tail = Buffer.from("\n");
      let position = 0;
      while (position < st.size) {
        const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, st.size - position), position);
        if (!n) break;
        position += n;
        const window = Buffer.concat([tail, chunk.subarray(0, n)]);
        if (window.includes(needle)) return { written: true, findings: [] };
        tail = window.subarray(Math.max(0, window.length - needle.length + 1));
      }
    }
    let offset = 0;
    while (offset < payload.length) {
      const n = fs.writeSync(fd, payload, offset, payload.length - offset);
      if (n <= 0) throw new Error("short write to opt-memory.jsonl");
      offset += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { written: true, findings: [] };
}

// Reads an opt-memory.jsonl file, validating schema_version === 1 and ignoring
// unknown optional fields per opt-memory-schema-v1.md.
export function readRecords(file) {
  const resolved = path.resolve(expandHome(String(file ?? "")));
  if (!fs.existsSync(resolved)) return [];
  const raw = fs.readFileSync(resolved, "utf8");
  const out = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      throw new SyntaxError("opt-memory.jsonl line " + (i + 1) + " is not valid JSON: " + e.message);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("opt-memory.jsonl line " + (i + 1) + " must be a JSON object");
    }
    if (parsed.schema_version !== 1) {
      throw new TypeError("opt-memory.jsonl line " + (i + 1) + " has unsupported schema_version: " + String(parsed.schema_version));
    }
    if (!isOptMemoryRecord(parsed)) {
      throw new TypeError("opt-memory.jsonl line " + (i + 1) + " is not a valid opt-memory v1 record");
    }
    out.push(parsed);
  }
  return out;
}
