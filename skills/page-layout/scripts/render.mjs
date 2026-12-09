#!/usr/bin/env node
// render.mjs: HTML page(s) -> PDF, one PNG per page, a contact sheet, and a fault report. A page that declares a grid
// (data-grid="grid.json" from grid.mjs) also gets <name>-grid-pN.png, the page with its grid drawn over it.
// usage: node render.mjs page.html [--out DIR] [--scale 2] [--pages SELECTOR] [--strict] [--no-sandbox]
// Output goes to --out, else $PAGE_LAYOUT_SCRATCH/<name>-<id>, else page-layout/<name>-<id> in the system temp folder,
// where <id> comes from the page's full path, so two pages with the same name never share an output folder.
// Pages are elements with class "page" sized in CSS; --pages SELECTOR marks other elements as pages instead.
// Exit code 1 when any error is found (with --strict, warnings too).
import { existsSync, readFileSync, writeFileSync, mkdirSync, lstatSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname, basename, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { findChrome, inlineIncludes, launch, ownScratch, readBeside } from './cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--out', '--scale', '--pages']);
const BOOL_FLAGS = new Set(['--strict', '--standalone-in-out', '--no-sandbox', '--overwrite']);
const opts = {};
const pos = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (VALUE_FLAGS.has(a)) {
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) { console.error('render.mjs: missing value for ' + a); process.exit(2); }
    opts[a] = args[++i];
  } else if (BOOL_FLAGS.has(a)) {
    opts[a] = true;
  } else if (a.startsWith('--')) {
    console.error('render.mjs: unknown option: ' + a); process.exit(2);
  } else {
    pos.push(a);
  }
}
const input = pos.length === 1 && pos[0].endsWith('.html') ? pos[0] : null;
if (!input) { console.error('usage: node render.mjs page.html [--out DIR] [--scale 2] [--pages SELECTOR] [--strict] [--standalone-in-out] [--overwrite] [--no-sandbox]'); process.exit(2); }
const src = resolve(input);
if (!existsSync(src)) { console.error('render.mjs: input file not found: ' + src); process.exit(2); }
const scale = Number(opts['--scale'] ?? '2');
if (!Number.isFinite(scale) || scale <= 0 || scale > 8) { console.error('render.mjs: --scale must be a positive number up to 8'); process.exit(2); }
const pagesSel = opts['--pages'] || '';
const strict = !!opts['--strict'];
const standaloneInOut = !!opts['--standalone-in-out'];
const overwrite = !!opts['--overwrite'];
const stem = basename(src, '.html');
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

const manifestPath = join(out, '.page-layout-outputs.json');
const ownedOutputs = new Set();
try {
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (m && m.generator === 'page-layout render.mjs' && Array.isArray(m.files)) for (const f of m.files) ownedOutputs.add(f);
} catch {}
const writeOwned = (filePath, data) => {
  const name = basename(filePath);
  if (!overwrite && existsSync(filePath) && !ownedOutputs.has(name)) {
    throw new Error('refusing to overwrite unrelated file ' + filePath + ' (pass --overwrite or use a fresh --out folder)');
  }
  writeFileSync(filePath, data);
  ownedOutputs.add(name);
};
if (!overwrite) {
  const planned = [stem + '.pdf', stem + '-report.json', stem + '-contact.png', stem + '-p1.png'];
  for (const name of planned) {
    const target = join(out, name);
    if (existsSync(target) && !ownedOutputs.has(name)) {
      console.error('render.mjs: refusing to overwrite unrelated file ' + target + ' (pass --overwrite or use a fresh --out folder)');
      process.exit(1);
    }
  }
}
let b;
try { b = await launch({ noSandbox: !!opts['--no-sandbox'], deadline: 120000, allowedRoots: [dirname(src), resolve(here, '..', 'assets'), out, '/usr/share/fonts', '/usr/local/share/fonts', '/Library/Fonts', '/System/Library/Fonts'] }); } catch (e) { console.error('render.mjs: ' + e.message); process.exit(2); }
if (b.chromeMajor && b.chromeMajor < 133) console.error('warn  Chrome ' + b.chromeMajor + ' detected; Chrome 133+ is required for CSS text-box (.sit/.hang) alignment');
const report = { file: src, pages: [], issues: [] };
const shoot = async d => Buffer.from((await b.page('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: d.x, y: d.y, width: d.w, height: d.h, scale: 1 } }, 600000)).data, 'base64');
const pageBoxes = () => b.evaluate('[...document.querySelectorAll(".page")].map(p => { const r = p.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }; })');
try {
  await b.page('Emulation.setEmulatedMedia', { media: 'print' });
  await b.goto(pathToFileURL(src).href);
  if (pagesSel) await b.evaluate('for (const el of document.querySelectorAll(' + JSON.stringify(pagesSel) + ')) el.classList.add("page")');
  await b.evaluate('for (const i of document.images) i.loading = "eager"; Promise.race([document.fonts.ready.then(() => Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })))), new Promise(r => setTimeout(r, 20000))]).then(() => new Promise(r => setTimeout(r, 400)))');
  const unread = await inlineIncludes(b, src);
  const REMOTE = 'the page asks for a file on the web, which the renderer does not fetch; save the file next to the page and link the local copy';
  for (const f of unread) if (f.remote) report.issues.push({ sev: 'error', check: 'remote-file', page: 0, where: f.shown, msg: REMOTE });
  else report.issues.push({ sev: 'error', check: 'image-missing', page: 0, where: f.shown, msg: 'data-include could not read ' + f.shown + '; it must be a file in the page\'s own folder or below it' });
  // data-fit: size a one-line element so its text fills its width exactly; data-fit="120" caps it at 120 pt.
  await b.evaluate("for (const el of document.querySelectorAll('[data-fit]')) { el.style.whiteSpace = 'nowrap'; el.style.display = 'block'; const cap = parseFloat(el.dataset.fit) || 2000; let lo = 4, hi = cap; const fits = pt => { el.style.fontSize = pt + 'pt'; const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect().width <= el.clientWidth - 0.5; }; for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; fits(mid) ? lo = mid : hi = mid; } el.style.fontSize = Math.floor(lo * 10) / 10 + 'pt'; }");
  await b.evaluate('document.fonts.ready');
  if (await b.evaluate('document.querySelectorAll("[data-include], [data-fit]").length')) {
    const html = await b.evaluate('(() => { const d = document.documentElement.cloneNode(true); for (const el of d.querySelectorAll("[data-include]")) el.removeAttribute("data-include"); for (const el of d.querySelectorAll("[data-fit]")) el.removeAttribute("data-fit"); const m = document.createElement("meta"); m.name = "generator"; m.content = "page-layout render.mjs"; (d.querySelector("head") || d).prepend(m); return "<!doctype html>\\n" + d.outerHTML; })()');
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
  const dims = await pageBoxes();
  if (!dims.length) throw new Error('no element with class "page" found (or pass --pages SELECTOR)');
  const docW = Math.ceil(Math.max(...dims.map(d => d.x + d.w))), docH = Math.ceil(Math.max(...dims.map(d => d.y + d.h)));
  await b.page('Emulation.setDeviceMetricsOverride', { width: docW, height: Math.min(docH, 16000), deviceScaleFactor: scale, mobile: false });
  await b.evaluate('new Promise(r => setTimeout(r, 300))');
  const checks = await b.evaluate(readFileSync(join(here, 'checks.js'), 'utf8'));
  report.issues.push(...checks.issues);
  const grids = [];
  for (const [ref, url] of await b.evaluate("[...new Set([...document.querySelectorAll('.page[data-grid]')].map(p => p.getAttribute('data-grid')))].map(ref => { try { return [ref, new URL(ref, document.baseURI).href]; } catch { return [ref, 'invalid:']; } })")) {
    const g = readBeside(src, url);
    let grid;
    try { grid = JSON.parse(g.text); } catch {}
    grids.push([ref, grid ? { grid } : { shown: g.shown || ref }]);
    if (g.error === 'remote') report.issues.push({ sev: 'error', check: 'remote-file', page: 0, where: g.shown, msg: REMOTE });
  }
  const grid = await b.evaluate('(' + readFileSync(join(here, 'gridcheck.js'), 'utf8') + ')(' + JSON.stringify(grids) + ')');
  report.issues.push(...grid.issues);
  if (grid.pages.length) report.grid = grid.pages;
  // Fallback glyphs: ask Chrome which fonts drew each element's text. A system font drawing even one character means
  // the page's font lacks it; probe each character of such an element to name the ones that fell back.
  await b.page('DOM.enable'); await b.page('CSS.enable');
  const tagged = await b.evaluate("(() => { let i = 0; for (const el of document.querySelectorAll('.page, .page *')) { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue; if ([...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())) el.setAttribute('data-plf', i++); } return i; })()");
  const nodesFor = async sel => (await b.page('DOM.querySelectorAll', { nodeId: (await b.page('DOM.getDocument', { depth: 0 })).root.nodeId, selector: sel })).nodeIds;
  const systemFonts = async id => (await b.page('CSS.getPlatformFontsForNode', { nodeId: id })).fonts.filter(f => !f.isCustomFont && f.glyphCount > 0);
  const fellBack = [];
  if (tagged) for (const id of await nodesFor('[data-plf]')) {
    const sys = await systemFonts(id);
    if (sys.length) fellBack.push({ idx: (await b.page('DOM.getAttributes', { nodeId: id })).attributes.reduce((v, a, i, arr) => a === 'data-plf' ? arr[i + 1] : v, ''), fonts: sys.map(f => f.familyName) });
  }
  for (const f of fellBack) {
    const chars = await b.evaluate('(() => { const el = document.querySelector(\'[data-plf="' + f.idx + '"]\'); const cs = [...new Set([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join("").replace(/\\s/g, ""))]; const ns = el.namespaceURI; cs.forEach((c, i) => { const s = document.createElementNS(ns, ns.includes("svg") ? "tspan" : "span"); s.setAttribute("data-plprobe", i); s.textContent = c; el.appendChild(s); }); el.getBoundingClientRect(); return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(cs)))); })()');
    const bad = [];
    for (const id of await nodesFor('[data-plf="' + f.idx + '"] > [data-plprobe]')) {
      const i = Number((await b.page('DOM.getAttributes', { nodeId: id })).attributes.reduce((v, a, k, arr) => a === 'data-plprobe' ? arr[k + 1] : v, '-1'));
      if ((await systemFonts(id)).length) bad.push(chars[i]);
    }
    const info = await b.evaluate('(() => { const el = document.querySelector(\'[data-plf="' + f.idx + '"]\'); el.querySelectorAll("[data-plprobe]").forEach(s => s.remove()); const pages = [...document.querySelectorAll(".page")]; const t = (el.textContent || "").trim().replace(/\\s+/g, " "); return { page: pages.indexOf(el.closest(".page")) + 1, where: el.tagName.toLowerCase() + (t ? \' "\' + t.slice(0, 48) + (t.length > 48 ? "…" : "") + \'"\' : ""), family: getComputedStyle(el).fontFamily.split(",")[0].trim().replace(/["\']/g, ""), all: [...new Set([...t.replace(/\\s/g, "")])].length }; })()');
    const list = bad.map(c => '"' + c + '" (U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + ')').join(', ');
    report.issues.push({ sev: 'error', check: 'font-fallback', page: info.page, where: info.where, msg: (bad.length && bad.length < info.all ? 'character' + (bad.length > 1 ? 's ' : ' ') + list + (bad.length > 1 ? ' are' : ' is') + ' not in "' + info.family + '", so Chrome drew ' + (bad.length > 1 ? 'them' : 'it') : 'the text is not in "' + info.family + '", so Chrome drew it') + ' in ' + f.fonts.join(', ') + '; set ' + (bad.length === 1 ? 'it' : 'them') + ' in a font that has ' + (bad.length === 1 ? 'it' : 'them') });
  }
  await b.evaluate("document.querySelectorAll('[data-plf]').forEach(e => e.removeAttribute('data-plf'))");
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
    await b.evaluate('(() => { const d = document.createElement("div"); d.id = "__grid"; d.style.cssText = "position:absolute;z-index:2147483647;pointer-events:none;left:' + d.x + 'px;top:' + d.y + 'px;width:' + d.w + 'px;height:' + d.h + 'px"; d.innerHTML = ' + JSON.stringify(svg) + '; document.body.appendChild(d); })()');
    const file = join(out, stem + '-grid-p' + o.page + '.png');
    writeOwned(file, await shoot(d));
    report.pages[o.page - 1].gridPng = basename(file);
    await b.evaluate('document.getElementById("__grid").remove()');
  }
  // Type on pictures (marked data-overlap): hide the type, screenshot what is behind it, compare.
  const over = await b.evaluate(readFileSync(join(here, 'overlap.js'), 'utf8'));
  report.overlapTexts = over.reduce((a, p) => a + p.length, 0);
  if (over.some(p => p.length)) {
    await b.evaluate("(() => { const s = document.createElement('style'); s.id = '__hide'; s.textContent = '[data-overlap], [data-overlap] *, [data-pl-on-art], [data-pl-on-art] * { color: transparent !important; text-decoration-color: transparent !important; text-shadow: none !important; }'; document.head.appendChild(s); })()");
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
    await b.evaluate("document.getElementById('__hide').remove()");
  }
  // The renderer opens only local files: anything the page asked for on the web was refused, so name it.
  for (const url of b.blocked) report.issues.push({ sev: 'error', check: 'remote-file', page: 0, where: url, msg: REMOTE });
  const pageMargins = await b.evaluate("(texts => { const m = { top: 0, right: 0, bottom: 0, left: 0 }; const px = v => { if (!v) return 0; const d = document.createElement('div'); d.style.cssText = 'position:absolute;visibility:hidden;width:' + v; document.body.appendChild(d); const w = d.getBoundingClientRect().width; d.remove(); return w; }; for (const t of texts) { const s = new CSSStyleSheet(); try { s.replaceSync(t); } catch { continue; } for (const r of s.cssRules) if (r.type === CSSRule.PAGE_RULE && !r.selectorText) for (const k of Object.keys(m)) { const v = r.style.getPropertyValue('margin-' + k) || (r.style.margin ? r.style.margin.split(' ')[0] : ''); if (v) m[k] = px(v); } } return m; })(" + JSON.stringify(await b.styleSheets()) + ")", { isolated: true });
  const pdf = await b.page('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, generateTaggedPDF: true }, 600000);
  const pdfBuf = Buffer.from(pdf.data, 'base64'), pdfText = pdfBuf.toString('latin1');
  const pdfFile = join(out, stem + '.pdf');
  writeOwned(pdfFile, pdfBuf);
  const pdfPages = (pdfText.match(/\/Type\s*\/Page[^s]/g) || []).length;
  report.pdf = basename(pdfFile); report.pdfPages = pdfPages;
  report.pdfFonts = [...new Set([...pdfText.matchAll(/\/BaseFont\s*\/([A-Za-z0-9+#_.-]+)/g)].map(m => m[1].replace(/^[A-Z]{6}\+/, '')))].sort();
  if (/\/Subtype\s*\/Type3/.test(pdfText)) report.issues.push({ sev: 'error', check: 'pdf-type3', page: 0, where: '', msg: 'the PDF embeds Type 3 fonts (Chrome does this with variable fonts); many printers reject them. Use static font files, such as those in assets/fonts' });
  // A page box bigger than the paper either spills onto another sheet (pagination catches that) or is clipped, which
  // prints a cut-off page with no extra sheet to count; so compare each page box with the paper it prints on.
  const boxes = [...pdfText.matchAll(/\/MediaBox\s*\[\s*([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s*\]/g)];
  if (boxes.length) {
    const paperOf = mb => ({ w: (mb[3] - mb[1]) / 72 * 96, h: (mb[4] - mb[2]) / 72 * 96 }), paper = paperOf(boxes[0]);
    report.paperIn = [+(paper.w / 96).toFixed(3), +(paper.h / 96).toFixed(3)];
    const inch = v => (v / 96).toFixed(3).replace(/\.?0+$/, '');
    dims2.forEach((d, i) => {
      const sheet = paperOf(boxes[i] || boxes[0]), area = { w: sheet.w - pageMargins.left - pageMargins.right, h: sheet.h - pageMargins.top - pageMargins.bottom };
      if (d.w > area.w + 1.5 || d.h > area.h + 1.5) report.issues.push({ sev: 'error', check: 'page-size', page: i + 1, where: '', msg: 'the page box is ' + inch(d.w) + ' x ' + inch(d.h) + ' in but it prints on ' + inch(area.w) + ' x ' + inch(area.h) + ' in (the @page size less its margins), so the extra is cut off or spills onto another sheet; make the page box and @page size match' });
      else if (d.w < area.w - 1.5 || d.h < area.h - 1.5) report.issues.push({ sev: 'warn', check: 'page-size', page: i + 1, where: '', msg: 'the page box is ' + inch(d.w) + ' x ' + inch(d.h) + ' in but the paper is ' + inch(area.w) + ' x ' + inch(area.h) + ' in, so the sheet has a blank strip; make them match' });
    });
  }
  if (pdfPages && pdfPages !== dims2.length) report.issues.push({ sev: 'error', check: 'pagination', page: 0, where: '', msg: 'the PDF has ' + pdfPages + ' pages but the document has ' + dims2.length + ' page elements; something spills past a page, or the @page size does not match the page box' });
  // Contact sheet: every page small, side by side.
  const tiles = report.pages.map(p => '<figure><img src="' + pathToFileURL(join(out, p.png)).href + '"><figcaption>p' + p.page + '</figcaption></figure>').join('');
  const sheet = '<!doctype html><html><head><style>body{margin:0;padding:24px;width:max-content;background:#888;font:14px sans-serif;color:#fff}.row{display:flex;gap:16px;align-items:flex-end}figure{margin:0}img{height:640px;display:block;box-shadow:0 0 0 1px #0003}</style></head><body><div class="row">' + tiles + '</div></body></html>';
  const sheetFile = join(out, '.' + stem + '-contact.' + process.pid + '.html');
  try {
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
  report.families = checks.stats.families;
  report.browser = findChrome();
} finally { await b.close(); }

writeOwned(join(out, stem + '-report.json'), JSON.stringify(report, null, 2));
writeFileSync(manifestPath, JSON.stringify({ generator: 'page-layout render.mjs', files: [...ownedOutputs].sort() }, null, 2) + '\n');
const errors = report.issues.filter(i => i.sev === 'error'), warns = report.issues.filter(i => i.sev === 'warn');
console.log('PDF   ' + join(out, report.pdf) + ' (' + report.pdfPages + ' pages; fonts ' + report.pdfFonts.join(', ') + ')');
for (const p of report.pages) console.log('PNG   ' + join(out, p.png) + '  ' + p.widthIn + ' x ' + p.heightIn + ' in' + (p.gridPng ? '  (grid: ' + p.gridPng + ')' : ''));
for (const g of report.grid || []) console.log('GRID  p' + g.page + ' ' + g.grid + ': ' + g.linesOnGrid + ' of ' + g.lines + ' lines on the baseline grid, ' + g.blocksOnColumns + ' of ' + g.blocks + ' blocks on column edges, ' + g.picturesOnFields + ' of ' + g.pictures + ' pictures on field edges');
console.log('SHEET ' + join(out, report.contact));
if (report.standaloneMoved && !report.standalone) console.log('SOURCE not written: a ' + stem + '.standalone.html that page-layout did not write is beside the page and in the output folder; move one of them and render again');
if (report.standalone) console.log('SOURCE ' + report.standalone + '  (includes inlined and fitted sizes fixed: deliver this copy as the source' + (report.standaloneMoved === 'read-only' ? '; the page folder is read-only, so move it beside the page before opening it' : report.standaloneMoved ? '; a ' + stem + '.standalone.html without page-layout\'s generator line (your own file, or a copy from an older page-layout) is beside the page, so it was left alone; delete it if it is an old copy and render again' : '') + ')');
for (const i of [...errors, ...warns]) console.log((i.sev === 'error' ? 'ERROR ' : 'warn  ') + 'p' + i.page + ' ' + i.check + ': ' + i.msg + (i.where ? '  [' + i.where + ']' : ''));
console.log(errors.length + ' errors, ' + warns.length + ' warnings');
process.exit(errors.length || (strict && warns.length) ? 1 : 0);
