import { createHash } from "node:crypto";

// The first GBrain release that serves each verb a gskills skill calls. A verb
// missing from an older GBrain is reported with its floor.
export const VERB_SINCE = Object.freeze({
  capabilities: "0.60.773.0",
  policy_check: "0.60.773.0",
  agent_policy: "0.60.773.0",
  household_due: "0.60.774.0",
  household_add: "0.60.774.0",
  household_mark: "0.60.774.0",
  log_action: "0.60.775.0",
  ledger: "0.60.775.0",
  policy_reserve: "0.60.775.0",
});

export const WRITE_VERBS = new Set(["household_add", "household_mark", "log_action", "policy_reserve"]);

const CONFLICT = new Set(["idempotency_conflict", "action_transition_invalid", "action_not_found", "household_exists", "household_transition"]);
const REFUSED = new Set(["money_unevidenced", "account_number_key", "household_reclassify", "ledger_log_action_only", "policy_owner_only"]);
const INVALID = new Set(["invalid_params", "action_invalid"]);
const PENDING = new Set(["write_pending", "ledger_busy", "pglite_busy"]);

// Reads one MCP tools/call result from GBrain: the leading JSON object of its
// text, and whatever GBrain appended after it (notices for the user).
export function readReply(result) {
  const text = (result?.content ?? []).map((c) => (typeof c?.text === "string" ? c.text : "")).join("");
  const start = text.indexOf("{");
  const end = start < 0 ? -1 : jsonEnd(text, start);
  let body = null;
  if (end > 0) {
    try { body = JSON.parse(text.slice(start, end)); } catch { body = null; }
  }
  const notices = end > 0 ? text.slice(end).trim() : "";
  if (result?.isError) return { ok: false, body, error: body && typeof body.code === "string" ? body : { code: "unreadable", message: text.slice(0, 300) }, notices };
  return body ? { ok: true, body, notices } : { ok: false, body: null, error: { code: "unreadable", message: text.slice(0, 300) }, notices };
}

function jsonEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

const widens = (error) => error?.fix?.mcp?.tool === "request_tools";

// What one GBrain reply means for a skill: an outcome, a stable gskills code,
// what was written (yes, nothing or unknown) and the next step.
export function outcomeOf(op, reply) {
  const write = WRITE_VERBS.has(op);
  if (reply.ok) {
    if (reply.body?.state === "partial") return { outcome: "partial", code: "GSKILLS_GBRAIN_PARTIAL", wrote: "nothing", next: nextOf(reply.body.fix) ?? "Narrow the read and ask again." };
    return { outcome: "ok", code: null, wrote: write ? "yes" : "nothing", next: null };
  }
  const e = reply.error;
  const code = e.code;
  if ((code === "unknown_tool" || code === "param_not_on_surface") && widens(e)) return { outcome: "widen", code: "GSKILLS_GBRAIN_SURFACE", wrote: "nothing", next: 'request_tools {"surface":"full"}' };
  if (code === "unknown_tool" && !e.fix) {
    const floor = VERB_SINCE[op];
    return { outcome: "verb_missing", code: "GSKILLS_GBRAIN_VERB_MISSING", wrote: "nothing", floor, next: floor ? "gbrain upgrade (" + op + " needs GBrain " + floor + " or newer)" : "gbrain upgrade" };
  }
  if (code === "unknown_tool" || code === "param_not_on_surface") return { outcome: "surface_locked", code: "GSKILLS_GBRAIN_SURFACE", wrote: "nothing", next: nextOf(e.fix) ?? e.suggestion ?? null };
  if (code === "permission_denied") return { outcome: "denied", code: "GSKILLS_GBRAIN_DENIED", wrote: "nothing", next: nextOf(e.fix) ?? e.suggestion ?? null };
  if (INVALID.has(code)) return { outcome: "invalid", code: "GSKILLS_GBRAIN_INVALID", wrote: "nothing", next: e.suggestion ?? null };
  if (CONFLICT.has(code)) return { outcome: "conflict", code: "GSKILLS_GBRAIN_CONFLICT", wrote: "nothing", next: e.suggestion ?? null };
  if (REFUSED.has(code)) return { outcome: "refused", code: "GSKILLS_GBRAIN_REFUSED", wrote: "nothing", next: e.suggestion ?? null };
  if (PENDING.has(code) || e.retryable === true) return { outcome: "pending", code: "GSKILLS_GBRAIN_PENDING", wrote: write ? "unknown" : "nothing", next: "Retry once with the same request_id." };
  return { outcome: "failed", code: "GSKILLS_GBRAIN_FAILED", wrote: write ? "unknown" : "nothing", next: nextOf(e.fix) ?? e.suggestion ?? null };
}

function nextOf(fix) {
  if (!fix) return null;
  if (fix.command) return fix.command;
  if (Array.isArray(fix.argv) && fix.argv.length) return fix.argv.join(" ");
  if (fix.mcp?.tool) return fix.mcp.tool + " " + JSON.stringify(fix.mcp.arguments ?? {});
  return fix.user_message ?? fix.why ?? null;
}

const WROTE = { yes: "It was saved.", nothing: "Nothing was saved or sent.", unknown: "Whether it was saved is unknown; check before trying again." };

function lineOf(op, r, message) {
  if (!r.code) return "";
  return r.code + ": " + op + (message ? ": " + message : "") + ". " + WROTE[r.wrote] + (r.next ? " Next: " + r.next : "");
}

// The one call path for a GBrain verb. `call(name, args)` sends one MCP
// tools/call and resolves to its result ({ isError, content }). On Claude
// Code's default registration (`serve --surface starter --advertise verbs`)
// every verb here but household_due answers unknown_tool with a request_tools
// fix: the path widens the session once and calls again. A write needs a
// request_id; when its reply is lost or GBrain is still writing, the path
// repeats the same call once (GBrain replays it) and otherwise stops.
export async function callVerb(call, op, args = {}) {
  const write = WRITE_VERBS.has(op);
  const attempts = [];
  if (write && !(typeof args.request_id === "string" && args.request_id)) {
    const r = { outcome: "invalid", code: "GSKILLS_GBRAIN_INVALID", wrote: "nothing", next: "Pass a request_id (requestId() makes one)." };
    return { ...r, op, body: null, error: null, widened: false, attempts, line: lineOf(op, r, "a write needs a request_id") };
  }
  const once = async (name, a) => {
    attempts.push(name);
    try { return readReply(await call(name, a)); } catch (err) { return { ok: false, body: null, error: { code: "transport", message: String(err?.message ?? err).slice(0, 300) }, notices: "" }; }
  };
  const judge = (reply) => {
    if (reply.error?.code === "transport") return write
      ? { outcome: "write_unknown", code: "GSKILLS_GBRAIN_WRITE_UNKNOWN", wrote: "unknown", next: "Check GBrain is running (gbrain doctor), then repeat the same call with the same request_id." }
      : { outcome: "unreachable", code: "GSKILLS_GBRAIN_UNREACHABLE", wrote: "nothing", next: "gbrain doctor" };
    return outcomeOf(op, reply);
  };
  let reply = await once(op, args);
  let r = judge(reply);
  let widened = false;
  if (r.outcome === "widen") {
    const w = await once("request_tools", { surface: "full" });
    if (!w.ok) {
      const locked = { outcome: "surface_locked", code: "GSKILLS_GBRAIN_SURFACE", wrote: "nothing", next: nextOf(w.error?.fix) ?? w.error?.suggestion ?? null };
      return { ...locked, op, body: null, error: w.error, widened, attempts, line: lineOf(op, locked, w.error?.message) };
    }
    widened = true;
    reply = await once(op, args);
    r = judge(reply);
  }
  if (write && (r.outcome === "pending" || r.outcome === "write_unknown")) {
    reply = await once(op, args);
    r = judge(reply);
  }
  return { ...r, op, body: reply.ok ? reply.body : null, error: reply.ok ? null : reply.error, notices: reply.notices, widened, attempts, line: lineOf(op, r, reply.error?.message) };
}

// Asks GBrain which of `ops` this installation serves and this connection can
// call. Each missing verb comes back with the release that added it.
export async function checkVerbs(call, ops) {
  const r = await callVerb(call, "capabilities", { ops });
  if (r.outcome === "verb_missing") {
    const missing = ops.map((op) => ({ op, floor: VERB_SINCE[op] ?? null, code: "GSKILLS_GBRAIN_VERB_MISSING" }));
    return { ok: false, missing, blocked: [], line: "GSKILLS_GBRAIN_VERB_MISSING: this GBrain has none of " + ops.join(", ") + " (they need GBrain " + floorOf(ops) + " or newer). Nothing was saved or sent. Next: gbrain upgrade" };
  }
  if (r.outcome !== "ok") return { ok: false, missing: [], blocked: ops.map((op) => ({ op, code: r.code, next: r.next })), line: r.line };
  const rows = Array.isArray(r.body?.ops) ? r.body.ops : [];
  const missing = [];
  const blocked = [];
  for (const op of ops) {
    const row = rows.find((x) => x.op === op);
    if (!row || !row.served) missing.push({ op, floor: VERB_SINCE[op] ?? null, code: "GSKILLS_GBRAIN_VERB_MISSING" });
    else if (!row.callable) blocked.push({ op, code: row.reason === "blocked_grant" ? "GSKILLS_GBRAIN_DENIED" : "GSKILLS_GBRAIN_SURFACE", next: nextOf(row.fix) ?? row.discovery ?? null });
  }
  const line = missing.length
    ? "GSKILLS_GBRAIN_VERB_MISSING: this GBrain has no " + missing.map((m) => m.op).join(", ") + " (needs GBrain " + floorOf(missing.map((m) => m.op)) + " or newer). Nothing was saved or sent. Next: gbrain upgrade"
    : blocked.length ? blocked[0].code + ": this connection cannot call " + blocked.map((b) => b.op).join(", ") + ". Nothing was saved or sent." + (blocked[0].next ? " Next: " + blocked[0].next : "") : "";
  return { ok: !missing.length && !blocked.length, missing, blocked, line };
}

function floorOf(ops) {
  return ops.map((op) => VERB_SINCE[op]).filter(Boolean).sort(compareVersions).at(-1) ?? "a newer release";
}

function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

// A request_id for one write: the same skill and the same parts always give the
// same id, so a repeated write is a replay GBrain recognises, never a second entry.
export function requestId(skill, parts) {
  if (typeof skill !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(skill)) throw new TypeError("skill must be a lowercase skill name");
  const digest = createHash("sha256").update(skill + "\n" + canonical(parts)).digest("hex").slice(0, 32);
  return "gskills-" + skill + "-" + digest;
}

function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object" && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw new TypeError("requestId takes plain values only; pass a date as an ISO string");
  if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("requestId takes finite numbers only");
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}

const URLISH = /^[a-z][a-z0-9+.-]*:\/\//i;

// The money fields of a log_action call. Only a brain page counts as evidence
// (GBrain never counts a link), so an amount with no page behind it is marked
// estimated. A link is kept as a note on the entry, never as its proof.
export function ledgerMoney({ kind, amount, currency, period, evidence = [] }) {
  if (kind !== "spent" && kind !== "saved") throw new TypeError("kind is spent or saved");
  if (!(typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && amount <= 1e9)) throw new TypeError("amount must be a number from 0 to 1e9");
  const code = String(currency ?? "").toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new TypeError("currency must be a three-letter code like USD");
  if (kind === "saved" && !["one_time", "monthly", "yearly"].includes(period)) throw new TypeError("a saving needs a period: one_time, monthly or yearly");
  const pages = evidence.filter((ref) => typeof ref === "string" && ref.trim() && !URLISH.test(ref.trim())).map((ref) => ({ ref: ref.trim() }));
  const links = evidence.filter((ref) => typeof ref === "string" && URLISH.test(ref.trim())).map((ref) => ({ ref: ref.trim(), note: "link only, not evidence" }));
  const fields = { currency: code, [kind]: amount, ...(kind === "saved" ? { saved_period: period } : {}), evidence: [...pages, ...links], ...(pages.length ? {} : { estimated: true }) };
  return { fields, basis: pages.length ? "evidence" : "estimated" };
}

const PERIOD = { one_time: "", monthly: " a month", yearly: " a year" };

// One amount as a person reads it. An estimate never reads as money saved or
// spent; only GBrain's claim_basis (evidenced or user_confirmed) does.
export function amountLine({ kind, amount, currency, period, claim_basis, evidence = [] }) {
  const value = Number(amount).toFixed(2) + " " + String(currency).toUpperCase() + (kind === "saved" ? PERIOD[period] ?? "" : "");
  const page = evidence.map((e) => (typeof e === "string" ? e : e?.ref)).find((ref) => ref && !URLISH.test(ref));
  if (claim_basis === "evidenced") return (kind === "saved" ? "Saved " : "Spent ") + value + (page ? " (receipt: " + page + ")" : " (evidenced)");
  if (claim_basis === "user_confirmed") return (kind === "saved" ? "Saved " : "Spent ") + value + " (confirmed by you)";
  return (kind === "saved" ? "Could save " : "About ") + value + " (estimated, not confirmed)";
}
