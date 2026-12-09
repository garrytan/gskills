import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRecords, generateTldr, indexKey, parseCliArgs, richText, validateSpec, writeTldr } from "../../../skills/tldraw-diagram/scripts/tldraw.mjs";

const SPEC = {
  pageName: "Demo",
  frames: [{ id: "f1", name: "Backend", x: 100, y: 50, w: 900, h: 500 }],
  nodes: [{ id: "api", label: "API\nserver", x: 50, y: 100, parent: "f1" }, { id: "web", label: "Web", x: -300, y: 120, geo: "ellipse" }],
  edges: [{ from: "web", to: "api", label: "calls" }],
  texts: [{ text: "Title", x: 0, y: -80, size: "xl" }],
  notes: [{ text: "todo", x: 950, y: 0 }],
};

describe("tldraw-diagram", () => {
  test("index keys are unique and increase", () => {
    const keys = Array.from({ length: 200 }, (_, i) => indexKey(i));
    expect(new Set(keys).size).toBe(200);
    expect([...keys].sort()).toEqual(keys);
    expect(keys[0]).toBe("a1");
  });

  test("rich text splits lines into paragraphs", () => {
    expect(richText("a\n\nb")).toEqual({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }, { type: "paragraph" }, { type: "paragraph", content: [{ type: "text", text: "b" }] }] });
  });

  test("names every problem in a bad spec", () => {
    const errors = validateSpec({ nodes: [{ id: "a", geo: "blob", color: "pink" }, { id: "a" }, { id: "b", parent: "nope" }], edges: [{ from: "a", to: "zzz", arrowheadEnd: "fish" }], texts: [{}] });
    expect(errors.join("\n")).toContain("geo must be one of");
    expect(errors.join("\n")).toContain("color must be one of");
    expect(errors.join("\n")).toContain("duplicate id");
    expect(errors.join("\n")).toContain("is not a frame");
    expect(errors.join("\n")).toContain('unknown node "zzz"');
    expect(errors.join("\n")).toContain("arrowheadEnd must be one of");
    expect(errors.join("\n")).toContain("text is required");
    expect(validateSpec([])).toEqual(["the spec must be a JSON object"]);
    expect(validateSpec({ nodes: [{ id: "bad id!" }] })[0]).toContain("id must be");
  });

  test("builds a page, frame-relative nodes, a bound arrow, text and a note", () => {
    const recs = buildRecords(SPEC);
    const byId = Object.fromEntries(recs.map((r) => [r.id, r]));
    expect(byId["page:page"].name).toBe("Demo");
    expect(byId["shape:u-api"].parentId).toBe("shape:u-f1");
    expect(byId["shape:u-web"].props.geo).toBe("ellipse");
    const arrow = byId["shape:edge-0"];
    expect(arrow.type).toBe("arrow");
    expect(arrow.x).toBe(-200);
    expect(arrow.props.end).toEqual({ x: 450, y: 30 });
    expect(byId["binding:edge-0-start"].toId).toBe("shape:u-web");
    expect(byId["binding:edge-0-end"]).toMatchObject({ toId: "shape:u-api", fromId: "shape:edge-0" });
    expect(recs.filter((r) => r.typeName === "shape").map((r) => r.index)).toEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);
    expect(byId["shape:note-0"].props.color).toBe("yellow");
  });

  test("a file carries the format version and schema, and writes atomically", () => {
    const f = generateTldr(SPEC);
    expect(f.tldrawFileFormatVersion).toBe(1);
    expect(f.schema.sequences["com.tldraw.shape.geo"]).toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), "tl-"));
    writeTldr(SPEC, join(dir, "x.tldr"));
    expect(readdirSync(dir)).toEqual(["x.tldr"]);
    expect(JSON.parse(readFileSync(join(dir, "x.tldr"), "utf8")).records.length).toBe(f.records.length);
    expect(() => writeTldr(SPEC, join(dir, "x.json"))).toThrow("must end in .tldr");
    expect(() => buildRecords({ edges: [{ from: "a", to: "b" }] })).toThrow("unknown node");
    expect(() => writeTldr(SPEC, join(dir, "x.tldr"))).toThrow("already exists");
    writeTldr({ ...SPEC, pageName: "Again" }, join(dir, "x.tldr"), { overwrite: true });
    expect(JSON.parse(readFileSync(join(dir, "x.tldr"), "utf8")).records[1].name).toBe("Again");
  });

  test("user ids can't collide with generated ids, and bad entries are reported, not thrown", () => {
    const recs = buildRecords({ nodes: [{ id: "edge-0" }, { id: "text-0" }], edges: [{ from: "edge-0", to: "text-0" }], texts: [{ text: "t" }] });
    expect(new Set(recs.map((r) => r.id)).size).toBe(recs.length);
    expect(recs.find((r) => r.id === "binding:edge-0-start").toId).toBe("shape:u-edge-0");
    expect(validateSpec({ nodes: [{ id: 7 }] })[0]).toContain("must be a string");
    expect(validateSpec({ nodes: [null] })[0]).toContain("must be an object");
    expect(validateSpec({ texts: [{ text: "t", w: -5 }] })[0]).toContain("w must be a positive number");
  });

  test("rejects non-string names/labels, out-of-frame children, bad CLI flags, and creates parent dirs", () => {
    expect(validateSpec({ pageName: 42 })[0]).toContain("pageName must be a string");
    expect(validateSpec({ frames: [{ id: "f1", name: { a: 1 } }] })[0]).toContain("name must be a string");
    expect(validateSpec({ nodes: [{ id: "n1", label: 123 }] })[0]).toContain("label must be a string");
    const overflow = validateSpec({ frames: [{ id: "f1", w: 300, h: 200 }], nodes: [{ id: "n1", parent: "f1", x: 150, y: 50, w: 200, h: 100 }] });
    expect(overflow[0]).toContain("overflows parent frame");
    const negChild = validateSpec({ frames: [{ id: "f1", w: 300, h: 200 }], nodes: [{ id: "n1", parent: "f1", x: -10, y: 0, w: 100, h: 50 }] });
    expect(negChild[0]).toContain("overflows parent frame");
    const dir = mkdtempSync(join(tmpdir(), "tl-nested-"));
    const nested = join(dir, "sub", "deep", "diagram.tldr");
    writeTldr(SPEC, nested);
    expect(JSON.parse(readFileSync(nested, "utf8")).tldrawFileFormatVersion).toBe(1);
    expect(() => parseCliArgs(["--unknown", "a.json", "b.tldr"])).toThrow("unknown option");
    expect(() => parseCliArgs(["a.json"])).toThrow("usage:");
    expect(parseCliArgs(["a.json", "b.tldr", "--overwrite"])).toEqual({ specPath: "a.json", outPath: "b.tldr", overwrite: true });
  });

  test("enforces strict key allowlists, non-empty specs, no self-loops, CRLF richText, high indexKey, and same-file guard", () => {
    const k1108 = indexKey(1108);
    const k1109 = indexKey(1109);
    const k2000 = indexKey(2000);
    expect(k1108 < k1109).toBe(true);
    expect(k1109 < k2000).toBe(true);
    expect(k1109.startsWith("d")).toBe(true);
    expect(richText("a\r\n\r\nb")).toEqual(richText("a\n\nb"));
    expect(validateSpec({}).join("\n")).toContain("at least one");
    expect(validateSpec({ tldrawFileFormatVersion: 1, records: [] }).join("\n")).toContain("unknown top-level key");
    expect(validateSpec({ nodes: [{ id: "a", width: 100, text: "oops" }] }).join("\n")).toContain("unknown key");
    expect(validateSpec({ nodes: [{ id: "a" }], edges: [{ from: "a", to: "a" }] }).join("\n")).toContain("self-loop");
    const dir = mkdtempSync(join(tmpdir(), "tl-same-"));
    const p = join(dir, "board.tldr");
    writeTldr(SPEC, p);
    expect(() => writeTldr(SPEC, p, { overwrite: true, specPath: p })).toThrow("same file");
  });
});
