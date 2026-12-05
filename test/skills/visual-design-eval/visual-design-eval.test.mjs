import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIMENSIONS, batches, buildPrompt, designEval, imageType, parseGrades, selectPages, textOffenders, verdict, worstOf } from "../../../skills/visual-design-eval/scripts/design-eval.mjs";

const all = (g) => Object.fromEntries(DIMENSIONS.map((d) => [d, { grade: g, evidence: "p1" }]));

describe("visual-design-eval", () => {
  test("judges short documents in full and samples long ones", () => {
    expect(selectPages([1, 1, 1])).toEqual([1, 2, 3]);
    const long = selectPages(Array.from({ length: 40 }, (_, i) => (i === 17 ? 999 : i)));
    expect(long.length).toBe(8);
    expect(long).toContain(1);
    expect(long).toContain(40);
    expect(long).toContain(18);
    expect(batches([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).map((b) => b.length)).toEqual([5, 5]);
  });

  test("validates grades", () => {
    expect(parseGrades({ ...all("B"), texture: "B+" }).ok).toBe(true);
    expect(parseGrades({ ...all("B"), grid: "G" })).toMatchObject({ ok: false, error: "missing or invalid grade for grid" });
  });

  test("computes the verdict from the grades", () => {
    expect(verdict(all("B")).verdict).toBe("SHIP");
    expect(verdict({ ...all("A"), hierarchy: { grade: "C+" } }).verdict).toBe("ITERATE");
    expect(verdict({ ...all("A"), craft: { grade: "C-" } }).verdict).toBe("ITERATE");
    expect(verdict({ ...all("A"), rhythm: { grade: "F" } }).verdict).toBe("REJECT");
    expect(worstOf([all("A"), { ...all("A"), grid: { grade: "C" } }]).grid.grade).toBe("C");
  });

  test("finds text offenders", () => {
    expect(textOffenders("Report\nReport\n\u2014 first point\nRating \u2605\u2605\u2605")).toEqual(["star-glyph ratings: use numbers, bars or dots", "dashes used as list markers: use real list marks on an indent", "the title appears twice at the top"]);
  });

  test("the prompt names the pages and the goal", () => {
    const p = buildPrompt([1, 4], "donor report");
    expect(p).toContain("pages 1, 4");
    expect(p).toContain("donor report");
  });

  test("grades images through the vision role and cleans up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-"));
    const img = join(dir, "p.png");
    writeFileSync(img, "png");
    let calls = 0;
    const r = await designEval([img], { ask: async (role, _p, o) => { calls++; expect(role).toBe("vision"); expect(o.images.length).toBe(1); return { ok: true, model: "m", text: JSON.stringify({ grades: { ...all("A-"), texture: { grade: "C", evidence: "p1 chips" } }, fixes: ["drop the chips"], verdict: "SHIP" }) }; } });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ ok: true, verdict: "ITERATE", model_verdicts: ["SHIP"], fixes: ["drop the chips"] });
  });

  test("self-grading makes no call, and logins in addresses are refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-"));
    writeFileSync(join(dir, "p.png"), "png");
    writeFileSync(join(dir, "g.json"), JSON.stringify({ grades: all("B+") }));
    const r = await designEval([join(dir, "p.png")], { gradesFile: join(dir, "g.json"), keep: join(dir, "keep"), ask: async () => { throw new Error("no call"); } });
    expect(r).toMatchObject({ ok: true, model: "self", verdict: "SHIP" });
    expect(r.images_kept.startsWith(join(dir, "keep", "run-"))).toBe(true);
    const again = await designEval([join(dir, "p.png")], { gradesFile: join(dir, "g.json"), keep: join(dir, "keep") });
    expect(again.images_kept).not.toBe(r.images_kept);
    const pass = ["hun", "ter2"].join("");
    for (const bad of ["https://user:" + pass + "@example.com/page", "ftp://user:" + pass + "@example.com/x.png", "//user:" + pass + "@example.com/x"]) {
      const e = await designEval([bad], {}).catch((x) => x);
      expect(e.message).toMatch(/carries a login/);
      expect(e.message).not.toContain(pass);
    }
    await expect(designEval(["https://example.com/report.pdf"], { shoot: async () => ({ ok: true }) })).rejects.toThrow(/download the PDF/);
  });

  test("rasterizes a PDF with poppler and reports a missing install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-"));
    writeFileSync(join(dir, "d.pdf"), "%PDF");
    const run = async (file, args) => { if (file === "pdftoppm") { writeFileSync(args[args.length - 1] + "-1.png", "a"); writeFileSync(args[args.length - 1] + "-2.png", "bb"); return { code: 0 }; } return { code: 0, stdout: "Title\n" }; };
    const r = await designEval([join(dir, "d.pdf")], { run, gradesFile: (writeFileSync(join(dir, "g.json"), JSON.stringify({ grades: all("A") })), join(dir, "g.json")) });
    expect(r.pages_total).toBe(2);
    const calls = [];
    const long = async (file, args) => {
      calls.push([file, ...args]);
      if (file === "pdfinfo") return { code: 0, stdout: "Pages:          61\n" };
      if (file === "pdftoppm") writeFileSync(args[args.length - 1] + "-" + args[args.indexOf("-l") + 1] + ".png", "a");
      return { code: 0, stdout: "" };
    };
    const lr = await designEval([join(dir, "d.pdf")], { run: long, gradesFile: join(dir, "g.json") });
    expect(calls.filter((c) => c[0] === "pdftoppm").map((c) => c[c.indexOf("-l") + 1])).toEqual(["59", "61"]);
    expect(lr.pages_total).toBe(2);
    let asked = [];
    await designEval([join(dir, "d.pdf")], { run, ask: async (_r, _p, o) => { asked.push(o.retries); return { ok: true, model: "m", text: JSON.stringify({ grades: all("A"), fixes: [] }) }; } });
    expect(asked).toEqual([0]);
    await expect(designEval([join(dir, "d.pdf")], { run: async () => ({ code: "ENOENT" }) })).rejects.toThrow(/poppler/);
  });
});

describe("visual-design-eval follow-up fixes", () => {
  test("sends JPEG and WebP images with their own type, not as PNG", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
    expect(imageType(jpeg)).toBe("image/jpeg");
    expect(imageType(webp)).toBe("image/webp");
    expect(imageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(imageType(Buffer.from("GIF89a..."))).toBe("image/gif");
    const dir = mkdtempSync(join(tmpdir(), "vde-fix-"));
    writeFileSync(join(dir, "photo.png"), jpeg);
    const types = [];
    await designEval([join(dir, "photo.png")], { ask: async (_r, _p, o) => { types.push(...o.images.map((i) => i.mediaType)); return { ok: false, error: "stop" }; } });
    expect(types).toEqual(["image/jpeg"]);
    writeFileSync(join(dir, "notes.txt"), "not an image");
    let called = false;
    const r = await designEval([join(dir, "notes.txt")], { ask: async () => { called = true; return { ok: false }; } });
    expect(called).toBe(false);
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toContain("unsupported image type");
  });
});
