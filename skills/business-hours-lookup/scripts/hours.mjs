#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

let cachedLibs = null;
async function loadLibs() {
  if (cachedLibs) return cachedLibs;
  try {
    const [browser, fetchMod] = await Promise.all([
      import("../../../lib/browser.mjs"),
      import("../../../lib/fetch-page.mjs"),
    ]);
    cachedLibs = { ...browser, ...fetchMod };
  } catch (err) {
    cachedLibs = { loadError: err };
  }
  return cachedLibs;
}

export const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DAY_WORD = "mon(?:days?)?\\.?|tue(?:s(?:days?)?)?\\.?|wed(?:nesdays?)?\\.?|thu(?:r(?:s(?:days?)?)?)?\\.?|fri(?:days?)?\\.?|sat(?:urdays?)?\\.?|sun(?:days?)?\\.?";
const DAY_RE = new RegExp("\\b(" + DAY_WORD + "|weekdays?|weekends?|daily|every day|7 days a week|seven days a week|holidays?)(?=\\b|\\.|\\s|:|-|–|—|,|$)", "i");
const DAY_TOKEN_RE = new RegExp("\\b(" + DAY_WORD + ")(?=\\b|\\.|\\s|:|-|–|—|,|$)", "gi");
const DAY_RANGE_RE = new RegExp("\\b(" + DAY_WORD + ")\\s*(?:-|–|—|to|through|thru)\\s*(" + DAY_WORD + ")", "i");
const EXPLICIT_TIME_INTERVAL_RE = /\b(?:\d{1,2}[:.]\d{2}(?:\s?(?:a\.?m\.?|p\.?m\.?))?|\d{1,2}\s?(?:a\.?m\.?|p\.?m\.?)|noon|midnight)\s*(?:-|–|—|to|through|thru)\s*(?:\d{1,2}[:.]\d{2}(?:\s?(?:a\.?m\.?|p\.?m\.?))?|\d{1,2}\s?(?:a\.?m\.?|p\.?m\.?)|noon|midnight)\b|\b(?:closed|open 24 hours|24\/7)\b/i;
const BARE_HOURS_LINE_RE = new RegExp(
  "^(?:open\\s+)?(?:" + DAY_WORD + "|weekdays?|weekends?|daily|every day|7 days a week|seven days a week)(?:\\s*(?:-|–|—|to|through|thru|&|and|,)\\s*(?:" + DAY_WORD + "))*\\s*[:,-]?\\s*(?:[01]?\\d|2[0-4])\\s*(?:-|–|—|to)\\s*(?:[01]?\\d|2[0-4])(?:\\b|$)",
  "i"
);
const NON_HOUR_RANGE_CTX = /\b(?:ages?|grades?|rooms?|floors?|levels?|steps?|sizes?|parts?|chapters?|pages?|months?|years?|days?|no\.?|usd|eur|gbp)\s*\d|\$\s*\d/i;
const DATED_EXCEPTION_RE = /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}(?:\s*[-–—]\s*\d{1,2})?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?)\b/i;
const LAST_ADMISSION_RE = /\blast\s+(?:entry|admission|seating)\b/i;
const PROMO_RE = /\b(7 days a week|seven days a week|open daily|open every day|open all week|open year[- ]round|always open|book any day|available (daily|every day|7 days))\b/i;
const BARE_DAILY_RE = /^(?:open\s+)?(?:daily|every day|7 days a week|seven days a week)\s*:?$/i;
const EXCEPTION_RE = new RegExp("\\b(last (entry|admission|seating)|holidays?|except|closed\\s+(?:on\\s+)?(?:" + DAY_WORD + "|holidays?)|seasonal|temporar(y|ily))\\b", "i");
const SHORT = { mon: "monday", tue: "tuesday", tues: "tuesday", wed: "wednesday", thu: "thursday", thur: "thursday", thurs: "thursday", fri: "friday", sat: "saturday", sun: "sunday" };

export function checkUrl(url) {
  let u;
  try { u = new URL(url); } catch { return "not a valid URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "only http and https pages can be read";
  if (u.username || u.password) return "the URL carries a login; give the page address without it";
  return null;
}

export function sanitizeCitationUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

function dayOf(token) {
  const clean = String(token || "").toLowerCase().replace(/\.$/, "");
  const singular = clean.replace(/s$/, "");
  return DAYS.find((d) => d === singular || d === clean) || SHORT[clean] || SHORT[singular] || null;
}

function hasValidHoursInterval(entry) {
  if (EXPLICIT_TIME_INTERVAL_RE.test(entry)) return true;
  if (NON_HOUR_RANGE_CTX.test(entry)) return false;
  return BARE_HOURS_LINE_RE.test(entry);
}

function isFalseDayContext(line) {
  if (/\bthe\s+sun(?:\s+room|\s+deck|\s+patio|\s+lounge)?\b/i.test(line)) return true;
  if (/\b(?:they|we|you|to|will|can)\s+wed\b/i.test(line)) return true;
  return false;
}

function splitLongLine(line) {
  if (line.length <= 240) return [line];
  // Split collapsed HTML tables/dl schedules before weekday starts when a single line exceeds 240 chars.
  const parts = line
    .split(new RegExp("(?=\\b(?:" + DAY_WORD + "|weekdays?|weekends?|daily|every day)\\s*[:,-])", "i"))
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts.filter((p) => p.length <= 240) : [];
}

export function extractHours(text) {
  const rawLines = String(text || "").split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const lines = [];
  let droppedLongLines = 0;
  for (const l of rawLines) {
    if (l.length <= 240) {
      lines.push(l);
    } else {
      const split = splitLongLine(l);
      if (split.length) lines.push(...split);
      else droppedLongLines++;
    }
  }
  const hoursLines = [];
  const promoLines = [];
  const exceptionLines = [];
  const days = Object.fromEntries(DAYS.map((d) => [d, []]));
  const deferredDaily = [];

  lines.forEach((line, i) => {
    if (PROMO_RE.test(line)) promoLines.push(line);
    if (EXCEPTION_RE.test(line)) exceptionLines.push(line);
    if (DATED_EXCEPTION_RE.test(line)) {
      if (!exceptionLines.includes(line)) exceptionLines.push(line);
      return;
    }
    if (isFalseDayContext(line)) return;
    const hasDay = DAY_RE.test(line);
    const nextLine = lines[i + 1] || "";
    const lineHasInterval = hasValidHoursInterval(line);
    const canJoinNext = !lineHasInterval && hasDay && Boolean(nextLine) && !DAY_RE.test(nextLine) && !DATED_EXCEPTION_RE.test(nextLine) && hasValidHoursInterval(line + " " + nextLine) && (!PROMO_RE.test(line) || BARE_DAILY_RE.test(line));
    if (!(hasDay && (lineHasInterval || canJoinNext))) return;
    const entry = lineHasInterval ? line : line + " " + nextLine;
    // Keep pure last-entry/admission notices in exceptionLines without treating them as opening hours.
    const withoutLast = entry.replace(/last\s+(?:entry|admission|seating)[^,.;]*/gi, "").trim();
    if (LAST_ADMISSION_RE.test(entry) && !hasValidHoursInterval(withoutLast)) {
      if (!exceptionLines.includes(entry)) exceptionLines.push(entry);
      return;
    }
    if (!hasValidHoursInterval(entry)) return;
    hoursLines.push(entry);
    const tokens = [...line.matchAll(DAY_TOKEN_RE)].map((m) => dayOf(m[1])).filter(Boolean);
    const range = line.match(DAY_RANGE_RE);
    let covered = [...tokens];
    if (range) {
      const a = DAYS.indexOf(dayOf(range[1]));
      const b = DAYS.indexOf(dayOf(range[2]));
      if (a >= 0 && b >= 0) covered = [...new Set([...covered, ...(a <= b ? DAYS.slice(a, b + 1) : [...DAYS.slice(a), ...DAYS.slice(0, b + 1)])])];
    }
    if (/\bweekdays?\b/i.test(line)) covered = [...new Set([...covered, ...DAYS.slice(0, 5)])];
    if (/\bweekends?\b/i.test(line)) covered = [...new Set([...covered, "saturday", "sunday"])];
    const isDaily = /\b(daily|every day|7 days a week|seven days a week)\b/i.test(line);
    if (isDaily) {
      const excluded = new Set();
      for (const m of entry.matchAll(/\b(?:except(?:\s+on)?|excluding|excl\.?|closed(?:\s+on)?|off(?:\s+on)?)\s+([^.;()]+)/gi)) {
        const clause = m[1];
        for (const dm of clause.matchAll(DAY_TOKEN_RE)) {
          const dayName = dayOf(dm[1]);
          if (dayName) excluded.add(dayName);
        }
        const exRange = clause.match(DAY_RANGE_RE);
        if (exRange) {
          const a = DAYS.indexOf(dayOf(exRange[1]));
          const b = DAYS.indexOf(dayOf(exRange[2]));
          if (a >= 0 && b >= 0) {
            const span = a <= b ? DAYS.slice(a, b + 1) : [...DAYS.slice(a), ...DAYS.slice(0, b + 1)];
            for (const d of span) excluded.add(d);
          }
        }
        if (/\bweekdays?\b/i.test(clause)) for (const d of DAYS.slice(0, 5)) excluded.add(d);
        if (/\bweekends?\b/i.test(clause)) { excluded.add("saturday"); excluded.add("sunday"); }
      }
      // Any daily phrase carrying a real opening interval is deferred so explicit per-day overrides and inline exclusions win.
      deferredDaily.push({ entry, excluded });
      return;
    }
    for (const d of covered) if (!days[d].includes(entry)) days[d].push(entry);
  });

  const explicitDays = new Set(DAYS.filter((d) => days[d].length > 0));
  for (const { entry, excluded } of deferredDaily) {
    for (const d of DAYS) {
      if (!explicitDays.has(d) && !excluded.has(d) && !days[d].includes(entry)) days[d].push(entry);
    }
  }

  return {
    hoursLines,
    days,
    missingDays: DAYS.filter((d) => days[d].length === 0),
    exceptionLines,
    promoLines,
    ...(droppedLongLines > 0 ? { droppedLongLines } : {}),
  };
}

const NEEDS_BROWSER = "no weekly opening hours were confirmed in the static page; if the page renders hours in JavaScript, ask the user before rerunning with --render (which launches a headless browser that executes the site's JavaScript and can load third-party scripts)";

function hasMappedWeekday(found) {
  return Boolean(found && found.hoursLines.length > 0 && found.missingDays.length < DAYS.length);
}

function sameSite(a, b) {
  try {
    const ha = new URL(a).hostname.toLowerCase().replace(/^www\./, "");
    const hb = new URL(b).hostname.toLowerCase().replace(/^www\./, "");
    return ha === hb || ha.endsWith("." + hb) || hb.endsWith("." + ha);
  } catch {
    return false;
  }
}

export async function lookupHours(url, { fetchImpl, lookup, render = null, allowRender = false, noSandbox = false, dumpText = false } = {}) {
  const bad = checkUrl(url);
  if (bad) return { ok: false, error: bad };
  const libs = await loadLibs();
  if (libs.loadError) {
    return { ok: false, error: "hours.mjs requires the gskills install tree (lib/fetch-page.mjs and lib/browser.mjs were not found next to this copy)" };
  }
  const { renderedHtml, detectBlock, fetchPage, htmlToText } = libs;
  const doRender = render || renderedHtml;
  const page = await fetchPage(url, { ...(fetchImpl ? { fetchImpl } : {}), ...(lookup ? { lookup } : {}), minTextChars: 1 });
  const scriptOnly = !page.ok && page.blocked && page.reason === "no-readable-text";
  if (!page.ok && page.blocked && !scriptOnly) return { ok: false, url: sanitizeCitationUrl(url), blocked: true, reason: page.reason, detail: page.detail, message: "the hours could not be read live; say so, and give the venue's phone number if you have it" };
  if (!page.ok && !scriptOnly) {
    return {
      ok: false,
      url: sanitizeCitationUrl(url),
      error: page.error,
      ...(page.redirectTo ? { redirectTo: sanitizeCitationUrl(page.redirectTo) } : {}),
      message: "the hours could not be read live; say so, and give the venue's phone number if you have it",
    };
  }
  let source = "page";
  let finalUrl = page.url || url;
  let found = page.ok ? extractHours(page.text) : null;
  let renderedText = null;
  let renderedUrlUnverified = false;
  let blockedRequests;
  if (!allowRender && page.ok && !hasMappedWeekday(found) && (found.exceptionLines.length > 0 || found.hoursLines.length > 0)) {
    return {
      ok: false,
      url: sanitizeCitationUrl(finalUrl),
      source,
      unconfirmed: true,
      ...found,
      ...(dumpText ? { pageText: String(page.text || "").slice(0, 4000) } : {}),
      message: "only exception, dated, or unmapped notices were found on this page, with no confirmed weekly opening hours; check the operator's hours or booking page directly, or say the hours could not be confirmed",
    };
  }
  if ((scriptOnly || !hasMappedWeekday(found)) && !allowRender) {
    return {
      ok: false,
      url: sanitizeCitationUrl(finalUrl),
      needsBrowser: true,
      ...(found || {}),
      ...(dumpText && page.ok ? { pageText: String(page.text || "").slice(0, 4000) } : {}),
      message: NEEDS_BROWSER,
    };
  }
  if (scriptOnly || !hasMappedWeekday(found)) {
    const r = await doRender(finalUrl, noSandbox ? { noSandbox: true } : {});
    if (r.ok) {
      if (Array.isArray(r.blockedRequests) && r.blockedRequests.length) blockedRequests = r.blockedRequests;
      if (r.url && !sameSite(finalUrl, r.url)) {
        return {
          ok: false,
          url: sanitizeCitationUrl(finalUrl),
          redirectTo: sanitizeCitationUrl(r.url),
          ...(blockedRequests ? { blockedRequests } : {}),
          message: "the rendered page redirected to another site; confirm the destination domain before fetching it",
        };
      }
      if (r.url) finalUrl = r.url;
      else renderedUrlUnverified = true;
      renderedText = htmlToText(r.html || "");
      const wall = detectBlock({ status: 200, body: r.html || "", minTextChars: 50 });
      if (wall && wall.reason !== "no-readable-text") {
        return { ok: false, url: sanitizeCitationUrl(finalUrl), blocked: true, reason: wall.reason, detail: wall.detail, ...(blockedRequests ? { blockedRequests } : {}), message: "the hours could not be read live; say so, and give the venue's phone number if you have it" };
      }
      source = "rendered";
      found = extractHours(renderedText);
    } else {
      return {
        ok: false,
        url: sanitizeCitationUrl(finalUrl),
        ...(r.blocked ? { blocked: true, reason: r.reason } : {}),
        ...(r.missing ? { missing: r.missing } : {}),
        ...(r.blockedRequests ? { blockedRequests: r.blockedRequests } : {}),
        error: r.error,
        message: "the page needs a browser render and it failed; say the hours could not be read live",
      };
    }
  }
  if (!hasMappedWeekday(found)) {
    return {
      ok: false,
      url: sanitizeCitationUrl(finalUrl),
      source,
      unconfirmed: true,
      ...(blockedRequests ? { blockedRequests } : {}),
      ...(found || {}),
      ...(dumpText ? { pageText: String(renderedText ?? page.text ?? "").slice(0, 4000) } : {}),
      message: "no weekly opening hours were confirmed on this page; check the operator's hours or booking page directly, or say the hours could not be confirmed",
    };
  }
  return {
    ok: true,
    url: sanitizeCitationUrl(finalUrl),
    source,
    scheduleComplete: found.missingDays.length === 0,
    ...(renderedUrlUnverified ? { rendered_url_unverified: true } : {}),
    ...(blockedRequests ? { blockedRequests } : {}),
    ...found,
    ...(dumpText && source === "rendered" ? { pageText: String(renderedText || "").slice(0, 4000) } : {}),
  };
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let url = null;
  let allowRender = false;
  let noSandbox = false;
  let dumpText = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      process.stdout.write("usage: hours.mjs <the venue's own page or booking page URL> [--render] [--no-sandbox] [--dump-text]\n");
      return 0;
    } else if (a === "--render") allowRender = true;
    else if (a === "--no-sandbox") noSandbox = true;
    else if (a === "--dump-text") dumpText = true;
    else if (a.startsWith("-")) {
      process.stderr.write("unknown option: " + a + "\nusage: hours.mjs <URL> [--render] [--no-sandbox] [--dump-text]\n");
      return 2;
    } else if (!url) url = a;
    else {
      process.stderr.write("unexpected argument: " + a + "\nusage: hours.mjs <URL> [--render] [--no-sandbox] [--dump-text]\n");
      return 2;
    }
  }
  if (!url) {
    process.stderr.write("usage: hours.mjs <the venue's own page or booking page URL> [--render] [--no-sandbox] [--dump-text]\n");
    return 2;
  }
  const r = await lookupHours(url, { ...deps, allowRender, noSandbox, dumpText });
  process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  return r.ok ? 0 : 1;
}

if (isMain()) main(process.argv.slice(2)).then((c) => (process.exitCode = c));
