#!/usr/bin/env node
// Build, test and read back tap-to-answer choice pages. It writes only to the folder you name. Usage is in ../SKILL.md.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from '../../../lib/page-drive.mjs';
import { checkBytes } from '../../../lib/privacy-check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const L = 'ABCDEFGHIJKL';
const str = v => typeof v === 'string' && v.trim().length > 0;

export function check(s) {
  const e = [];
  if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(s.slug || '')) e.push('slug: use lowercase letters, digits and dashes');
  if (!str(s.title)) e.push('title is missing');
  if (!str(s.intro)) e.push('intro is missing');
  if (s.already && !(Array.isArray(s.already) && s.already.every(str))) e.push('already: use a list of sentences');
  if (!Array.isArray(s.questions) || !s.questions.length) return [...e, 'questions are missing'];
  s.questions.forEach((q, i) => {
    const at = 'question ' + (i + 1) + ': ';
    if (!str(q.ask)) e.push(at + 'ask is missing');
    if (!str(q.why)) e.push(at + 'why (the reason this needs an answer) is missing');
    const o = Array.isArray(q.options) ? q.options : [];
    if (o.length < 2 || o.length > L.length) e.push(at + 'needs 2 to ' + L.length + ' options');
    if (new Set(o.map(x => String(x.label).toLowerCase())).size !== o.length) e.push(at + 'two options have the same label');
    o.forEach((x, k) => {
      if (!str(x.label)) e.push(at + 'option ' + L[k] + ' has no label');
      if (q.multi && k === o.length - 1) return; // "None of these" explains itself
      if (!str(x.what)) e.push(at + 'option ' + L[k] + ' does not say what happens');
      if (!str(x.tradeoff)) e.push(at + 'option ' + L[k] + ' has no tradeoff');
    });
    if (q.multi && !/^(none|neither)\b/i.test(o.at(-1)?.label || '')) e.push(at + 'a pick-several question must end with a "None of these" option');
    const r = [q.recommend].flat();
    if (!r.length || !r.every(x => typeof x === 'string' && x.length === 1 && L.indexOf(x) >= 0 && L.indexOf(x) < o.length)) e.push(at + 'recommend must be an option letter, such as "B"');
    if (!q.multi && r.length > 1) e.push(at + 'recommend one option');
    if (q.multi && r.length > 1 && r.includes(L[o.length - 1])) e.push(at + '"none" cannot be recommended with another option');
    if (!str(q.because)) e.push(at + 'because (why you recommend it) is missing');
  });
  return e;
}

const rev = s => crypto.createHash('sha256').update(JSON.stringify(s.questions)).digest('hex').slice(0, 8);

export function render(s) {
  const data = { slug: s.slug, title: s.title, intro: s.intro, already: s.already || [], rev: rev(s),
    questions: s.questions.map(q => ({ t: q.ask, w: q.why, m: q.multi ? 1 : 0, y: q.because,
      r: [q.recommend].flat().map(x => L.indexOf(x)), o: q.options.map(x => [x.label, x.what || '', x.tradeoff || '']) })) };
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ');
  return fs.readFileSync(path.join(HERE, 'page.html'), 'utf8').replace('__DATA__', () => json);
}

// Reads the pasted answers and compares every letter with the label it was shown with.
export function parse(s, text) {
  const flat = t => t.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();
  const tag = text.match(/^.*My choices:.*\[([a-z0-9-]+)(?: ([0-9a-f]{8}))?\]\s*$/m); // only the first line; a note may have brackets too
  if (tag && tag[1] !== s.slug) throw new Error('these answers are for ' + tag[1] + ', not ' + s.slug);
  if (tag?.[2] && tag[2] !== rev(s)) throw new Error('the questions changed after these answers were given; read them against the page the user saw');
  const starts = [];
  let from = 0;
  s.questions.forEach((_, i) => {
    const m = new RegExp('(^|\\n)[ \\t]*' + (i + 1) + '[.)](?=\\s)').exec(text.slice(from));
    if (m) { starts[i] = { at: from + m.index, body: from + m.index + m[0].length }; from = starts[i].body; }
  });
  return s.questions.map((q, i) => {
    const out = { n: i + 1, ask: q.ask, picked: [], note: '', recommended: null, problem: '' };
    if (!starts[i]) return { ...out, problem: 'no line for this question' };
    const next = starts.slice(i + 1).find(Boolean);
    let t = flat(text.slice(starts[i].body, next ? next.at : undefined));
    const n = t.indexOf('| Note: ');
    if (n >= 0) { out.note = t.slice(n + 8); t = t.slice(0, n).trim(); }
    // Words someone typed after the answer, such as a closing thanks, are kept as a note instead of lost.
    const added = x => { out.note = [out.note, x.trim()].filter(Boolean).join(' '); return ''; };
    if (/^skipped(?=\s|$)/i.test(t)) { added(t.slice(7)); return out; }
    while (t) {
      const k = L.indexOf(t[0]), o = q.options[k], label = o && ' (' + flat(o.label) + ')';
      if (out.picked.length && !/^[A-L] ?\(/.test(t)) { t = added(t); break; }
      if (!o || !t.slice(1).startsWith(label)) return { ...out, problem: 'could not match: ' + t };
      out.picked.push(t[0] + '. ' + o.label);
      t = t.slice(1 + label.length).replace(/^,\s*/, '');
    }
    const got = out.picked.map(x => x[0]);
    if (!got.length) out.problem = 'no answer on this line';
    else if (new Set(got).size < got.length) out.problem = 'the same option is there twice';
    else if (!q.multi && got.length > 1) out.problem = 'more than one answer to a pick-one question';
    else if (q.multi && got.length > 1 && got.includes(L[q.options.length - 1])) out.problem = '"none" was picked together with something else';
    out.recommended = got.sort().join() === [q.recommend].flat().sort().join();
    return out;
  });
}

// Uses the page on an emulated phone the way a person would. Returns a list of problems.
export async function phoneTest(s, file, { shots, noSandbox = false } = {}) {
  const browser = await openBrowser({ noSandbox }), bad = [];
  try {
    // The copied text goes to a stand-in clipboard, so the real one is never read or changed.
    const p = await browser.newPage({ size: 'phone', init: () => { let kept = ''; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { kept = t; }, readText: async () => kept } }); } });
    await p.goto(file);
    if (shots) { await p.screenshot(path.join(shots, 'top.png')); await p.screenshot(path.join(shots, 'full.png'), { fullPage: true }); }
    // Picking several, then "none", leaves only "none".
    for (const [i, q] of s.questions.entries()) if (q.multi && q.options.length > 2) {
      for (const nth of [0, 1]) await p.tap('#q' + i + ' .o', { nth });
      if (parse(s, await p.value('#out'))[i].picked.length !== 2) bad.push('question ' + (i + 1) + ' did not keep two picks');
    }
    // Tap the last option of every question, add a note, reload, copy, and read it back.
    for (let i = 0; i < s.questions.length; i++) await p.tap('#q' + i + ' .o', { nth: s.questions[i].options.length - 1 });
    await p.fill('#q0 input', 'test note');
    await p.reload();
    await p.tap('#copy');
    await p.wait(100);
    const got = parse(s, await p.evaluate('navigator.clipboard.readText()'));
    got.forEach((g, i) => { const o = s.questions[i].options; if (g.problem || g.picked.join() !== L[o.length - 1] + '. ' + o.at(-1).label) bad.push('question ' + g.n + ' did not come back as tapped'); });
    if (got[0].note !== 'test note') bad.push('the note was lost');
    await p.tap('#clr');
    await p.tap('#rec');
    if (!parse(s, await p.value('#out')).every(g => g.recommended)) bad.push('the recommendation button filled something else');
    if (await p.sideways()) bad.push('the page scrolls sideways on a phone');
    const small = await browser.newPage({ size: 'small-phone' });
    await small.goto(file);
    if (await small.sideways()) bad.push('the page scrolls sideways on a small phone');
    const shut = await browser.newPage({ size: 'phone', init: () => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } }) });
    await shut.goto(file);
    await shut.tap('#q0 .o');
    if (parse(s, await shut.value('#out'))[0].picked.length !== 1) bad.push('taps do not work when the browser blocks storage');
    if (!/can't save/.test(await shut.text('#kept'))) bad.push('the page says taps are saved when the browser blocks storage');
    for (const x of [p, small, shut]) bad.push(...x.errors, ...x.blocked.map(u => 'tried to reach another site: ' + u));
    return [...new Set(bad)];
  } finally { await browser.close(); }
}

const USAGE = 'usage: choice-page.mjs build SPEC.json --out DIR [--shots DIR] [--replace] [--no-sandbox]\n       choice-page.mjs read SPEC.json ANSWERS.txt';

async function main(argv) {
  const [cmd, file, ...rest] = argv, opt = {}, plain = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--no-sandbox') opt.noSandbox = true;
    else if (rest[i] === '--replace') opt.replace = true;
    else if (['--out', '--shots'].includes(rest[i]) && rest[i + 1]) opt[rest[i].slice(2)] = rest[++i];
    else if (rest[i].startsWith('--')) throw new Error(USAGE);
    else plain.push(rest[i]);
  }
  if (!file || (cmd === 'build' ? !opt.out || plain.length : cmd === 'read' ? plain.length !== 1 : true)) throw new Error(USAGE);
  const s = JSON.parse(fs.readFileSync(file, 'utf8')), errs = check(s);
  if (errs.length) throw new Error('fix the spec first:\n- ' + errs.join('\n- '));
  if (cmd === 'read') {
    const r = parse(s, fs.readFileSync(plain[0], 'utf8'));
    console.log(JSON.stringify(r, null, 1));
    if (r.some(x => x.problem)) process.exitCode = 5;
    return;
  }
  const found = checkBytes('spec', Buffer.from(JSON.stringify(s, null, 1)));
  if (found.some(f => f.kind === 'secret')) throw new Error('the spec has what looks like a password or key; take it out');
  const page = path.join(opt.out, s.slug + '.html'), spec = path.join(opt.out, s.slug + '.json'), html = render(s);
  // A page someone has answered is a record of what they were asked, so changed questions need a new slug.
  const same = f => { try { return JSON.stringify(JSON.parse(fs.readFileSync(f, 'utf8'))) === JSON.stringify(s); } catch { return false; } };
  const old = [fs.existsSync(page) && fs.readFileSync(page, 'utf8') !== html && page, fs.existsSync(spec) && !same(spec) && spec].find(Boolean);
  if (!opt.replace && old) throw new Error(old + ' already exists and is different; use a new slug, or --replace if nobody has seen it');
  fs.mkdirSync(opt.out, { recursive: true });
  const draft = path.join(opt.out, '.' + s.slug + '.' + process.pid + '.html'), draftSpec = draft.replace(/html$/, 'json');
  try {
    fs.writeFileSync(draft, html);
    const bad = await phoneTest(s, draft, opt);
    if (bad.length) throw new Error('do not send this page:\n- ' + bad.join('\n- '));
    fs.writeFileSync(draftSpec, JSON.stringify(s, null, 1) + '\n');
    fs.renameSync(draftSpec, spec);
    fs.renameSync(draft, page);
  } finally { for (const f of [draft, draftSpec]) fs.rmSync(f, { force: true }); }
  const kinds = { email: 'an email address', phone: 'a phone number', 'home-path': "a folder path from someone's computer" };
  for (const k of new Set(found.map(f => f.kind))) if (kinds[k]) console.log('Look: the page has ' + kinds[k] + '; keep it only if the reader should see it');
  console.log('Phone test passed: ' + s.questions.length + ' question' + (s.questions.length === 1 ? '' : 's') + '.\nPage: ' + path.resolve(page) + '\nSpec, for reading the answers: ' + path.resolve(spec) + (opt.shots ? '\nNow look at ' + path.join(opt.shots, 'full.png') : ''));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; });
