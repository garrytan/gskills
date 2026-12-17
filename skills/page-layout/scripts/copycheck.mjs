#!/usr/bin/env node
// copycheck.mjs: confirm a page prints the copy it was given, exactly.
// usage: node copycheck.mjs page.html copy.txt [--pages SELECTOR] [--no-sandbox]
// copy.txt holds the given copy, one item per line (a head, a paragraph, a caption, a credit, a table row's cells).
// Each line must appear on the page character for character; spaces and line breaks are ignored, so how the copy is
// broken into lines and boxes does not matter. A line counts only as a whole run: "20%" is not found inside "120%".
// CSS text-transform is fine (the check reads the text before it). Text nobody can see (hidden, fully transparent or
// coloured transparent) does not count.
// It also lists every number on the page that the copy does not contain. Exit code 1 when a line is missing.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
import { inlineIncludes, launch } from './cdp.mjs';
const a = process.argv.slice(2);
const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
const [page, copyFile] = a.filter((x, i) => !x.startsWith('--') && !(i && a[i - 1].startsWith('--') && !['--no-sandbox', '--ignore-case'].includes(a[i - 1])));
if (!page || !copyFile) { console.error('usage: node copycheck.mjs page.html copy.txt [--pages SELECTOR] [--ignore-case] [--no-sandbox]'); process.exit(2); }
if (!existsSync(resolve(page))) { console.error('copycheck.mjs: page file not found: ' + resolve(page)); process.exit(2); }
if (!existsSync(resolve(copyFile))) { console.error('copycheck.mjs: copy file not found: ' + resolve(copyFile)); process.exit(2); }
const ignoreCase = a.includes('--ignore-case');
const tidy = s => s.normalize('NFC').replace(/\u00AD/g, '').replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u201C\u201D]/g, '"');
const norm = s => tidy(s).replace(/\s+/g, '');
// The page's text with its spaces taken out, remembering where a space was, so a match can be held to whole runs.
const spaced = s => { let t = '', gap = true; const at = []; for (const c of tidy(s)) { if (/\s/.test(c)) { gap = true; continue; } at[t.length] = gap; t += c; gap = false; } at[t.length] = true; return { t, at }; };
const sel = opt('--pages', '.page');
let b;
try { b = await launch({ noSandbox: a.includes('--no-sandbox'), deadline: 120000, allowedRoots: [dirname(resolve(page)), resolve(here, '..', 'assets'), '/usr/share/fonts', '/usr/local/share/fonts', '/Library/Fonts', '/System/Library/Fonts'] }); } catch (e) { console.error('copycheck.mjs: ' + e.message); process.exit(2); }
let text;
try {
  await b.page('Emulation.setEmulatedMedia', { media: 'print' });
  await b.goto(pathToFileURL(resolve(page)).href);
  await inlineIncludes(b, resolve(page));
  text = await b.evaluate(`((sel) => {
    const clear = c => c === "transparent" || c === "none" || /^rgba\\(.*,\\s*0(\\.0*)?\\)$|\\/\\s*0(\\.0*)?\\s*\\)$/.test(c);
    const unseen = el => {
      const cs = getComputedStyle(el);
      if (el instanceof SVGElement) return clear(cs.fill) && clear(cs.stroke);
      if (!clear(cs.webkitTextFillColor || cs.color) || cs.textShadow !== "none" || parseFloat(cs.webkitTextStrokeWidth) > 0) return false;
      for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundClip === "text" || s.webkitBackgroundClip === "text") return false; }
      return true;
    };
    const block = el => { while (el.parentElement && el.localName !== "text" && /^(inline|contents)$/.test(getComputedStyle(el).display)) el = el.parentElement; return el; };
    const edge = (t, end) => { const i = end ? t.data.trimEnd().length - 1 : t.data.length - t.data.trimStart().length; if (i < 0 || i >= t.data.length) return null; const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 1); return r.getBoundingClientRect(); };
    const apart = (a, b) => { const x = edge(a, true), y = edge(b, false); if (!x || !y) return true; return Math.abs(x.top - y.top) > Math.min(x.height, y.height) / 2 || y.left - x.right > parseFloat(getComputedStyle(b.parentElement).fontSize) * 0.2; };
    return [...document.querySelectorAll(sel)].map(p => {
      const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      let s = "", n, last = null, lastText = null;
      while ((n = w.nextNode())) {
        if (n.nodeType === 1) { if (n.localName === "br") s += " "; continue; }
        if (n.parentElement.closest("style, script, title")) continue;
        let el = n.parentElement;
        while (el.parentElement && getComputedStyle(el).display === "contents") el = el.parentElement;
        if (!el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) || unseen(n.parentElement)) continue;
        const bl = block(n.parentElement);
        const inl = e => /^inline/.test(getComputedStyle(e).display);
        s += (last && bl !== last && ((!inl(bl) && !inl(last)) || apart(lastText, n)) ? " " : "") + n.data;
        last = bl; lastText = n;
      }
      return s;
    }).join(" ");
  })(` + JSON.stringify(sel) + ')', { isolated: true });
} finally { await b.close(); }
if (!text.trim()) { console.error('no text found in ' + sel); process.exit(2); }
const pageN = spaced(text), pageLower = spaced(text.toLowerCase());
const lines = readFileSync(copyFile, 'utf8').split('\n').map(l => l.trim()).filter(Boolean);
let missing = 0, caseOnly = 0;
// A match must not run on into a letter or digit with no space between, and a number must not run on through a
// decimal point or thousands comma: "20%" is not found inside "120%" or "1.20%".
const word = c => /[\p{L}\p{N}\p{M}]/u.test(c || ''), digit = c => /\p{N}/u.test(c || ''), mark = c => c === '.' || c === ',';
const count = ({ t, at }, n) => {
  let k = 0;
  for (let i = t.indexOf(n); n && i >= 0; i = t.indexOf(n, i + 1)) {
    const j = i + n.length;
    const head = at[i] || !(word(t[i - 1]) && word(n[0])) && !(digit(n[0]) && mark(t[i - 1]) && !at[i - 1] && digit(t[i - 2]));
    const tail = at[j] || !(word(t[j]) && word(n.at(-1))) && !(digit(n.at(-1)) && mark(t[j]) && !at[j + 1] && digit(t[j + 1]));
    if (head && tail) { k++; i = j - 1; }
  }
  return k;
}, asked = new Map();
for (const l of lines) {
  const n = norm(l), k = (asked.get(n) || 0) + 1;
  asked.set(n, k);
  if (count(pageN, n) >= k) continue;
  if (count(pageLower, n.toLowerCase()) >= k) { caseOnly++; console.log('CASE    ' + l + '   (on the page only in different capitals; fine if CSS did not do it, check the source)'); continue; }
  missing++;
  console.log('MISSING ' + l);
}
const nums = s => [...s.matchAll(/\d[\d,.:]*\d|\d/g)].map(m => m[0].replace(/[.,:]$/, ''));
const given = new Set(nums(lines.join(' ')));
const extra = [...new Set(nums(text))].filter(x => !given.has(x));
if (extra.length) console.log('NUMBERS on the page that the copy does not contain: ' + extra.join('  '));
console.log(lines.length - missing - caseOnly + ' of ' + lines.length + ' copy lines found exactly' + (caseOnly ? ', ' + caseOnly + ' only in other capitals' : '') + (missing ? ', ' + missing + ' missing or changed' : ''));
process.exit(missing || (!ignoreCase && caseOnly) ? 1 : 0);
