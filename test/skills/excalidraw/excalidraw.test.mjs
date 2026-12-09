import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lint, loadScene, placeText, render, renderSvg, segHitsBox, textSize } from "../../../skills/excalidraw/scripts/render.mjs";

const box = (id, x, y, w, h, label, extra = {}) => [
  { id, type: "rectangle", x, y, width: w, height: h, boundElements: [{ type: "text", id: id + "-t" }], ...extra },
  { id: id + "-t", type: "text", x: 0, y: 0, text: label, fontSize: 16, fontFamily: 2, containerId: id },
];
const scene = (elements) => ({ type: "excalidraw", elements });

describe("excalidraw", () => {
  test("rejects files that are not scenes", () => {
    expect(() => loadScene("{")).toThrow(/not valid JSON/);
    expect(() => loadScene("{}")).toThrow(/no elements/);
    expect(loadScene(JSON.stringify(scene([{ id: "x", type: "text", text: "a", isDeleted: true }]))).elements).toEqual([]);
  });

  test("a clean diagram has no issues", () => {
    const s = scene([...box("a", 0, 0, 200, 80, "Web"), ...box("b", 400, 0, 200, 80, "API"), { id: "arr", type: "arrow", x: 200, y: 40, points: [[0, 0], [200, 0]], endArrowhead: "arrow" }]);
    expect(lint(s)).toEqual([]);
  });

  test("finds overflowing labels, overlaps and arrows through text", () => {
    const s = scene([
      ...box("a", 0, 0, 60, 30, "A much longer label than fits"),
      { id: "t1", type: "text", x: 300, y: 300, text: "Note one", fontSize: 20 },
      { id: "t2", type: "text", x: 310, y: 305, text: "Note two", fontSize: 20 },
      { id: "arr", type: "arrow", x: 280, y: 312, points: [[0, 0], [200, 0]] },
    ]);
    const p = lint(s);
    expect(p.some((i) => i.id === "a-t" && i.problem.startsWith('label "A much'))).toBe(true);
    expect(p.some((i) => i.id === "t1" && i.problem === "label overlaps label t2")).toBe(true);
    expect(p.some((i) => i.id === "arr" && i.problem.startsWith("arrow runs through label t1"))).toBe(true);
  });

  test("flags broken bindings and duplicate ids", () => {
    const s = scene([{ id: "r", type: "rectangle", x: 0, y: 0, width: 200, height: 100 }, { id: "t", type: "text", x: 0, y: 0, text: "hi", containerId: "r" }, { id: "u", type: "text", x: 500, y: 500, text: "x", containerId: "gone" }, { id: "u", type: "ellipse", x: 900, y: 900, width: 10, height: 10 }]);
    const p = lint(s).map((i) => i.problem);
    expect(p.some((m) => m.startsWith("duplicate id"))).toBe(true);
    expect(p.some((m) => m.includes("does not list its text"))).toBe(true);
    expect(p.some((m) => m.includes("missing element gone"))).toBe(true);
  });

  test("centres bound text in its container", () => {
    const [r, t] = box("a", 100, 100, 200, 100, "Hi");
    const at = placeText(t, new Map([[r.id, r], [t.id, t]]));
    expect(Math.round(at.x + at.width / 2)).toBe(200);
    expect(Math.round(at.y + at.height / 2)).toBe(150);
    expect(textSize({ text: "ab\ncdef", fontSize: 10, fontFamily: 2 }).lines.length).toBe(2);
  });

  test("renders every shape kind to SVG and escapes text", () => {
    const s = scene([...box("a", 0, 0, 200, 80, "A & <B>"), { id: "e", type: "ellipse", x: 300, y: 0, width: 100, height: 60, strokeStyle: "dashed" }, { id: "d", type: "diamond", x: 500, y: 0, width: 100, height: 60 }, { id: "l", type: "arrow", x: 0, y: 200, points: [[0, 0], [100, 0]], startArrowhead: "dot", endArrowhead: "triangle" }]);
    const { svg, width } = renderSvg(s);
    for (const tag of ["<rect", "<ellipse", "<polygon", "<polyline", "<circle", "stroke-dasharray"]) expect(svg).toContain(tag);
    expect(svg).toContain("A &amp; &lt;B&gt;");
    expect(width).toBe(680);
  });

  test("writes SVG and PNG, and reports a failed screenshot without a PNG", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ex-"));
    writeFileSync(join(dir, "d.excalidraw"), JSON.stringify(scene(box("a", 0, 0, 200, 80, "Web"))));
    const ok = await render(join(dir, "d.excalidraw"), join(dir, "d.png"), { shoot: async (_page, out) => { writeFileSync(out, "png"); return { ok: true }; } });
    expect(ok).toMatchObject({ ok: true, png: join(dir, "d.png"), issues: [] });
    expect(readFileSync(join(dir, "d.svg"), "utf8")).toStartWith("<svg");
    const bad = await render(join(dir, "d.excalidraw"), join(dir, "e.png"), { shoot: async () => ({ ok: false, error: "no browser" }) });
    expect(bad).toMatchObject({ png: null, pngError: "no browser" });
    expect(existsSync(join(dir, "e.png"))).toBe(false);
    const again = await render(join(dir, "d.excalidraw"), join(dir, "d.png"), { shoot: async () => ({ ok: false, error: "no browser" }) });
    expect(again.pngError).toContain("no longer matches");
  });

  test("scales an oversized preview and flags imported images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ex-"));
    writeFileSync(join(dir, "big.excalidraw"), JSON.stringify(scene([{ id: "r", type: "rectangle", x: 0, y: 0, width: 7920, height: 920 }, { id: "i", type: "image", x: 10, y: 10, width: 100, height: 100 }])));
    let size;
    const r = await render(join(dir, "big.excalidraw"), join(dir, "big.png"), { shoot: async (_p, out, o) => { size = o; writeFileSync(out, "png"); return { ok: true }; } });
    expect(size).toMatchObject({ width: 4000, height: 500 });
    expect(r.pngScale).toBe(0.5);
    expect(r.issues.some((i) => i.id === "i" && /placeholder/.test(i.problem))).toBe(true);
  });

  test("non-numeric scene fields cannot inject SVG attributes", () => {
    const s = loadScene(JSON.stringify({ elements: [{ id: "a", type: "rectangle", x: 0, y: 0, width: 10, height: 10, strokeWidth: "2\" onload=\"alert(1)" }, { id: "l", type: "line", x: 0, y: 0, points: [[0, 0], ["1\" onload=\"x", 2], [5, 5]] }] }));
    const { svg } = renderSvg(s);
    expect(svg).not.toContain("onload");
    expect(s.elements[1].points).toEqual([[0, 0], [5, 5]]);
  });

  test("finds a long connector crossing a short label between sample points", () => {
    expect(segHitsBox([0, 50], [1000, 50], { x1: 500, y1: 40, x2: 520, y2: 60 })).toBe(true);
    expect(segHitsBox([0, 0], [1000, 0], { x1: 500, y1: 40, x2: 520, y2: 60 })).toBe(false);
    expect(segHitsBox([0, 0], [0, 100], { x1: -5, y1: 40, x2: 5, y2: 60 })).toBe(true);
  });
});

describe("excalidraw follow-up fixes", () => {
  test("a position or size written as text fails with the element named", () => {
    expect(() => loadScene(JSON.stringify(scene([{ id: "a", type: "rectangle", x: 0, y: "5", width: 10, height: 10 }])))).toThrow('element "a": y must be a number, got "5"');
    expect(() => loadScene(JSON.stringify(scene([{ type: "rectangle", x: 0, y: 0, width: null, height: 10 }])))).toThrow("element #1: width must be a number");
    expect(() => loadScene(JSON.stringify(scene([{ id: "a", type: "rectangle", x: 0, y: "0\" onload=\"x", width: 10, height: 10 }])))).toThrow(/y must be a number/);
    expect(loadScene(JSON.stringify(scene([{ id: "b", type: "rectangle", x: 0, y: 0, width: 10, height: 10, angle: "x" }]))).elements[0].angle).toBeUndefined();
  });
});

describe("excalidraw validation and connector labels", () => {
  test("rejects missing required geometry, flags missing ids separately, and centers arrow labels", () => {
    expect(() => loadScene(JSON.stringify(scene([{ id: "r1", type: "rectangle", y: 0, width: 100, height: 50 }])))).toThrow(/x must be a number/);
    expect(() => loadScene(JSON.stringify(scene([{ id: "r2", type: "rectangle", x: 0, y: 0, width: 100 }])))).toThrow(/height must be a positive number/);
    const noIds = scene([
      { type: "arrow", x: 0, y: 0, points: [[0, 0], [100, 0]] },
      { type: "arrow", x: 0, y: 50, points: [[0, 0], [100, 0]] },
    ]);
    expect(lint(noIds).map((i) => i.problem)).toEqual(["element #1 is missing an id", "element #2 is missing an id"]);

    const labeledArrow = scene([
      { id: "a1", type: "arrow", x: 100, y: 100, points: [[0, 0], [200, 0]], boundElements: [{ type: "text", id: "t1" }] },
      { id: "t1", type: "text", x: 0, y: 0, text: "HTTP", fontSize: 16, fontFamily: 2, containerId: "a1" },
    ]);
    expect(lint(labeledArrow)).toEqual([]);
    const at = placeText(labeledArrow.elements[1], new Map(labeledArrow.elements.map((e) => [e.id, e])));
    expect(Math.round(at.x + at.width / 2)).toBe(200);
    expect(Math.round(at.y + at.height / 2)).toBe(100);
  });

  test("noClobber prevents overwriting existing output files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ex-nc-"));
    const src = join(dir, "d.excalidraw");
    writeFileSync(src, JSON.stringify(scene(box("a", 0, 0, 200, 80, "Web"))));
    writeFileSync(join(dir, "d.svg"), "EXISTING");
    await expect(render(src, join(dir, "d.png"), { png: false, noClobber: true })).rejects.toThrow(/already exists/);
    expect(readFileSync(join(dir, "d.svg"), "utf8")).toBe("EXISTING");
  });

  test("lint checks reverse boundElements references and widens textSize for CJK glyphs", () => {
    const dangling = scene([{ id: "b1", type: "rectangle", x: 0, y: 0, width: 200, height: 80, boundElements: [{ type: "text", id: "missing-t" }] }]);
    expect(lint(dangling).some((i) => i.problem.includes("missing text element"))).toBe(true);
    const ascii = textSize({ text: "abcd", fontSize: 20, fontFamily: 2 }).width;
    const cjk = textSize({ text: "架构设计", fontSize: 20, fontFamily: 2 }).width;
    expect(cjk).toBeGreaterThan(ascii * 1.5);
  });

  test("keeps bounds translation-invariant, validates connectors, strips url() paint, and falls back to SVG on thrown shooter error", async () => {
    const s0 = scene([{ id: "r", type: "rectangle", x: 0, y: 0, width: 200, height: 80 }]);
    const sFar = scene([{ id: "r", type: "rectangle", x: 1000000, y: 1000000, width: 200, height: 80 }]);
    expect(renderSvg(sFar).width).toBe(renderSvg(s0).width);
    expect(renderSvg(sFar).height).toBe(renderSvg(s0).height);
    const badArrow = scene([{ id: "a", type: "arrow", x: 0, y: 0, points: [] }]);
    expect(lint(badArrow).some((i) => i.problem.includes("at least 2"))).toBe(true);
    const evilPaint = scene([{ id: "r", type: "rectangle", x: 0, y: 0, width: 50, height: 50, strokeColor: "url(https://evil.example/x)", backgroundColor: "url(#g)" }]);
    const { svg } = renderSvg(evilPaint);
    expect(svg).not.toContain("evil.example");
    expect(svg).not.toContain("url(#g)");
    const dir = mkdtempSync(join(tmpdir(), "ex-throw-"));
    const src = join(dir, "t.excalidraw");
    writeFileSync(src, JSON.stringify(s0));
    const res = await render(src, join(dir, "t.png"), { shoot: async () => { throw new Error("EPERM loopback"); } });
    expect(res.png).toBeNull();
    expect(res.pngError).toContain("EPERM loopback");
    expect(existsSync(join(dir, "t.svg"))).toBe(true);
  });
});
