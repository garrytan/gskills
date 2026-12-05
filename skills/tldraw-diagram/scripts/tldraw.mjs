#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SCHEMA = {"schemaVersion":2,"sequences":{"com.tldraw.store":5,"com.tldraw.asset":1,"com.tldraw.camera":1,"com.tldraw.document":2,"com.tldraw.instance":26,"com.tldraw.instance_page_state":5,"com.tldraw.page":1,"com.tldraw.instance_presence":6,"com.tldraw.pointer":1,"com.tldraw.shape":4,"com.tldraw.user":1,"com.tldraw.asset.image":6,"com.tldraw.asset.video":5,"com.tldraw.asset.bookmark":2,"com.tldraw.shape.arrow":8,"com.tldraw.shape.bookmark":4,"com.tldraw.shape.draw":5,"com.tldraw.shape.embed":4,"com.tldraw.shape.frame":1,"com.tldraw.shape.geo":14,"com.tldraw.shape.group":0,"com.tldraw.shape.highlight":4,"com.tldraw.shape.image":7,"com.tldraw.shape.line":5,"com.tldraw.shape.note":15,"com.tldraw.shape.text":4,"com.tldraw.shape.video":6,"com.tldraw.binding.arrow":1}};

export const GEOS = ["rectangle", "ellipse", "triangle", "diamond", "pentagon", "hexagon", "octagon", "star", "rhombus", "rhombus-2", "oval", "trapezoid", "arrow-right", "arrow-left", "arrow-up", "arrow-down", "x-box", "check-box", "cloud", "heart"];
export const COLORS = ["black", "grey", "light-violet", "violet", "blue", "light-blue", "yellow", "orange", "green", "light-green", "light-red", "red", "white"];
export const FILLS = ["none", "semi", "solid", "pattern", "fill"];
export const SIZES = ["s", "m", "l", "xl"];
export const DASHES = ["draw", "solid", "dashed", "dotted"];
export const HEADS = ["arrow", "triangle", "square", "dot", "pipe", "diamond", "inverted", "bar", "none"];
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function indexKey(n) {
  if (n < 61) return "a" + DIGITS[n + 1];
  const m = n - 61;
  if (m >= 62 * 61) throw new Error("too many shapes for one canvas");
  return "b" + DIGITS[Math.floor(m / 61)] + DIGITS[(m % 61) + 1];
}

export function richText(text) {
  return { type: "doc", content: String(text ?? "").split("\n").map((t) => (t ? { type: "paragraph", content: [{ type: "text", text: t }] } : { type: "paragraph" })) };
}

export function validateSpec(spec) {
  const errors = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return ["the spec must be a JSON object"];
  const ids = new Set();
  const num = (v) => typeof v === "number" && Number.isFinite(v);
  const one = (list, v, label, where) => { if (v !== undefined && !list.includes(v)) errors.push(where + ": " + label + " must be one of " + list.join(", ")); };
  for (const key of ["frames", "nodes", "edges", "texts", "notes"]) if (spec[key] !== undefined && !Array.isArray(spec[key])) errors.push(key + " must be a list");
  if (errors.length) return errors;
  const frames = spec.frames || [], nodes = spec.nodes || [];
  for (const [key, list] of Object.entries({ frames, nodes, edges: spec.edges || [], texts: spec.texts || [], notes: spec.notes || [] })) list.forEach((s, i) => { if (!s || typeof s !== "object" || Array.isArray(s)) errors.push(key + " " + i + ": must be an object"); });
  if (errors.length) return errors;
  for (const [kind, list] of [["frame", frames], ["node", nodes]]) list.forEach((s, i) => {
    const where = kind + " " + (typeof s.id === "string" ? s.id : i);
    if (typeof s.id !== "string" || !ID.test(s.id)) errors.push(where + ": id must be a string of letters, digits, - or _");
    else if (ids.has(s.id)) errors.push(where + ": duplicate id");
    else ids.add(s.id);
    for (const k of ["x", "y"]) if (s?.[k] !== undefined && !num(s[k])) errors.push(where + ": " + k + " must be a number");
    for (const k of ["w", "h"]) if (s?.[k] !== undefined && !(num(s[k]) && s[k] > 0)) errors.push(where + ": " + k + " must be a positive number");
    if (kind === "node") { one(GEOS, s.geo, "geo", where); one(FILLS, s.fill, "fill", where); one(DASHES, s.dash, "dash", where); one(SIZES, s.size, "size", where); }
    one(COLORS, s?.color, "color", where);
  });
  const frameIds = new Set(frames.map((f) => f?.id));
  nodes.forEach((s) => { if (s?.parent !== undefined && !frameIds.has(s.parent)) errors.push("node " + s.id + ": parent " + JSON.stringify(s.parent) + " is not a frame"); });
  (spec.edges || []).forEach((e, i) => {
    const where = "edge " + i;
    for (const end of ["from", "to"]) if (!ids.has(e?.[end]) || frameIds.has(e?.[end])) errors.push(where + ": unknown node " + JSON.stringify(e?.[end]));
    one(HEADS, e?.arrowheadStart, "arrowheadStart", where); one(HEADS, e?.arrowheadEnd, "arrowheadEnd", where);
    one(COLORS, e?.color, "color", where); one(DASHES, e?.dash, "dash", where);
    if (e?.kind !== undefined && !["arc", "elbow"].includes(e.kind)) errors.push(where + ": kind must be arc or elbow");
    if (e?.bend !== undefined && !num(e.bend)) errors.push(where + ": bend must be a number");
  });
  for (const [kind, list] of [["text", spec.texts || []], ["note", spec.notes || []]]) list.forEach((t, i) => {
    if (typeof t?.text !== "string" || !t.text) errors.push(kind + " " + i + ": text is required");
    for (const k of ["x", "y"]) if (t?.[k] !== undefined && !num(t[k])) errors.push(kind + " " + i + ": " + k + " must be a number");
    if (kind === "text" && t.w !== undefined && !(num(t.w) && t.w > 0)) errors.push("text " + i + ": w must be a positive number");
    one(COLORS, t?.color, "color", kind + " " + i); one(SIZES, t?.size, "size", kind + " " + i);
  });
  return errors;
}

const base = (id, type, x, y, parentId, index, props) => ({ id, typeName: "shape", type, x, y, rotation: 0, isLocked: false, opacity: 1, meta: {}, parentId, index, props });

export function buildRecords(spec) {
  const errors = validateSpec(spec);
  if (errors.length) throw new Error(errors.join("\n"));
  const page = "page:page";
  const records = [
    { id: "document:document", typeName: "document", gridSize: 10, name: spec.pageName || "", meta: {} },
    { id: page, typeName: "page", name: spec.pageName || "Page 1", index: "a1", meta: {} },
  ];
  let n = 0;
  const frames = new Map((spec.frames || []).map((f) => [f.id, f]));
  for (const f of spec.frames || []) records.push(base("shape:u-" + f.id, "frame", f.x ?? 0, f.y ?? 0, page, indexKey(n++), { w: f.w ?? 800, h: f.h ?? 600, name: f.name ?? "", color: f.color ?? "black" }));
  const box = new Map();
  for (const s of spec.nodes || []) {
    const parent = s.parent ? frames.get(s.parent) : null;
    const x = s.x ?? 0, y = s.y ?? 0, w = s.w ?? 200, h = s.h ?? 100;
    box.set(s.id, { x: x + (parent ? parent.x ?? 0 : 0), y: y + (parent ? parent.y ?? 0 : 0), w, h });
    records.push(base("shape:u-" + s.id, "geo", x, y, parent ? "shape:u-" + s.parent : page, indexKey(n++), {
      geo: s.geo ?? "rectangle", dash: s.dash ?? "draw", url: "", w, h, growY: 0, scale: 1, flipX: false, flipY: false,
      labelColor: "black", color: s.color ?? "black", fill: s.fill ?? "semi", size: s.size ?? "m", font: "draw", align: "middle", verticalAlign: "middle", richText: richText(s.label),
    }));
  }
  (spec.edges || []).forEach((e, i) => {
    const a = box.get(e.from), b = box.get(e.to);
    const ax = a.x + a.w / 2, ay = a.y + a.h / 2, bx = b.x + b.w / 2, by = b.y + b.h / 2;
    const id = "shape:edge-" + i;
    records.push(base(id, "arrow", ax, ay, page, indexKey(n++), {
      kind: e.kind ?? "arc", labelColor: "black", color: e.color ?? "black", fill: "none", dash: e.dash ?? "draw", size: "m",
      arrowheadStart: e.arrowheadStart ?? "none", arrowheadEnd: e.arrowheadEnd ?? "arrow", font: "draw",
      start: { x: 0, y: 0 }, end: { x: bx - ax, y: by - ay }, bend: e.bend ?? 0, richText: richText(e.label), labelPosition: 0.5, scale: 1, elbowMidPoint: 0.5,
    }));
    for (const [terminal, target] of [["start", e.from], ["end", e.to]]) records.push({ id: "binding:edge-" + i + "-" + terminal, typeName: "binding", type: "arrow", fromId: id, toId: "shape:u-" + target, meta: {}, props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" } });
  });
  (spec.texts || []).forEach((t, i) => records.push(base("shape:text-" + i, "text", t.x ?? 0, t.y ?? 0, page, indexKey(n++), { color: t.color ?? "black", size: t.size ?? "m", font: "draw", textAlign: "start", w: t.w ?? 300, richText: richText(t.text), scale: 1, autoSize: t.w === undefined })));
  (spec.notes || []).forEach((t, i) => records.push(base("shape:note-" + i, "note", t.x ?? 0, t.y ?? 0, page, indexKey(n++), { color: t.color ?? "yellow", labelColor: "black", size: t.size ?? "m", font: "draw", fontSizeAdjustment: 0, align: "middle", verticalAlign: "middle", growY: 0, url: "", richText: richText(t.text), scale: 1, textLastEditedBy: null })));
  const seen = new Set();
  for (const r of records) { if (seen.has(r.id)) throw new Error("internal error: duplicate record id " + r.id); seen.add(r.id); }
  return records;
}

export function generateTldr(spec) {
  return { tldrawFileFormatVersion: 1, schema: SCHEMA, records: buildRecords(spec) };
}

export function writeTldr(spec, outPath, { overwrite = false } = {}) {
  if (!String(outPath).endsWith(".tldr")) throw new Error("the output file must end in .tldr");
  if (!overwrite && existsSync(outPath)) throw new Error(outPath + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it");
  const tmp = outPath + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(generateTldr(spec), null, 2));
  renameSync(tmp, outPath);
  return outPath;
}

function main() {
  const args = process.argv.slice(2);
  const [specPath, outPath] = args.filter((a) => a !== "--overwrite");
  if (!specPath || !outPath) { console.error("usage: tldraw.mjs <spec.json> <out.tldr> [--overwrite]"); process.exit(2); }
  let spec;
  try { spec = JSON.parse(readFileSync(specPath, "utf8")); } catch (e) { console.error("could not read the spec: " + e.message); process.exit(2); }
  try { console.log("wrote " + writeTldr(spec, outPath, { overwrite: args.includes("--overwrite") })); } catch (e) { console.error(e.message); process.exit(1); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
