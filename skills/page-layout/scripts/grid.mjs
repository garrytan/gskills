#!/usr/bin/env node
// grid.mjs: build a modular grid from the trim, margins, body size and leading.
// The type area is a whole number of body lines; fields are whole lines tall with whole empty lines between them;
// a field runs from the cap line of its first line to the foot of its last line (baseline plus the body size less
// the cap height), so a field is (lines - 1) x leading + body size deep and a picture filling it lines up with the
// text beside it. Writes grid.json (read by render.mjs for the grid report and the overlay) and grid.css.
// usage: node grid.mjs --trim 8.375x10.875in --margins 0.75,0.625,1,0.875in --body 9.5/13 --cols 3 --rows 4
//          [--gap-lines 1] [--gutter 1line|12pt] [--font "Source Serif 4 Text"] [--weight 400] [--spread] [--out DIR] [--no-sandbox]
// --margins is top,inside,bottom,outside (inside is the left margin of a single page and the margin at the fold
// of a spread). Units: in, mm, cm, pt, px. --body is size/leading in pt. --gutter defaults to one line of leading.
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch } from './cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const die = m => { console.error('grid.mjs: ' + m); process.exit(2); };
const toPt = (v, unit) => { const m = String(v).trim().match(/^(-?[\d.]+)\s*(in|mm|cm|pt|px)?$/); if (!m) die('cannot read length "' + v + '"'); const n = +m[1], u = m[2] || unit;
  return u === 'in' ? n * 72 : u === 'mm' ? n * 72 / 25.4 : u === 'cm' ? n * 72 / 2.54 : u === 'px' ? n * 0.75 : u === 'pt' ? n : die('length "' + v + '" needs a unit'); };
const unitOf = s => (String(s).match(/(in|mm|cm|pt|px)\s*$/) || [])[1];
const trimS = opt('--trim'), marS = opt('--margins'), bodyS = opt('--body');
if (!trimS || !marS || !bodyS || !opt('--cols') || !opt('--rows')) die('needs --trim, --margins, --body, --cols and --rows (see the top of this file)');
const tu = unitOf(trimS); const [W, H] = trimS.replace(/(in|mm|cm|pt|px)\s*$/, '').split(/x/i).map(v => toPt(v, tu));
const mu = unitOf(marS); const [mt, mi, mb, mo] = marS.replace(/(in|mm|cm|pt|px)\s*$/, '').split(',').map(v => toPt(v, mu));
if ([mt, mi, mb, mo].some(v => !(v >= 0))) die('--margins needs four values: top,inside,bottom,outside');
const [size, lead] = bodyS.split('/').map(Number);
if (!(size > 0 && lead >= size)) die('--body is size/leading in pt, with leading at least the size, for example 9.5/13');
const cols = +opt('--cols'), rows = +opt('--rows'), gapLines = +opt('--gap-lines', 1);
if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) die('--cols and --rows are whole numbers');
if (!Number.isInteger(gapLines) || gapLines < 0) die('--gap-lines is a whole number of empty lines: a half line puts the next column off the baseline');
const gutS = opt('--gutter', '1line'), gut = /line$/.test(gutS) ? parseFloat(gutS) * lead : toPt(gutS, 'pt');
const font = opt('--font', 'Source Serif 4 Text');
const weight = ({ normal: '400', bold: '700' })[opt('--weight', '400')] || opt('--weight', '400');
const spread = args.includes('--spread');
const overwrite = args.includes('--overwrite');
const out = resolve(opt('--out', '.'));
const gridJsonPath = join(out, 'grid.json'), gridCssPath = join(out, 'grid.css');
const isOwnJson = (p) => { try { const j = JSON.parse(readFileSync(p, 'utf8')); return j && (j.generator === 'page-layout grid.mjs' || (j.version === 1 && j.typeArea && j.columns)); } catch { return false; } };
const isOwnCss = (p) => { try { return readFileSync(p, 'utf8').startsWith('/* grid.css, written by grid.mjs:'); } catch { return false; } };
if (!overwrite && existsSync(gridJsonPath) && !isOwnJson(gridJsonPath)) die(gridJsonPath + ' already exists and was not written by grid.mjs; pass --overwrite or a different --out folder');
if (!overwrite && existsSync(gridCssPath) && !isOwnCss(gridCssPath)) die(gridCssPath + ' already exists and was not written by grid.mjs; pass --overwrite or a different --out folder');
mkdirSync(out, { recursive: true });

// Body font metrics at the body size, measured in Chrome with the bundled fonts: where the baseline sits in a line
// of the given leading, the cap height, and how many characters of ordinary English fit per point of measure.
let b;
try { b = await launch({ noSandbox: args.includes('--no-sandbox') }); } catch (e) { die(e.message); }
let m;
try {
  const html = '<!doctype html><link rel="stylesheet" href="' + pathToFileURL(join(here, '..', 'assets', 'fonts.css')).href + '"><body style="margin:0">' +
    '<div id="t" style="font:' + weight + ' ' + size + 'pt/' + lead + 'pt \'' + font + '\';width:4000px"><span id="m" style="display:inline-block;width:0;height:0"></span>Hx</div>' +
    '<span id="s" style="font:' + weight + ' ' + size + 'pt \'' + font + '\';white-space:nowrap">The grid makes the page an order the reader can follow, line by line and column by column, and the pictures sit in it.</span>';
  const tmpDir = mkdtempSync(join(tmpdir(), 'page-layout-grid-')), f = join(tmpDir, 'measure.html'); writeFileSync(f, html);
  await b.goto(pathToFileURL(f).href);
  m = await b.evaluate('document.fonts.ready.then(() => { const t = document.getElementById("t").getBoundingClientRect(), k = document.getElementById("m").getBoundingClientRect(); const c = document.createElement("canvas").getContext("2d"); c.font = getComputedStyle(document.getElementById("t")).font; const s = document.getElementById("s"); return { base: (k.bottom - t.top) * 0.75, cap: c.measureText("H").actualBoundingBoxAscent * 0.75, perPt: s.textContent.length / (s.getBoundingClientRect().width * 0.75), loaded: [...document.fonts].some(f => { if (f.status !== "loaded" || f.family.replace(/["\x27]/g, "") !== ' + JSON.stringify(font) + ') return false; const w = String(f.weight).trim(); const want = String(' + JSON.stringify(weight) + '); const norm = (v) => v === "normal" ? 400 : v === "bold" ? 700 : Number(v); const range = w.split(/\s+/).map(norm); const wn = norm(want); return range.length === 2 ? (wn >= range[0] && wn <= range[1]) : norm(w) === wn; }) }; })');
  rmSync(tmpDir, { recursive: true, force: true });
} finally { await b.close(); }
if (!m.loaded) die('font "' + font + '" ' + weight + ' is not one of the bundled fonts (see assets/fonts.css)');

// Height: whole lines. The lines that fit between the top and bottom margins, shared out as rows of fields of k
// lines with gapLines empty lines between them; lines left over go to the bottom margin.
const fits = Math.floor((H - mt - mb) / lead + 1e-6);
const k = Math.floor((fits - (rows - 1) * gapLines) / rows);
if (k < 1) die('only ' + fits + ' lines fit in the height, too few for ' + rows + ' rows with ' + gapLines + '-line gaps');
const lines = rows * k + (rows - 1) * gapLines;
const areaH = lines * lead, bottom = H - mt - areaH;
// Width: columns of equal width with the gutter between them.
const areaW = W - mi - mo, colW = (areaW - (cols - 1) * gut) / cols;
if (colW <= 0) die('the columns have no width: the gutter is too wide for ' + cols + ' columns');
const capTop = m.base - m.cap, foot = size - m.cap;
const fieldTops = [], fieldBottoms = [];
for (let r = 0; r < rows; r++) { const first = r * (k + gapLines); fieldTops.push(+(mt + first * lead + capTop).toFixed(3)); fieldBottoms.push(+(mt + (first + k - 1) * lead + m.base + foot).toFixed(3)); }
const colX = x0 => Array.from({ length: cols }, (_, c) => [+(x0 + c * (colW + gut)).toFixed(3), +(x0 + c * (colW + gut) + colW).toFixed(3)]);
const variants = spread ? { left: colX(mo), right: colX(mi) } : { single: colX(mi) };
const charsPerLine = colW * m.perPt, wordsPerLine = charsPerLine / 6;
const r3 = v => +v.toFixed(3);
const grid = { generator: 'page-layout grid.mjs', version: 1, unit: 'pt', trim: [r3(W), r3(H)], margins: { top: r3(mt), inside: r3(mi), bottom: r3(bottom), outside: r3(mo), bottomAsked: r3(mb) }, body: { font, weight: +weight, size, leading: lead, baseline: r3(m.base), cap: r3(m.cap) },
  cols, rows, gutter: r3(gut), colWidth: r3(colW), linesPerField: k, gapLines, lines, typeArea: { top: r3(mt), height: r3(areaH) }, firstBaseline: r3(mt + m.base), fieldTops, fieldBottoms, columns: variants,
  spread, measure: { charsPerLine: Math.round(charsPerLine), wordsPerLine: +wordsPerLine.toFixed(1) } };
writeFileSync(join(out, 'grid.json'), JSON.stringify(grid, null, 2) + '\n');

// CSS. .ta is the type area: a CSS grid of one track per body line, so text set at the body leading on any track
// starts on the baseline grid. Classes place a block on whole columns and whole fields (or whole lines).
const P = v => r3(v) + 'pt';
let css = '/* grid.css, written by grid.mjs: ' + cols + ' columns x ' + rows + ' fields, ' + k + ' lines per field, ' + gapLines + '-line gaps, body ' + size + '/' + lead + ' pt. Regenerate it; do not edit it. */\n';
css += '.ta { position: absolute; top: ' + P(mt) + '; width: ' + P(areaW) + '; height: ' + P(areaH) + '; display: grid; grid-template-columns: repeat(' + cols + ', ' + P(colW) + '); column-gap: ' + P(gut) + '; grid-template-rows: repeat(' + lines + ', ' + P(lead) + '); font-size: ' + size + 'pt; line-height: ' + lead + 'pt; }\n';
css += spread ? '.page.left .ta { left: ' + P(mo) + '; }\n.page.right .ta { left: ' + P(mi) + '; }\n' : '.ta { left: ' + P(mi) + '; }\n';
css += ':where(.ta) > * { margin: 0; min-width: 0; min-height: 0; }\n:where(.ta) :where(p, li, h1, h2, h3, h4, figure, blockquote) { margin: 0; }\n';
for (let c = 1; c <= cols; c++) css += '.c' + c + ' { grid-column-start: ' + c + '; } .w' + c + ' { grid-column-end: span ' + c + '; }\n';
for (let r = 1; r <= rows; r++) css += '.f' + r + ' { grid-row-start: ' + ((r - 1) * (k + gapLines) + 1) + '; } .h' + r + ' { grid-row-end: span ' + (r * k + (r - 1) * gapLines) + '; }\n';
for (let l = 1; l <= lines; l++) css += '.l' + l + ' { grid-row-start: ' + l + '; } .n' + l + ' { grid-row-end: span ' + l + '; }\n';
css += '/* .pic: a picture box from the cap line of its first line to the foot of its last, the field edges. Put the img inside it. */\n';
css += '.pic { align-self: stretch; margin-top: ' + P(capTop) + '; margin-bottom: ' + P(lead - m.base - foot) + '; overflow: hidden; }\n.pic > img, .pic > svg { display: block; width: 100%; height: 100%; object-fit: cover; }\n';
css += '/* .sit: other type sizes. Its last baseline sits on the baseline of the last line of its area. Its own line-height should be whole lines (or lines/2, /3 for small type). */\n';
css += '.sit { align-self: end; text-box: trim-both cap alphabetic; margin-bottom: ' + P(lead - m.base) + '; }\n';
css += '/* .hang: other type sizes. Its cap line sits on the cap line of the first line of its area (a field top). */\n';
css += '.hang { align-self: start; text-box: trim-both cap alphabetic; margin-top: ' + P(capTop) + '; }\n';
writeFileSync(join(out, 'grid.css'), css);

const inch = v => (v / 72).toFixed(3).replace(/\.?0+$/, '') + ' in';
console.log('GRID  ' + join(out, 'grid.json') + ' and grid.css');
console.log('page  ' + inch(W) + ' x ' + inch(H) + (spread ? ' (each page of a spread; mark pages .left and .right)' : ''));
console.log('type area  ' + inch(areaW) + ' x ' + inch(areaH) + ' = ' + lines + ' lines of ' + lead + ' pt; margins top ' + inch(mt) + ', inside ' + inch(mi) + ', outside ' + inch(mo) + ', bottom ' + inch(bottom) + (Math.abs(bottom - mb) > 0.01 ? ' (asked ' + inch(mb) + '; the ' + r3(bottom - mb) + ' pt left after whole lines goes here)' : ''));
console.log('columns  ' + cols + ' of ' + r3(colW) + ' pt (' + inch(colW) + ') with ' + r3(gut) + ' pt gutters: about ' + Math.round(charsPerLine) + ' characters, ' + wordsPerLine.toFixed(1) + ' words a line of ' + size + ' pt ' + font);
console.log('fields  ' + rows + ' rows of ' + k + ' lines, ' + gapLines + ' empty line' + (gapLines === 1 ? '' : 's') + ' between; ' + cols * rows + ' fields, each ' + r3(colW) + ' x ' + r3(fieldBottoms[0] - fieldTops[0]) + ' pt (cap line of the first line to the foot of the last)');
const options = []; for (let r = 2; r <= 16; r++) for (let g = 1; g <= 2; g++) { const kk = (lines - (r - 1) * g) / r; if (Number.isInteger(kk) && kk >= 2) options.push(r + ' x ' + kk + (g > 1 ? ' (' + g + '-line gaps)' : '')); }
console.log('the ' + lines + ' lines also divide exactly into rows x lines: ' + (options.join(', ') || 'no other even division'));
const shares = [[1, 2], [2, 3], [1, 1], [3, 2], [2, 1], [3, 1], [4, 1]].map(([p, q]) => r3(lead * p / q) + ' pt' + (q > 1 ? ' (' + q + ' lines in ' + p + ')' : p > 1 ? ' (' + p + ' lines)' : ''));
console.log('leadings that stay on this baseline grid: ' + shares.join(', '));
for (let r = 0; r < rows; r++) console.log('  row ' + (r + 1) + ': class f' + (r + 1) + ', lines ' + (r * (k + gapLines) + 1) + ' to ' + (r * (k + gapLines) + k) + ', top ' + fieldTops[r] + ' pt, bottom ' + fieldBottoms[r] + ' pt');
if (wordsPerLine < 5) console.log('warn  a single column holds about ' + wordsPerLine.toFixed(1) + ' words a line; running text that narrow breaks words and phrases apart. Span two columns for text, or set fewer columns.');
if (wordsPerLine > 13) console.log('warn  a single column holds about ' + wordsPerLine.toFixed(1) + ' words a line; lines that long make the eye lose its place on the way back. Use more columns or a larger size.');
