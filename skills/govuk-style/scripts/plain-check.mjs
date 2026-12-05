#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PLAIN_WORDS = {
  utilise: "use", utilize: "use", leverage: "use", facilitate: "help", empower: "help",
  commence: "start", sufficient: "enough", "in order to": "to", "in relation to": "about",
  "with regard to": "about", "in terms of": "about or cut it", "going forward": "from now on, or cut it",
  "deep dive": "look closely", robust: "strong, or say what it survives", ecosystem: "say who or what",
  landscape: "say who or what", liaise: "work with", collaborate: "work with", "a range of": "say how many",
  "it should be noted that": "cut it", "it is worth noting that": "cut it", unlock: "say what changes",
  deliver: "make or provide", streamline: "simplify, or say what is cut", synergy: "say what works together",
};

const LATIN = [/\be\.g\./i, /\bi\.e\./i, /\betc\./i, /\bviz\./i, /\bvia\b/i];
const PASSIVE = /\b(?:is|are|was|were|be|been|being)\s+(?:\w+ly\s+)?(\w+(?:ed|en))\b/i;
const SMALL = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to", "vs", "with"]);

function sentences(line) {
  return line.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/).map((s) => s.trim()).filter(Boolean);
}

function isTitleCase(text) {
  const words = text.replace(/[^A-Za-z\s'-]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length < 3) return false;
  const rest = words.slice(1).filter((w) => !SMALL.has(w.toLowerCase()) && !/^[A-Z0-9]{2,}$/.test(w));
  return rest.length >= 2 && rest.every((w) => /^[A-Z]/.test(w));
}

export function checkText(text, { maxWords = 25 } = {}) {
  const flags = [];
  const add = (line, kind, detail) => flags.push({ line, kind, detail });
  let inCode = false;
  let inFront = false;
  let para = [];
  const flush = () => {
    let joined = "";
    const starts = [];
    for (const { n, prose } of para) {
      if (joined) joined += " ";
      starts.push([joined.length, n]);
      joined += prose.trim();
    }
    const lineAt = (pos) => starts.filter(([o]) => o <= pos).pop()[1];
    let from = 0;
    for (const s of sentences(joined)) {
      const pos = joined.indexOf(s, from);
      from = pos + s.length;
      const n = lineAt(pos);
      const words = s.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
      if (words > maxWords) add(n, "long-sentence", words + " words: " + s.slice(0, 80) + (s.length > 80 ? "..." : ""));
      const p = s.match(PASSIVE);
      if (p) add(n, "passive", "maybe passive: \"" + p[0] + "\"; name who did it");
    }
    para = [];
  };
  text.split("\n").forEach((raw, i) => {
    const n = i + 1;
    if (i === 0 && raw.trim() === "---") { inFront = true; return; }
    if (inFront) { if (raw.trim() === "---") inFront = false; return; }
    if (/^\s*(```|~~~)/.test(raw)) { flush(); inCode = !inCode; return; }
    if (inCode || /^\s*[|>]/.test(raw) || /^ {4}/.test(raw) || !raw.trim()) { flush(); return; }
    const line = raw.replace(/`[^`]*`/g, "code").replace(/\]\([^)]*\)/g, "]");
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      flush();
      if (isTitleCase(heading[1])) add(n, "title-case-heading", "use sentence case: " + heading[1]);
      if (/[.:]\s*$/.test(heading[1])) add(n, "heading-punctuation", "headings take no full stop or colon");
      return;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
    if (item) flush();
    const prose = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
    para.push({ n, prose });
    const lower = prose.toLowerCase();
    for (const [word, instead] of Object.entries(PLAIN_WORDS)) {
      if (new RegExp("\\b" + word.replace(/ /g, "\\s+") + "\\b").test(lower)) add(n, "plain-words", "\"" + word + "\": " + instead);
    }
    if (/\b(?:will|would|could|may|might|can|does|did|to)\s+impact\b/.test(lower)) add(n, "plain-words", "\"impact\" as a verb: use affect or say what changes");
    for (const re of LATIN) { const m = prose.match(re); if (m) add(n, "latin", "\"" + m[0] + "\": write for example, that is, and so on, or through"); }
    if (/\s&\s/.test(prose)) add(n, "ampersand", "write \"and\"");
    if (/(\*\*|__)[^*_]+\1/.test(prose) || /(?<![*\w])[*_][^*_\s][^*_]*[*_](?![*\w])/.test(prose)) add(n, "emphasis", "no bold or italics for emphasis");
    if (/\[(?:click here|here|read more|this link|link)\]/i.test(raw)) add(n, "link-text", "say where the link goes");
    if (/!(?:\s|$)/.test(prose.replace(/!\[/g, ""))) add(n, "exclamation", "no exclamation marks");
  });
  flush();
  flags.sort((a, b) => a.line - b.line);
  return flags;
}

export function summary(flags) {
  const counts = {};
  for (const f of flags) counts[f.kind] = (counts[f.kind] || 0) + 1;
  return counts;
}

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) { console.error("usage: plain-check.mjs <file.md> [--json] [--max-words N]"); process.exit(2); }
  const i = args.indexOf("--max-words");
  const maxWords = i >= 0 ? Number(args[i + 1]) : 25;
  if (!Number.isInteger(maxWords) || maxWords < 5) { console.error("--max-words must be a whole number of at least 5"); process.exit(2); }
  const flags = checkText(readFileSync(file, "utf8"), { maxWords });
  if (args.includes("--json")) console.log(JSON.stringify({ file, flags, counts: summary(flags) }, null, 2));
  else {
    for (const f of flags) console.log(file + ":" + f.line + "  " + f.kind + "  " + f.detail);
    console.log(flags.length ? flags.length + " flag(s); each is a candidate, not a verdict" : "no flags");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
