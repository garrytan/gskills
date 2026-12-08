#!/usr/bin/env node
// Checks a stage interview brief before it is handed over: a public figure only, a source on every claim and question,
// no people-search or data-vendor links, no private details, no allegation or gotcha angles, no media files as sources.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SOURCED = ["NOW", "FACTS", "APPEARANCES", "WORN", "FRESH", "PATTERNS"];
export const REQUIRED = [...SOURCED, "QUESTIONS", "KEEP OFF"];
export const QUICK_REQUIRED = ["FRESH", "QUESTIONS", "KEEP OFF"];
export const QUICK_SOURCED = ["FRESH"];

// People-search sites and personal-data vendors: never a source for this brief.
export const BLOCKED_HOSTS = ["spokeo.com", "whitepages.com", "beenverified.com", "intelius.com", "peoplefinders.com", "truepeoplesearch.com", "fastpeoplesearch.com", "radaris.com", "pipl.com", "peekyou.com", "instantcheckmate.com", "truthfinder.com", "mylife.com", "zabasearch.com", "thatsthem.com", "nuwber.com", "familytreenow.com", "zoominfo.com", "rocketreach.co", "apollo.io", "lusha.com", "contactout.com", "signalhire.com", "hunter.io", "clearbit.com", "pdl.com", "peopledatalabs.com", "social-searcher.com"];

const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/;

const POSS = "(?:his|her|their|[A-Z][a-z]+['\u2019]s)";
const PRIVATE = [
  [/\b(?:(?:he|she|they|guest)\s+)?lives (?:in|at) (?:[A-Z][a-z]+|\d|(?:a |an |the )?(?:house|home|apartment|apt|condo|villa|mansion|ranch|flat|townhouse|cottage|loft|penthouse|cabin|suburb|neighborhood|hills|city|town|village)\b)/, "where the person lives or is"],
  [/\b(?:home address|lives at (?:a |an |the )?\d|where (?:he|she|they) (?:lives?|is staying|are staying)|staying at (?:the |a |an )?[\w\s-]{0,30}hotel|hotel (?:room|booking|reservation)|flight (?:number|details)|travel plans|whereabouts|license plate)\b/i, "where the person lives or is"],
  [new RegExp("\\b" + POSS + " (?:family(?!\\s+of\\b)|wife|husband|spouse|life partner|domestic partner|romantic partner|children|kids|son|daughter|parents|mother|father|siblings?)\\b", "i"), "family details"],
  [new RegExp("\\b" + POSS + " (?:health(?!\\s+(?:startup|company|tech|care|system|sector|industry|market|product|records?|platform|venture|clinic))|diagnosis|illness|medical(?!\\s+(?:device|imaging|model|ai|software|tech|startup|company|product|records?|platform|research|system|school))|medication|therapy(?!\\s+(?:platform|startup|company|product|software|app)))\\b", "i"), "health details"],
  [new RegExp("\\b" + POSS + " (?:net worth|salary|personal income|income(?!\\s+(?:statement|tax|growth|tier|bracket))|personal finances|personal wealth|bank account|personal bank|personal debt|debts?(?!\\s+(?:facility|financing|round|market|offering|instrument))|personal house|home address)\\b", "i"), "personal money or home details"],
];

function hasPhone(line) {
  const cleaned = String(line)
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, " ")
    .replace(/\b(?:19|20)\d{2}\s*[-\u2013\u2014]\s*(?:19|20)\d{2}\b/g, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ")
    .replace(/\bv\d+(?:\.\d+){2,}\b/gi, " ")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, " ");
  return (cleaned.match(/(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{3})[\s-]\d{3,4}(?:[\s-]\d{3,4})+|\+\d{1,3}\.\d{3}\.\d{3,4}(?:\.\d{3,4})+/g) || [])
    .some((m) => { const d = m.replace(/\D/g, "").length; return d >= 7 && d <= 15; });
}

const ANGLES = /\b(?:alleg(?:e[ds]?|ing|ations?)|accus(?:e[ds]?|ing|ations?)|scandals?|gotcha(?!\s+benchmarks?)|oppo(?:sition)?\s+(?:research|file|book|dump)|dirt on|rumou?rs?|skeletons)\b/i;
const LINK = /https?:\/\/[^\s)>\]]+/g;
const MEDIA = /\.(?:mp3|mp4|m4a|m4v|wav|mov|webm|mkv|aac|flac|ogg|opus|m3u8)(?:[?#]|$)/i;
const NONE_LINE = /^(?:-\s*)?none\.?$/i;

export function parse(text) {
  const head = {};
  const guests = [];
  const publicRoles = [];
  const sections = {};
  const lineSection = [];
  let current = null;
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim().replace(/^#{1,4}\s+/, "");
    const h = /^(GUEST|PUBLIC ROLE|EVENT):\s*(.*)$/.exec(line);
    if (h) {
      head[h[1]] = h[2].trim();
      if (h[1] === "GUEST" && h[2].trim()) guests.push(h[2].trim());
      if (h[1] === "PUBLIC ROLE" && h[2].trim()) publicRoles.push(h[2].trim());
      current = null;
      lineSection[i] = h[1];
      return;
    }
    const KNOWN_SECTIONS = new Set([...REQUIRED, "DECISIONS", "CONTEXT", "BACKGROUND", "NOTES", "OPENING", "CLOSING"]);
    const s = /^([A-Z][A-Z ]{1,20}):\s*(.*)$/.exec(line);
    if (s && KNOWN_SECTIONS.has(s[1].trim())) {
      current = s[1].trim();
      if (!sections[current]) sections[current] = [];
      lineSection[i] = current;
      if (s[2].trim()) sections[current].push({ n: i + 1, text: s[2].trim(), raw });
      return;
    }
    lineSection[i] = current;
    if (current && line) sections[current].push({ n: i + 1, text: line, raw });
  });
  return { head, guests, publicRoles, sections, lineSection };
}

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
const blocked = (host) => BLOCKED_HOSTS.some((b) => host === b || host.endsWith("." + b));

export function check(text, { quick = false } = {}) {
  const problems = [];
  const { head, guests, publicRoles, sections, lineSection } = parse(text);
  if (!head.GUEST) problems.push("GUEST is missing");
  if (!head.EVENT) problems.push("EVENT is missing");
  if (!head["PUBLIC ROLE"]) problems.push("PUBLIC ROLE is missing: this skill prepares on-stage conversations with people who appear in public by their own choice; stop and tell the user why if the guest is a private person");
  else {
    for (const role of publicRoles) {
      if (!(role.match(LINK) || []).length) problems.push("PUBLIC ROLE has no source link: link a page that shows the guest appears in public by their own choice");
    }
    if (guests.length > 1 && publicRoles.length < guests.length) {
      problems.push("panel brief lists " + guests.length + " GUEST entries but only " + publicRoles.length + " PUBLIC ROLE line(s); verify public role for each guest");
    }
  }
  const req = quick ? QUICK_REQUIRED : REQUIRED;
  const sourced = quick ? QUICK_SOURCED : SOURCED;
  for (const name of req) if (!sections[name] || !sections[name].length) problems.push(name + " is missing or empty (write none if there is nothing)");
  for (const name of sourced) for (const l of sections[name] || []) {
    if (NONE_LINE.test(l.text)) continue;
    if (!(l.text.match(LINK) || []).length) problems.push("line " + l.n + ": a claim in " + name + " has no source link");
  }
  const qs = sections.QUESTIONS || [];
  const numberedQs = qs.filter((l) => /^\d+\./.test(l.text));
  if (qs.length && !numberedQs.length) problems.push("QUESTIONS must include at least one numbered question (1. ...)");
  for (const l of numberedQs) if (!(l.text.match(LINK) || []).length) problems.push("line " + l.n + ": a question has no source link for the remark it builds on");
  text.split("\n").forEach((line, i) => {
    const sec = lineSection[i];
    for (const u of line.match(LINK) || []) {
      if (blocked(hostOf(u))) problems.push("line " + (i + 1) + ": " + hostOf(u) + " is a people-search site or data vendor; use only what the guest published or said on the record");
      if (MEDIA.test(u)) problems.push("line " + (i + 1) + ": a media file is not a source here; link the transcript or the page instead");
    }
    const bare = line.replace(LINK, " ");
    if (hasPhone(bare)) problems.push("line " + (i + 1) + ": a phone number doesn't belong in the brief");
    if (EMAIL_RE.test(bare)) problems.push("line " + (i + 1) + ": an email address doesn't belong in the brief");
    if (sec !== "KEEP OFF") {
      for (const [re, what] of PRIVATE) if (re.test(bare)) problems.push("line " + (i + 1) + ": " + what + " doesn't belong in the brief");
      if (ANGLES.test(bare)) problems.push("line " + (i + 1) + ": no allegations, opposition angles or gotcha questions; ask hard questions about the guest's public work instead");
    }
  });
  return { ok: problems.length === 0, problems };
}

function main() {
  const argv = process.argv.slice(2);
  let quick = false;
  const pos = [];
  for (const a of argv) {
    if (a === "--quick") quick = true;
    else if (a.startsWith("--") || (a.startsWith("-") && a.length > 1)) { console.error("unknown option: " + a + "\nusage: prep-check.mjs <brief.txt> [--quick]"); process.exit(2); }
    else pos.push(a);
  }
  if (pos.length !== 1) { console.error("usage: prep-check.mjs <brief.txt> [--quick]"); process.exit(2); }
  let text;
  try { text = readFileSync(pos[0], "utf8"); } catch (e) { console.error("can't read " + pos[0] + ": " + e.message); process.exit(2); }
  const r = check(text, { quick });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
