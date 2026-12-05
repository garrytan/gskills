import { describe, expect, test } from "bun:test";
import { LIMITS, PAIRS, panelPrompt, parseJokes, parseReactions, pickPanel, planPanel, runPanel, scoreJokes } from "../../../skills/comedy-punch-up/scripts/panel.mjs";

const ROSTER = {
  models: { "a-1": { provider: "anthropic", label: "A1" }, "o-1": { provider: "openai", label: "O1" }, "o-2": { provider: "openai", label: "O2" } },
  roles: {},
  panel: ["o-1", "o-2", "a-1"],
};
const ENV = { OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "y" };
const JOKES = "[J1] The permit office approved the shed. Delivery is next decade.\n[J2] Our meeting about fewer meetings\nran long.\n---MECHANICS---\nJ1: time jump";

describe("comedy-punch-up panel", () => {
  test("parses jokes, joining wrapped lines and stopping at the notes block", () => {
    const j = parseJokes(JOKES);
    expect(j).toEqual([{ id: "J1", text: "The permit office approved the shed. Delivery is next decade." }, { id: "J2", text: "Our meeting about fewer meetings ran long." }]);
  });

  test("the prompt carries only the jokes, both personas and the audience", () => {
    const p = panelPrompt(PAIRS[0], parseJokes(JOKES), "parents on a school forum");
    expect(p).toContain("ENTHUSIAST");
    expect(p).toContain("SKEPTIC");
    expect(p).toContain("AUDIENCE: parents on a school forum");
    expect(p).toContain("[J2] Our meeting about fewer meetings ran long.");
    expect(p).not.toContain("MECHANICS");
  });

  test("parses reactions per persona and scores landed jokes", () => {
    const a = parseReactions("## Enthusiast\nJ1: LAUGH - ha\nJ2: SMILE - ok\n## Skeptic\n**J1:** SMILE - fine\nJ2: FLAT - heard it", PAIRS[0]);
    const b = parseReactions("## Overthinker\nJ1: CONFUSED - why 19\nJ2: FLAT - meh\n## Target audience\nJ1: LAUGH - share\nJ2: SMILE - cute", PAIRS[1]);
    const s = scoreJokes(parseJokes(JOKES), { ...a, ...b });
    expect(s[0]).toMatchObject({ id: "J1", score: 4, landed: true, complete: true });
    expect(s[1]).toMatchObject({ id: "J2", score: 2, landed: false });
  });

  test("a joke missing a persona's mark cannot land", () => {
    const s = scoreJokes([{ id: "J1", text: "x" }], { enthusiast: { J1: "LAUGH" }, skeptic: { J1: "LAUGH" }, target: { J1: "LAUGH" } });
    expect(s[0]).toMatchObject({ score: 6, complete: false, landed: false });
  });

  test("picks two panel models from different labs with keys", () => {
    const models = ROSTER.panel.map((id) => ({ id, ...ROSTER.models[id] }));
    expect(pickPanel(models, ENV).map((m) => m.id)).toEqual(["o-1", "a-1"]);
    expect(pickPanel(models, {})).toEqual([]);
  });

  test("runs two calls, records a refusal and scores from the model that answered", async () => {
    const calls = [];
    const ask = async (id, prompt) => {
      calls.push(id);
      if (id === "a-1") return { ok: false, refused: true, reason: "declined" };
      return { ok: true, text: "## Enthusiast\nJ1: LAUGH - a\nJ2: FLAT - b\n## Skeptic\nJ1: SMILE - c\nJ2: FLAT - d" };
    };
    const r = await runPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, ask });
    expect(calls).toEqual(["o-1", "a-1"]);
    expect(r.ok).toBe(true);
    expect(r.single_model).toBe(true);
    expect(r.replies[1]).toMatchObject({ refused: true, ok: false, error: "refused" });
    expect(r.scores[0]).toMatchObject({ score: 3, landed: false, complete: false });
  });

  test("a round answered by one lab is unconfirmed and lands nothing, even with all four personas", async () => {
    const four = "## Enthusiast\nJ1: LAUGH - a\n## Skeptic\nJ1: LAUGH - b\n## Overthinker\nJ1: LAUGH - c\n## Target audience\nJ1: LAUGH - d";
    const r = await runPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, models: ["o-1"], ask: async () => ({ ok: true, text: four }) });
    expect(r.unconfirmed).toBe(true);
    expect(r.scores[0]).toMatchObject({ score: 8, complete: true, landed: false });
  });

  test("calls without retries under a fixed output cap, and keeps provider error text out of the result", async () => {
    const opts = [];
    const r = await runPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, ask: async (id, prompt, o) => { opts.push(o); return { ok: false, status: 500, error: "upstream said: account acct_123 over quota" }; } });
    expect(opts.map((o) => [o.retries, o.maxTokens])).toEqual([[0, LIMITS.outputTokens], [0, LIMITS.outputTokens]]);
    expect(JSON.stringify(r)).not.toContain("acct_123");
    expect(r.replies[0].error).toBe("HTTP 500");
  });

  test("the dry-run plan names providers and the exact text sent, and refuses same-lab or oversized rounds", () => {
    const plan = planPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, audience: "parents" });
    expect(plan.calls.map((c) => c.provider)).toEqual(["openai", "anthropic"]);
    expect(plan.calls[1].prompt).toContain("AUDIENCE: parents");
    expect(plan.confirmable).toBe(true);
    expect(planPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, models: ["o-1", "o-2"] }).error).toContain("different labs");
    const clash = { ...ROSTER, roles: { "o-1": "a-1" } };
    expect(planPanel(parseJokes(JOKES), { roster: clash, env: ENV }).error).toContain("role named o-1");
    expect(planPanel([{ id: "J1", text: "x".repeat(LIMITS.jokeChars + 1) }], { roster: ROSTER, env: ENV }).error).toContain("over");
    expect(planPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, audience: "y".repeat(LIMITS.audienceChars + 1) }).error).toContain("audience");
    expect(planPanel(parseJokes(JOKES), { roster: ROSTER, env: { OPENAI_API_KEY: "x" }, models: ["a-1"] }).error).toContain("no API key");
  });

  test("refuses empty input, too many jokes, unknown or too many models, and no keys", async () => {
    expect((await runPanel([], { roster: ROSTER, env: ENV })).ok).toBe(false);
    expect((await runPanel(Array.from({ length: 13 }, (_, i) => ({ id: "J" + i, text: "x" })), { roster: ROSTER, env: ENV })).error).toContain("at most 12");
    expect((await runPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, models: ["nope"] })).error).toContain("not in the model roster");
    expect((await runPanel(parseJokes(JOKES), { roster: ROSTER, env: ENV, models: ["o-1", "o-2", "a-1"] })).error).toContain("at most two");
    expect((await runPanel(parseJokes(JOKES), { roster: ROSTER, env: {} })).error).toContain("no panel model");
  });
});

describe("comedy-punch-up: reply room", () => {
  test("each call has room to score a full round of twelve jokes for two personas", () => {
    expect(LIMITS.outputTokens).toBeGreaterThanOrEqual(4000);
  });
});
