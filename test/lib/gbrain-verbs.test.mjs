import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readReply, outcomeOf, callVerb, checkVerbs, requestId, ledgerMoney, amountLine, VERB_SINCE, WRITE_VERBS } from "../../lib/gbrain-verbs.mjs";
import { createStandIn, FIXTURE } from "../gbrain/standin.mjs";

const GOLDEN = JSON.parse(readFileSync(join(import.meta.dirname, "..", "gbrain", "replies-0.60.785.0.json"), "utf8"));
const result = (g) => ({ isError: g.isError, content: [{ type: "text", text: g.text }] });
const golden = (surface, name, pick = () => true) => GOLDEN.replies.find((g) => g.surface === surface && g.call.name === name && pick(g));

const EXPECTED = [
  ["capabilities", "ok"], ["household_due", "ok"], ["household_due", "ok"], ["household_add", "conflict"], ["household_add", "refused"],
  ["household_add", "ok"], ["household_add", "ok"], ["household_add", "conflict"], ["household_mark", "ok"], ["household_mark", "invalid"],
  ["log_action", "refused"], ["log_action", "ok"], ["log_action", "ok"], ["log_action", "conflict"], ["log_action", "ok"],
  ["log_action", "refused"], ["log_action", "invalid"], ["ledger", "ok"], ["ledger", "invalid"], ["policy_check", "ok"],
  ["policy_check", "ok"], ["agent_policy", "ok"], ["log_action", "widen"], ["capabilities", "widen"], ["household_due", "widen"],
  ["household_forecast", "verb_missing"], ["request_tools", "ok"], ["capabilities", "ok"], ["log_action", "surface_locked"], ["request_tools", "denied"],
];

test("readReply reads the JSON and keeps GBrain's trailing notices apart", () => {
  const g = GOLDEN.replies[27];
  expect(g.text).toContain("[gbrain notice");
  const r = readReply(result(g));
  expect(r.ok).toBe(true);
  expect(Array.isArray(r.body.ops)).toBe(true);
  expect(r.notices.startsWith("[gbrain notice")).toBe(true);
  expect(readReply({ isError: true, content: [{ type: "text", text: "boom" }] }).error.code).toBe("unreadable");
  expect(readReply({ isError: false, content: [] }).ok).toBe(false);
});

test("every real GBrain 0.60.785.0 reply maps to its outcome", () => {
  expect(GOLDEN.replies.map((g) => [g.call.name, outcomeOf(g.call.name, readReply(result(g))).outcome])).toEqual(EXPECTED);
  for (const g of GOLDEN.replies) {
    const o = outcomeOf(g.call.name, readReply(result(g)));
    expect(o.code === null).toBe(o.outcome === "ok");
    if (g.isError) expect(o.wrote).toBe("nothing");
  }
});

test("on the full surface (Codex's default) a verb is called once, directly", async () => {
  const s = createStandIn({ surface: "full" });
  const r = await callVerb(s.call, "household_due", { as_of: FIXTURE.as_of, limit: 3 });
  expect(r.outcome).toBe("ok");
  expect(r.attempts).toEqual(["household_due"]);
  expect(r.widened).toBe(false);
  expect(r.body.items[0].slug).toBe("household/supplies/cat-litter");
});

test("on the starter surface (Claude Code's default) the path widens once and calls again", async () => {
  const s = createStandIn({ surface: "starter" });
  const r = await callVerb(s.call, "ledger", { since: "30d" });
  expect(r.outcome).toBe("ok");
  expect(r.attempts).toEqual(["ledger", "request_tools", "ledger"]);
  expect(r.widened).toBe(true);
  const due = await callVerb(createStandIn({ surface: "starter" }).call, "household_due", { as_of: FIXTURE.as_of, limit: 3 });
  expect(due.attempts).toEqual(["household_due", "request_tools", "household_due"]);
  expect(due.body.items).toHaveLength(3);
});

test("with session widening off the path stops, passes on GBrain's fix and writes nothing", async () => {
  const s = createStandIn({ surface: "starter", widen: false });
  const r = await callVerb(s.call, "log_action", { verb: "cancel", summary: "x", estimated: true, request_id: "t-1" });
  expect(r.outcome).toBe("surface_locked");
  expect(r.code).toBe("GSKILLS_GBRAIN_SURFACE");
  expect(r.wrote).toBe("nothing");
  expect(r.attempts).toEqual(["log_action"]);
  expect(r.next).toBe("gbrain log-action");
  expect(r.line).toStartWith("GSKILLS_GBRAIN_SURFACE: log_action");
  expect(s.actions()).toEqual([]);
  const p = await callVerb(createStandIn({ surface: "starter", widen: false }).call, "household_due", { limit: 3 });
  expect(p.outcome).toBe("surface_locked");
});

test("the real widen-refused reply stops the path with GBrain's command", async () => {
  const replies = [golden("starter", "log_action"), golden("starter-nowiden", "request_tools")];
  const sent = [];
  const call = async (name, args) => { sent.push(name); return result(replies.shift()); };
  const r = await callVerb(call, "log_action", { verb: "cancel", summary: "x", estimated: true, request_id: "t-2" });
  expect(sent).toEqual(["log_action", "request_tools"]);
  expect(r.outcome).toBe("surface_locked");
  expect(r.next).toBe("gbrain config set mcp.allow_session_widen true --brain host");
});

test("an older GBrain reports each missing verb with the release that added it", async () => {
  const s = createStandIn({ version: "0.60.772.0" });
  const r = await callVerb(s.call, "household_due", {});
  expect(r.outcome).toBe("verb_missing");
  expect(r.floor).toBe("0.60.774.0");
  expect(r.line).toContain("0.60.774.0");
  const none = await checkVerbs(s.call, ["household_due", "ledger"]);
  expect(none.ok).toBe(false);
  expect(none.missing.map((m) => [m.op, m.floor])).toEqual([["household_due", "0.60.774.0"], ["ledger", "0.60.775.0"]]);
  const some = await checkVerbs(createStandIn({ version: "0.60.774.0" }).call, ["household_due", "log_action"]);
  expect(some.missing).toEqual([{ op: "log_action", floor: "0.60.775.0", code: "GSKILLS_GBRAIN_VERB_MISSING" }]);
  expect(some.line).toContain("0.60.775.0");
  expect((await checkVerbs(createStandIn({ surface: "starter" }).call, ["household_due", "log_action"])).ok).toBe(true);
});

test("a write without a request_id is refused before anything is sent", async () => {
  const s = createStandIn();
  for (const op of WRITE_VERBS) {
    const r = await callVerb(s.call, op, { kind: "supply", title: "Sponges" });
    expect(r.outcome).toBe("invalid");
    expect(r.attempts).toEqual([]);
  }
  expect(s.calls).toEqual([]);
});

test("a write GBrain is still writing is repeated once and replayed", async () => {
  const s = createStandIn({ fail: { log_action: ["write_pending"] } });
  const args = { verb: "cancel", summary: "Cancelled an add-on", saved: 4, currency: "USD", saved_period: "monthly", estimated: true, request_id: "t-3" };
  const r = await callVerb(s.call, "log_action", args);
  expect(r.outcome).toBe("ok");
  expect(r.attempts).toEqual(["log_action", "log_action"]);
  expect(s.actions()).toHaveLength(1);
  const again = await callVerb(s.call, "log_action", args);
  expect(again.body.replayed).toBe(true);
  expect(s.actions()).toHaveLength(1);
});

test("a write whose reply is lost twice ends as unknown, never as saved", async () => {
  const s = createStandIn({ fail: { household_mark: ["throw", "throw"] } });
  const r = await callVerb(s.call, "household_mark", { slug: "household/supplies/dish-soap", event: "bought", request_id: "t-4" });
  expect(r.outcome).toBe("write_unknown");
  expect(r.code).toBe("GSKILLS_GBRAIN_WRITE_UNKNOWN");
  expect(r.wrote).toBe("unknown");
  expect(r.attempts).toHaveLength(2);
  const read = await callVerb(createStandIn({ fail: { ledger: ["throw"] } }).call, "ledger", {});
  expect(read.outcome).toBe("unreachable");
  expect(read.attempts).toHaveLength(1);
});

test("denied, refused and conflict replies keep their codes and write nothing", () => {
  const denied = outcomeOf("request_tools", readReply(result(golden("starter-nowiden", "request_tools"))));
  expect([denied.code, denied.wrote]).toEqual(["GSKILLS_GBRAIN_DENIED", "nothing"]);
  const refused = outcomeOf("log_action", readReply(result(GOLDEN.replies[15])));
  expect([refused.code, refused.wrote]).toEqual(["GSKILLS_GBRAIN_REFUSED", "nothing"]);
  expect(refused.next).toContain("estimated: true");
  const conflict = outcomeOf("household_add", readReply(result(GOLDEN.replies[7])));
  expect([conflict.code, conflict.wrote]).toEqual(["GSKILLS_GBRAIN_CONFLICT", "nothing"]);
  const busy = outcomeOf("log_action", { ok: false, error: { code: "ledger_busy", retryable: true } });
  expect([busy.code, busy.wrote]).toEqual(["GSKILLS_GBRAIN_PENDING", "unknown"]);
  const partial = outcomeOf("household_due", { ok: true, body: { state: "partial" } });
  expect(partial.code).toBe("GSKILLS_GBRAIN_PARTIAL");
});

test("ledgerMoney counts only a brain page as evidence", async () => {
  const link = ledgerMoney({ kind: "spent", amount: 3, currency: "usd", evidence: ["https://shop.example/receipt/1"] });
  expect(link.basis).toBe("estimated");
  expect(link.fields).toEqual({ currency: "USD", spent: 3, evidence: [{ ref: "https://shop.example/receipt/1", note: "link only, not evidence" }], estimated: true });
  const page = ledgerMoney({ kind: "spent", amount: 18.4, currency: "USD", evidence: ["receipts/hardware-example-2027-01"] });
  expect(page.basis).toBe("evidence");
  expect(page.fields.estimated).toBeUndefined();
  expect(() => ledgerMoney({ kind: "saved", amount: 5, currency: "USD" })).toThrow();
  expect(() => ledgerMoney({ kind: "spent", amount: -1, currency: "USD" })).toThrow();
  const s = createStandIn();
  const r = await callVerb(s.call, "log_action", { verb: "spend", summary: "Bought tape", ...link.fields, request_id: "t-5" });
  expect(r.body.claim_basis).toBe("estimated");
  const p = await callVerb(s.call, "log_action", { verb: "spend", summary: "Bought a filter", ...page.fields, request_id: "t-6" });
  expect(p.body.claim_basis).toBe("evidenced");
});

test("amountLine never calls an estimate money saved or spent", () => {
  for (const kind of ["saved", "spent"]) for (const period of ["one_time", "monthly", "yearly"]) {
    const line = amountLine({ kind, amount: 5.99, currency: "USD", period, claim_basis: "estimated" });
    expect(line).not.toMatch(/\bSaved\b|\bSpent\b/);
    expect(line).toContain("estimated");
  }
  expect(amountLine({ kind: "saved", amount: 5.99, currency: "usd", period: "monthly", claim_basis: "evidenced", evidence: [{ ref: "https://shop.example/r" }, { ref: "receipts/a" }] })).toBe("Saved 5.99 USD a month (receipt: receipts/a)");
  expect(amountLine({ kind: "spent", amount: 2, currency: "USD", claim_basis: "user_confirmed" })).toBe("Spent 2.00 USD (confirmed by you)");
});

test("requestId is deterministic, ASCII and short enough for GBrain", () => {
  const a = requestId("money-leak-audit", { slug: "household/money/bill/x", on: "2027-02-01" });
  expect(a).toBe(requestId("money-leak-audit", { on: "2027-02-01", slug: "household/money/bill/x" }));
  expect(a).not.toBe(requestId("money-leak-audit", { slug: "household/money/bill/x", on: "2027-02-02" }));
  expect(a).toMatch(/^[\x21-\x7e]+$/);
  expect(requestId("a".repeat(48), ["x"]).length).toBeLessThanOrEqual(128);
  expect(() => requestId("Bad Name", [])).toThrow();
  expect(() => requestId("s", { on: new Date(1) })).toThrow(TypeError);
  expect(() => requestId("s", [new Map()])).toThrow(TypeError);
  expect(() => requestId("s", { n: NaN })).toThrow(TypeError);
  expect(requestId("s", Object.assign(Object.create(null), { a: 1 }))).toBe(requestId("s", { a: 1 }));
});

test("a verb the stand-in does not answer fails plainly instead of looking like a lost reply", async () => {
  const s = createStandIn();
  const r = await callVerb(s.call, "policy_reserve", { verb: "spend", request_id: "t-r" });
  expect(r.outcome).toBe("failed");
  expect(r.error.code).toBe("standin_unsupported");
  expect(r.attempts).toEqual(["policy_reserve"]);
});

test("VERB_SINCE names a floor for every write verb", () => {
  for (const op of WRITE_VERBS) expect(VERB_SINCE[op]).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
});

const keysOf = (g) => Object.keys(readReply(result(g)).body ?? {});

test("the stand-in answers the recorded calls the way GBrain 0.60.785.0 did", async () => {
  const stands = { full: createStandIn({ surface: "full" }), starter: createStandIn({ surface: "starter" }), "starter-nowiden": createStandIn({ surface: "starter", widen: false }) };
  for (const g of GOLDEN.replies) {
    const mine = await stands[g.surface].call(g.call.name, structuredClone(g.call.arguments));
    const real = readReply(result(g));
    const ours = readReply(mine);
    const where = g.surface + " " + g.call.name + " " + JSON.stringify(g.call.arguments);
    expect([where, mine.isError]).toEqual([where, g.isError]);
    if (g.isError) {
      expect([where, ours.error.code]).toEqual([where, real.error.code]);
      expect([where, ours.error.fix?.mcp ?? null, ours.error.fix?.next ?? null]).toEqual([where, real.error.fix?.mcp ?? null, real.error.fix?.next ?? null]);
      continue;
    }
    for (const k of keysOf({ ...g, text: mine.content[0].text })) expect([where, real.body[k] !== undefined || k in real.body]).toEqual([where, true]);
    if (g.call.name === "log_action") expect([where, ours.body.claim_basis, ours.body.replayed]).toEqual([where, real.body.claim_basis, real.body.replayed]);
    if (g.call.name === "policy_check") expect(ours.body.requires_approval).toBe(real.body.requires_approval);
    if (g.call.name === "ledger") expect([ours.body.totals.spent, ours.body.totals.saved]).toEqual([real.body.totals.spent, real.body.totals.saved]);
    if (g.call.name === "capabilities") expect(ours.body.ops.map((o) => [o.op, o.served, o.callable])).toEqual(real.body.ops.map((o) => [o.op, o.served, o.callable]));
    if (g.call.name === "household_due") {
      const pick = (b) => b.items.slice(0, 3).map((x) => [x.slug, x.state, x.next_due, x.days_left, x.score]);
      expect([where, pick(ours.body)]).toEqual([where, pick(real.body)]);
      expect(ours.body.counts).toEqual(real.body.counts);
    }
  }
});
