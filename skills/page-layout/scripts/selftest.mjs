#!/usr/bin/env node
// selftest.mjs: prove the tools work on this machine. Renders selftest/bad.html and confirms every fault check fires,
// renders selftest/clean.html and confirms it has no errors, checks copycheck.mjs both ways, checks grid.mjs's
// arithmetic on an example worked by hand, and confirms every grid warning fires on selftest/grid-bad.html and none on
// grid-clean.html.
// usage: node selftest.mjs [--out DIR] [--no-sandbox]
// Exit 0 when every check passes, 1 when one fails, 2 when no Chrome was found.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findChrome, NO_CHROME, ownScratch } from './cdp.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const i = argv.indexOf('--out');
let out;
try { out = i >= 0 ? argv[i + 1] : ownScratch('selftest'); } catch (e) { console.error('selftest.mjs: ' + e.message); process.exit(2); }
const extra = argv.includes('--no-sandbox') ? ['--no-sandbox'] : [];
if (!findChrome()) { console.log('SKIP ' + NO_CHROME); process.exit(2); }
mkdirSync(out, { recursive: true });
const node = (script, a) => { try { return { code: 0, out: execFileSync(process.execPath, [join(here, script), ...a, ...extra], { encoding: 'utf8', stdio: 'pipe' }) }; } catch (e) { if (e.status == null) throw e; return { code: e.status, out: (e.stdout || '') + (e.stderr || '') }; } };
const render = (html, dir, expectCode = null) => {
  const stem = html.split('/').pop().replace(/\.html$/, '');
  const repPath = join(dir, stem + '-report.json');
  rmSync(repPath, { force: true });
  const r = node('render.mjs', [html, '--out', dir]);
  if (expectCode !== null && r.code !== expectCode) { console.log(r.out); throw new Error('render exit ' + r.code + ' (expected ' + expectCode + ') for ' + html); }
  if (!existsSync(repPath)) { console.log(r.out); throw new Error('render failed for ' + html); }
  return JSON.parse(readFileSync(repPath, 'utf8'));
};
let bad = 0;
const want = ['overset', 'broken-word', 'min-size', 'collision', 'font-fallback', 'trim-safety', 'off-page', 'image-missing', 'image-stretched', 'image-ppi', 'area-overflow', 'rule-strike', 'overlap-contrast', 'page-size', 'pagination', 'covered', 'remote-file'];
const badRep = render(join(here, 'selftest', 'bad.html'), join(out, 'bad'), 1);
const got = new Set(badRep.issues.filter(x => x.sev === 'error').map(x => x.check));
const glyph = badRep.issues.some(x => x.check === 'font-fallback' && x.msg.includes('U+05D0') && x.where.includes('\u05D0'));
if (!glyph) console.log('FAIL font-fallback did not name the one missing character, U+05D0');
const remote = badRep.issues.find(x => x.check === 'remote-file');
const remoteClean = remote && remote.where === 'https://example.com/photo.jpg';
if (remote && !remoteClean) console.log('FAIL remote-file showed more of the address than its scheme, host and path');
// Type 3: needs a variable font, which the skill does not ship; use one from the system when there is one.
const vf = ['/usr/share/fonts', '/usr/local/share/fonts', '/Library/Fonts', '/System/Library/Fonts'].filter(existsSync).flatMap(function walk(d) { try { return readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : /\[.*wght.*\]\.ttf$/.test(e.name) ? [join(d, e.name)] : []); } catch { return []; } })[0];
if (vf) {
  const f = join(out, 'type3.html');
  writeFileSync(f, '<!doctype html><style>@font-face{font-family:V;src:url("' + pathToFileURL(vf).href + '")}@page{size:4in 2in;margin:0}body{margin:0}.page{box-sizing:border-box;width:4in;height:2in;padding:0.5in;font:600 12pt V}</style><section class="page">pdf-type3: set in a variable font</section>');
  for (const x of render(f, join(out, 'type3')).issues) if (x.sev === 'error') got.add(x.check);
  want.push('pdf-type3');
} else console.log('NOTE  pdf-type3 not exercised: no variable font on this machine to provoke it');
const missing = want.filter(w => !got.has(w));
console.log((missing.length ? 'FAIL' : 'PASS') + ' bad page: ' + (want.length - missing.length) + ' of ' + want.length + ' error checks fired' + (missing.length ? '; missing: ' + missing.join(', ') : ''));
bad += missing.length + (glyph ? 0 : 1) + (remote && !remoteClean ? 1 : 0);
const c = render(join(here, 'selftest', 'clean.html'), join(out, 'clean'));
console.log((c.issues.length ? 'FAIL' : 'PASS') + ' clean page: ' + c.issues.filter(x => x.sev === 'error').length + ' errors, ' + c.issues.filter(x => x.sev === 'warn').length + ' warnings' + (c.issues.length ? ' (' + c.issues.map(x => x.check).join(', ') + ')' : '') + (c.pdfFonts ? '; PDF fonts ' + c.pdfFonts.join(', ') : ''));
bad += c.issues.length ? 1 : 0;
const copy = join(out, 'copy.txt');
writeFileSync(copy, 'A sample page\nIt is here to prove the renderer on a new machine, not as a starting point for anything.\nPicture: a drawing made for this test\n');
const ok = node('copycheck.mjs', [join(here, 'selftest', 'clean.html'), copy]);
writeFileSync(copy, 'A sample page\nIt is here to prove the renderer on a new machine, not as a starting point for everything.\n');
const no = node('copycheck.mjs', [join(here, 'selftest', 'clean.html'), copy]);
const cc = ok.code === 0 && no.code === 1;
console.log((cc ? 'PASS' : 'FAIL') + ' copycheck: exact copy passes, one changed word fails');
bad += cc ? 0 : 1;
// Grid arithmetic, worked by hand: 533 pt between the margins holds 48 lines of 11 pt. Three rows of fields with
// one-line gaps take (48 - 2) / 3 = 15 lines each (rounded down), so the type area is 3 x 15 + 2 = 47 lines and the
// one line left over goes to the bottom margin (60 + 11 + 5 = 76 pt). A field is 14 x 11 + 9 = 163 pt deep (cap line
// of its first line to the foot of its last) and fields are 2 x 11 - 9 = 13 pt apart.
const gh = join(out, 'grid-sum'); mkdirSync(gh, { recursive: true });
const gr = node('grid.mjs', ['--trim', '500x643pt', '--margins', '50,40,60,40pt', '--body', '9/11', '--cols', '3', '--rows', '3', '--out', gh]);
const gj = gr.code === 0 && JSON.parse(readFileSync(join(gh, 'grid.json'), 'utf8'));
const near = (a, b) => Math.abs(a - b) < 0.01;
const sumOk = gj && gj.linesPerField === 15 && gj.lines === 47 && near(gj.margins.bottom, 76) && near(gj.fieldBottoms[0] - gj.fieldTops[0], 163) && near(gj.fieldTops[1] - gj.fieldBottoms[0], 13) && near(gj.fieldTops[2] - gj.fieldTops[1], 16 * 11);
console.log((sumOk ? 'PASS' : 'FAIL') + ' grid.mjs: 48 lines in 3 fields with 1-line gaps gives 15 lines a field, a 47-line type area, the spare line in the bottom margin, fields 163 pt deep and 13 pt apart' + (gj ? '' : '\n' + gr.out));
bad += sumOk ? 0 : 1;
const gd = join(out, 'grid'); mkdirSync(gd, { recursive: true });
const gg = node('grid.mjs', ['--trim', '6x8in', '--margins', '0.6,0.6,0.7,0.8in', '--body', '9/12', '--cols', '2', '--rows', '3', '--out', gd]);
if (gg.code) { console.log(gg.out); throw new Error('grid.mjs failed'); }
const gjs = JSON.parse(readFileSync(join(gd, 'grid.json'), 'utf8'));
for (const n of ['clean', 'bad']) writeFileSync(join(gd, 'grid-' + n + '.html'), readFileSync(join(here, 'selftest', 'grid-' + n + '.html'), 'utf8').replace('FONTS_CSS', pathToFileURL(join(here, '..', 'assets', 'fonts.css')).href).replace('calc(GRID_FOLIO_TOP)', (gjs.typeArea.top + gjs.typeArea.height + 12) + 'pt'));
const gwant = ['measure', 'grid-baseline', 'grid-leading', 'grid-column', 'grid-field'];
const gb = render(join(gd, 'grid-bad.html'), join(gd, 'bad'), 0);
const ggot = new Set(gb.issues.filter(x => x.sev === 'warn').map(x => x.check));
const gmiss = gwant.filter(w => !ggot.has(w)), gerr = gb.issues.filter(x => x.sev === 'error');
const overlayOk = gb.pages.every(p => p.gridPng && existsSync(join(gd, 'bad', p.gridPng)));
console.log((gmiss.length || gerr.length || !overlayOk ? 'FAIL' : 'PASS') + ' grid bad page: ' + (gwant.length - gmiss.length) + ' of ' + gwant.length + ' grid warnings fired' + (gmiss.length ? '; missing: ' + gmiss.join(', ') : '') + (gerr.length ? '; unexpected errors: ' + gerr.map(x => x.check).join(', ') : '') + (overlayOk ? ', overlay drawn' : ', no overlay PNG'));
bad += gmiss.length + gerr.length + (overlayOk ? 0 : 1);
const gc = render(join(gd, 'grid-clean.html'), join(gd, 'clean'), 0);
console.log((gc.issues.length ? 'FAIL' : 'PASS') + ' grid clean page: ' + gc.issues.filter(x => x.sev === 'error').length + ' errors, ' + gc.issues.filter(x => x.sev === 'warn').length + ' warnings' + (gc.issues.length ? ' (' + gc.issues.map(x => x.check).join(', ') + ')' : '') + (gc.grid ? '; ' + gc.grid[0].linesOnGrid + ' of ' + gc.grid[0].lines + ' lines on the baseline grid' : ''));
bad += gc.issues.length ? 1 : 0;
console.log((bad ? 'FAIL' : 'PASS') + ' selftest; output in ' + out);
process.exit(bad ? 1 : 0);
