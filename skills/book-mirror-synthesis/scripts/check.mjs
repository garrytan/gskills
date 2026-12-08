#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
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
const CHAPTER_FOOTER = /^(?:\*\*|\*|_)?Chapters?\s+\d+(?:\s*(?:,\s*(?:and|&)?\s*|(?:\band\b|&)|[-–—])\s*(?:Chapters?\s+)?\d+)*\.?(?:\*\*|\*|_)?$/i;

export function stripFrontmatterAndFences(md) {
  return md
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "");
}

export function extractTitle(md) {
  const body = stripFrontmatterAndFences(md);
  return (body.match(/^# (.+)$/m) || [])[1]?.trim() || null;
}

export function sections(md) {
  const body = stripFrontmatterAndFences(md);
  const parts = body.split(/^##[ \t]+/m).slice(1);
  return parts.map((p) => {
    const [head, ...rest] = p.split("\n");
    const m = head.match(/^(\d+)\.[ \t]*(.*)$/);
    const content = rest.join("\n");
    const nonEmpty = rest.map((l) => l.trim()).filter((l) => l && l !== "---");
    const footer = nonEmpty[nonEmpty.length - 1] || "";
    return {
      n: m ? Number(m[1]) : NaN,
      title: m ? m[2].trim() : head.trim(),
      words: words(content),
      hasFooter: CHAPTER_FOOTER.test(footer),
    };
  });
}

export function check(md, { requireFooters = false } = {}) {
  const problems = [];
  const body = stripFrontmatterAndFences(md);
  const secs = sections(md);
  if (!/^# .+/m.test(body)) problems.push("missing the # title line");
  if (secs.length !== 10) problems.push("needs exactly 10 numbered sections, found " + secs.length);
  secs.forEach((s, i) => {
    if (Number.isNaN(s.n)) problems.push("section " + (i + 1) + " is not numbered");
    else if (s.n !== i + 1) problems.push("section " + (i + 1) + " is numbered " + s.n);
    if (!s.title) problems.push("section " + (Number.isNaN(s.n) ? i + 1 : s.n) + " has no title");
    if (s.words < 150 || s.words > 400) problems.push("section " + (Number.isNaN(s.n) ? i + 1 : s.n) + " has " + s.words + " words (150 to 400)");
    if (requireFooters && !s.hasFooter) problems.push("section " + (Number.isNaN(s.n) ? i + 1 : s.n) + " is missing a chapter-reference footer (e.g. Chapters 2, 5, 9)");
  });
  const total = secs.reduce((a, s) => a + s.words, 0);
  if (total < 1800 || total > 3200) problems.push("total is " + total + " words (1,800 to 3,200)");
  const lower = body.toLowerCase();
  for (const b of BANNED) if (lower.includes(b)) problems.push("hedging or flattery phrase: " + b);
  return { ok: problems.length === 0, total, sections: secs.map(({ hasFooter, ...rest }) => rest), problems };
}

export function parseArgs(args) {
  let file = null;
  let pdf = null;
  let requireFooters = false;
  let overwrite = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--pdf") {
      const out = args[++i];
      if (!out || out.startsWith("--") || !/\.pdf$/i.test(out)) {
        throw new Error("--pdf needs an output path ending in .pdf");
      }
      pdf = out;
    } else if (a === "--require-footers") {
      requireFooters = true;
    } else if (a === "--overwrite") {
      overwrite = true;
    } else if (a.startsWith("--")) {
      throw new Error("unknown option " + a);
    } else if (!file) {
      file = a;
    } else {
      throw new Error("unexpected extra argument " + a);
    }
  }
  if (!file) throw new Error("usage: check.mjs <synthesis.md> [--require-footers] [--pdf out.pdf] [--overwrite]");
  return { file, pdf, requireFooters, overwrite };
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  const md = readFileSync(opts.file, "utf8");
  const r = check(md, { requireFooters: opts.requireFooters });
  if (r.ok && opts.pdf) {
    if (existsSync(opts.pdf) && !opts.overwrite) {
      r.ok = false; r.problems.push("refusing to overwrite existing PDF " + opts.pdf + "; pass --overwrite after user approval or use the dated slug filename");
    } else {
      mkdirSync(dirname(opts.pdf), { recursive: true, mode: 0o700 });
      r.pdf = await markdownToPdf(opts.file, opts.pdf);
      if (r.pdf.ok && existsSync(opts.pdf)) { try { chmodSync(opts.pdf, 0o600); } catch {} }
      if (!r.pdf.ok) r.ok = false;
    }
  }
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
