import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WEIGHTS, buildPrompt, evaluateImage, fileGates, imageInfo, score } from "../../../skills/screenshot-eval/scripts/score.mjs";

const png = (w, h) => { const b = Buffer.alloc(40); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const all = (n) => Object.fromEntries(Object.keys(WEIGHTS).map((k) => [k, n]));

const fine = (o = {}) => ({ has_data_claim: false, source_visible: false, key_content_survives_crop: true, smallest_label_readable_at_preview: true, content_cut_off: false, ...o });

describe("screenshot-eval", () => {
  test("weights add up to one", () => {
    expect(Math.round(Object.values(WEIGHTS).reduce((a, b) => a + b, 0) * 1000)).toBe(1000);
  });

  test("reads image sizes and applies file gates", () => {
    expect(imageInfo(png(1200, 675))).toEqual({ format: "png", width: 1200, height: 675 });
    expect(fileGates({ width: 800, height: 450 }, 1000).gates[0]).toStartWith("RESOLUTION");
    expect(fileGates({ width: 1200, height: 675 }, 1000)).toEqual({ gates: [], notes: [] });
    expect(fileGates({ width: 1200, height: 300 }, 6 * 1048576).notes.map((n) => n.split(":")[0])).toEqual(["WRONG_FORMAT", "BAD_ASPECT"]);
    expect(imageInfo(Buffer.from("not an image at all, really"))).toBeNull();
  });

  test("weighted score, caps and verdicts", () => {
    expect(score(all(9), fine())).toMatchObject({ overall: 9, verdict: "ship it", caps: [] });
    expect(score({ ...all(9), readability: 5 }, fine())).toMatchObject({ overall: 6 });
    expect(score(all(9), fine({ has_data_claim: true, source_visible: false })).overall).toBe(6);
    expect(score(all(9), fine({ key_content_survives_crop: false })).overall).toBe(5);
    const illegible = score(all(9), fine({ smallest_label_readable_at_preview: false }));
    expect(illegible.overall).toBe(4);
    expect(illegible.gates[0]).toStartWith("LEGIBILITY");
    expect(score({ ...all(9), framing: 0 }, fine()).ok).toBe(false);
    expect(score(all(9)).ok).toBe(false);
    expect(score(all(9), fine({ content_cut_off: "no" })).ok).toBe(false);
  });

  test("the prompt carries the goal and caption", () => {
    const p = buildPrompt({ goal: "signups doubled", caption: "We cut the price" });
    expect(p).toContain("signups doubled");
    expect(p).toContain("We cut the price");
  });

  test("uses the vision role, or the user's own scores without any call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "se-"));
    writeFileSync(join(dir, "a.png"), png(1200, 675));
    let role;
    const r = await evaluateImage(join(dir, "a.png"), { ask: async (rl, _p, o) => { role = rl; expect(o.images[0].mediaType).toBe("image/png"); return { ok: true, model: "m", text: "Here: " + JSON.stringify({ scores: all(8), checks: fine(), fixes: ["x"] }) }; } });
    expect(role).toBe("vision");
    expect(r).toMatchObject({ ok: true, overall: 8, reject: false, fixes: ["x"] });
    writeFileSync(join(dir, "s.json"), JSON.stringify({ scores: all(7), checks: fine({ content_cut_off: true }) }));
    const own = await evaluateImage(join(dir, "a.png"), { scoresFile: join(dir, "s.json"), ask: async () => { throw new Error("must not call"); } });
    expect(own).toMatchObject({ ok: true, model: "self", reject: true });
    const declined = await evaluateImage(join(dir, "a.png"), { ask: async () => ({ ok: false, refused: true, model: "m", reason: "no" }) });
    expect(declined).toMatchObject({ ok: false, error: "the model declined: no" });
    writeFileSync(join(dir, "small.png"), png(900, 500));
    const small = await evaluateImage(join(dir, "small.png"), { ask: async () => { throw new Error("must not call"); } });
    expect(small).toMatchObject({ ok: true, model: null, reject: true });
    expect(small.gates[0]).toStartWith("RESOLUTION");
  });
});

describe("screenshot-eval: a reject never reads as ship it", () => {
  test("a cut-off image scored 9 or more gets the reject verdict, not ship it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "se-"));
    writeFileSync(join(dir, "a.png"), png(1200, 675));
    writeFileSync(join(dir, "s.json"), JSON.stringify({ scores: all(10), checks: fine({ content_cut_off: true }) }));
    const r = await evaluateImage(join(dir, "a.png"), { scoresFile: join(dir, "s.json"), ask: async () => { throw new Error("must not call"); } });
    expect(r).toMatchObject({ ok: true, reject: true });
    expect(r.verdict).not.toBe("ship it");
    expect(r.verdict).toMatch(/^rejected/);
  });
});

describe("screenshot-eval edge cases", () => {
  test("parses JPEG with 0xFF fill bytes and standalone RST markers", () => {
    // SOI + fill 0xFFs + RST0 (0xD0) + fill 0xFFs + SOF0 (1200x675)
    const buf = Buffer.from([
      0xff, 0xd8,
      0xff, 0xff, 0xd0,
      0xff, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xa3, 0x04, 0xb0, 0x01, 0x01, 0x11, 0x00,
    ]);
    expect(imageInfo(buf)).toEqual({ format: "jpeg", width: 1200, height: 675 });
  });

  test("rejects non-numeric scores and extracts first balanced JSON object", () => {
    expect(score({ ...all(8), readability: [10] }, fine()).ok).toBe(false);
    expect(score({ ...all(8), readability: "9" }, fine()).ok).toBe(false);
    expect(score({ ...all(8), readability: true }, fine()).ok).toBe(false);
    expect(fileGates({ width: 1200, height: 675 }, 21 * 1048576).gates[0]).toStartWith("SIZE_LIMIT");
  });

  test("CLI arg parser rejects valueless --scores and unknown flags", async () => {
    const mod = await import("../../../skills/screenshot-eval/scripts/score.mjs");
    expect(mod.parseCliArgs(["chart.png", "--scores"]).error).toContain("--scores");
    expect(mod.parseCliArgs(["chart.png", "--bogus"]).error).toContain("--bogus");
    expect(mod.parseCliArgs(["chart.png", "--scores", "mine.json"])).toMatchObject({ image: "chart.png", scoresFile: "mine.json" });
    expect(mod.extractJsonObject('Here is the result: {"a":1} and trailing {not json}')).toEqual({ a: 1 });
  });
});

describe("screenshot-eval loop-2 hardening", () => {
  test("rejects blank --scores without uploading, guards non-object scores, rejects truncated PNG and bad fixes, parses brace prefaces", async () => {
    const mod = await import("../../../skills/screenshot-eval/scripts/score.mjs");
    const dir = mkdtempSync(join(tmpdir(), "se-l2-"));
    const validPng = (w, h) => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const chunk = (type, data) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const t = Buffer.from(type, "ascii");
        const crc = Buffer.alloc(4);
        return Buffer.concat([len, t, data, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8; ihdr[9] = 2;
      const idat = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
      return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
    };
    const headerOnlyPng = Buffer.alloc(40);
    headerOnlyPng.writeUInt32BE(0x89504e47, 0);
    headerOnlyPng.writeUInt32BE(0x0d0a1a0a, 4);
    headerOnlyPng.writeUInt32BE(13, 8);
    headerOnlyPng.write("IHDR", 12, "ascii");
    headerOnlyPng.writeUInt32BE(1200, 16);
    headerOnlyPng.writeUInt32BE(675, 20);
    writeFileSync(join(dir, "a.png"), validPng(1200, 675));
    writeFileSync(join(dir, "malformed.png"), png(1200, 675));
    writeFileSync(join(dir, "header-only.png"), headerOnlyPng);
    let called = false;
    const blank = await evaluateImage(join(dir, "a.png"), { scoresFile: "", ask: async () => { called = true; return { ok: true, text: "{}" }; } });
    expect(called).toBe(false);
    expect(blank.ok).toBe(false);
    writeFileSync(join(dir, "null.json"), "null");
    expect((await evaluateImage(join(dir, "a.png"), { scoresFile: join(dir, "null.json") })).ok).toBe(false);
    writeFileSync(join(dir, "badfix.json"), JSON.stringify({ scores: all(8), checks: fine(), fixes: [1, ""] }));
    expect((await evaluateImage(join(dir, "a.png"), { scoresFile: join(dir, "badfix.json") })).ok).toBe(false);
    // Truncated 24-byte buffer rejected
    const tiny = Buffer.alloc(24); tiny.writeUInt32BE(0x89504e47, 0); tiny.writeUInt32BE(1200, 16); tiny.writeUInt32BE(675, 20);
    expect(imageInfo(tiny)).toBeNull();
    // Brace preface before valid JSON
    expect(mod.extractJsonObject('Note {axis}: {"scores":{"a":1}}')).toEqual({ scores: { a: 1 } });
    expect(mod.parseCliArgs(["a.png", "--goal=--50% churn", "--model", "o-1"])).toMatchObject({ goal: "--50% churn", model: "o-1" });
    expect(mod.parseCliArgs(["a.png", "--scores", ""]).error).toContain("blank");
    // Loop-3: option-token guard and required fixes when overall < 9 without reject gate
    expect(mod.parseCliArgs(["a.png", "--goal", "--scores", "mine.json"]).error).toContain("option-like");
    writeFileSync(join(dir, "nofix.json"), JSON.stringify({ scores: all(8), checks: fine() }));
    expect((await evaluateImage(join(dir, "a.png"), { scoresFile: join(dir, "nofix.json") })).ok).toBe(false);
    writeFileSync(join(dir, "ship.json"), JSON.stringify({ scores: all(9), checks: fine() }));
    expect((await evaluateImage(join(dir, "a.png"), { scoresFile: join(dir, "ship.json") })).ok).toBe(true);
    // Review-fix: malformed or header-only PNG (missing IDAT/IEND) fails closed in local --scores mode too
    expect((await evaluateImage(join(dir, "malformed.png"), { scoresFile: join(dir, "ship.json") })).ok).toBe(false);
    expect((await evaluateImage(join(dir, "header-only.png"), { scoresFile: join(dir, "ship.json") })).ok).toBe(false);
  });
});
