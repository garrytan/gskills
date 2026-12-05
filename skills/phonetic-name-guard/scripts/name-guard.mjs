#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const CODES = { b: 1, f: 1, p: 1, v: 1, c: 2, g: 2, j: 2, k: 2, q: 2, s: 2, x: 2, z: 2, d: 3, t: 3, l: 4, m: 5, n: 5, r: 6 };

export function fold(s) {
  return String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\s'-]/g, " ").replace(/['-]/g, "").replace(/\s+/g, " ").trim();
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
  const parts = fold(name).split(" ").filter((p) => p && !["mr", "mrs", "ms", "dr", "jr", "sr", "ii", "iii"].includes(p));
  if (!parts.length) return null;
  return { first: parts.length > 1 ? parts[0] : "", last: parts[parts.length - 1] };
}

function firstNames(a, b) {
  if (!a || !b) return "first-name-missing";
  if (a === b) return "same-first-name";
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return "first-name-short-form";
  if (distance(a, b) <= 1) return "first-name-close-spelling";
  if (soundKey(a) === soundKey(b)) return "first-name-sound-alike";
  return null;
}

export function compare(candidate, existing) {
  const c = splitName(candidate), e = splitName(existing);
  if (!c || !e) return null;
  const reasons = [];
  let score = 0;
  if (c.last === e.last) { reasons.push("same-surname"); score += 3; }
  else {
    const sameSound = soundKey(c.last) === soundKey(e.last);
    const dist = distance(c.last, e.last);
    if (!sameSound && dist > 2) return null;
    if (sameSound) { reasons.push("surname-sound-alike"); score += 2; }
    if (dist <= 2) { reasons.push("surname-" + dist + "-edit" + (dist === 1 ? "" : "s")); score += 3 - dist; }
  }
  const first = firstNames(c.first, e.first);
  if (!first) return null;
  reasons.push(first);
  score += first === "same-first-name" ? 2 : first === "first-name-missing" ? 0 : 1;
  return { name: existing, score, reasons };
}

export function guard(candidate, names) {
  const seen = new Set();
  const matches = [];
  for (const n of names) {
    const key = fold(n);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (key === fold(candidate)) { matches.push({ name: n, score: 10, reasons: ["exact-name"] }); continue; }
    const m = compare(candidate, n);
    if (m) matches.push(m);
  }
  return matches.sort((a, b) => b.score - a.score);
}

export function namesFromDir(dir) {
  return readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => {
    const text = readFileSync(join(dir, f), "utf8");
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const title = fm?.[1].match(/^title:\s*(.+)$/m)?.[1].replace(/^["']|["']$/g, "").trim();
    return title || text.match(/^#\s+(.+)$/m)?.[1].trim() || basename(f, ".md").replace(/[-_]+/g, " ");
  });
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const json = args.includes("--json") && args.splice(args.indexOf("--json"), 1);
  const namesFile = opt("--names"), dir = opt("--people-dir");
  const usage = "usage: name-guard.mjs <candidate name> (--names <file> | --people-dir <dir>) [--json]";
  if (args.length !== 1 || (!namesFile && !dir)) { console.error(usage); process.exit(2); }
  for (const p of [namesFile, dir]) if (p && !existsSync(p)) { console.error("not found: " + p); process.exit(2); }
  const names = [...(namesFile ? readFileSync(namesFile, "utf8").split(/\r?\n/) : []), ...(dir ? namesFromDir(dir) : [])].map((s) => s.trim()).filter(Boolean);
  const matches = guard(args[0], names);
  if (json) console.log(JSON.stringify({ candidate: args[0], checked: names.length, matches }, null, 2));
  else if (!matches.length) console.log("no existing page sounds like " + args[0] + " (" + names.length + " names checked)");
  else for (const m of matches) console.log("possible match: " + m.name + " (" + m.reasons.join(", ") + ")");
  process.exit(matches.length ? 3 : 0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
