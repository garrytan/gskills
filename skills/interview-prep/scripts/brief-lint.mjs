#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const REQUIRED = ["CRUX", "ASK", "DO", "WHEN", "PEOPLE", "NOW", "QUESTIONS", "TAKE"];
const KNOWN = new Set([...REQUIRED, "HISTORY", "WATCH", "LINKS"]);
const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
const DATED = new RegExp(
  "\\b(?:" +
    "\\d{4}-\\d{2}(?:-\\d{2})?|" +
    "(?:" + MONTHS + ")[a-z]*\\.? ?\\d{0,2},? ?(?:19|20)\\d{2}|" +
    "q[1-4] ?(?:19|20)\\d{2}|" +
    "(?:0?[1-9]|1[0-2])/(?:0?[1-9]|[12]\\d|3[01])/(?:19|20)\\d{2}|" +
    "(?:in|since|as of|from|by|circa|during|for|fy)\\s+(?:19|20)\\d{2}" +
  ")\\b|\\((?:19|20)\\d{2}\\)",
  "i"
);
const METRIC = /(?:[$€£]\s?\d[\d,.]*\s?(?:k|m|b|thousand|million|billion)?\b|\b\d[\d,.]*\s?%(?!\w)|\b\d[\d,.]*x\b|\branked\s*#?\d+\b|#\d+\s+(?:rank|ranking|in\b)|\b\d[\d,.]*\s?(?:k|m|b|thousand|million|billion)?\s?(?:percent|users|subscribers|followers|listeners|customers|employees|people|headcount|staff|engineers|run rate|revenue|arr|mrr|downloads|views|dollars)\b)/i;

function bodyStartIndex(lines) {
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (lines[i]?.trim() === "---") {
    for (let k = i + 1; k < lines.length; k++) {
      if (lines[k].trim() === "---") return k + 1;
    }
  }
  return i;
}

export function sections(text) {
  const out = {};
  let current = null;
  const lines = String(text).split(/\r?\n/);
  const start = bodyStartIndex(lines);
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^([A-Z][A-Z ]{1,20}):\s?(.*)$/);
    if (m && KNOWN.has(m[1].trim())) {
      current = m[1].trim();
      out[current] = { line: i + 1, lines: m[2] ? [{ n: i + 1, text: m[2] }] : [] };
    } else if (current && line.trim()) {
      out[current].lines.push({ n: i + 1, text: line.trim() });
    }
  }
  return out;
}

function groupWrappedItems(lines) {
  const items = [];
  for (const l of lines || []) {
    if (l.text.startsWith("-") || l.text.startsWith("*") || l.text.startsWith("•") || /^\d+\.\s/.test(l.text) || items.length === 0) {
      items.push({ n: l.n, text: l.text });
    } else {
      items[items.length - 1].text += " " + l.text;
    }
  }
  return items;
}

function splitClauses(text) {
  const safe = String(text || "").replace(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\./gi, "$1\u0000");
  return safe
    .split(/(?<=[.!?])\s+|;\s+/)
    .map((c) => c.replace(/\u0000/g, ".").trim())
    .filter(Boolean);
}

export function lint(text) {
  const problems = [];
  const lines = String(text).split(/\r?\n/);
  const start = bodyStartIndex(lines);
  let firstIndex = start;
  while (firstIndex < lines.length && !lines[firstIndex].trim()) firstIndex++;
  const firstLineNo = Math.min(firstIndex + 1, Math.max(1, lines.length));
  const first = lines[firstIndex] || "";
  const crux = first.match(/^CRUX:\s*(.*)$/);
  if (!crux) problems.push("line " + firstLineNo + ": the first line must be CRUX: who · why now · the one thing");
  else if (crux[1].split("·").map((p) => p.trim()).filter(Boolean).length < 3 || crux[1].split("·").length !== 3) problems.push("line " + firstLineNo + ": CRUX needs three filled parts separated by ·");
  const s = sections(text);
  for (const name of REQUIRED) if (!s[name] || !s[name].lines.map((l) => l.text).join("").trim()) problems.push(name + " is missing or empty (write none if there is nothing)");

  const peopleRaw = groupWrappedItems(s.PEOPLE?.lines || []);
  for (const p of peopleRaw) {
    if (/^none\.?$/i.test(p.text.trim())) continue;
    const parts = p.text.split(/→|->/);
    const q = parts.length > 1 ? parts.slice(1).join("->").trim() : "";
    if (!(p.text.startsWith("-") || p.text.startsWith("*"))) {
      problems.push("line " + p.n + ": a person in PEOPLE must be a '-' bullet with -> question?");
    } else if (q.length < 5 || !q.endsWith("?")) {
      problems.push("line " + p.n + ": a person in PEOPLE has no question");
    }
  }

  for (const item of groupWrappedItems(s.QUESTIONS?.lines || [])) {
    if (/^none\.?$/i.test(item.text.trim())) continue;
    if (/^\d+\.\s*$/.test(item.text)) {
      problems.push("line " + item.n + ": empty question");
    } else if (!item.text.trim().endsWith("?")) {
      problems.push("line " + item.n + ": QUESTIONS entry must end with ?");
    }
  }

  for (const name of ["NOW", "HISTORY", "PEOPLE"]) {
    for (const item of groupWrappedItems(s[name]?.lines || [])) {
      const clauses = splitClauses(item.text);
      const undated = clauses.some((clause) => METRIC.test(clause) && !DATED.test(clause));
      if (undated) problems.push("line " + item.n + ": a number in " + name + " has no date");
    }
  }
  return { ok: problems.length === 0, problems };
}

export function main(argv = process.argv.slice(2), { readStdin = () => readFileSync(0, "utf8"), write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n") } = {}) {
  const file = argv[0];
  if (file === "-h" || file === "--help") {
    write("usage: brief-lint.mjs <brief.txt> | brief-lint.mjs --stdin");
    return 0;
  }
  if (!file || argv.length > 1) {
    writeErr("usage: brief-lint.mjs <brief.txt> | brief-lint.mjs --stdin");
    return 2;
  }
  let text;
  try {
    text = file === "--stdin" || file === "-" ? readStdin() : readFileSync(file, "utf8");
  } catch (e) {
    write(JSON.stringify({ ok: false, problems: ["could not read brief: " + e.message] }, null, 2));
    return 3;
  }
  const r = lint(text);
  write(JSON.stringify(r, null, 2));
  return r.ok ? 0 : 1;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
