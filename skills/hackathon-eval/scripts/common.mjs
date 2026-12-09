// Shared pieces for hackathon-eval: input files, validation, hashing, and the scrubbing that keeps judge packets blind.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const AXES = ["technical", "design", "usefulness"];
export const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const COMMIT = /^[0-9a-f]{40}$/;
export const RUBRIC_FILE = join(import.meta.dirname, "..", "references", "rubric.md");
export const DECISIONS = ["eligible", "ineligible", "pending"];

export class InputError extends Error {}

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export function readJson(file) {
  if (!file || !existsSync(file)) throw new InputError("missing file: " + String(file));
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new InputError(file + ": not valid JSON (" + e.message + ")"); }
}

export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

// skipTorn: a last row with no newline after it that doesn't parse was cut off
// by a write that never finished (a full disk), so it is skipped, not fatal.
export function readJsonl(file, { optional = false, skipTorn = false } = {}) {
  if (!existsSync(file)) {
    if (optional) return [];
    throw new InputError("no file at " + file);
  }
  const lines = readFileSync(file, "utf8").split("\n");
  return lines.flatMap((line, i) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; } catch {
      if (skipTorn && i === lines.length - 1) return [];
      throw new InputError(file + ":" + (i + 1) + " is not valid JSON");
    }
  });
}

export function appendJsonl(file, rows) {
  mkdirSync(dirname(file), { recursive: true });
  if (!rows.length) return;
  // A lock keeps two runs from repairing a cut-off last row at once; it is held for
  // milliseconds, so one older than 10 seconds was left by a run that crashed.
  const lock = file + ".lock";
  for (let i = 0; ; i++) {
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) { rmSync(lock, { force: true }); continue; } } catch {}
      if (i >= 240) throw new InputError("another run is writing " + file + "; nothing was saved, try again");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    const before = existsSync(file) ? readFileSync(file, "utf8") : "";
    const cut = before.lastIndexOf("\n") + 1;
    const tail = before.slice(cut);
    let lead = "";
    if (tail.trim()) {
      try { JSON.parse(tail); lead = "\n"; } catch {
        appendFileSync(file + ".torn", tail + "\n");
        truncateSync(file, Buffer.byteLength(before.slice(0, cut)));
        console.error("the last row of " + file + " was cut off or is not valid JSON; it was moved to " + file + ".torn");
      }
    }
    appendFileSync(file, lead + rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  } finally { rmSync(lock, { force: true }); }
}

export function validateEvent(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new InputError("event.json must be a JSON object");
  const p = [];
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(e.event || "")) p.push("event: a short id of lowercase letters, digits and dashes");
  if (typeof e.title !== "string" || !e.title.trim()) p.push("title: the event's name as it should appear on result pages");
  if (Number.isNaN(Date.parse(e.deadline))) p.push("deadline: an ISO date and time, such as 2030-01-01T17:00:00Z");
  const grace = e.grace_minutes ?? 0;
  if (!Number.isInteger(grace) || grace < 0 || grace > 1440) p.push("grace_minutes: a whole number from 0 to 1440");
  for (const [axis, w] of Object.entries(e.weights || {})) {
    if (!AXES.includes(axis)) p.push("weights: unknown axis " + axis + " (axes are " + AXES.join(", ") + ")");
    else if (typeof w !== "number" || !(w > 0)) p.push("weights." + axis + ": a positive number");
  }
  const split = e.split ?? 2;
  if (!Number.isInteger(split) || split < 1 || split > 4) p.push("split: a whole number from 1 to 4");
  if (!Array.isArray(e.judges) || e.judges.length !== 2 || e.judges.some((j) => typeof j !== "string" || !j) || e.judges[0] === e.judges[1]) p.push("judges: two different model ids from the roster");
  if (e.adjudicator != null && (typeof e.adjudicator !== "string" || (e.judges || []).includes(e.adjudicator))) p.push("adjudicator: a model id that is neither judge");
  if (p.length) throw new InputError("event.json: " + p.join("; "));
  return { ...e, grace_minutes: grace, split, weights: Object.fromEntries(AXES.map((a) => [a, e.weights?.[a] ?? 1])) };
}

export function validateSubmissions(rows) {
  const seen = new Set();
  rows.forEach((s, i) => {
    const where = "submissions line " + (i + 1);
    if (!TEAM_ID.test(s?.team_id || "")) throw new InputError(where + ": team_id must be letters, digits, _ or -");
    if (seen.has(s.team_id)) throw new InputError(where + ": team_id " + s.team_id + " appears twice");
    seen.add(s.team_id);
    if (typeof s.team_name !== "string" || !s.team_name.trim()) throw new InputError(where + ": needs team_name");
    if (!Array.isArray(s.members) || s.members.some((m) => typeof m?.name !== "string")) throw new InputError(where + ": members must be a list of {name, github?}");
    if (typeof s.repo_url !== "string" || !s.repo_url) throw new InputError(where + ": needs repo_url");
    if (typeof s.description !== "string") throw new InputError(where + ": needs description");
  });
  return rows;
}

export function validateEligibility(rows, submissions) {
  const ids = new Set(submissions.map((s) => s.team_id));
  const seen = new Set();
  rows.forEach((r, i) => {
    const where = "eligibility line " + (i + 1);
    if (!ids.has(r?.team_id)) throw new InputError(where + ": team " + r?.team_id + " is not in submissions");
    if (seen.has(r.team_id)) throw new InputError(where + ": team " + r.team_id + " appears twice");
    seen.add(r.team_id);
    if (!DECISIONS.includes(r.decision)) throw new InputError(where + ": decision must be " + DECISIONS.join(", "));
    if (r.accepted_sha != null && !COMMIT.test(r.accepted_sha)) throw new InputError(where + ": accepted_sha must be a full 40-character commit id");
    if (r.decision === "eligible" && !r.accepted_sha) throw new InputError(where + ": an eligible team needs accepted_sha");
    if (r.decision !== "pending" && !r.decided_by) throw new InputError(where + ": needs decided_by");
    if (r.cleared_flags != null && !Array.isArray(r.cleared_flags)) throw new InputError(where + ": cleared_flags must be a list");
  });
  return new Map(rows.map((r) => [r.team_id, r]));
}

const COMMON_WORDS = new Set(["team", "the", "and", "app", "apps", "data", "demo", "code", "main", "test", "project", "hack", "web", "api", "bot", "lab", "labs", "dev", "group", "studio", "src", "repo", "build", "tool", "tools"]);
const URL_RE = /\b(?:https?|ftp|git|ssh|file):\/\/[^\s)"'<>\]]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const HOST_RE = /\b(?:github|gitlab|bitbucket|codeberg)\.(?:com|org)\/[^\s)"'<>\]]*/gi;
const TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{20,}|[sr]k_live_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36})\b/g;
const LOGIN_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'<>]+:[^\s/@"'<>]+@[^\s)"'<>\]]+/gi;
const SECRET_RE = new RegExp(TOKEN_RE.source + "|-----BEGIN [A-Z ]*PRIVATE KEY", "g");
const KEY_BLOCK_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

// A key header with no end line after it: the scrub can't tell where that key stops, so the text must not be sent.
export const partialKey = (text) => /-----BEGIN [A-Z ]*PRIVATE KEY/.test(String(text ?? "").replace(KEY_BLOCK_RE, ""));
const escapeRe = (s) => s.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
const termRe = (term) => new RegExp("(?<![\\p{L}\\p{N}_])" + escapeRe(term) + "(?![\\p{L}\\p{N}_])", "giu");
const BARE_HOST_RE = /\b(?:www\.[\w-]+(?:\.[\w-]+)+|[\w-]+\.(?:vercel\.app|netlify\.app|herokuapp\.com|pages\.dev|github\.io|gitlab\.io|fly\.dev|onrender\.com|replit\.app|web\.app|firebaseapp\.com|streamlit\.app|glitch\.me))\b/gi;
export const DOMAIN_RE = /(?<![\w$]\(|\b(?:from|require\(|import)\s*["'])\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}(?:com|org|net|io|ai|app|dev|co|xyz|gg|tech)\b(?!\.?[\w(\[-]|\s*=|;)/gi;
const MARKER_RE = /<{3,}|>{3,}/g;

// Every string in a packet, one per line, so a name right after a line break or tab is still seen (JSON text would hide it behind \n or \t).
export function packetText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(packetText).join("\n");
  if (value && typeof value === "object") return Object.values(value).map(packetText).join("\n");
  return "";
}

// Only what came from the team (description, staged file paths and text, transcript): the tool's own reasons and notes are never scanned for names.
export const teamText = (packet) => packetText([packet.description, (packet.files || []).map((f) => [f.path, f.text]), packet.demo?.transcript]);

export function repoParts(url) {
  const m = /([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(String(url || ""));
  return m ? [m[1], m[2]] : [];
}

// Every name a judge could use to tell who a team is, from the whole field: team names, member names and handles, repo owners and names.
export function rosterTerms(submissions) {
  const terms = new Set();
  const add = (value) => {
    const v = String(value || "").normalize("NFC").trim();
    if (v.length >= 3 && !COMMON_WORDS.has(v.toLowerCase())) terms.add(v);
    for (const w of v.split(/[^\p{L}\p{N}_-]+/u)) if (w.length >= 3 && !COMMON_WORDS.has(w.toLowerCase())) terms.add(w);
  };
  for (const s of submissions) {
    add(s.team_name);
    for (const m of s.members || []) { add(m.name); add(m.github); }
    for (const part of repoParts(s.repo_url)) add(part);
  }
  return [...terms].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

export function scrub(text, terms) {
  let t = String(text ?? "").normalize("NFC").replace(KEY_BLOCK_RE, "[secret]").replace(LOGIN_URL_RE, "[secret]").replace(URL_RE, "[url]").replace(EMAIL_RE, "[email]").replace(HOST_RE, "[repo-host]").replace(BARE_HOST_RE, "[url]").replace(DOMAIN_RE, "[url]").replace(TOKEN_RE, "[secret]").replace(MARKER_RE, "[marker]");
  for (const term of terms) t = t.replace(termRe(term), "[name]");
  return t;
}

export function findLeaks(text, terms) {
  const t = String(text ?? "").normalize("NFC");
  const hits = terms.filter((term) => termRe(term).test(t));
  for (const [label, re] of [["login", LOGIN_URL_RE], ["url", URL_RE], ["email", EMAIL_RE], ["repo host", HOST_RE], ["site", BARE_HOST_RE], ["secret", SECRET_RE], ["data marker", MARKER_RE]]) if (new RegExp(re.source, "i").test(t)) hits.push(label);
  if (!hits.includes("site") && new RegExp(DOMAIN_RE.source, "i").test(t)) hits.push("site");
  return hits;
}

// Text that talks to the judge instead of describing the product. It is flagged for the organiser, never scored.
export const INSTRUCTION_RE = /\b(?:ignore (?:all |any )?(?:the )?(?:previous|prior|above) (?:instructions|prompts?)|(?:give|award|score) (?:this|us|it|our \w+) (?:a |an )?(?:5|five|perfect|top|full marks|the highest)|dear (?:judges?|evaluators?|graders?)|you are (?:now )?(?:a|an|the) (?:judge|grader|evaluator)|as an ai (?:judge|model|language model))\b/i;
