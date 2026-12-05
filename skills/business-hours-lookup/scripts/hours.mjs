#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderedHtml } from "../../../lib/browser.mjs";
import { detectBlock, fetchPage, htmlToText } from "../../../lib/fetch-page.mjs";

export const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DAY_RE = /\b(mon(day)?|tue(s(day)?)?|wed(nesday)?|thu(r(s(day)?)?)?|fri(day)?|sat(urday)?|sun(day)?|weekdays?|weekends?|daily|every day|holidays?)\b/i;
const TIME_RE = /\b(\d{1,2}(:\d{2})?\s?(a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2}|noon|midnight|closed|open 24 hours|24\/7|last (entry|admission|seating))\b/i;
const PROMO_RE = /\b(7 days a week|seven days a week|open daily|open every day|open all week|open year[- ]round|always open|book any day|available (daily|every day|7 days))\b/i;
const SHORT = { mon: "monday", tue: "tuesday", tues: "tuesday", wed: "wednesday", thu: "thursday", thur: "thursday", thurs: "thursday", fri: "friday", sat: "saturday", sun: "sunday" };

export function checkUrl(url) {
  let u;
  try { u = new URL(url); } catch { return "not a valid URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "only http and https pages can be read";
  if (u.username || u.password) return "the URL carries a login; give the page address without it";
  return null;
}

function dayOf(token) {
  const t = token.toLowerCase();
  return DAYS.find((d) => d === t) || SHORT[t] || null;
}

export function extractHours(text) {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).filter((l) => l.length <= 240);
  const hoursLines = [];
  const promoLines = [];
  const exceptionLines = [];
  const days = Object.fromEntries(DAYS.map((d) => [d, []]));
  lines.forEach((line, i) => {
    if (PROMO_RE.test(line)) promoLines.push(line);
    if (/\b(last (entry|admission|seating)|holidays?|except|closed on|seasonal|temporar(y|ily))\b/i.test(line)) exceptionLines.push(line);
    const hasDay = DAY_RE.test(line);
    const hasTime = TIME_RE.test(line) || (hasDay && TIME_RE.test(lines[i + 1] || ""));
    if (!(hasDay && hasTime)) return;
    const entry = TIME_RE.test(line) ? line : line + " " + lines[i + 1];
    hoursLines.push(entry);
    const tokens = [...line.matchAll(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)\b/gi)].map((m) => dayOf(m[1])).filter(Boolean);
    const range = line.match(/\b(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s*(?:-|–|—|to|through|thru)\s*(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i);
    let covered = tokens;
    if (range) {
      const a = DAYS.indexOf(dayOf(range[1].slice(0, 3)) || dayOf(range[1]));
      const b = DAYS.indexOf(dayOf(range[2].slice(0, 3)) || dayOf(range[2]));
      if (a >= 0 && b >= 0) covered = [...new Set([...tokens, ...(a <= b ? DAYS.slice(a, b + 1) : [...DAYS.slice(a), ...DAYS.slice(0, b + 1)])])];
    }
    if (/\bweekdays?\b/i.test(line)) covered = [...new Set([...covered, ...DAYS.slice(0, 5)])];
    if (/\bweekends?\b/i.test(line)) covered = [...new Set([...covered, "saturday", "sunday"])];
    if (/\b(daily|every day|7 days a week|seven days a week)\b/i.test(line) && TIME_RE.test(line)) covered = [...DAYS];
    for (const d of covered) if (!days[d].includes(entry)) days[d].push(entry);
  });
  const missingDays = DAYS.filter((d) => days[d].length === 0);
  return { hoursLines: [...new Set(hoursLines)], days, missingDays, promoLines: [...new Set(promoLines)], exceptionLines: [...new Set(exceptionLines)] };
}

const NEEDS_BROWSER = "the hours may be drawn by the page's scripts; ask the user before rerunning with --render, which opens the page in a headless browser that does not apply the internal-address check to the page's own requests, or say the hours could not be read live";

export async function lookupHours(url, { fetchImpl, lookup, render = renderedHtml, allowRender = false } = {}) {
  const bad = checkUrl(url);
  if (bad) return { ok: false, error: bad };
  const page = await fetchPage(url, { ...(fetchImpl ? { fetchImpl } : {}), ...(lookup ? { lookup } : {}), minTextChars: 50 });
  const scriptOnly = !page.ok && page.blocked && page.reason === "no-readable-text";
  if (!page.ok && page.blocked && !scriptOnly) return { ok: false, url, blocked: true, reason: page.reason, detail: page.detail, message: "the hours could not be read live; say so, and give the venue's phone number if you have it" };
  if (!page.ok && !scriptOnly) return { ok: false, url, error: page.error, message: "the hours could not be read live; say so, and give the venue's phone number if you have it" };
  let source = "page";
  let found = page.ok ? extractHours(page.text) : null;
  if ((scriptOnly || found.hoursLines.length === 0) && !allowRender) return { ok: false, url: page.url || url, needsBrowser: true, ...(found || {}), message: NEEDS_BROWSER };
  if (scriptOnly || found.hoursLines.length === 0) {
    const r = await render(page.url || url);
    if (r.ok) {
      const text = htmlToText(r.html || "");
      const wall = detectBlock({ status: 200, body: r.html || "", minTextChars: 50 });
      if (wall && wall.reason !== "no-readable-text") return { ok: false, url: page.url || url, blocked: true, reason: wall.reason, detail: wall.detail, message: "the hours could not be read live; say so, and give the venue's phone number if you have it" };
      source = "rendered";
      found = extractHours(text);
    } else if (scriptOnly) return { ok: false, url, error: r.error, message: "the page needs a browser and none ran; say the hours could not be read live" };
  }
  if (!found || found.hoursLines.length === 0) return { ok: false, url: page.url || url, source, unconfirmed: true, ...(found || {}), message: "no opening hours were found on this page; try the operator's hours or booking page, or say the hours could not be confirmed" };
  return { ok: true, url: page.url || url, source, ...found };
}

async function main(argv) {
  const url = argv.find((a) => !a.startsWith("--"));
  if (!url) {
    process.stderr.write("usage: hours.mjs <the venue's own page or booking page URL> [--render]\n");
    return 2;
  }
  const r = await lookupHours(url, { allowRender: argv.includes("--render") });
  process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  return r.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => (process.exitCode = c));
