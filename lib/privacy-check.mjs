// Finds text that looks private in files before they are kept or shared. The
// fast tier, used on every save of a user's own skill, looks for common key and
// token formats, private key blocks, email addresses, phone numbers and absolute
// home-folder paths. Reserved example values (example.com, 555-01xx, /home/user)
// pass. A finding names the file, line and kind, never the matched text.
import fs from 'node:fs';

export const RULES = [
  { kind: 'secret', label: 'a token or key shape', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{32,}|A(?:KIA|SIA)[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|tskey-[a-z]+-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,})/g, ok: (m) => /(x{8,}|0{10,}|EXAMPLE)/.test(m) },
  { kind: 'secret', label: 'a private key block', re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g, ok: () => false },
  { kind: 'secret', label: 'a hard-coded secret value', re: /\b(?:api[_-]?key|secret|token|password|passwd|auth)["']?\s*[:=]\s*["'][A-Za-z0-9+\/_=.-]{20,}["']/gi, ok: (m) => /(x{6,}|your[_-]|example|placeholder|dummy|<|\$\{)/i.test(m) },
  { kind: 'email', label: 'an email address', re: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, ok: (m) => /@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i.test(m) || /\[bot\]@users\.noreply\.github\.com$/i.test(m) || /^noreply@github\.com$/i.test(m) },
  { kind: 'phone', label: 'a phone number', re: /(?<![\w.\/-])(?:\+?1[\s.-]?)?\(?[2-9]\d{2}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w-])|(?<![\w+])\+[2-9]\d{0,2}[\s.-]?\d{2,4}[\s.-]\d{3,4}[\s.-]\d{3,4}(?![\w-])/g, ok: (m) => /\(?\d{3}\)?[\s.-]555[\s.-]01\d\d$/.test(m) },
  { kind: 'home-path', label: 'a personal home-folder path', re: /(?:\/Users\/|\/home\/|C:\\\\?Users\\\\?)([A-Za-z][\w.-]*)/g, ok: (m, line, index, g1) => /^(you|user|username|me|example|runner|ubuntu|node|someone|name|USER|linuxbrew|agent)$/i.test(g1) || (g1 === 'box' && m.startsWith('/home/') && line.slice(index + m.length).startsWith('/agent-data/')) },
];

// The rules one line breaks, each once.
export function scanLine(line, rules = RULES) {
  const hits = [];
  for (const r of rules) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(line))) {
      if (!r.ok(m[0], line, m.index, m[1])) { hits.push(r); break; }
    }
  }
  return hits;
}

// The text encoding of a file's bytes: UTF-16 by its byte order mark, or
// without one when NUL bytes fill one side of most character pairs; else UTF-8.
function encoding(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
  if (buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';
  const pairs = buf.length >> 1;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < pairs * 2; i += 2) { if (buf[i] === 0) even++; if (buf[i + 1] === 0) odd++; }
  if (pairs >= 2 && odd > pairs / 2 && even === 0) return 'utf-16le';
  if (pairs >= 2 && even > pairs / 2 && odd === 0) return 'utf-16be';
  return 'utf-8';
}

// Findings in one file's bytes: [{ file, line, kind }]. UTF-16 text is decoded,
// NUL bytes are dropped before matching, text in another 8-bit encoding is read
// byte by byte against every rule, and a file with NUL bytes that is not text
// is decoded both ways as UTF-16 against every rule, in case it is UTF-16 the
// encoding check missed, and read byte by byte for secrets only, twice: with
// NUL bytes dropped, and with each NUL byte read as a space so it ends a word. Email addresses, phone numbers
// and home paths written as plain 8-bit text inside a binary file are not
// found: random bytes match those rules too often.
export function checkBytes(file, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let text;
  try { text = new TextDecoder(encoding(buf), { fatal: true }).decode(buf); } catch { text = null; }
  const reads = text === null && buf.includes(0)
    ? [[buf.toString('latin1'), RULES.filter((r) => r.kind === 'secret')], [buf.toString('latin1').replaceAll('\0', ' '), RULES.filter((r) => r.kind === 'secret')], [new TextDecoder('utf-16le').decode(buf), RULES], [new TextDecoder('utf-16be').decode(buf), RULES]]
    : [[text ?? buf.toString('latin1'), RULES]];
  const out = [];
  const seen = new Set();
  for (const [t, rules] of reads) t.replaceAll('\0', '').split(/\r?\n/).forEach((line, i) => {
    for (const kind of new Set(scanLine(line, rules).map((r) => r.kind))) if (!seen.has(i + kind)) { seen.add(i + kind); out.push({ file, line: i + 1, kind }); }
  });
  return out.sort((a, b) => a.line - b.line);
}

// The fast tier over a list of files, each { path, data } or a path on disk. A
// file whose own name looks private is reported as { file: null, line: 0 }, and
// its other findings carry file: null too, so the report never repeats the name.
export function checkFiles(files) {
  return files.flatMap((f) => {
    const [name, data] = typeof f === 'string' ? [f, fs.readFileSync(f)] : [f.path, f.data];
    const named = [...new Set([name, ...name.split('/')].flatMap((n) => scanLine(n)).map((r) => r.kind))].map((kind) => ({ file: null, line: 0, kind }));
    return named.concat(checkBytes(named.length ? null : name, data));
  });
}
