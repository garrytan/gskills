#!/usr/bin/env node
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const CODES = { b: 1, f: 1, p: 1, v: 1, c: 2, g: 2, j: 2, k: 2, q: 2, s: 2, x: 2, z: 2, d: 3, t: 3, l: 4, m: 5, n: 5, r: 6 };
const HONORIFICS = new Set(["mr", "mrs", "ms", "dr", "prof", "jr", "sr", "ii", "iii", "iv", "v", "phd", "md", "jd", "mba", "esq", "cfa", "cpa", "rn", "dds"]);

const unicodeNorm = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
const LATIN_SPECIAL = { "\u00f8": "o", "\u00d8": "o", "\u0142": "l", "\u0141": "l", "\u0111": "d", "\u0110": "d", "\u00df": "ss", "\u1e9e": "ss", "\u00e6": "ae", "\u00c6": "ae", "\u0153": "oe", "\u0152": "oe", "\u00fe": "th", "\u00de": "th", "\u00f0": "d", "\u00d0": "d" };
const translitLatin = (s) => String(s).replace(/[\u00f8\u00d8\u0142\u0141\u0111\u0110\u00df\u1e9e\u00e6\u00c6\u0153\u0152\u00fe\u00de\u00f0\u00d0]/g, (c) => LATIN_SPECIAL[c] || c);
const hasNonLatinLetters = (s) => /\p{L}/u.test(translitLatin(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[a-zA-Z]/g, ""));

export function fold(s) {
  return translitLatin(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\s'-]/g, " ").replace(/['-]/g, "").replace(/\s+/g, " ").trim();
}

const META_COL = /^(?:person|people|entity|\d{4}-\d{2}-\d{2}(?:[T ][^\s]+)?)$/i;

export function parseInventoryLine(line) {
  const s = String(line || "").trim();
  if (!s || /^#/.test(s)) return "";
  if (s.includes("\t")) {
    const cols = s.split("\t").map((c) => c.trim()).filter(Boolean);
    const titleCol = cols.find((c) => !c.startsWith("people/") && !META_COL.test(c));
    if (titleCol) return titleCol;
    if (cols[0]) return parseInventoryLine(cols[0]);
  }
  const slugMatch = s.match(/^people\/(?:.+\/)?([a-z0-9._-]+?)(?:\.md)?(?:\s+(.*))?$/i);
  if (slugMatch) {
    const rest = (slugMatch[2] || "").trim();
    if (rest && !META_COL.test(rest)) return rest;
    return slugMatch[1].replace(/[-_]+/g, " ").trim();
  }
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+\.md$/i.test(s)) return s.replace(/\.md$/i, "").replace(/[-_]+/g, " ").trim();
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(s)) return s.replace(/-/g, " ").trim();
  return s;
}

export function soundKey(word) {
  let w = fold(word).replace(/\s/g, "");
  if (!w) return "";
  w = w.replace(/^(kn|gn|pn|wr)/, (m) => m[1]).replace(/^ps/, "s").replace(/ph/g, "f").replace(/ck/g, "k").replace(/sch/g, "sk").replace(/(?<=.)gh/g, "");
  let key = w[0];
  let last = CODES[w[0]] || 0;
  for (const ch of w.slice(1)) {
    const code = CODES[ch] || 0;
    if (code && code !== last) key += code;
    if (ch !== "h" && ch !== "w") last = code;
  }
  return (key + "000").slice(0, 4);
}

export function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

export function splitName(name) {
  const raw = String(name || "").trim();
  let normalized = raw;
  if (raw.includes(",")) {
    const partsComma = raw.split(",").map((s) => s.trim()).filter(Boolean);
    if (partsComma.length >= 2) {
      const [left, right] = partsComma;
      const rightTokens = fold(right).split(" ").filter(Boolean);
      const isCredentials = rightTokens.length > 0 && rightTokens.every((t) => HONORIFICS.has(t));
      if (isCredentials) normalized = left;
      else normalized = right + " " + left;
    }
  }
  const hyphenTokens = normalized.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\s'-]/g, " ").split(/\s+/).filter((tok) => tok && !HONORIFICS.has(fold(tok)));
  const lastRaw = hyphenTokens.length ? hyphenTokens[hyphenTokens.length - 1] : "";
  const parts = fold(normalized).split(" ").filter((p) => p && !HONORIFICS.has(p));
  if (!parts.length) return null;
  const last = parts[parts.length - 1];
  const altLasts = new Set([last]);
  if (lastRaw.includes("-")) {
    for (const seg of lastRaw.split("-").map((s) => fold(s)).filter((s) => s.length >= 2)) altLasts.add(seg);
  }
  return { first: parts.length > 1 ? parts[0] : "", last, altLasts: [...altLasts] };
}

function firstNames(a, b) {
  if (!a || !b) return "first-name-missing";
  if (a === b) return "same-first-name";
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return "first-name-short-form";
  if (distance(a, b) <= 1) return "first-name-close-spelling";
  if (soundKey(a) === soundKey(b)) return "first-name-sound-alike";
  return null;
}

function maxSurnameDist(a, b) {
  const minLen = Math.min(a.length, b.length);
  if (minLen <= 3) return 0;
  if (minLen <= 5) return 1;
  return 2;
}

function matchSurname(cLasts, eLasts) {
  let best = null;
  for (const cl of cLasts) for (const el of eLasts) {
    if (cl === el) return { score: 3, reasons: ["same-surname"] };
    const sameSound = soundKey(cl) === soundKey(el);
    const dist = distance(cl, el);
    const allow = maxSurnameDist(cl, el);
    if (!sameSound && dist > allow) continue;
    const reasons = [];
    let score = 0;
    if (sameSound) { reasons.push("surname-sound-alike"); score += 2; }
    if (dist <= 2) { reasons.push("surname-" + dist + "-edit" + (dist === 1 ? "" : "s")); score += 3 - dist; }
    if (!best || score > best.score) best = { score, reasons };
  }
  return best;
}

export function compare(candidate, existing) {
  const c = splitName(candidate);
  const e = splitName(existing);
  if (!c || !e) return null;
  const sur = matchSurname(c.altLasts, e.altLasts);
  if (!sur) return null;
  const first = firstNames(c.first, e.first);
  if (!first) return null;
  const reasons = [...sur.reasons, first];
  const score = sur.score + (first === "same-first-name" ? 2 : first === "first-name-missing" ? 0 : 1);
  return { name: existing, score, reasons };
}

export function guard(candidate, names) {
  const candUni = unicodeNorm(candidate);
  const candFold = fold(candidate);
  const candHasNonLatin = hasNonLatinLetters(candidate);
  const seen = new Set();
  const matches = [];
  for (const rawName of names) {
    const n = parseInventoryLine(rawName);
    const uni = unicodeNorm(n);
    if (!uni || seen.has(uni)) continue;
    seen.add(uni);
    const nFold = fold(n);
    const nHasNonLatin = hasNonLatinLetters(n);
    const exactMatch = (candUni && uni === candUni) || (!candHasNonLatin && !nHasNonLatin && candFold && nFold === candFold);
    if (exactMatch) { matches.push({ name: n, score: 10, reasons: ["exact-name"] }); continue; }
    if (!candFold || (candHasNonLatin && nHasNonLatin)) continue;
    const m = compare(candidate, n);
    if (m) matches.push(m);
  }
  return matches.sort((a, b) => b.score - a.score);
}

function extractAliases(fmBody) {
  const aliases = [];
  const inline = fmBody.match(/^aliases:\s*\[(.*)\]\s*$/m);
  if (inline) {
    for (const part of inline[1].split(",")) {
      const cleaned = part.trim().replace(/^["']|["']$/g, "").trim();
      if (cleaned) aliases.push(cleaned);
    }
    return aliases;
  }
  const block = fmBody.match(/^aliases:\s*\r?\n((?:\s+-\s+.+\r?\n?)+)/m);
  if (block) {
    for (const line of block[1].split(/\r?\n/)) {
      const m = line.match(/^\s+-\s+(.+)$/);
      if (m) {
        const cleaned = m[1].trim().replace(/^["']|["']$/g, "").trim();
        if (cleaned) aliases.push(cleaned);
      }
    }
  }
  return aliases;
}

export function namesFromDir(dir) {
  if (!statSync(dir).isDirectory()) throw new Error("not a directory: " + dir);
  const realRoot = realpathSync(dir);
  const visited = new Set([realRoot]);
  const out = [];
  function walk(cur) {
    for (const f of readdirSync(cur)) {
      if (f.startsWith(".")) continue;
      const p = join(cur, f);
      let real;
      try {
        lstatSync(p);
        real = realpathSync(p);
      } catch {
        continue;
      }
      if (real !== realRoot && !real.startsWith(realRoot + sep)) continue;
      let st;
      try { st = statSync(real); } catch { continue; }
      if (st.isDirectory()) {
        if (visited.has(real)) continue;
        visited.add(real);
        walk(real);
      } else if (st.isFile() && f.endsWith(".md")) {
        const text = readFileSync(real, "utf8");
        const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
        const title = fm?.[1].match(/^title:\s*(.+)$/m)?.[1].replace(/^["']|["']$/g, "").trim();
        const primary = title || text.match(/^#\s+(.+)$/m)?.[1].trim() || basename(f, ".md").replace(/[-_]+/g, " ");
        out.push(primary);
        if (fm) {
          for (const alias of extractAliases(fm[1])) out.push(alias);
        }
      }
    }
  }
  walk(realRoot);
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  let json = false, namesFile, dir;
  const pos = [];
  const usage = "usage: name-guard.mjs <candidate name> (--names <file> | --people-dir <dir>) [--json]";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--names") { namesFile = argv[++i]; if (!namesFile) { console.error(usage); process.exit(2); } }
    else if (argv[i] === "--people-dir") { dir = argv[++i]; if (!dir) { console.error(usage); process.exit(2); } }
    else if (argv[i].startsWith("--") || (argv[i].startsWith("-") && argv[i].length > 1)) { console.error("unknown option: " + argv[i] + "\n" + usage); process.exit(2); }
    else pos.push(argv[i]);
  }
  if (pos.length !== 1 || (!namesFile && !dir)) { console.error(usage); process.exit(2); }
  for (const p of [namesFile, dir]) if (p && !existsSync(p)) { console.error("not found: " + p); process.exit(2); }
  let names;
  try {
    names = [
      ...(namesFile ? readFileSync(namesFile, "utf8").split(/\r?\n/).map(parseInventoryLine) : []),
      ...(dir ? namesFromDir(dir) : []),
    ].map((s) => s.trim()).filter(Boolean);
  } catch (e) { console.error(e.message); process.exit(2); }
  const candidate = pos[0];
  if (!names.length || !unicodeNorm(candidate)) {
    const reason = !names.length ? "empty people inventory; cannot verify duplicates" : "candidate name has no searchable letters";
    if (json) console.log(JSON.stringify({ candidate, checked: names.length, matches: [], inconclusive: true, reason }, null, 2));
    else console.log("inconclusive: " + reason);
    process.exit(4);
  }
  const matches = guard(candidate, names);
  const nonLatinNote = (!fold(candidate) || hasNonLatinLetters(candidate)) && !matches.length;
  if (nonLatinNote) {
    const reason = "candidate uses non-Latin script; exact check found no match, phonetic comparison unavailable";
    if (json) console.log(JSON.stringify({ candidate, checked: names.length, matches: [], inconclusive: true, reason }, null, 2));
    else console.log("inconclusive: " + reason);
    process.exit(4);
  }
  if (json) console.log(JSON.stringify({ candidate, checked: names.length, matches }, null, 2));
  else if (!matches.length) console.log("no existing page sounds like " + candidate + " (" + names.length + " names checked)");
  else for (const m of matches) console.log("possible match: " + m.name + " (" + m.reasons.join(", ") + ")");
  process.exit(matches.length ? 3 : 0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
