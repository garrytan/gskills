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
const IRREGULAR_PARTICIPLES = "sent|kept|built|made|done|found|held|told|paid|set|put|run|written|drawn|shown|sold|caught|brought|thought|taught|left|led|fed|met|read|known|grown|thrown|blown|flown";
const PASSIVE_RE = new RegExp("\\b(?:is|are|was|were|be|been|being)\\s+(?:\\w+ly\\s+)?(\\w+(?:ed|en)|" + IRREGULAR_PARTICIPLES + ")\\b", "gi");
const NOT_PARTICIPLE = new Set([
  "often", "seven", "eleven", "even", "open", "then", "when", "golden", "wooden",
  "sudden", "red", "bed", "hundred", "wicked", "naked", "sacred", "kindred",
  "linen", "citizen", "dozen", "garden", "kitchen", "chicken", "burden", "women",
  "men", "children", "green", "screen", "between", "alien", "heaven", "oxygen",
  "token", "pollen", "woolen", "maiden", "warden", "modern", "western", "eastern",
]);
const SMALL = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to", "vs", "with"]);
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function sentences(line) {
  return line.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/).map((s) => s.trim()).filter(Boolean);
}

function isTitleCase(text) {
  const words = text.replace(/[^A-Za-z\s'-]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length < 3) return false;
  const rest = words.slice(1).filter((w) => !SMALL.has(w.toLowerCase()) && !/^[A-Z0-9]{2,}$/.test(w));
  return rest.length >= 2 && rest.every((w) => /^[A-Z]/.test(w));
}

function findPassive(sentence) {
  PASSIVE_RE.lastIndex = 0;
  let m;
  while ((m = PASSIVE_RE.exec(sentence))) {
    if (!NOT_PARTICIPLE.has(m[1].toLowerCase())) return m[0];
  }
  return null;
}

function checkInlineStyle(n, text, rawNoCode, add) {
  const lower = text.toLowerCase();
  for (const [word, instead] of Object.entries(PLAIN_WORDS)) {
    if (new RegExp("\\b" + word.replace(/ /g, "\\s+") + "\\b").test(lower)) add(n, "plain-words", '"' + word + '": ' + instead);
  }
  if (/\b(?:will|would|could|may|might|can|does|did|to)\s+impact\b/.test(lower) || /\b(?:impacts|impacted|impacting)\b/.test(lower)) {
    add(n, "plain-words", '"impact" as a verb: use affect or say what changes');
  }
  for (const re of LATIN) { const m = text.match(re); if (m) add(n, "latin", '"' + m[0] + '": write for example, that is, and so on, or through'); }
  if (/\s&\s/.test(text)) add(n, "ampersand", 'write "and"');
  if (/(\*\*|__)[^*_]+\1/.test(text) || /(?<![*\w])[*_][^*_\s][^*_]*[*_](?![*\w])/.test(text)) add(n, "emphasis", "no bold or italics for emphasis");
  if (/\[(?:click here|here|read more|this link|link)\](?:\([^)]*\)|\[[^\]]*\])/i.test(rawNoCode)) add(n, "link-text", "say where the link goes");
  if (/!(?:\s|$)/.test(text.replace(/!\[/g, ""))) add(n, "exclamation", "no exclamation marks");
}

export function checkText(text, { maxWords = 25 } = {}) {
  const flags = [];
  const add = (line, kind, detail) => flags.push({ line, kind, detail });
  let fence = null;
  let inFront = false;
  let inTable = false;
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
      const p = findPassive(s);
      if (p) add(n, "passive", 'maybe passive: "' + p + '"; name who did it');
    }
    para = [];
  };
  const rawLines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const hasClosedFront = rawLines[0]?.trim() === "---" && rawLines.slice(1).some((l) => l.trim() === "---" || l.trim() === "...");
  rawLines.forEach((raw, i) => {
    const n = i + 1;
    if (i === 0 && hasClosedFront) { inFront = true; return; }
    if (inFront) { if (raw.trim() === "---" || raw.trim() === "...") inFront = false; return; }
    const fenceMatch = raw.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) {
        flush(); inTable = false;
        fence = { ch: marker[0], len: marker.length };
        return;
      }
      if (marker[0] === fence.ch && marker.length >= fence.len && /^\s*(?:`{3,}|~{3,})\s*$/.test(raw)) {
        fence = null;
        return;
      }
    }
    if (fence) return;
    if (!raw.trim()) { flush(); inTable = false; return; }
    if (/^\s*\|/.test(raw)) { flush(); inTable = true; return; }
    if (raw.includes("|") && i + 1 < rawLines.length && TABLE_SEP.test(rawLines[i + 1])) { flush(); inTable = true; return; }
    if (inTable && (TABLE_SEP.test(raw) || raw.includes("|"))) { flush(); return; }
    inTable = false;
    if (/^\s*(?:>|!\[)/.test(raw)) { flush(); return; }
    const rawNoCode = raw.replace(/`[^`]*`/g, "code");
    const line = rawNoCode.replace(/\]\([^)]*\)/g, "]");
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      flush();
      const hText = heading[1];
      if (isTitleCase(hText)) add(n, "title-case-heading", "use sentence case: " + hText);
      if (/[.:]\s*$/.test(hText)) add(n, "heading-punctuation", "headings take no full stop or colon");
      checkInlineStyle(n, hText, rawNoCode.replace(/^#{1,6}\s+/, ""), add);
      return;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
    if (item) flush();
    const prose = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
    para.push({ n, prose });
    checkInlineStyle(n, prose, rawNoCode, add);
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

export function parseCliArgs(args) {
  const USAGE = "usage: plain-check.mjs <file.md> [--json] [--max-words N]";
  const opts = { file: null, json: false, maxWords: 25 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") return { help: true, usage: USAGE };
    if (a === "--json") { opts.json = true; continue; }
    if (a === "--max-words") {
      const val = args[i + 1];
      if (val === undefined || val.startsWith("--")) return { error: "--max-words requires a number\n" + USAGE };
      opts.maxWords = Number(val);
      i++;
      continue;
    }
    if (a.startsWith("--")) return { error: "unknown option: " + a + "\n" + USAGE };
    if (!opts.file) { opts.file = a; continue; }
    return { error: "unexpected argument: " + a + "\n" + USAGE };
  }
  if (!opts.file) return { error: USAGE };
  if (!Number.isInteger(opts.maxWords) || opts.maxWords < 5) return { error: "--max-words must be a whole number of at least 5" };
  return { opts };
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) { console.log(parsed.usage); process.exit(0); }
  if (parsed.error) { console.error(parsed.error); process.exit(2); }
  const { file, json, maxWords } = parsed.opts;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    console.error("cannot read " + file + ": " + (e?.code || e?.message || String(e)));
    process.exit(2);
  }
  const flags = checkText(text, { maxWords });
  if (json) console.log(JSON.stringify({ file, flags, counts: summary(flags) }, null, 2));
  else {
    for (const f of flags) console.log(file + ":" + f.line + "  " + f.kind + "  " + f.detail);
    console.log(flags.length ? flags.length + " flag(s); each is a candidate, not a verdict" : "no flags");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
