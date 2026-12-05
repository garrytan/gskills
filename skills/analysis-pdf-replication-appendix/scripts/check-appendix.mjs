#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PARTS = [
  { key: "definitions", label: "definitions and the choice that mattered", heading: /definition|signal|field/i },
  { key: "queries", label: "the exact queries", heading: /quer/i },
  { key: "arithmetic", label: "the arithmetic", heading: /arithmetic|derivation|pseudocode|calculation/i },
  { key: "rebuild", label: "rebuild command", heading: /rebuild|regenerat|render/i },
  { key: "drift", label: "drift and limits", heading: /drift|limit|gap/i },
];
const PLACEHOLDER = /(similar to (the )?above|\.\.\.|…|<query>|TODO)/i;

function sections(text, level) {
  const re = new RegExp("^" + "#".repeat(level) + "\\s+(.+)$", "gm");
  const hits = [...text.matchAll(re)];
  return hits.map((m, i) => ({ title: m[1].trim(), body: text.slice(m.index + m[0].length, i + 1 < hits.length ? hits[i + 1].index : text.length) }));
}

function codeBlocks(text) {
  return [...text.matchAll(/^(\x60{3,}|~{3,})([^\n]*)\n([\s\S]*?)^\1\s*$/gm)].map((m) => ({ lang: m[2].trim().toLowerCase(), body: m[3] }));
}

export function checkAppendix(markdown) {
  const text = String(markdown).replace(/\r\n/g, "\n");
  const top = [...text.matchAll(/^(#{1,6})\s+replication appendix\b.*$/gim)][0];
  if (!top) return { ok: false, complete: false, missing: ["the Replication appendix heading"], warnings: [] };
  const level = top[1].length;
  const after = text.slice(top.index + top[0].length);
  const end = after.search(new RegExp("^#{1," + level + "}\\s", "m"));
  const appendix = end >= 0 ? after.slice(0, end) : after;
  const subs = sections(appendix, level + 1);
  const missing = [];
  const warnings = [];
  const firstSub = appendix.search(new RegExp("^#{" + (level + 1) + "}\\s", "m"));
  const header = firstSub >= 0 ? appendix.slice(0, firstSub) : appendix;
  if (!/access/i.test(header)) missing.push("an Access required line in the header");
  const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
  const dated = new RegExp("\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b" + MONTH + "\\s+\\d{1,2},?\\s+\\d{4}\\b|\\b\\d{1,2}\\s+" + MONTH + "\\s+\\d{4}\\b|\\b\\d{1,2}\\/\\d{1,2}\\/\\d{4}\\b", "i");
  if (!dated.test(header)) missing.push("a snapshot date in the header (a real date, such as 2026-03-31)");
  const found = {};
  for (const p of PARTS) {
    const s = subs.find((x) => p.heading.test(x.title));
    found[p.key] = s;
    if (!s) missing.push("a section for " + p.label);
  }
  if (found.definitions && !/outcome sensitivity/i.test(found.definitions.body)) missing.push("an Outcome sensitivity line under definitions");
  if (found.queries) {
    const blocks = codeBlocks(found.queries.body);
    if (!blocks.length) missing.push("at least one query in a code block");
    blocks.forEach((b, i) => { if (PLACEHOLDER.test(b.body)) missing.push("query block " + (i + 1) + " exactly as it ran (it looks paraphrased or elided)"); });
  }
  if (found.arithmetic) {
    const blocks = codeBlocks(found.arithmetic.body);
    if (!blocks.length) missing.push("the derivation in a code block");
    else if (!blocks.some((b) => /^[A-Z][A-Z0-9_]{2,}\s*=/m.test(b.body))) warnings.push("the derivation has no named constants (NAME = value)");
  }
  if (found.rebuild && !codeBlocks(found.rebuild.body).length) missing.push("the rebuild command in a code block");
  return { ok: true, complete: missing.length === 0, missing, warnings };
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: check-appendix.mjs <document.md>"); process.exit(2); }
  const r = checkAppendix(readFileSync(file, "utf8"));
  console.log(JSON.stringify({ file, ...r }, null, 2));
  process.exit(r.complete ? 0 : 3);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}
