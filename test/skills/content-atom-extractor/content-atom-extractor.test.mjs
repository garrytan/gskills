import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { angles, frontmatter, overlap, validateAtom, validateFolder } from "../../../skills/content-atom-extractor/scripts/validate-atoms.mjs";

const atom = (o = {}) => `---
title: "Insurer has more claims clerks than salespeople"
type: atom
atom_type: ${o.type || "statistic"}
source_type: article
lesson: "Regulated industries hide large manual workloads"
score: ${o.score ?? 74}
sensitivity: ${o.sensitivity || "public"}
${o.noSource ? "" : "source_url: https://example.com/article"}
${o.visibility ? "visibility: " + o.visibility : ""}
---

# Insurer has more claims clerks than salespeople

## The Atom
${o.atom || "A mid-size insurer in the example employs more people processing claims paperwork by hand than it employs selling policies, which shows how much of a regulated business is invisible manual work."}

## Source Quote
${o.quote || "> We have more people on claims paperwork than on sales."}

## Source Context
An operations lead describing the company's staffing in a trade interview.

## Why It's Notable
The staffing ratio turns an abstract cost into a picture anyone can hold.

## Draft Angles
${o.noDrafts ? "" : "**Post:** " + (o.post || "One insurer has more claims clerks than salespeople. That ratio is the whole opportunity.") + "\n**Thread opener:** Picture an office where paperwork outnumbers selling. Here is why that matters:\n**Essay hook:** I walked past rows of desks stacked with folders, every one a claim waiting for a human.\n**Video cold open:** Imagine a company where more people push paper than make sales."}

## Links
- [Example Insurance](companies/example-insurance)
`;

describe("content-atom-extractor validator", () => {
  test("a complete atom passes", () => {
    expect(validateAtom(atom())).toEqual({ ok: true, problems: [], score: 74 });
  });

  test("reads the four draft angles", () => {
    const a = angles("**Post:** one\n**Thread opener:** two\n**Essay hook:** three\n**Video cold open:** four");
    expect(a).toEqual({ Post: "one", "Thread opener": "two", "Essay hook": "three", "Video cold open": "four" });
  });

  test("flags short atoms, plain quotes, long posts and unknown types", () => {
    const r = validateAtom(atom({ atom: "Too short.", quote: "not a blockquote", post: "x ".repeat(200), type: "fact" }));
    expect(r.problems).toEqual(expect.arrayContaining(["the atom is under 140 characters", "the source quote must be a blockquote", "the post is over 280 characters", "unknown atom_type fact"]));
  });

  test("flags drafts that repeat each other", () => {
    expect(overlap("the quick brown fox", "the quick brown dog")).toBe(0.75);
    const same = atom({ post: "Picture an office where paperwork outnumbers selling. Here is why that matters:" });
    expect(validateAtom(same).problems.some((p) => p.includes("share more than half"))).toBe(true);
  });

  test("private atoms carry no drafts and are marked private", () => {
    expect(validateAtom(atom({ sensitivity: "private", visibility: "private", noDrafts: true, post: "" })).ok).toBe(true);
    expect(validateAtom(atom({ sensitivity: "private", visibility: "private" })).problems).toContain("a private atom must have no draft angles");
    expect(validateAtom(atom({ sensitivity: "private", noDrafts: true, post: "" })).problems).toContain("a private atom needs visibility: private");
  });

  test("an atom needs a source locator", () => {
    expect(validateAtom(atom({ noSource: true })).problems).toContain("frontmatter needs source_url or source_slug");
  });

  test("a folder reports failures and warns on inflated scores", () => {
    const dir = mkdtempSync(join(tmpdir(), "atoms-"));
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, "a" + i + ".md"), atom({ score: 80 }));
    writeFileSync(join(dir, "summary.md"), "---\ntitle: run\ntype: atom-extraction\n---\n");
    writeFileSync(join(dir, "bad.md"), "no frontmatter");
    const r = validateFolder(dir);
    expect(r.ok).toBe(false);
    expect(r.atoms).toBe(11);
    expect(r.failed.map((f) => f.file)).toEqual(["bad.md"]);
    expect(r.warnings).toHaveLength(1);
  });

  test("frontmatter preserves URL fragments, single/double quotes, and escaped quotes while stripping comments", () => {
    const text = atom({
      score: "74   # strong",
    })
      .replace('title: "Insurer has more claims clerks than salespeople"', String.raw`title: "Rule #1: \"ship\" fast" # inline comment`)
      .replace('lesson: "Regulated industries hide large manual workloads"', "lesson: 'It''s #2: check quotes' # single-quoted")
      .replace("source_url: https://example.com/article", "source_url: https://example.com/article#section-2   # trailing note");
    const fm = frontmatter(text);
    expect(fm.title).toBe('Rule #1: "ship" fast');
    expect(fm.lesson).toBe("It's #2: check quotes");
    expect(fm.source_url).toBe("https://example.com/article#section-2");
    expect(fm.score).toBe("74");
    expect(validateAtom(text)).toEqual({ ok: true, problems: [], score: 74 });
    const commentOnly = frontmatter("---\nsource_url: # no url yet\ntype: atom\n---\n");
    expect(commentOnly.source_url).toBe("");
  });

  test("treats _extraction-*.md without type as a run summary rather than an atom", () => {
    const dir = mkdtempSync(join(tmpdir(), "atoms-summary-"));
    try {
      writeFileSync(join(dir, "a1.md"), atom());
      writeFileSync(join(dir, "_extraction-example.md"), "---\ntitle: Run summary\nsource_url: https://example.com/article\n---\n\n# Summary\n\nExtracted 1 atom.\n");
      const r = validateFolder(dir);
      expect(r.ok).toBe(true);
      expect(r.atoms).toBe(1);
      expect(r.failed).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not let summary filenames or wrong types bypass atom validation", () => {
    const dir = mkdtempSync(join(tmpdir(), "atoms-bypass-"));
    try {
      writeFileSync(join(dir, "_extraction-typed.md"), "---\ntitle: Sneaky\ntype: atom\n---\n");
      writeFileSync(join(dir, "_extraction-atom-type.md"), "---\ntitle: Sneaky 2\natom_type: quote\n---\n");
      writeFileSync(join(dir, "_extraction-body.md"), "---\ntitle: Sneaky 3\n---\n\n## The Atom\nToo short.\n");
      writeFileSync(join(dir, "_extraction-bad-type.md"), "---\ntitle: Sneaky 4\ntype: atoms\n---\n");
      writeFileSync(join(dir, "typo.md"), atom().replace("type: atom", "type: atoms"));
      writeFileSync(join(dir, "padded.md"), atom().replace("type: atom", 'type: "atom "'));
      writeFileSync(join(dir, "summary-with-atom.md"), atom().replace("type: atom", "type: atom-extraction"));
      writeFileSync(join(dir, "README.md"), "---\ntitle: Notes\ntype: note\n---\n");
      const r = validateFolder(dir);
      expect(r.ok).toBe(false);
      expect(r.atoms).toBe(8);
      expect(r.failed.map((f) => f.file).sort()).toEqual([
        "README.md",
        "_extraction-atom-type.md",
        "_extraction-bad-type.md",
        "_extraction-body.md",
        "_extraction-typed.md",
        "padded.md",
        "summary-with-atom.md",
        "typo.md",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("requires visibility: private on run summaries in folders with private atoms", () => {
    const dir = mkdtempSync(join(tmpdir(), "atoms-priv-sum-"));
    try {
      writeFileSync(join(dir, "priv.md"), atom({ sensitivity: "private", visibility: "private", noDrafts: true, post: "" }));
      writeFileSync(join(dir, "_extraction-run.md"), "---\ntitle: Run summary\ntype: atom-extraction\n---\n");
      const failRun = validateFolder(dir);
      expect(failRun.ok).toBe(false);
      expect(failRun.atoms).toBe(1);
      expect(failRun.failed).toEqual([
        {
          file: "_extraction-run.md",
          ok: false,
          problems: ["a run summary in a folder with private atoms needs visibility: private"],
          score: null,
        },
      ]);
      writeFileSync(join(dir, "_extraction-run.md"), "---\ntitle: Run summary\ntype: atom-extraction\nvisibility: private\n---\n");
      const passRun = validateFolder(dir);
      expect(passRun.ok).toBe(true);
      expect(passRun.atoms).toBe(1);
      expect(passRun.failed).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces visibility: private on a solo private run summary, including single-quoted YAML", () => {
    const dir = mkdtempSync(join(tmpdir(), "atoms-solo-priv-"));
    try {
      writeFileSync(join(dir, "_extraction-solo.md"), "---\ntitle: Private notes\nsensitivity: 'private'\n---\n\n# Summary\n");
      const failRun = validateFolder(dir);
      expect(failRun.ok).toBe(false);
      expect(failRun.atoms).toBe(0);
      expect(failRun.failed.map((f) => f.file)).toEqual(["_extraction-solo.md"]);
      writeFileSync(join(dir, "_extraction-solo.md"), "---\ntitle: Private notes\nsensitivity: 'private'\nvisibility: 'private'\n---\n\n# Summary\n");
      const passRun = validateFolder(dir);
      expect(passRun.ok).toBe(true);
      expect(passRun.atoms).toBe(0);
      expect(passRun.failed).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recognizes canonical type: atom + subtype: extraction-summary run summaries and rejects malformed extraction atoms", () => {
    const dir = mkdtempSync(join(tmpdir(), "atoms-canonical-sum-"));
    try {
      const canonicalAtom = atom().replace("type: atom", "type: atom\nsubtype: extraction");
      writeFileSync(join(dir, "a1.md"), canonicalAtom);
      writeFileSync(join(dir, "summary.md"), "---\ntitle: Run summary\ntype: atom\nsubtype: extraction-summary\n---\n\n# Run summary\n");
      const passPublic = validateFolder(dir);
      expect(passPublic.ok).toBe(true);
      expect(passPublic.atoms).toBe(1);
      expect(passPublic.failed).toEqual([]);

      writeFileSync(join(dir, "priv.md"), atom({ sensitivity: "private", visibility: "private", noDrafts: true, post: "" }).replace("type: atom", "type: atom\nsubtype: extraction"));
      const failPriv = validateFolder(dir);
      expect(failPriv.ok).toBe(false);
      expect(failPriv.atoms).toBe(2);
      expect(failPriv.failed.map((f) => f.file)).toEqual(["summary.md"]);

      writeFileSync(join(dir, "summary.md"), "---\ntitle: Run summary\ntype: atom\nsubtype: extraction-summary\nvisibility: private\n---\n\n# Run summary\n");
      const passPriv = validateFolder(dir);
      expect(passPriv.ok).toBe(true);
      expect(passPriv.atoms).toBe(2);
      expect(passPriv.failed).toEqual([]);

      writeFileSync(join(dir, "broken-atom.md"), "---\ntitle: Broken atom\ntype: atom\nsubtype: extraction\n---\n");
      const failBrokenAtom = validateFolder(dir);
      expect(failBrokenAtom.ok).toBe(false);
      expect(failBrokenAtom.atoms).toBe(3);
      expect(failBrokenAtom.failed.map((f) => f.file)).toEqual(["broken-atom.md"]);

      rmSync(join(dir, "broken-atom.md"));
      writeFileSync(join(dir, "sneaky-subtype.md"), "---\ntitle: Sneaky\ntype: atom\nsubtype: extraction-summary\natom_type: quote\n---\n");
      const failSneaky = validateFolder(dir);
      expect(failSneaky.ok).toBe(false);
      expect(failSneaky.failed.map((f) => f.file)).toEqual(["sneaky-subtype.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads bulleted and numbered draft angles and handles CRLF line endings", () => {
    const bulleted = angles("- **Post:** one\n- **Thread opener:** two\n- **Essay hook:** three\n- **Video cold open:** four");
    expect(bulleted).toEqual({ Post: "one", "Thread opener": "two", "Essay hook": "three", "Video cold open": "four" });
    const crlf = atom().replace(/\n/g, "\r\n");
    expect(validateAtom(crlf)).toEqual({ ok: true, problems: [], score: 74 });
  });

  test("warns on an empty folder or a folder missing an extraction summary", () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "atoms-empty-"));
    const noSumDir = mkdtempSync(join(tmpdir(), "atoms-nosum-"));
    try {
      const rEmpty = validateFolder(emptyDir);
      expect(rEmpty.atoms).toBe(0);
      expect(rEmpty.warnings.some((w) => w.includes("no atom or summary"))).toBe(true);
      writeFileSync(join(noSumDir, "a1.md"), atom());
      const rNoSum = validateFolder(noSumDir);
      expect(rNoSum.ok).toBe(true);
      expect(rNoSum.warnings.some((w) => w.includes("no extraction summary"))).toBe(true);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(noSumDir, { recursive: true, force: true });
    }
  });
});

describe("content-atom-extractor loop-2 hardening", () => {
  test("accepts curly apostrophe heading, colon-outside-bold angles, multi-line YAML, and flags YAML null + CJK overlap + empty folder", () => {
    const curly = atom()
      .replace("## Why It's Notable", "## Why It\u2019s Notable")
      .replace("**Post:**", "**Post**:")
      .replace('lesson: "Regulated industries hide large manual workloads"', "lesson: >\n  Regulated industries hide\n  large manual workloads");
    expect(validateAtom(curly).ok).toBe(true);
    const nullSrc = atom().replace("source_url: https://example.com/article", "source_url: null");
    expect(validateAtom(nullSrc).problems).toContain("frontmatter needs source_url or source_slug");
    expect(overlap("监管行业隐藏大量人工流程", "监管行业隐藏大量人工流程")).toBe(1);
    const empty = mkdtempSync(join(tmpdir(), "atoms-empty-fail-"));
    try {
      const r = validateFolder(empty);
      expect(r.ok).toBe(false);
      expect(r.failed).toHaveLength(1);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("flags private atoms with lowercase ## Draft angles or stray draft labels", () => {
    const priv = atom()
      .replace("sensitivity: public", "sensitivity: private\nvisibility: private")
      .replace("## Draft Angles", "## Draft angles");
    const r = validateAtom(priv);
    expect(r.ok).toBe(false);
    expect(r.problems).toContain("a private atom must have no draft angles");
  });

  test("blocks credentials and private keys in atoms and extraction summaries without echoing secret values", () => {
    const fakePem = ["-----BEGIN ", "PRIVATE KEY-----\nMIIFakeBody\n-----END ", "PRIVATE KEY-----"].join("");
    const badAtom = validateAtom(atom({ quote: "> " + fakePem }));
    expect(badAtom.ok).toBe(false);
    expect(badAtom.problems.some((p) => p.includes("private key"))).toBe(true);
    expect(JSON.stringify(badAtom)).not.toContain("MIIFakeBody");
    const dir = mkdtempSync(join(tmpdir(), "atoms-sec-"));
    try {
      const fakeTok = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("");
      writeFileSync(join(dir, "_extraction-run.md"), "---\ntitle: Run\ntype: atom-extraction\n---\n\nToken: " + fakeTok + "\n");
      const r = validateFolder(dir);
      expect(r.ok).toBe(false);
      expect(r.failed[0].file).toBe("_extraction-run.md");
      expect(JSON.stringify(r)).not.toContain(fakeTok);
      // Pass 2 review-fix: non-HTTP service URI passwords blocked; secret in subtype is redacted in diagnostics
      const fakePgUri = ["postgres://", "admin", ":", "dbpass99", "@db.example.org:5432/app"].join("");
      const pgAtom = validateAtom(atom({ quote: "> Connect via " + fakePgUri }));
      expect(pgAtom.ok).toBe(false);
      expect(JSON.stringify(pgAtom)).not.toContain("dbpass99");
      const subtypeTok = validateAtom(atom().replace("type: atom", "type: atom\nsubtype: " + fakeTok));
      expect(subtypeTok.ok).toBe(false);
      expect(JSON.stringify(subtypeTok)).not.toContain(fakeTok);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
