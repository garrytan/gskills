#!/usr/bin/env node
// grid.mjs: build a modular grid from the trim, margins, body size and leading.
// The type area is a whole number of body lines; fields are whole lines tall with whole empty lines between them;
// a field runs from the cap line of its first line to the foot of its last line (baseline plus the body size less
// the cap height), so a field is (lines - 1) x leading + body size deep and a picture filling it lines up with the
// text beside it. Writes grid.json (read by render.mjs for the grid report and the overlay) and grid.css.
// usage: node grid.mjs --trim 8.375x10.875in --margins 0.75,0.625,1,0.875in --body 9.5/13 --cols 3 --rows 4
//          [--gap-lines 1] [--gutter 1line|12pt] [--font "Source Serif 4 Text"] [--weight 400] [--spread] [--out DIR] [--overwrite] [--no-sandbox]
//        node grid.mjs --preset swiss-editorial [--body 12/16|13/18] [--init memo|feature|schedule|evidence] [--out DIR] [--overwrite] [--no-sandbox]
// --margins is top,inside,bottom,outside (inside is the left margin of a single page and the margin at the fold
// of a spread). Units: in, mm, cm, pt, px. --body is size/leading in pt. --gutter defaults to one line of leading.
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch } from './cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const VALID_PRESETS = ['swiss-editorial'];
const VALID_MODES = ['memo', 'feature', 'schedule', 'evidence'];
const VALUE_FLAGS = new Set(['--trim', '--margins', '--body', '--cols', '--rows', '--gap-lines', '--gutter', '--font', '--weight', '--out', '--preset', '--init']);
const BOOL_FLAGS = new Set(['--spread', '--overwrite', '--no-sandbox', '-h', '--help']);

const USAGE = [
  'usage:',
  '  node grid.mjs --trim WxH --margins top,inside,bottom,outside --body SIZE/LEADING --cols N --rows N',
  '                [--gap-lines 1] [--gutter 1line|12pt] [--font "Source Serif 4 Text"] [--weight 400] [--spread] [--out DIR] [--overwrite] [--no-sandbox]',
  '  node grid.mjs --preset swiss-editorial [--body 12/16|13/18] [--init memo|feature|schedule|evidence] [--out DIR] [--overwrite] [--no-sandbox]',
  '',
  'valid flags: ' + [...VALUE_FLAGS, ...BOOL_FLAGS].join(', '),
  'valid presets: ' + VALID_PRESETS.join(', '),
  'valid --init modes: ' + VALID_MODES.join(', '),
].join('\n');

const die = m => { console.error('grid.mjs: ' + m); process.exit(2); };

const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i++) {
  const raw = args[i];
  if (raw === '-h' || raw === '--help') {
    console.log(USAGE);
    process.exit(0);
  }
  const eq = raw.indexOf('=');
  const flag = eq > 0 && raw.startsWith('--') ? raw.slice(0, eq) : raw;
  const inlineVal = eq > 0 && raw.startsWith('--') ? raw.slice(eq + 1) : null;
  if (VALUE_FLAGS.has(flag)) {
    if (inlineVal !== null) {
      if (!inlineVal.length) die('missing value for ' + flag);
      opts[flag] = inlineVal;
    } else {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) die('missing value for ' + flag);
      opts[flag] = args[++i];
    }
  } else if (BOOL_FLAGS.has(flag)) {
    if (inlineVal !== null) die('flag ' + flag + ' does not take a value');
    opts[flag] = true;
  } else {
    die('unknown option "' + raw + '"\n' + USAGE);
  }
}

const preset = opts['--preset'] || null;
const initMode = opts['--init'] || null;
if (preset && !VALID_PRESETS.includes(preset)) {
  die('unknown --preset "' + preset + '"; valid presets: ' + VALID_PRESETS.join(', '));
}
if (initMode && !preset) {
  die('--init requires --preset swiss-editorial');
}
if (initMode && !VALID_MODES.includes(initMode)) {
  die('unknown --init mode "' + initMode + '"; valid modes: ' + VALID_MODES.join(', '));
}

const PRESET_SWISS = {
  '--trim': '6x9in',
  '--margins': '36,36,36,36pt',
  '--body': '12/16',
  '--cols': '6',
  '--rows': '4',
  '--gap-lines': '1',
  '--gutter': '12pt',
  '--font': 'Source Serif 4 Text',
  '--weight': '400',
};

if (preset === 'swiss-editorial') {
  if (opts['--spread']) die('--preset swiss-editorial does not allow --spread');
  for (const [k, locked] of Object.entries(PRESET_SWISS)) {
    if (k === '--body') continue;
    if (opts[k] !== undefined && String(opts[k]).trim() !== locked) {
      die('--preset swiss-editorial locks ' + k + ' to ' + locked + ' (got ' + opts[k] + ')');
    }
    opts[k] = locked;
  }
  const chosenBody = opts['--body'] ?? PRESET_SWISS['--body'];
  if (chosenBody !== '12/16' && chosenBody !== '13/18') {
    die('--preset swiss-editorial supports --body 12/16 (default) or 13/18 (got ' + chosenBody + ')');
  }
  opts['--body'] = chosenBody;
}

const opt = (k, d) => opts[k] !== undefined ? opts[k] : d;
const toPt = (v, unit) => {
  const m = String(v).trim().match(/^(-?[\d.]+)\s*(in|mm|cm|pt|px)?$/);
  if (!m) die('cannot read length "' + v + '"');
  const n = +m[1], u = m[2] || unit;
  return u === 'in' ? n * 72 : u === 'mm' ? n * 72 / 25.4 : u === 'cm' ? n * 72 / 2.54 : u === 'px' ? n * 0.75 : u === 'pt' ? n : die('length "' + v + '" needs a unit');
};
const unitOf = s => (String(s).match(/(in|mm|cm|pt|px)\s*$/) || [])[1];
const trimS = opt('--trim'), marS = opt('--margins'), bodyS = opt('--body');
if (!trimS || !marS || !bodyS || !opt('--cols') || !opt('--rows')) {
  die('needs --trim, --margins, --body, --cols and --rows (or --preset swiss-editorial; run --help)');
}
const tu = unitOf(trimS);
const trimParts = trimS.replace(/(in|mm|cm|pt|px)\s*$/, '').split(/x/i);
if (trimParts.length !== 2) die('--trim needs WxH with a unit, for example 6x9in');
const [W, H] = trimParts.map(v => toPt(v, tu));
if (!(W > 0 && H > 0)) die('--trim dimensions must be positive');
const mu = unitOf(marS);
const marParts = marS.replace(/(in|mm|cm|pt|px)\s*$/, '').split(',');
if (marParts.length !== 4) die('--margins needs four values: top,inside,bottom,outside');
const [mt, mi, mb, mo] = marParts.map(v => toPt(v, mu));
if ([mt, mi, mb, mo].some(v => !(v >= 0))) die('--margins needs four values: top,inside,bottom,outside');
const [size, lead] = bodyS.split('/').map(Number);
if (!(size > 0 && lead >= size)) die('--body is size/leading in pt, with leading at least the size, for example 9.5/13');
const cols = +opt('--cols'), rows = +opt('--rows'), gapLines = +opt('--gap-lines', 1);
if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) die('--cols and --rows are whole numbers');
if (!Number.isInteger(gapLines) || gapLines < 0) die('--gap-lines is a whole number of empty lines: a half line puts the next column off the baseline');
const gutS = opt('--gutter', '1line'), gut = /line$/.test(gutS) ? parseFloat(gutS) * lead : toPt(gutS, 'pt');
if (!Number.isFinite(gut) || gut < 0) die('--gutter must be a non-negative length or line multiple');

const font = String(opt('--font', 'Source Serif 4 Text')).trim();
if (!font || !/^[\p{L}\p{N}\p{M}_ .-]+$/u.test(font)) die('--font must be a valid font family name (letters, digits, spaces, dots, hyphens)');
const rawWeight = String(opt('--weight', '400')).trim();
const weight = ({ normal: '400', bold: '700' })[rawWeight] || rawWeight;
if (!/^\d{3}$/.test(weight) || +weight < 100 || +weight > 900) die('--weight must be normal, bold, or a numeric weight from 100 to 900');

const spread = !!opts['--spread'];
const overwrite = !!opts['--overwrite'];
const out = resolve(opt('--out', '.'));
const gridJsonPath = join(out, 'grid.json'), gridCssPath = join(out, 'grid.css');
const isOwnJson = (p) => { try { const j = JSON.parse(readFileSync(p, 'utf8')); return j && (j.generator === 'page-layout grid.mjs' || (j.version === 1 && j.typeArea && j.columns)); } catch { return false; } };
const isOwnCss = (p) => { try { return readFileSync(p, 'utf8').startsWith('/* grid.css, written by grid.mjs:'); } catch { return false; } };
if (!overwrite && existsSync(gridJsonPath) && !isOwnJson(gridJsonPath)) die(gridJsonPath + ' already exists and was not written by grid.mjs; pass --overwrite or a different --out folder');
if (!overwrite && existsSync(gridCssPath) && !isOwnCss(gridCssPath)) die(gridCssPath + ' already exists and was not written by grid.mjs; pass --overwrite or a different --out folder');
if (initMode && !overwrite) {
  for (const name of ['page.html', 'copy.txt']) {
    const p = join(out, name);
    if (existsSync(p)) die(p + ' already exists; pass --overwrite or a different --out folder');
  }
}
mkdirSync(out, { recursive: true });

// Body font metrics at the body size, measured in Chrome with the bundled fonts: where the baseline sits in a line
// of the given leading, the cap height, and how many characters of ordinary English fit per point of measure.
// Create tmpDir before launch so allowedRoots encloses its realpath cleanly on macOS (/var -> /private/var).
const tmpDir = mkdtempSync(join(tmpdir(), 'page-layout-grid-'));
let b, m;
try {
  try {
    b = await launch({
      noSandbox: !!opts['--no-sandbox'],
      deadline: 60000,
      allowedRoots: [tmpDir, resolve(here, '..', 'assets')],
    });
  } catch (e) { die(e.message); }
  const extraProbes = preset === 'swiss-editorial'
    ? '<div id="n9" style="font:400 9pt/12pt \'Inter Text\';width:4000px"><span id="nm" style="display:inline-block;width:0;height:0"></span>Hx</div>' +
      '<span id="ns" style="font:400 9pt \'Inter Text\';white-space:nowrap">The grid makes the page an order the reader can follow, line by line and column by column, and the pictures sit in it.</span>' +
      '<div id="tm" style="font:500 9pt/' + lead + 'pt \'Inter Text\';width:4000px"><span id="tmm" style="display:inline-block;width:0;height:0"></span>09:30</div>'
    : '';
  const html = '<!doctype html><link rel="stylesheet" href="' + pathToFileURL(join(here, '..', 'assets', 'fonts.css')).href + '"><body style="margin:0">' +
    '<div id="t" style="font:' + weight + ' ' + size + 'pt/' + lead + 'pt \'' + font + '\';width:4000px"><span id="m" style="display:inline-block;width:0;height:0"></span>Hx</div>' +
    '<span id="s" style="font:' + weight + ' ' + size + 'pt \'' + font + '\';white-space:nowrap">The grid makes the page an order the reader can follow, line by line and column by column, and the pictures sit in it.</span>' +
    extraProbes;
  const f = join(tmpDir, 'measure.html');
  writeFileSync(f, html);
  await b.goto(pathToFileURL(f).href);
  m = await b.evaluate('document.fonts.ready.then(() => { const t = document.getElementById("t").getBoundingClientRect(), k = document.getElementById("m").getBoundingClientRect(); const c = document.createElement("canvas").getContext("2d"); c.font = getComputedStyle(document.getElementById("t")).font; const s = document.getElementById("s"); const out = { base: (k.bottom - t.top) * 0.75, cap: c.measureText("H").actualBoundingBoxAscent * 0.75, perPt: s.textContent.length / (s.getBoundingClientRect().width * 0.75), loaded: [...document.fonts].some(f => { if (f.status !== "loaded" || f.family.replace(/["\x27]/g, "") !== ' + JSON.stringify(font) + ') return false; const w = String(f.weight).trim(); const want = String(' + JSON.stringify(weight) + '); const norm = (v) => v === "normal" ? 400 : v === "bold" ? 700 : Number(v); const range = w.split(/\s+/).map(norm); const wn = norm(want); return range.length === 2 ? (wn >= range[0] && wn <= range[1]) : norm(w) === wn; }) }; const n9 = document.getElementById("n9"); if (n9) { const nr = n9.getBoundingClientRect(), nm = document.getElementById("nm").getBoundingClientRect(), ns = document.getElementById("ns"), tm = document.getElementById("tm").getBoundingClientRect(), tmm = document.getElementById("tmm").getBoundingClientRect(); out.noteBase = (nm.bottom - nr.top) * 0.75; out.notePerPt = ns.textContent.length / (ns.getBoundingClientRect().width * 0.75); out.timeBase = (tmm.bottom - tm.top) * 0.75; } return out; })');
} finally {
  if (b) await b.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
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
const noteTopOffset = m.noteBase != null ? r3(Math.max(0, m.base - m.noteBase)) : 0;
const timeTopOffset = m.timeBase != null ? r3(Math.max(0, m.base - m.timeBase)) : 0;
const folioTop = r3(mt + areaH + lead);

const grid = {
  generator: 'page-layout grid.mjs',
  version: 1,
  ...(preset ? { preset } : {}),
  unit: 'pt',
  trim: [r3(W), r3(H)],
  margins: { top: r3(mt), inside: r3(mi), bottom: r3(bottom), outside: r3(mo), bottomAsked: r3(mb) },
  body: { font, weight: +weight, size, leading: lead, baseline: r3(m.base), cap: r3(m.cap) },
  cols, rows, gutter: r3(gut), colWidth: r3(colW), linesPerField: k, gapLines, lines,
  typeArea: { top: r3(mt), height: r3(areaH) },
  firstBaseline: r3(mt + m.base),
  fieldTops, fieldBottoms, columns: variants, spread,
  measure: { charsPerLine: Math.round(charsPerLine), wordsPerLine: +wordsPerLine.toFixed(1) },
  ...(preset === 'swiss-editorial' ? {
    presetMetrics: {
      noteBase: r3(m.noteBase),
      timeBase: r3(m.timeBase),
      noteTopOffset,
      timeTopOffset,
      folioTop,
    },
  } : {}),
};
writeFileSync(gridJsonPath, JSON.stringify(grid, null, 2) + '\n');

// CSS. .ta is the type area: a CSS grid of one track per body line, so text set at the body leading on any track
// starts on the baseline grid. Classes place a block on whole columns and whole fields (or whole lines).
const P = v => r3(v) + 'pt';
let css = '/* grid.css, written by grid.mjs: ' + cols + ' columns x ' + rows + ' fields, ' + k + ' lines per field, ' + gapLines + '-line gaps, body ' + size + '/' + lead + ' pt' + (preset ? ', preset ' + preset : '') + '. Regenerate it; do not edit it. */\n';
if (preset === 'swiss-editorial') {
  const is13 = size === 13 && lead === 18;
  css += ':root { --pl-body-size: ' + P(size) + '; --pl-lead: ' + P(lead) + '; --pl-base: ' + P(m.base) + '; --pl-cap-top: ' + P(capTop) + '; --se-note-top-offset: ' + P(noteTopOffset) + '; --se-time-top-offset: ' + P(timeTopOffset) + '; --se-folio-top: ' + P(folioTop) + '; --se-title-size: ' + (is13 ? '24pt' : '22pt') + '; --se-title-lead: ' + (is13 ? '36pt' : '32pt') + '; --se-subhead-size: ' + (is13 ? '15pt' : '13pt') + '; --se-subhead-lead: ' + (is13 ? '18pt' : '16pt') + '; }\n';
}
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
writeFileSync(gridCssPath, css);

const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
let presetCssHref = '';
if (preset === 'swiss-editorial') {
  const presetCssAbs = realpathSync(join(here, '..', 'assets', 'swiss-editorial.css'));
  const outReal = realpathSync(out);
  const rel = relative(outReal, presetCssAbs).split('\\').join('/');
  presetCssHref = !rel || /^[A-Za-z]:/.test(rel)
    ? pathToFileURL(presetCssAbs).href
    : rel.split('/').map(seg => (seg === '.' || seg === '..' ? seg : encodeURIComponent(seg))).join('/');
}

function buildStarter(mode) {
  const fieldH = r3(fieldBottoms[0] - fieldTops[0]);
  const body13Class = size === 13 && lead === 18 ? ' se-body-13' : '';
  const head = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <title>Swiss editorial starter (' + mode + ')</title>',
    '  <link rel="stylesheet" href="' + escAttr(presetCssHref) + '">',
    '  <link rel="stylesheet" href="grid.css">',
    '</head>',
    '<body>',
  ].join('\n');
  const footHtml = '</body>\n</html>\n';

  const is13 = size === 13 && lead === 18;
  if (mode === 'memo') {
    const proseW = is13 ? 'w5' : 'w4';
    const decSpan = is13 ? 4 : 5;
    const bodyStart = is13 ? 12 : 13;
    const bodySpan = lines - bodyStart + 1;
    const marginHtml = is13 ? [] : [
      '    <p class="se-note se-top-snap c5 w2 l7 n3">Applies to all four core services; security patches keep an expedited path.</p>',
      '    <p class="se-note se-top-snap c5 w2 l' + (bodyStart + 1) + ' n3">Rollback authority stays with the on-call lead throughout the window.</p>',
    ];
    const html = head + '\n' + [
      '<section class="page se-page se-mode-memo' + body13Class + '" data-grid="grid.json">',
      '  <div class="ta">',
      '    <p class="se-kicker se-top-snap c1 w6 l1 n1">Decision memo · Release operations</p>',
      '    <h1 class="se-display sit c1 w6 l2 n2">Weekly release cut</h1>',
      '    <p class="se-meta se-top-snap c1 w6 l5 n1">14 October · Operations Desk · Review: Core Engineering</p>',
      '    <div class="se-decision se-body c1 ' + proseW + ' l7 n' + decSpan + '">',
      '      <p class="se-noindent"><strong class="se-accent">Decision:</strong> Consolidate production releases into one Tuesday 10:00 UTC window starting next cycle, replacing daily ad-hoc cuts across service teams.</p>',
      '    </div>',
      ...(is13 ? [] : [marginHtml[0]]),
      '    <div class="se-body c1 ' + proseW + ' l' + bodyStart + ' n' + bodySpan + '">',
      '      <h2 class="se-subhead">Operational rationale</h2>',
      '      <p class="se-noindent">Daily ad-hoc releases cost eleven hours each week in repeated test runs and overlapping rollback triage. Grouping routine changes into one fixed window cuts check load while keeping clear service ownership.</p>',
      '      <p>Each service owner freezes a tagged build on Monday afternoon and passes automated checks before the Tuesday cut. Late items roll cleanly to the next week instead of holding the full train.</p>',
      '      <h2 class="se-subhead se-gap">Next steps</h2>',
      '      <p class="se-noindent">Publish the release calendar on Friday and run the first consolidated cut on 20 October with one rotating coordinator.</p>',
      '    </div>',
      ...(is13 ? [] : [marginHtml[1]]),
      '  </div>',
      '  <div class="se-folio" data-grid-free><span>Release operations</span><span>1</span></div>',
      '</section>',
    ].join('\n') + '\n' + footHtml;
    const copy = [
      'Decision memo · Release operations',
      'Weekly release cut',
      '14 October · Operations Desk · Review: Core Engineering',
      'Decision: Consolidate production releases into one Tuesday 10:00 UTC window starting next cycle, replacing daily ad-hoc cuts across service teams.',
      ...(is13 ? [] : ['Applies to all four core services; security patches keep an expedited path.']),
      'Operational rationale',
      'Daily ad-hoc releases cost eleven hours each week in repeated test runs and overlapping rollback triage. Grouping routine changes into one fixed window cuts check load while keeping clear service ownership.',
      'Each service owner freezes a tagged build on Monday afternoon and passes automated checks before the Tuesday cut. Late items roll cleanly to the next week instead of holding the full train.',
      'Next steps',
      'Publish the release calendar on Friday and run the first consolidated cut on 20 October with one rotating coordinator.',
      ...(is13 ? [] : ['Rollback authority stays with the on-call lead throughout the window.']),
      'Release operations',
      '1',
    ].join('\n') + '\n';
    return { html, copy };
  }

  if (mode === 'feature') {
    const f3Start = 2 * (k + gapLines) + 1;
    const f3Span = lines - f3Start + 1;
    const motifSvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 ' + fieldH + '" role="img" aria-label="Shore power transition schematic showing peak berth load dropping from 4.2 MW to 1.8 MW across three phases">',
      '  <rect x="0" y="0" width="360" height="' + fieldH + '" fill="#fbfaf5"/>',
      '  <line x1="0" y1="0.5" x2="360" y2="0.5" stroke="#181917" stroke-width="0.75"/>',
      '  <line x1="0" y1="' + (fieldH - 0.5) + '" x2="360" y2="' + (fieldH - 0.5) + '" stroke="#8c8b85" stroke-width="0.75"/>',
      '  <text x="0" y="18" font-family="Inter Text" font-size="9" font-weight="700" fill="#181917">Berth load shift across three commissioning phases (MW)</text>',
      '  <line x1="20" y1="' + (fieldH - 28) + '" x2="340" y2="' + (fieldH - 28) + '" stroke="#8c8b85" stroke-width="0.75"/>',
      '  <rect x="34" y="34" width="64" height="' + Math.max(20, +(fieldH - 62).toFixed(1)) + '" fill="#52534f"/>',
      '  <rect x="148" y="54" width="64" height="' + Math.max(16, +(fieldH - 82).toFixed(1)) + '" fill="#181917"/>',
      '  <rect x="262" y="70" width="64" height="' + Math.max(14, +(fieldH - 98).toFixed(1)) + '" fill="#b12b16"/>',
      '  <text x="66" y="30" text-anchor="middle" font-family="Inter Text" font-size="9" font-weight="700" fill="#52534f">4.2 MW</text>',
      '  <text x="180" y="50" text-anchor="middle" font-family="Inter Text" font-size="9" font-weight="700" fill="#181917">2.9 MW</text>',
      '  <text x="294" y="66" text-anchor="middle" font-family="Inter Text" font-size="9" font-weight="700" fill="#b12b16">1.8 MW</text>',
      '  <text x="66" y="' + (fieldH - 12) + '" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#181917">Phase 1</text>',
      '  <text x="180" y="' + (fieldH - 12) + '" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#181917">Phase 2</text>',
      '  <text x="294" y="' + (fieldH - 12) + '" text-anchor="middle" font-family="Inter Text" font-size="9" fill="#b12b16">Phase 3</text>',
      '</svg>',
    ].join('\n');
    const eventHtml = is13
      ? [
          '    <div class="se-event se-body c1 w6 l5 n3">',
          '      <p class="se-noindent">At 06:15 on 4 October, Pier 9 switched three docked cargo ships from diesel generators to shore power without stopping crane work.</p>',
          '    </div>',
          '    <p class="se-attribution se-top-snap c1 w6 l8 n1">Source: Pier 9 Substation Log, 4 October, Berth 3–5 meter record.</p>',
        ]
      : [
          '    <div class="se-event se-body c1 w4 l5 n4">',
          '      <p class="se-noindent">At 06:15 on 4 October, Pier 9 switched three docked cargo ships from diesel generators to shore power without stopping crane work.</p>',
          '    </div>',
          '    <p class="se-attribution se-top-snap c5 w2 l5 n3">Pier 9 Substation Log, 4 October, Berth 3–5.</p>',
        ];
    const explainHtml = is13
      ? [
          '    <p class="se-caption se-top-snap c1 w6 l' + (f3Start - 1) + ' n1">Substation metering across ten sailings (n = 30 berth calls).</p>',
          '    <div class="se-explanation se-body c1 w6 l' + (f3Start + 1) + ' n' + (f3Span - 1) + '">',
          '      <p class="se-noindent">Converting berth power meant matching frequency converters before arrival rather than rebuilding pier transformers. Crews staged cable vaults during planned work so tie-in took twenty minutes per hull.</p>',
          '      <p>Logs across the first ten sailings show peak diesel draw dropping from 4.2 MW to 1.8 MW once three berths share one load bus. Legacy tankers remain on schedule for retrofit next spring.</p>',
          '    </div>',
        ]
      : [
          '    <div class="se-explanation se-body c1 w4 l' + f3Start + ' n' + f3Span + '">',
          '      <p class="se-noindent">Converting berth power meant matching frequency converters before arrival rather than rebuilding pier transformers. Crews staged cable vaults during planned work so tie-in took twenty minutes per hull.</p>',
          '      <p>Logs across the first ten sailings show peak diesel draw dropping from 4.2 MW to 1.8 MW once three berths share one load bus. Legacy tankers remain on schedule for retrofit next spring.</p>',
          '    </div>',
          '    <p class="se-caption se-top-snap c5 w2 l' + f3Start + ' n3">Metering across ten sailings (n = 30 berth calls).</p>',
        ];
    const html = head + '\n' + [
      '<section class="page se-page se-mode-feature' + body13Class + '" data-grid="grid.json">',
      '  <div class="ta">',
      '    <p class="se-kicker se-top-snap c1 w6 l1 n1">Field report · Port electrification</p>',
      '    <h1 class="se-display sit c1 w6 l2 n2">Harbor power shift</h1>',
      ...eventHtml,
      '    <div class="pic se-motif c1 w6 f2 h1" data-art>',
      motifSvg,
      '    </div>',
      ...explainHtml,
      '  </div>',
      '  <div class="se-folio" data-grid-free><span>Port electrification</span><span>1</span></div>',
      '</section>',
    ].join('\n') + '\n' + footHtml;
    const copy = [
      'Field report · Port electrification',
      'Harbor power shift',
      'At 06:15 on 4 October, Pier 9 switched three docked cargo ships from diesel generators to shore power without stopping crane work.',
      is13 ? 'Source: Pier 9 Substation Log, 4 October, Berth 3–5 meter record.' : 'Pier 9 Substation Log, 4 October, Berth 3–5.',
      'Berth load shift across three commissioning phases (MW)',
      '4.2 MW',
      '2.9 MW',
      '1.8 MW',
      'Phase 1',
      'Phase 2',
      'Phase 3',
      ...(is13 ? ['Substation metering across ten sailings (n = 30 berth calls).'] : []),
      'Converting berth power meant matching frequency converters before arrival rather than rebuilding pier transformers. Crews staged cable vaults during planned work so tie-in took twenty minutes per hull.',
      'Logs across the first ten sailings show peak diesel draw dropping from 4.2 MW to 1.8 MW once three berths share one load bus. Legacy tankers remain on schedule for retrofit next spring.',
      ...(is13 ? [] : ['Metering across ten sailings (n = 30 berth calls).']),
      'Port electrification',
      '1',
    ].join('\n') + '\n';
    return { html, copy };
  }

  if (mode === 'schedule') {
    const items = [
      ['08:30–09:00', 'Registration and coffee', 'North Atrium · Desk A'],
      ['09:00–09:45', 'Opening remarks: grid reliability', 'Hall 1 · Operations panel'],
      ['10:00–10:45', 'Storage dispatch case studies', 'Hall 1 · Field engineering'],
      ['11:00–11:45', 'Breakout: interconnection queues', 'Room 204 · Policy working group'],
      ['12:00–13:15', 'Working lunch and poster walk', 'Courtyard · All tracks'],
      ['13:30–14:30', 'Closing review and published minutes', 'Hall 1 · Plenary'],
    ];
    const rowHtml = [];
    const copyLines = [
      'Programme schedule · North Hall',
      'Autumn symposium',
      'Thursday 14 October · Local time (24-hour)',
    ];
    let curLine = 7;
    items.forEach(([time, title, meta], idx) => {
      const isLast = idx === items.length - 1;
      rowHtml.push('    <p class="se-time c1 w2 l' + curLine + ' n1">' + time + '</p>');
      rowHtml.push('    <div class="se-sched-item' + (isLast ? ' se-sched-last' : '') + ' c3 w4 l' + curLine + ' n3">');
      rowHtml.push('      <p class="se-subhead">' + title + '</p>');
      rowHtml.push('      <p class="se-note se-top-snap">' + meta + '</p>');
      rowHtml.push('    </div>');
      copyLines.push(time, title, meta);
      curLine += 4;
    });
    copyLines.push('Autumn symposium', '1');
    const html = head + '\n' + [
      '<section class="page se-page se-mode-schedule' + body13Class + '" data-grid="grid.json">',
      '  <div class="ta">',
      '    <p class="se-kicker se-top-snap c1 w6 l1 n1">Programme schedule · North Hall</p>',
      '    <h1 class="se-display sit c1 w6 l2 n2">Autumn symposium</h1>',
      '    <p class="se-meta se-top-snap c1 w6 l5 n1">Thursday 14 October · Local time (24-hour)</p>',
      ...rowHtml,
      '  </div>',
      '  <div class="se-folio" data-grid-free><span>Autumn symposium</span><span>1</span></div>',
      '</section>',
    ].join('\n') + '\n' + footHtml;
    return { html, copy: copyLines.join('\n') + '\n' };
  }

  // mode === 'evidence'
  const panelSvg = (ariaLabel, rowsData) => {
    const labelW = 112, rightPad = 42, plotW = 360 - labelW - rightPad;
    const rowH = (fieldH - 8) / rowsData.length, barH = Math.min(rowH * 0.56, 14);
    const parts = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 ' + fieldH + '" role="img" aria-label="' + ariaLabel + '">',
      '  <rect x="0" y="0" width="360" height="' + fieldH + '" fill="#fbfaf5"/>',
      '  <line x1="' + labelW + '" y1="2" x2="' + labelW + '" y2="' + (fieldH - 2) + '" stroke="#181917" stroke-width="0.75"/>',
    ];
    rowsData.forEach(([label, val, hi], idx) => {
      const y = 4 + idx * rowH, c = hi ? '#b12b16' : '#181917', w = +(plotW * val / 100).toFixed(1);
      parts.push('  <text x="0" y="' + (y + rowH / 2 + 3.1).toFixed(1) + '" font-family="Inter Text" font-size="9" font-weight="' + (hi ? 700 : 400) + '" fill="#181917">' + label + '</text>');
      parts.push('  <rect x="' + labelW + '" y="' + (y + (rowH - barH) / 2).toFixed(1) + '" width="' + w + '" height="' + barH.toFixed(1) + '" fill="' + c + '"/>');
      parts.push('  <text x="' + (labelW + w + 4).toFixed(1) + '" y="' + (y + rowH / 2 + 3.1).toFixed(1) + '" font-family="Inter Text" font-size="9" font-weight="' + (hi ? 700 : 400) + '" fill="' + c + '">' + val + '%</text>');
    });
    parts.push('</svg>');
    return parts.join('\n');
  };
  const f1End = k;
  const f2Start = k + gapLines + 1;
  const f3Start = 2 * (k + gapLines) + 1;
  const f4Start = 3 * (k + gapLines) + 1;
  const html = head + '\n' + [
    '<section class="page se-page se-mode-evidence' + body13Class + '" data-grid="grid.json">',
    '  <div class="ta">',
    '    <p class="se-kicker se-top-snap c1 w6 l1 n1">Evidence brief · Verification pass rates</p>',
    '    <h1 class="se-display sit c1 w6 l2 n2">Cohort comparison</h1>',
    '    <p class="se-body c1 w6 l5 n2">Both panels share an identical 0–100% horizontal scale and 112 pt label column so bar lengths compare directly.</p>',
    '    <p class="se-denom se-top-snap c1 w6 l' + (f2Start - 1) + ' n1">Panel A · Baseline protocol (n = 48 runs; direct labels; scale 0–100%)</p>',
    '    <div class="pic se-chart c1 w6 f2 h1" data-art>',
    panelSvg('Baseline protocol pass rates on 0 to 100 percent scale', [['Build gate', 84, false], ['Schema check', 72, false], ['Cold replay', 58, true]]),
    '    </div>',
    '    <p class="se-denom se-top-snap c1 w6 l' + (f3Start - 1) + ' n1">Panel B · Revised protocol (n = 52 runs; direct labels; scale 0–100%)</p>',
    '    <div class="pic se-chart c1 w6 f3 h1" data-art>',
    panelSvg('Revised protocol pass rates on 0 to 100 percent scale', [['Build gate', 92, false], ['Schema check', 88, false], ['Cold replay', 86, true]]),
    '    </div>',
    '    <div class="se-evidence-block se-body c1 w6 l' + f4Start + ' n' + k + '">',
    '      <p class="se-noindent">Cold replay pass rate rose by 28 percentage points under the revised protocol (86% of 52 runs vs 58% of 48 runs), while build-gate and schema checks remained above baseline.</p>',
    '    </div>',
    '  </div>',
    '  <div class="se-folio" data-grid-free><span>Verification pass rates</span><span>1</span></div>',
    '</section>',
  ].join('\n') + '\n' + footHtml;
  const copy = [
    'Evidence brief · Verification pass rates',
    'Cohort comparison',
    'Both panels share an identical 0–100% horizontal scale and 112 pt label column so bar lengths compare directly.',
    'Panel A · Baseline protocol (n = 48 runs; direct labels; scale 0–100%)',
    'Build gate', '84%', 'Schema check', '72%', 'Cold replay', '58%',
    'Cold replay pass rate rose by 28 percentage points under the revised protocol (86% of 52 runs vs 58% of 48 runs), while build-gate and schema checks remained above baseline.',
    'Panel B · Revised protocol (n = 52 runs; direct labels; scale 0–100%)',
    'Build gate', '92%', 'Schema check', '88%', 'Cold replay', '86%',
    'Verification pass rates',
    '1',
  ].join('\n') + '\n';
  return { html, copy };
}

if (initMode) {
  const starter = buildStarter(initMode);
  writeFileSync(join(out, 'page.html'), starter.html);
  writeFileSync(join(out, 'copy.txt'), starter.copy);
}

const inch = v => (v / 72).toFixed(3).replace(/\.?0+$/, '') + ' in';
console.log('GRID  ' + gridJsonPath + ' and grid.css');
if (initMode) console.log('INIT  ' + join(out, 'page.html') + ' and copy.txt (mode: ' + initMode + ')');
console.log('page  ' + inch(W) + ' x ' + inch(H) + (spread ? ' (each page of a spread; mark pages .left and .right)' : ''));
console.log('type area  ' + inch(areaW) + ' x ' + inch(areaH) + ' = ' + lines + ' lines of ' + lead + ' pt; margins top ' + inch(mt) + ', inside ' + inch(mi) + ', outside ' + inch(mo) + ', bottom ' + inch(bottom) + (Math.abs(bottom - mb) > 0.01 ? ' (asked ' + inch(mb) + '; the ' + r3(bottom - mb) + ' pt left after whole lines goes here)' : ''));
console.log('columns  ' + cols + ' of ' + r3(colW) + ' pt (' + inch(colW) + ') with ' + r3(gut) + ' pt gutters: about ' + Math.round(charsPerLine) + ' characters, ' + wordsPerLine.toFixed(1) + ' words a line of ' + size + ' pt ' + font);
console.log('fields  ' + rows + ' rows of ' + k + ' lines, ' + gapLines + ' empty line' + (gapLines === 1 ? '' : 's') + ' between; ' + cols * rows + ' fields, each ' + r3(colW) + ' x ' + r3(fieldBottoms[0] - fieldTops[0]) + ' pt (cap line of the first line to the foot of the last)');
const options = []; for (let r = 2; r <= 16; r++) for (let g = 1; g <= 2; g++) { const kk = (lines - (r - 1) * g) / r; if (Number.isInteger(kk) && kk >= 2) options.push(r + ' x ' + kk + (g > 1 ? ' (' + g + '-line gaps)' : '')); }
console.log('the ' + lines + ' lines also divide exactly into rows x lines: ' + (options.join(', ') || 'no other even division'));
const baseShares = [[1, 2], [2, 3], [1, 1], [3, 2], [2, 1], [3, 1], [4, 1]];
if (preset === 'swiss-editorial') baseShares.splice(2, 0, [3, 4]);
const shares = baseShares.map(([p, q]) => r3(lead * p / q) + ' pt' + (q > 1 ? ' (' + q + ' lines in ' + p + ')' : p > 1 ? ' (' + p + ' lines)' : ''));
console.log('leadings that stay on this baseline grid: ' + shares.join(', '));
for (let r = 0; r < rows; r++) console.log('  row ' + (r + 1) + ': class f' + (r + 1) + ', lines ' + (r * (k + gapLines) + 1) + ' to ' + (r * (k + gapLines) + k) + ', top ' + fieldTops[r] + ' pt, bottom ' + fieldBottoms[r] + ' pt');
if (preset === 'swiss-editorial') {
  console.log('spans (w2-w6):');
  for (let w = 2; w <= cols; w++) {
    const sw = r3(w * colW + (w - 1) * gut);
    const bodyWpl = (sw * m.perPt / 6).toFixed(1);
    const noteWpl = m.notePerPt ? (sw * m.notePerPt / 6).toFixed(1) : '?';
    console.log('  w' + w + ': ' + sw + ' pt (~' + bodyWpl + ' wpl at ' + size + '/' + lead + ', ~' + noteWpl + ' wpl at 9/12 notes)');
  }
  console.log('link  <link rel="stylesheet" href="' + presetCssHref + '">');
}
if (wordsPerLine < 5 && preset !== 'swiss-editorial') console.log('warn  a single column holds about ' + wordsPerLine.toFixed(1) + ' words a line; running text that narrow breaks words and phrases apart. Span two columns for text, or set fewer columns.');
if (wordsPerLine > 13) console.log('warn  a single column holds about ' + wordsPerLine.toFixed(1) + ' words a line; lines that long make the eye lose its place on the way back. Use more columns or a larger size.');
