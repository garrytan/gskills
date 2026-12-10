import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RULES as PRIVACY_RULES } from "./privacy-check.mjs";

// Uniform exit codes for skill CLI scripts (documented in the installer error guide).
export const EXIT_CODES = Object.freeze({
  OK: 0,
  RUNTIME: 1,
  USAGE: 2,
  WARNINGS: 3,
  UNAVAILABLE: 4,
  FINDINGS: 5,
});

export const EXIT_REGISTRY = Object.freeze([
  Object.freeze({ code: EXIT_CODES.OK, name: "clean", meaning: "Command succeeded and all requested checks passed." }),
  Object.freeze({ code: EXIT_CODES.RUNTIME, name: "runtime", meaning: "Runtime, I/O, network, subprocess timeout/overflow, or unexpected internal error." }),
  Object.freeze({ code: EXIT_CODES.USAGE, name: "usage", meaning: "CLI usage error, schema validation error, or destination-exists no-clobber refusal." }),
  Object.freeze({ code: EXIT_CODES.WARNINGS, name: "warnings", meaning: "Completed with advisory warnings (below --fail-on threshold, stale baseline rules_version, or downgraded unverified check)." }),
  Object.freeze({ code: EXIT_CODES.UNAVAILABLE, name: "unavailable", meaning: "Requested capability unavailable (missing or too-old host binary, unverified required tie-out, or insufficient source coverage)." }),
  Object.freeze({ code: EXIT_CODES.FINDINGS, name: "findings", meaning: "Security or audit findings met or exceeded the active --fail-on threshold." }),
]);

// Canonical skill-slug to GSKILLS_<PREFIX>_<REASON> code prefix mapping.
export const SKILL_PREFIXES = Object.freeze({
  "skill-security-audit": "AUDIT",
  "code-security-audit": "SECSCAN",
  "spreadsheet-author": "XLSX",
  "slide-deck": "DECK",
  "upstream-skill-sync": "SYNC",
  "govuk-style": "PLAIN",
  "nda-triage": "LEGAL",
  "contract-review": "LEGAL",
  "diligence-table": "LEGAL",
  "duckdb-sql": "DUCKDB",
  "local-eda": "EDA",
  "statistical-analysis": "STAT",
  "data-viz-audit": "VIZ",
  "pricing-model": "PRICING",
  "landing-page-cro": "CRO",
  "technical-seo-audit": "SEO",
  "decision-matrix": "DECIDE",
  "last30days-pulse": "PULSE",
  "diagram-design": "SVG",
  "page-layout": "DOM",
  "visual-design-eval": "CSS",
  "ui-craft": "UI",
  "video-clip": "VIDEO",
  "browser-use": "BROWSER",
  "book-to-skills": "BOOKS",
});

export const SIDE_EFFECTS = Object.freeze(["none", "partial", "complete", "unknown"]);

const DEFAULT_RECOVERY = Object.freeze({
  none: "Nothing was changed. Apply the fix, then run the command again.",
  partial: "Partial files or state may remain. Inspect the destination before retrying.",
  complete: "The primary action finished; only a follow-up step failed.",
  unknown: "The command stopped unexpectedly and side effects are unknown. Inspect the target state before retrying.",
});

const CODE_RE = /^GSKILLS_[A-Z0-9]+_[A-Z0-9_]+$/;
const STOP_SIGNALS = ["SIGINT", "SIGTERM"];
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_TRACE_MAX_BYTES = 32 * 1024;
const SECRET_RULES = PRIVACY_RULES.filter((r) => r.kind === "secret");

const QUERY_SECRET_RE = /([?&](?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|auth|key|secret|password|passwd|sig|signature|client_secret)=)([^&\s'"#<>]+)/gi;
const HEADER_SECRET_RE = /\b((?:authorization|proxy-authorization)\s*:\s*(?:bearer|basic|token)\s+|(?:x-api-key|x-auth-token|api-key)\s*:\s*)([^\s'",;\r\n]+)/gi;

export function skillPrefix(skillOrPrefix) {
  if (!skillOrPrefix) return "SKILL";
  const raw = String(skillOrPrefix).trim();
  if (Object.hasOwn(SKILL_PREFIXES, raw)) return SKILL_PREFIXES[raw];
  const upper = raw.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return upper || "SKILL";
}

export function makeErrorCode(skillOrPrefix, reason) {
  const prefix = skillPrefix(skillOrPrefix);
  const suffix = String(reason || "ERROR")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "ERROR";
  return "GSKILLS_" + prefix + "_" + suffix;
}

export function errorDocsLink(skill, code) {
  const anchor = String(code || "gskills_error").toLowerCase();
  if (skill && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill)) {
    return "skills/" + skill + "/ERRORS.md#" + anchor;
  }
  return ["lib", "install", "ERRORS.md"].join("/") + "#" + anchor;
}

function collectSecretStrings(secretValues) {
  const out = new Set();
  const add = (v) => {
    if (typeof v === "string" && v.length >= 4) {
      out.add(v);
      try {
        const enc = encodeURIComponent(v);
        if (enc !== v && enc.length >= 4) out.add(enc);
      } catch {}
    }
  };
  if (!secretValues) return [];
  if (typeof secretValues === "string") add(secretValues);
  else if (Array.isArray(secretValues) || secretValues instanceof Set) {
    for (const v of secretValues) add(v);
  } else if (typeof secretValues === "object") {
    for (const v of Object.values(secretValues)) add(v);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// Strips configured secret values (raw and URL-encoded), query-string secret
// parameters, auth headers, and optionally common secret/key token shapes.
export function scrubSecrets(text, secretValues = [], { redactShapes = true } = {}) {
  let s = String(text ?? "");
  if (!s) return s;
  if (redactShapes) s = s.replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[REDACTED]");
  const secrets = collectSecretStrings(secretValues);
  for (const secret of secrets) {
    if (s.includes(secret)) s = s.split(secret).join("[REDACTED]");
  }
  s = s.replace(QUERY_SECRET_RE, "$1[REDACTED]");
  s = s.replace(HEADER_SECRET_RE, "$1[REDACTED]");
  if (redactShapes) {
    for (const rule of SECRET_RULES) {
      const re = new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : rule.re.flags + "g");
      s = s.replace(re, (match, ...args) => {
        const offset = args[args.length - 2];
        const whole = args[args.length - 1];
        const g1 = args.length > 2 ? args[0] : undefined;
        if (rule.ok(match, whole, offset, g1)) return match;
        return "[REDACTED]";
      });
    }
  }
  return s;
}

export const SENSITIVE_URL_PARAM_RE = /^(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|auth|key|secret|password|passwd|sig|signature|client_secret|x-amz-signature|x-amz-credential|x-amz-security-token|session|jwt|bearer|code)$/i;

function decodeUrlKey(rawKey) {
  let decoded = String(rawKey ?? "").replace(/\+/g, " ");
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return decoded.trim();
}

const URL_PARAM_LAYERS = [
  { splitRe: /([&#])/, eqRe: /(=)/ },
  { splitRe: /([?])/, eqRe: /(=)/ },
  { splitRe: /(;)/, eqRe: /(=)/ },
  { splitRe: /(%(?:26|23))/i, eqRe: /(=|%3d)/i },
  { splitRe: /(%3f)/i, eqRe: /(=|%3d)/i },
  { splitRe: /(%3b)/i, eqRe: /(=|%3d)/i },
  { splitRe: /(%25(?:26|23))/i, eqRe: /(=|%3d|%253d)/i },
  { splitRe: /(%253f)/i, eqRe: /(=|%3d|%253d)/i },
  { splitRe: /(%253b)/i, eqRe: /(=|%3d|%253d)/i },
];

function hasNestedDelimiter(text, fromDepth) {
  for (let d = fromDepth; d < URL_PARAM_LAYERS.length; d += 1) {
    if (URL_PARAM_LAYERS[d].splitRe.test(text)) return true;
  }
  return false;
}

function redactUrlLayer(segment, depth = 0) {
  if (!segment || depth >= URL_PARAM_LAYERS.length) return segment;
  const { splitRe, eqRe } = URL_PARAM_LAYERS[depth];
  const parts = String(segment).split(splitRe);
  for (let i = 0; i < parts.length; i += 2) {
    const tok = parts[i];
    if (!tok) continue;
    const eqMatch = eqRe.exec(tok);
    if (eqMatch) {
      const rawKey = tok.slice(0, eqMatch.index);
      const decodedKey = decodeUrlKey(rawKey);
      if (SENSITIVE_URL_PARAM_RE.test(decodedKey)) {
        parts[i] = rawKey + eqMatch[1] + "[REDACTED]";
        continue;
      }
      if (hasNestedDelimiter(rawKey, depth + 1)) {
        parts[i] = redactUrlLayer(tok, depth + 1);
        continue;
      }
      const valStart = eqMatch.index + eqMatch[1].length;
      parts[i] = tok.slice(0, valStart) + redactUrlLayer(tok.slice(valStart), depth + 1);
    } else {
      parts[i] = redactUrlLayer(tok, depth + 1);
    }
  }
  return parts.join("");
}

export function redactUrlParams(segment) {
  if (!segment) return segment;
  return redactUrlLayer(String(segment), 0);
}

export function sanitizeUrlForReport(raw, { secretValues = [] } = {}) {
  if (raw === null || raw === undefined) return raw;
  const s = String(raw).trim();
  if (!s) return s;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith("//")) {
    const qIdx = s.indexOf("?");
    const hIdx = s.indexOf("#");
    const splitIdx = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
    const cleaned = splitIdx < 0 ? s : s.slice(0, splitIdx) + redactUrlParams(s.slice(splitIdx));
    return scrubSecrets(cleaned, secretValues, { redactShapes: true });
  }
  try {
    const u = new URL(s.startsWith("//") ? "https:" + s : s);
    if (u.protocol === "http:" || u.protocol === "https:") {
      u.username = "";
      u.password = "";
      const cleanSearch = u.search ? "?" + redactUrlParams(u.search.slice(1)) : "";
      const cleanHash = u.hash ? "#" + redactUrlParams(u.hash.slice(1)) : "";
      return scrubSecrets(u.origin + u.pathname + cleanSearch + cleanHash, secretValues, { redactShapes: true });
    }
  } catch {}
  const noUserinfo = s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+@)/gi, "$1[REDACTED]@");
  const qIdx = noUserinfo.indexOf("?");
  const hIdx = noUserinfo.indexOf("#");
  const splitIdx = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
  const cleaned = splitIdx < 0 ? noUserinfo : noUserinfo.slice(0, splitIdx) + redactUrlParams(noUserinfo.slice(splitIdx));
  return scrubSecrets(cleaned, secretValues, { redactShapes: true });
}

export function scrubObject(value, secretValues = [], opts = {}, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubSecrets(value, secretValues, opts);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth > 12) return "[TRUNCATED]";
  if (value instanceof Error) {
    return scrubSecrets(value.message || String(value), secretValues, opts);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    return value.map((item) => scrubObject(item, secretValues, opts, seen, depth + 1));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      const sensitive = /authorization|cookie|api[-_]?key|token|secret|pass(?:word|wd)|credential|private[-_]?key/i.test(k);
      out[k] = sensitive ? "[REDACTED]" : scrubObject(v, secretValues, opts, seen, depth + 1);
    }
    return out;
  }
  return scrubSecrets(String(value), secretValues, opts);
}

export class SkillError extends Error {
  constructor(code, message, opts = {}) {
    const codeStr = String(code ?? "").trim();
    if (!CODE_RE.test(codeStr)) {
      throw new TypeError("SkillError requires a GSKILLS_<PREFIX>_<REASON> code, got: " + codeStr);
    }
    const msgStr = String(message ?? "").trim();
    if (!msgStr) throw new TypeError("SkillError requires a non-empty message");
    const fixStr = String(opts.fix ?? "").trim();
    if (!fixStr) throw new TypeError("SkillError requires a non-empty actionable fix");
    const side = opts.side_effects ?? opts.sideEffects ?? "none";
    if (!SIDE_EFFECTS.includes(side)) {
      throw new TypeError("SkillError side_effects must be one of " + SIDE_EFFECTS.join(", "));
    }
    const retries = opts.retries_safe ?? opts.retriesSafe ?? 0;
    if (!Number.isInteger(retries) || retries < 0) {
      throw new TypeError("SkillError retries_safe must be a non-negative integer");
    }
    const exitCode = opts.exitCode ?? opts.exit ?? EXIT_CODES.RUNTIME;
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
      throw new TypeError("SkillError exitCode must be an integer 0..255");
    }
    super(msgStr);
    this.name = "SkillError";
    this.code = codeStr;
    this.fix = fixStr;
    this.side_effects = side;
    this.retries_safe = retries;
    this.exitCode = exitCode;
    this.recovery = String(opts.recovery ?? "").trim() || DEFAULT_RECOVERY[side];
    this.context = opts.context && typeof opts.context === "object" ? { ...opts.context } : {};
    this.docs = String(opts.docs ?? "").trim() || errorDocsLink(opts.skill, codeStr);
    this.cause = opts.cause;
    this.writeTrace = Boolean(opts.writeTrace);
  }
}

export function schemaError({
  skill,
  prefix,
  pointer = "/",
  expected,
  received,
  example,
  message,
  docs,
} = {}) {
  const code = makeErrorCode(prefix ?? skill, "SCHEMA_INVALID");
  const expectedText = expected ? String(expected) : "valid value";
  const receivedText = received ? String(received) : "invalid value";
  const msg = message
    ? String(message)
    : "Invalid input at " + pointer + ": expected " + expectedText + ", received " + receivedText + ".";
  const fix = example
    ? "Fix " + pointer + " to match the schema, e.g.: " + example
    : "Fix " + pointer + " to supply " + expectedText + " and rerun.";
  return new SkillError(code, msg, {
    skill,
    exitCode: EXIT_CODES.USAGE,
    side_effects: "none",
    retries_safe: 0,
    fix,
    recovery: "Nothing was changed. Correct the input document and rerun.",
    context: {
      pointer: String(pointer),
      expected: expectedText,
      received: receivedText,
    },
    docs,
  });
}

function defaultTraceDir() {
  return process.env.GSKILLS_TRACES_DIR || join(homedir(), ".gskills", "traces");
}

function formatTraceTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().replace(/[:.]/g, "-");
}

export function writeTraceFile(err, {
  code = "GSKILLS_SKILL_INTERNAL",
  traceDir = defaultTraceDir(),
  context = {},
  secretValues = [],
  now = () => new Date(),
  maxBytes = DEFAULT_TRACE_MAX_BYTES,
} = {}) {
  try {
    mkdirSync(traceDir, { recursive: true, mode: 0o700 });
    const slug = String(code).toLowerCase().replace(/[^a-z0-9_-]+/g, "_");
    const ts = formatTraceTimestamp(now());
    const rand = randomBytes(2).toString("hex");
    const file = join(traceDir, slug + "-" + ts + "-" + rand + ".txt");
    const rawStack = String(err?.stack ?? err?.message ?? err ?? "unknown error");
    const safeStack = scrubSecrets(rawStack, secretValues, { redactShapes: true });
    const safeCtx = scrubObject(context, secretValues, { redactShapes: true });
    let body = safeStack + "\n\ncontext: " + JSON.stringify(safeCtx, null, 2) + "\n";
    const buf = Buffer.from(body, "utf8");
    const capped = buf.length > maxBytes
      ? Buffer.concat([buf.subarray(0, Math.max(0, maxBytes - 32)), Buffer.from("\n...[trace truncated]\n", "utf8")])
      : buf;
    writeFileSync(file, capped, { mode: 0o600 });
    return file;
  } catch {
    return undefined;
  }
}

function shortCause(cause, secretValues) {
  if (!cause) return undefined;
  const raw = typeof cause === "string" ? cause : (cause.message ?? String(cause));
  const clean = scrubSecrets(String(raw).trim(), secretValues, { redactShapes: true });
  return clean.length > 400 ? clean.slice(0, 400) + "..." : clean;
}

export function normalizeError(err, {
  skill,
  prefix,
  context = {},
  traceDir,
  secretValues = [],
  now,
} = {}) {
  let se;
  let trace;
  if (err instanceof SkillError) {
    se = err;
    if (se.writeTrace) {
      trace = writeTraceFile(se.cause ?? se, {
        code: se.code,
        traceDir: traceDir ?? defaultTraceDir(),
        context: { ...context, ...se.context },
        secretValues,
        now,
      });
    }
  } else {
    const code = makeErrorCode(prefix ?? skill, "INTERNAL");
    trace = writeTraceFile(err, {
      code,
      traceDir: traceDir ?? defaultTraceDir(),
      context,
      secretValues,
      now,
    });
    se = new SkillError(code, "An unexpected internal error stopped the command.", {
      skill,
      exitCode: EXIT_CODES.RUNTIME,
      side_effects: "unknown",
      retries_safe: 0,
      fix: trace
        ? "Inspect the trace at " + trace + ", verify target state, and rerun after resolving the failure."
        : "Verify target state and rerun with valid inputs after resolving the underlying error.",
      recovery: DEFAULT_RECOVERY.unknown,
      cause: err,
    });
  }

  const mergedCtx = scrubObject({ ...context, ...se.context }, secretValues, { redactShapes: true });
  const cause = shortCause(se.cause, secretValues);
  if (cause && !mergedCtx.cause) mergedCtx.cause = cause;

  const envelope = {
    code: se.code,
    message: scrubSecrets(se.message, secretValues, { redactShapes: true }),
    fix: scrubSecrets(se.fix, secretValues, { redactShapes: true }),
    recovery: scrubSecrets(se.recovery, secretValues, { redactShapes: true }),
    side_effects: se.side_effects,
    retries_safe: se.retries_safe,
    context: mergedCtx,
    ...(trace ? { trace } : {}),
    docs: se.docs,
  };
  return { envelope, exitCode: se.exitCode };
}

export function formatErrorJson(envelope) {
  return JSON.stringify({ error: envelope }) + "\n";
}

export function formatErrorHuman(envelope) {
  const lines = [
    "gskills: error " + envelope.code,
    "  What failed:   " + envelope.message,
    "  Fix:           " + envelope.fix,
    "  Recovery:      " + envelope.recovery,
    "  Changes made:  " + envelope.side_effects + ". Safe to retry unchanged: "
      + (envelope.retries_safe
        ? "up to " + envelope.retries_safe + " time" + (envelope.retries_safe > 1 ? "s" : "")
        : "no, change something first") + ".",
  ];
  const entries = Object.entries(envelope.context || {}).filter(([, v]) => v !== undefined && v !== "");
  if (entries.length) {
    lines.push(
      "  Context:       "
      + entries.map(([k, v]) => k + "=" + (typeof v === "string" ? v : JSON.stringify(v))).join("\n                 ")
    );
  }
  if (envelope.trace) lines.push("  Trace:         " + envelope.trace);
  lines.push("  Docs:          " + envelope.docs);
  return lines.join("\n") + "\n";
}

// Emits a structured error strictly on stderr (zero stdout) and returns the exit code.
export function emitError(err, opts = {}) {
  const { json = false, stderr = process.stderr } = opts;
  const { envelope, exitCode } = normalizeError(err, opts);
  const text = json ? formatErrorJson(envelope) : formatErrorHuman(envelope);
  stderr.write(text);
  return exitCode;
}

// Atomic destination writer that refuses to clobber existing destinations unless force: true.
export function writeFileAtomic(dest, data, {
  force = false,
  mode,
  skill,
  prefix,
  docs,
} = {}) {
  if (typeof dest !== "string" || !dest.trim()) {
    throw new SkillError(makeErrorCode(prefix ?? skill, "USAGE"), "Output destination path is required.", {
      skill,
      exitCode: EXIT_CODES.USAGE,
      side_effects: "none",
      retries_safe: 0,
      fix: "Pass a non-empty output file path and rerun.",
      docs,
    });
  }
  const resolved = resolve(dest);
  let existed = false;
  let existingMode;
  try {
    const st = lstatSync(resolved);
    existed = true;
    if (st.isFile()) existingMode = st.mode & 0o777;
    if (st.isDirectory()) {
      throw new SkillError(makeErrorCode(prefix ?? skill, "DEST_IS_DIR"), "Output path is an existing directory: " + resolved, {
        skill,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass a file path rather than a directory path and rerun.",
        context: { path: resolved },
        docs,
      });
    }
    if (!force) {
      throw new SkillError(makeErrorCode(prefix ?? skill, "DEST_EXISTS"), "Destination already exists: " + resolved, {
        skill,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass --force to overwrite the existing file, or choose a new output path.",
        recovery: "Nothing was changed; the existing file at the destination is untouched.",
        context: { path: resolved },
        docs,
      });
    }
  } catch (err) {
    if (err instanceof SkillError) throw err;
    if (err?.code !== "ENOENT") throw err;
  }

  const parent = dirname(resolved);
  mkdirSync(parent, { recursive: true });
  const buf = Buffer.isBuffer(data) ? data : (data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(String(data), "utf8"));
  const targetMode = mode !== undefined ? mode : (force && existingMode !== undefined ? existingMode : undefined);
  const tmp = resolved + ".tmp-" + process.pid + "-" + randomBytes(6).toString("hex");
  let published = false;
  try {
    writeFileSync(tmp, buf, { flag: "wx", ...(targetMode !== undefined ? { mode: targetMode } : {}) });
    if (targetMode !== undefined) chmodSync(tmp, targetMode);
    if (!force) {
      try {
        try {
          linkSync(tmp, resolved);
        } catch (err) {
          if (!["EXDEV", "EPERM", "ENOTSUP", "ENOSYS"].includes(err?.code)) throw err;
          writeFileSync(resolved, buf, { flag: "wx", mode: targetMode });
        }
        published = true;
      } catch (err) {
        if (err?.code === "EEXIST") {
          throw new SkillError(makeErrorCode(prefix ?? skill, "DEST_EXISTS"), "Destination already exists: " + resolved, {
            skill,
            exitCode: EXIT_CODES.USAGE,
            side_effects: "none",
            retries_safe: 0,
            fix: "Pass --force to overwrite the existing file, or choose a new output path.",
            recovery: "Nothing was changed; the existing file at the destination is untouched.",
            context: { path: resolved },
            docs,
          });
        }
        throw err;
      }
    } else {
      renameSync(tmp, resolved);
      published = true;
    }
    return { path: resolved, bytes: buf.length, overwritten: Boolean(existed && force) };
  } finally {
    if (!published) {
      rmSync(tmp, { force: true });
    } else if (!force) {
      try { unlinkSync(tmp); } catch {}
    }
  }
}

export function writeJsonAtomic(dest, obj, opts = {}) {
  return writeFileAtomic(dest, JSON.stringify(obj, null, 2) + "\n", opts);
}

// Runs fn with a private 0700 temp directory (optionally under baseDir to stay on one filesystem).
export async function withTempDir(fn, { prefix = "gskills-", baseDir = tmpdir() } = {}) {
  mkdirSync(baseDir, { recursive: true });
  const dir = mkdtempSync(join(baseDir, prefix));
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} };
  const onSignal = (sig) => { cleanup(); unhook(); process.kill(process.pid, sig); };
  const unhook = () => {
    process.off("exit", cleanup);
    for (const sig of STOP_SIGNALS) process.off(sig, onSignal);
  };
  process.on("exit", cleanup);
  for (const sig of STOP_SIGNALS) process.on(sig, onSignal);
  try {
    return await fn(dir);
  } finally {
    unhook();
    cleanup();
  }
}

// Non-interactive subprocess runner with byte-capped stdout/stderr and process-group kill on timeout/overflow.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function runSubprocess(cmd, args = [], {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  maxStdoutBytes = maxOutputBytes,
  maxStderrBytes = maxOutputBytes,
  cwd,
  env,
  cleanup,
  signal,
} = {}) {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMER_DELAY_MS) : 0;
  return new Promise((done) => {
    const start = Date.now();
    if (signal?.aborted) {
      try { cleanup?.(); } catch {}
      return done({
        ok: false,
        exitCode: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
        timedOut: true,
        overflow: false,
        spawnError: null,
        bytesRead: 0,
        maxOutputBytes,
        durationMs: Date.now() - start,
      });
    }
    const group = process.platform !== "win32";
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        detached: group,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      try { cleanup?.(); } catch {}
      return done({
        ok: false,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        overflow: false,
        spawnError: err?.code ?? "SPAWN_ERROR",
        bytesRead: 0,
        maxOutputBytes,
        durationMs: Date.now() - start,
      });
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let totalBytes = 0;
    let exitCode = null;
    let exitSignal = null;
    let timedOut = false;
    let overflow = false;
    let spawnError = null;
    let settled = false;
    let timer = null;
    let grace = null;

    const killAll = () => {
      if (!child?.pid) return;
      try {
        if (group) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    const onStopSignal = (sig) => {
      killAll();
      try { cleanup?.(); } catch {}
      unhook();
      process.kill(process.pid, sig);
    };
    const onAbort = () => {
      timedOut = true;
      finish();
    };
    const unhook = () => {
      process.off("exit", killAll);
      for (const sig of STOP_SIGNALS) process.off(sig, onStopSignal);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    process.on("exit", killAll);
    for (const sig of STOP_SIGNALS) process.on(sig, onStopSignal);
    if (signal) {
      if (signal.aborted) {
        timedOut = true;
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      unhook();
      killAll();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (overflow) {
        stdoutChunks.length = 0;
        stderrChunks.length = 0;
      }
      try { cleanup?.(); } catch {}
      const ok = !timedOut && !overflow && !spawnError && exitCode === 0;
      done({
        ok,
        exitCode: (timedOut || overflow || spawnError) ? null : exitCode,
        signal: (timedOut || overflow) ? "SIGKILL" : exitSignal,
        stdout: overflow ? "" : Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: overflow ? "" : Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        overflow,
        spawnError,
        bytesRead: totalBytes,
        maxOutputBytes,
        durationMs: Date.now() - start,
      });
    };

    if (timedOut) {
      killAll();
      return finish();
    }

    const onChunk = (kind, chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (kind === "stdout") stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if (totalBytes > maxOutputBytes || stdoutBytes > maxStdoutBytes || stderrBytes > maxStderrBytes) {
        overflow = true;
        killAll();
        finish();
        return;
      }
      if (kind === "stdout") stdoutChunks.push(chunk);
      else stderrChunks.push(chunk);
    };

    child.stdout?.on("data", (d) => onChunk("stdout", d));
    child.stderr?.on("data", (d) => onChunk("stderr", d));

    timer = effectiveTimeoutMs > 0 ? setTimeout(() => { timedOut = true; killAll(); finish(); }, effectiveTimeoutMs) : null;

    child.on("error", (err) => {
      spawnError = err?.code ?? "SPAWN_ERROR";
      finish();
    });
    child.on("exit", (code, sig) => {
      if (settled) return;
      exitCode = code;
      exitSignal = sig;
      clearTimeout(timer);
      killAll();
      grace = setTimeout(finish, 1500);
    });
    child.on("close", finish);
  });
}

// Converts a failed/timed-out/overflowed runSubprocess result into a structured SkillError.
// Defaults side_effects to "unknown" and retries_safe to 0 unless caller proves zero side effects.
export function subprocessError(result, {
  skill,
  prefix,
  cmd = "subprocess",
  timeoutMs,
  sideEffects = "unknown",
  retriesSafe = 0,
  fix,
  recovery,
  context = {},
  docs,
} = {}) {
  const baseCtx = {
    cmd,
    duration_ms: result?.durationMs,
    ...context,
  };
  if (result?.spawnError === "ENOENT") {
    return new SkillError(makeErrorCode(prefix ?? skill, "BINARY_MISSING"), "Required host command was not found on PATH: " + cmd, {
      skill,
      exitCode: EXIT_CODES.UNAVAILABLE,
      side_effects: "none",
      retries_safe: 0,
      fix: fix || "Install " + cmd + " so it is available on PATH, then rerun.",
      recovery: recovery || DEFAULT_RECOVERY.none,
      context: { ...baseCtx, spawn_error: "ENOENT" },
      docs,
    });
  }
  if (result?.overflow) {
    return new SkillError(makeErrorCode(prefix ?? skill, "OUTPUT_OVERFLOW"), "Subprocess output exceeded the " + result.maxOutputBytes + "-byte limit and was terminated.", {
      skill,
      exitCode: EXIT_CODES.RUNTIME,
      side_effects: sideEffects,
      retries_safe: retriesSafe,
      fix: fix || "Reduce the input size or output verbosity of " + cmd + ", inspect target state, and rerun.",
      recovery: recovery || DEFAULT_RECOVERY[sideEffects],
      context: { ...baseCtx, bytes_read: result.bytesRead, max_output_bytes: result.maxOutputBytes },
      docs,
    });
  }
  if (result?.timedOut) {
    return new SkillError(makeErrorCode(prefix ?? skill, "TIMEOUT"), "Subprocess timed out and its process group was terminated: " + cmd, {
      skill,
      exitCode: EXIT_CODES.RUNTIME,
      side_effects: sideEffects,
      retries_safe: retriesSafe,
      fix: fix || "Inspect partial output or target state before retrying; reduce input size or raise the timeout.",
      recovery: recovery || DEFAULT_RECOVERY[sideEffects],
      context: { ...baseCtx, ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}) },
      docs,
    });
  }
  return new SkillError(makeErrorCode(prefix ?? skill, "SUBPROCESS_FAILED"), "Subprocess exited with an error: " + cmd, {
    skill,
    exitCode: EXIT_CODES.RUNTIME,
    side_effects: sideEffects,
    retries_safe: retriesSafe,
    fix: fix || "Inspect the subprocess error context and target state before rerunning.",
    recovery: recovery || DEFAULT_RECOVERY[sideEffects],
    context: {
      ...baseCtx,
      exit_code: result?.exitCode ?? null,
      ...(result?.signal ? { signal: result.signal } : {}),
      ...(result?.spawnError ? { spawn_error: result.spawnError } : {}),
    },
    docs,
  });
}

const BUILTIN_SPEC = Object.freeze({
  json: { type: "boolean", default: false },
  selftest: { type: "boolean", default: false },
  force: { type: "boolean", default: false },
  help: { type: "boolean", alias: "h", default: false },
  disable: { type: "multi", default: [] },
  config: { type: "string", default: undefined },
  "fail-on": { type: "string", default: undefined },
});

export function hasJsonFlag(argv = []) {
  let want = false;
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--json" || arg === "--json=true" || arg === "--json=1") want = true;
    else if (arg === "--no-json" || arg === "--json=false" || arg === "--json=0") want = false;
  }
  return want;
}

export function parseFlags(argv = [], spec = {}, { skill, prefix, usage, docs } = {}) {
  const merged = { ...BUILTIN_SPEC, ...spec };
  const aliasMap = new Map();
  const flags = {};
  for (const [name, def] of Object.entries(merged)) {
    flags[name] = def.type === "multi"
      ? [...(def.default ?? [])]
      : (def.default !== undefined ? def.default : (def.type === "boolean" ? false : undefined));
    if (def.alias) aliasMap.set(def.alias, name);
  }
  const positionals = [];
  const usageFix = usage ? "Run with valid arguments: " + usage : "Pass --help to see supported options and rerun.";
  const failUsage = (msg, extraCtx = {}) => {
    throw new SkillError(makeErrorCode(prefix ?? skill, "USAGE"), msg, {
      skill,
      exitCode: EXIT_CODES.USAGE,
      side_effects: "none",
      retries_safe: 0,
      fix: usageFix,
      context: extraCtx,
      docs,
    });
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      positionals.push(a);
      continue;
    }
    if (a === "--no-json") {
      flags.json = false;
      continue;
    }
    let name;
    let inlineVal;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        name = a.slice(2, eq);
        inlineVal = a.slice(eq + 1);
      } else {
        name = a.slice(2);
      }
    } else {
      const short = a.slice(1);
      name = aliasMap.get(short);
      if (!name) failUsage("Unknown option: " + a, { flag: a });
    }
    const def = Object.hasOwn(merged, name) ? merged[name] : null;
    if (!def) failUsage("Unknown option: --" + name, { flag: "--" + name });

    if (def.type === "boolean") {
      if (inlineVal !== undefined) {
        if (inlineVal === "true" || inlineVal === "1") flags[name] = true;
        else if (inlineVal === "false" || inlineVal === "0") flags[name] = false;
        else failUsage("Option --" + name + " expects true or false.", { flag: "--" + name });
      } else {
        flags[name] = true;
      }
      continue;
    }

    let val = inlineVal;
    if (val === undefined) {
      if (i + 1 >= argv.length) failUsage("Option --" + name + " requires a value.", { flag: "--" + name });
      val = argv[++i];
    }

    if (def.type === "number") {
      const n = Number(val);
      if (!Number.isFinite(n)) failUsage("Option --" + name + " expects a finite number.", { flag: "--" + name });
      flags[name] = n;
    } else if (def.type === "multi") {
      const parts = String(val).split(",").map((s) => s.trim()).filter(Boolean);
      if (def.choices) {
        for (const p of parts) {
          if (!def.choices.includes(p)) {
            failUsage("Invalid value for --" + name + ": expected one of " + def.choices.join(", ") + ".", { flag: "--" + name, allowed: def.choices });
          }
        }
      }
      flags[name].push(...parts);
    } else {
      if (def.choices && !def.choices.includes(val)) {
        failUsage("Invalid value for --" + name + ": expected one of " + def.choices.join(", ") + ".", { flag: "--" + name, allowed: def.choices });
      }
      flags[name] = val;
    }
  }
  return { flags, positionals };
}

export function emitJson(payload, { stdout = process.stdout, compact = false, secretValues = [], redactShapes = false } = {}) {
  const secrets = collectSecretStrings(secretValues);
  const replacer = (key, value) => {
    if (typeof value !== "string") return value;
    for (const secret of secrets) value = value.replaceAll(secret, "[REDACTED]");
    return redactShapes ? scrubSecrets(value) : value;
  };
  stdout.write(JSON.stringify(payload, secrets.length || redactShapes ? replacer : null, compact ? undefined : 2) + "\n");
}

export async function runSelftest({
  skill = "skill",
  cases = [],
  json = false,
  stdout = process.stdout,
  secretValues = [],
} = {}) {
  const results = [];
  await withTempDir(async (tempDir) => {
    for (const c of cases) {
      const t0 = Date.now();
      try {
        const res = await c.run({ tempDir });
        if (res && res.skipped) {
          results.push({
            name: c.name,
            status: "skip",
            skipped: String(res.skipped),
            ...(res.reason ? { reason: String(res.reason) } : {}),
            duration_ms: Date.now() - t0,
          });
        } else if (res && res.ok === false) {
          results.push({
            name: c.name,
            status: "fail",
            reason: scrubSecrets(res.reason || "check returned ok: false", secretValues, { redactShapes: true }),
            duration_ms: Date.now() - t0,
          });
        } else {
          results.push({
            name: c.name,
            status: "pass",
            ...(res?.detail ? { detail: String(res.detail) } : {}),
            duration_ms: Date.now() - t0,
          });
        }
      } catch (err) {
        results.push({
          name: c.name,
          status: "fail",
          reason: scrubSecrets(err?.message || String(err), secretValues, { redactShapes: true }),
          duration_ms: Date.now() - t0,
        });
      }
    }
  }, { prefix: "gskills-selftest-" });

  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  const report = {
    ok: failed === 0,
    skill,
    passed,
    failed,
    skipped,
    checks: results,
  };
  if (json) {
    emitJson(report, { stdout, secretValues });
  } else {
    const lines = [skill + " selftest: " + (report.ok ? "PASS" : "FAIL") + " (" + passed + " passed, " + failed + " failed, " + skipped + " skipped)"];
    for (const r of results) {
      const extra = r.status === "skip" ? " [" + r.skipped + (r.reason ? ": " + r.reason : "") + "]"
        : (r.reason ? " (" + r.reason + ")" : "");
      lines.push("  " + r.status.toUpperCase() + " " + r.name + extra);
    }
    stdout.write(scrubSecrets(lines.join("\n"), secretValues) + "\n");
  }
  return failed === 0 ? EXIT_CODES.OK : EXIT_CODES.RUNTIME;
}

// Uniform top-level CLI runner: handles --help, --selftest, --json, SkillError,
// and unexpected exceptions with scrubbed traces strictly on stderr.
export async function runCli({
  skill,
  prefix,
  argv = process.argv.slice(2),
  spec = {},
  usage = "",
  main,
  selftest,
  secretValues = [],
  traceDir,
  now,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let wantJson = hasJsonFlag(argv);
  try {
    const { flags, positionals } = parseFlags(argv, spec, { skill, prefix, usage });
    wantJson = Boolean(flags.json);
    if (flags.help) {
      if (flags.json) emitJson({ ok: true, usage }, { stdout });
      else stdout.write((usage || "usage: " + (skill || "script")) + "\n");
      return EXIT_CODES.OK;
    }
    if (flags.selftest) {
      if (!Array.isArray(selftest)) {
        throw new SkillError(makeErrorCode(prefix ?? skill, "SELFTEST_UNSUPPORTED"), "This command does not define selftest cases.", {
          skill,
          exitCode: EXIT_CODES.USAGE,
          side_effects: "none",
          retries_safe: 0,
          fix: "Remove --selftest and run with standard arguments.",
        });
      }
      return await runSelftest({ skill: skill || "skill", cases: selftest, json: flags.json, stdout, secretValues });
    }
    const res = await main({ flags, positionals, stdout, stderr });
    if (typeof res === "number") return res;
    if (res && typeof res === "object") {
      if (flags.json && res.data !== undefined) {
        emitJson(res.data, { stdout, secretValues, compact: Boolean(res.compact) });
      } else if (res.text !== undefined) {
        stdout.write(scrubSecrets(res.text, secretValues, { redactShapes: false }));
      }
      return res.exitCode ?? EXIT_CODES.OK;
    }
    return EXIT_CODES.OK;
  } catch (err) {
    return emitError(err, { skill, prefix, json: wantJson, traceDir, secretValues, now, stderr });
  }
}
