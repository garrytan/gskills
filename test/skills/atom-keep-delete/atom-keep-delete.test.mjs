import { describe, expect, test } from "bun:test";
import { judge, plan, table, validate, weighted } from "../../../skills/atom-keep-delete/scripts/score.mjs";

const S = (insight, originality, specificity, voltage, voice, usefulness) => ({ insight, originality, specificity, voltage, voice, usefulness });

describe("atom-keep-delete", () => {
  test("weights substance twice", () => {
    expect(weighted(S(5, 5, 5, 5, 5, 5))).toBe(45);
    expect(weighted(S(1, 1, 1, 5, 5, 5))).toBe(21);
  });

  test("elite needs a substance five and no axis below three", () => {
    expect(judge({ slug: "a", scores: S(5, 5, 4, 4, 4, 4) }).verdict).toBe("elite");
    expect(judge({ slug: "b", scores: S(4, 4, 4, 5, 5, 5) }).verdict).toBe("keep");
    expect(judge({ slug: "c", scores: S(5, 5, 5, 5, 2, 5) }).verdict).toBe("keep");
  });

  test("good wording cannot rescue a hollow idea", () => {
    const r = judge({ slug: "d", scores: S(2, 5, 5, 5, 5, 5) });
    expect(r.verdict).toBe("delete");
    expect(r.reasons).toContain("insight or originality below 3");
  });

  test("flags, unsafe claims and reputational risk", () => {
    expect(judge({ slug: "e", scores: S(5, 5, 5, 5, 5, 5), flags: ["fragment"] }).verdict).toBe("delete");
    expect(judge({ slug: "f", scores: S(4, 4, 4, 4, 4, 4), grounding: "unsafe" }).verdict).toBe("rewrite");
    expect(judge({ slug: "g", scores: S(5, 5, 5, 5, 5, 5), risk: true }).verdict).toBe("rewrite");
    expect(judge({ slug: "h", scores: S(5, 4, 4, 4, 3, 3), grounding: "needs-source" })).toMatchObject({ verdict: "rewrite", reasons: ["reword as a view or add a source before keeping"] });
  });

  test("middle band merges or rewrites, overrides rescue", () => {
    expect(judge({ slug: "i", scores: S(3, 3, 3, 3, 3, 3) }).verdict).toBe("merge");
    expect(judge({ slug: "j", scores: S(3, 3, 2, 3, 3, 3) }).verdict).toBe("rewrite");
    expect(judge({ slug: "k", scores: S(1, 1, 1, 1, 1, 1), overrides: ["provenance"] }).verdict).toBe("weak-keep");
    expect(judge({ slug: "l", scores: S(2, 2, 2, 2, 2, 2) }).verdict).toBe("delete");
  });

  test("clusters keep one canonical atom and merge the rest", () => {
    const p = plan([
      { slug: "x1", cluster: "c", scores: S(5, 5, 4, 4, 4, 4) },
      { slug: "x2", cluster: "c", scores: S(4, 4, 4, 3, 3, 4), adds: "a worked example" },
      { slug: "x3", cluster: "c", scores: S(4, 4, 4, 3, 3, 4) },
      { slug: "y1", cluster: "d", scores: S(1, 1, 1, 1, 1, 1) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.x1.canonical).toBe(true);
    expect(by.x2.verdict).toBe("keep");
    expect(by.x3).toMatchObject({ verdict: "merge", merge_into: "x1" });
    expect(p.delete_needs_approval).toEqual(["y1"]);
    expect(p.delete_after_merge_needs_approval).toEqual(["x3"]);
    expect(table(p)).toContain("| x3 | 76% | merge into x1 |");
  });

  test("validation rejects bad input", () => {
    expect(validate({})).toEqual(["input must be a JSON array of atoms"]);
    const v = validate([{ slug: "a", scores: S(6, 1, 1, 1, 1, 1), flags: ["meh"] }, { slug: "a", scores: S(1, 1, 1, 1, 1, 1) }]);
    expect(v).toContain("a: scores.insight must be a whole number from 1 to 5");
    expect(v).toContain("a: unknown flag meh");
    expect(v).toContain("a: duplicate slug");
  });

  test("a lone mid-band atom is rewritten, not merged into nothing", () => {
    const p = plan([{ slug: "solo", cluster: "z", scores: S(3, 3, 3, 3, 3, 3) }, { slug: "nocluster", scores: S(3, 3, 3, 3, 3, 3) }]);
    expect(p.atoms.map((r) => [r.verdict, r.merge_into])).toEqual([["rewrite", undefined], ["rewrite", undefined]]);
  });

  test("unsafe, risky and rewrite atoms never become canonical or merge targets", () => {
    const p = plan([
      { slug: "risky", cluster: "c", scores: S(5, 5, 5, 5, 5, 5), risk: true },
      { slug: "false", cluster: "c", scores: S(5, 5, 5, 5, 5, 5), grounding: "unsafe" },
      { slug: "ok", cluster: "c", scores: S(4, 4, 4, 3, 3, 4) },
      { slug: "dup", cluster: "c", scores: S(3, 3, 3, 3, 3, 3) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.risky.verdict).toBe("rewrite");
    expect(by.false.verdict).toBe("rewrite");
    expect(by.ok.canonical).toBe(true);
    expect(by.dup.merge_into).toBe("ok");
  });

  test("private atoms only merge with private atoms", () => {
    const p = plan([
      { slug: "pub", cluster: "c", sensitivity: "public", scores: S(5, 5, 4, 4, 4, 4) },
      { slug: "priv", cluster: "c", sensitivity: "private", scores: S(3, 3, 3, 3, 3, 3) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.priv.merge_into).toBeUndefined();
    expect(by.priv.verdict).toBe("rewrite");
  });

  test("private atoms never merge into needs-review atoms, but merge with each other", () => {
    const p = plan([
      { slug: "rev", cluster: "c", sensitivity: "needs-review", scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "priv", cluster: "c", sensitivity: "private", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "priv2", cluster: "c", sensitivity: "private", scores: S(3, 3, 3, 3, 3, 3) },
      { slug: "rev2", cluster: "c", sensitivity: "needs-review", scores: S(4, 4, 4, 3, 3, 4) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.priv.merge_into).toBeUndefined();
    expect(by.priv.canonical).toBe(true);
    expect(by.priv2.merge_into).toBe("priv");
    expect(by.rev2.merge_into).toBe("rev");
    expect(p.delete_after_merge_needs_approval.sort()).toEqual(["priv2", "rev2"]);
  });

  test("table cells are escaped", () => {
    expect(table(plan([{ slug: "a|b", scores: S(1, 1, 1, 1, 1, 1) }]))).toContain("| a\\|b |");
  });

  test("a missing or blank sensitivity is treated as private", () => {
    const p = plan([
      { slug: "pub", cluster: "c", sensitivity: "public", scores: S(5, 5, 4, 4, 4, 4) },
      { slug: "unset", cluster: "c", scores: S(3, 3, 3, 3, 3, 3) },
      { slug: "blank", cluster: "c", sensitivity: " ", scores: S(3, 3, 3, 3, 3, 4) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.unset.sensitivity).toBe("private");
    expect(by.unset.merge_into).not.toBe("pub");
    expect(by.blank.merge_into).not.toBe("pub");
  });

  test("unlabelled atoms merge only with other unlabelled atoms", () => {
    const p = plan([
      { slug: "unlabelled-head", cluster: "c", scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "secret", cluster: "c", sensitivity: "private", scores: S(3, 3, 4, 4, 3, 3) },
      { slug: "priv-head", cluster: "d", sensitivity: "private", scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "unset", cluster: "d", scores: S(3, 3, 4, 4, 3, 3) },
      { slug: "unset2", cluster: "c", sensitivity: "", scores: S(3, 3, 4, 4, 3, 3) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.secret.merge_into).toBeUndefined();
    expect(by.unset.merge_into).toBeUndefined();
    expect(by.unset2.merge_into).toBe("unlabelled-head");
    expect(p.delete_after_merge_needs_approval).toEqual(["unset2"]);
  });

  test("plan validates its input on its own", () => {
    expect(() => plan([{ slug: "a", scores: S(9, 1, 1, 1, 1, 1) }])).toThrow("scores.insight");
    expect(() => plan({})).toThrow("JSON array");
  });

  test("no atom merges into a mid-band atom", () => {
    const p = plan([
      { slug: "m1", cluster: "c", scores: S(3, 3, 4, 3, 3, 3) },
      { slug: "m2", cluster: "c", scores: S(3, 3, 3, 3, 3, 3) },
    ]);
    expect(p.atoms.map((r) => [r.slug, r.verdict, r.merge_into ?? null])).toEqual([["m1", "rewrite", null], ["m2", "rewrite", null]]);
    expect(p.delete_after_merge_needs_approval).toEqual([]);
  });

  test("eligible keeper beats higher-scoring mid-band atom as canonical head", () => {
    const p = plan([
      { slug: "high-mid", cluster: "c", sensitivity: "public", scores: S(5, 2, 5, 5, 5, 5) },
      { slug: "valid-keep", cluster: "c", sensitivity: "public", scores: S(4, 4, 4, 4, 4, 4) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by["valid-keep"].canonical).toBe(true);
    expect(by["valid-keep"].verdict).toBe("keep");
    expect(by["high-mid"]).toMatchObject({ verdict: "merge", merge_into: "valid-keep" });
  });

  test("project override applies per member rather than lifting the whole cluster cap", () => {
    const p = plan([
      { slug: "h", cluster: "c", sensitivity: "public", overrides: ["project"], scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "e1", cluster: "c", sensitivity: "public", adds: "angle 1", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "e2", cluster: "c", sensitivity: "public", adds: "angle 2", scores: S(4, 4, 4, 3, 4, 4) },
      { slug: "e3", cluster: "c", sensitivity: "public", adds: "angle 3", scores: S(4, 4, 4, 3, 3, 4) },
      { slug: "e4", cluster: "c", sensitivity: "public", adds: "angle 4", overrides: ["project"], scores: S(4, 4, 4, 3, 3, 3) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.e1.verdict).toBe("keep");
    expect(by.e2.verdict).toBe("keep");
    expect(by.e3).toMatchObject({ verdict: "merge", merge_into: "h" });
    expect(by.e4.verdict).toBe("weak-keep");
    expect(by.e4.merge_into).toBeUndefined();
  });

  test("validate rejects non-boolean risk and plan reports 5+ source concept candidates", () => {
    expect(validate([{ slug: "a", risk: "false", scores: S(4, 4, 4, 4, 4, 4) }])).toContain("a: risk must be true or false");
    const batch = Array.from({ length: 5 }, (_, i) => ({
      slug: "a" + i,
      cluster: "ops",
      sensitivity: "public",
      source: "media/articles/src-" + i,
      scores: S(4, 4, 4, 4, 4, 4),
    }));
    const p = plan(batch);
    expect(p.concept_page_candidates).toEqual([
      { cluster: "ops", sensitivity: "public", distinct_sources: 5, sources: ["media/articles/src-0", "media/articles/src-1", "media/articles/src-2", "media/articles/src-3", "media/articles/src-4"] },
    ]);
  });
});

describe("atom-keep-delete loop-2 hardening", () => {
  test("guards non-array flags/overrides and rejects non-atom path slugs", () => {
    expect(validate([{ slug: "a", flags: true, overrides: "voice", scores: S(4, 4, 4, 4, 4, 4) }])).toEqual(
      expect.arrayContaining(["a: flags must be a list", "a: overrides must be a list"])
    );
    expect(validate([{ slug: "projects/no-atom", scores: S(4, 4, 4, 4, 4, 4) }])[0]).toContain("atoms/<YYYY-MM-DD>");
    expect(validate([{ slug: "atoms/2026-01-01/_extraction-src", scores: S(4, 4, 4, 4, 4, 4) }])[0]).toContain("atoms/<YYYY-MM-DD>");
    expect(validate([{ slug: "atoms/2026-01-01/good-card", scores: S(4, 4, 4, 4, 4, 4) }])).toEqual([]);
  });

  test("deduplicates identical adds angles and distinguishes unlabelled vs private concept candidates", () => {
    const p = plan([
      { slug: "h", cluster: "c", sensitivity: "public", scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "k1", cluster: "c", sensitivity: "public", adds: "  Same Angle ", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "k2", cluster: "c", sensitivity: "public", adds: "same   angle", scores: S(4, 4, 4, 4, 4, 4) },
    ]);
    const by = Object.fromEntries(p.atoms.map((r) => [r.slug, r]));
    expect(by.k1.verdict).toBe("keep");
    expect(by.k2).toMatchObject({ verdict: "merge", merge_into: "h" });

    const priv = Array.from({ length: 5 }, (_, i) => ({ slug: "p" + i, cluster: "g", sensitivity: "private", source: "s" + i, scores: S(4, 4, 4, 4, 4, 4) }));
    const unlab = Array.from({ length: 5 }, (_, i) => ({ slug: "u" + i, cluster: "g", source: "u" + i, scores: S(4, 4, 4, 4, 4, 4) }));
    const p2 = plan([...priv, ...unlab]);
    expect(p2.concept_page_candidates).toHaveLength(2);
    expect(p2.concept_page_candidates.map((c) => Boolean(c.unlabelled))).toEqual([false, true]);
  });

  test("loop-3 hardening: project override slots, head adds seeding, bare _slug rejection, weak-keep non-absorption, rewrite excluded from promotion", () => {
    expect(validate([{ slug: "_extraction-run", scores: S(4, 4, 4, 4, 4, 4) }])[0]).toContain("bare slug");
    expect(validate([{ slug: "   ", scores: S(4, 4, 4, 4, 4, 4) }])[0]).toContain("slug is required");
    expect(validate([{ slug: "good-slug", grounding: false, scores: S(4, 4, 4, 4, 4, 4) }])[0]).toContain("unknown grounding");

    const p1 = plan([
      { slug: "head", cluster: "c1", sensitivity: "public", adds: "Staffing Ratio", scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "dup-head", cluster: "c1", sensitivity: "public", adds: "staffing   ratio", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "proj1", cluster: "c1", sensitivity: "public", adds: "proj angle 1", overrides: ["project"], scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "proj2", cluster: "c1", sensitivity: "public", adds: "proj angle 2", overrides: ["project"], scores: S(5, 5, 5, 5, 5, 5) },
      { slug: "reg1", cluster: "c1", sensitivity: "public", adds: "reg angle 1", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "reg2", cluster: "c1", sensitivity: "public", adds: "reg angle 2", scores: S(4, 4, 4, 4, 4, 4) },
    ]);
    const bySlug = Object.fromEntries(p1.atoms.map((a) => [a.slug, a]));
    expect(bySlug["dup-head"].verdict).toBe("merge");
    expect(bySlug["proj1"].verdict).toBe("elite");
    expect(bySlug["proj2"].verdict).toBe("elite");
    expect(bySlug["reg1"].verdict).toBe("keep");
    expect(bySlug["reg2"].verdict).toBe("keep");

    const p2 = plan([
      { slug: "weak", cluster: "c2", sensitivity: "public", overrides: ["voice"], scores: S(1, 1, 1, 1, 1, 1) },
      { slug: "mid", cluster: "c2", sensitivity: "public", scores: S(3, 3, 3, 3, 3, 3) },
    ]);
    expect(p2.atoms.find((a) => a.slug === "mid").verdict).toBe("rewrite");
    expect(p2.delete_after_merge_needs_approval).toEqual([]);

    const p3 = plan([1, 2, 3, 4, 5].map((n) => ({
      slug: "u" + n, cluster: "c3", sensitivity: "public", source: "s" + n, grounding: "unsafe",
      scores: S(4, 4, 4, 4, 4, 4),
    })));
    expect(p3.concept_page_candidates).toEqual([]);
    // Review-fix: concept-page promotion segregates visibility boundaries
    const visMix = plan([
      { slug: "r1", cluster: "pricing", sensitivity: "public", visibility: "restricted", source: "s1", scores: S(5, 5, 4, 4, 4, 4) },
      { slug: "r2", cluster: "pricing", sensitivity: "public", visibility: "restricted", source: "s2", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "r3", cluster: "pricing", sensitivity: "public", visibility: "restricted", source: "s3", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "p1", cluster: "pricing", sensitivity: "public", visibility: "public", source: "s4", scores: S(4, 4, 4, 4, 4, 4) },
      { slug: "p2", cluster: "pricing", sensitivity: "public", visibility: "public", source: "s5", scores: S(4, 4, 4, 4, 4, 4) },
    ]);
    expect(visMix.concept_page_candidates).toEqual([]);
  });
});
