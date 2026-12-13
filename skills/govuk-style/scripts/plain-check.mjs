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

const CHECKS = ["cliche", "filler", "hedge", "cadence"];
const RULES = [...CHECKS, "long-sentence", "passive", "plain-words", "latin", "ampersand", "emphasis",
  "link-text", "exclamation", "title-case-heading", "heading-punctuation"];
const CLICHES = [
  "a cut above", "a force to be reckoned with", "game changer", "game changing", "a quantum leap", "a win win",
  "ahead of the curve", "all hands on deck", "at the end of the day", "at the forefront of", "back to square one",
  "best in class", "best of both worlds", "blazing a trail", "break new ground", "bring to the table",
  "change the game", "cutting edge", "down the road", "first of its kind", "from the ground up",
  "go the extra mile", "hit the ground running", "in a league of its own", "in the blink of an eye", "in the pipeline",
  "leave no stone unturned", "light years ahead", "low hanging fruit", "move the needle", "next level",
  "on the same page", "one stop shop", "out of the box", "paradigm shift", "push the envelope",
  "raise the bar", "reinvent the wheel", "second to none", "set the gold standard", "stand head and shoulders above",
  "state of the art", "take center stage", "take centre stage", "the sky is the limit", "think outside the box",
  "tip of the iceberg", "turn the tide", "under one roof", "when all is said and done", "world class",
];
const CLICHE = new RegExp("\\b(?:" + CLICHES.join("|").replaceAll(" ", "[\\s-]+") + ")\\b", "gi");
const FILLER = /^(?:as you may know|for what it's worth|it goes without saying(?: that)?|it is important to note that|let me start by saying|needless to say|the fact of the matter is|to be perfectly honest)\b/i;
const QUALIFIER = "(?:may|might|could|perhaps|possibly|potentially|probably|arguably|seems? to)";
const HEDGE = new RegExp(`\\b${QUALIFIER},?\\s+${QUALIFIER}\\b`, "i");

function checkPhrases(text, checks, lineAt, add) {
  if (checks.includes("cliche")) {
    for (const m of text.matchAll(CLICHE)) add(lineAt(m.index), "cliche", `"${m[0]}": give a specific example instead`);
  }
  if (checks.includes("filler")) {
    const m = text.match(FILLER);
    if (m) add(lineAt(0), "filler", `"${m[0]}": try starting with the point`);
  }
  if (checks.includes("hedge")) {
    const m = text.match(HEDGE);
    if (m) add(lineAt(m.index), "hedge", `"${m[0]}": is one qualifier enough?`);
  }
}

export function checkText(text, { maxWords = 25, checks = [], disable = [], cadenceWindow = 3, cadenceSpread = 1 } = {}) {
  const flags = [];
  const add = (line, kind, detail) => {
    if (!disable.includes(kind)) flags.push({ line, kind, detail });
  };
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
    const lengths = [];
    let from = 0;
    for (const s of sentences(joined)) {
      const pos = joined.indexOf(s, from);
      from = pos + s.length;
      const n = lineAt(pos);
      const words = s.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
      if (words > maxWords) add(n, "long-sentence", words + " words: " + s.slice(0, 80) + (s.length > 80 ? "..." : ""));
      const p = findPassive(s);
      if (p) add(n, "passive", 'maybe passive: "' + p + '"; name who did it');
      if (checks.length) checkPhrases(s, checks, (offset) => lineAt(pos + offset), add);
      if (checks.includes("cadence")) {
        lengths.push(words);
        if (lengths.length < cadenceWindow) continue;
        if (Math.max(...lengths) - Math.min(...lengths) <= cadenceSpread) {
          add(n, "cadence", `similar sentence lengths (${lengths.join(", ")} words): check the rhythm`);
          lengths.length = 0;
        } else lengths.shift();
      }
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
      if (checks.length) checkPhrases(hText, checks, () => n, add);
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
  const EXTRA = "\n  [--strict | --checks=cliche,filler,hedge,cadence | --checks=all] [--disable <rule-id>] [--config <json>]";
  const opts = { file: null, json: false, maxWords: 25 };
  let selected;
  let config;
  const disabled = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") return { help: true, usage: USAGE + (selected ? EXTRA : "") };
    if (a === "--json") { opts.json = true; continue; }
    if (a === "--strict" || a.startsWith("--checks=")) {
      if (selected) return { error: "choose --strict or --checks once" };
      selected = a === "--strict" || a === "--checks=all" ? CHECKS : a.slice(9).split(",");
      continue;
    }
    if (a === "--disable" || a === "--config") {
      const value = args[++i];
      if (!value || value.startsWith("-")) return { error: a + " requires a value" };
      if (a === "--disable") disabled.push(value);
      else {
        if (config) return { error: "choose --config once" };
        try {
          config = JSON.parse(value.trimStart().startsWith("{") ? value : readFileSync(value, "utf8"));
        } catch {
          return { error: "--config requires a JSON object or a readable JSON file" };
        }
        if (!config || typeof config !== "object" || Array.isArray(config) ||
            Object.keys(config).some((k) => !["checks", "disable", "cadenceWindow", "cadenceSpread"].includes(k))) {
          return { error: "--config accepts only checks, disable, cadenceWindow and cadenceSpread" };
        }
      }
      continue;
    }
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
  if (selected || config || disabled.length) {
    const { checks = [], disable = [], cadenceWindow = 3, cadenceSpread = 1 } = config || {};
    if (![checks, selected || []].every((list) => Array.isArray(list) && list.every((c) => CHECKS.includes(c)))) {
      return { error: "unknown check: choose " + CHECKS.join(", ") };
    }
    if (!Array.isArray(disable) || ![...disable, ...disabled].every((id) => RULES.includes(id))) {
      return { error: "--disable requires a known rule ID: " + RULES.join(", ") };
    }
    if (!Number.isInteger(cadenceWindow) || cadenceWindow < 2 || cadenceWindow > 100 ||
        !Number.isSafeInteger(cadenceSpread) || cadenceSpread < 0) {
      return { error: "cadenceWindow must be an integer from 2 to 100 and cadenceSpread a nonnegative integer" };
    }
    opts.disable = [...new Set([...disable, ...disabled])];
    opts.checks = CHECKS.filter((c) => (selected || checks).includes(c) && !opts.disable.includes(c));
    Object.assign(opts, { cadenceWindow, cadenceSpread });
  }
  return { opts };
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) { console.log(parsed.usage); process.exit(0); }
  if (parsed.error) { console.error(parsed.error); process.exit(2); }
  const { file, json, ...options } = parsed.opts;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    console.error("cannot read " + file + ": " + (e?.code || e?.message || String(e)));
    process.exit(2);
  }
  const flags = checkText(text, options);
  if (json) console.log(JSON.stringify({ file, flags, counts: summary(flags), effective_config: options.checks ? options : undefined }, null, 2));
  else {
    for (const f of flags) console.log(file + ":" + f.line + "  " + f.kind + "  " + f.detail);
    console.log(flags.length ? flags.length + " flag(s); each is a candidate, not a verdict" : "no flags");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
