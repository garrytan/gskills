#!/usr/bin/env node
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Lazy-loaded only when PNG capture is requested without a custom shoot function, so --svg-only works standalone.

const PAD = 40;
const FONTS = { 1: "Virgil, 'Segoe Print', 'Comic Sans MS', cursive", 2: "Helvetica, Arial, sans-serif", 3: "'Cascadia Code', Menlo, Consolas, monospace" };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SIZED_SHAPES = new Set(["rectangle", "frame", "ellipse", "diamond", "image"]);
const KNOWN_TYPES = new Set(["rectangle", "frame", "ellipse", "diamond", "image", "line", "arrow", "freedraw", "text"]);
const LITERAL_COLOR = /^(?:transparent|none|#[0-9a-f]{3,4}|#[0-9a-f]{6}|#[0-9a-f]{8}|rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)|hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)|[a-z]{3,20})$/i;
const safeColor = (val, fallback) => {
  if (typeof val !== "string") return fallback;
  const s = val.trim();
  if (!s || /^url\s*\(/i.test(s) || !LITERAL_COLOR.test(s)) return fallback;
  return s;
};
const realTarget = (p) => {
  const a = resolve(p);
  try { return realpathSync(a); } catch {}
  try { return join(realpathSync(dirname(a)), basename(a)); } catch { return a; }
};
const sameFile = (a, b) => {
  if (realTarget(a) === realTarget(b)) return true;
  try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; }
};

export function loadScene(text) {
  let scene;
  try { scene = JSON.parse(text); } catch (e) { throw new Error("not valid JSON: " + e.message); }
  if (!scene || !Array.isArray(scene.elements)) throw new Error("not an Excalidraw scene: no elements array");
  const GEOMETRY = ["x", "y", "width", "height"];
  const NUMERIC = ["angle", "strokeWidth", "opacity", "fontSize", "lineHeight", "roughness", "fontFamily"];
  const clean = (e, i) => {
    const label = "element " + (e.id ? JSON.stringify(String(e.id)) : "#" + (i + 1));
    for (const k of GEOMETRY) if (k in e && !Number.isFinite(e[k])) throw new Error(label + ": " + k + " must be a number, got " + JSON.stringify(e[k]));
    if (!Number.isFinite(e.x)) throw new Error(label + ": x must be a number, got " + JSON.stringify(e.x));
    if (!Number.isFinite(e.y)) throw new Error(label + ": y must be a number, got " + JSON.stringify(e.y));
    if (SIZED_SHAPES.has(e.type)) {
      if (!(Number.isFinite(e.width) && e.width > 0)) throw new Error(label + ": width must be a positive number, got " + JSON.stringify(e.width));
      if (!(Number.isFinite(e.height) && e.height > 0)) throw new Error(label + ": height must be a positive number, got " + JSON.stringify(e.height));
    }
    const out = { ...e };
    for (const k of NUMERIC) if (k in out && !Number.isFinite(out[k])) delete out[k];
    if ("fontSize" in out && !(out.fontSize > 0)) throw new Error(label + ": fontSize must be a positive number, got " + JSON.stringify(out.fontSize));
    if ("lineHeight" in out && !(out.lineHeight > 0)) throw new Error(label + ": lineHeight must be a positive number, got " + JSON.stringify(out.lineHeight));
    if ("strokeWidth" in out && !(out.strokeWidth > 0)) throw new Error(label + ": strokeWidth must be a positive number, got " + JSON.stringify(out.strokeWidth));
    if ("opacity" in out && (out.opacity < 0 || out.opacity > 100)) throw new Error(label + ": opacity must be between 0 and 100, got " + JSON.stringify(out.opacity));
    if ("points" in out) out.points = Array.isArray(out.points) ? out.points.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]) : [];
    return out;
  };
  return { ...scene, elements: scene.elements.filter((e) => e && typeof e === "object" && !e.isDeleted).map((e, i) => clean(e, i)) };
}

const visualLen = (line) => [...line].reduce((n, ch) => n + (ch.codePointAt(0) > 0x2e7f ? 1.8 : 1), 0);

export function textSize(el) {
  const lines = String(el.text ?? "").split("\n");
  const fs = el.fontSize || 20;
  const factor = el.fontFamily === 3 ? 0.62 : el.fontFamily === 1 ? 0.6 : 0.55;
  return { width: Math.max(...lines.map(visualLen)) * fs * factor, height: lines.length * fs * (el.lineHeight || 1.25), lines };
}

function box(el) {
  if (el.type === "line" || el.type === "arrow" || el.type === "freedraw") {
    const pts = el.points && el.points.length ? el.points : [[0, 0]];
    const xs = pts.map((p) => el.x + p[0]);
    const ys = pts.map((p) => el.y + p[1]);
    return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  }
  return { x1: el.x, y1: el.y, x2: el.x + (el.width || 0), y2: el.y + (el.height || 0) };
}

function polylineMidpoint(el) {
  const pts = (el.points && el.points.length ? el.points : [[0, 0]]).map((p) => [el.x + p[0], el.y + p[1]]);
  if (pts.length === 1) return pts[0];
  let total = 0;
  const segs = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const d = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    segs.push([pts[i], pts[i + 1], d]);
    total += d;
  }
  if (total === 0) return pts[0];
  let rem = total / 2;
  for (const [p, q, d] of segs) {
    if (rem <= d) {
      const f = d === 0 ? 0 : rem / d;
      return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];
    }
    rem -= d;
  }
  return pts[pts.length - 1];
}

export function placeText(el, byId) {
  const size = textSize(el);
  const c = el.containerId && byId.get(el.containerId);
  if (!c) return { x: el.x, y: el.y, ...size, container: null };
  if (c.type === "arrow" || c.type === "line") {
    const [mx, my] = polylineMidpoint(c);
    return { x: mx - size.width / 2, y: my - size.height / 2, ...size, container: c, connector: true };
  }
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
  const byId = new Map(els.filter((e) => typeof e.id === "string" && e.id).map((e) => [e.id, e]));
  const issues = [];
  const seen = new Set();
  for (const [i, e] of els.entries()) {
    if (typeof e.id !== "string" || !e.id.trim()) { issues.push({ id: null, problem: "element #" + (i + 1) + " is missing an id" }); continue; }
    if (seen.has(e.id)) issues.push({ id: e.id, problem: "duplicate id" });
    seen.add(e.id);
    if (!KNOWN_TYPES.has(e.type)) {
      issues.push({ id: e.id, problem: "unsupported element type " + JSON.stringify(e.type) + " is skipped during SVG rendering" });
    } else if ((e.type === "arrow" || e.type === "line" || e.type === "freedraw") && (!Array.isArray(e.points) || e.points.length < 2)) {
      issues.push({ id: e.id, problem: e.type + " needs at least 2 finite [x, y] points to render" });
    }
  }
  for (const e of els.filter((x) => x.type === "image")) issues.push({ id: e.id, problem: "imported images are drawn as a grey placeholder in the SVG and PNG; open the scene in Excalidraw to see the picture, or export from there" });
  const texts = els.filter((e) => e.type === "text").map((e) => ({ el: e, at: placeText(e, byId) }));
  for (const { el, at } of texts) {
    if (el.containerId && !byId.has(el.containerId)) issues.push({ id: el.id, problem: "containerId points at a missing element " + el.containerId });
    const c = at.container;
    if (c) {
      if (!(c.boundElements || []).some((b) => b.id === el.id)) issues.push({ id: c.id, problem: "container does not list its text " + el.id + " in boundElements, so the label won't move with it" });
      if (!at.connector && (at.width > at.inner.w || at.height > at.inner.h)) issues.push({ id: el.id, problem: "label \"" + String(el.text).slice(0, 30) + "\" is about " + Math.round(at.width) + "x" + Math.round(at.height) + " but its " + c.type + " leaves " + Math.round(at.inner.w) + "x" + Math.round(at.inner.h) + "; enlarge the shape, shorten or wrap the text, or lower fontSize" });
    }
  }
  for (const e of els) {
    for (const b of e.boundElements || []) {
      if (b?.type !== "text") continue;
      const target = byId.get(b.id);
      if (!target || target.type !== "text") issues.push({ id: e.id, problem: "boundElements references missing text element " + JSON.stringify(b.id) });
      else if (target.containerId !== e.id) issues.push({ id: e.id, problem: "boundElements lists text " + target.id + " whose containerId does not point back to " + e.id });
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
  const stroke = esc(safeColor(el.strokeColor, "#1e1e1e"));
  if (kind === "dot") return '<circle cx="' + tip[0] + '" cy="' + tip[1] + '" r="' + len / 3 + '" fill="' + stroke + '"/>';
  if (kind === "bar") { const a = ang + Math.PI / 2; return '<line x1="' + (tip[0] + Math.cos(a) * len / 2) + '" y1="' + (tip[1] + Math.sin(a) * len / 2) + '" x2="' + (tip[0] - Math.cos(a) * len / 2) + '" y2="' + (tip[1] - Math.sin(a) * len / 2) + '" stroke="' + stroke + '" stroke-width="' + (el.strokeWidth || 2) + '"/>'; }
  const p1 = [tip[0] - Math.cos(ang - 0.45) * len, tip[1] - Math.sin(ang - 0.45) * len];
  const p2 = [tip[0] - Math.cos(ang + 0.45) * len, tip[1] - Math.sin(ang + 0.45) * len];
  if (kind === "triangle") return '<polygon points="' + [tip, p1, p2].map((p) => p.join(",")).join(" ") + '" fill="' + stroke + '"/>';
  return '<polyline points="' + [p1, tip, p2].map((p) => p.join(",")).join(" ") + '" fill="none" stroke="' + stroke + '" stroke-width="' + (el.strokeWidth || 2) + '" stroke-linejoin="round" stroke-linecap="round"/>';
}

export function renderSvg(scene) {
  const els = scene.elements;
  const byId = new Map(els.filter((e) => typeof e.id === "string" && e.id).map((e) => [e.id, e]));
  const b = els.map((e) => (e.type === "text" ? (() => { const t = placeText(e, byId); return { x1: t.x, y1: t.y, x2: t.x + t.width, y2: t.y + t.height }; })() : box(e)));
  // Translation-invariant bounds: use actual element extrema for non-empty scenes (reserve 0..1 only for empty scenes).
  const minX = b.length ? Math.min(...b.map((x) => x.x1)) : 0;
  const minY = b.length ? Math.min(...b.map((x) => x.y1)) : 0;
  const maxX = b.length ? Math.max(...b.map((x) => x.x2)) : 1;
  const maxY = b.length ? Math.max(...b.map((x) => x.y2)) : 1;
  const width = Math.max(1, Math.ceil(maxX - minX + PAD * 2));
  const height = Math.max(1, Math.ceil(maxY - minY + PAD * 2));
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) throw new Error("scene bounds are non-finite");
  const bg = safeColor(scene.appState?.viewBackgroundColor, "#ffffff");
  const parts = [];
  for (const e of els) {
    const stroke = esc(safeColor(e.strokeColor, "#1e1e1e"));
    const fillCol = safeColor(e.backgroundColor, "transparent");
    const fill = fillCol && fillCol !== "transparent" && fillCol !== "none" ? esc(fillCol) : "none";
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
    if (t.connector) parts.push('<rect x="' + (t.x - 4) + '" y="' + (t.y - 2) + '" width="' + (t.width + 8) + '" height="' + (t.height + 4) + '" fill="' + esc(bg) + '" rx="3"/>');
    const tspans = t.lines.map((l, i) => '<tspan x="' + ax + '" y="' + (t.y + i * lh + fs * 0.9) + '">' + esc(l) + "</tspan>").join("");
    parts.push('<text font-family="' + esc(FONTS[e.fontFamily] || FONTS[2]) + '" font-size="' + fs + '" fill="' + esc(safeColor(e.strokeColor, "#1e1e1e")) + '" text-anchor="' + anchor + '"' + (e.opacity != null && e.opacity < 100 ? ' opacity="' + e.opacity / 100 + '"' : "") + ">" + tspans + "</text>");
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="' + (minX - PAD) + " " + (minY - PAD) + " " + width + " " + height + '"><rect x="' + (minX - PAD) + '" y="' + (minY - PAD) + '" width="' + width + '" height="' + height + '" fill="' + esc(bg) + '"/>' + parts.join("") + "</svg>\n";
  return { svg, width, height };
}

function writeSafely(path, data, noClobber = false) {
  const tmp = path + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    if (!noClobber) {
      renameSync(tmp, path);
    } else {
      try {
        linkSync(tmp, path);
        unlinkSync(tmp);
      } catch (e) {
        if (e.code === "EEXIST") throw new Error("output already exists at " + path + "; choose a new basename or pass --overwrite");
        if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS") {
          try { copyFileSync(tmp, path, constants.COPYFILE_EXCL); } catch (ce) {
            if (ce.code === "EEXIST") throw new Error("output already exists at " + path + "; choose a new basename or pass --overwrite");
            throw ce;
          }
          unlinkSync(tmp);
        } else {
          throw e;
        }
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function render(input, out, { png = true, shoot = null, noSandbox = false, noClobber = false } = {}) {
  const base = resolve(out).replace(/\.(png|svg)$/i, "");
  if (sameFile(input, base + ".svg") || sameFile(input, base + ".png")) throw new Error("output path would overwrite the input file: " + input);
  if (noClobber && (existsSync(base + ".svg") || (png && existsSync(base + ".png")))) throw new Error("output already exists at " + base + " (.svg/.png); choose a new basename or pass --overwrite");
  const scene = loadScene(readFileSync(input, "utf8"));
  const issues = lint(scene);
  const { svg, width, height } = renderSvg(scene);
  mkdirSync(dirname(base), { recursive: true });
  const result = { ok: true, elements: scene.elements.length, size: width + "x" + height, svg: base + ".svg", png: null, issues };
  if (!png) {
    const hadOldPng = existsSync(base + ".png");
    writeSafely(base + ".svg", svg, noClobber);
    return { ...result, ...(hadOldPng ? { stalePng: "an older " + base + ".png exists beside the new SVG" } : {}) };
  }
  const stale = (error) => {
    writeSafely(base + ".svg", svg, noClobber);
    return { ...result, pngError: error + (existsSync(base + ".png") ? "; the older " + base + ".png no longer matches the new SVG" : "") };
  };
  const dir = mkdtempSync(join(tmpdir(), "excalidraw-"));
  try {
    const scale = Math.min(1, 4000 / Math.max(width, height));
    const w = Math.max(1, Math.floor(width * scale)), h = Math.max(1, Math.floor(height * scale));
    const page = join(dir, "page.html");
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>html,body{margin:0;padding:0;background:#fff}svg{display:block;width:' + w + "px;height:" + h + "px}</style>" + svg);
    const tmpPng = join(dir, "out.png");
    let r;
    try {
      const shooter = shoot || (await import("../../../lib/browser.mjs")).screenshot;
      r = await shooter(page, tmpPng, { width: w, height: h, noSandbox });
    } catch (e) {
      const msg = e?.code === "ERR_MODULE_NOT_FOUND"
        ? "lib/browser.mjs not found; rerun with --svg-only or from a repository checkout"
        : (e?.message || String(e));
      return stale(msg);
    }
    if (!r || !r.ok) return stale(r?.error || "PNG capture failed");
    if (!existsSync(tmpPng) || statSync(tmpPng).size === 0) return stale("the browser wrote no image");
    writeSafely(base + ".svg", svg, noClobber);
    writeSafely(base + ".png", readFileSync(tmpPng), noClobber);
    return { ...result, png: base + ".png", ...(scale < 1 ? { pngScale: Math.round(scale * 1000) / 1000 } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (isMain()) {
  const args = process.argv.slice(2);
  const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? (args.splice(i, 1), true) : false; };
  const svgOnly = flag("--svg-only");
  const noSandbox = flag("--no-sandbox");
  const overwrite = flag("--overwrite");
  const explicitNoClobber = flag("--no-clobber");
  const noClobber = !overwrite;
  if (overwrite && explicitNoClobber) { console.error("cannot pass both --overwrite and --no-clobber"); process.exit(2); }
  const badFlag = args.find((a) => a.startsWith("-"));
  if (badFlag) { console.error("unknown option " + badFlag); process.exit(2); }
  if (args.length < 1 || args.length > 2) { console.error("usage: render.mjs <diagram.excalidraw> [out.png] [--svg-only] [--no-sandbox] [--overwrite]"); process.exit(2); }
  const out = args[1] || args[0].replace(/\.excalidraw(\.json)?$/i, "") + ".png";
  render(args[0], out, { png: !svgOnly, noSandbox, noClobber }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.issues.length || r.pngError ? 3 : 0);
  }, (e) => { console.error(e.message); process.exit(noClobber && /already exists/.test(e.message) ? 2 : 1); });
}
