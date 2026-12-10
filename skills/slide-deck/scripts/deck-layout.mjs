// Slide layout for deck-tool.mjs. A deck description becomes a list of slides,
// each a list of positioned elements on a 960 x 540 point canvas (16:9). The
// .pptx writer and the HTML writer both draw from this one model, and the
// linter measures it, so the two outputs match and nothing is checked by eye
// alone. Text extents are estimates for common system faces.
import { contrastRatio, estimateTextWidth, parseColor, toHex, wrapText } from "../../../lib/css-audit.mjs";
import { schemaError } from "../../../lib/skill-cli.mjs";

export const SKILL = "slide-deck";
export const CANVAS = Object.freeze({ w: 960, h: 540 });
const M = 64, INNER = CANVAS.w - 2 * M, FOOT_Y = CANVAS.h - 44, BODY_BOTTOM = CANVAS.h - 64;
const SAFETY = 1.08;
export const SCALE = Object.freeze([12, 14, 16, 20, 24, 30, 40, 52]);
export const KINDS = Object.freeze({
  title: "Cover. Fields: title, subtitle?, kicker?",
  section: "Divider between parts. Fields: title, kicker?",
  bullets: "A heading and up to six points. Fields: title, bullets[] (text, or {text, sub[]}), kicker?",
  "two-column": "Two lists side by side. Fields: title, left{heading?, bullets[]}, right{heading?, bullets[]}",
  statement: "One sentence, large. Fields: text, attribution?",
  metrics: "One to four big numbers. Fields: title, metrics[{value, label}]",
  image: "A picture with a caption. Fields: title, image (PNG or JPEG path), alt, caption?, bullets?",
  table: "A small table. Fields: title, columns[], rows[][]",
  closing: "Last slide. Fields: title, text?",
});

const mix = (a, b, t) => ({ r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t, a: 1 });
function readable(hex, bg, toward) {
  let c = parseColor(hex);
  for (let i = 0; i < 24 && contrastRatio(c, parseColor(bg)) < 4.6; i++) c = mix(c, parseColor(toward), 0.1);
  return toHex(c);
}

const BASE = {
  paper: { heading: "Georgia", body: "Arial", serifHeading: true, normal: { bg: "#fbfaf7", ink: "#1b1a17", muted: "#5a574f", rule: "#d8d4ca", accent: "#b4381b" }, inverse: { bg: "#1b1a17", ink: "#f6f3ec", muted: "#bcb7ab", rule: "#45423c", accent: "#ff9166" } },
  ink: { heading: "Georgia", body: "Arial", serifHeading: true, normal: { bg: "#161513", ink: "#f1eee7", muted: "#b9b4a8", rule: "#3b3934", accent: "#ff9166" }, inverse: { bg: "#f1eee7", ink: "#161513", muted: "#57544c", rule: "#cfcbc0", accent: "#a83318" } },
  plain: { heading: "Arial", body: "Arial", serifHeading: false, normal: { bg: "#ffffff", ink: "#111111", muted: "#555555", rule: "#d9d9d9", accent: "#1f4fd8" }, inverse: { bg: "#111111", ink: "#ffffff", muted: "#bdbdbd", rule: "#444444", accent: "#8fb0ff" } },
};

// The width class of a named face: serif faces set a little wider, fixed-width ones wider still.
export const familyOf = (face) => (/courier|consolas|menlo|monaco|mono/i.test(face ?? "") ? "mono" : /georgia|times|palatino|garamond|cambria|baskerville|bookman|charter|serif/i.test(face ?? "") && !/sans/i.test(face) ? "serif" : "sans");

export function resolveTheme(name = "paper", { accent, fonts } = {}) {
  const b = BASE[name];
  const light = (bg) => contrastRatio(parseColor("#000000"), parseColor(bg)) > 10;
  const pal = (p) => (accent ? { ...p, accent: readable(accent, p.bg, light(p.bg) ? "#000000" : "#ffffff") } : { ...p });
  const heading = fonts?.heading ?? b.heading, body = fonts?.body ?? b.body;
  return { name, heading, body, headingFamily: familyOf(heading), bodyFamily: familyOf(body), normal: pal(b.normal), inverse: pal(b.inverse) };
}

// ------------------------------------------------------------ validation

const bad = (pointer, expected, received, example) => schemaError({ skill: SKILL, pointer, expected, received: received === undefined ? "nothing" : typeof received === "string" ? JSON.stringify(received.slice(0, 40)) : Array.isArray(received) ? "a list of " + received.length : typeof received, example });
function str(v, pointer, max, optional = false) {
  if (v === undefined || v === null || v === "") { if (optional) return ""; throw bad(pointer, "text of 1 to " + max + " characters", v); }
  if (typeof v !== "string" || v.trim().length > max) throw bad(pointer, "text of 1 to " + max + " characters", v);
  return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").replace(/[ \t]+/g, " ").trim();
}
function arr(v, pointer, min, max, what) {
  if (!Array.isArray(v) || v.length < min || v.length > max) throw bad(pointer, min + " to " + max + " " + what, v);
  return v;
}
function bullets(v, pointer, min = 1) {
  return arr(v, pointer, min, 12, "points").map((b, i) => {
    const p = pointer + "/" + i;
    if (typeof b === "string") return { text: str(b, p, 300), sub: [] };
    if (!b || typeof b !== "object") throw bad(p, "text, or {text, sub}", b, '"Revenue grew 12%"');
    return { text: str(b.text, p + "/text", 300), sub: b.sub === undefined ? [] : arr(b.sub, p + "/sub", 0, 6, "sub-points").map((s, k) => str(s, p + "/sub/" + k, 200)) };
  });
}

export function validateSpec(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("/", "a JSON object with a slides list", raw, '{"title": "Q3 review", "slides": [{"kind": "title", "title": "Q3 review"}]}');
  const theme = raw.theme ?? "paper";
  if (!Object.hasOwn(BASE, theme)) throw bad("/theme", "one of " + Object.keys(BASE).join(", "), raw.theme, '"paper"');
  if (raw.accent !== undefined && (typeof raw.accent !== "string" || !/^#[0-9a-f]{6}$/i.test(raw.accent))) throw bad("/accent", "a colour as #rrggbb", raw.accent, '"#1f4fd8"');
  const fonts = {};
  for (const k of ["heading", "body"]) if (raw.fonts?.[k] !== undefined) { if (typeof raw.fonts[k] !== "string" || !/^[A-Za-z0-9 ]{1,40}$/.test(raw.fonts[k])) throw bad("/fonts/" + k, "one font name in letters, digits and spaces", raw.fonts[k], '"Georgia"'); fonts[k] = raw.fonts[k]; }
  const lang = raw.lang ?? "en";
  if (typeof lang !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang)) throw bad("/lang", "a language tag such as en or pt-BR", raw.lang);
  const spec = { title: str(raw.title, "/title", 120, true), author: str(raw.author, "/author", 80, true), date: str(raw.date, "/date", 40, true), footer: str(raw.footer, "/footer", 80, true), created: raw.created, theme, accent: raw.accent, fonts, lang };
  if (spec.created !== undefined && (typeof spec.created !== "string" || Number.isNaN(Date.parse(spec.created)))) throw bad("/created", "an ISO date and time", raw.created, '"2026-01-15T09:00:00Z"');
  spec.slides = arr(raw.slides, "/slides", 1, 60, "slides").map((s, i) => {
    const p = "/slides/" + i;
    if (!s || typeof s !== "object" || !Object.hasOwn(KINDS, s.kind)) throw bad(p + "/kind", "one of " + Object.keys(KINDS).join(", "), s?.kind, '"bullets"');
    const out = { kind: s.kind, kicker: str(s.kicker, p + "/kicker", 48, true), notes: str(s.notes, p + "/notes", 4000, true) };
    if (s.kind === "statement") { out.text = str(s.text, p + "/text", 260); out.attribution = str(s.attribution, p + "/attribution", 100, true); return out; }
    out.title = str(s.title, p + "/title", 120);
    if (s.kind === "title") out.subtitle = str(s.subtitle, p + "/subtitle", 200, true);
    else if (s.kind === "closing") out.text = str(s.text, p + "/text", 300, true);
    else if (s.kind === "bullets") out.bullets = bullets(s.bullets, p + "/bullets");
    else if (s.kind === "two-column") for (const side of ["left", "right"]) { if (!s[side] || typeof s[side] !== "object") throw bad(p + "/" + side, "an object with bullets", s[side], '{"heading": "Before", "bullets": ["Manual"]}'); out[side] = { heading: str(s[side].heading, p + "/" + side + "/heading", 60, true), bullets: bullets(s[side].bullets, p + "/" + side + "/bullets") }; }
    else if (s.kind === "metrics") out.metrics = arr(s.metrics, p + "/metrics", 1, 4, "metrics").map((m, k) => ({ value: str(m?.value, p + "/metrics/" + k + "/value", 12), label: str(m?.label, p + "/metrics/" + k + "/label", 90) }));
    else if (s.kind === "image") { out.image = str(s.image, p + "/image", 400); out.alt = str(s.alt, p + "/alt", 300, true); out.caption = str(s.caption, p + "/caption", 200, true); out.bullets = s.bullets === undefined ? [] : bullets(s.bullets, p + "/bullets", 0); }
    else if (s.kind === "table") {
      out.columns = arr(s.columns, p + "/columns", 2, 8, "columns").map((c, k) => str(c, p + "/columns/" + k, 40));
      out.rows = arr(s.rows, p + "/rows", 1, 12, "rows").map((r, k) => arr(r, p + "/rows/" + k, out.columns.length, out.columns.length, "cells (one per column)").map((c, j) => str(String(c ?? ""), p + "/rows/" + k + "/" + j, 80, true)));
    }
    return out;
  });
  return spec;
}

// ---------------------------------------------------------------- layout

// Splits **bold** spans into runs.
export function runsOf(text) {
  const runs = [];
  for (const part of String(text).split(/(\*\*[^*]+\*\*)/)) { if (!part) continue; const m = /^\*\*([^*]+)\*\*$/.exec(part); runs.push(m ? { text: m[1], bold: true } : { text: part }); }
  return runs.length ? runs : [{ text: "" }];
}
const plain = (text) => runsOf(text).map((r) => r.text).join("");

export function measurePara(p, width, theme) {
  const family = p.font === "heading" ? theme.headingFamily : theme.bodyFamily;
  const text = p.caps ? plain(p.text).toUpperCase() : plain(p.text);
  // A word wider than the box is cut where it runs out of room, as slide apps and browsers do.
  // A paragraph with any bold run is measured as bold: the wider guess is the safe one.
  const opts = { family, weight: p.bold || /\*\*[^*]+\*\*/.test(p.text) ? 700 : 400, letterSpacing: p.tracking ?? 0, breakLong: true };
  const lines = wrapText(text, (width - (p.indent ?? 0)) / SAFETY, p.size, opts);
  return { lines: lines.length, widest: Math.max(...lines.map((l) => estimateTextWidth(l, p.size, opts) * SAFETY)) + (p.indent ?? 0) };
}

export function measureText(el, theme) {
  let h = 0, widest = 0;
  el.paras.forEach((p, i) => { const m = measurePara(p, el.w, theme); p.lines = m.lines; h += (i ? p.before ?? 0 : 0) + m.lines * p.lh; widest = Math.max(widest, m.widest); });
  return { h, widest };
}

const para = (text, size, o = {}) => ({ text, size, lh: o.lh ?? Math.round(size * (o.font === "heading" ? 1.14 : 1.32)), font: o.font ?? "body", bold: Boolean(o.bold), italic: Boolean(o.italic), color: o.color ?? "ink", align: o.align ?? "l", before: o.before ?? 0, bullet: o.bullet ?? null, indent: o.indent ?? 0, caps: Boolean(o.caps), tracking: o.tracking ?? 0 });

function bulletParas(items, size) {
  const out = [];
  const sub = size >= 20 ? 16 : 14;
  items.forEach((b, i) => {
    out.push(para(b.text, size, { bullet: { char: "\u2013", color: "accent" }, indent: 28, before: i ? 12 : 0 }));
    for (const s of b.sub) out.push(para(s, sub, { bullet: { char: "\u00b7", color: "muted" }, indent: 52, before: 4, color: "muted" }));
  });
  return out;
}

export function layoutDeck(spec, { images = new Map() } = {}) {
  const theme = resolveTheme(spec.theme, { accent: spec.accent, fonts: spec.fonts });
  const slides = spec.slides.map((s, index) => {
    const inverse = s.kind === "section";
    const els = [];
    const text = (role, x, y, w, h, paras, o = {}) => { const el = { kind: "text", role, x, y, w, h, paras, ph: o.ph ?? null, anchor: o.anchor ?? "t" }; const m = measureText(el, theme); el.textH = m.h; el.textW = m.widest; els.push(el); return el; };
    // Tries each size in turn; keeps the first whose text fits the box.
    const fit = (role, x, y, w, h, sizes, make, o) => {
      let el;
      for (const size of sizes) { if (el) els.pop(); el = text(role, x, y, w, h, make(size), o); if (el.textH <= h + 0.5) break; }
      return el;
    };
    const rect = (x, y, w, h, fill) => els.push({ kind: "rect", x, y, w, h, fill });
    const chrome = () => {
      if (spec.footer) text("small", M, FOOT_Y, INNER - 80, 16, [para(spec.footer, 12, { color: "muted", lh: 16 })]);
      text("small", CANVAS.w - M - 60, FOOT_Y, 60, 16, [para(String(index + 1), 12, { color: "muted", align: "r", lh: 16 })], { field: "slidenum" }).field = "slidenum";
    };
    // Accent rule, kicker and heading; returns the y where the body starts.
    const heading = (ph = "title") => {
      rect(M, 48, 40, 3, "accent");
      let y = 64;
      if (s.kicker) { text("small", M, y, INNER, 16, [para(s.kicker, 12, { color: "accent", bold: true, caps: true, tracking: 1.2, lh: 16 })]); y += 24; }
      const t = fit("title", M, y, INNER, 70, [30, 24], (size) => [para(s.title, size, { font: "heading", bold: true })], { ph });
      return y + Math.max(t.textH, 34) + 28;
    };

    if (s.kind === "title" || s.kind === "closing") {
      rect(M, 150, 56, 4, "accent");
      let y = 176;
      if (s.kicker) { text("small", M, y, INNER, 16, [para(s.kicker, 12, { color: "accent", bold: true, caps: true, tracking: 1.2, lh: 16 })]); y += 28; }
      const big = s.kind === "title" ? [52, 40] : [40, 30];
      const t = fit("title", M, y, INNER - 96, 2 * Math.round(big[0] * 1.14), big, (size) => [para(s.title, size, { font: "heading", bold: true, lh: Math.round(size * 1.1) })], { ph: s.kind === "title" ? "ctrTitle" : "title" });
      y += t.textH + 20;
      const sub = s.kind === "title" ? s.subtitle : s.text;
      if (sub) text("subtitle", M, y, INNER - 160, 84, [para(sub, 20, { color: "muted" })], { ph: s.kind === "title" ? "subTitle" : null });
      const meta = s.kind === "title" ? [spec.author, spec.date].filter(Boolean).join("  \u00b7  ") : "";
      if (meta) text("small", M, CANVAS.h - 80, INNER, 20, [para(meta, 14, { color: "muted", lh: 20 })]);
    } else if (s.kind === "section") {
      rect(M, 196, 56, 4, "accent");
      let y = 220;
      if (s.kicker) { text("small", M, y, INNER, 16, [para(s.kicker, 12, { color: "accent", bold: true, caps: true, tracking: 1.2, lh: 16 })]); y += 28; }
      fit("title", M, y, INNER - 96, 140, [40, 30], (size) => [para(s.title, size, { font: "heading", bold: true, lh: Math.round(size * 1.12) })], { ph: "title" });
    } else if (s.kind === "statement") {
      const probe = fit("statement", M, 0, INNER - 64, 300, [40, 30], (size) => [para(s.text, size, { font: "heading", lh: Math.round(size * 1.2) })], { ph: "title" });
      const total = probe.textH + (s.attribution ? 44 : 0);
      const y = Math.max(96, Math.round((CANVAS.h - total) / 2) - 8);
      probe.y = y;
      probe.h = Math.min(300, Math.max(probe.textH, 48));
      rect(M, y - 28, 56, 4, "accent");
      if (s.attribution) text("small", M, y + probe.h + 24, INNER, 20, [para("\u2014 " + s.attribution, 14, { color: "muted", lh: 20 })]);
      chrome();
    } else {
      const top = heading();
      const room = BODY_BOTTOM - top;
      if (s.kind === "bullets") {
        fit("body", M, top, INNER - 48, room, [20, 16], (size) => bulletParas(s.bullets, size), { ph: "body1" });
      } else if (s.kind === "two-column") {
        const colW = (INNER - 56) / 2;
        ["left", "right"].forEach((side, k) => {
          const x = M + k * (colW + 56);
          let y = top;
          if (s[side].heading) { text("subtitle", x, y, colW, 28, [para(s[side].heading, 20, { bold: true, lh: 26 })]); y += 40; }
          fit("body", x, y, colW, BODY_BOTTOM - y, [20, 16], (size) => bulletParas(s[side].bullets, size), { ph: "body" + (k + 1) });
        });
      } else if (s.kind === "metrics") {
        const n = s.metrics.length, gap = 48, colW = (INNER - (n - 1) * gap) / n, y = top + Math.max(8, Math.round((room - 190) / 3));
        s.metrics.forEach((m, k) => {
          const x = M + k * (colW + gap);
          rect(x, y, colW, 2, "ink");
          const v = fit("metric", x, y + 24, colW, 62, n > 3 ? [40, 30] : [52, 40, 30], (size) => [para(m.value, size, { font: "heading", bold: true, lh: Math.round(size * 1.12) })]);
          text("body", x, y + 24 + Math.max(v.textH, 46) + 12, colW, 72, [para(m.label, 16, { color: "muted" })]);
        });
      } else if (s.kind === "image") {
        const img = images.get(s.image) ?? null;
        const capH = s.caption ? 28 : 0;
        const split = s.bullets.length > 0;
        const ax = split ? M + Math.round(INNER * 0.44) : M, aw = split ? INNER - Math.round(INNER * 0.44) : INNER, ah = room - capH;
        if (split) fit("body", M, top, Math.round(INNER * 0.44) - 40, room, [20, 16], (size) => bulletParas(s.bullets, size), { ph: "body1" });
        const ratio = img ? img.width / img.height : 16 / 9;
        const w = Math.min(aw, ah * ratio), h = w / ratio;
        els.push({ kind: "image", x: ax, y: top, w: Math.round(w), h: Math.round(h), alt: s.alt, src: s.image, px: img ? { w: img.width, h: img.height } : null });
        if (s.caption) text("small", ax, top + Math.round(h) + 8, aw, 20, [para(s.caption, 14, { color: "muted", lh: 20 })]);
      } else if (s.kind === "table") {
        const size = s.rows.length > 7 || s.columns.length > 5 ? 14 : 16, pad = 12;
        const opts = { family: theme.bodyFamily };
        const numeric = s.columns.map((_, c) => s.rows.every((r) => /^[\s$\u20ac\u00a3+\u2212-]*[\d.,]+\s*[%kKmMbBx\u00d7]?$|^$|^[\u2013\u2014-]$/.test(r[c])) && s.rows.some((r) => r[c]));
        const want = s.columns.map((h, c) => Math.max(estimateTextWidth(h.toUpperCase(), 12, { ...opts, weight: 700, letterSpacing: 1 }), ...s.rows.map((r) => estimateTextWidth(plain(r[c]), size, opts))) * SAFETY + 2 * pad);
        const total = want.reduce((a, b) => a + b, 0);
        const colW = total <= INNER ? want.map((w) => w + (INNER - total) * (w / total) * 0.5) : want.map((w) => (w / total) * INNER);
        const lines = (t, c, sz, o) => wrapText(t, (colW[c] - 2 * pad) / SAFETY, sz, { ...o, breakLong: true }).length;
        const headH = 32, lh = Math.round(size * 1.32);
        const rowH = s.rows.map((r) => Math.max(...r.map((cell, c) => lines(plain(cell), c, size, opts))) * lh + 14);
        els.push({ kind: "table", x: M, y: top, w: colW.reduce((a, b) => a + b, 0), h: headH + rowH.reduce((a, b) => a + b, 0), colW, headH, rowH, pad, size, lh, columns: s.columns, rows: s.rows, align: numeric.map((nmr) => (nmr ? "r" : "l")), room });
      }
      chrome();
    }
    return { index: index + 1, kind: s.kind, inverse, notes: s.notes, title: s.title ?? s.text ?? "", elements: els };
  });
  return { canvas: CANVAS, theme, meta: { title: spec.title || spec.slides[0].title || spec.slides[0].text || "Presentation", author: spec.author, lang: spec.lang, created: spec.created }, slides };
}

export const paletteOf = (model, slide) => (slide.inverse ? model.theme.inverse : model.theme.normal);
