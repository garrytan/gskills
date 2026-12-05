// An in-process stand-in for the GBrain MCP verbs gskills' skills call, for
// tests that run with the network off. It answers in the shape GBrain
// 0.60.785.0 answers (test/gbrain/replies-0.60.785.0.json holds the real
// replies it is checked against) and records every call, so a test can prove
// what was and wasn't written.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VERB_SINCE } from "../../lib/gbrain-verbs.mjs";

export const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "household.json"), "utf8"));

const VERBS = ["send", "publish", "spend", "delete", "sign_up", "call", "book", "cancel", "dispute", "submit", "return", "use", "renew", "remind", "other"];
const KINDS = ["supply", "birthday", "bill", "deadline", "appointment", "return", "credit"];
const KIND_EVENTS = { supply: ["bought", "done", "skip"], appointment: ["booked", "done", "skip"], bill: ["paid", "done", "skip"], deadline: ["submitted", "done", "skip"], return: ["returned", "done"], credit: ["used", "done"], birthday: ["gift_ideas", "gift_bought", "given"] };
const LEAD = { supply: 5, appointment: 21, bill: 5, deadline: 7, return: 3, credit: 14, birthday: 14 };
const WEIGHT = { bill: 6, deadline: 5, return: 5, credit: 4, appointment: 3, supply: 2, birthday: 2 };
const STATE_SCORE = { overdue: 50, at_risk: 30, upcoming: 10 };
const FOLDER = { bill: "household/money/bill/", credit: "household/money/credit/", return: "household/returns/", supply: "household/supplies/", appointment: "household/appointments/", birthday: "household/birthdays/", deadline: "household/deadlines/" };
const STARTER = new Set(["household_due", "request_tools"]);
const FULL_ONLY_PARAMS = { household_due: ["about", "handled_by", "limit", "source_id"] };
const APPROVAL_VERBS = ["spend", "cancel", "sign_up", "dispute"];
const OPS = ["capabilities", "policy_check", "agent_policy", "household_due", "household_add", "household_mark", "log_action", "ledger"];

const ok = (body) => ({ isError: false, content: [{ type: "text", text: JSON.stringify(body) }] });
const fail = (code, message, extra = {}) => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: code, code, message, ...extra, class: "caller", retryable: extra.retryable ?? false, contract_version: 1 }, null, 2) }] });
const day = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000;
const date = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const cadenceDays = (c) => { const m = /^(\d+)([dwmy]?)$/.exec(String(c ?? "")); return m ? +m[1] * { "": 1, d: 1, w: 7, m: 30, y: 365 }[m[2]] : null; };
const slugify = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const version = (v) => v.split(".").map(Number).reduce((a, n) => a * 10000 + n, 0);

// options: surface "full" (Codex's default) or "starter" (Claude Code's
// default); widen false when the brain turned session widening off; version,
// the GBrain release to act as; fixture, the household to start from; fail, a
// map of verb to a list of failures to answer its next calls with
// ("write_pending", "ledger_busy" or "throw").
export function createStandIn({ surface = "full", widen = true, version: ver = "0.60.785.0", fixture = FIXTURE, fail: failures = {} } = {}) {
  const calls = [];
  const records = new Map();
  const pages = new Set((fixture.pages ?? []).map((p) => p.slug));
  const roles = new Map((fixture.subjects ?? []).map((s) => [s.slug, s.role]));
  const writes = new Map();
  const actions = [];
  const queue = Object.fromEntries(Object.entries(failures).map(([k, v]) => [k, [...v]]));
  let current = surface;
  const served = (op) => op === "request_tools" || (VERB_SINCE[op] && version(ver) >= version(VERB_SINCE[op]));
  const replay = (key, args, run) => {
    const h = hash({ ...args, request_id: undefined });
    const prior = writes.get(key);
    if (prior) {
      if (prior.hash !== h) return null;
      const body = JSON.parse(prior.reply.content[0].text);
      return "replayed" in body ? ok({ ...body, replayed: true }) : prior.reply;
    }
    const reply = run();
    if (reply && !reply.isError) writes.set(key, { hash: h, reply });
    return reply;
  };

  const add = (a) => {
    if (!KINDS.includes(a.kind)) return fail("invalid_params", 'Parameter "kind" must be one of: ' + KINDS.join(", ") + ".");
    if (/\d{13,19}/.test(JSON.stringify(a).replace(/"request_id":"[^"]*"/, ""))) return fail("account_number_key", "Nothing was written: title looks like a full account or card number.");
    const child = (a.about ?? []).some((s) => (a.about_role ?? roles.get(s)) === "child") || a.child === true;
    const folder = child ? "household/kids/" + a.kind + "/" : a.kind === "deadline" && a.school ? "household/school/" : FOLDER[a.kind];
    const slug = folder + (a.slug ?? slugify(a.title));
    if (records.has(slug)) return fail("household_exists", "A page already exists at " + slug + ", so nothing was written.", { suggestion: "Record an event on the existing record with household_mark, or pass slug to name this one differently.", fix: { argv: ["gbrain", "household", "list"], mcp: { tool: "household_due", arguments: { include: "all" } }, actor: "agent", next: "run" } });
    for (const s of a.about ?? []) if (a.about_role) roles.set(s, a.about_role);
    records.set(slug, { ...a, slug, status: "active", events: [] });
    return ok({ noop: false, slug, status: "created_or_updated", source_id: "default", audience: child || ["bill", "credit", "return"].includes(a.kind) ? "adults" : "shared" });
  };

  const assess = (r, asOf, windowDays) => {
    let next = null;
    if (r.kind === "birthday") {
      const y = +asOf.slice(0, 4);
      next = [y, y + 1].map((n) => n + "-" + r.on).find((d) => d >= asOf);
    } else if (r.kind === "supply" || r.kind === "appointment") {
      const c = cadenceDays(r.cadence);
      next = r.due && (!r.last_done || r.due > r.last_done) ? r.due : r.last_done && c ? date(day(r.last_done) + c) : null;
    } else next = r.done_through && r.done_through >= r.due && r.recurs === "none" ? null : r.next_due ?? r.due;
    const lead = r.lead_days ?? LEAD[r.kind];
    const days = next === null ? null : day(next) - day(asOf);
    const gift = r.gift ?? "none";
    const state = r.status !== "active" ? "ok" : days === null ? (r.kind === "supply" || r.kind === "appointment" ? "unknown" : "ok") : days < 0 ? "overdue" : days <= lead ? (r.kind === "birthday" && !["none", "ideas"].includes(gift) ? "upcoming" : "at_risk") : days <= windowDays ? "upcoming" : "ok";
    const score = state === "ok" || state === "unknown" ? 0 : STATE_SCORE[state] - Math.min(days, 14) + WEIGHT[r.kind];
    return { slug: r.slug, source_id: "default", kind: r.kind, title: r.title, status: r.status, next_due: next, days_left: days, lead_days: lead, state, reason: r.title + (next ? " is due " + next + "." : " has no date."), score, amount: r.amount !== undefined ? { value: r.amount, currency: r.currency } : null, handled_by: r.handled_by ?? null, proposed_action: null };
  };

  const handlers = {
    request_tools(a) {
      if (a.surface !== "full") return ok({ tools: [] });
      if (!widen) return fail("permission_denied", "Session widening is off on this brain (mcp.allow_session_widen is false), so request_tools cannot add tools to this stdio session.", { fix: { argv: ["gbrain", "config", "set", "mcp.allow_session_widen", "true", "--brain", "host"], command: "gbrain config set mcp.allow_session_widen true --brain host", actor: "user", next: "tell_user_to_run" } });
      const previous = current;
      current = "full";
      return ok({ persisted: false, scope: "session", surface: "full", previous, tools: OPS.filter(served).map((name) => ({ name })) });
    },
    capabilities(a) {
      const wanted = Array.isArray(a.ops) && a.ops.length ? a.ops : ["policy_check", "agent_policy", "capabilities"];
      return ok({ transport: "stdio", ops: wanted.map((op) => served(op) && op !== "request_tools"
        ? { op, served: true, listed: true, granted: true, callable: true }
        : { op, served: false, listed: false, granted: false, callable: false, reason: "unsupported_build", fix: { argv: ["gbrain", "upgrade"], actor: "user" } }) });
    },
    policy_check(a) {
      if (!VERBS.includes(a.verb)) return fail("invalid_params", 'Parameter "verb" must be one of: ' + VERBS.join(", ") + ".");
      return ok({ decision: "none", rule_id: null, scope: null, policy_revision: null, reason: "No agent policy is set: follow your harness's own approvals.", requires_approval: APPROVAL_VERBS.includes(a.verb), enforcement: "advisory", note: "Advice only.", scopes: [{ scope: "owner", policy_state: "none", policy_revision: null, authoritative: false }, { scope: "company", policy_state: "none", policy_revision: null, authoritative: false }], policy_state: "none" });
    },
    agent_policy() {
      return ok({ policy_state: "none", enforcement: "advisory", note: "No agent policy is set: follow your harness's own approvals.", scopes: [], rules: [], default_decision: "none" });
    },
    household_due(a) {
      const asOf = a.as_of ?? fixture.as_of;
      const include = a.include ?? "due";
      const keep = { at_risk: ["overdue", "at_risk"], due: ["overdue", "at_risk", "upcoming"], all: ["overdue", "at_risk", "upcoming", "ok", "unknown"] }[include];
      if (!keep) return fail("invalid_params", "household_due: include must be at_risk, due or all.");
      const all = [...records.values()].filter((r) => r.status !== "archived" && (!a.kinds || a.kinds.includes(r.kind))).map((r) => assess(r, asOf, a.window_days ?? 7));
      const counts = { overdue: 0, at_risk: 0, upcoming: 0, ok: 0, unknown: 0, invalid: 0 };
      for (const x of all) counts[x.state]++;
      const ranked = all.filter((x) => keep.includes(x.state)).sort((x, y) => y.score - x.score || (x.days_left ?? 1e9) - (y.days_left ?? 1e9) || x.slug.localeCompare(y.slug));
      const limit = a.limit ?? 20;
      return ok({ state: "complete", items: ranked.slice(0, limit), counts, invalid: [], truncated: ranked.length > limit, as_of: asOf, timezone: fixture.timezone ?? "UTC", text: "" });
    },
    household_add(a) {
      return a.request_id ? replay("add:" + a.request_id, a, () => add(a)) ?? fail("idempotency_conflict", "The request_id already belongs to a different write, so nothing was written.", { suggestion: "Use a new request_id for a new household_add." }) : add(a);
    },
    household_mark(a) {
      const r = records.get(a.slug);
      if (!r) return fail("page_not_found", "Page not found: " + a.slug);
      if (!KIND_EVENTS[r.kind].includes(a.event) && !["pause", "resume", "archive"].includes(a.event)) return fail("invalid_params", "household_mark: a " + r.kind + " accepts " + KIND_EVENTS[r.kind].join(", ") + ".");
      const run = () => {
        const on = a.on ?? fixture.as_of;
        r.events.push({ event: a.event, on, note: a.note ?? null });
        if (a.event === "bought" || a.event === "booked" || a.event === "done") r.last_done = on;
        if (a.event === "paid" || a.event === "submitted") r.done_through = r.next_due ?? r.due;
        if (a.event.startsWith("gift_")) r.gift = a.event === "gift_ideas" ? "ideas" : "bought";
        if (a.event === "given") r.gift = "given";
        if (a.event === "archive") r.status = "archived";
        if (a.event === "pause") r.status = "paused";
        if (a.event === "resume") r.status = "active";
        return ok({ noop: false, slug: r.slug, status: r.status, source_id: "default" });
      };
      return a.request_id ? replay("mark:" + a.request_id, a, run) ?? fail("idempotency_conflict", "The request_id already belongs to a different write, so nothing was written.") : run();
    },
    log_action(a) {
      if (!VERBS.includes(a.verb)) return fail("invalid_params", 'Parameter "verb" must be one of: ' + VERBS.join(", ") + ".");
      const id = a.request_id ?? "auto-" + actions.length;
      return replay("log:" + id, a, () => {
        const evidence = (a.evidence ?? []).map((e) => ({ ref: e.ref, resolved: pages.has(e.ref) }));
        const evidenced = evidence.some((e) => e.resolved);
        const amount = a.spent !== undefined || a.saved !== undefined;
        if (amount && !a.currency) return fail("action_invalid", "An amount needs a currency (a three-letter code like USD). Nothing was logged.");
        if (amount && !evidenced && a.estimated !== true && (a.status ?? "done") === "done") return fail("money_unevidenced", "An amount was logged with no evidence gbrain could read and without estimated: true, so nothing was logged.", { suggestion: "Add evidence (the slug of a page that shows the amount, such as the saved receipt) or pass estimated: true." });
        const action_id = "actions/2027/02/" + hash(id).slice(0, 26);
        const claim_basis = evidenced ? "evidenced" : "estimated";
        actions.push({ action_id, ...a, status: a.status ?? "done", claim_basis });
        return ok({ action_id, status: a.status ?? "done", claim_basis, evidence, replayed: false });
      }) ?? fail("idempotency_conflict", "request_id " + id + " was already used for a different call, so this call was not applied.", { suggestion: "Use a new request_id for each new call; reuse one only to retry the exact same call." });
    },
    ledger(a) {
      if (a.since !== undefined && !/^\d{1,4}d$|^\d{4}-\d{2}-\d{2}/.test(a.since)) return fail("invalid_params", "since must be a number of days like 30d, or an ISO date.");
      const basis = () => ({ evidenced: {}, user_confirmed: {}, estimated: {} });
      const totals = { actions: 0, spent: basis(), saved: { one_time: basis(), monthly: basis(), yearly: basis() }, by_verb: {}, by_counterparty: [], holds: { live: 0, held: {}, expired_unconfirmed: 0 } };
      for (const x of actions.filter((x) => x.status === "done" && (!a.verb || x.verb === a.verb))) {
        totals.actions++;
        totals.by_verb[x.verb] ??= { actions: 0, spent: {} };
        totals.by_verb[x.verb].actions++;
        const bucket = x.spent !== undefined ? totals.spent[x.claim_basis] : x.saved !== undefined ? totals.saved[x.saved_period][x.claim_basis] : null;
        if (bucket) bucket[x.currency] = Math.round(((bucket[x.currency] ?? 0) + (x.spent ?? x.saved)) * 100) / 100;
      }
      return ok({ state: "complete", scope: "brain", totals, note: "Amounts are split by claim basis. minutes_saved is never totalled." });
    },
  };

  for (const r of fixture.records ?? []) add(r);

  async function call(name, args = {}) {
    calls.push({ name, args: structuredClone(args) });
    const pending = queue[name]?.shift();
    if (pending === "throw") throw new Error("the MCP connection closed before " + name + " answered");
    if (pending) return fail(pending, pending === "write_pending" ? "The call with request_id " + args.request_id + " is still being written, so it was not repeated." : "Another reservation was being checked.", { retryable: true });
    if (!served(name)) return fail("unknown_tool", "Unknown tool: " + name, { suggestion: "List the tools this connection can call (tools/list) and use one of those names." });
    if (current === "starter" && !STARTER.has(name)) {
      return widen
        ? fail("unknown_tool", "Unknown tool: " + name, { suggestion: name + ' exists, but this session serves the starter tool surface, which does not include it. Call request_tools {"surface":"full"} to add it to this session.', fix: { argv: ["gbrain", name.replace(/_/g, "-")], command: "gbrain " + name.replace(/_/g, "-"), mcp: { tool: "request_tools", arguments: { surface: "full" } }, actor: "agent", next: "run" } })
        : fail("unknown_tool", "Unknown tool: " + name, { suggestion: name + " exists, but this server runs the starter tool surface, which does not include it, and this session cannot widen it.", fix: { argv: ["gbrain", name.replace(/_/g, "-")], command: "gbrain " + name.replace(/_/g, "-"), actor: "user", next: "tell_user_to_run" } });
    }
    const extra = current === "starter" ? (FULL_ONLY_PARAMS[name] ?? []).find((p) => args[p] !== undefined) : undefined;
    if (extra) return fail("param_not_on_surface", name + ": parameter " + extra + " is not on this connection's starter tool surface; nothing was read.", widen ? { fix: { mcp: { tool: "request_tools", arguments: { surface: "full" } }, actor: "agent", next: "run" } } : { fix: { actor: "user", next: "ask_user", user_message: "Widening it is the brain operator's decision." } });
    if (!handlers[name]) return fail("standin_unsupported", "The test stand-in does not answer " + name + " yet; record a real GBrain reply for it and add a handler before a test relies on it.");
    return handlers[name](args);
  }

  const WRITES = new Set(["household_add", "household_mark", "log_action", "policy_reserve", "put_page", "remember", "capture", "edit_page"]);
  return {
    call,
    calls,
    writes: () => calls.filter((c) => WRITES.has(c.name)),
    record: (slug) => records.get(slug),
    actions: () => actions.map((x) => ({ ...x })),
  };
}
