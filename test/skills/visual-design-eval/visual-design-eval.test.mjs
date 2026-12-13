import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

describe("visual-design-eval edge cases", () => {
  test("render-only mode rasterizes and never calls askModel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-ro-"));
    writeFileSync(join(dir, "d.pdf"), "%PDF");
    const run = async (file, args) => {
      if (file === "pdfinfo") return { code: 0, stdout: "Pages: 80\n" };
      if (file === "pdftoppm") {
        const last = args[args.indexOf("-l") + 1];
        writeFileSync(args[args.length - 1] + "-" + last + ".png", "pngdata");
      }
      return { code: 0, stdout: "" };
    };
    let called = false;
    const r = await designEval([join(dir, "d.pdf")], {
      renderOnly: true,
      keep: join(dir, "kept"),
      run,
      ask: async () => { called = true; return { ok: false }; },
    });
    expect(called).toBe(false);
    expect(r.ok).toBe(true);
    expect(r.mode).toBe("render-only");
    expect(r.source_pages_total).toBe(80);
    expect(r.pages_selected_numbers).toEqual([59, 80]);
    expect(existsSync(r.images_kept)).toBe(true);
  });

  test("preserves true PDF page numbers in buildPrompt and passes noSandbox to shoot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-pn-"));
    writeFileSync(join(dir, "d.pdf"), "%PDF");
    const run = async (file, args) => {
      if (file === "pdfinfo") return { code: 0, stdout: "Pages: 100\n" };
      if (file === "pdftoppm") {
        const last = args[args.indexOf("-l") + 1];
        writeFileSync(args[args.length - 1] + "-" + last + ".png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      }
      return { code: 0, stdout: "" };
    };
    let seenPrompt = "";
    const r = await designEval([join(dir, "d.pdf")], {
      run,
      ask: async (_role, prompt) => {
        seenPrompt = prompt;
        return { ok: true, model: "m", text: 'Result: ' + JSON.stringify({ grades: all("A"), fixes: [] }) + ' trailing {ignored}' };
      },
    });
    expect(r.ok).toBe(true);
    expect(seenPrompt).toContain("pages 59, 100");
    expect(r.source_pages_total).toBe(100);
    expect(r.pages_judged_numbers).toEqual([59, 100]);

    writeFileSync(join(dir, "p.html"), "<h1>hi</h1>");
    let sawNoSandbox = false;
    await designEval([join(dir, "p.html")], {
      noSandbox: true,
      renderOnly: true,
      shoot: async (_input, out, opts) => { sawNoSandbox = Boolean(opts.noSandbox); writeFileSync(out, "x"); return { ok: true }; },
    });
    expect(sawNoSandbox).toBe(true);
  });

  test("CLI parser rejects valueless --grades and unknown flags", async () => {
    const mod = await import("../../../skills/visual-design-eval/scripts/design-eval.mjs");
    expect(mod.parseCliArgs(["a.pdf", "--grades"]).error).toContain("--grades");
    expect(mod.parseCliArgs(["a.pdf", "--unknown"]).error).toContain("--unknown");
    expect(mod.parseCliArgs(["a.pdf", "--render-only", "--no-sandbox", "--keep", "out"])).toMatchObject({
      inputs: ["a.pdf"], renderOnly: true, noSandbox: true, keep: "out",
    });
  });
});

describe("visual-design-eval loop-2 hardening", () => {
  test("selectPages spreads evenly across full range for both front-loaded and equal-size PDFs", () => {
    const frontLoaded = Array.from({ length: 40 }, (_, i) => (i >= 1 && i <= 3 ? 999 : 10));
    const picked = selectPages(frontLoaded, 8);
    expect(picked.length).toBe(8);
    expect(picked.some((p) => p >= 20 && p < 40)).toBe(true);
    const equal59 = Array.from({ length: 59 }, () => 100);
    const spread = selectPages(equal59, 8);
    expect(spread.length).toBe(8);
    expect(spread.some((p) => p >= 30 && p < 59)).toBe(true);
  });

  test("rejects blank --grades, refuses --no-sandbox on remote URLs, blocks unsupported .pptx and missing evidence, consumes render-only manifest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-l2-"));
    const img = join(dir, "p.png");
    writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    let called = false;
    const blank = await designEval([img], { gradesFile: "", ask: async () => { called = true; return { ok: true, text: "{}" }; } });
    expect(called).toBe(false);
    expect(blank.ok).toBe(false);
    await expect(designEval(["https://example.org"], { noSandbox: true, renderOnly: true })).rejects.toThrow(/--no-sandbox/);
    writeFileSync(join(dir, "deck.pptx"), "fake-pptx-bytes-over-12");
    expect((await designEval([join(dir, "deck.pptx")], { renderOnly: true })).ok).toBe(false);
    writeFileSync(join(dir, "fake.png"), "this is plain text disguised as a png file");
    expect((await designEval([join(dir, "fake.png")], { ask: async () => { called = true; return { ok: true }; } })).ok).toBe(false);
    expect(called).toBe(false);
    // Missing evidence must not return SHIP
    const bareGrades = Object.fromEntries(DIMENSIONS.map((d) => [d, "A"]));
    writeFileSync(join(dir, "bare.json"), JSON.stringify({ grades: bareGrades }));
    const inc = await designEval([img], { gradesFile: join(dir, "bare.json") });
    expect(inc.ok).toBe(false);
    expect(inc.verdict).toBe("INCOMPLETE");
    // Render-only writes manifest.json and --grades consumes kept dir with ZERO re-rendering!
    const ro = await designEval([img], { renderOnly: true, keep: join(dir, "kept") });
    expect(ro.ok).toBe(true);
    expect(existsSync(ro.manifest)).toBe(true);
    writeFileSync(join(dir, "good.json"), JSON.stringify({ grades: all("A"), fixes: ["p1: fine"] }));
    const fromDir = await designEval([ro.images_kept], {
      gradesFile: join(dir, "good.json"),
      run: async () => { throw new Error("must not re-run poppler"); },
      shoot: async () => { throw new Error("must not re-run browser"); },
    });
    expect(fromDir.ok).toBe(true);
    expect(fromDir.verdict).toBe("SHIP");
    // Loop-3: reject manifest traversal, empty manifest, non-string evidence, and cap >10 dir images to <=10
    const travDir = mkdtempSync(join(tmpdir(), "vde-trav-"));
    writeFileSync(join(travDir, "manifest.json"), JSON.stringify({ pages_selected: [img] }));
    await expect(designEval([travDir], { gradesFile: join(dir, "good.json") })).rejects.toThrow(/escapes/i);
    const emptyMan = mkdtempSync(join(tmpdir(), "vde-empty-"));
    writeFileSync(join(emptyMan, "manifest.json"), JSON.stringify({ pages_selected: [] }));
    await expect(designEval([emptyMan], { gradesFile: join(dir, "good.json") })).rejects.toThrow(/no selected page/i);
    const numEv = Object.fromEntries(DIMENSIONS.map((d) => [d, { grade: "A", evidence: 123 }]));
    writeFileSync(join(dir, "numev.json"), JSON.stringify({ grades: numEv }));
    expect((await designEval([img], { gradesFile: join(dir, "numev.json") })).ok).toBe(false);
    const bigDir = mkdtempSync(join(tmpdir(), "vde-big-"));
    for (let i = 0; i < 11; i++) writeFileSync(join(bigDir, "p" + String(i).padStart(2, "0") + ".png"), readFileSync(img));
    const capped = await designEval([bigDir], { gradesFile: join(dir, "good.json") });
    expect(capped.ok).toBe(true);
    expect(capped.pages_judged.length).toBeLessThanOrEqual(10);

    // Review-fix: self-contained render-only manifest without --keep, symlink loop guard, --no-sandbox remote HTML refusal, --render-only + --grades rejection
    const { symlinkSync, rmSync, mkdirSync } = await import("node:fs");
    const mod = await import("../../../skills/visual-design-eval/scripts/design-eval.mjs");
    expect(mod.parseCliArgs(["a.png", "--render-only", "--grades", "g.json"]).error).toContain("--render-only");
    const standalone = join(dir, "solo.png");
    writeFileSync(standalone, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const roSolo = await designEval([standalone], { renderOnly: true });
    expect(roSolo.ok).toBe(true);
    try {
      const gFile = join(dir, "solo-grades.json");
      writeFileSync(gFile, JSON.stringify({ grades: all("A"), fixes: [] }));
      const regraded = await designEval([roSolo.images_kept], { gradesFile: gFile });
      expect(regraded.ok).toBe(true);
      expect(regraded.verdict).toBe("SHIP");
    } finally {
      rmSync(roSolo.images_kept, { recursive: true, force: true });
    }
    const loopDir = join(dir, "loop-dir");
    mkdirSync(loopDir, { recursive: true });
    writeFileSync(join(loopDir, "p1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    symlinkSync(".", join(loopDir, "self-loop"));
    const loopRo = await designEval([loopDir], { renderOnly: true });
    expect(loopRo.ok).toBe(true);
    expect(loopRo.pages_total).toBe(1);
    rmSync(loopRo.images_kept, { recursive: true, force: true });
    const remoteHtml = join(dir, "remote-script.html");
    writeFileSync(remoteHtml, '<html><script src="https://evil.example/a.js"></script></html>');
    await expect(designEval([remoteHtml], { noSandbox: true, renderOnly: true, shoot: async () => { throw new Error("must not shoot"); } })).rejects.toThrow(/--no-sandbox/);
    // Pass 2 review-fix: local CSS dependency importing remote IP and --keep nested inside input directory are both rejected
    const cssDir = join(dir, "css-dep");
    mkdirSync(cssDir, { recursive: true });
    writeFileSync(join(cssDir, "style.css"), '@import "http://1572395042/a.css";');
    writeFileSync(join(cssDir, "index.html"), '<link rel="stylesheet" href="style.css"><h1>Hi</h1>');
    await expect(designEval([join(cssDir, "index.html")], { noSandbox: true, renderOnly: true, shoot: async () => { throw new Error("must not shoot"); } })).rejects.toThrow(/--no-sandbox/);
    await expect(designEval([loopDir], { keep: join(loopDir, "nested-keep"), renderOnly: true })).rejects.toThrow(/--keep/);
  });
});

describe("visual-design-eval unavailable images, incomplete evidence, rejection, and intact control", () => {
  const designEvalCli = fileURLToPath(new URL("../../../skills/visual-design-eval/scripts/design-eval.mjs", import.meta.url));
  const validPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64",
  );
  const evidenced = (grade, overrides = {}) => ({
    ...Object.fromEntries(DIMENSIONS.map((d) => [d, { grade, evidence: "p1: verified synthetic layout check" }])),
    ...overrides,
  });
  const rejectRecord = evidenced("A", {
    hierarchy: { grade: "F", evidence: "p1: summary section missing below intro" },
  });
  const floorShipRecord = {
    ...evidenced("C"),
    grid: { grade: "B-", evidence: "p1: modular grid aligned" },
    hierarchy: { grade: "B-", evidence: "p1: heading levels step cleanly" },
    texture: { grade: "B-", evidence: "p1: even type density" },
  };
  const writeJson = (dir, name, payload) => {
    const file = join(dir, name);
    writeFileSync(file, JSON.stringify(payload));
    return file;
  };

  test("returns INCOMPLETE without grading when no page images are available, and fails closed on missing or empty renders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-unavail-"));
    try {
      const rejectGrades = writeJson(dir, "reject-grades.json", {
        grades: rejectRecord,
        fixes: ["p1: restore summary section"],
      });
      const samplePdf = join(dir, "sample.pdf");
      writeFileSync(samplePdf, "%PDF-1.4\n");

      let askCalls = 0;
      const failIfCalled = async () => {
        askCalls++;
        return { ok: true, model: "mock-vision", text: JSON.stringify({ grades: rejectRecord, verdict: "REJECT" }) };
      };

      const emptyInputsSelf = await designEval([], { gradesFile: rejectGrades });
      expect(emptyInputsSelf).toEqual({
        ok: false,
        verdict: "INCOMPLETE",
        error: "no page images available to judge",
      });
      const emptyInputsAsk = await designEval([], { ask: failIfCalled });
      expect(emptyInputsAsk).toEqual({
        ok: false,
        verdict: "INCOMPLETE",
        error: "no page images available to judge",
      });

      const zeroPngRun = async (file) => (
        file === "pdfinfo" ? { code: 0, stdout: "Pages: 3\n" } : { code: 0, stdout: "" }
      );
      const zeroPdfSelf = await designEval([samplePdf], { run: zeroPngRun, gradesFile: rejectGrades });
      expect(zeroPdfSelf).toEqual({
        ok: false,
        verdict: "INCOMPLETE",
        error: "no page images available to judge",
      });
      const zeroPdfAsk = await designEval([samplePdf], { run: zeroPngRun, ask: failIfCalled });
      expect(zeroPdfAsk).toEqual({
        ok: false,
        verdict: "INCOMPLETE",
        error: "no page images available to judge",
      });

      await expect(designEval([join(dir, "missing-page.png")], { gradesFile: rejectGrades })).rejects.toThrow(/not found/);
      await expect(designEval([join(dir, "missing-page.png")], { ask: failIfCalled })).rejects.toThrow(/not found/);

      const partialDir = join(dir, "partial-manifest");
      mkdirSync(partialDir, { recursive: true });
      writeFileSync(join(partialDir, "p1.png"), validPng);
      const partialManifest = writeJson(partialDir, "manifest.json", {
        pages_selected: ["p1.png", "p2-unavailable.png"],
        pages_selected_numbers: [1, 2],
        source_pages_total: 2,
      });
      await expect(designEval([partialDir], { gradesFile: rejectGrades })).rejects.toThrow(/manifest image does not exist/);
      await expect(designEval([partialManifest], { ask: failIfCalled })).rejects.toThrow(/manifest image does not exist/);

      const badManifestDir = join(dir, "corrupt-manifest");
      mkdirSync(badManifestDir, { recursive: true });
      writeFileSync(join(badManifestDir, "p1.png"), validPng);
      writeFileSync(join(badManifestDir, "p2-corrupt.png"), "not valid image bytes at all");
      writeJson(badManifestDir, "manifest.json", {
        pages_selected: ["p1.png", "p2-corrupt.png"],
      });
      await expect(designEval([badManifestDir], { gradesFile: rejectGrades })).rejects.toThrow(/not a supported image/);

      const emptyDir = join(dir, "empty-dir");
      mkdirSync(emptyDir, { recursive: true });
      await expect(designEval([emptyDir], { gradesFile: rejectGrades })).rejects.toThrow(/contains no rendered page images/);

      await expect(designEval([samplePdf], {
        run: async (file) => (file === "pdfinfo" ? { code: 0, stdout: "Pages: 2\n" } : { code: 1, stdout: "" }),
        gradesFile: rejectGrades,
      })).rejects.toThrow(/pdftoppm could not read the PDF/);

      const longFailRun = async (file, args) => {
        if (file === "pdfinfo") return { code: 0, stdout: "Pages: 65\n" };
        if (file === "pdftoppm" && args.includes("-f")) return { code: 1, stdout: "" };
        if (file === "pdftoppm") writeFileSync(args[args.length - 1] + "-59.png", validPng);
        return { code: 0, stdout: "" };
      };
      await expect(designEval([samplePdf], { run: longFailRun, gradesFile: rejectGrades })).rejects.toThrow(/failed to render final page 65/);

      const longMissingLastRun = async (file, args) => {
        if (file === "pdfinfo") return { code: 0, stdout: "Pages: 65\n" };
        if (file === "pdftoppm" && !args.includes("-f")) writeFileSync(args[args.length - 1] + "-59.png", validPng);
        return { code: 0, stdout: "" };
      };
      await expect(designEval([samplePdf], { run: longMissingLastRun, gradesFile: rejectGrades })).rejects.toThrow(/did not write final page 65/);

      const pageHtml = join(dir, "page.html");
      writeFileSync(pageHtml, "<h1>Synthetic Page</h1>");
      await expect(designEval([pageHtml], {
        shoot: async () => ({ ok: false, error: "capture timeout" }),
        gradesFile: rejectGrades,
      })).rejects.toThrow(/could not capture the page: capture timeout/);
      await expect(designEval([pageHtml], {
        shoot: async (_input, out) => { writeFileSync(out, ""); return { ok: true }; },
        gradesFile: rejectGrades,
      })).rejects.toThrow(/did not load or is not allowed/);
      await expect(designEval([pageHtml], {
        shoot: async () => ({ ok: true }),
        gradesFile: rejectGrades,
      })).rejects.toThrow(/did not load or is not allowed/);

      expect(askCalls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("treats missing or whitespace-only located evidence as INCOMPLETE rather than REJECT or SHIP in supplied records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-incomp-"));
    try {
      const parsed = parseGrades({
        ...evidenced("F"),
        grid: { grade: "F" },
        hierarchy: { grade: "F", evidence: null },
        rhythm: { grade: "F", evidence: "" },
        craft: { grade: "A", evidence: "   \t\n " },
      });
      expect(parsed.ok).toBe(true);
      expect(parsed.missingEvidence).toEqual(["grid", "hierarchy", "rhythm", "craft"]);

      const imgPath = join(dir, "page-1.png");
      writeFileSync(imgPath, validPng);

      const blankRejectGrades = writeJson(dir, "blank-reject.json", {
        grades: evidenced("A", { hierarchy: { grade: "F", evidence: "" } }),
        fixes: ["p1: investigate heading"],
      });
      const selfBlankReject = await designEval([imgPath], { gradesFile: blankRejectGrades });
      expect(selfBlankReject).toMatchObject({
        ok: false,
        model: "self",
        verdict: "INCOMPLETE",
        missing_evidence: ["hierarchy"],
      });
      expect(selfBlankReject.error).toContain("missing located evidence for hierarchy");

      const wsRejectGrades = writeJson(dir, "ws-reject.json", {
        grades: evidenced("A", { rhythm: { grade: "F", evidence: "  \n\t " } }),
      });
      const selfWsReject = await designEval([imgPath], { gradesFile: wsRejectGrades });
      expect(selfWsReject).toMatchObject({
        ok: false,
        model: "self",
        verdict: "INCOMPLETE",
        missing_evidence: ["rhythm"],
      });

      const wsShipGrades = writeJson(dir, "ws-ship.json", {
        grades: evidenced("A", { craft: { grade: "A", evidence: "   " } }),
      });
      const selfWsShip = await designEval([imgPath], { gradesFile: wsShipGrades });
      expect(selfWsShip).toMatchObject({
        ok: false,
        model: "self",
        verdict: "INCOMPLETE",
        missing_evidence: ["craft"],
      });

      const askIncompleteReject = await designEval([imgPath], {
        ask: async () => ({
          ok: true,
          model: "mock-vision",
          text: JSON.stringify({
            grades: evidenced("A", { hierarchy: { grade: "F", evidence: "" } }),
            fixes: ["p1: check layout"],
            verdict: "REJECT",
          }),
        }),
      });
      expect(askIncompleteReject).toMatchObject({
        ok: false,
        model: "mock-vision",
        verdict: "INCOMPLETE",
        missing_evidence: ["hierarchy"],
      });
      expect(askIncompleteReject.error).toContain("missing located evidence for hierarchy");

      const askIncompleteShip = await designEval([imgPath], {
        ask: async () => ({
          ok: true,
          model: "mock-vision",
          text: JSON.stringify({
            grades: evidenced("A", { texture: { grade: "A", evidence: "   " } }),
            fixes: [],
            verdict: "SHIP",
          }),
        }),
      });
      expect(askIncompleteShip).toMatchObject({
        ok: false,
        model: "mock-vision",
        verdict: "INCOMPLETE",
        missing_evidence: ["texture"],
      });

      const tenDir = join(dir, "ten-pages");
      mkdirSync(tenDir, { recursive: true });
      for (let i = 1; i <= 10; i++) {
        writeFileSync(join(tenDir, "page-" + String(i).padStart(2, "0") + ".png"), validPng);
      }
      let batchCalls = 0;
      const multiBatchIncomplete = await designEval([tenDir], {
        ask: async () => {
          batchCalls++;
          if (batchCalls === 1) {
            return {
              ok: true,
              model: "mock-vision",
              text: JSON.stringify({
                grades: rejectRecord,
                fixes: ["p1: restore summary section"],
                verdict: "REJECT",
              }),
            };
          }
          return {
            ok: true,
            model: "mock-vision",
            text: JSON.stringify({
              grades: evidenced("A", { hierarchy: { grade: "A", evidence: "" } }),
              fixes: [],
              verdict: "SHIP",
            }),
          };
        },
      });
      expect(batchCalls).toBe(2);
      expect(multiBatchIncomplete).toMatchObject({
        ok: false,
        model: "mock-vision",
        verdict: "INCOMPLETE",
        missing_evidence: ["hierarchy"],
      });
      expect(multiBatchIncomplete.grades.hierarchy).toEqual({
        grade: "F",
        evidence: "p1: summary section missing below intro",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("distinguishes verified evidenced REJECT from an intact SHIP control on identical synthetic page images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-tri-"));
    try {
      const imgPath = join(dir, "page-1.png");
      writeFileSync(imgPath, validPng);

      const rejectGrades = writeJson(dir, "reject.json", {
        grades: rejectRecord,
        fixes: ["p1: restore summary section"],
      });
      const shipGrades = writeJson(dir, "ship.json", {
        grades: evidenced("A"),
        fixes: [],
      });
      const floorShipGrades = writeJson(dir, "floor-ship.json", {
        grades: floorShipRecord,
        fixes: [],
      });
      const iterateGrades = writeJson(dir, "iterate.json", {
        grades: evidenced("A", { grid: { grade: "C+", evidence: "p1: column gutters drift by 4pt" } }),
        fixes: ["p1: lock column gutters to the grid"],
      });

      expect(await designEval([imgPath], { gradesFile: rejectGrades })).toMatchObject({
        ok: true,
        model: "self",
        pages_total: 1,
        verdict: "REJECT",
        why: "an F on hierarchy",
      });
      expect(await designEval([imgPath], { gradesFile: shipGrades })).toMatchObject({
        ok: true,
        model: "self",
        pages_total: 1,
        verdict: "SHIP",
        why: "grid, hierarchy and texture at B- or better, nothing below C",
      });
      expect(await designEval([imgPath], { gradesFile: floorShipGrades })).toMatchObject({
        ok: true,
        model: "self",
        pages_total: 1,
        verdict: "SHIP",
      });
      expect(await designEval([imgPath], { gradesFile: iterateGrades })).toMatchObject({
        ok: true,
        model: "self",
        pages_total: 1,
        verdict: "ITERATE",
        why: "grid below the bar",
      });

      const askReject = await designEval([imgPath], {
        ask: async () => ({
          ok: true,
          model: "mock-vision",
          text: JSON.stringify({
            grades: rejectRecord,
            fixes: ["p1: restore summary section"],
            verdict: "SHIP",
          }),
        }),
      });
      expect(askReject).toMatchObject({
        ok: true,
        model: "mock-vision",
        verdict: "REJECT",
        why: "an F on hierarchy",
        model_verdicts: ["SHIP"],
      });

      const askShip = await designEval([imgPath], {
        ask: async () => ({
          ok: true,
          model: "mock-vision",
          text: JSON.stringify({
            grades: evidenced("A"),
            fixes: [],
            verdict: "REJECT",
          }),
        }),
      });
      expect(askShip).toMatchObject({
        ok: true,
        model: "mock-vision",
        verdict: "SHIP",
        model_verdicts: ["REJECT"],
      });

      const tenDir = join(dir, "ten-pages");
      mkdirSync(tenDir, { recursive: true });
      for (let i = 1; i <= 10; i++) {
        writeFileSync(join(tenDir, "page-" + String(i).padStart(2, "0") + ".png"), validPng);
      }
      let rejectCalls = 0;
      const multiBatchReject = await designEval([tenDir], {
        ask: async () => {
          rejectCalls++;
          const batchGrades = rejectCalls === 1
            ? evidenced("A")
            : evidenced("A", { craft: { grade: "F", evidence: "p8: table footer clipped off page edge" } });
          return {
            ok: true,
            model: "mock-vision",
            text: JSON.stringify({ grades: batchGrades, fixes: [], verdict: "SHIP" }),
          };
        },
      });
      expect(rejectCalls).toBe(2);
      expect(multiBatchReject).toMatchObject({
        ok: true,
        pages_total: 10,
        verdict: "REJECT",
        why: "an F on craft",
      });

      let shipCalls = 0;
      const multiBatchShip = await designEval([tenDir], {
        ask: async () => {
          shipCalls++;
          return {
            ok: true,
            model: "mock-vision",
            text: JSON.stringify({ grades: evidenced("A"), fixes: [], verdict: "SHIP" }),
          };
        },
      });
      expect(shipCalls).toBe(2);
      expect(multiBatchShip).toMatchObject({
        ok: true,
        pages_total: 10,
        verdict: "SHIP",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves distinct CLI exit codes and JSON verdicts for unavailable images, incomplete evidence, verified REJECT, and intact SHIP", () => {
    const dir = mkdtempSync(join(tmpdir(), "vde-cli-"));
    try {
      const imgPath = join(dir, "page-1.png");
      writeFileSync(imgPath, validPng);

      const shipGrades = writeJson(dir, "ship.json", {
        grades: evidenced("A"),
        fixes: [],
      });
      const rejectGrades = writeJson(dir, "reject.json", {
        grades: rejectRecord,
        fixes: ["p1: restore summary section"],
      });
      const incompleteRejectGrades = writeJson(dir, "incomplete-reject.json", {
        grades: evidenced("A", { hierarchy: { grade: "F", evidence: "   " } }),
        fixes: ["p1: check heading"],
      });

      const partialDir = join(dir, "partial-manifest");
      mkdirSync(partialDir, { recursive: true });
      writeFileSync(join(partialDir, "p1.png"), validPng);
      writeJson(partialDir, "manifest.json", {
        pages_selected: ["p1.png", "p2-unavailable.png"],
        pages_selected_numbers: [1, 2],
        source_pages_total: 2,
      });

      const emptyDir = join(dir, "empty-dir");
      mkdirSync(emptyDir, { recursive: true });

      const runCli = (args) => {
        const res = spawnSync(process.execPath, [designEvalCli, ...args], { encoding: "utf8" });
        expect(res.error).toBeUndefined();
        expect(res.stderr).toBe("");
        return { status: res.status, body: JSON.parse(res.stdout) };
      };

      const cliShip = runCli([imgPath, "--grades", shipGrades]);
      expect(cliShip.status).toBe(0);
      expect(cliShip.body).toMatchObject({ ok: true, model: "self", verdict: "SHIP" });

      const cliReject = runCli([imgPath, "--grades", rejectGrades]);
      expect(cliReject.status).toBe(3);
      expect(cliReject.body).toMatchObject({
        ok: true,
        model: "self",
        verdict: "REJECT",
        why: "an F on hierarchy",
      });

      const cliIncomplete = runCli([imgPath, "--grades", incompleteRejectGrades]);
      expect(cliIncomplete.status).toBe(1);
      expect(cliIncomplete.body).toMatchObject({
        ok: false,
        model: "self",
        verdict: "INCOMPLETE",
        missing_evidence: ["hierarchy"],
      });

      const cliMissingFile = runCli([join(dir, "missing.png"), "--grades", rejectGrades]);
      expect(cliMissingFile.status).toBe(1);
      expect(cliMissingFile.body.ok).toBe(false);
      expect(cliMissingFile.body.verdict).toBeUndefined();
      expect(cliMissingFile.body.error).toMatch(/not found/);

      const cliPartialManifest = runCli([partialDir, "--grades", rejectGrades]);
      expect(cliPartialManifest.status).toBe(1);
      expect(cliPartialManifest.body.ok).toBe(false);
      expect(cliPartialManifest.body.verdict).toBeUndefined();
      expect(cliPartialManifest.body.error).toMatch(/manifest image does not exist/);

      const cliEmptyDir = runCli([emptyDir, "--grades", rejectGrades]);
      expect(cliEmptyDir.status).toBe(1);
      expect(cliEmptyDir.body.ok).toBe(false);
      expect(cliEmptyDir.body.verdict).toBeUndefined();
      expect(cliEmptyDir.body.error).toMatch(/contains no rendered page images/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
