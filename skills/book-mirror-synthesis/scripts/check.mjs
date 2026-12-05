#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { markdownToPdf } from "../../../lib/pdf.mjs";

export const BANNED = [
  "perhaps this is an invitation",
  "it may be worth exploring",
  "consider whether",
  "this might resonate",
  "your journey",
  "remarkable journey",
  "hold space",
  "be gentle with yourself",
  "lean into",
];

const words = (s) => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;

export function sections(md) {
  const body = md.replace(/^---\n[\s\S]*?\n---\n/, "").replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "");
  const parts = body.split(/^##[ \t]+(?=\d+\.)/m).slice(1);
  return parts.map((p) => {
    const [head, ...rest] = p.split("\n");
    const m = head.match(/^(\d+)\.[ \t]*(.*)$/);
    return { n: Number(m[1]), title: m[2].trim(), words: words(rest.join("\n")) };
  });
}

export function check(md) {
  const problems = [];
  const secs = sections(md);
  if (!/^# .+/m.test(md)) problems.push("missing the # title line");
  if (secs.length !== 10) problems.push("needs exactly 10 numbered sections, found " + secs.length);
  secs.forEach((s, i) => {
    if (s.n !== i + 1) problems.push("section " + (i + 1) + " is numbered " + s.n);
    if (!s.title) problems.push("section " + s.n + " has no title");
    if (s.words < 150 || s.words > 400) problems.push("section " + s.n + " has " + s.words + " words (150 to 400)");
  });
  const total = secs.reduce((a, s) => a + s.words, 0);
  if (total < 1800 || total > 3200) problems.push("total is " + total + " words (1,800 to 3,200)");
  const lower = md.toLowerCase();
  for (const b of BANNED) if (lower.includes(b)) problems.push("hedging or flattery phrase: " + b);
  return { ok: problems.length === 0, total, sections: secs, problems };
}

async function main() {
  const args = process.argv.slice(2);
  const file = args[0];
  const pdfAt = args.indexOf("--pdf");
  if (pdfAt > 0 && !/\.pdf$/i.test(args[pdfAt + 1] || "")) { console.error("--pdf needs an output path ending in .pdf"); process.exit(2); }
  if (!file) { console.error("usage: check.mjs <synthesis.md> [--pdf out.pdf]"); process.exit(2); }
  const md = readFileSync(file, "utf8");
  const r = check(md);
  if (r.ok && pdfAt > 0) {
    const title = (md.match(/^# (.+)$/m) || [])[1];
    r.pdf = await markdownToPdf(file, args[pdfAt + 1], { title });
    if (!r.pdf.ok) r.ok = false;
  }
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
