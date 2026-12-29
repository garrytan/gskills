#!/usr/bin/env node
// letterspacing.mjs: find PDFs whose letters were snapped to whole pixels, which opens gaps inside words and closes the
// spaces after commas. On Linux, chrome-headless-shell does this to fonts the page loads itself unless it is started with
// --font-render-hinting=none. Installed fonts, and every font in full Chrome, follow the computer's fontconfig settings
// instead, and are snapped when those ask for full hinting or don't say. gskills' own renderers handle both.
// usage: node letterspacing.mjs file.pdf [more.pdf ...]
// Works on any PDF, whatever made it; needs pdftotext (Poppler).
// Exit 0 when the spacing is fine, 1 when it is snapped, 2 when a file could not be checked.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PX = 0.75; // one CSS pixel in points, at Chrome's normal print scale
const NEAR = 0.02; // how close to a whole pixel counts as on it: about 4% of words land there by chance
const MIN_WORDS = 20;

// Takes the output of pdftotext -bbox. On each line, measures how far every word starts from the line's first word.
// Leaves out fixed-pitch words (their letters are as wide as the previous word's) that land on whole pixels: at some
// sizes, like 10 pt Courier, clean text does that by itself.
export function snappedPages(bbox) {
  const pages = [];
  String(bbox).split(/<page\b/).slice(1).forEach((page, i) => {
    let line = null, words = 0, snapped = 0;
    for (const m of page.matchAll(/<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)</g)) {
      const x = Number(m[1]), key = m[2] + ' ' + m[4], letter = (Number(m[3]) - x) / [...m[5].replace(/&[^;]+;/g, '&')].length;
      if (!line || line.key !== key || x <= line.x) { line = { key, x, letter }; continue; }
      const px = (x - line.x) / PX, whole = Math.abs(px - Math.round(px)) < NEAR, fixed = Math.abs(letter - line.letter) < 0.001;
      line.letter = letter;
      if (whole && fixed) continue;
      words++;
      if (whole) snapped++;
    }
    pages.push({ page: i + 1, words, snapped, bad: words >= MIN_WORDS && snapped / words > 0.6 });
  });
  return pages;
}

export function checkPdf(file) {
  const pages = snappedPages(execFileSync('pdftotext', ['-bbox', file, '-'], { encoding: 'utf8', timeout: 120000, maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  return { bad: pages.filter(p => p.bad).map(p => p.page), checked: pages.filter(p => p.words >= MIN_WORDS).length, pages: pages.length };
}

// One line about one PDF, for a script to print after making it. Never throws, so a failed check doesn't stop the script.
export function spacingReport(pdf, name = pdf) {
  try {
    const r = checkPdf(pdf);
    if (r.bad.length) return { code: 1, text: 'FAIL  ' + name + ': letters are snapped to whole pixels on ' + r.bad.length + ' of ' + r.pages + ' pages (first: ' + r.bad.slice(0, 5).join(', ') + '). Print it again with Chrome started with --font-render-hinting=none. If it still fails, set hintstyle to hintslight in the fontconfig settings.' };
    if (!r.checked) return { code: 2, text: 'SKIP  ' + name + ': too little text to check, not counting fixed-pitch text; look at the letter spacing yourself.' };
    return { code: 0, text: 'PASS  ' + name + ': letter spacing is fine on the ' + r.checked + ' of ' + r.pages + ' pages with enough text to check.' };
  } catch (e) {
    return { code: 2, text: 'SKIP  ' + name + ': letter spacing not checked: ' + (e.code === 'ENOENT' ? 'pdftotext (from Poppler) is not installed; ask the user before installing it (macOS: brew install poppler; Debian/Ubuntu: apt-get install poppler-utils)' : String(e.stderr || e.message).trim().split('\n')[0]) };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const files = process.argv.slice(2);
  if (!files.length || files.some(f => f.startsWith('-'))) { console.error('usage: node letterspacing.mjs file.pdf [more.pdf ...]'); process.exit(2); }
  let code = 0;
  for (const f of files) {
    try {
      const r = checkPdf(f);
      if (r.bad.length) {
        code = Math.max(code, 1);
        console.log('FAIL  ' + f + ': letters are snapped to whole pixels on ' + r.bad.length + ' of ' + r.pages + ' pages (first: ' + r.bad.slice(0, 5).join(', ') + '). Print it again with Chrome started with --font-render-hinting=none. If it still fails, set hintstyle to hintslight in the fontconfig settings.');
      } else if (!r.checked) { code = 2; console.log('SKIP  ' + f + ': too little text to check, not counting fixed-pitch text; look at the letter spacing yourself.'); }
      else console.log('PASS  ' + f + ': letter spacing is fine on the ' + r.checked + ' of ' + r.pages + ' pages with enough text to check.');
    } catch (e) {
      code = 2;
      console.error('letterspacing.mjs: ' + (e.code === 'ENOENT' ? 'pdftotext (from Poppler) is not installed; ask the user before installing it (macOS: brew install poppler; Debian/Ubuntu: apt-get install poppler-utils)' : 'could not read ' + f + ': ' + String(e.stderr || e.message).trim().split('\n')[0]));
    }
  }
  process.exit(code);
}
