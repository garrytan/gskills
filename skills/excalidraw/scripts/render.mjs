#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { screenshot } from "../../../lib/browser.mjs";

const PAD = 40;
const FONTS = { 1: "Virgil, 'Segoe Print', 'Comic Sans MS', cursive", 2: "Helvetica, Arial, sans-serif", 3: "'Cascadia Code', Menlo, Consolas, monospace" };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function loadScene(text) {
  let scene;
  try { scene = JSON.parse(text); } catch (e) { throw new Error("not valid JSON: " + e.message); }
  if (!scene || !Array.isArray(scene.elements)) throw new Error("not an Excalidraw scene: no elements array");
  const GEOMETRY = ["x", "y", "width", "height"];
  const NUMERIC = ["angle", "strokeWidth", "opacity", "fontSize", "lineHeight", "roughness", "fontFamily"];
  const clean = (e, i) => {
    for (const k of GEOMETRY) if (k in e && !Number.isFinite(e[k])) throw new Error("element " + (e.id ? JSON.stringify(String(e.id)) : "#" + (i + 1)) + ": " + k + " must be a number, got " + JSON.stringify(e[k]));
    const out = { ...e };
    for (const k of NUMERIC) if (k in out && !Number.isFinite(out[k])) delete out[k];
    if ("points" in out) out.points = Array.isArray(out.points) ? out.points.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]) : [];
    return out;
  };
  return { ...scene, elements: scene.elements.filter((e) => e && typeof e === "object" && !e.isDeleted).map((e, i) => clean(e, i)) };
}

export function textSize(el) {
  const lines = String(el.text ?? "").split("\n");
  const fs = el.fontSize || 20;
  const factor = el.fontFamily === 3 ? 0.62 : el.fontFamily === 1 ? 0.6 : 0.55;
  return { width: Math.max(...lines.map((l) => l.length)) * fs * factor, height: lines.length * fs * (el.lineHeight || 1.25), lines };
}

function box(el) {
  if (el.type === "line" || el.type === "arrow" || el.type === "freedraw") {
    const xs = (el.points || [[0, 0]]).map((p) => el.x + p[0]);
    const ys = (el.points || [[0, 0]]).map((p) => el.y + p[1]);
    return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  }
  return { x1: el.x, y1: el.y, x2: el.x + (el.width || 0), y2: el.y + (el.height || 0) };
}

export function placeText(el, byId) {
  const size = textSize(el);
  const c = el.containerId && byId.get(el.containerId);
  if (!c || c.type === "arrow" || c.type === "line") return { x: el.x, y: el.y, ...size, container: null };
  const inset = c.type === "ellipse" ? 0.15 : c.type === "diamond" ? 0.25 : 0;
  const inner = { x: c.x + c.width * inset + 5, y: c.y + c.height * inset + 5, w: c.width * (1 - 2 * inset) - 10, h: c.height * (1 - 2 * inset) - 10 };
  const align = el.textAlign || "center";
  const x = align === "left" ? inner.x : align === "right" ? inner.x + inner.w - size.width : inner.x + (inner.w - size.width) / 2;
  const va = el.verticalAlign || "middle";
  const y = va === "top" ? inner.y : va === "bottom" ? inner.y + inner.h - size.height : inner.y + (inner.h - size.height) / 2;
  return { x, y, ...size, container: c, inner };
}

const overlap = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

export function segHitsBox(p, q, b) {
  let t0 = 0, t1 = 1;
  const dx = q[0] - p[0], dy = q[1] - p[1];
  for (const [pp, qq] of [[-dx, p[0] - b.x1], [dx, b.x2 - p[0]], [-dy, p[1] - b.y1], [dy, b.y2 - p[1]]]) {
    if (pp === 0) { if (qq <= 0) return false; continue; }
    const r = qq / pp;
    if (pp < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return t0 < t1;
}

export function lint(scene) {
  const els = scene.elements;
  const byId = new Map(els.map((e) => [e.id, e]));
  const issues = [];
  const seen = new Set();
  for (const e of els) { if (seen.has(e.id)) issues.push({ id: e.id, problem: "duplicate id" }); seen.add(e.id); }
  for (const e of els.filter((x) => x.type === "image")) issues.push({ id: e.id, problem: "imported images are drawn as a grey placeholder in the SVG and PNG; open the scene in Excalidraw to see the picture, or export from there" });
  const texts = els.filter((e) => e.type === "text").map((e) => ({ el: e, at: placeText(e, byId) }));
  for (const { el, at } of texts) {
    if (el.containerId && !byId.has(el.containerId)) issues.push({ id: el.id, problem: "containerId points at a missing element " + el.containerId });
    const c = at.container;
    if (c) {
      if (!(c.boundElements || []).some((b) => b.id === el.id)) issues.push({ id: c.id, problem: "container does not list its text " + el.id + " in boundElements, so the label won't move with it" });
      if (at.width > at.inner.w || at.height > at.inner.h) issues.push({ id: el.id, problem: "label \"" + String(el.text).slice(0, 30) + "\" is about " + Math.round(at.width) + "x" + Math.round(at.height) + " but its " + c.type + " leaves " + Math.round(at.inner.w) + "x" + Math.round(at.inner.h) + "; enlarge the shape, shorten or wrap the text, or lower fontSize" });
    }
  }
  const tb = texts.map(({ el, at }) => ({ el, b: { x1: at.x, y1: at.y, x2: at.x + at.width, y2: at.y + at.height } }));
  for (let i = 0; i < tb.length; i++) for (let j = i + 1; j < tb.length; j++) if (overlap(tb[i].b, tb[j].b)) issues.push({ id: tb[i].el.id, problem: "label overlaps label " + tb[j].el.id });
  for (const a of els.filter((e) => e.type === "arrow" || e.type === "line")) {
    const pts = (a.points || []).map((p) => [a.x + p[0], a.y + p[1]]);
    const own = new Set([a.id, ...((a.boundElements || []).map((b) => b.id))]);
    for (const t of tb) {
      if (own.has(t.el.id) || t.el.containerId === a.id) continue;
      for (let k = 0; k + 1 < pts.length; k++) if (segHitsBox(pts[k], pts[k + 1], t.b)) { issues.push({ id: a.id, problem: a.type + " runs through label " + t.el.id + " (\"" + String(t.el.text).slice(0, 30) + "\"); route it through open space" }); break; }
    }
  }
  return issues;
}

function dash(el) {
  const w = el.strokeWidth || 2;
  return el.strokeStyle === "dashed" ? ' stroke-dasharray="' + w * 4 + " " + w * 3 + '"' : el.strokeStyle === "dotted" ? ' stroke-dasharray="' + w + " " + w * 2 + '" stroke-linecap="round"' : "";
}

function arrowhead(tip, from, kind, el) {
  const ang = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const len = 10 + (el.strokeWidth || 2) * 3;
  const stroke = esc(el.strokeColor || "#1e1e1e");
  if (kind === "dot") return '<circle cx="' + tip[0] + '" cy="' + tip[1] + '" r="' + len / 3 + '" fill="' + stroke + '"/>';
  if (kind === "bar") { const a = ang + Math.PI / 2; return '<line x1="' + (tip[0] + Math.cos(a) * len / 2) + '" y1="' + (tip[1] + Math.sin(a) * len / 2) + '" x2="' + (tip[0] - Math.cos(a) * len / 2) + '" y2="' + (tip[1] - Math.sin(a) * len / 2) + '" stroke="' + stroke + '" stroke-width="' + (el.strokeWidth || 2) + '"/>'; }
  const p1 = [tip[0] - Math.cos(ang - 0.45) * len, tip[1] - Math.sin(ang - 0.45) * len];
  const p2 = [tip[0] - Math.cos(ang + 0.45) * len, tip[1] - Math.sin(ang + 0.45) * len];
  if (kind === "triangle") return '<polygon points="' + [tip, p1, p2].map((p) => p.join(",")).join(" ") + '" fill="' + stroke + '"/>';
  return '<polyline points="' + [p1, tip, p2].map((p) => p.join(",")).join(" ") + '" fill="none" stroke="' + stroke + '" stroke-width="' + (el.strokeWidth || 2) + '" stroke-linejoin="round" stroke-linecap="round"/>';
}

export function renderSvg(scene) {
  const els = scene.elements;
  const byId = new Map(els.map((e) => [e.id, e]));
  const b = els.map((e) => (e.type === "text" ? (() => { const t = placeText(e, byId); return { x1: t.x, y1: t.y, x2: t.x + t.width, y2: t.y + t.height }; })() : box(e)));
  const minX = Math.min(...b.map((x) => x.x1), 0), minY = Math.min(...b.map((x) => x.y1), 0);
  const maxX = Math.max(...b.map((x) => x.x2), 1), maxY = Math.max(...b.map((x) => x.y2), 1);
  const width = Math.ceil(maxX - minX + PAD * 2), height = Math.ceil(maxY - minY + PAD * 2);
  const bg = scene.appState?.viewBackgroundColor || "#ffffff";
  const parts = [];
  for (const e of els) {
    const stroke = esc(e.strokeColor || "#1e1e1e");
    const fill = e.backgroundColor && e.backgroundColor !== "transparent" ? esc(e.backgroundColor) : "none";
    const common = ' stroke="' + stroke + '" stroke-width="' + (e.strokeWidth || 2) + '"' + dash(e) + (e.opacity != null && e.opacity < 100 ? ' opacity="' + e.opacity / 100 + '"' : "");
    const cx = e.x + (e.width || 0) / 2, cy = e.y + (e.height || 0) / 2;
    const rot = e.angle ? ' transform="rotate(' + (e.angle * 180) / Math.PI + " " + cx + " " + cy + ')"' : "";
    if (e.type === "rectangle" || e.type === "frame") {
      const r = e.roundness ? Math.min(16, Math.min(e.width, e.height) / 4) : 0;
      parts.push('<rect x="' + e.x + '" y="' + e.y + '" width="' + e.width + '" height="' + e.height + '" rx="' + r + '" fill="' + fill + '"' + common + rot + "/>");
    } else if (e.type === "ellipse") parts.push('<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + e.width / 2 + '" ry="' + e.height / 2 + '" fill="' + fill + '"' + common + rot + "/>");
    else if (e.type === "diamond") parts.push('<polygon points="' + [[cx, e.y], [e.x + e.width, cy], [cx, e.y + e.height], [e.x, cy]].map((p) => p.join(",")).join(" ") + '" fill="' + fill + '"' + common + rot + "/>");
    else if (e.type === "line" || e.type === "arrow" || e.type === "freedraw") {
      const pts = (e.points || []).map((p) => [e.x + p[0], e.y + p[1]]);
      if (pts.length < 2) continue;
      const closed = e.type === "line" && fill !== "none";
      parts.push("<" + (closed ? "polygon" : "polyline") + ' points="' + pts.map((p) => p.join(",")).join(" ") + '" fill="' + (closed ? fill : "none") + '" stroke-linejoin="round" stroke-linecap="round"' + common + "/>");
      if (e.type === "arrow") {
        if (e.endArrowhead) parts.push(arrowhead(pts[pts.length - 1], pts[pts.length - 2], e.endArrowhead, e));
        if (e.startArrowhead) parts.push(arrowhead(pts[0], pts[1], e.startArrowhead, e));
      }
    } else if (e.type === "image") parts.push('<rect x="' + e.x + '" y="' + e.y + '" width="' + e.width + '" height="' + e.height + '" fill="#f1f3f5" stroke="#adb5bd" stroke-dasharray="6 4"/><text x="' + cx + '" y="' + cy + '" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#868e96">image</text>');
  }
  for (const e of els.filter((x) => x.type === "text")) {
    const t = placeText(e, byId);
    const fs = e.fontSize || 20;
    const lh = fs * (e.lineHeight || 1.25);
    const align = e.textAlign || (t.container ? "center" : "left");
    const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
    const ax = align === "center" ? t.x + t.width / 2 : align === "right" ? t.x + t.width : t.x;
    const tspans = t.lines.map((l, i) => '<tspan x="' + ax + '" y="' + (t.y + i * lh + fs * 0.9) + '">' + esc(l) + "</tspan>").join("");
    parts.push('<text font-family="' + esc(FONTS[e.fontFamily] || FONTS[2]) + '" font-size="' + fs + '" fill="' + esc(e.strokeColor || "#1e1e1e") + '" text-anchor="' + anchor + '"' + (e.opacity != null && e.opacity < 100 ? ' opacity="' + e.opacity / 100 + '"' : "") + ">" + tspans + "</text>");
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="' + (minX - PAD) + " " + (minY - PAD) + " " + width + " " + height + '"><rect x="' + (minX - PAD) + '" y="' + (minY - PAD) + '" width="' + width + '" height="' + height + '" fill="' + esc(bg) + '"/>' + parts.join("") + "</svg>\n";
  return { svg, width, height };
}

function writeSafely(path, data) {
  const tmp = path + ".tmp-" + process.pid;
  try { writeFileSync(tmp, data); renameSync(tmp, path); } finally { rmSync(tmp, { force: true }); }
}

export async function render(input, out, { png = true, shoot = screenshot, noSandbox = false } = {}) {
  const scene = loadScene(readFileSync(input, "utf8"));
  const issues = lint(scene);
  const { svg, width, height } = renderSvg(scene);
  const base = resolve(out).replace(/\.(png|svg)$/i, "");
  mkdirSync(dirname(base), { recursive: true });
  const result = { ok: true, elements: scene.elements.length, size: width + "x" + height, svg: base + ".svg", png: null, issues };
  if (!png) { writeSafely(base + ".svg", svg); return result; }
  const stale = (error) => {
    writeSafely(base + ".svg", svg);
    return { ...result, pngError: error + (existsSync(base + ".png") ? "; the older " + base + ".png no longer matches the new SVG" : "") };
  };
  const dir = mkdtempSync(join(tmpdir(), "excalidraw-"));
  try {
    const scale = Math.min(1, 4000 / Math.max(width, height));
    const w = Math.max(1, Math.floor(width * scale)), h = Math.max(1, Math.floor(height * scale));
    const page = join(dir, "page.html");
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff}svg{display:block;width:' + w + "px;height:" + h + "px}</style>" + svg);
    const tmpPng = join(dir, "out.png");
    const r = await shoot(page, tmpPng, { width: w, height: h, noSandbox });
    if (!r.ok) return stale(r.error);
    if (!existsSync(tmpPng) || statSync(tmpPng).size === 0) return stale("the browser wrote no image");
    writeSafely(base + ".svg", svg);
    writeSafely(base + ".png", readFileSync(tmpPng));
    return { ...result, png: base + ".png", ...(scale < 1 ? { pngScale: Math.round(scale * 1000) / 1000 } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? (args.splice(i, 1), true) : false; };
  const svgOnly = flag("--svg-only");
  const noSandbox = flag("--no-sandbox");
  if (args.length < 1) { console.error("usage: render.mjs <diagram.excalidraw> [out.png] [--svg-only] [--no-sandbox]"); process.exit(2); }
  const out = args[1] || args[0].replace(/\.excalidraw(\.json)?$/i, "") + ".png";
  render(args[0], out, { png: !svgOnly, noSandbox }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.issues.length || r.pngError ? 3 : 0);
  }, (e) => { console.error(e.message); process.exit(1); });
}
