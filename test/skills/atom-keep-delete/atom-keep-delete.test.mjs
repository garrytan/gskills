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
});
