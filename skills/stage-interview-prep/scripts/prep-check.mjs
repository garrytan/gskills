#!/usr/bin/env node
// Checks a stage interview brief before it is handed over: a public figure only, a source on every claim and question,
// no people-search or data-vendor links, no private details, no allegation or gotcha angles, no media files as sources.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SOURCED = ["NOW", "FACTS", "APPEARANCES", "WORN", "FRESH", "PATTERNS"];
export const REQUIRED = [...SOURCED, "QUESTIONS", "KEEP OFF"];

// People-search sites and personal-data vendors: never a source for this brief.
export const BLOCKED_HOSTS = ["spokeo.com", "whitepages.com", "beenverified.com", "intelius.com", "peoplefinders.com", "truepeoplesearch.com", "fastpeoplesearch.com", "radaris.com", "pipl.com", "peekyou.com", "instantcheckmate.com", "truthfinder.com", "mylife.com", "zabasearch.com", "thatsthem.com", "nuwber.com", "familytreenow.com", "zoominfo.com", "rocketreach.co", "apollo.io", "lusha.com", "contactout.com", "signalhire.com", "hunter.io", "clearbit.com", "pdl.com", "peopledatalabs.com", "social-searcher.com"];

const PRIVATE = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/, "an email address"],
  [/\b(?:home address|lives (?:in|at|on)|where (?:he|she|they) (?:lives?|is staying|are staying|will be)|staying at|hotel|flight (?:number|details)|travel plans|whereabouts|license plate)\b/i, "where the person lives or is"],
  [/\b(?:his|her|their) (?:family|wife|husband|spouse|partner|children|kids|son|daughter|parents|mother|father|siblings?)\b/i, "family details"],
  [/\b(?:his|her|their) (?:health|diagnosis|illness|medical|medication|therapy)\b/i, "health details"],
  [/\b(?:his|her|their) (?:net worth|salary|income|finances|personal wealth|bank|debts?|house|home)\b/i, "personal money or home details"],
];
const DATE = /^\d{4}-\d{2}-\d{2}$|^\d{4}$/;
// A run of seven or more digits with phone separators, leaving dates such as 2030-05-04 alone.
const hasPhone = (line) => (line.match(/\+?\d[\d\s().-]{5,}\d/g) || []).some((m) => !DATE.test(m.trim()) && m.replace(/\D/g, "").length >= 7);
const ANGLES = /\b(?:alleg\w*|accus\w*|scandals?|gotcha|oppo(?:sition)?\s+(?:research|file)|oppo|dirt on|rumou?rs?|skeletons)\b/i;
const LINK = /https?:\/\/[^\s)>\]]+/g;
const MEDIA = /\.(?:mp3|mp4|m4a|m4v|wav|mov|webm|mkv|aac|flac|ogg|opus|m3u8)(?:[?#]|$)/i;

export function parse(text) {
  const head = {};
  const sections = {};
  let current = null;
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    const h = /^(GUEST|PUBLIC ROLE|EVENT):\s*(.*)$/.exec(line);
    if (h) { head[h[1]] = h[2].trim(); current = null; return; }
    const s = /^([A-Z][A-Z ]{1,20}):\s*$/.exec(line);
    if (s) { current = s[1].trim(); sections[current] = []; return; }
    if (current && line) sections[current].push({ n: i + 1, text: line, raw });
  });
  return { head, sections };
}

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
const blocked = (host) => BLOCKED_HOSTS.some((b) => host === b || host.endsWith("." + b));

export function check(text) {
  const problems = [];
  const { head, sections } = parse(text);
  if (!head.GUEST) problems.push("GUEST is missing");
  if (!head["PUBLIC ROLE"]) problems.push("PUBLIC ROLE is missing: this skill prepares on-stage conversations with people who appear in public by their own choice; stop and tell the user why if the guest is a private person");
  else if (!(head["PUBLIC ROLE"].match(LINK) || []).length) problems.push("PUBLIC ROLE has no source link: link a page that shows the guest appears in public by their own choice");
  for (const name of REQUIRED) if (!sections[name] || !sections[name].length) problems.push(name + " is missing or empty (write none if there is nothing)");
  for (const name of SOURCED) for (const l of sections[name] || []) {
    if (/^none\.?$/i.test(l.text)) continue;
    if (l.text.startsWith("-") && !(l.text.match(LINK) || []).length) problems.push("line " + l.n + ": a claim in " + name + " has no source link");
  }
  for (const l of sections.QUESTIONS || []) if (/^\d+\./.test(l.text) && !(l.text.match(LINK) || []).length) problems.push("line " + l.n + ": a question has no source link for the remark it builds on");
  text.split("\n").forEach((line, i) => {
    for (const u of line.match(LINK) || []) {
      if (blocked(hostOf(u))) problems.push("line " + (i + 1) + ": " + hostOf(u) + " is a people-search site or data vendor; use only what the guest published or said on the record");
      if (MEDIA.test(u)) problems.push("line " + (i + 1) + ": a media file is not a source here; link the transcript or the page instead");
    }
    const bare = line.replace(LINK, " ");
    if (hasPhone(bare)) problems.push("line " + (i + 1) + ": a phone number doesn't belong in the brief");
    for (const [re, what] of PRIVATE) if (re.test(bare)) problems.push("line " + (i + 1) + ": " + what + " doesn't belong in the brief");
    if (ANGLES.test(bare)) problems.push("line " + (i + 1) + ": no allegations, opposition angles or gotcha questions; ask hard questions about the guest's public work instead");
  });
  return { ok: problems.length === 0, problems };
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: prep-check.mjs <brief.txt>"); process.exit(2); }
  let text;
  try { text = readFileSync(file, "utf8"); } catch (e) { console.error("can't read " + file + ": " + e.message); process.exit(2); }
  const r = check(text);
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
