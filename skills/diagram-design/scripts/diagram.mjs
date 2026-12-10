#!/usr/bin/env node
// Builds an editorial diagram from a small JSON description: a flow, a graph,
// a layer stack, a timeline, a cycle or a comparison. The layout is computed
// here, so labels are wrapped and spaced before anything is drawn, and the
// result is run through svg-audit.mjs before it is written. Output is one
// self-contained .svg, or an .html page with the figure inline.
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { contrastRatio, estimateTextWidth, parseColor, toHex, wrapText } from "../../../lib/css-audit.mjs";
import { EXIT_CODES, SkillError, runCli, schemaError, writeFileAtomic } from "../../../lib/skill-cli.mjs";
import { auditFigureText, auditSvg, exitFor, formatAudit } from "./svg-audit.mjs";

const SKILL = "diagram-design";
const HERE = import.meta.dirname;
const USAGE = [
  "usage: diagram.mjs build <spec.json> <out.svg|out.html> [--force] [--allow-findings] [--json]",
  "       diagram.mjs types [--json]",
  "       diagram.mjs --selftest [--json]",
].join("\n");
export const TYPES = Object.freeze({
  flow: "Steps in order, left to right (or down). Fields: steps[{label, detail?, emphasis?}], direction?",
  graph: "Boxes and arrows with branches and loops. Fields: nodes[{id, label, detail?, emphasis?}], edges[{from, to, label?, dashed?}], direction?",
  layers: "A stack, top layer first. Fields: layers[{label, detail?, items?[], emphasis?}]",
  timeline: "Dated events in order. Fields: events[{when, label, detail?}], orientation? (horizontal or vertical)",
  cycle: "A loop of 3 to 8 stages. Fields: steps[{label, detail?}], center?",
  compare: "Two to four options side by side. Fields: columns[{title, points[]}], highlight? (column number from 0)",
});
const SERIF = '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, ui-serif, serif';
const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
const LIGHT = { paper: "#fbfaf7", surface: "#ffffff", ink: "#1b1a17", "ink-soft": "#57544c", rule: "#d8d4ca", line: "#6b675e", accent: "#b4381b", "accent-soft": "#f7e9e3" };
const DARK = { paper: "#161513", surface: "#201f1c", ink: "#f1eee7", "ink-soft": "#b9b4a8", rule: "#3b3934", line: "#a29d91", accent: "#ff9166", "accent-soft": "#3b2318" };
const SAFETY = 1.1;
const FONT = { kicker: [13, "sans", 600], title: [26, "serif", 600], label: [15.5, "sans", 600], detail: [13, "sans", 400], num: [13, "mono", 600], edge: [13, "sans", 500], caption: [13, "serif", 400], chip: [13, "sans", 500], head: [17, "sans", 600], point: [13, "sans", 400], dash: [13, "sans", 400] };

const esc = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n2 = (v) => String(Math.round(v * 100) / 100);
const mix = (a, b, t) => ({ r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t, a: 1 });

// Moves a colour toward black or white until it reads on every surface given.
function readable(hex, surfaces, toward) {
  let c = parseColor(hex);
  const target = parseColor(toward);
  for (let i = 0; i < 20 && surfaces.some((s) => contrastRatio(c, parseColor(s)) < 4.6); i++) c = mix(c, target, 0.12);
  return toHex(c);
}

export function palette(accent) {
  const light = { ...LIGHT }, dark = { ...DARK };
  if (accent) {
    const base = parseColor(accent);
    // The tint behind emphasised boxes: as strong as it can be while the
    // quieter text colour still reads on it.
    const tint = (p, t) => { for (; t > 0.02; t -= 0.02) { const c = mix(parseColor(p.paper), base, t); if (contrastRatio(parseColor(p["ink-soft"]), c) >= 5.2) return toHex(c); } return p.surface; };
    light["accent-soft"] = tint(LIGHT, 0.1);
    dark["accent-soft"] = tint(DARK, 0.22);
    light.accent = readable(accent, [LIGHT.paper, LIGHT.surface, light["accent-soft"]], "#000000");
    dark.accent = readable(accent, [DARK.paper, DARK.surface, dark["accent-soft"]], "#ffffff");
  }
  return { light, dark };
}

// ------------------------------------------------------------ validation

const bad = (pointer, expected, received, example) => schemaError({ skill: SKILL, pointer, expected, received: received === undefined ? "nothing" : typeof received === "string" ? JSON.stringify(received.slice(0, 40)) : Array.isArray(received) ? "a list of " + received.length : typeof received, example });
function str(v, pointer, max, { optional = false } = {}) {
  if (v === undefined || v === null || v === "") { if (optional) return ""; throw bad(pointer, "text of 1 to " + max + " characters", v); }
  if (typeof v !== "string" || v.trim().length > max) throw bad(pointer, "text of 1 to " + max + " characters", v);
  return v.replace(/\s+/g, " ").trim();
}
function list(v, pointer, min, max, what) {
  if (!Array.isArray(v) || v.length < min || v.length > max) throw bad(pointer, min + " to " + max + " " + what, v);
  return v;
}

export function validateSpec(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("/", "a JSON object", raw, '{"type": "flow", "title": "How an order ships", "steps": [{"label": "Order placed"}, {"label": "Packed"}]}');
  if (!Object.hasOwn(TYPES, raw.type)) throw bad("/type", "one of " + Object.keys(TYPES).join(", "), raw.type, '"flow"');
  const spec = { type: raw.type, title: str(raw.title, "/title", 90, { optional: true }), kicker: str(raw.kicker, "/kicker", 40, { optional: true }), caption: str(raw.caption, "/caption", 240, { optional: true }), alt: str(raw.alt, "/alt", 300, { optional: true }) };
  spec.theme = raw.theme ?? "auto";
  if (!["auto", "light", "dark"].includes(spec.theme)) throw bad("/theme", "auto, light or dark", raw.theme);
  spec.width = raw.width ?? 800;
  if (typeof spec.width !== "number" || spec.width < 360 || spec.width > 1600) throw bad("/width", "a number from 360 to 1600", raw.width);
  if (raw.accent !== undefined && (typeof raw.accent !== "string" || !/^#[0-9a-f]{6}$/i.test(raw.accent))) throw bad("/accent", "a colour as #rrggbb", raw.accent, '"#1f4fd8"');
  spec.accent = raw.accent;
  spec.direction = raw.direction ?? "auto";
  if (!["auto", "right", "down"].includes(spec.direction)) throw bad("/direction", "right or down", raw.direction);
  const item = (v, p, extra = {}) => { if (!v || typeof v !== "object") throw bad(p, "an object with a label", v, '{"label": "Packed"}'); return { label: str(v.label, p + "/label", 80), detail: str(v.detail, p + "/detail", 160, { optional: true }), emphasis: v.emphasis === true, ...extra }; };
  if (spec.type === "flow" || spec.type === "cycle") {
    const [min, max] = spec.type === "cycle" ? [3, 8] : [2, 12];
    spec.steps = list(raw.steps, "/steps", min, max, "steps").map((s, i) => item(typeof s === "string" ? { label: s } : s, "/steps/" + i));
    if (spec.type === "cycle") spec.center = str(raw.center, "/center", 60, { optional: true });
  } else if (spec.type === "graph") {
    const ids = new Set();
    spec.nodes = list(raw.nodes, "/nodes", 2, 24, "nodes").map((v, i) => {
      const id = str(v?.id, "/nodes/" + i + "/id", 40);
      if (ids.has(id)) throw bad("/nodes/" + i + "/id", "an id used once", id);
      ids.add(id);
      return item(v, "/nodes/" + i, { id });
    });
    spec.edges = list(raw.edges, "/edges", 1, 48, "edges").map((e, i) => {
      const from = str(e?.from, "/edges/" + i + "/from", 40), to = str(e?.to, "/edges/" + i + "/to", 40);
      if (!ids.has(from)) throw bad("/edges/" + i + "/from", "the id of a node", from);
      if (!ids.has(to)) throw bad("/edges/" + i + "/to", "the id of a node", to);
      if (from === to) throw bad("/edges/" + i, "an edge between two different nodes", from);
      return { from, to, label: str(e.label, "/edges/" + i + "/label", 32, { optional: true }), dashed: e.dashed === true };
    });
  } else if (spec.type === "layers") {
    spec.layers = list(raw.layers, "/layers", 2, 8, "layers").map((v, i) => item(v, "/layers/" + i, { items: v?.items === undefined ? [] : list(v.items, "/layers/" + i + "/items", 0, 10, "items").map((t, k) => str(t, "/layers/" + i + "/items/" + k, 40)) }));
  } else if (spec.type === "timeline") {
    spec.events = list(raw.events, "/events", 2, 12, "events").map((v, i) => item(v, "/events/" + i, { when: str(v?.when, "/events/" + i + "/when", 24) }));
    spec.orientation = raw.orientation ?? "auto";
    if (!["auto", "horizontal", "vertical"].includes(spec.orientation)) throw bad("/orientation", "auto, horizontal or vertical", raw.orientation);
  } else if (spec.type === "compare") {
    spec.columns = list(raw.columns, "/columns", 2, 4, "columns").map((v, i) => ({ title: str(v?.title, "/columns/" + i + "/title", 48), points: list(v?.points, "/columns/" + i + "/points", 1, 8, "points").map((t, k) => str(t, "/columns/" + i + "/points/" + k, 120)) }));
    spec.highlight = raw.highlight;
    if (spec.highlight !== undefined && !(Number.isInteger(spec.highlight) && spec.highlight >= 0 && spec.highlight < spec.columns.length)) throw bad("/highlight", "a column number from 0 to " + (spec.columns.length - 1), raw.highlight);
  }
  return spec;
}

// ---------------------------------------------------------------- drawing

function context(spec) {
  const k = Math.max(1, spec.width / 800);
  const pad = 40 * k;
  const size = (name) => FONT[name][0] * k;
  const width = (text, name) => estimateTextWidth(text, size(name), { family: FONT[name][1], weight: FONT[name][2], letterSpacing: name === "kicker" ? 1.2 * k : 0 }) * SAFETY;
  const wrap = (text, name, max) => (text ? wrapText(text, max / SAFETY, size(name), { family: FONT[name][1], weight: FONT[name][2], letterSpacing: name === "kicker" ? 1.2 * k : 0, breakLong: "hyphen" }) : []);
  const lh = (name) => size(name) * (name === "title" ? 1.2 : name === "label" || name === "head" ? 1.28 : 1.42);
  const out = [];
  const text = (name, x, y, s, anchor = "start") => out.push('<text class="t-' + name + '" x="' + n2(x) + '" y="' + n2(y) + '"' + (anchor === "start" ? "" : ' text-anchor="' + anchor + '"') + ">" + esc(s) + "</text>");
  // Draws wrapped lines from a top edge; returns the height used.
  const lines = (name, x, top, arr, anchor) => { arr.forEach((s, i) => text(name, x, top + size(name) * 0.82 + i * lh(name), s, anchor)); return arr.length ? (arr.length - 1) * lh(name) + size(name) * 1.1 : 0; };
  const blockH = (name, count) => (count ? (count - 1) * lh(name) + size(name) * 1.1 : 0);
  const rect = (cls, x, y, w, h, r = 3 * k) => out.push('<rect class="' + cls + '" x="' + n2(x) + '" y="' + n2(y) + '" width="' + n2(w) + '" height="' + n2(h) + '"' + (r ? ' rx="' + n2(r) + '"' : "") + "/>");
  const path = (cls, d, arrow = true) => out.push('<path class="' + cls + '" d="' + d + '"' + (arrow ? ' marker-end="url(#arrow)"' : "") + "/>");
  return { k, pad, W: spec.width, inner: spec.width - 2 * pad, size, width, wrap, lh, out, text, lines, blockH, rect, path };
}

// A box with a wrapped label and detail; measured first, drawn later.
function measureBox(c, item, maxW, { minW = 0, padX = 16, padY = 14, num = "" } = {}) {
  const px = padX * c.k, py = padY * c.k;
  const label = c.wrap(item.label, "label", maxW - 2 * px), detail = c.wrap(item.detail, "detail", maxW - 2 * px);
  const widest = Math.max(...label.map((l) => c.width(l, "label")), ...detail.map((l) => c.width(l, "detail")), num ? c.width(num, "num") : 0);
  const w = Math.min(maxW, Math.max(minW, widest + 2 * px));
  const h = py * 2 + (num ? c.size("num") * 1.7 : 0) + c.blockH("label", label.length) + (detail.length ? 5 * c.k + c.blockH("detail", detail.length) : 0);
  return { item, label, detail, w, h, px, py, num };
}

function drawBox(c, b, x, y, w, h, anchor = "middle") {
  c.rect(b.item.emphasis ? "node-em" : "node", x, y, w, h);
  const tx = anchor === "middle" ? x + w / 2 : x + b.px;
  let top = y + b.py;
  if (anchor === "middle") top = y + (h - (b.h - 2 * b.py)) / 2;
  if (b.num) { c.text("num", tx, top + c.size("num") * 0.82, b.num, anchor); top += c.size("num") * 1.7; }
  top += c.lines("label", tx, top, b.label, anchor);
  if (b.detail.length) c.lines("detail", tx, top + 5 * c.k, b.detail, anchor);
}

function drawFlow(spec, c, y0) {
  const k = c.k, gap = 44 * k, n = spec.steps.length;
  if (spec.direction === "down") {
    const w = Math.min(c.inner, 440 * k), x = c.pad + (c.inner - w) / 2;
    let y = y0;
    spec.steps.forEach((s, i) => {
      const b = measureBox(c, s, w, { minW: w, num: String(i + 1).padStart(2, "0") });
      if (i) c.path("edge", "M" + n2(x + w / 2) + " " + n2(y - 30 * k + 3 * k) + "V" + n2(y - 3 * k));
      drawBox(c, b, x, y, w, b.h, "start");
      y += b.h + 30 * k;
    });
    return y - 30 * k - y0;
  }
  const perRow = Math.max(1, Math.min(n, Math.floor((c.inner + gap) / (140 * k + gap))));
  const rows = Math.ceil(n / perRow), cols = Math.ceil(n / rows);
  const cardW = Math.min(232 * k, (c.inner - (cols - 1) * gap) / cols);
  const boxes = spec.steps.map((s, i) => measureBox(c, s, cardW, { minW: cardW, num: String(i + 1).padStart(2, "0") }));
  const h = Math.max(...boxes.map((b) => b.h)), rowGap = 52 * k;
  const rowW = cols * cardW + (cols - 1) * gap, x0 = c.pad + (c.inner - rowW) / 2;
  const at = (i) => ({ x: x0 + (i % cols) * (cardW + gap), y: y0 + Math.floor(i / cols) * (h + rowGap) });
  boxes.forEach((b, i) => {
    const p = at(i);
    if (i && i % cols) c.path("edge", "M" + n2(p.x - gap + 5 * k) + " " + n2(p.y + h / 2) + "H" + n2(p.x - 4 * k));
    else if (i) { const q = at(i - 1), mid = q.y + h + rowGap / 2; c.path("edge", "M" + n2(q.x + cardW / 2) + " " + n2(q.y + h + 4 * k) + "V" + n2(mid) + "H" + n2(p.x + cardW / 2) + "V" + n2(p.y - 4 * k)); }
    drawBox(c, b, p.x, p.y, cardW, h, "start");
  });
  return rows * h + (rows - 1) * rowGap;
}

function drawGraph(spec, c, y0) {
  const k = c.k;
  let down = spec.direction === "down";
  const ids = spec.nodes.map((n) => n.id), idx = new Map(ids.map((id, i) => [id, i]));
  const E = spec.edges.map((e, i) => ({ ...e, i, u: idx.get(e.from), v: idx.get(e.to) }));
  // Back edges (found depth-first) are drawn in an outer lane, not ranked.
  const state = new Array(ids.length).fill(0);
  const visit = (u) => { state[u] = 1; for (const e of E) if (e.u === u) { if (state[e.v] === 1) e.back = true; else if (!state[e.v]) visit(e.v); } state[u] = 2; };
  ids.forEach((_, i) => { if (!state[i]) visit(i); });
  const rank = new Array(ids.length).fill(0);
  for (let pass = 0; pass < ids.length; pass++) for (const e of E) if (!e.back && rank[e.v] < rank[e.u] + 1) rank[e.v] = rank[e.u] + 1;
  const ranks = Math.max(...rank) + 1;

  const tryLayout = (maxW) => {
    const boxes = spec.nodes.map((nd) => measureBox(c, nd, maxW, { minW: 104 * k }));
    const cols = Array.from({ length: ranks }, () => []);
    const slot = (i) => ({ i, box: boxes[i], w: boxes[i].w, h: boxes[i].h });
    const slots = ids.map((_, i) => slot(i));
    slots.forEach((s) => cols[rank[s.i]].push(s));
    // Long edges get a thin placeholder in each rank they cross.
    for (const e of E) {
      e.via = [];
      if (e.back) continue;
      for (let r = rank[e.u] + 1; r < rank[e.v]; r++) { const d = { dummy: true, w: down ? 16 * k : 0, h: down ? 0 : 16 * k, e }; cols[r].push(d); e.via.push(d); }
    }
    const chainOf = (e) => [slots[e.u], ...e.via, slots[e.v]];
    const links = E.filter((e) => !e.back).flatMap((e) => { const ch = chainOf(e); return ch.slice(1).map((b, j) => [ch[j], b]); });
    const order = (col) => col.forEach((s, j) => { s.pos = j; });
    cols.forEach(order);
    for (let sweep = 0; sweep < 6; sweep++) {
      const fwd = sweep % 2 === 0;
      for (let r = fwd ? 1 : ranks - 2; fwd ? r < ranks : r >= 0; r += fwd ? 1 : -1) {
        for (const s of cols[r]) { const nb = links.filter((l) => l[fwd ? 1 : 0] === s).map((l) => l[fwd ? 0 : 1].pos); s.bary = nb.length ? nb.reduce((a, b) => a + b, 0) / nb.length : s.pos; }
        cols[r].sort((a, b) => a.bary - b.bary || a.pos - b.pos);
        order(cols[r]);
      }
    }
    const main = (s) => (down ? s.h : s.w), cross = (s) => (down ? s.w : s.h);
    const crossGap = (down ? 28 : 20) * k;
    const labelGap = (r) => { const ls = E.filter((e) => !e.back && e.label && rank[e.u] === r); if (!ls.length) return 0; return down ? 58 * k : Math.max(...ls.map((e) => c.width(e.label, "edge"))) + 64 * k; };
    const mainStart = [];
    let cursor = 0;
    for (let r = 0; r < ranks; r++) { mainStart[r] = cursor; cursor += Math.max(...cols[r].map(main)) + Math.max((down ? 48 : 60) * k, labelGap(r)); }
    const mainTotal = cursor - Math.max((down ? 48 : 60) * k, labelGap(ranks - 1));
    cols.forEach((col, r) => {
      const extent = Math.max(...col.map(main));
      let at = 0;
      col.forEach((s) => { s.m = mainStart[r] + (extent - main(s)) / 2; s.c = at; at += cross(s) + crossGap; });
    });
    // Pull each rank toward the centres of what it connects to.
    const centre = (s) => s.c + cross(s) / 2;
    const align = (r, side) => {
      const want = cols[r].map((s) => { const nb = links.filter((l) => l[side] === s).map((l) => centre(l[1 - side])); return nb.length ? nb.reduce((a, b) => a + b, 0) / nb.length - cross(s) / 2 : s.c; });
      let prevEnd = null, drift = 0;
      cols[r].forEach((s, j) => { s.c = prevEnd === null ? want[j] : Math.max(want[j], prevEnd + crossGap); prevEnd = s.c + cross(s); drift += want[j] - s.c; });
      cols[r].forEach((s) => { s.c += drift / cols[r].length; });
    };
    for (let r = 1; r < ranks; r++) align(r, 1);
    for (let r = ranks - 2; r >= 0; r--) align(r, 0);
    for (let r = 1; r < ranks; r++) align(r, 1);
    const real = cols.flat();
    const minC = Math.min(...real.map((s) => s.c));
    real.forEach((s) => { s.c -= minC; });
    const crossTotal = Math.max(...real.map((s) => s.c + cross(s)));
    return { slots, cols, mainTotal, crossTotal, main, cross, chainOf };
  };

  let L;
  const fit = () => { for (const w of [208, 184, 160, 136]) { L = tryLayout(w * k); if ((down ? L.crossTotal : L.mainTotal) <= c.inner) return true; } return false; };
  // With no direction given, take the one that overflows the width least.
  const over = () => (down ? L.crossTotal : L.mainTotal) / c.inner;
  if (!fit() && spec.direction === "auto") { const right = over(); down = true; if (!fit() && over() > right) { down = false; fit(); } }
  const backs = E.filter((e) => e.back);
  const lane = 26 * k;
  const laneLabelW = down ? Math.max(0, ...backs.map((e) => (e.label ? c.width(e.label, "edge") + 10 * k : 0))) : 0;
  const bodyW = (down ? L.crossTotal + (backs.length ? backs.length * lane + 8 * k + laneLabelW : 0) : L.mainTotal);
  const bodyH = (down ? L.mainTotal : L.crossTotal + (backs.length ? backs.length * lane + 10 * k : 0));
  c.needW = Math.max(c.W, bodyW + 2 * c.pad);
  const ox = (c.needW - bodyW) / 2, oy = y0;
  const X = (s) => ox + (down ? s.c : s.m), Y = (s) => oy + (down ? s.m : s.c);
  const geo = (s) => ({ x: X(s), y: Y(s), w: s.w, h: s.h, cx: X(s) + s.w / 2, cy: Y(s) + s.h / 2 });

  // Ports spread along the side so arrows do not pile onto one point.
  const ports = new Map();
  const spread = (s, side, e, sortKey) => { const key = s.i + side; if (!ports.has(key)) ports.set(key, []); ports.get(key).push({ e, sortKey }); };
  for (const e of E) if (!e.back) { const ch = L.chainOf(e); spread(ch[0], "out", e, ch[1].c); spread(ch[ch.length - 1], "in", e, ch[ch.length - 2].c); }
  const port = (s, side, e) => {
    const arr = ports.get(s.i + side).sort((a, b) => a.sortKey - b.sortKey);
    const g = geo(s), len = (down ? g.w : g.h) - 20 * k, step = Math.min(14 * k, arr.length > 1 ? len / (arr.length - 1) : 0);
    const off = (arr.findIndex((p) => p.e === e) - (arr.length - 1) / 2) * step;
    return down ? [g.cx + off, side === "out" ? g.y + g.h : g.y] : [side === "out" ? g.x + g.w : g.x, g.cy + off];
  };
  const placed = [], labels = [];
  const nodeBoxes = L.slots.map((s) => { const g = geo(s); return { x1: g.x, y1: g.y, x2: g.x + g.w, y2: g.y + g.h }; });
  const hits = (b) => [...nodeBoxes, ...placed].some((o) => b.x1 < o.x2 + 2 && b.x2 > o.x1 - 2 && b.y1 < o.y2 + 2 && b.y2 > o.y1 - 2);
  const cubic = (p, q, t) => { const d = down ? [0, (q[1] - p[1]) / 2] : [(q[0] - p[0]) / 2, 0], a = [p[0] + d[0], p[1] + d[1]], b = [q[0] - d[0], q[1] - d[1]], u = 1 - t; return [u * u * u * p[0] + 3 * u * u * t * a[0] + 3 * u * t * t * b[0] + t * t * t * q[0], u * u * u * p[1] + 3 * u * u * t * a[1] + 3 * u * t * t * b[1] + t * t * t * q[1]]; };
  for (const e of E) {
    const cls = "edge" + (e.dashed ? " edge-dashed" : "");
    if (e.back) continue;
    const ch = L.chainOf(e);
    const pts = [port(ch[0], "out", e), ...e.via.map((d) => { const g = geo(d); return [g.cx, g.cy]; }), port(ch[ch.length - 1], "in", e)];
    const end = pts[pts.length - 1];
    pts[pts.length - 1] = down ? [end[0], end[1] - 2 * k] : [end[0] - 2 * k, end[1]];
    let d = "M" + n2(pts[0][0]) + " " + n2(pts[0][1]);
    for (let j = 1; j < pts.length; j++) { const p = pts[j - 1], q = pts[j], h = down ? [0, (q[1] - p[1]) / 2] : [(q[0] - p[0]) / 2, 0]; d += "C" + n2(p[0] + h[0]) + " " + n2(p[1] + h[1]) + " " + n2(q[0] - h[0]) + " " + n2(q[1] - h[1]) + " " + n2(q[0]) + " " + n2(q[1]); }
    c.path(cls, d);
    if (e.label) {
      const w = c.width(e.label, "edge") + 12 * k, h = 20 * k;
      let box;
      for (const t of [0.5, 0.36, 0.64, 0.26, 0.74]) { const [mx, my] = cubic(pts[0], pts[1], t); box = { x1: mx - w / 2, y1: my - h / 2, x2: mx + w / 2, y2: my + h / 2 }; if (!hits(box)) break; }
      placed.push(box);
      labels.push({ box, text: e.label });
    }
  }
  backs.forEach((e, j) => {
    const a = geo(L.slots[e.u]), b = geo(L.slots[e.v]), r = 8 * k, cls = "edge" + (e.dashed ? " edge-dashed" : "");
    if (down) {
      const lx = ox + L.crossTotal + 8 * k + (j + 1) * lane - lane / 2;
      c.path(cls, "M" + n2(a.x + a.w) + " " + n2(a.cy) + "H" + n2(lx - r) + "Q" + n2(lx) + " " + n2(a.cy) + " " + n2(lx) + " " + n2(a.cy + (b.cy < a.cy ? -r : r)) + "V" + n2(b.cy + (b.cy < a.cy ? r : -r)) + "Q" + n2(lx) + " " + n2(b.cy) + " " + n2(lx - r) + " " + n2(b.cy) + "H" + n2(b.x + b.w + 2 * k));
      if (e.label) c.text("edge", lx + 7 * k, (a.cy + b.cy) / 2 + c.size("edge") * 0.35, e.label);
    } else {
      const ly = oy + L.crossTotal + 10 * k + (j + 1) * lane - 6 * k, ax = a.cx + 12 * k, bx = b.cx - 12 * k, dir = bx < ax ? -1 : 1;
      c.path(cls, "M" + n2(ax) + " " + n2(a.y + a.h) + "V" + n2(ly - r) + "Q" + n2(ax) + " " + n2(ly) + " " + n2(ax + dir * r) + " " + n2(ly) + "H" + n2(bx - dir * r) + "Q" + n2(bx) + " " + n2(ly) + " " + n2(bx) + " " + n2(ly - r) + "V" + n2(b.y + b.h + 2 * k));
      if (e.label) c.text("edge", (ax + bx) / 2, ly - 6 * k, e.label, "middle");
    }
  });
  L.slots.forEach((s) => { const g = geo(s); drawBox(c, s.box, g.x, g.y, g.w, g.h); });
  for (const l of labels) { c.rect("halo", l.box.x1, l.box.y1, l.box.x2 - l.box.x1, l.box.y2 - l.box.y1, 0); c.text("edge", (l.box.x1 + l.box.x2) / 2, (l.box.y1 + l.box.y2) / 2 + c.size("edge") * 0.35, l.text, "middle"); }
  return bodyH;
}

function drawLayers(spec, c, y0) {
  const k = c.k, py = 16 * k, gap = 8 * k, padX = 18 * k, chipGap = 8 * k;
  // On a narrow figure the items go under the label instead of beside it.
  const stacked = c.inner < 520 * k;
  const leftW = Math.min(230 * k, c.inner * 0.36);
  let y = y0;
  for (const layer of spec.layers) {
    const beside = layer.items.length > 0 && !stacked;
    const textW = beside ? leftW - 34 * k : c.inner - 2 * padX;
    const label = c.wrap(layer.label, "label", textW), detail = c.wrap(layer.detail, "detail", textW);
    const leftH = c.blockH("label", label.length) + (detail.length ? 4 * k + c.blockH("detail", detail.length) : 0);
    const areaX = beside ? c.pad + leftW : c.pad + padX, areaW = beside ? c.inner - leftW - padX : c.inner - 2 * padX;
    const chips = [];
    let cx = 0, rowTop = 0, rowH = 0;
    for (const t of layer.items) {
      const ls = c.wrap(t, "chip", areaW - 24 * k);
      const w = Math.max(...ls.map((l) => c.width(l, "chip"))) + 24 * k, h = Math.max(30 * k, c.blockH("chip", ls.length) + 14 * k);
      if (cx && cx + w > areaW) { cx = 0; rowTop += rowH + chipGap; rowH = 0; }
      chips.push({ ls, x: cx, y: rowTop, w, h });
      cx += w + chipGap;
      rowH = Math.max(rowH, h);
    }
    const chipsH = chips.length ? rowTop + rowH : 0;
    const h = (beside ? Math.max(leftH, chipsH) : leftH + (chipsH ? 12 * k + chipsH : 0)) + 2 * py;
    c.rect(layer.emphasis ? "node-em" : "band", c.pad, y, c.inner, h);
    let top = beside ? y + (h - leftH) / 2 : y + py;
    top += c.lines("label", c.pad + padX, top, label);
    if (detail.length) c.lines("detail", c.pad + padX, top + 4 * k, detail);
    const cy0 = beside ? y + (h - chipsH) / 2 : y + py + leftH + 12 * k;
    for (const ch of chips) {
      c.rect("chip", areaX + ch.x, cy0 + ch.y, ch.w, ch.h, 15 * k);
      const first = cy0 + ch.y + (ch.h - c.blockH("chip", ch.ls.length)) / 2 + c.size("chip") * 0.9;
      ch.ls.forEach((l, n) => c.text("chip", areaX + ch.x + ch.w / 2, first + n * c.lh("chip"), l, "middle"));
    }
    y += h + gap;
  }
  return y - gap - y0;
}

function drawTimeline(spec, c, y0) {
  const k = c.k, n = spec.events.length, colW = c.inner / n, textW = colW - 18 * k;
  const vertical = spec.orientation === "vertical" || (spec.orientation === "auto" && (colW < 128 * k || spec.events.some((e) => c.width(e.when, "num") > textW)));
  if (vertical) {
    const whenW = Math.min(c.inner * 0.32, Math.max(...spec.events.map((e) => c.width(e.when, "num")))), ax = c.pad + whenW + 22 * k, tx = ax + 22 * k, tw = c.pad + c.inner - tx;
    let y = y0 + 4 * k;
    const dots = [];
    for (const e of spec.events) {
      const when = c.wrap(e.when, "num", whenW), label = c.wrap(e.label, "label", tw), detail = c.wrap(e.detail, "detail", tw);
      const whenH = c.lines("num", ax - 22 * k, y + (c.size("label") - c.size("num")) * 0.82, when, "end");
      dots.push(y + c.size("label") * 0.55);
      let top = y + c.lines("label", tx, y, label);
      if (detail.length) top += 3 * k + c.lines("detail", tx, top + 3 * k, detail);
      y = Math.max(top, y + whenH) + 22 * k;
    }
    c.out.push('<line class="axis" x1="' + n2(ax) + '" y1="' + n2(dots[0]) + '" x2="' + n2(ax) + '" y2="' + n2(dots[dots.length - 1]) + '"/>');
    for (const d of dots) c.out.push('<circle class="dot" cx="' + n2(ax) + '" cy="' + n2(d) + '" r="' + n2(5 * k) + '"/>');
    return y - 22 * k - y0;
  }
  const whens = spec.events.map((e) => c.wrap(e.when, "num", textW));
  const whenH = Math.max(...whens.map((w) => c.blockH("num", w.length)));
  const axisY = y0 + whenH + 16 * k;
  c.out.push('<line class="axis" x1="' + n2(c.pad + colW / 2) + '" y1="' + n2(axisY) + '" x2="' + n2(c.pad + c.inner - colW / 2) + '" y2="' + n2(axisY) + '"/>');
  let maxH = 0;
  spec.events.forEach((e, i) => {
    const cx = c.pad + colW * (i + 0.5);
    c.lines("num", cx, y0 + whenH - c.blockH("num", whens[i].length), whens[i], "middle");
    c.out.push('<circle class="dot" cx="' + n2(cx) + '" cy="' + n2(axisY) + '" r="' + n2(5 * k) + '"/>');
    let top = axisY + 20 * k;
    top += c.lines("label", cx, top, c.wrap(e.label, "label", textW), "middle");
    const detail = c.wrap(e.detail, "detail", textW);
    if (detail.length) top += 4 * k + c.lines("detail", cx, top + 4 * k, detail, "middle");
    maxH = Math.max(maxH, top - y0);
  });
  return maxH;
}

function drawCycle(spec, c, y0) {
  const k = c.k, n = spec.steps.length;
  const boxes = spec.steps.map((s, i) => measureBox(c, s, (n > 6 ? 140 : 164) * k, { minW: 112 * k, padX: 14, padY: 12, num: String(i + 1).padStart(2, "0") }));
  const w = Math.max(...boxes.map((b) => b.w)), h = Math.max(...boxes.map((b) => b.h));
  const ang = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
  // The smallest ring on which neighbouring boxes clear each other with room for an arrow.
  const clear = (r) => { for (let i = 0; i < n; i++) { const a = ang(i), b = ang(i + 1); if (Math.abs(r * (Math.cos(a) - Math.cos(b))) < w + 40 * k && Math.abs(r * (Math.sin(a) - Math.sin(b))) < h + 40 * k) return false; } return true; };
  let R = Math.max(118 * k, spec.center ? (w + 200 * k) / 2 : 0);
  while (!clear(R) && R < 4000 * k) R += 4 * k;
  c.needW = Math.max(c.W, 2 * R + w + 2 * c.pad);
  const cx = c.needW / 2, cy = y0 + h / 2 + R;
  const pos = (a) => [cx + R * Math.cos(a), cy + R * Math.sin(a)];
  const inside = (pt, i) => { const [px, py] = pos(ang(i)); return Math.abs(pt[0] - px) <= w / 2 + 7 * k && Math.abs(pt[1] - py) <= h / 2 + 7 * k; };
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    let a = ang(i), b = ang(i) + (2 * Math.PI) / n;
    while (a < b && inside(pos(a), i)) a += 0.01;
    while (b > a && inside(pos(b), j)) b -= 0.01;
    if (b - a < 0.05) continue;
    const [sx, sy] = pos(a), [ex, ey] = pos(b);
    c.path("edge", "M" + n2(sx) + " " + n2(sy) + "A" + n2(R) + " " + n2(R) + " 0 0 1 " + n2(ex) + " " + n2(ey));
  }
  boxes.forEach((b, i) => { const [px, py] = pos(ang(i)); drawBox(c, b, px - w / 2, py - h / 2, w, h); });
  if (spec.center) { const ls = c.wrap(spec.center, "label", Math.min(190 * k, 2 * R - w - 64 * k)); c.lines("label", cx, cy - c.blockH("label", ls.length) / 2, ls, "middle"); }
  return 2 * R + h;
}

function drawCompare(spec, c, y0) {
  const k = c.k, n = spec.columns.length, gap = 20 * k, colW = (c.inner - (n - 1) * gap) / n, px = 18 * k, py = 18 * k;
  const cols = spec.columns.map((col) => ({ title: c.wrap(col.title, "head", colW - 2 * px), points: col.points.map((p) => c.wrap(p, "detail", colW - 2 * px - 16 * k)) }));
  const headH = Math.max(...cols.map((col) => c.blockH("head", col.title.length)));
  const heights = cols.map((col) => py + headH + 14 * k + col.points.reduce((a, p) => a + c.blockH("detail", p.length) + 9 * k, 0) + py);
  const h = Math.max(...heights);
  cols.forEach((col, i) => {
    const x = c.pad + i * (colW + gap);
    c.rect(spec.highlight === i ? "node-em" : "node", x, y0, colW, h);
    c.lines("head", x + px, y0 + py, col.title);
    c.out.push('<line class="rule" x1="' + n2(x + px) + '" y1="' + n2(y0 + py + headH + 6 * k) + '" x2="' + n2(x + colW - px) + '" y2="' + n2(y0 + py + headH + 6 * k) + '"/>');
    let top = y0 + py + headH + 16 * k;
    for (const p of col.points) { c.text("dash", x + px, top + c.size("detail") * 0.82, "\u2013"); top += c.lines("point", x + px + 16 * k, top, p) + 9 * k; }
  });
  return h;
}

const DRAW = { flow: drawFlow, graph: drawGraph, layers: drawLayers, timeline: drawTimeline, cycle: drawCycle, compare: drawCompare };

function css(spec, k) {
  const { light, dark } = palette(spec.accent);
  const vars = (p) => Object.entries(p).map(([n, v]) => "--" + n + ":" + v).join(";");
  const f = (name, family, extra = "") => ".t-" + name + "{font-family:" + family + ";font-size:" + n2(FONT[name][0] * k) + "px;font-weight:" + FONT[name][2] + ";" + extra + "}";
  const tokens = spec.theme === "dark" ? "svg{" + vars(dark) + "}" : "svg{" + vars(light) + "}" + (spec.theme === "auto" ? "@media (prefers-color-scheme: dark){svg{" + vars(dark) + "}}" : "");
  return { light, dark, text: tokens
    + ".bg{fill:var(--paper)}.node{fill:var(--surface);stroke:var(--ink);stroke-width:" + n2(1.25 * k) + "}.node-em{fill:var(--accent-soft);stroke:var(--accent);stroke-width:" + n2(1.5 * k) + "}"
    + ".band{fill:var(--surface);stroke:var(--rule);stroke-width:" + n2(1.25 * k) + "}.chip{fill:var(--paper);stroke:var(--rule);stroke-width:" + n2(k) + "}.halo{fill:var(--paper)}"
    + ".edge{fill:none;stroke:var(--line);stroke-width:" + n2(1.5 * k) + "}.edge-dashed{stroke-dasharray:" + n2(5 * k) + " " + n2(4 * k) + "}.head{fill:var(--line)}"
    + ".rule{stroke:var(--rule);stroke-width:" + n2(k) + "}.axis{stroke:var(--ink);stroke-width:" + n2(1.5 * k) + "}.dot{fill:var(--accent);stroke:var(--paper);stroke-width:" + n2(2 * k) + "}"
    + f("kicker", SANS, "letter-spacing:" + n2(1.2 * k) + "px;fill:var(--accent)") + f("title", SERIF, "fill:var(--ink)") + f("label", SANS, "fill:var(--ink)") + f("head", SANS, "fill:var(--ink)")
    + f("detail", SANS, "fill:var(--ink-soft)") + f("point", SANS, "fill:var(--ink)") + f("dash", SANS, "fill:var(--accent)") + f("num", MONO, "fill:var(--accent)") + f("edge", SANS, "fill:var(--ink-soft)")
    + f("chip", SANS, "fill:var(--ink)") + f("caption", SERIF, "font-style:italic;fill:var(--ink-soft)") };
}

// Returns { svg, width, height } for a validated spec.
export function renderSvg(spec) {
  const c = context(spec), k = c.k;
  let y = c.pad;
  const head = [];
  const body = c.out.splice(0);
  if (spec.kicker) y += c.lines("kicker", c.pad, y, c.wrap(spec.kicker.toUpperCase(), "kicker", c.inner)) + c.size("kicker") * 0.8;
  if (spec.title) y += c.lines("title", c.pad, y, c.wrap(spec.title, "title", c.inner)) + 6 * k;
  if (spec.kicker || spec.title) y += 22 * k;
  head.push(...c.out.splice(0));
  const bodyH = DRAW[spec.type](spec, c, y);
  body.push(...c.out.splice(0));
  const W = Math.ceil(c.needW ?? c.W);
  y += bodyH;
  if (spec.caption) {
    y += 26 * k;
    c.out.push('<line class="rule" x1="' + n2(c.pad) + '" y1="' + n2(y) + '" x2="' + n2(W - c.pad) + '" y2="' + n2(y) + '"/>');
    y += 12 * k;
    y += c.lines("caption", c.pad, y, c.wrap(spec.caption, "caption", W - 2 * c.pad));
  }
  const H = Math.ceil(y + c.pad);
  const style = css(spec, k);
  const name = spec.alt || [spec.title, spec.caption].filter(Boolean).join(". ") || spec.type + " diagram";
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + " " + H + '" width="' + W + '" height="' + H + '" role="img" aria-labelledby="fig-title">\n'
    + '<title id="fig-title">' + esc(name) + "</title>\n<style>" + style.text + "</style>\n"
    + '<defs><marker id="arrow" markerUnits="userSpaceOnUse" markerWidth="' + n2(9 * k) + '" markerHeight="' + n2(9 * k) + '" refX="' + n2(7.5 * k) + '" refY="' + n2(4.5 * k) + '" orient="auto"><path class="head" d="M0 ' + n2(0.8 * k) + "L" + n2(8 * k) + " " + n2(4.5 * k) + "L0 " + n2(8.2 * k) + 'z"/></marker></defs>\n'
    + '<rect class="bg" x="0" y="0" width="' + W + '" height="' + H + '"/>\n'
    + [...head, ...body, ...c.out].join("\n") + "\n</svg>\n";
  return { svg, width: W, height: H, palette: { light: style.light, dark: style.dark } };
}

export function wrapHtml(spec, figure) {
  const vars = (p) => "--paper:" + p.paper + ";--ink:" + p.ink;
  const dark = spec.theme === "dark";
  return '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' + esc(spec.title || spec.type + " diagram") + "</title>\n<style>\n"
    + ":root{" + vars(dark ? figure.palette.dark : figure.palette.light) + "}\n" + (spec.theme === "auto" ? "@media (prefers-color-scheme: dark){:root{" + vars(figure.palette.dark) + "}}\n" : "")
    + "body{margin:0;background:var(--paper);color:var(--ink);font-family:" + SANS + ";line-height:1.5}\nfigure{margin:0 auto;padding:clamp(1rem,4vw,3rem) clamp(0.5rem,3vw,2rem);max-width:" + figure.width + "px}\nfigure svg{display:block;width:100%;height:auto}\n</style>\n</head>\n<body>\n<figure>\n"
    + figure.svg + "</figure>\n</body>\n</html>\n";
}

// Builds and audits. Returns { text, audit, width, height }.
export function buildDiagram(raw, { html = false } = {}) {
  const spec = validateSpec(raw);
  const figure = renderSvg(spec);
  const audit = auditSvg(figure.svg, { file: "(built figure)", config: { displayWidth: Math.min(720, figure.width) } });
  return { spec, text: html ? wrapHtml(spec, figure) : figure.svg, audit, width: figure.width, height: figure.height };
}

function readSpec(path) {
  let raw;
  try { raw = readFileSync(resolve(path), "utf8"); } catch { throw new SkillError("GSKILLS_SVG_NOT_FOUND", "No such file: " + path, { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix: "Pass the path of a JSON diagram description. Run `diagram.mjs types` for the fields." }); }
  try { return JSON.parse(raw); } catch (e) { throw schemaError({ skill: SKILL, pointer: "/", expected: "valid JSON", received: e.message.slice(0, 80) }); }
}

async function main({ flags, positionals }) {
  const [command, specPath, outPath, ...rest] = positionals;
  if (command === "types") return { data: { ok: true, skill: SKILL, types: TYPES }, text: Object.entries(TYPES).map(([t, d]) => t.padEnd(10) + d).join("\n") + "\nEvery type also takes: title, kicker, caption, alt, theme (auto, light, dark), accent (#rrggbb), width.\n" };
  if (command !== "build" || !specPath || !outPath || rest.length) throw new SkillError("GSKILLS_SVG_USAGE", command === "build" ? "build takes a spec file and an output file." : "Name a command: build or types.", { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix: USAGE });
  if (!/\.(svg|html?)$/i.test(outPath)) throw new SkillError("GSKILLS_SVG_USAGE", "The output file must end in .svg or .html.", { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix: USAGE });
  const built = buildDiagram(readSpec(specPath), { html: !/\.svg$/i.test(outPath) });
  const gate = exitFor([built.audit], "high");
  const data = { ok: gate !== EXIT_CODES.FINDINGS, skill: SKILL, type: built.spec.type, width: built.width, height: built.height, audit: built.audit };
  const report = formatAudit({ file: outPath, figures: [built.audit] });
  if (gate === EXIT_CODES.FINDINGS && !flags["allow-findings"]) {
    throw new SkillError("GSKILLS_SVG_BUILD_FAILED_AUDIT", "The figure was not written: its own audit found " + built.audit.summary.high + " high finding(s).\n" + report.trimEnd(), { skill: SKILL, exitCode: EXIT_CODES.FINDINGS, fix: "Shorten the labels named above, split the figure, or change direction or width; then build again. --allow-findings writes it anyway.", context: { rules: [...new Set(built.audit.findings.filter((f) => f.severity === "high").map((f) => f.rule_id))].join(", ") } });
  }
  const wrote = writeFileAtomic(resolve(outPath), built.text, { force: flags.force, skill: SKILL });
  data.path = wrote.path;
  data.bytes = wrote.bytes;
  return { data, text: "Wrote " + wrote.path + " (" + built.width + " \u00d7 " + built.height + ")\n" + report, exitCode: gate === EXIT_CODES.FINDINGS ? EXIT_CODES.FINDINGS : gate };
}

const example = (name) => JSON.parse(readFileSync(join(HERE, "..", "examples", name), "utf8"));
const cleanBuild = (name) => ({ name: name + " builds with a clean audit", run: () => { const b = buildDiagram(example(name)); return b.audit.findings.length ? { ok: false, reason: b.audit.findings.map((f) => f.rule_id + ": " + f.message).join("; ").slice(0, 300) } : { detail: b.width + "x" + b.height }; } });
const SELFTEST = [
  ...["flow.json", "graph.json", "layers.json", "timeline.json", "cycle.json", "compare.json"].map(cleanBuild),
  { name: "an HTML page carries the figure inline and audits clean", run: () => { const b = buildDiagram(example("graph.json"), { html: true }); const r = auditFigureText(b.text, { file: "page.html" }); return r.figures.length === 1 && !r.figures[0].findings.length && !/https?:\/\/(?!www\.w3\.org\/2000\/svg)/.test(b.text) ? { detail: "1 figure" } : { ok: false, reason: JSON.stringify(r.figures.map((f) => f.findings.map((x) => x.rule_id))) }; } },
  { name: "a bad description is refused with a pointer", run: () => { try { buildDiagram({ type: "flow", steps: [{ label: "Only one" }] }); } catch (e) { return e.code === "GSKILLS_SVG_SCHEMA_INVALID" && e.context.pointer === "/steps" ? { detail: e.context.pointer } : { ok: false, reason: String(e.code) }; } return { ok: false, reason: "accepted" }; } },
  { name: "an existing file is not overwritten", run: ({ tempDir }) => { const out = join(tempDir, "a.svg"); writeFileAtomic(out, buildDiagram(example("flow.json")).text, { skill: SKILL }); try { writeFileAtomic(out, "x", { skill: SKILL }); } catch (e) { return e.code === "GSKILLS_SVG_DEST_EXISTS" ? { detail: e.code } : { ok: false, reason: String(e.code) }; } return { ok: false, reason: "overwrote" }; } },
];

const invoked = (() => { try { return process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (invoked) process.exitCode = await runCli({ skill: SKILL, spec: { "allow-findings": { type: "boolean" } }, usage: USAGE, main, selftest: SELFTEST });
