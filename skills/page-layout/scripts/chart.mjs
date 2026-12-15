#!/usr/bin/env node
// chart.mjs: write a print-ready SVG chart (bar, column, line or scatter) from numbers, with direct labels and no legend.
// usage: node chart.mjs spec.json > chart.svg
// spec: { "type": "bar" | "column" | "line" | "scatter", "width": 360, "height": 200,   (points; set them to the column you place it in)
//         "unit": "%", "max": 100, "decimals": 0, "highlight": "2024" | ["Series A"],
//         "data": [ {"label": "2020", "value": 12}, ... ]                         (bar, column)
//         "series": [ {"name": "Rent", "values": [[2019, 31], [2020, 33], ...]}, ... ] (line)
//         "ink": "#111111", "accent": (ink unless set), "grey": "#6e6e6e", "font": "Inter Text",
//         "size": 7.75, "small": 7.25 }   (label and tick sizes in pt, as printed when the SVG is placed at width x height points)
// Highlighted items take the accent colour; the rest take ink or grey. Every colour and the font are settable. Titles go in HTML.
// A colour is #rgb, #rrggbb, rgb(), rgba(), hsl(), hsla() or a colour name; a font is a family name in any script.
// A value below the axis minimum (0 unless min, yMin or xMin says otherwise) or above a set maximum is refused, not drawn.
import { existsSync, readFileSync } from 'node:fs';
const die = m => { console.error('chart.mjs: ' + m); process.exit(2); };
const specFile = process.argv[2];
if (!specFile || specFile.startsWith('--')) die('usage: node chart.mjs spec.json > chart.svg');
if (!existsSync(specFile)) die('spec file not found: ' + specFile);
let s;
try { s = JSON.parse(readFileSync(specFile, 'utf8')); } catch (e) { die('cannot parse JSON spec: ' + e.message); }
if (!s || typeof s !== 'object' || Array.isArray(s)) die('spec must be a JSON object');
if (!['bar', 'column', 'line', 'scatter'].includes(s.type)) die('spec.type must be bar, column, line or scatter');
if ((s.type === 'bar' || s.type === 'column') && (!Array.isArray(s.data) || !s.data.length)) die(s.type + ' chart needs a non-empty data array');
if (s.type === 'line' && (!Array.isArray(s.series) || !s.series.length)) die('line chart needs a non-empty series array');
if (s.type === 'scatter' && (!Array.isArray(s.points) || !s.points.length)) die('scatter chart needs a non-empty points array');
const colour = v => /^(#[0-9a-f]{3,8}|[a-z]+|(rgba?|hsla?)\([\d\s.,%/+-]+\))$/i.test(v) ? v : die('a colour must be #rgb, #rrggbb, rgb(), hsl() or a colour name, not ' + JSON.stringify(v));
const positive = (v, d) => { const n = v ?? d; return typeof n === 'number' && n > 0 && Number.isFinite(n) ? n : die('width, height, size, small, labelWidth, labelRoom and every step must be positive numbers'); };
const W = positive(s.width, 360), H = positive(s.height, 200), ink = colour(s.ink || '#111111'), acc = colour(s.accent || ink), grey = colour(s.grey || '#6e6e6e'), font = s.font || 'Inter Text';
if (!/^[\p{L}\p{N}\p{M}_ .-]+$/u.test(font)) die('the font must be a family name of letters, digits, spaces, dots and hyphens');
const SZ = positive(s.size, 7.5), SM = positive(s.small, Math.max(7, SZ - 0.5));
for (const k of ['step', 'xStep', 'yStep', 'labelWidth', 'labelRoom']) if (s[k] != null) positive(s[k]);
const tickCount = (lo, hi, step, what) => { const n = Math.floor((hi - lo) / step + 1e-9); if (!(n <= 100)) die(what + ': a step of ' + step + ' from ' + lo + ' to ' + hi + ' would draw more than 100 ticks; use a larger step'); return n; };
const inRange = (vals, lo, hi, what) => { if (!(hi > lo)) die(what + ': the axis maximum must be above its minimum'); if (vals.some(v => typeof v !== 'number' || !(v >= lo && v <= hi))) die(what + ': every value must be a number from ' + lo + ' to ' + hi + '; set the axis minimum or maximum to take the rest'); };
const dec = s.decimals ?? 0, unit = s.unit || '';
const fmt = v => (s.prefix || '') + Number(v).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + unit;
const hl = [].concat(s.highlight ?? []).map(String);
const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const nice = m => { if (!(m > 0)) return 1; const p = Math.pow(10, Math.floor(Math.log10(m))); for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= m) return k * p; return 10 * p; };
const out = [];
const text = (x, y, t, o = {}) => out.push('<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" font-size="' + (o.size || SZ) + '" font-weight="' + (o.weight || 400) + '" fill="' + (o.fill || ink) + '"' + (o.anchor ? ' text-anchor="' + o.anchor + '"' : '') + '>' + esc(t) + '</text>');
const line = (x1, y1, x2, y2, c = ink, w = 0.5, dash) => out.push('<line x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '" stroke="' + c + '" stroke-width="' + w + '"' + (dash ? ' stroke-dasharray="1 2"' : '') + '/>');
const rect = (x, y, w, h, c) => out.push('<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(0, w).toFixed(1) + '" height="' + Math.max(0, h).toFixed(1) + '" fill="' + c + '"/>');

if (s.type === 'bar') {
  const d = s.data, max = s.max ?? nice(Math.max(...d.map(x => x.value)));
  inRange(d.map(x => x.value), 0, max, 'bar');
  const labelW = s.labelWidth || Math.min(W * 0.38, 6 + Math.max(...d.map(x => String(x.label).length)) * SZ * 0.57);
  const maxValChars = Math.max(fmt(max).length, ...d.map(x => fmt(x.value).length));
  const rightPad = Math.max(34, Math.ceil(34 * SZ / 7.5), Math.ceil(maxValChars * SZ * 0.62 + 6));
  const rowH = (H - 4) / d.length, barH = Math.min(rowH * 0.62, 14), plotW = W - labelW - rightPad;
  if (!(rowH > 0)) die('bar chart height is too short for bars and labels');
  if (!(plotW > 0)) die('bar chart width is too narrow for labelWidth and value labels');
  const baseDy = SZ * 0.34;
  d.forEach((x, i) => {
    const y = 2 + i * rowH, on = hl.includes(String(x.label)), c = on ? acc : ink;
    text(0, y + rowH / 2 + baseDy, x.label, { weight: on ? 700 : 400 });
    rect(labelW, y + (rowH - barH) / 2, plotW * x.value / max, barH, c);
    text(labelW + plotW * x.value / max + 3, y + rowH / 2 + baseDy, fmt(x.value), { weight: on ? 700 : 400, fill: c });
  });
  line(labelW, 0, labelW, H, ink, 0.75);
} else if (s.type === 'column') {
  const d = s.data, max = s.max ?? nice(Math.max(...d.map(x => x.value)));
  inRange(d.map(x => x.value), 0, max, 'column');
  const top = Math.max(12, Math.ceil(SM + 5)), base = H - Math.max(14, Math.ceil(SM + 7)), slot = W / d.length, bw = slot * 0.64;
  if (!(base > top)) die('column chart height is too short for value and axis labels');
  const cstep = s.step || nice(max / 4);
  for (let k = 1, n = tickCount(0, max, cstep, 'column'); k <= n; k++) { const y = base - (base - top) * k * cstep / max; line(0, y, W, y, grey, 0.25); }
  d.forEach((x, i) => {
    const on = hl.includes(String(x.label)), c = on ? acc : ink, h = (base - top) * x.value / max, cx = i * slot + slot / 2;
    rect(cx - bw / 2, base - h, bw, h, c);
    text(cx, base - h - 3, fmt(x.value), { anchor: 'middle', weight: on ? 700 : 400, fill: c, size: SM });
    text(cx, base + Math.max(10, Math.ceil(SM + 3)), x.label, { anchor: 'middle', size: SM });
  });
  line(0, base, W, base, ink, 0.75);
} else if (s.type === 'line') {
  const all = s.series.flatMap(x => x.values), xs = all.map(v => v[0]), ys = all.map(v => v[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = s.min ?? 0, y1 = s.max ?? nice(Math.max(...ys));
  inRange(ys, y0, y1, 'line');
  const maxYChars = Math.max(fmt(y0).length, fmt(y1).length);
  const left = Math.max(22, Math.ceil(22 * SM / 7), Math.ceil(maxYChars * SM * 0.62 + 6));
  const right = W - (s.labelRoom || Math.max(64, Math.ceil(64 * SM / 7))), top = 6, base = H - Math.max(14, Math.ceil(SM + 7));
  if (!(right > left)) die('line chart width is too narrow for axis labels and labelRoom');
  if (!(base > top)) die('line chart height is too short for axis labels');
  const X = v => left + (right - left) * (v - x0) / (x1 - x0 || 1), Y = v => base - (base - top) * (v - y0) / (y1 - y0);
  const step = s.step || nice((y1 - y0) / 4);
  for (let k = 0, n = tickCount(y0, y1, step, 'line'); k <= n; k++) { const v = y0 + k * step, y = Y(v); line(left, y, right, y, grey, k ? 0.25 : 0.75); text(left - 3, y + SM * 0.34, fmt(v), { anchor: 'end', size: SM, fill: grey }); }
  const ticks = s.xTicks || [x0, x1];
  for (const t of ticks) text(X(t), base + Math.max(10, Math.ceil(SM + 3)), t, { anchor: 'middle', size: SM, fill: grey });
  const ends = [];
  s.series.forEach(se => {
    const on = hl.includes(se.name) || (!hl.length && s.series.length === 1), c = on ? acc : (s.series.length > 2 ? grey : ink);
    out.push('<polyline fill="none" stroke="' + c + '" stroke-width="' + (on ? 1.75 : 1) + '" stroke-linejoin="round" points="' + se.values.map(v => X(v[0]).toFixed(1) + ',' + Y(v[1]).toFixed(1)).join(' ') + '"/>');
    const last = se.values[se.values.length - 1];
    ends.push({ y: Y(last[1]), x: X(last[0]), name: se.name, v: last[1], c, on });
  });
  ends.sort((a, b) => a.y - b.y);
  const endGap = Math.max(9, Math.ceil(SM * 1.15));
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < endGap) ends[i].y = ends[i - 1].y + endGap;
  for (const e of ends) text(e.x + 4, e.y + SM * 0.34, e.name + ' ' + fmt(e.v), { size: SM, weight: e.on ? 700 : 400, fill: e.c });
} else if (s.type === 'scatter') {
  // points: [{ "label": "14", "x": 4.5, "y": 2 }]; xLabel, yLabel name the axes; small labels sit beside each dot.
  const d = s.points, xs = d.map(p => p.x), ys = d.map(p => p.y);
  const xmin = s.xMin ?? 0, xmax = s.xMax ?? nice(Math.max(...xs)), ymin = s.yMin ?? 0, ymax = s.yMax ?? nice(Math.max(...ys));
  inRange(xs, xmin, xmax, 'scatter x'); inRange(ys, ymin, ymax, 'scatter y');
  const xs1 = s.xStep || nice((xmax - xmin) / 4), ys1 = s.yStep || nice((ymax - ymin) / 4), nx = tickCount(xmin, xmax, xs1, 'scatter x'), ny = tickCount(ymin, ymax, ys1, 'scatter y');
  let maxYChars = 0;
  for (let k = 0; k <= ny; k++) maxYChars = Math.max(maxYChars, (String(+(ymin + k * ys1).toFixed(2)) + (s.yUnit || '')).length);
  const left = Math.max(22, Math.ceil(22 * SM / 7), Math.ceil(maxYChars * SM * 0.62 + 6));
  const right = W - 6, top = s.yLabel ? Math.max(6, Math.ceil(SM + 2)) : 6, base = H - Math.max(22, Math.ceil(SM * 2 + 8));
  if (!(right > left)) die('scatter chart width is too narrow for axis labels');
  if (!(base > top)) die('scatter chart height is too short for axis labels');
  const X = v => left + (right - left) * (v - xmin) / (xmax - xmin), Y = v => base - (base - top) * (v - ymin) / (ymax - ymin);
  for (let k = 0; k <= ny; k++) { const v = ymin + k * ys1; line(left, Y(v), right, Y(v), grey, k ? 0.25 : 0.75); text(left - 3, Y(v) + SM * 0.33, String(+v.toFixed(2)) + (s.yUnit || ''), { anchor: 'end', size: SM, fill: grey }); }
  for (let k = 0; k <= nx; k++) { const v = xmin + k * xs1; text(X(v), base + Math.max(9, Math.ceil(SM + 2)), (s.xPrefix || '') + (+v.toFixed(2)) + (s.xUnit || ''), { anchor: 'middle', size: SM, fill: grey }); }
  if (s.xLabel) text(right, base + Math.max(18, Math.ceil(SM * 2 + 4)), s.xLabel, { anchor: 'end', size: SM, fill: grey });
  if (s.yLabel) text(left, Math.max(SM, top - 1), s.yLabel, { size: SM, fill: grey });
  // Labels avoid each other and the dots: try eight positions round each dot, keep the first that is clear.
  const boxes = d.map(p => ({ l: X(p.x) - 2.6, r: X(p.x) + 2.6, t: Y(p.y) - 2.6, b: Y(p.y) + 2.6 }));
  const hit = (q) => boxes.some(o => q.l < o.r && q.r > o.l && q.t < o.b && q.b > o.t);
  for (const p of [...d].sort((a, b) => a.x - b.x)) {
    const on = hl.includes(String(p.label)), col = on ? acc : ink, cx = X(p.x), cy = Y(p.y), w = String(p.label).length * SM * 0.57 + 1, h = SM;
    out.push('<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + (on ? 2.6 : 2) + '" fill="' + col + '"/>');
    const tries = [[3.5, -2], [3.5, 6.5], [-3.5 - w, -2], [-3.5 - w, 6.5], [-w / 2, -4.5], [-w / 2, 10], [6, 2.2], [-6 - w, 2.2]];
    for (let n = 1; n <= 8; n++) tries.push([-w / 2, -4.5 - n * SM], [3.5, -2 - n * SM], [-3.5 - w, -2 - n * SM]);
    let pos = tries.find(([dx, dy]) => { const q = { l: cx + dx, r: cx + dx + w, t: cy + dy - h + 1, b: cy + dy + 1 }; return !hit(q) && q.l >= 0 && q.r <= W && q.b <= base - 0.5 && q.t >= top - SM; }) || tries[0];
    boxes.push({ l: cx + pos[0], r: cx + pos[0] + w, t: cy + pos[1] - h + 1, b: cy + pos[1] + 1 });
    text(cx + pos[0], cy + pos[1], p.label, { size: SM, weight: on ? 700 : 400, fill: col });
  }
} else { console.error('type must be bar, column, line or scatter'); process.exit(2); }
console.log('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + 'pt" height="' + H + 'pt" font-family="' + font + ', sans-serif">' + out.join('') + '</svg>');
