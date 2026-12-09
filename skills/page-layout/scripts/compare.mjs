#!/usr/bin/env node
// compare.mjs: put several renders side by side in one PNG, at the same height, labelled, to look at together.
// usage: node compare.mjs OUT.png A.png B.png [C.png ...] [--labels "A,B,C"] [--height 1400] [--no-sandbox]
// Give it the page PNGs render.mjs wrote (or contact sheets, for documents with several pages).
import { writeFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch } from './cdp.mjs';
const a = process.argv.slice(2);
const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
const overwrite = a.includes('--overwrite');
const files = a.filter((x, i) => !x.startsWith('--') && !(i && a[i - 1].startsWith('--') && !['--no-sandbox', '--overwrite'].includes(a[i - 1])));
const [outp, ...imgs] = files;
if (!outp || imgs.length < 2) { console.error('usage: node compare.mjs OUT.png A.png B.png [C.png ...] [--labels "A,B,C"] [--height 1400] [--overwrite] [--no-sandbox]'); process.exit(2); }
if (existsSync(resolve(outp)) && !overwrite) { console.error('compare.mjs: output file already exists: ' + resolve(outp) + ' (pass --overwrite to replace it; note OUT.png is the first positional argument)'); process.exit(2); }
for (const f of imgs) if (!existsSync(f)) { console.error('missing ' + f); process.exit(2); }
const labels = (opt('--labels', '') || imgs.map(f => basename(f, '.png')).join(',')).split(',');
const H = Number(opt('--height', '1400'));
const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const html = '<!doctype html><html><head><style>body{margin:0;padding:20px;width:max-content;background:#777;font:600 22px sans-serif;color:#fff}.row{display:flex;gap:24px;align-items:flex-start}figure{margin:0}img{height:' + H + 'px;display:block;box-shadow:0 0 0 1px #0004}figcaption{margin-bottom:8px}</style></head><body><div class="row">' +
  imgs.map((f, i) => '<figure><figcaption>' + esc(labels[i] || '') + '</figcaption><img src="' + pathToFileURL(resolve(f)).href + '"></figure>').join('') + '</div></body></html>';
let b;
try { b = await launch({ noSandbox: a.includes('--no-sandbox') }); } catch (e) { console.error('compare.mjs: ' + e.message); process.exit(2); }
try {
  await b.page('Emulation.setDeviceMetricsOverride', { width: 8000, height: H + 120, deviceScaleFactor: 1, mobile: false });
  const tmpDir = mkdtempSync(join(tmpdir(), 'page-layout-compare-')), tmp = join(tmpDir, 'compare.html');
  writeFileSync(tmp, html);
  await b.goto(pathToFileURL(tmp).href);
  rmSync(tmpDir, { recursive: true, force: true });
  await b.evaluate('Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; })))');
  const box = await b.evaluate('({ w: Math.ceil(document.body.getBoundingClientRect().width), h: Math.ceil(document.body.getBoundingClientRect().height), broken: [...document.images].filter(i => !i.naturalWidth).length })');
  if (box.broken) throw new Error(box.broken + ' image(s) did not load');
  const shot = await b.page('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: box.w, height: box.h, scale: 1 } });
  writeFileSync(resolve(outp), Buffer.from(shot.data, 'base64'));
  console.log('wrote ' + resolve(outp) + ' (' + box.w + ' x ' + box.h + ' px, ' + imgs.length + ' renders)');
} finally { await b.close(); }
