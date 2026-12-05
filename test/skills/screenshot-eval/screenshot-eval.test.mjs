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
