#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REQUIRED = ["CRUX", "ASK", "DO", "WHEN", "PEOPLE", "NOW", "QUESTIONS", "TAKE"];
const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
const DATED = new RegExp("\\b(?:\\d{4}-\\d{2}(?:-\\d{2})?|(?:" + MONTHS + ")[a-z]*\\.? ?\\d{0,2},? ?(?:19|20)\\d{2}|q[1-4] ?(?:19|20)\\d{2}|\\d{1,2}/\\d{1,2}/\\d{2,4}|(?:19|20)\\d{2})\\b", "i");
const METRIC = /(?:[$€£]\s?\d[\d,.]*\s?[kmb]?\b|\b\d[\d,.]*\s?[kmb]?\s?(?:%|percent|users|subscribers|followers|listeners|customers|employees|people|run rate|revenue|arr|mrr|downloads|views)\b)/i;

export function sections(text) {
  const out = {};
  let current = null;
  text.split("\n").forEach((line, i) => {
    const m = line.match(/^([A-Z][A-Z ]{1,20}):\s?(.*)$/);
    if (m) { current = m[1].trim(); out[current] = { line: i + 1, lines: m[2] ? [{ n: i + 1, text: m[2] }] : [] }; }
    else if (current && line.trim()) out[current].lines.push({ n: i + 1, text: line.trim() });
  });
  return out;
}

export function lint(text) {
  const problems = [];
  const lines = text.split("\n");
  const firstIndex = lines.findIndex((l) => l.trim());
  const first = lines[firstIndex] || "";
  const crux = first.match(/^CRUX:\s*(.*)$/);
  if (!crux) problems.push("line " + (firstIndex + 1) + ": the first line must be CRUX: who · why now · the one thing");
  else if (crux[1].split("·").map((p) => p.trim()).filter(Boolean).length < 3 || crux[1].split("·").length !== 3) problems.push("line " + (firstIndex + 1) + ": CRUX needs three filled parts separated by ·");
  const s = sections(text);
  for (const name of REQUIRED) if (!s[name] || !s[name].lines.map((l) => l.text).join("").trim()) problems.push(name + " is missing or empty (write none if there is nothing)");
  for (const p of (s.PEOPLE?.lines || []).filter((l) => l.text.startsWith("-"))) {
    const q = p.text.split(/→|->/)[1];
    if (!q || q.trim().length < 5) problems.push("line " + p.n + ": a person in PEOPLE has no question");
  }
  for (const q of (s.QUESTIONS?.lines || [])) if (/^\d+\.\s*$/.test(q.text)) problems.push("line " + q.n + ": empty question");
  for (const name of ["NOW", "HISTORY", "PEOPLE"]) for (const l of s[name]?.lines || []) if (METRIC.test(l.text) && !DATED.test(l.text)) problems.push("line " + l.n + ": a number in " + name + " has no date");
  return { ok: problems.length === 0, problems };
}

async function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: brief-lint.mjs <brief.txt>"); process.exit(2); }
  const r = lint(readFileSync(file, "utf8"));
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
