import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { compare, decodePng, encodePng, parseArgs } from "../../../skills/pixel-match/scripts/compare.mjs";
import { measure, readBoxes, withProbe } from "../../../skills/pixel-match/scripts/measure.mjs";

function image(width, height, paint) {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (paint(x, y)) data.set([0, 0, 0, 255], (y * width + x) * 4);
  return { width, height, data };
}

describe("pixel-match", () => {
  test("reads back the PNGs it writes, and a filtered RGB PNG", () => {
    const img = image(5, 4, (x, y) => x === y);
    expect(decodePng(encodePng(img)).data.equals(img.data)).toBe(true);
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const chunk = (kind, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length, 0); h.write(kind, 4, "ascii"); return Buffer.concat([h, body, Buffer.alloc(4)]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
    const raw = Buffer.from([1, 10, 20, 30, 5, 5, 5, 2, 1, 1, 1, 0, 0, 0]);
    const png = decodePng(Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
    expect([...png.data]).toEqual([10, 20, 30, 255, 15, 25, 35, 255, 11, 21, 31, 255, 15, 25, 35, 255]);
    expect(() => decodePng(Buffer.from("not a png"))).toThrow(/not a PNG/);
  });

  test("checks the size first", () => {
    const r = compare(image(10, 10, () => false), image(12, 10, () => false));
    expect(r).toMatchObject({ dim_match: false, converged: false });
    expect(r.next).toContain("10x10 against 12x10");
  });

  test("points at the first region still off in reading order, not the worst one", () => {
    const ref = image(30, 30, (x, y) => (x < 10 && y < 10) || (x >= 20 && y >= 20));
    const ours = image(30, 30, (x, y) => (x < 10 && y < 9) || (x >= 20 && y >= 25));
    const r = compare(ref, ours, { grid: [3, 3], threshold: 1 });
    expect(r.dim_match).toBe(true);
    expect(r.next_region).toMatchObject({ index: 0, row: 0, col: 0, mismatch_pct: 10 });
    expect(r.worst_region).toMatchObject({ index: 8, mismatch_pct: 50 });
    expect(r.converged).toBe(false);
    const o = r.images.overlay.data;
    expect([...o.subarray(((9 * 30) + 2) * 4, ((9 * 30) + 2) * 4 + 3)]).toEqual([220, 40, 40]);
    expect(compare(ref, ref).converged).toBe(true);
  });

  test("takes its options with limits", () => {
    expect(parseArgs(["a.png", "b.png", "--grid", "4x2", "--threshold", "2"])).toMatchObject({ reference: "a.png", ours: "b.png", grid: [4, 2], threshold: 2 });
    expect(() => parseArgs(["a.png"])).toThrow(/reference PNG/);
    expect(() => parseArgs(["a.png", "b.png", "--grid", "40x2"])).toThrow(/--grid/);
  });

  test("measures boxes from a copy of the page and leaves no copy behind", async () => {
    expect(withProbe("<html><body><p>x</p></body></html>")).toMatch(/__pixel_match_boxes[\s\S]*<\/script><\/body><\/html>$/);
    expect(() => readBoxes("<html></html>")).toThrow(/did not report/);
    const dir = mkdtempSync(join(tmpdir(), "pm-"));
    writeFileSync(join(dir, "card.html"), "<html><body><b>Hi</b></body></html>");
    let opened = "";
    const render = async (path) => { opened = path; return { ok: true, html: '<script type="application/json" id="__pixel_match_boxes">{"viewport":[780,493],"boxes":[{"el":"b","text":"Hi","x":8,"y":8,"w":14,"h":18}]}</script>' }; };
    const r = await measure(join(dir, "card.html"), { render });
    expect(opened.startsWith(join(dir, ".pixel-match-"))).toBe(true);
    expect(r.boxes[0]).toMatchObject({ el: "b", text: "Hi", w: 14 });
    expect(readdirSync(dir)).toEqual(["card.html"]);
  });

  test("renders only a local page at a size you give", async () => {
    const { parseArgs } = await import("../../../skills/pixel-match/scripts/render.mjs");
    expect(parseArgs(["card.html", "r.png", "--width", "400", "--height", "200"])).toMatchObject({ page: "card.html", out: "r.png", width: 400, height: 200 });
    expect(() => parseArgs(["https://example.com/", "r.png", "--width", "400", "--height", "200"])).toThrow(/local HTML file/);
    expect(() => parseArgs(["card.html", "r.png", "--width", "400"])).toThrow(/--height/);
    expect(parseArgs(["card.html", "r.png", "--width", "400", "--height", "200", "--no-sandbox"]).noSandbox).toBe(true);
  });

  test("aligns pixel assignment with region rects on non-divisible sizes and handles dark-theme ink direction", () => {
    const mk = (w, h, fn) => { const data = Buffer.alloc(w * h * 4, 255); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(fn(x, y), (y * w + x) * 4); return { width: w, height: h, data }; };
    // 4px wide with 3 cols -> edges [0, 1, 2, 4]; x=1 must belong to col 1 whose rect starts at x=1
    const ref4 = mk(4, 3, (x) => (x === 1 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const our4 = mk(4, 3, () => [255, 255, 255, 255]);
    const r4 = compare(ref4, our4, { grid: [3, 1], threshold: 1 });
    expect(r4.regions[0].mismatch_pct).toBe(0);
    expect(r4.regions[1].rect.x).toBe(1);
    expect(r4.regions[1].mismatch_pct).toBe(100);
    // Dark background (#141414) with white ink only in reference -> painted red (220,40,40), not cyan
    const darkRef = mk(10, 10, (x, y) => (x === 5 && y === 5 ? [255, 255, 255, 255] : [20, 20, 20, 255]));
    const darkOurs = mk(10, 10, () => [20, 20, 20, 255]);
    const dr = compare(darkRef, darkOurs, { grid: [1, 1], threshold: 0 });
    expect(dr.theme).toBe("dark");
    const px = (5 * 10 + 5) * 4;
    expect([...dr.images.overlay.data.subarray(px, px + 3)]).toEqual([220, 40, 40]);
  });
});
