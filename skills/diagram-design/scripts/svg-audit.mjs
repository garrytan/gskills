#!/usr/bin/env node
// Checks an SVG figure (a .svg file, or the inline <svg> blocks of an HTML
// file) for the faults a reader would hit: clipped or colliding labels, lines
// through text, type too small at the size it will be shown, weak contrast in
// light and dark colour sets, outside references and broken markup. It reads
// the source and estimates text extents; it opens no browser.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { blend, contrastRatio, estimateTextWidth, parseColor, parseCss, splitTop, toHex } from "../../../lib/css-audit.mjs";
import { EXIT_CODES, SkillError, runCli, writeFileAtomic } from "../../../lib/skill-cli.mjs";

const SKILL = "diagram-design";
export const AUDIT_VERSION = "2026-12-08";
const USAGE = [
  "usage: svg-audit.mjs <figure.svg|page.html> [--display-width <css px>] [--background <colour>]",
  "                     [--fail-on high|medium|low|none] [--disable <rule,...>] [--config <json>]",
  "                     [--out <report.json>] [--force] [--json]",
  "       svg-audit.mjs --rules [--json]",
  "       svg-audit.mjs --selftest [--json]",
].join("\n");
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_NODES = 20000;
const MAX_DEPTH = 200;
const MAX_PER_RULE = 40;
const RANK = { low: 1, medium: 2, high: 3 };

export const DEFAULT_CONFIG = Object.freeze({
  displayWidth: 720,
  minTextPx: 11,
  tinyTextPx: 9,
  contrastNormal: 4.5,
  contrastLarge: 3,
  minStrokeContrast: 3,
  overlapTolerance: 1,
  edgeTolerance: 0.5,
  minStrokePx: 0.5,
  maxLabels: 60,
  widthSafety: 1.04,
});

const R = (id, severity, title, fix) => Object.freeze({ id, severity, title, fix });
export const RULES = Object.freeze([
  R("svg/xml-malformed", "high", "Markup is not well-formed XML", "Close every element, quote every attribute and escape & and < in text."),
  R("svg/entity-declaration", "high", "Entity declarations in the document type", "Remove the internal DTD subset; write characters directly."),
  R("svg/no-viewbox", "high", "No viewBox", "Add viewBox=\"0 0 <width> <height>\" so the figure scales."),
  R("svg/out-of-viewbox", "high", "Content runs past the edge of the viewBox and will be clipped", "Move it inside, shorten the label, or enlarge the viewBox."),
  R("svg/text-overlap", "high", "Two labels overlap", "Move one label, shorten the text or add space between the shapes."),
  R("svg/label-overflow", "high", "A label is wider or taller than the shape it sits in", "Wrap the label onto more lines, shorten it or enlarge the shape."),
  R("svg/text-on-edge", "medium", "A label sits across the edge of a shape", "Move the label fully inside or fully outside the shape."),
  R("svg/line-through-text", "medium", "A line runs through a label", "Reroute the line, move the label off it, or set the label on an opaque chip."),
  R("svg/shape-overlap", "medium", "Two shapes partly overlap", "Separate them, or nest one fully inside the other."),
  R("svg/text-too-small", "medium", "Type too small at the size the figure is shown", "Raise the font size, or draw the figure on a smaller viewBox."),
  R("svg/low-contrast", "high", "Text contrast below WCAG AA", "Darken or lighten the text until it reaches 4.5:1 (3:1 for large type)."),
  R("svg/faint-connector", "medium", "Arrow or connector too faint against its background", "Give connectors at least 3:1 contrast with the background."),
  R("svg/hairline", "low", "Stroke thinner than half a pixel when shown", "Use a stroke of at least 0.75 at display size."),
  R("svg/external-ref", "high", "Reference to something outside the file", "Embed the asset as data or draw it inline; a figure must stand alone."),
  R("svg/script", "high", "Script or event handler in the figure", "Remove scripts and on* attributes; figures are static."),
  R("svg/foreign-object", "medium", "foreignObject content", "Set text with <text>; foreignObject does not render in image contexts."),
  R("svg/mojibake", "high", "Garbled characters in a label", "Re-save the source as UTF-8 and retype the damaged characters."),
  R("svg/no-title", "medium", "No accessible name", "Add a <title> as the first child of the <svg>, plus role=\"img\"."),
  R("svg/token-undefined", "high", "Custom property used but never defined", "Define it in the figure's own <style>, or add a fallback."),
  R("svg/token-missing-dark", "medium", "Colour token has no dark-mode value", "Set every colour token again inside the prefers-color-scheme: dark block."),
  R("svg/font-no-fallback", "low", "Font stack without a generic fallback", "End font-family with serif, sans-serif or monospace."),
  R("svg/too-dense", "low", "Very many labels for one figure", "Split the figure, or cut labels to the few a reader needs."),
]);
const RULE = new Map(RULES.map((r) => [r.id, r]));

// ------------------------------------------------------------------- XML

const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s, errors, line) => s.replace(/&([^;\s&<]*);?/g, (all, ref) => {
  if (all.endsWith(";")) {
    if (ENTITY[ref]) return ENTITY[ref];
    const m = /^#(x[0-9a-fA-F]+|\d+)$/.exec(ref);
    if (m) { try { return String.fromCodePoint(m[1][0] === "x" ? parseInt(m[1].slice(1), 16) : parseInt(m[1], 10)); } catch { /* fall through */ } }
  }
  errors.push({ line, message: "unescaped & or unknown entity: " + all.slice(0, 12) });
  return all;
});

// Small strict XML reader. Returns the root node and a list of errors; a node
// is { tag, attrs, children, line } and a text child is { text, line }.
export function parseXml(source) {
  const text = String(source ?? "");
  const errors = [];
  const top = { tag: "#document", attrs: {}, children: [], line: 1 };
  const stack = [top];
  let i = 0, line = 1, nodes = 0, entity = false;
  const skipTo = (end) => { for (; i < end; i++) if (text.charCodeAt(i) === 10) line++; };
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const raw = text.slice(i, lt < 0 ? text.length : lt);
    if (raw.trim()) {
      if (stack.length === 1) errors.push({ line, message: "text outside the root element" });
      else stack[stack.length - 1].children.push({ text: decode(raw, errors, line), line });
    }
    if (lt < 0) break;
    skipTo(lt);
    if (text.startsWith("<!--", i)) { const e = text.indexOf("-->", i + 4); if (e < 0) { errors.push({ line, message: "unclosed comment" }); break; } skipTo(e + 3); continue; }
    if (text.startsWith("<![CDATA[", i)) { const e = text.indexOf("]]>", i + 9); if (e < 0) { errors.push({ line, message: "unclosed CDATA" }); break; } stack[stack.length - 1].children.push({ text: text.slice(i + 9, e), line }); skipTo(e + 3); continue; }
    if (text.startsWith("<?", i)) { const e = text.indexOf("?>", i + 2); if (e < 0) { errors.push({ line, message: "unclosed processing instruction" }); break; } skipTo(e + 2); continue; }
    if (text.startsWith("<!", i)) {
      let e = text.indexOf(">", i);
      const open = text.indexOf("[", i);
      if (open >= 0 && open < e) { entity = true; const close = text.indexOf("]>", open); e = close < 0 ? text.length - 1 : close + 1; }
      if (/<!ENTITY/i.test(text.slice(i, e + 1))) entity = true;
      skipTo(e < 0 ? text.length : e + 1);
      continue;
    }
    const startLine = line;
    const m = /^<(\/?)([A-Za-z_][\w:.-]*)/.exec(text.slice(i, i + 200));
    if (!m) { errors.push({ line, message: "stray <" }); skipTo(i + 1); continue; }
    let k = i + m[0].length, quote = "";
    for (; k < text.length; k++) { const ch = text[k]; if (quote) { if (ch === quote) quote = ""; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === ">") break; else if (ch === "<") break; }
    if (text[k] !== ">") { errors.push({ line, message: "unclosed tag <" + m[2] }); skipTo(Math.min(text.length, k)); continue; }
    let body = text.slice(i + m[0].length, k);
    skipTo(k + 1);
    if (m[1]) {
      const open = stack[stack.length - 1];
      if (stack.length > 1 && open.tag === m[2]) stack.pop();
      else {
        errors.push({ line: startLine, message: "</" + m[2] + "> does not close <" + open.tag + ">" });
        const at = stack.map((s) => s.tag).lastIndexOf(m[2]);
        if (at > 0) stack.length = at;
      }
      continue;
    }
    const selfClose = /\/\s*$/.test(body);
    if (selfClose) body = body.replace(/\/\s*$/, "");
    const attrs = Object.create(null);
    const attrRe = /\s+([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
    let used = 0;
    for (let a = attrRe.exec(body); a; a = attrRe.exec(body)) {
      if (a[1] in attrs) errors.push({ line: startLine, message: "duplicate attribute " + a[1] });
      const value = a[2] ?? a[3];
      if (value.includes("<")) errors.push({ line: startLine, message: "unescaped < in attribute " + a[1] });
      attrs[a[1]] = decode(value, errors, startLine);
      used = attrRe.lastIndex;
    }
    const rest = body.slice(used);
    if (rest.trim()) errors.push({ line: startLine, message: "bad attribute syntax in <" + m[2] + ">: " + rest.trim().slice(0, 24) });
    const node = { tag: m[2], attrs, children: [], line: startLine, parent: stack[stack.length - 1] };
    if (stack.length === 1 && top.children.some((c) => c.tag)) errors.push({ line: startLine, message: "more than one root element" });
    stack[stack.length - 1].children.push(node);
    if (++nodes > MAX_NODES) { errors.push({ line, message: "more than " + MAX_NODES + " elements" }); break; }
    if (!selfClose) {
      if (stack.length > MAX_DEPTH) { errors.push({ line, message: "elements nested more than " + MAX_DEPTH + " deep" }); break; }
      stack.push(node);
    }
  }
  for (const open of stack.slice(1)) errors.push({ line: open.line, message: "<" + open.tag + "> is never closed" });
  return { root: top.children.find((c) => c.tag) ?? null, errors, entity };
}

// -------------------------------------------------------------- geometry

const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
const apply = (m, [x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const IDENT = [1, 0, 0, 1, 0, 0];
const nums = (s) => (String(s ?? "").match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);

function parseTransform(value) {
  let m = IDENT;
  for (const t of String(value ?? "").matchAll(/(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g)) {
    const a = nums(t[2]);
    let n = IDENT;
    if (t[1] === "matrix" && a.length === 6) n = a;
    else if (t[1] === "translate") n = [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0];
    else if (t[1] === "scale") n = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0];
    else if (t[1] === "rotate") {
      const r = ((a[0] ?? 0) * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
      n = [c, s, -s, c, 0, 0];
      if (a.length >= 3) n = mul(mul([1, 0, 0, 1, a[1], a[2]], n), [1, 0, 0, 1, -a[1], -a[2]]);
    } else if (t[1] === "skewX") n = [1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
    else if (t[1] === "skewY") n = [1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
    m = mul(m, n);
  }
  return m;
}

const boxOf = (pts) => {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const [x, y] of pts) { if (x < x1) x1 = x; if (y < y1) y1 = y; if (x > x2) x2 = x; if (y > y2) y2 = y; }
  return { x1, y1, x2, y2 };
};
const corners = (b) => [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]];
const area = (b) => Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
const inter = (a, b) => ({ x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), x2: Math.min(a.x2, b.x2), y2: Math.min(a.y2, b.y2) });
const contains = (o, i, tol = 0) => i.x1 >= o.x1 - tol && i.y1 >= o.y1 - tol && i.x2 <= o.x2 + tol && i.y2 <= o.y2 + tol;
const round = (n) => Math.round(n * 10) / 10;
const showBox = (b) => ({ x: round(b.x1), y: round(b.y1), width: round(b.x2 - b.x1), height: round(b.y2 - b.y1) });

function arcPoints(x1, y1, rx, ry, phi, large, sweep, x2, y2, n = 16) {
  if (!rx || !ry) return [[x2, y2]];
  const p = (phi * Math.PI) / 180, c = Math.cos(p), s = Math.sin(p);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const xp = c * dx + s * dy, yp = -s * dx + c * dy;
  rx = Math.abs(rx); ry = Math.abs(ry);
  const lam = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const sign = large === sweep ? -1 : 1;
  const co = sign * Math.sqrt(Math.max(0, (rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp) / (rx * rx * yp * yp + ry * ry * xp * xp)));
  const cxp = (co * rx * yp) / ry, cyp = (-co * ry * xp) / rx;
  const cx = c * cxp - s * cyp + (x1 + x2) / 2, cy = s * cxp + c * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => { const d = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return d; };
  const t1 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI; else if (sweep && dt < 0) dt += 2 * Math.PI;
  const out = [];
  for (let k = 1; k <= n; k++) { const t = t1 + (dt * k) / n; out.push([cx + rx * Math.cos(t) * c - ry * Math.sin(t) * s, cy + rx * Math.cos(t) * s + ry * Math.sin(t) * c]); }
  return out;
}

// Flattens path data to polylines. Returns { lines: [[points]], closed }.
export function pathPoints(d) {
  const toks = String(d ?? "").match(/[MmLlHhVvCcSsQqTtAaZz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  const lines = [];
  let cur = null, x = 0, y = 0, sx = 0, sy = 0, i = 0, cmd = "", closed = false, lcx = null, lcy = null;
  const n = () => Number(toks[i++]);
  const bez = (p0, p1, p2, p3) => { for (let k = 1; k <= 12; k++) { const t = k / 12, u = 1 - t; cur.push([u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0], u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]]); } };
  let guard = 0;
  while (i < toks.length && guard++ < 100000) {
    if (/[A-Za-z]/.test(toks[i])) cmd = toks[i++];
    else if (!cmd) break;
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === "Z") { if (cur) { cur.push([sx, sy]); closed = true; } x = sx; y = sy; cmd = ""; continue; }
    if (C === "M") { x = ox + n(); y = oy + n(); sx = x; sy = y; cur = [[x, y]]; lines.push(cur); cmd = rel ? "l" : "L"; lcx = null; continue; }
    if (!cur) { cur = [[x, y]]; lines.push(cur); }
    if (C === "L") { x = ox + n(); y = oy + n(); cur.push([x, y]); lcx = null; }
    else if (C === "H") { x = ox + n(); cur.push([x, y]); lcx = null; }
    else if (C === "V") { y = oy + n(); cur.push([x, y]); lcx = null; }
    else if (C === "C") { const p1 = [ox + n(), oy + n()], p2 = [ox + n(), oy + n()], p3 = [ox + n(), oy + n()]; bez([x, y], p1, p2, p3); [lcx, lcy] = p2; [x, y] = p3; }
    else if (C === "S") { const p1 = lcx === null ? [x, y] : [2 * x - lcx, 2 * y - lcy], p2 = [ox + n(), oy + n()], p3 = [ox + n(), oy + n()]; bez([x, y], p1, p2, p3); [lcx, lcy] = p2; [x, y] = p3; }
    else if (C === "Q") { const q = [ox + n(), oy + n()], p3 = [ox + n(), oy + n()]; bez([x, y], [x + (2 / 3) * (q[0] - x), y + (2 / 3) * (q[1] - y)], [p3[0] + (2 / 3) * (q[0] - p3[0]), p3[1] + (2 / 3) * (q[1] - p3[1])], p3); [lcx, lcy] = q; [x, y] = p3; }
    else if (C === "T") { const q = lcx === null ? [x, y] : [2 * x - lcx, 2 * y - lcy], p3 = [ox + n(), oy + n()]; bez([x, y], [x + (2 / 3) * (q[0] - x), y + (2 / 3) * (q[1] - y)], [p3[0] + (2 / 3) * (q[0] - p3[0]), p3[1] + (2 / 3) * (q[1] - p3[1])], p3); [lcx, lcy] = q; [x, y] = p3; }
    else if (C === "A") { const rx = n(), ry = n(), phi = n(), large = n(), sweep = n(), ex = ox + n(), ey = oy + n(); cur.push(...arcPoints(x, y, rx, ry, phi, large, sweep, ex, ey)); x = ex; y = ey; lcx = null; }
    else break;
    if (Number.isNaN(x) || Number.isNaN(y)) break;
  }
  return { lines: lines.filter((l) => l.length > 1 && l.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))), closed };
}

function segmentHitsBox(p, q, b) {
  let t0 = 0, t1 = 1;
  const dx = q[0] - p[0], dy = q[1] - p[1];
  for (const [pp, qq] of [[-dx, p[0] - b.x1], [dx, b.x2 - p[0]], [-dy, p[1] - b.y1], [dy, b.y2 - p[1]]]) {
    if (pp === 0) { if (qq < 0) return false; continue; }
    const r = qq / pp;
    if (pp < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return t1 - t0 > 1e-6;
}

// ----------------------------------------------------------------- audit

const INHERIT = new Set(["fill", "stroke", "stroke-width", "font-size", "font-weight", "font-family", "text-anchor", "letter-spacing", "text-transform", "dominant-baseline", "color", "visibility", "fill-opacity", "stroke-opacity"]);
const SKIP_SUBTREE = new Set(["defs", "clipPath", "mask", "marker", "symbol", "pattern", "linearGradient", "radialGradient", "filter", "style", "script", "title", "desc", "metadata"]);
const MOJIBAKE = /\uFFFD|\u00C3[\u0080-\u00BF]|\u00C2[\u00A0-\u00BF]|\u00E2\u20AC[\u0090-\u00BF\u2018-\u203A\u0153\u02DC]|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
const familyClass = (f) => (/mono|courier|consolas|menlo/i.test(f) ? "mono" : /sans|system-ui|helvetica|arial|inter|verdana/i.test(f) ? "sans" : /serif|georgia|times|palatino|garamond/i.test(f) ? "serif" : "sans");

function compileSelectors(sheet) {
  const out = [];
  let order = 0;
  for (const r of sheet.rules) {
    const dark = r.media.some((m) => /prefers-color-scheme\s*:\s*dark/i.test(m));
    const light = r.media.some((m) => /prefers-color-scheme\s*:\s*light/i.test(m));
    if (r.media.some((m) => !/prefers-color-scheme/i.test(m) && !/^@(layer|supports)/i.test(m))) continue;
    for (const sel of splitTop(r.selector, ",")) {
      const parts = sel.trim().split(/\s+/);
      if (parts.some((p) => /[>+~\[]/.test(p) || /:(?!root)/.test(p))) continue;
      const chain = parts.map((p) => ({ root: p === ":root", tag: /^[A-Za-z][\w-]*/.exec(p)?.[0] ?? null, classes: [...p.matchAll(/\.([\w-]+)/g)].map((m) => m[1]), id: /#([\w-]+)/.exec(p)?.[1] ?? null, any: p === "*" }));
      const spec = chain.reduce((n, c) => n + (c.id ? 10000 : 0) + c.classes.length * 100 + (c.tag ? 1 : 0), 0);
      out.push({ chain, spec, order: order++, decls: r.decls, mode: dark ? "dark" : light ? "light" : "any" });
    }
  }
  return out.sort((a, b) => a.spec - b.spec || a.order - b.order);
}

const matchesOne = (c, node) => c.any || ((c.root ? !node.parent?.tag || node.parent.tag === "#document" || node.tag === "svg" || node.tag === "html" : true) && (!c.tag || c.tag === node.tag) && (!c.id || c.id === node.attrs.id) && c.classes.every((k) => (node.attrs.class ?? "").split(/\s+/).includes(k)));
function matches(chain, node) {
  if (!matchesOne(chain[chain.length - 1], node)) return false;
  let at = node.parent;
  for (let k = chain.length - 2; k >= 0; k--) {
    while (at && at.tag && !matchesOne(chain[k], at)) at = at.parent;
    if (!at || !at.tag) return false;
    at = at.parent;
  }
  return true;
}

export function auditSvg(source, { file = "figure.svg", config = {}, disable = [], extraCss = "", lineOffset = 0, background } = {}) {
  const T = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(config ?? {})) if (Object.hasOwn(DEFAULT_CONFIG, k) && typeof v === "number" && Number.isFinite(v)) T[k] = v;
  const off = new Set([...(config?.disable ?? []), ...disable]);
  const findings = [];
  const seen = new Set(), perRule = new Map(), notListed = {};
  const add = (id, line, message, evidence = {}, severity) => {
    if (off.has(id)) return;
    const key = id + "|" + message;
    if (seen.has(key)) return;
    seen.add(key);
    perRule.set(id, (perRule.get(id) ?? 0) + 1);
    if (perRule.get(id) > MAX_PER_RULE) { notListed[id] = (notListed[id] ?? 0) + 1; return; }
    const meta = RULE.get(id);
    findings.push({ rule_id: id, severity: severity ?? meta.severity, file, line: line ? line + lineOffset : 0, message, fix: meta.fix, ...(Object.keys(evidence).length ? { evidence } : {}) });
  };
  const done = (extra = {}) => {
    findings.sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.line - b.line);
    const count = (s) => findings.filter((f) => f.severity === s).length;
    const summary = { high: count("high"), medium: count("medium"), low: count("low"), ...extra, ...(Object.keys(notListed).length ? { not_listed: notListed } : {}) };
    return { audit_version: AUDIT_VERSION, file, verdict: summary.high ? "fail" : summary.medium || summary.low ? "warn" : "clean", summary, findings, effective_config: { ...T, disable: [...off] } };
  };

  const { root, errors, entity } = parseXml(source);
  if (entity) add("svg/entity-declaration", 1, "The document type declares entities or an internal subset.");
  for (const e of errors.slice(0, 12)) add("svg/xml-malformed", e.line, "Line " + (e.line + lineOffset) + ": " + e.message + ".");
  if (!root || root.tag !== "svg") { if (!errors.length) add("svg/xml-malformed", 1, "The root element is not <svg>."); return done({ labels: 0, shapes: 0 }); }

  // Styles and tokens.
  const all = [];
  (function walk(n) { all.push(n); for (const c of n.children) if (c.tag) walk(c); })(root);
  const css = extraCss + "\n" + all.filter((n) => n.tag === "style").map((n) => n.children.map((c) => c.text ?? "").join("")).join("\n");
  const sheet = parseCss(css);
  const selectors = compileSelectors(sheet);
  const hasDark = selectors.some((s) => s.mode === "dark");
  const tokens = { light: new Map(), dark: new Map() };
  for (const s of selectors) for (const d of s.decls) if (d.prop.startsWith("--")) {
    if (s.mode !== "dark") tokens.light.set(d.prop, d.value);
    if (s.mode !== "light") tokens.dark.set(d.prop, d.value);
  }
  for (const n of all) for (const m of (n.attrs.style ?? "").matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) { tokens.light.set(m[1], m[2].trim()); if (!tokens.dark.has(m[1])) tokens.dark.set(m[1], m[2].trim()); }
  const darkOnly = new Set();
  for (const s of selectors) if (s.mode === "dark") for (const d of s.decls) if (d.prop.startsWith("--")) darkOnly.add(d.prop);

  const undefinedTokens = new Set(), usedColorTokens = new Set();
  const subst = (value, mode) => {
    let v = String(value), guard = 0;
    while (v.includes("var(") && guard++ < 12) {
      const at = v.indexOf("var(");
      let k = at + 4, d = 1;
      for (; k < v.length && d; k++) { if (v[k] === "(") d++; else if (v[k] === ")") d--; }
      const inner = v.slice(at + 4, k - 1), comma = inner.indexOf(",");
      const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
      const fallback = comma < 0 ? null : inner.slice(comma + 1).trim();
      const got = tokens[mode].get(name) ?? fallback;
      if (got == null) { undefinedTokens.add(name); return null; }
      v = v.slice(0, at) + got + v.slice(k);
    }
    return v;
  };
  for (const m of css.matchAll(/(?:fill|stroke|color|background(?:-color)?|stop-color)\s*:\s*var\(\s*(--[\w-]+)/g)) usedColorTokens.add(m[1]);

  const styleCache = new Map();
  const styleOf = (node, mode) => {
    const key = mode + ":" + all.indexOf(node);
    if (styleCache.has(key)) return styleCache.get(key);
    const st = {};
    const parent = node.parent?.tag && node.parent.tag !== "#document" ? styleOf(node.parent, mode) : {};
    for (const p of INHERIT) if (parent[p] !== undefined) st[p] = parent[p];
    for (const [k, v] of Object.entries(node.attrs)) if (/^(fill|stroke|stroke-width|font-size|font-weight|font-family|text-anchor|letter-spacing|opacity|display|visibility|dominant-baseline|fill-opacity|stroke-opacity|color|marker-end|marker-start)$/.test(k)) st[k] = v;
    for (const s of selectors) if ((s.mode === "any" || s.mode === mode) && matches(s.chain, node)) for (const d of s.decls) if (!d.prop.startsWith("--")) st[d.prop] = d.value;
    for (const part of (node.attrs.style ?? "").split(";")) { const c = part.indexOf(":"); if (c > 0 && !part.trim().startsWith("--")) st[part.slice(0, c).trim().toLowerCase()] = part.slice(c + 1).trim(); }
    styleCache.set(key, st);
    return st;
  };
  const paint = (value, st, mode) => {
    if (value == null) return undefined;
    const v = subst(value, mode);
    if (v == null) return null;
    const t = v.trim().toLowerCase();
    if (t === "none" || t === "transparent") return { none: true };
    if (t === "currentcolor") return paint(st.color ?? "#000", {}, mode);
    if (t.startsWith("url(")) return null;
    const c = parseColor(t);
    return c ? c : null;
  };
  // An opacity as 0 to 1; anything unset or unreadable is opaque, as in a browser.
  const opacityOf = (value, mode) => {
    const v = (subst(value ?? "1", mode) ?? "1").trim();
    const percent = v.endsWith("%"), raw = percent ? v.slice(0, -1) : v;
    const n = Number(raw);
    return !raw.trim() || !Number.isFinite(n) ? 1 : Math.min(1, Math.max(0, percent ? n / 100 : n));
  };
  const fillAlpha = (c, st, mode) => c.a * opacityOf(st["fill-opacity"], mode) * opacityOf(st.opacity, mode);
  const lengthOf = (value, mode, em = 16) => {
    if (value == null) return null;
    const v = (subst(value, mode) ?? "").trim();
    const m = /^(-?(?:\d+\.?\d*|\.\d+))(px|pt|em|rem|%)?$/.exec(v);
    if (!m) return null;
    const n = parseFloat(m[1]);
    return m[2] === "pt" ? (n * 4) / 3 : m[2] === "em" ? n * em : m[2] === "rem" ? n * 16 : m[2] === "%" ? (n / 100) * em : n;
  };

  // View box.
  const vb = nums(root.attrs.viewBox);
  let view = null;
  if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) view = { x1: vb[0], y1: vb[1], x2: vb[0] + vb[2], y2: vb[1] + vb[3] };
  else {
    add("svg/no-viewbox", root.line, "The <svg> has no usable viewBox.");
    const w = parseFloat(root.attrs.width), h = parseFloat(root.attrs.height);
    if (w > 0 && h > 0) view = { x1: 0, y1: 0, x2: w, y2: h };
  }
  const scale = view ? Math.min(T.displayWidth, view.x2 - view.x1) / (view.x2 - view.x1) : 1;

  // Walk drawables in paint order.
  const shapes = [], labels = [], strokes = [];
  let order = 0;
  (function draw(node, m, hidden) {
    if (SKIP_SUBTREE.has(node.tag)) return;
    const st = styleOf(node, "light");
    if (hidden || st.display === "none" || st.visibility === "hidden" || opacityOf(st.opacity, "light") === 0) return;
    if (node !== root && node.tag === "svg") return;
    if (node.attrs.transform) m = mul(m, parseTransform(node.attrs.transform));
    const a = node.attrs, f = (k, d = 0) => (a[k] === undefined ? d : parseFloat(a[k]));
    const idx = order++;
    const sw = (lengthOf(st["stroke-width"], "light") ?? 1) * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
    const hasStroke = st.stroke && !/^none$/i.test(String(st.stroke).trim());
    const hasFill = !/^none$/i.test(String(st.fill ?? "black").trim());
    const shape = (kind, pts, extra = {}) => shapes.push({ kind, node, order: idx, box: boxOf(pts.map((p) => apply(m, p))), hasFill, hasStroke, sw: hasStroke ? sw : 0, ...extra });
    if (node.tag === "rect") { const x = f("x"), y = f("y"), w = f("width"), h = f("height"); if (w > 0 && h > 0) shape("rect", [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]); }
    else if (node.tag === "circle" || node.tag === "ellipse") { const cx = f("cx"), cy = f("cy"), rx = node.tag === "circle" ? f("r") : f("rx"), ry = node.tag === "circle" ? f("r") : f("ry"); if (rx > 0 && ry > 0) shape("ellipse", [[cx - rx, cy - ry], [cx + rx, cy - ry], [cx + rx, cy + ry], [cx - rx, cy + ry]], { round: true }); }
    else if (node.tag === "line") { const pts = [[f("x1"), f("y1")], [f("x2"), f("y2")]].map((p) => apply(m, p)); strokes.push({ node, order: idx, lines: [pts], sw, box: boxOf(pts), hasStroke }); }
    else if (node.tag === "polyline" || node.tag === "polygon") {
      const n = nums(a.points), pts = [];
      for (let k = 0; k + 1 < n.length; k += 2) pts.push(apply(m, [n[k], n[k + 1]]));
      if (pts.length > 1) { if (node.tag === "polygon") { pts.push(pts[0]); shapes.push({ kind: "polygon", node, order: idx, box: boxOf(pts), hasFill, hasStroke, sw: hasStroke ? sw : 0 }); } if (hasStroke) strokes.push({ node, order: idx, lines: [pts], sw, box: boxOf(pts), hasStroke }); }
    } else if (node.tag === "path") {
      const pp = pathPoints(a.d);
      const lines = pp.lines.map((l) => l.map((p) => apply(m, p)));
      const flat = lines.flat();
      if (flat.length) {
        if (pp.closed && hasFill) shapes.push({ kind: "path", node, order: idx, box: boxOf(flat), hasFill, hasStroke, sw: hasStroke ? sw : 0, loose: true });
        if (hasStroke) strokes.push({ node, order: idx, lines, sw, box: boxOf(flat), hasStroke, closed: pp.closed });
      }
    } else if (node.tag === "image") { const x = f("x"), y = f("y"), w = f("width"), h = f("height"); if (w > 0 && h > 0) shape("image", [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], { hasFill: true }); }
    else if (node.tag === "text") {
      let cx = nums(a.x)[0] ?? 0, cy = nums(a.y)[0] ?? 0;
      const chunks = [];
      const push = (n, text, x, y, fresh) => {
        const s = styleOf(n, "light");
        const parentFs = n.parent && n.parent.tag !== "#document" ? lengthOf(styleOf(n.parent, "light")["font-size"], "light") ?? 16 : 16;
        const fs = lengthOf(s["font-size"], "light", parentFs) ?? 16;
        const last = chunks[chunks.length - 1];
        if (!fresh && last && last.node === n) { last.text += text; return; }
        if (!fresh && last) { last.text += text; return; }
        chunks.push({ node: n, text, x, y, fs, style: s });
      };
      for (const c of node.children) {
        if (c.text !== undefined) { if (c.text.trim()) push(node, c.text.replace(/\s+/g, " "), cx, cy, !chunks.length); continue; }
        if (c.tag !== "tspan") continue;
        const fresh = c.attrs.x !== undefined || c.attrs.y !== undefined || c.attrs.dy !== undefined;
        const s = styleOf(c, "light");
        const fs = lengthOf(s["font-size"], "light", lengthOf(styleOf(node, "light")["font-size"], "light") ?? 16) ?? 16;
        if (c.attrs.x !== undefined) cx = nums(c.attrs.x)[0] ?? cx;
        if (c.attrs.y !== undefined) cy = nums(c.attrs.y)[0] ?? cy;
        if (c.attrs.dy !== undefined) cy += lengthOf(String(c.attrs.dy).trim().split(/[\s,]+/)[0], "light", fs) ?? 0;
        if (c.attrs.dx !== undefined) cx += lengthOf(String(c.attrs.dx).trim().split(/[\s,]+/)[0], "light", fs) ?? 0;
        const t = c.children.map((k) => k.text ?? (k.tag === "tspan" ? k.children.map((q) => q.text ?? "").join("") : "")).join("").replace(/\s+/g, " ");
        if (t.trim()) push(c, t, cx, cy, fresh || !chunks.length);
      }
      for (const ch of chunks) {
        const s = ch.style, text = ch.text.trim();
        const shown = /uppercase/i.test(s["text-transform"] ?? "") ? text.toUpperCase() : text;
        const ls = lengthOf(s["letter-spacing"], "light", ch.fs) ?? 0;
        const weight = /bold/i.test(s["font-weight"] ?? "") ? 700 : parseInt(s["font-weight"] ?? "400", 10) || 400;
        const w = estimateTextWidth(shown, ch.fs, { family: familyClass(subst(s["font-family"] ?? "", "light") ?? ""), weight, letterSpacing: ls }) * T.widthSafety;
        const anchor = (s["text-anchor"] ?? "start").trim();
        const x0 = anchor === "middle" ? ch.x - w / 2 : anchor === "end" ? ch.x - w : ch.x;
        const base = (s["dominant-baseline"] ?? "").trim();
        const top = /middle|central/.test(base) ? ch.y - ch.fs * 0.5 : /hanging|text-before-edge/.test(base) ? ch.y : ch.y - ch.fs * 0.78;
        const bottom = /middle|central/.test(base) ? ch.y + ch.fs * 0.5 : /hanging|text-before-edge/.test(base) ? ch.y + ch.fs : ch.y + ch.fs * 0.2;
        const sc = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
        labels.push({ node: ch.node, textNode: node, order: idx, text, fs: ch.fs * sc, weight, box: boxOf(corners({ x1: x0, y1: top, x2: x0 + w, y2: bottom }).map((p) => apply(m, p))), family: s["font-family"] ?? "" });
      }
      return;
    } else if (node.tag === "foreignObject") { add("svg/foreign-object", node.line, "<foreignObject> on line " + (node.line + lineOffset) + "."); return; }
    for (const c of node.children) if (c.tag) draw(c, m, false);
  })(root, IDENT, false);

  // Document-level checks.
  for (const n of all) {
    if (n.tag === "script") add("svg/script", n.line, "<script> on line " + (n.line + lineOffset) + ".");
    for (const [k, v] of Object.entries(n.attrs)) {
      if (/^on[a-z]+$/i.test(k)) add("svg/script", n.line, "Event handler " + k + " on <" + n.tag + ">.");
      if (/^(href|xlink:href|src)$/.test(k) && !/^(#|data:)/i.test(v.trim()) && v.trim()) add("svg/external-ref", n.line, "<" + n.tag + " " + k + "> points outside the file: " + v.slice(0, 60) + ".", { target: v.slice(0, 120) });
      if (k !== "xmlns" && !k.startsWith("xmlns:") && /url\(\s*["']?(?!#|data:)[^)]+\)/i.test(v)) add("svg/external-ref", n.line, "<" + n.tag + " " + k + "> loads an outside resource.", { value: v.slice(0, 120) });
      if (/javascript:/i.test(v)) add("svg/script", n.line, "javascript: URL on <" + n.tag + ">.");
    }
  }
  if (/@import\b/i.test(css) || /url\(\s*["']?(?!#|data:)[^)"']+/i.test(css)) add("svg/external-ref", root.line, "The figure's CSS loads an outside resource (@import or url()).");
  if (!root.children.some((c) => c.tag === "title" && c.children.some((t) => (t.text ?? "").trim())) && !root.attrs["aria-label"] && !root.attrs["aria-labelledby"]) add("svg/no-title", root.line, "The figure has no <title> and no aria-label.");
  for (const m of css.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) if (!m[2] && !tokens.light.has(m[1])) undefinedTokens.add(m[1]);
  for (const n of all) for (const m of Object.values(n.attrs).join(" ").matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) if (!m[2] && !tokens.light.has(m[1])) undefinedTokens.add(m[1]);
  for (const name of undefinedTokens) add("svg/token-undefined", root.line, name + " is used but never defined.", { token: name });
  if (hasDark) { const missing = [...usedColorTokens].filter((t) => tokens.light.has(t) && !darkOnly.has(t)); if (missing.length) add("svg/token-missing-dark", root.line, "No dark-mode value for: " + missing.join(", ") + ".", { tokens: missing }); }
  const bare = (v) => !v.includes("var(") && !/(serif|sans-serif|monospace|system-ui|ui-[\w-]+|inherit)\s*$/i.test(v.trim());
  for (const s of selectors) for (const d of s.decls) if (d.prop === "font-family" && bare(d.value)) add("svg/font-no-fallback", root.line, "font-family \"" + d.value.slice(0, 50) + "\" has no generic fallback.");
  for (const n of all) { const v = n.attrs["font-family"] ?? /(?:^|;)\s*font-family\s*:\s*([^;]+)/i.exec(n.attrs.style ?? "")?.[1]; if (v && bare(v)) add("svg/font-no-fallback", n.line, "font-family \"" + v.trim().slice(0, 50) + "\" has no generic fallback."); }

  // Geometry checks.
  if (view) {
    for (const l of labels) if (!contains(view, l.box, T.edgeTolerance)) add("svg/out-of-viewbox", l.node.line, "\"" + clip(l.text) + "\" runs past the viewBox edge.", { text: clip(l.text), box: showBox(l.box) });
    for (const s of shapes) { const g = s.sw / 2; if (!contains(view, { x1: s.box.x1 - g, y1: s.box.y1 - g, x2: s.box.x2 + g, y2: s.box.y2 + g }, T.edgeTolerance + 0.01)) add("svg/out-of-viewbox", s.node.line, "<" + s.node.tag + "> on line " + (s.node.line + lineOffset) + " runs past the viewBox edge.", { box: showBox(s.box) }, "medium"); }
    for (const s of strokes) if (!contains(view, s.box, T.edgeTolerance + s.sw / 2)) add("svg/out-of-viewbox", s.node.line, "<" + s.node.tag + "> on line " + (s.node.line + lineOffset) + " runs past the viewBox edge.", { box: showBox(s.box) }, "medium");
  }
  const canvas = view ? area(view) : Infinity;
  for (let a = 0; a < labels.length; a++) for (let b = a + 1; b < labels.length; b++) {
    const i = inter(labels[a].box, labels[b].box);
    if (i.x2 - i.x1 > T.overlapTolerance && i.y2 - i.y1 > T.overlapTolerance) add("svg/text-overlap", labels[b].node.line, "\"" + clip(labels[a].text) + "\" and \"" + clip(labels[b].text) + "\" overlap.", { a: clip(labels[a].text), b: clip(labels[b].text), overlap: showBox(i) });
  }
  const holders = shapes.filter((s) => (s.kind === "rect" || s.kind === "ellipse" || s.kind === "polygon") && (s.hasFill || s.hasStroke) && area(s.box) < canvas * 0.9);
  for (const l of labels) {
    const cx = (l.box.x1 + l.box.x2) / 2, cy = (l.box.y1 + l.box.y2) / 2;
    const inside = (s) => s.round ? ((cx - (s.box.x1 + s.box.x2) / 2) / ((s.box.x2 - s.box.x1) / 2)) ** 2 + ((cy - (s.box.y1 + s.box.y2) / 2) / ((s.box.y2 - s.box.y1) / 2)) ** 2 <= 1 : cx >= s.box.x1 && cx <= s.box.x2 && cy >= s.box.y1 && cy <= s.box.y2;
    const home = holders.filter(inside).sort((p, q) => area(p.box) - area(q.box))[0];
    if (home) {
      const fits = home.round ? corners(l.box).every(([x, y]) => ((x - (home.box.x1 + home.box.x2) / 2) / ((home.box.x2 - home.box.x1) / 2)) ** 2 + ((y - (home.box.y1 + home.box.y2) / 2) / ((home.box.y2 - home.box.y1) / 2)) ** 2 <= 1.02) : contains(home.box, l.box, T.edgeTolerance);
      if (!fits) add("svg/label-overflow", l.node.line, "\"" + clip(l.text) + "\" does not fit inside its " + (home.round ? "circle" : "box") + ".", { text: clip(l.text), label: showBox(l.box), shape: showBox(home.box) });
    }
    for (const s of holders) {
      if (s === home || s.round || !s.hasStroke) continue;
      const i = inter(s.box, l.box);
      if (i.x2 - i.x1 > T.overlapTolerance && i.y2 - i.y1 > T.overlapTolerance && !contains(s.box, l.box, T.edgeTolerance) && !(home && contains(home.box, s.box, 0.01) && contains(s.box, l.box, 0.01))) {
        if (home && contains(s.box, home.box, T.edgeTolerance)) continue;
        add("svg/text-on-edge", l.node.line, "\"" + clip(l.text) + "\" crosses the edge of a shape.", { text: clip(l.text), label: showBox(l.box), shape: showBox(s.box) });
      }
    }
    const core = { x1: l.box.x1 + 1, x2: l.box.x2 - 1, y1: l.box.y1 + (l.box.y2 - l.box.y1) * 0.18, y2: l.box.y2 - (l.box.y2 - l.box.y1) * 0.18 };
    for (const s of strokes) {
      if (!s.hasStroke || s.order > l.order) continue;
      const i = inter(s.box, core);
      if (i.x2 < i.x1 || i.y2 < i.y1) continue;
      const masked = shapes.some((h) => h.order > s.order && h.order < l.order && h.hasFill && !h.loose && contains(h.box, core, 0.01));
      if (masked) continue;
      if (s.lines.some((line) => line.some((p, k) => k && segmentHitsBox(line[k - 1], p, core)))) add("svg/line-through-text", l.node.line, "A line runs through \"" + clip(l.text) + "\".", { text: clip(l.text), label: showBox(l.box), line: s.node.line + lineOffset });
    }
  }
  const boxes = shapes.filter((s) => s.kind === "rect" && (s.hasStroke || s.hasFill) && area(s.box) < canvas * 0.6 && s.box.x2 - s.box.x1 >= 12 && s.box.y2 - s.box.y1 >= 12);
  for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
    const A = boxes[a].box, B = boxes[b].box, i = inter(A, B);
    if (i.x2 - i.x1 > 2 && i.y2 - i.y1 > 2 && !contains(A, B, 0.5) && !contains(B, A, 0.5)) add("svg/shape-overlap", boxes[b].node.line, "Two boxes partly overlap (lines " + (boxes[a].node.line + lineOffset) + " and " + (boxes[b].node.line + lineOffset) + ").", { a: showBox(A), b: showBox(B) });
  }

  // Readability and colour, in each colour set the figure defines.
  for (const l of labels) {
    const px = l.fs * scale;
    if (px < T.minTextPx) add("svg/text-too-small", l.node.line, "\"" + clip(l.text) + "\" shows at " + round(px) + "px when the figure is " + Math.round(T.displayWidth) + "px wide; the floor is " + T.minTextPx + "px.", { text: clip(l.text), px: round(px) }, px < T.tinyTextPx ? "high" : undefined);
    if (MOJIBAKE.test(l.text)) add("svg/mojibake", l.node.line, "Garbled characters in \"" + clip(l.text) + "\".", { text: clip(l.text) });
  }
  for (const s of [...strokes, ...shapes]) if (s.hasStroke && s.sw * scale < T.minStrokePx && s.sw > 0) add("svg/hairline", s.node.line, "Stroke on line " + (s.node.line + lineOffset) + " shows at " + round(s.sw * scale) + "px.", {});
  // Lines stacked closely at the same size read as one label, so they count once.
  const byPlace = [...labels].sort((p, q) => p.box.y1 - q.box.y1);
  const blocks = [];
  for (const l of byPlace) {
    const home = blocks.find((b) => Math.abs(b.fs - l.fs) < 0.5 && l.box.y1 - b.y2 < l.fs * 0.9 && l.box.y1 >= b.y2 - l.fs * 0.6 && l.box.x1 < b.x2 && l.box.x2 > b.x1);
    if (home) { home.y2 = l.box.y2; home.x1 = Math.min(home.x1, l.box.x1); home.x2 = Math.max(home.x2, l.box.x2); }
    else blocks.push({ fs: l.fs, x1: l.box.x1, x2: l.box.x2, y2: l.box.y2 });
  }
  if (blocks.length > T.maxLabels) add("svg/too-dense", root.line, blocks.length + " labels in one figure.", { labels: blocks.length });
  const unchecked = { contrast: 0 };
  const rootStyle = styleOf(root, "light");
  for (const mode of hasDark ? ["light", "dark"] : ["light"]) {
    const pageBg = parseColor(background ?? "") ?? (() => { const b = paint(styleOf(root, mode).background ?? styleOf(root, mode)["background-color"], rootStyle, mode); return b && !b.none ? b : null; })() ?? (mode === "dark" ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 });
    const under = (x, y, before) => {
      let bg = pageBg;
      for (const s of shapes) {
        if (s.order >= before || !s.hasFill || s.loose) continue;
        if (x < s.box.x1 || x > s.box.x2 || y < s.box.y1 || y > s.box.y2) continue;
        const st = styleOf(s.node, mode);
        const c = s.kind === "image" ? null : paint(st.fill ?? "#000", st, mode);
        if (c === null) { bg = null; continue; }
        if (c.none) continue;
        const alpha = fillAlpha(c, st, mode);
        bg = bg ? blend({ ...c, a: alpha }, bg) : alpha >= 0.99 ? { ...c, a: 1 } : null;
      }
      return bg;
    };
    for (const l of labels) {
      const st = styleOf(l.node, mode);
      const fg = paint(st.fill ?? "#000", st, mode);
      const bg = under((l.box.x1 + l.box.x2) / 2, (l.box.y1 + l.box.y2) / 2, l.order);
      const alpha = fg && !fg.none ? fillAlpha(fg, st, mode) : 0;
      if (!alpha || !bg) { unchecked.contrast++; continue; }
      const ratio = contrastRatio({ ...fg, a: alpha }, bg);
      const px = l.fs * scale, need = px >= 24 || (px >= 18.66 && l.weight >= 700) ? T.contrastLarge : T.contrastNormal;
      if (ratio < need) add("svg/low-contrast", l.node.line, "\"" + clip(l.text) + "\" is " + toHex(fg) + " on " + toHex(bg) + (hasDark ? " in the " + mode + " colour set" : "") + ": " + ratio.toFixed(2) + ":1, needs " + need + ":1.", { text: clip(l.text), mode, foreground: toHex(fg), background: toHex(bg), ratio: Number(ratio.toFixed(2)) });
    }
    for (const s of strokes) {
      const st = styleOf(s.node, mode);
      if (!(st["marker-end"] || st["marker-start"] || /edge|arrow|connector|link|flow/i.test(s.node.attrs.class ?? ""))) continue;
      const fg = paint(st.stroke, st, mode);
      const mid = s.lines[0][Math.floor(s.lines[0].length / 2)];
      const bg = under(mid[0], mid[1], s.order);
      if (!fg || fg.none || !bg) continue;
      const ratio = contrastRatio(fg, bg);
      if (ratio < T.minStrokeContrast) add("svg/faint-connector", s.node.line, "Connector on line " + (s.node.line + lineOffset) + " is " + toHex(fg) + " on " + toHex(bg) + (hasDark ? " in the " + mode + " colour set" : "") + ": " + ratio.toFixed(2) + ":1.", { mode, stroke: toHex(fg), background: toHex(bg), ratio: Number(ratio.toFixed(2)) });
    }
  }
  return done({ labels: labels.length, shapes: shapes.length, connectors: strokes.length, colour_sets: hasDark ? ["light", "dark"] : ["light"], display_scale: round(scale * 100) / 100, ...(unchecked.contrast ? { contrast_unchecked: unchecked.contrast } : {}) });
}

// Audits a .svg file's text, or every inline <svg> of an HTML document.
export function auditFigureText(text, { file, ...opts } = {}) {
  let head = text.slice(0, 65536).trimStart();
  while (head.startsWith("<!--") && head.includes("-->")) head = head.slice(head.indexOf("-->") + 3).trimStart();
  if (/^(<\?xml\b|<!DOCTYPE\s+svg\b|<svg[\s>])/i.test(head) || /\.svg$/i.test(file ?? "")) return { file, figures: [auditSvg(text, { file, ...opts })] };
  const figures = [];
  const styles = [...text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)];
  const re = /<svg\b[\s\S]*?<\/svg>/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const before = text.slice(0, m.index);
    const outer = styles.filter((s) => s.index < m.index || s.index > m.index + m[0].length).map((s) => s[1]).join("\n").replace(/\bhtml\b|\bbody\b/g, ":root");
    figures.push(auditSvg(m[0], { file, ...opts, extraCss: outer, lineOffset: before.split("\n").length - 1 }));
  }
  return { file, figures };
}

const clip = (s, n = 48) => (s.length > n ? s.slice(0, n - 1) + "\u2026" : s);

export function formatAudit(result) {
  const lines = [];
  result.figures.forEach((fig, i) => {
    const s = fig.summary;
    lines.push((result.figures.length > 1 ? "Figure " + (i + 1) + " of " : "") + result.file + ": " + fig.verdict + " (" + s.high + " high, " + s.medium + " medium, " + s.low + " low; " + (s.labels ?? 0) + " labels, " + (s.shapes ?? 0) + " shapes" + (s.colour_sets ? ", colour sets: " + s.colour_sets.join(" + ") : "") + ")");
    for (const f of fig.findings) lines.push("  " + f.severity.toUpperCase().padEnd(6) + " " + f.rule_id + (f.line ? "  line " + f.line : "") + "\n         " + f.message + "\n         Fix: " + f.fix);
    for (const [id, n] of Object.entries(s.not_listed ?? {})) lines.push("  " + n + " more " + id + " findings are not listed; the first " + MAX_PER_RULE + " are.");
    if (s.contrast_unchecked) lines.push("  Contrast not checked for " + s.contrast_unchecked + " labels (fully see-through text, or a gradient, image or unresolved colour); look at those yourself.");
  });
  if (!result.figures.length) lines.push(result.file + ": no <svg> found");
  return lines.join("\n") + "\n";
}

const usage = (message, fix = USAGE) => new SkillError("GSKILLS_SVG_USAGE", message, { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix });

export function readFigure(path) {
  let st;
  try { st = statSync(path); } catch { throw new SkillError("GSKILLS_SVG_NOT_FOUND", "No such file: " + path, { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix: "Pass the path of an .svg or .html file that exists." }); }
  if (!st.isFile() || st.size > MAX_BYTES) throw new SkillError("GSKILLS_SVG_TOO_LARGE", "Not a file of " + MAX_BYTES + " bytes or less: " + path, { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix: "Pass one figure file; split very large documents." });
  return readFileSync(path, "utf8");
}

export function loadConfig(path) {
  if (!path) return {};
  try { const c = JSON.parse(readFileSync(resolve(path), "utf8")); if (c && typeof c === "object" && !Array.isArray(c)) return c; } catch { /* reported below */ }
  throw new SkillError("GSKILLS_SVG_CONFIG_INVALID", "Cannot read a JSON object from the config file: " + path, { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix: "Pass --config a JSON file of thresholds, such as {\"minTextPx\": 12}." });
}

export function exitFor(figures, failOn = "high") {
  const all = figures.flatMap((f) => f.findings);
  if (failOn !== "none" && all.some((f) => RANK[f.severity] >= RANK[failOn])) return EXIT_CODES.FINDINGS;
  return all.length ? EXIT_CODES.WARNINGS : EXIT_CODES.OK;
}

async function main({ flags, positionals }) {
  if (flags.rules) {
    const rows = RULES.map((r) => ({ rule_id: r.id, severity: r.severity, title: r.title, fix: r.fix }));
    return { data: { ok: true, skill: SKILL, audit_version: AUDIT_VERSION, rules: rows }, text: rows.map((r) => r.rule_id.padEnd(26) + r.severity.padEnd(8) + r.title).join("\n") + "\n" };
  }
  if (positionals.length !== 1) throw usage("Name one .svg or .html file to audit.");
  const failOn = flags["fail-on"] ?? "high";
  if (!["high", "medium", "low", "none"].includes(failOn)) throw usage("--fail-on takes high, medium, low or none.");
  if (flags.background && !parseColor(flags.background)) throw usage("--background takes a colour such as #ffffff.");
  const config = loadConfig(flags.config);
  if (flags["display-width"] !== undefined) { if (!(flags["display-width"] >= 120)) throw usage("--display-width takes the width in CSS pixels the figure is shown at, 120 or more."); config.displayWidth = flags["display-width"]; }
  const bad = flags.disable.filter((id) => !RULE.has(id));
  if (bad.length) throw usage("Unknown rule id: " + bad.join(", "), "Run svg-audit.mjs --rules for the list.");
  const file = positionals[0];
  const result = auditFigureText(readFigure(file), { file, config, disable: flags.disable, background: flags.background });
  if (!result.figures.length) throw new SkillError("GSKILLS_SVG_NO_FIGURE", "No <svg> element found in " + file, { skill: SKILL, exitCode: EXIT_CODES.UNAVAILABLE, fix: "Pass an .svg file, or an HTML file with an inline <svg>." });
  const exitCode = exitFor(result.figures, failOn);
  const data = { ok: exitCode !== EXIT_CODES.FINDINGS, skill: SKILL, ...result, fail_on: failOn };
  if (flags.out) data.report = writeFileAtomic(resolve(flags.out), JSON.stringify(data, null, 2) + "\n", { force: flags.force, skill: SKILL }).path;
  return { data, text: formatAudit(result) + (data.report ? "Report written to " + data.report + "\n" : ""), exitCode };
}

const svg = (body, attrs = 'viewBox="0 0 400 200"') => '<svg xmlns="http://www.w3.org/2000/svg" ' + attrs + '><title>t</title>' + body + "</svg>";
const fired = (text, id, opts) => auditSvg(text, opts).findings.some((f) => f.rule_id === id);
const expect = (name, text, id, opts) => ({ name, run: () => (fired(text, id, opts) ? { detail: id } : { ok: false, reason: id + " did not fire" }) });
export const SELFTEST = [
  { name: "a clean figure has no finding", run: () => { const r = auditSvg(svg('<rect x="20" y="20" width="160" height="60" fill="#ffffff" stroke="#333333"/><text x="100" y="56" text-anchor="middle" font-size="16" font-family="Arial, sans-serif" fill="#111111">Queue</text>')); return r.findings.length ? { ok: false, reason: r.findings.map((f) => f.rule_id).join(", ") } : { detail: "clean" }; } },
  expect("overlapping labels are found", svg('<text x="20" y="40" font-size="16">Order received</text><text x="60" y="44" font-size="16">Payment taken</text>'), "svg/text-overlap"),
  expect("a label wider than its box is found", svg('<rect x="20" y="20" width="60" height="40" fill="none" stroke="#333"/><text x="50" y="45" text-anchor="middle" font-size="16">Reconciliation</text>'), "svg/label-overflow"),
  expect("text past the viewBox is found", svg('<text x="330" y="40" font-size="16">Fulfilment centre</text>'), "svg/out-of-viewbox"),
  expect("small type is found", svg('<text x="20" y="40" font-size="12">note</text>', 'viewBox="0 0 1600 800"'), "svg/text-too-small"),
  expect("weak contrast is found", svg('<text x="20" y="40" font-size="16" fill="#bbbbbb">Pending</text>'), "svg/low-contrast"),
  expect("a line through a label is found", svg('<line x1="0" y1="35" x2="300" y2="35" stroke="#333"/><text x="20" y="40" font-size="16">Retry</text>'), "svg/line-through-text"),
  expect("an outside reference is found", svg('<image href="https://example.com/a.png" x="0" y="0" width="10" height="10"/>'), "svg/external-ref"),
  expect("a script is found", svg("<script>1</script>"), "svg/script"),
  expect("broken markup is found", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g><text>a</g></svg>', "svg/xml-malformed"),
  expect("a missing viewBox is found", '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><title>t</title></svg>', "svg/no-viewbox"),
  expect("garbled text is found", svg('<text x="20" y="40" font-size="16">caf\u00C3\u00A9</text>'), "svg/mojibake"),
  expect("an undefined token is found", svg('<style>.a{fill:var(--ink)}</style><text class="a" x="20" y="40" font-size="16">Ink</text>'), "svg/token-undefined"),
  expect("a dark colour set is checked too", svg('<style>svg{--ink:#111111;--paper:#ffffff}@media (prefers-color-scheme: dark){svg{--paper:#111111}}.bg{fill:var(--paper)}.a{fill:var(--ink)}</style><rect class="bg" width="400" height="200"/><text class="a" x="20" y="40" font-size="16">Ink</text>'), "svg/low-contrast"),
];

const invoked = (() => { try { return process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (invoked) process.exitCode = await runCli({ skill: SKILL, spec: { out: { type: "string" }, rules: { type: "boolean" }, background: { type: "string" }, "display-width": { type: "number" } }, usage: USAGE, main, selftest: SELFTEST });
