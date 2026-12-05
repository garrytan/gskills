import { describe, expect, test } from "bun:test";
import { pickReviewers, reviewFile, reviewPrompt, runReview } from "../../../skills/essay-review/scripts/review.mjs";

const ROSTER = {
  models: {
    "a-1": { provider: "anthropic", label: "A1" },
    "o-1": { provider: "openai", label: "O1" },
    "o-2": { provider: "openai", label: "O2" },
    "g-1": { provider: "google", label: "G1" },
  },
  roles: {},
  panel: ["o-1", "o-2", "a-1", "g-1"],
};
const models = ROSTER.panel.map((id) => ({ id, ...ROSTER.models[id] }));
const ENV = { OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "y", GEMINI_API_KEY: "z" };

describe("essay-review", () => {
  test("picks two reviewers from different providers that have keys", () => {
    expect(pickReviewers(models, ENV).map((m) => m.id)).toEqual(["o-1", "a-1"]);
    expect(pickReviewers(models, { GEMINI_API_KEY: "z", OPENAI_API_KEY: "x" }).map((m) => m.id)).toEqual(["o-1", "g-1"]);
    expect(pickReviewers(models, {})).toEqual([]);
  });

  test("prompt carries the essay, venue and the five sections", () => {
    const p = reviewPrompt("My draft.", "a general audience");
    expect(p).toContain("for a general audience");
    for (const s of ["FACTUAL ERRORS", "WEAK ARGUMENTS", "QUOTE RISKS", "MISSING CONTEXT", "PROSE"]) expect(p).toContain(s);
    expect(p.endsWith("ESSAY:\nMy draft.")).toBe(true);
  });

  test("runs both reviewers and records a refusal separately", async () => {
    const ask = async (id) => (id === "o-1" ? { ok: true, model: id, text: "1. FACTUAL ERRORS: none" } : { ok: false, refused: true, model: id, reason: "declined" });
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask });
    expect(r.ok).toBe(true);
    expect(r.single_model).toBe(true);
    expect(r.reviews[1]).toMatchObject({ model: "a-1", ok: false, refused: true, error: "declined" });
  });

  test("no keys means no review", async () => {
    const r = await runReview("draft", { env: {}, roster: ROSTER, ask: async () => ({ ok: true, text: "x" }) });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no panel model has an API key set");
  });

  test("a thrown provider error is recorded, not fatal", async () => {
    const ask = async (id) => { if (id === "a-1") throw new Error("boom"); return { ok: true, text: "ok" }; };
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask });
    expect(r.reviews.map((x) => x.ok)).toEqual([true, false]);
    expect(r.reviews[1].error).toBe("boom");
  });

  test("output file names never come straight from a model id", () => {
    expect(reviewFile(0, "../../etc/x")).not.toContain("/");
    expect(reviewFile(0, "../../etc/x").startsWith("1-")).toBe(true);
    expect(reviewFile(1, "gpt-6.2-sol")).toBe("2-gpt-6.2-sol.md");
  });

  test("explicit models run only when named, and must be in the roster", async () => {
    const seen = [];
    const ask = async (id) => { seen.push(id); return { ok: true, text: "ok" }; };
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask, models: ["g-1"] });
    expect(r.ok).toBe(true);
    expect(seen).toEqual(["g-1"]);
    expect((await runReview("draft", { env: ENV, roster: ROSTER, ask, models: ["nope"] })).error).toBe("not in the model roster: nope");
    expect((await runReview("draft", { env: ENV, roster: ROSTER, ask, models: ["a-1", "o-1", "g-1"] })).error).toContain("at most two models");
  });
});
