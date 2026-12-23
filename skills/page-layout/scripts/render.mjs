#!/usr/bin/env node
// render.mjs: HTML page(s) -> PDF, one PNG per page, a contact sheet, and a fault report. A page that declares a grid
// (data-grid="grid.json" from grid.mjs) also gets <name>-grid-pN.png, the page with its grid drawn over it.
// Swiss editorial preset pages (or --phone) also rasterize each PDF page at phone width (default 390 px) via pdftoppm.
// usage: node render.mjs page.html [--out DIR] [--scale 2] [--pages SELECTOR] [--strict] [--phone|--no-phone] [--phone-width 390] [--standalone-in-out] [--overwrite] [--no-sandbox]
// Output goes to --out, else $PAGE_LAYOUT_SCRATCH/<name>-<id>, else page-layout/<name>-<id> in the system temp folder,
// where <id> comes from the page's full path, so two pages with the same name never share an output folder.
// Pages are elements with class "page" sized in CSS; --pages SELECTOR marks other elements as pages instead.
// Exit code 1 when any error is found (with --strict, warnings too); exit code 2 on invalid CLI arguments or missing browser/required tool.
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, dirname, basename, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { findChrome, inlineIncludes, launch, ownScratch, readBeside } from './cdp.mjs';
import { inspectPdfFonts, parsePdffontsOutput, parsePdfinfoOutput } from './pdf-fonts.mjs';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(here, '..', 'assets');
const swissCssReal = existsSync(join(assetsDir, 'swiss-editorial.css')) ? realpathSync(join(assetsDir, 'swiss-editorial.css')) : null;
const PDFTOPPM_MISSING_HINT = 'pdftoppm (from Poppler) is not installed on PATH; pass --no-phone to skip phone-width PDF rasterization, or ask the user before installing Poppler (macOS: brew install poppler; Debian/Ubuntu: apt-get install poppler-utils with admin privileges)';

const USAGE = 'usage: node render.mjs page.html [--out DIR] [--scale 2] [--pages SELECTOR] [--strict] [--phone|--no-phone] [--phone-width 390] [--standalone-in-out] [--overwrite] [--no-sandbox]';
const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--out', '--scale', '--pages', '--phone-width']);
const BOOL_FLAGS = new Set(['--strict', '--standalone-in-out', '--no-sandbox', '--overwrite', '--phone', '--no-phone', '-h', '--help']);
const opts = {};
const pos = [];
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
      if (!inlineVal.length) { console.error('render.mjs: missing value for ' + flag); process.exit(2); }
      opts[flag] = inlineVal;
    } else {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) { console.error('render.mjs: missing value for ' + flag); process.exit(2); }
      opts[flag] = args[++i];
    }
  } else if (BOOL_FLAGS.has(flag)) {
    if (inlineVal !== null) { console.error('render.mjs: flag ' + flag + ' does not take a value'); process.exit(2); }
    opts[flag] = true;
  } else if (raw.startsWith('--') || raw.startsWith('-')) {
    console.error('render.mjs: unknown option: ' + raw);
    process.exit(2);
  } else {
    pos.push(raw);
  }
}
if (opts['--phone'] && opts['--no-phone']) {
  console.error('render.mjs: cannot pass both --phone and --no-phone');
  process.exit(2);
}
const input = pos.length === 1 && pos[0].endsWith('.html') ? pos[0] : null;
if (!input) { console.error(USAGE); process.exit(2); }
const src = resolve(input);
if (!existsSync(src)) { console.error('render.mjs: input file not found: ' + src); process.exit(2); }
const scale = Number(opts['--scale'] ?? '2');
if (!Number.isFinite(scale) || scale <= 0 || scale > 8) { console.error('render.mjs: --scale must be a positive number up to 8'); process.exit(2); }
const phoneWidth = opts['--phone-width'] !== undefined ? Number(opts['--phone-width']) : 390;
if (!Number.isInteger(phoneWidth) || phoneWidth < 240 || phoneWidth > 1200) {
  console.error('render.mjs: --phone-width must be an integer from 240 to 1200');
  process.exit(2);
}
const pagesSel = opts['--pages'] || '';
const strict = !!opts['--strict'];
const standaloneInOut = !!opts['--standalone-in-out'];
const overwrite = !!opts['--overwrite'];
const wantExplicitPhone = !!opts['--phone'];
const disablePhone = !!opts['--no-phone'];
const stem = basename(src, '.html');

// Preflight pdftoppm before launching Chrome when explicit --phone was requested.
if (wantExplicitPhone) {
  const probe = spawnSync('pdftoppm', ['-v'], { encoding: 'utf8', timeout: 10000 });
  if (probe.error && probe.error.code === 'ENOENT') {
    console.error('render.mjs: ' + PDFTOPPM_MISSING_HINT);
    process.exit(2);
  }
}

let out;
try { out = resolve(opts['--out'] || ownScratch(stem + '-' + createHash('sha256').update(src).digest('hex').slice(0, 8))); } catch (e) { console.error('render.mjs: ' + e.message); process.exit(2); }
mkdirSync(out, { recursive: true });

function decodePng(buf) {
  let p = 8, w, h, ct, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; if (data[8] !== 8 || data[12]) throw new Error('unsupported PNG'); }
    if (type === 'IDAT') idat.push(data);
    if (type === 'IEND') break;
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : ct === 0 ? 1 : ct === 4 ? 2 : 0;
  if (!bpp) throw new Error('unsupported PNG colour type ' + ct);
  const raw = inflateSync(Buffer.concat(idat)), stride = w * bpp, px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[o + x - bpp] : 0, b = y ? px[o - stride + x] : 0, c = x >= bpp && y ? px[o - stride + x - bpp] : 0;
      let v = row[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[o + x] = v & 255;
    }
  }
  return { w, h, bpp, px };
}

function buildInlinedSwissCss() {
  if (!swissCssReal) return null;
  const swissText = readFileSync(swissCssReal, 'utf8');
  const fontsPath = join(assetsDir, 'fonts.css');
  let fontsText = existsSync(fontsPath) ? readFileSync(fontsPath, 'utf8') : '';
  // Rewrite relative font URLs to resolved file:// URLs inside assets/fonts/ so standalone copies retain bundled fonts.
  fontsText = fontsText.replace(/url\((["']?)(fonts\/[^)"']+)\1\)/g, (_m, _q, rel) => {
    const abs = join(assetsDir, rel);
    return 'url("' + pathToFileURL(abs).href + '")';
  });
  return swissText.replace(/@import\s+url\((["']?)fonts\.css\1\)\s*;/, () => fontsText);
}

const isPlainFileName = f => typeof f === 'string' && f.length > 0 && f === basename(f) && !f.includes('/') && !f.includes('\\') && f !== '.' && f !== '..';
const manifestPath = join(out, '.page-layout-outputs.json');
const isLink = f => { try { return lstatSync(f).isSymbolicLink(); } catch { return false; } };
const linkRefusal = f => 'refusing to write through the link ' + f + ' (move it away or use a fresh --out folder)';
if (isLink(manifestPath)) { console.error('render.mjs: ' + linkRefusal(manifestPath)); process.exit(2); }
const ownedOutputs = new Set();
let outputsWritten = false;
try {
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (m && m.generator === 'page-layout render.mjs' && Array.isArray(m.files)) for (const f of m.files) if (isPlainFileName(f)) ownedOutputs.add(f);
} catch {}
const flushManifest = () => {
  if (!outputsWritten || isLink(manifestPath)) return;
  try {
    writeFileSync(manifestPath, JSON.stringify({ generator: 'page-layout render.mjs', files: [...ownedOutputs].sort() }, null, 2) + '\n');
  } catch {}
};
const writeOwned = (filePath, data) => {
  const name = basename(filePath);
  if (isLink(filePath)) throw new Error(linkRefusal(filePath));
  if (!overwrite && existsSync(filePath) && !ownedOutputs.has(name)) {
    throw new Error('refusing to overwrite unrelated file ' + filePath + ' (pass --overwrite or use a fresh --out folder)');
  }
  writeFileSync(filePath, data);
  ownedOutputs.add(name);
  outputsWritten = true;
};

const srcHintText = (() => { try { return readFileSync(src, 'utf8'); } catch { return ''; } })();
const looksPreset = /swiss-editorial\.css|\bse-page\b|data-preset\s*=\s*["']swiss-editorial["']/.test(srcHintText);
if (!overwrite) {
  const planned = [stem + '.pdf', stem + '-report.json', stem + '-contact.png', stem + '-p1.png'];
  if (wantExplicitPhone || (looksPreset && !disablePhone)) {
    planned.push(stem + '-phone-p1.png', stem + '-phone-contact.png', stem + '-phone-contact-1.png');
  }
  for (const name of planned) {
    const target = join(out, name);
    if (existsSync(target) && !ownedOutputs.has(name)) {
      console.error('render.mjs: refusing to overwrite unrelated file ' + target + ' (pass --overwrite or use a fresh --out folder)');
      process.exit(1);
    }
  }
}

let b;
try { b = await launch({ noSandbox: !!opts['--no-sandbox'], deadline: 120000, allowedRoots: [dirname(src), assetsDir, out, '/usr/share/fonts', '/usr/local/share/fonts', '/Library/Fonts', '/System/Library/Fonts'] }); } catch (e) { console.error('render.mjs: ' + e.message); process.exit(2); }
if (b.chromeMajor && b.chromeMajor < 133) console.error('warn  Chrome ' + b.chromeMajor + ' detected; Chrome 133+ is required for CSS text-box (.sit/.hang) alignment');
const report = { file: src, pages: [], issues: [], editableSource: null };
const shoot = async d => Buffer.from((await b.page('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: d.x, y: d.y, width: d.w, height: d.h, scale: 1 } }, 600000)).data, 'base64');
const pageBoxes = () => b.evaluate('[...document.querySelectorAll(".page")].map(p => { const r = p.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }; })', { isolated: true });

let usedTransform = false;
try {
  await b.page('Emulation.setEmulatedMedia', { media: 'print' });
  await b.goto(pathToFileURL(src).href);
  if (pagesSel) await b.evaluate('for (const el of document.querySelectorAll(' + JSON.stringify(pagesSel) + ')) el.classList.add("page")', { isolated: true });
  await b.evaluate('for (const i of document.images) i.loading = "eager"; Promise.race([document.fonts.ready.then(() => Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })))), new Promise(r => setTimeout(r, 20000))]).then(() => new Promise(r => setTimeout(r, 400)))', { isolated: true });
  const unread = await inlineIncludes(b, src, {
    onWarning: ({ ref, msg }) => {
      report.issues.push({ sev: 'warn', check: 'include-css-stripped', page: 0, where: ref, msg });
    },
  });
  const REMOTE = 'the page asks for a file on the web, which the renderer does not fetch; save the file next to the page and link the local copy';
  const OUTSIDE_ROOT = 'the page asks for a local file outside the allowed roots (the page\'s own folder, assets/, --out, and system font folders); copy the file beside the page';
  for (const f of unread) if (f.remote) report.issues.push({ sev: 'error', check: 'remote-file', page: 0, where: f.shown, msg: REMOTE });
  else report.issues.push({ sev: 'error', check: 'image-missing', page: 0, where: f.shown, msg: 'data-include could not read ' + f.shown + '; it must be a file in the page\'s own folder or below it' });
  // data-fit: size a one-line element so its text fills its width exactly; data-fit="120" caps it at 120 pt.
  await b.evaluate("for (const el of document.querySelectorAll('[data-fit]')) { el.style.whiteSpace = 'nowrap'; el.style.display = 'block'; const cap = parseFloat(el.dataset.fit) || 2000; let lo = 4, hi = cap; const fits = pt => { el.style.fontSize = pt + 'pt'; const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect().width <= el.clientWidth - 0.5; }; for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; fits(mid) ? lo = mid : hi = mid; } el.style.fontSize = Math.floor(lo * 10) / 10 + 'pt'; }", { isolated: true });
  await b.evaluate('document.fonts.ready', { isolated: true });
  usedTransform = Boolean(await b.evaluate('document.querySelectorAll("[data-include], [data-fit]").length', { isolated: true }));
  if (usedTransform) {
    // Check if any linked stylesheet resolves to assets/swiss-editorial.css so standalone HTML inlines it with resolved fonts.css URLs.
    const linkHrefs = await b.evaluate('[...document.querySelectorAll("link[rel~=stylesheet][href]")].map((el, i) => [i, el.href])', { isolated: true });
    const swissLinkIndices = [];
    if (swissCssReal) {
      for (const [idx, href] of linkHrefs) {
        try {
          const u = new URL(href);
          if (u.protocol === 'file:' && realpathSync(fileURLToPath(u)) === swissCssReal) swissLinkIndices.push(idx);
        } catch {}
      }
    }
    const inlinedSwiss = swissLinkIndices.length ? buildInlinedSwissCss() : null;
    const html = await b.evaluate('((swissIdx, swissCss) => { const d = document.documentElement.cloneNode(true); for (const el of d.querySelectorAll("[data-include]")) el.removeAttribute("data-include"); for (const el of d.querySelectorAll("[data-fit]")) el.removeAttribute("data-fit"); if (swissCss && swissIdx.length) { const links = [...d.querySelectorAll("link[rel~=stylesheet][href]")]; for (const idx of swissIdx) { const lk = links[idx]; if (!lk) continue; const st = document.createElement("style"); st.setAttribute("data-pl-inlined", "swiss-editorial"); st.textContent = swissCss; lk.replaceWith(st); } } const m = document.createElement("meta"); m.name = "generator"; m.content = "page-layout render.mjs"; (d.querySelector("head") || d).prepend(m); return "<!doctype html>\\n" + d.outerHTML; })(' + JSON.stringify(swissLinkIndices) + ', ' + JSON.stringify(inlinedSwiss) + ')', { isolated: true });
    // Beside the page, replacing only a copy this tool wrote (it carries the generator line); else in the output folder.
    const beside = join(dirname(src), stem + '.standalone.html'), inOut = join(out, stem + '.standalone.html');
    const ours = f => { try { return !lstatSync(f).isSymbolicLink() && readFileSync(f, 'utf8').includes('<meta name="generator" content="page-layout render.mjs">'); } catch (e) { return e.code === 'ENOENT'; } };
    const put = f => { if (!ours(f)) return false; try { writeFileSync(f, html); return true; } catch { return false; } };
    if (standaloneInOut) {
      if (put(inOut)) report.standalone = inOut;
      else report.standaloneMoved = 'kept';
    } else if (put(beside)) report.standalone = beside;
    else { report.standaloneMoved = ours(beside) ? 'read-only' : 'kept'; if (inOut !== beside && put(inOut)) report.standalone = inOut; }
  }
  report.editableSource = report.standalone || (usedTransform ? null : src);

  const dims = await pageBoxes();
  if (!dims.length) throw new Error('no element with class "page" found (or pass --pages SELECTOR)');
  const docW = Math.ceil(Math.max(...dims.map(d => d.x + d.w))), docH = Math.ceil(Math.max(...dims.map(d => d.y + d.h)));
  await b.page('Emulation.setDeviceMetricsOverride', { width: docW, height: Math.min(docH, 16000), deviceScaleFactor: scale, mobile: false });
  await new Promise(r => setTimeout(r, 300));

  // Load grids BEFORE checks.js so preset guards receive grid.preset, grid.body.size, and grid.body.leading.
  const grids = [];
  for (const [ref, url] of await b.evaluate("[...new Set([...document.querySelectorAll('.page[data-grid]')].map(p => p.getAttribute('data-grid')))].map(ref => { try { return [ref, new URL(ref, document.baseURI).href]; } catch { return [ref, 'invalid:']; } })", { isolated: true })) {
    const g = readBeside(src, url);
    let grid;
    try { grid = JSON.parse(g.text); } catch {}
    grids.push([ref, grid ? { grid } : { shown: g.shown || ref }]);
    if (g.error === 'remote') report.issues.push({ sev: 'error', check: 'remote-file', page: 0, where: g.shown, msg: REMOTE });
  }
  const checks = await b.evaluate('(' + readFileSync(join(here, 'checks.js'), 'utf8') + ')(' + JSON.stringify(grids) + ')', { isolated: true });
  report.issues.push(...checks.issues);
  const presetPages = new Set(checks.stats.presetPages || []);
  const hasPreset = Boolean(checks.stats.hasPreset);
  const grid = await b.evaluate('(' + readFileSync(join(here, 'gridcheck.js'), 'utf8') + ')(' + JSON.stringify(grids) + ')', { isolated: true });
  report.issues.push(...grid.issues);
  if (grid.pages.length) report.grid = grid.pages;

  // Fallback glyphs: ask Chrome which fonts drew each element's text. A system font drawing even one character means
  // the page's font lacks it; probe each character of such an element to name the ones that fell back.
  await b.page('DOM.enable'); await b.page('CSS.enable');
  const tagged = await b.evaluate("(() => { for (const e of document.querySelectorAll('[data-plf]')) e.removeAttribute('data-plf'); for (const e of document.querySelectorAll('[data-plprobe]')) e.removeAttribute('data-plprobe'); let i = 0; for (const el of document.querySelectorAll('.page, .page *')) { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue; if ([...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())) el.setAttribute('data-plf', String(i++)); } return i; })()", { isolated: true });
  const nodesFor = async sel => (await b.page('DOM.querySelectorAll', { nodeId: (await b.page('DOM.getDocument', { depth: 0 })).root.nodeId, selector: sel })).nodeIds;
  const systemFonts = async id => (await b.page('CSS.getPlatformFontsForNode', { nodeId: id })).fonts.filter(f => !f.isCustomFont && f.glyphCount > 0);
  const attrOf = (attrs, name) => { for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === name) return attrs[i + 1]; return ''; };
  const fellBack = [];
  if (tagged) for (const id of await nodesFor('[data-plf]')) {
    const sys = await systemFonts(id);
    if (!sys.length) continue;
    const idx = attrOf((await b.page('DOM.getAttributes', { nodeId: id })).attributes || [], 'data-plf');
    if (/^\d+$/.test(idx)) fellBack.push({ idx, fonts: sys.map(f => f.familyName) });
  }
  for (const f of fellBack) {
    const idxArg = JSON.stringify(f.idx);
    const chars = await b.evaluate('((idx) => { const el = document.querySelector(\'[data-plf="\' + idx + \'"]\'); if (!el) return null; const cs = [...new Set([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join("").replace(/\\s/g, ""))]; const ns = el.namespaceURI; cs.forEach((c, i) => { const s = document.createElementNS(ns, ns.includes("svg") ? "tspan" : "span"); s.setAttribute("data-plprobe", String(i)); s.textContent = c; el.appendChild(s); }); el.getBoundingClientRect(); return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(cs)))); })(' + idxArg + ')', { isolated: true });
    if (!chars) continue;
    const bad = [];
    for (const id of await nodesFor('[data-plf="' + f.idx + '"] > [data-plprobe]')) {
      const pIdx = attrOf((await b.page('DOM.getAttributes', { nodeId: id })).attributes || [], 'data-plprobe');
      const i = /^\d+$/.test(pIdx) ? Number(pIdx) : -1;
      if (i >= 0 && i < chars.length && (await systemFonts(id)).length) bad.push(chars[i]);
    }
    const info = await b.evaluate('((idx) => { const el = document.querySelector(\'[data-plf="\' + idx + \'"]\'); if (!el) return null; el.querySelectorAll("[data-plprobe]").forEach(s => s.remove()); const pages = [...document.querySelectorAll(".page")]; const t = (el.textContent || "").trim().replace(/\\s+/g, " "); return { page: pages.indexOf(el.closest(".page")) + 1, where: el.tagName.toLowerCase() + (t ? \' "\' + t.slice(0, 48) + (t.length > 48 ? "…" : "") + \'"\' : ""), family: getComputedStyle(el).fontFamily.split(",")[0].trim().replace(/["\']/g, ""), all: [...new Set([...t.replace(/\\s/g, "")])].length }; })(' + idxArg + ')', { isolated: true });
    if (!info) continue;
    const list = bad.map(c => '"' + c + '" (U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + ')').join(', ');
    report.issues.push({ sev: 'error', check: 'font-fallback', page: info.page, where: info.where, msg: (bad.length && bad.length < info.all ? 'character' + (bad.length > 1 ? 's ' : ' ') + list + (bad.length > 1 ? ' are' : ' is') + ' not in "' + info.family + '", so Chrome drew ' + (bad.length > 1 ? 'them' : 'it') : 'the text is not in "' + info.family + '", so Chrome drew it') + ' in ' + f.fonts.join(', ') + '; set ' + (bad.length === 1 ? 'it' : 'them') + ' in a font that has ' + (bad.length === 1 ? 'it' : 'them') });
  }
  await b.evaluate("for (const e of document.querySelectorAll('[data-plf]')) e.removeAttribute('data-plf')", { isolated: true });
  const dims2 = await pageBoxes();
  for (let i = 0; i < dims2.length; i++) {
    const file = join(out, stem + '-p' + (i + 1) + '.png');
    writeOwned(file, await shoot(dims2[i]));
    report.pages.push({ ...(checks.stats.pages[i] || { page: i + 1 }), png: basename(file) });
  }
  // Grid overlay: columns tinted, field edges and baselines drawn, blocks the grid report flags boxed in red.
  for (const o of grid.overlay) {
    const d = dims2[o.page - 1], n = Math.floor((o.H - o.B0) / o.L);
    let svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + o.W + '" height="' + o.H + '" viewBox="0 0 ' + o.W + ' ' + o.H + '">';
    for (const [a, c] of o.cols) svg += '<rect x="' + a + '" y="0" width="' + (c - a) + '" height="' + o.H + '" fill="rgba(0,160,255,0.10)"/>';
    for (let k = -Math.floor(o.B0 / o.L); k <= n; k++) svg += '<line x1="0" x2="' + o.W + '" y1="' + (o.B0 + k * o.L) + '" y2="' + (o.B0 + k * o.L) + '" stroke="rgba(0,160,255,0.55)" stroke-width="0.5"/>';
    o.fieldTops.forEach((t, i) => { for (const [a, c] of o.cols) svg += '<rect x="' + a + '" y="' + t + '" width="' + (c - a) + '" height="' + (o.fieldBottoms[i] - t) + '" fill="none" stroke="rgba(230,0,140,0.8)" stroke-width="0.75"/>'; });
    for (const x of o.bad) svg += '<rect x="' + x.l + '" y="' + x.t + '" width="' + x.w + '" height="' + x.h + '" fill="rgba(255,0,0,0.08)" stroke="red" stroke-width="1.5"/>';
    svg += '</svg>';
    await b.evaluate('(() => { const d = document.createElement("div"); d.id = "__grid"; d.style.cssText = "position:absolute;z-index:2147483647;pointer-events:none;left:' + d.x + 'px;top:' + d.y + 'px;width:' + d.w + 'px;height:' + d.h + 'px"; d.innerHTML = ' + JSON.stringify(svg) + '; document.body.appendChild(d); })()', { isolated: true });
    const file = join(out, stem + '-grid-p' + o.page + '.png');
    writeOwned(file, await shoot(d));
    report.pages[o.page - 1].gridPng = basename(file);
    await b.evaluate('document.getElementById("__grid").remove()', { isolated: true });
  }
  // Type on pictures (marked data-overlap): hide the type, screenshot what is behind it, compare.
  const over = await b.evaluate(readFileSync(join(here, 'overlap.js'), 'utf8'), { isolated: true });
  report.overlapTexts = over.reduce((a, p) => a + p.length, 0);
  if (over.some(p => p.length)) {
    await b.evaluate("(() => { const s = document.createElement('style'); s.id = '__hide'; s.textContent = '[data-overlap], [data-overlap] *, [data-pl-on-art], [data-pl-on-art] * { color: transparent !important; text-decoration-color: transparent !important; text-shadow: none !important; }'; document.head.appendChild(s); })()", { isolated: true });
    const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const ratio = (a, c) => (Math.max(a, c) + 0.05) / (Math.min(a, c) + 0.05);
    for (let i = 0; i < dims2.length; i++) {
      if (!over[i].length) continue;
      const d = dims2[i], img = decodePng(await shoot(d)), k = img.w / d.w;
      for (const t of over[i]) {
        const tl = lum(t.rgb), ls = [];
        for (const r of t.rects) for (let y = Math.floor(r.t * k); y < (r.t + r.h) * k; y += 2) for (let x = Math.floor(r.l * k); x < (r.l + r.w) * k; x += 2) {
          if (x < 0 || y < 0 || x >= img.w || y >= img.h) continue; const o = (y * img.w + x) * img.bpp; ls.push(lum([img.px[o], img.px[o + 1], img.px[o + 2]])); }
        if (!ls.length) continue;
        ls.sort((p, q) => p - q);
        const worst = tl < 0.5 ? ls[Math.floor(ls.length * 0.1)] : ls[Math.floor(ls.length * 0.9)];
        const cr = ratio(tl, worst), large = t.pt >= 18 || (t.pt >= 14 && t.bold);
        const msg = 'type on a picture has ' + cr.toFixed(1) + ':1 contrast against the busiest tenth of what is behind it (' + t.pt.toFixed(1) + ' pt' + (large ? ', large' : '') + '); readers lose it';
        if (cr < (large ? 2 : 3)) report.issues.push({ sev: 'error', check: 'overlap-contrast', page: i + 1, where: '"' + t.text + '"', msg });
        else if (cr < (large ? 3 : 4.5)) report.issues.push({ sev: 'warn', check: 'overlap-contrast', page: i + 1, where: '"' + t.text + '"', msg });
      }
    }
    await b.evaluate("document.getElementById('__hide').remove()", { isolated: true });
  }
  // Blocked requests: split out-of-root file: URLs from remote web requests.
  for (const url of b.blocked) {
    if (/^file:/i.test(url)) report.issues.push({ sev: 'error', check: 'local-file-outside-root', page: 0, where: url, msg: OUTSIDE_ROOT });
    else report.issues.push({ sev: 'error', check: 'remote-file', page: 0, where: url, msg: REMOTE });
  }
  const pageMargins = await b.evaluate("(texts => { const m = { top: 0, right: 0, bottom: 0, left: 0 }; const px = v => { if (!v) return 0; const d = document.createElement('div'); d.style.cssText = 'position:absolute;visibility:hidden;width:' + v; document.body.appendChild(d); const w = d.getBoundingClientRect().width; d.remove(); return w; }; for (const t of texts) { const s = new CSSStyleSheet(); try { s.replaceSync(t); } catch { continue; } for (const r of s.cssRules) if (r.type === CSSRule.PAGE_RULE && !r.selectorText) for (const k of Object.keys(m)) { const v = r.style.getPropertyValue('margin-' + k) || (r.style.margin ? r.style.margin.split(' ')[0] : ''); if (v) m[k] = px(v); } } return m; })(" + JSON.stringify(await b.styleSheets()) + ")", { isolated: true });
  const pdf = await b.page('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, generateTaggedPDF: true }, 600000);
  const pdfBuf = Buffer.from(pdf.data, 'base64');
  const pdfFile = join(out, stem + '.pdf');
  writeOwned(pdfFile, pdfBuf);

  // Structural PDF inspection (replaces raw latin1 regex scanning; cross-checks with pdffonts on unsupported PDFs).
  const pdfInfo = inspectPdfFonts(pdfBuf);
  let fontSummary = pdfInfo;
  let fontSource = 'structural';
  if (pdfInfo.allEmbedded === null) {
    let crossChecked = null;
    try {
      const pf = await execFileAsync('pdffonts', [pdfFile], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
      crossChecked = parsePdffontsOutput(pf.stdout);
    } catch {}
    if (crossChecked) {
      fontSummary = { ...pdfInfo, ...crossChecked };
      fontSource = 'pdffonts';
    } else {
      const reason = pdfInfo.unsupportedReason || pdfInfo.parseError || 'unknown PDF structure';
      report.issues.push({
        sev: hasPreset ? 'error' : 'warn',
        check: 'pdf-font-inspect-unknown',
        page: 0,
        where: basename(pdfFile),
        msg: 'could not structurally verify embedded PDF fonts (' + reason + ') and pdffonts cross-check was unavailable',
      });
    }
  }
  let pdfPages = pdfInfo.pages || 0;
  let boxes = Array.isArray(pdfInfo.mediaBoxes) ? [...pdfInfo.mediaBoxes] : [];
  if (pdfPages === 0 || !boxes.some(Boolean)) {
    try {
      const pi = await execFileAsync('pdfinfo', ['-f', '1', '-l', String(Math.max(dims2.length + 4, 20)), pdfFile], { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
      const parsed = parsePdfinfoOutput(pi.stdout);
      if (parsed) {
        if (!pdfPages && parsed.pages) pdfPages = parsed.pages;
        if (!boxes.some(Boolean) && parsed.mediaBoxes.some(Boolean)) boxes = [...parsed.mediaBoxes];
      }
    } catch {}
  }
  const firstBox = boxes.find(Boolean) || null;
  if ((pdfPages === 0 || !firstBox) && !report.issues.some(i => i.check === 'pdf-font-inspect-unknown')) {
    const reason = pdfInfo.unsupportedReason || pdfInfo.parseError || 'PDF page count or MediaBox could not be verified';
    report.issues.push({
      sev: hasPreset ? 'error' : 'warn',
      check: 'pdf-font-inspect-unknown',
      page: 0,
      where: basename(pdfFile),
      msg: 'could not verify PDF page count or paper MediaBox (' + reason + '); pagination, page-size, and preset-trim checks could not verify PDF geometry',
    });
  }
  report.pdf = basename(pdfFile);
  report.pdfPages = pdfPages;
  report.pdfFonts = fontSummary.fontNames || [];
  report.pdfEmbeddedFonts = {
    allEmbedded: fontSummary.allEmbedded,
    hasType3: Boolean(fontSummary.hasType3),
    unembeddedFonts: fontSummary.unembeddedFonts || [],
    fonts: fontSummary.fonts || [],
    source: fontSource,
    ...(pdfInfo.unsupportedReason ? { unsupportedReason: pdfInfo.unsupportedReason } : {}),
    ...(pdfInfo.parseError ? { parseError: pdfInfo.parseError } : {}),
  };
  if (fontSummary.hasType3) {
    report.issues.push({ sev: 'error', check: 'pdf-type3', page: 0, where: '', msg: 'the PDF embeds Type 3 fonts (Chrome does this with variable fonts); many printers reject them. Use static font files, such as those in assets/fonts' });
  }
  if (fontSummary.allEmbedded === false) {
    report.issues.push({
      sev: 'error',
      check: 'pdf-unembedded-font',
      page: 0,
      where: (fontSummary.unembeddedFonts || []).join(', '),
      msg: 'the PDF references unembedded font(s): ' + (fontSummary.unembeddedFonts || []).join(', ') + '; use static bundled font files from assets/fonts.css or embed every font stream',
    });
  } else if (hasPreset && fontSummary.allEmbedded === true && (fontSummary.fonts || []).length === 0 && checks.stats.hasVisibleText) {
    report.issues.push({
      sev: 'error',
      check: 'pdf-unembedded-font',
      page: 0,
      where: basename(pdfFile),
      msg: 'preset PDF contains visible text but 0 embedded PDF fonts',
    });
  }

  // Inherited structural /MediaBox extraction (replaces spoofable raw regex scan).
  if (firstBox) {
    const paperOf = mb => ({ w: (mb[2] - mb[0]) / 72 * 96, h: (mb[3] - mb[1]) / 72 * 96 }), paper = paperOf(firstBox);
    report.paperIn = [+(paper.w / 96).toFixed(3), +(paper.h / 96).toFixed(3)];
    const inch = v => (v / 96).toFixed(3).replace(/\.?0+$/, '');
    dims2.forEach((d, i) => {
      const sheet = paperOf(boxes[i] || firstBox), area = { w: sheet.w - pageMargins.left - pageMargins.right, h: sheet.h - pageMargins.top - pageMargins.bottom };
      if (d.w > area.w + 1.5 || d.h > area.h + 1.5) report.issues.push({ sev: 'error', check: 'page-size', page: i + 1, where: '', msg: 'the page box is ' + inch(d.w) + ' x ' + inch(d.h) + ' in but it prints on ' + inch(area.w) + ' x ' + inch(area.h) + ' in (the @page size less its margins), so the extra is cut off or spills onto another sheet; make the page box and @page size match' });
      else if (d.w < area.w - 1.5 || d.h < area.h - 1.5) report.issues.push({ sev: 'warn', check: 'page-size', page: i + 1, where: '', msg: 'the page box is ' + inch(d.w) + ' x ' + inch(d.h) + ' in but the paper is ' + inch(area.w) + ' x ' + inch(area.h) + ' in, so the sheet has a blank strip; make them match' });
      if (presetPages.has(i + 1)) {
        const pw = sheet.w / 96, ph = sheet.h / 96, bw = d.w / 96, bh = d.h / 96;
        if (Math.abs(pw - 6) > 0.02 || Math.abs(ph - 9) > 0.02 || Math.abs(bw - 6) > 0.02 || Math.abs(bh - 9) > 0.02) {
          report.issues.push({
            sev: 'error',
            check: 'preset-trim',
            page: i + 1,
            where: '.se-page',
            msg: 'Swiss editorial preset requires 6 x 9 in trim (+/- 0.02 in); measured page box ' + inch(d.w) + ' x ' + inch(d.h) + ' in on ' + inch(sheet.w) + ' x ' + inch(sheet.h) + ' in paper; set @page { size: 6in 9in; margin: 0 } and .se-page { width: 6in; height: 9in }',
          });
        }
      }
    });
  } else if (hasPreset) {
    const inch = v => (v / 96).toFixed(3).replace(/\.?0+$/, '');
    dims2.forEach((d, i) => {
      if (!presetPages.has(i + 1)) return;
      const bw = d.w / 96, bh = d.h / 96;
      if (Math.abs(bw - 6) > 0.02 || Math.abs(bh - 9) > 0.02) {
        report.issues.push({
          sev: 'error',
          check: 'preset-trim',
          page: i + 1,
          where: '.se-page',
          msg: 'Swiss editorial preset requires 6 x 9 in trim (+/- 0.02 in); measured page box ' + inch(d.w) + ' x ' + inch(d.h) + ' in',
        });
      }
    });
  }
  if (pdfPages && pdfPages !== dims2.length) report.issues.push({ sev: 'error', check: 'pagination', page: 0, where: '', msg: 'the PDF has ' + pdfPages + ' pages but the document has ' + dims2.length + ' page elements; something spills past a page, or the @page size does not match the page box' });

  // Contact sheet: every page small, side by side.
  const tiles = report.pages.map(p => '<figure><img src="' + pathToFileURL(join(out, p.png)).href + '"><figcaption>p' + p.page + '</figcaption></figure>').join('');
  const sheet = '<!doctype html><html><head><style>body{margin:0;padding:24px;width:max-content;background:#888;font:14px sans-serif;color:#fff}.row{display:flex;gap:16px;align-items:flex-end}figure{margin:0}img{height:640px;display:block;box-shadow:0 0 0 1px #0003}</style></head><body><div class="row">' + tiles + '</div></body></html>';
  const sheetFile = join(out, '.' + stem + '-contact.' + process.pid + '.html');
  try {
    rmSync(sheetFile, { force: true });
    writeFileSync(sheetFile, sheet);
    await b.page('Emulation.setEmulatedMedia', { media: 'screen' });
    await b.page('Emulation.setDeviceMetricsOverride', { width: 3000, height: 1200, deviceScaleFactor: 1, mobile: false });
    await b.goto(pathToFileURL(sheetFile).href);
    const box = await b.evaluate('({ x: 0, y: 0, w: Math.ceil(document.body.getBoundingClientRect().width), h: Math.ceil(document.body.getBoundingClientRect().height) })');
    writeOwned(join(out, stem + '-contact.png'), await shoot(box));
  } finally {
    rmSync(sheetFile, { force: true });
  }
  report.contact = stem + '-contact.png';

  // Phone-width PDF rasterization (auto-on for preset pages unless --no-phone; opt-in via --phone otherwise).
  const runPhone = wantExplicitPhone || (hasPreset && !disablePhone);
  if (hasPreset && disablePhone) {
    report.phone = { skipped: 'disabled', widthPx: phoneWidth };
  } else if (runPhone) {
    const phoneTmp = mkdtempSync(join(tmpdir(), 'page-layout-phone-'));
    try {
      let pdftoppmErr = null;
      try {
        await execFileAsync(
          'pdftoppm',
          ['-png', '-scale-to-x', String(phoneWidth * 2), '-scale-to-y', '-1', '--', pdfFile, join(phoneTmp, 'p')],
          { timeout: 120000, maxBuffer: 16 * 1024 * 1024 }
        );
      } catch (err) {
        pdftoppmErr = err;
      }
      if (pdftoppmErr) {
        if (pdftoppmErr.code === 'ENOENT') {
          report.issues.push({
            sev: wantExplicitPhone ? 'error' : 'warn',
            check: 'pdf-rasterize-missing',
            page: 0,
            where: 'pdftoppm',
            msg: PDFTOPPM_MISSING_HINT,
          });
          report.phone = { skipped: 'missing-pdftoppm', widthPx: phoneWidth };
        } else {
          const detail = pdftoppmErr.killed ? 'timed out' : (pdftoppmErr.stderr ? String(pdftoppmErr.stderr).trim().split('\n').slice(-2).join(' | ') : (pdftoppmErr.message || String(pdftoppmErr)));
          report.issues.push({
            sev: 'error',
            check: 'pdf-rasterize-failed',
            page: 0,
            where: basename(pdfFile),
            msg: 'pdftoppm failed to rasterize phone preview (' + detail + ')',
          });
          report.phone = { failed: true, widthPx: phoneWidth };
        }
      } else {
        const emitted = readdirSync(phoneTmp)
          .map(name => { const m = name.match(/^p-0*(\d+)\.png$/); return m ? { name, page: Number(m[1]) } : null; })
          .filter(Boolean)
          .sort((a, c) => a.page - c.page);
        if (!emitted.length) {
          report.issues.push({ sev: 'error', check: 'pdf-rasterize-failed', page: 0, where: basename(pdfFile), msg: 'pdftoppm exited 0 but emitted no PNG pages' });
          report.phone = { failed: true, widthPx: phoneWidth };
        } else {
          if (!pdfPages && emitted.length !== dims2.length) {
            report.issues.push({ sev: 'error', check: 'pagination', page: 0, where: '', msg: 'pdftoppm rendered ' + emitted.length + ' PDF pages but the document has ' + dims2.length + ' page elements; something spills past a page, or the @page size does not match the page box' });
          }
          // Prune previously owned phone outputs for this stem so shrinking page count never leaves stale images behind.
          const stemRe = stem.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
          const phoneFileRe = new RegExp('^' + stemRe + '-phone-(?:p\\d+|contact(?:-\\d+)?)\\.png$');
          for (const prev of [...ownedOutputs]) {
            if (isPlainFileName(prev) && phoneFileRe.test(prev)) {
              rmSync(join(out, prev), { force: true });
              ownedOutputs.delete(prev);
            }
          }
          const phonePngs = [];
          for (const item of emitted) {
            const targetName = stem + '-phone-p' + item.page + '.png';
            writeOwned(join(out, targetName), readFileSync(join(phoneTmp, item.name)));
            phonePngs.push({ page: item.page, file: targetName });
          }
          // Build wrapped 2-col phone contact sheet(s), chunked so each stays under 16,000 px tall.
          const estRowH = Math.max(240, Math.round(phoneWidth * 1.65));
          const maxRowsPerSheet = Math.max(1, Math.floor(15000 / estRowH));
          const maxPagesPerSheet = maxRowsPerSheet * 2;
          const chunks = [];
          for (let i = 0; i < phonePngs.length; i += maxPagesPerSheet) chunks.push(phonePngs.slice(i, i + maxPagesPerSheet));
          const contacts = [];
          for (let ci = 0; ci < chunks.length; ci++) {
            const chunk = chunks[ci];
            const contactName = chunks.length === 1 ? stem + '-phone-contact.png' : stem + '-phone-contact-' + (ci + 1) + '.png';
            const ptiles = chunk.map(p => '<figure><img src="' + pathToFileURL(join(out, p.file)).href + '"><figcaption>p' + p.page + ' (' + phoneWidth + 'px)</figcaption></figure>').join('');
            const psheet = '<!doctype html><html><head><style>body{margin:0;padding:24px;width:max-content;background:#666;font:13px sans-serif;color:#fff}.grid{display:grid;grid-template-columns:repeat(2, ' + phoneWidth + 'px);gap:16px;align-items:start}figure{margin:0}img{width:' + phoneWidth + 'px;height:auto;display:block;box-shadow:0 0 0 1px #0004}figcaption{margin-top:6px}</style></head><body><div class="grid">' + ptiles + '</div></body></html>';
            const psheetFile = join(out, '.' + stem + '-phone-contact-' + ci + '.' + process.pid + '.html');
            try {
              rmSync(psheetFile, { force: true });
              writeFileSync(psheetFile, psheet);
              await b.page('Emulation.setEmulatedMedia', { media: 'screen' });
              await b.page('Emulation.setDeviceMetricsOverride', { width: Math.max(1000, phoneWidth * 2 + 96), height: 1200, deviceScaleFactor: 1, mobile: false });
              await b.goto(pathToFileURL(psheetFile).href);
              const pbox = await b.evaluate('({ x: 0, y: 0, w: Math.ceil(document.body.getBoundingClientRect().width), h: Math.min(16000, Math.ceil(document.body.getBoundingClientRect().height)) })');
              writeOwned(join(out, contactName), await shoot(pbox));
              contacts.push(contactName);
            } finally {
              rmSync(psheetFile, { force: true });
            }
          }
          report.phone = {
            widthPx: phoneWidth,
            pages: phonePngs.map(p => p.file),
            contact: contacts[0],
            contacts,
          };
        }
      }
    } finally {
      rmSync(phoneTmp, { recursive: true, force: true });
    }
  }

  report.families = checks.stats.families;
  report.browser = findChrome();
} finally {
  await b.close();
  flushManifest();
}

const reportFile = join(out, stem + '-report.json');
writeOwned(reportFile, JSON.stringify(report, null, 2));
flushManifest();

const errors = report.issues.filter(i => i.sev === 'error'), warns = report.issues.filter(i => i.sev === 'warn');
console.log('PDF   ' + join(out, report.pdf) + ' (' + report.pdfPages + ' pages; fonts ' + report.pdfFonts.join(', ') + ')');
for (const p of report.pages) console.log('PNG   ' + join(out, p.png) + '  ' + p.widthIn + ' x ' + p.heightIn + ' in' + (p.gridPng ? '  (grid: ' + p.gridPng + ')' : ''));
for (const g of report.grid || []) console.log('GRID  p' + g.page + ' ' + g.grid + ': ' + g.linesOnGrid + ' of ' + g.lines + ' lines on the baseline grid, ' + g.blocksOnColumns + ' of ' + g.blocks + ' blocks on column edges, ' + g.picturesOnFields + ' of ' + g.pictures + ' pictures on field edges');
console.log('SHEET ' + join(out, report.contact));
if (report.phone && Array.isArray(report.phone.pages)) {
  for (const pf of report.phone.pages) console.log('PHONE ' + join(out, pf));
  for (const cf of report.phone.contacts || []) console.log('PHONE ' + join(out, cf));
}
if (report.standaloneMoved && !report.standalone) console.log('SOURCE not written: a ' + stem + '.standalone.html that page-layout did not write is beside the page and in the output folder; move one of them and render again');
if (report.standalone) console.log('SOURCE ' + report.standalone + '  (includes inlined and fitted sizes fixed: deliver this copy as the source' + (report.standaloneMoved === 'read-only' ? '; the page folder is read-only, so move it beside the page before opening it' : report.standaloneMoved ? '; a ' + stem + '.standalone.html without page-layout\'s generator line (your own file, or a copy from an older page-layout) is beside the page, so it was left alone; delete it if it is an old copy and render again' : '') + ')');
console.log('REPORT ' + reportFile);
for (const i of [...errors, ...warns]) console.log((i.sev === 'error' ? 'ERROR ' : 'warn  ') + 'p' + i.page + ' ' + i.check + ': ' + i.msg + (i.where ? '  [' + i.where + ']' : ''));
console.log(errors.length + ' errors, ' + warns.length + ' warnings');
process.exit(errors.length || (strict && warns.length) ? 1 : 0);
