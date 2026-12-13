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

describe("essay-review: cross-lab enforcement, planning and CLI safety", () => {
  test("rejects duplicate or same-lab explicit --models pairs and preserves served model", async () => {
    const { planReview, parseCliArgs } = await import("../../../skills/essay-review/scripts/review.mjs");
    expect(planReview("draft", { env: ENV, roster: ROSTER, models: ["o-1", "o-1"] }).error).toContain("duplicate model id");
    expect(planReview("draft", { env: ENV, roster: ROSTER, models: ["o-1", "o-2"] }).error).toContain("different labs");
    expect(planReview("x".repeat(300000), { env: ENV, roster: ROSTER }).error).toContain("character cap");
    const plan = planReview("draft", { env: ENV, roster: ROSTER });
    expect(plan.ok).toBe(true);
    expect(plan.reviewers.map((r) => r.provider)).toEqual(["openai", "anthropic"]);
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask: async (id) => ({ ok: true, served: id + "-v1", text: "ok" }) });
    expect(r.reviews.map((x) => x.served)).toEqual(["o-1-v1", "a-1-v1"]);
    expect(parseCliArgs(["--out", "dir", "draft.md", "--plan"]).opts).toMatchObject({ file: "draft.md", out: "dir", plan: true });
    expect(parseCliArgs(["--models"]).error).toContain("requires a value");
  });
});

describe("essay-review: loop-2 hardening (empty draft, two-lab default, --out preflight)", () => {
  test("rejects empty drafts, requires two labs on default auto-pick, and validates --out preflight", async () => {
    const { planReview, prepareOutDir } = await import("../../../skills/essay-review/scripts/review.mjs");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    expect(planReview("   \n\t ", { env: ENV, roster: ROSTER }).error).toContain("empty");
    expect(planReview("draft", { env: { OPENAI_API_KEY: "x" }, roster: ROSTER }).error).toContain("only one lab");
    expect(planReview("draft", { env: { OPENAI_API_KEY: "x" }, roster: ROSTER, models: ["o-1"] }).ok).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "er-out-"));
    const regularFile = join(dir, "not-a-dir");
    writeFileSync(regularFile, "x");
    expect(prepareOutDir(regularFile)).toMatchObject({ ok: false, code: 2 });
    const fresh = join(dir, "fresh-out");
    expect(prepareOutDir(fresh)).toMatchObject({ ok: true, created: true });
    expect(prepareOutDir(fresh)).toMatchObject({ ok: false, code: 2 });
  });

  test("loop-3 hardening: empty --models fails closed, blocks credential-bearing URLs before dispatch", async () => {
    const { parseCliArgs, planReview, findCredentialUrls } = await import("../../../skills/essay-review/scripts/review.mjs");
    expect(parseCliArgs(["draft.md", "--models", ""]).error).toContain("non-empty");
    expect(parseCliArgs(["draft.md", "--models", " , "]).error).toContain("non-empty");
    expect(planReview("draft", { env: ENV, roster: ROSTER, models: [] }).ok).toBe(false);
    expect(findCredentialUrls("See https://example.org/doc?assessment=4")).toEqual([]);
    const cred = planReview("See https://example.org/doc?api_key=secret123", { env: ENV, roster: ROSTER });
    expect(cred.ok).toBe(false);
    expect(cred.error).toContain("credential-bearing URL");
    // Review-fix: HTML entity &amp; and IPv6 bracket hosts with secret query params are blocked
    const htmlCred = planReview('<a href="https://example.org/doc?a=1&amp;access_token=tok_html_99">link</a>', { env: ENV, roster: ROSTER });
    expect(htmlCred.ok).toBe(false);
    expect(htmlCred.error).toContain("credential-bearing URL");
    const ipv6Cred = planReview("See https://[2001:db8::1]:8443/doc?access_token=tok_v6_99", { env: ENV, roster: ROSTER });
    expect(ipv6Cred.ok).toBe(false);
    expect(ipv6Cred.error).toContain("credential-bearing URL");
  });
});

describe("essay-review: complete vs interrupted review evidence (offline)", () => {
  test("distinguishes complete two-lab reviews from mid-stream truncated and all-failed runs via askModel", async () => {
    const { askModel } = await import("../../../lib/models.mjs");

    const okFetch = (id) => async () =>
      new Response(
        JSON.stringify(
          id === "o-1"
            ? { model: "o-1-v1", output: [{ content: [{ type: "output_text", text: "1. FACTUAL ERRORS: none" }] }] }
            : { model: "a-1-v1", stop_reason: "end_turn", content: [{ type: "text", text: "1. FACTUAL ERRORS: none" }] },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const complete = await runReview("Fictional complete draft.", {
      env: ENV,
      roster: ROSTER,
      ask: (id, prompt, opts) => askModel(id, prompt, { ...opts, fetchImpl: okFetch(id), retries: 0 }),
    });
    expect(complete.ok).toBe(true);
    expect(complete.single_model).toBe(false);
    expect(complete.reviews.map((r) => r.ok)).toEqual([true, true]);
    expect(complete.reviews.map((r) => r.refused)).toEqual([false, false]);
    expect(complete.reviews.map((r) => r.served)).toEqual(["o-1-v1", "a-1-v1"]);

    const partialTrunc = await runReview("Fictional draft with truncated second reviewer.", {
      env: ENV,
      roster: ROSTER,
      ask: (id, prompt, opts) => {
        const fetchImpl =
          id === "o-1"
            ? okFetch(id)
            : async () =>
                new Response(
                  JSON.stringify({
                    model: "a-1-v1",
                    stop_reason: "max_tokens",
                    content: [{ type: "text", text: "1. FACTUAL ERRORS: cut off mid-sent" }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
        return askModel(id, prompt, { ...opts, fetchImpl, retries: 0 });
      },
    });
    expect(partialTrunc.ok).toBe(true);
    expect(partialTrunc.single_model).toBe(true);
    expect(partialTrunc.reviews[0]).toMatchObject({ model: "o-1", ok: true, refused: false });
    expect(partialTrunc.reviews[1]).toMatchObject({ model: "a-1", ok: false, refused: false });
    expect(partialTrunc.reviews[1].error).toContain("token limit");

    const allInterrupted = await runReview("Fictional draft where both providers fail.", {
      env: ENV,
      roster: ROSTER,
      ask: (id, prompt, opts) => {
        const fetchImpl =
          id === "o-1"
            ? async () =>
                new Response(
                  JSON.stringify({
                    model: "o-1-v1",
                    incomplete_details: { reason: "max_output_tokens" },
                    output: [{ content: [{ type: "output_text", text: "partial" }] }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                )
            : async () => {
                throw new Error("socket reset");
              };
        return askModel(id, prompt, { ...opts, fetchImpl, retries: 0 });
      },
    });
    expect(allInterrupted.ok).toBe(false);
    expect(allInterrupted.single_model).toBe(false);
    expect(allInterrupted.reviews.map((r) => r.ok)).toEqual([false, false]);
  });

  test("prepareOutDir refuses interrupted run directories with stale lockfile or partial review file and preserves contents", async () => {
    const { prepareOutDir } = await import("../../../skills/essay-review/scripts/review.mjs");
    const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const root = mkdtempSync(join(tmpdir(), "er-interrupted-"));
    try {
      const lockOnlyDir = join(root, "lock-only");
      mkdirSync(lockOnlyDir, { mode: 0o700 });
      writeFileSync(join(lockOnlyDir, ".review-run.lock"), "", { mode: 0o600 });
      expect(prepareOutDir(lockOnlyDir)).toMatchObject({ ok: false, code: 2 });
      expect(existsSync(join(lockOnlyDir, ".review-run.lock"))).toBe(true);

      const partialDir = join(root, "partial-without-summary");
      mkdirSync(partialDir, { mode: 0o700 });
      const partialBody = "1. FACTUAL ERRORS: partial saved before crash\n";
      writeFileSync(join(partialDir, "1-o-1.md"), partialBody, { mode: 0o600 });
      expect(prepareOutDir(partialDir)).toMatchObject({ ok: false, code: 2 });
      expect(readFileSync(join(partialDir, "1-o-1.md"), "utf8")).toBe(partialBody);

      const cleanDir = join(root, "fresh-run");
      expect(prepareOutDir(cleanDir)).toMatchObject({ ok: true, created: true });
      expect(existsSync(join(cleanDir, ".review-run.lock"))).toBe(true);
      expect(prepareOutDir(cleanDir)).toMatchObject({ ok: false, code: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
