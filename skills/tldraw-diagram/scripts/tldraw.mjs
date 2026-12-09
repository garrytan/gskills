#!/usr/bin/env node
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA = {"schemaVersion":2,"sequences":{"com.tldraw.store":5,"com.tldraw.asset":1,"com.tldraw.camera":1,"com.tldraw.document":2,"com.tldraw.instance":26,"com.tldraw.instance_page_state":5,"com.tldraw.page":1,"com.tldraw.instance_presence":6,"com.tldraw.pointer":1,"com.tldraw.shape":4,"com.tldraw.user":1,"com.tldraw.asset.image":6,"com.tldraw.asset.video":5,"com.tldraw.asset.bookmark":2,"com.tldraw.shape.arrow":8,"com.tldraw.shape.bookmark":4,"com.tldraw.shape.draw":5,"com.tldraw.shape.embed":4,"com.tldraw.shape.frame":1,"com.tldraw.shape.geo":14,"com.tldraw.shape.group":0,"com.tldraw.shape.highlight":4,"com.tldraw.shape.image":7,"com.tldraw.shape.line":5,"com.tldraw.shape.note":15,"com.tldraw.shape.text":4,"com.tldraw.shape.video":6,"com.tldraw.binding.arrow":1}};

export const GEOS = ["rectangle", "ellipse", "triangle", "diamond", "pentagon", "hexagon", "octagon", "star", "rhombus", "rhombus-2", "oval", "trapezoid", "arrow-right", "arrow-left", "arrow-up", "arrow-down", "x-box", "check-box", "cloud", "heart"];
export const COLORS = ["black", "grey", "light-violet", "violet", "blue", "light-blue", "yellow", "orange", "green", "light-green", "light-red", "red", "white"];
export const FILLS = ["none", "semi", "solid", "pattern", "fill"];
export const SIZES = ["s", "m", "l", "xl"];
export const DASHES = ["draw", "solid", "dashed", "dotted"];
export const HEADS = ["arrow", "triangle", "square", "dot", "pipe", "diamond", "inverted", "bar", "none"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SHAPES = 10000;

const ALLOWED_TOP = new Set(["pageName", "frames", "nodes", "edges", "texts", "notes"]);
const ALLOWED_FRAME = new Set(["id", "name", "x", "y", "w", "h", "color"]);
const ALLOWED_NODE = new Set(["id", "label", "x", "y", "w", "h", "geo", "color", "fill", "dash", "size", "parent"]);
const ALLOWED_EDGE = new Set(["from", "to", "label", "arrowheadStart", "arrowheadEnd", "color", "dash", "kind", "bend"]);
const ALLOWED_TEXT = new Set(["text", "x", "y", "w", "color", "size"]);
const ALLOWED_NOTE = new Set(["text", "x", "y", "color", "size"]);

const realTarget = (p) => {
  const a = resolve(p);
  try { return realpathSync(a); } catch {}
  try { return join(realpathSync(dirname(a)), basename(a)); } catch { return a; }
};
const sameFile = (a, b) => {
  if (realTarget(a) === realTarget(b)) return true;
  try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; }
};

// Increasing fractional-index keys: a1..a9, b00..b99, c000..c999, d0000..d9999, e00000..e99999 (all valid and lexicographically ordered).
export function indexKey(n) {
  if (!Number.isInteger(n) || n < 0) throw new Error("indexKey expects a non-negative integer");
  if (n < 9) return "a" + (n + 1);
  if (n < 109) return "b" + String(n - 9).padStart(2, "0");
  if (n < 1109) return "c" + String(n - 109).padStart(3, "0");
  if (n < 11109) return "d" + String(n - 1109).padStart(4, "0");
  if (n < 111109) return "e" + String(n - 11109).padStart(5, "0");
  throw new Error("shape index exceeds maximum supported count");
}

export function richText(text) {
  const s = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!s) return { type: "doc", content: [{ type: "paragraph" }] };
  return { type: "doc", content: s.split("\n").map((line) => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })) };
}

export function validateSpec(spec) {
  const errors = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return ["the spec must be a JSON object"];
  if (spec.pageName !== undefined && typeof spec.pageName !== "string") errors.push("pageName must be a string");
  for (const k of Object.keys(spec)) if (!ALLOWED_TOP.has(k)) errors.push("unknown top-level key " + JSON.stringify(k) + " (allowed: " + [...ALLOWED_TOP].join(", ") + ")");
  const num = (v) => typeof v === "number" && Number.isFinite(v);
  const one = (list, v, label, where) => { if (v !== undefined && !list.includes(v)) errors.push(where + ": " + label + " must be one of " + list.join(", ")); };
  const checkKeys = (obj, allowed, where) => {
    for (const k of Object.keys(obj)) if (!allowed.has(k)) errors.push(where + ": unknown key " + JSON.stringify(k));
  };
  const ids = new Set();
  for (const key of ["frames", "nodes", "edges", "texts", "notes"]) if (spec[key] !== undefined && !Array.isArray(spec[key])) errors.push(key + " must be a list");
  if (errors.length) return errors;
  const frames = spec.frames || [], nodes = spec.nodes || [], edges = spec.edges || [], texts = spec.texts || [], notes = spec.notes || [];
  const totalShapes = frames.length + nodes.length + edges.length + texts.length + notes.length;
  if (totalShapes === 0) errors.push("spec has no shapes (add at least one item under frames, nodes, texts, or notes)");
  if (totalShapes > MAX_SHAPES) errors.push("spec has " + totalShapes + " shapes, above the " + MAX_SHAPES + "-shape cap");
  for (const [key, list] of Object.entries({ frames, nodes, edges, texts, notes })) list.forEach((s, i) => { if (!s || typeof s !== "object" || Array.isArray(s)) errors.push(key + " " + i + ": must be an object"); });
  if (errors.length) return errors;
  for (const [kind, list, allowed] of [["frame", frames, ALLOWED_FRAME], ["node", nodes, ALLOWED_NODE]]) list.forEach((s, i) => {
    const where = kind + " " + (typeof s.id === "string" ? s.id : i);
    checkKeys(s, allowed, where);
    if (typeof s.id !== "string" || !ID.test(s.id)) errors.push(where + ": id must be a string of letters, digits, - or _");
    else if (ids.has(s.id)) errors.push(where + ": duplicate id");
    else ids.add(s.id);
    if (kind === "frame" && s.name !== undefined && typeof s.name !== "string") errors.push(where + ": name must be a string");
    if (kind === "node" && s.label !== undefined && typeof s.label !== "string") errors.push(where + ": label must be a string");
    for (const k of ["x", "y"]) if (s?.[k] !== undefined && !num(s[k])) errors.push(where + ": " + k + " must be a number");
    for (const k of ["w", "h"]) if (s?.[k] !== undefined && !(num(s[k]) && s[k] > 0)) errors.push(where + ": " + k + " must be a positive number");
    if (kind === "node") { one(GEOS, s.geo, "geo", where); one(FILLS, s.fill, "fill", where); one(DASHES, s.dash, "dash", where); one(SIZES, s.size, "size", where); }
    one(COLORS, s?.color, "color", where);
  });
  const frameMap = new Map(frames.map((f) => [f?.id, f]));
  const frameIds = new Set(frameMap.keys());
  nodes.forEach((s) => {
    if (s?.parent === undefined) return;
    if (!frameIds.has(s.parent)) {
      errors.push("node " + s.id + ": parent " + JSON.stringify(s.parent) + " is not a frame");
      return;
    }
    const pf = frameMap.get(s.parent);
    const fw = pf.w ?? 800, fh = pf.h ?? 600;
    const nx = s.x ?? 0, ny = s.y ?? 0, nw = s.w ?? 200, nh = s.h ?? 100;
    const labelLines = typeof s.label === "string" && s.label ? s.label.replace(/\r\n/g, "\n").split("\n").length : 1;
    const estH = Math.max(nh, labelLines * 24 + 24);
    if (num(fw) && num(fh) && num(nx) && num(ny) && num(nw) && num(nh)) {
      if (nx < 0 || ny < 0 || nx + nw > fw || ny + estH > fh) {
        errors.push("node " + s.id + ": overflows parent frame " + JSON.stringify(s.parent) + " (child [" + nx + "," + ny + ".." + (nx + nw) + "," + (ny + estH) + "] outside [0,0.." + fw + "," + fh + "])");
      }
    }
  });
  edges.forEach((e, i) => {
    const where = "edge " + i;
    checkKeys(e, ALLOWED_EDGE, where);
    for (const end of ["from", "to"]) if (!ids.has(e?.[end]) || frameIds.has(e?.[end])) errors.push(where + ": unknown node " + JSON.stringify(e?.[end]));
    if (e?.from && e?.to && e.from === e.to) errors.push(where + ": self-loop edge (from === to) is not supported");
    if (e?.label !== undefined && typeof e.label !== "string") errors.push(where + ": label must be a string");
    one(HEADS, e?.arrowheadStart, "arrowheadStart", where); one(HEADS, e?.arrowheadEnd, "arrowheadEnd", where);
    one(COLORS, e?.color, "color", where); one(DASHES, e?.dash, "dash", where);
    if (e?.kind !== undefined && !["arc", "elbow"].includes(e.kind)) errors.push(where + ": kind must be arc or elbow");
    if (e?.bend !== undefined && !num(e.bend)) errors.push(where + ": bend must be a number");
  });
  for (const [kind, list, allowed] of [["text", texts, ALLOWED_TEXT], ["note", notes, ALLOWED_NOTE]]) list.forEach((t, i) => {
    const where = kind + " " + i;
    checkKeys(t, allowed, where);
    if (typeof t?.text !== "string" || !t.text) errors.push(where + ": text is required");
    for (const k of ["x", "y"]) if (t?.[k] !== undefined && !num(t[k])) errors.push(where + ": " + k + " must be a number");
    if (kind === "text" && t.w !== undefined && !(num(t.w) && t.w > 0)) errors.push("text " + i + ": w must be a positive number");
    one(COLORS, t?.color, "color", where); one(SIZES, t?.size, "size", where);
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
    for (const [terminal, target] of [["start", e.from], ["end", e.to]]) {
      records.push({ id: "binding:edge-" + i + "-" + terminal, typeName: "binding", type: "arrow", fromId: id, toId: "shape:u-" + target, meta: {}, props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" } });
    }
  });
  (spec.texts || []).forEach((t, i) => records.push(base("shape:text-" + i, "text", t.x ?? 0, t.y ?? 0, page, indexKey(n++), { color: t.color ?? "black", size: t.size ?? "l", font: "draw", textAlign: "start", w: t.w ?? 400, richText: richText(t.text), scale: 1, autoSize: t.w === undefined })));
  (spec.notes || []).forEach((t, i) => records.push(base("shape:note-" + i, "note", t.x ?? 0, t.y ?? 0, page, indexKey(n++), { color: t.color ?? "yellow", labelColor: "black", size: t.size ?? "m", font: "draw", fontSizeAdjustment: 0, align: "middle", verticalAlign: "middle", growY: 0, url: "", richText: richText(t.text), scale: 1, textLastEditedBy: null })));
  const seen = new Set();
  for (const r of records) { if (seen.has(r.id)) throw new Error("internal error: duplicate record id " + r.id); seen.add(r.id); }
  return records;
}

export function generateTldr(spec) {
  return { tldrawFileFormatVersion: 1, schema: SCHEMA, records: buildRecords(spec) };
}

export function writeTldr(spec, outPath, { overwrite = false, specPath = null } = {}) {
  if (specPath && sameFile(specPath, outPath)) throw new Error("spec input and output .tldr path must not be the same file");
  if (!/\.tldr$/i.test(String(outPath))) throw new Error("the output file must end in .tldr");
  const absOut = resolve(outPath);
  if (!overwrite && existsSync(absOut)) throw new Error(outPath + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it");
  const payload = JSON.stringify(generateTldr(spec), null, 2);
  mkdirSync(dirname(absOut), { recursive: true });
  const tmp = absOut + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  try {
    writeFileSync(tmp, payload, { flag: "wx" });
    if (overwrite) {
      renameSync(tmp, absOut);
    } else {
      try {
        linkSync(tmp, absOut);
        unlinkSync(tmp);
      } catch (e) {
        if (e.code === "EEXIST") throw new Error(outPath + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it");
        if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS") {
          try { copyFileSync(tmp, absOut, constants.COPYFILE_EXCL); } catch (ce) {
            if (ce.code === "EEXIST") throw new Error(outPath + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it");
            throw ce;
          }
          unlinkSync(tmp);
        } else {
          throw e;
        }
      }
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return outPath;
}

export function parseCliArgs(argv) {
  let overwrite = false;
  const pos = [];
  for (const a of argv) {
    if (a === "--overwrite") overwrite = true;
    else if (a.startsWith("-")) throw new Error("unknown option " + a);
    else pos.push(a);
  }
  if (pos.length !== 2) throw new Error("usage: tldraw.mjs <spec.json> <out.tldr> [--overwrite]");
  if (!/\.tldr$/i.test(String(pos[1]))) throw new Error("the output file must end in .tldr");
  return { specPath: pos[0], outPath: pos[1], overwrite };
}

function main() {
  let parsed;
  try { parsed = parseCliArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (sameFile(parsed.specPath, parsed.outPath)) { console.error("spec input and output .tldr path must be different files"); process.exit(2); }
  let spec;
  try { spec = JSON.parse(readFileSync(parsed.specPath, "utf8")); } catch (e) { console.error("could not read the spec: " + e.message); process.exit(2); }
  try { console.log("wrote " + writeTldr(spec, parsed.outPath, { overwrite: parsed.overwrite })); } catch (e) { console.error(e.message); process.exit(1); }
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) main();
