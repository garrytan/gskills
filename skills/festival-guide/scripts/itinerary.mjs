#!/usr/bin/env node
// Checks a festival itinerary: no pairwise overlaps, transfer time between venues, attendance windows,
// no duplicate screenings, valid calendar ISO timestamps, valid HTTP(S) review URLs, and 100-point score.
import { readFileSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";

export const STATES = ["REVIEWED", "ADVANCE BUZZ", "NO CREDIBLE COVERAGE FOUND", "IDENTITY UNRESOLVED", "NOT CHECKED (offline)"];
export const WEIGHTS = { taste: 35, reviews: 20, makers: 15, cast: 10, festival: 10, schedule: 10 };

const HAS_OFFSET = /(?:[zZ]|[+-]\d\d:?\d\d)$/;
const ISO_PARTS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:([zZ])|([+-])(\d{2}):?(\d{2}))?$/;
const norm = (s) => String(s ?? "").trim().toLowerCase();

function daysInMonth(year, month) {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] || 0;
}

export function isHttpUrl(u) {
  if (typeof u !== "string" || !u || /\s/.test(u)) return false;
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return false;
    const ipVer = isIP(h);
    if (ipVer === 4) {
      if (/^(?:127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return false;
      return true;
    }
    if (ipVer === 6) {
      if (/^(?:::1?$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|::ffff:)/i.test(h)) return false;
      return true;
    }
    if (!h.includes(".")) return false;
    return true;
  } catch {
    return false;
  }
}

export function parseMinutes(t) {
  if (typeof t !== "string") return NaN;
  const s = t.trim();
  const m = ISO_PARTS.exec(s);
  if (!m) return NaN;
  const [, yr, mo, dy, hr, mn, sc, z, sign, oh, om] = m;
  const y = Number(yr), mon = Number(mo), d = Number(dy), h = Number(hr), min = Number(mn), sec = sc ? Number(sc) : 0;
  if (mon < 1 || mon > 12 || d < 1 || d > daysInMonth(y, mon) || h > 23 || min > 59 || sec > 59) return NaN;
  if (sign && (Number(oh) > 23 || Number(om) > 59)) return NaN;
  const ms = Date.parse(z || sign ? s : s + "Z");
  return Number.isFinite(ms) ? ms / 60000 : NaN;
}

export function score(scores, { state, defaultSchedule = false } = {}) {
  if (!scores || typeof scores !== "object" || Array.isArray(scores)) throw new Error("scores must be an object with keys: " + Object.keys(WEIGHTS).join(", "));
  for (const k of Object.keys(scores)) {
    if (!(k in WEIGHTS)) throw new Error("unknown score key " + JSON.stringify(k) + "; allowed keys are " + Object.keys(WEIGHTS).join(", "));
  }
  if (state !== undefined) {
    if (state === "REVIEWED" && scores.reviews === undefined) {
      throw new Error("REVIEWED film must include an explicit scores.reviews value (0..1)");
    }
    if (state !== "REVIEWED" && scores.reviews !== undefined && scores.reviews !== 0.5) {
      throw new Error("unreviewed state (" + state + ") must use neutral scores.reviews = 0.5 (or omit reviews)");
    }
  }
  const missing = [];
  let total = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) {
    if (scores[k] === undefined) {
      if (k === "reviews" || (k === "schedule" && defaultSchedule)) { total += 0.5 * w; continue; }
      missing.push(k);
      continue;
    }
    const v = scores[k];
    if (!(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1)) {
      throw new Error("score " + k + " must be between 0 and 1, got " + JSON.stringify(scores[k]));
    }
    total += v * w;
  }
  if (missing.length) throw new Error("missing required score parts: " + missing.join(", "));
  return Math.round(total * 10) / 10;
}

function validateReviews(obj, label, problems) {
  if (obj.reviews !== undefined && !Array.isArray(obj.reviews)) {
    problems.push(label + ": reviews must be an array of HTTP(S) URLs");
    return;
  }
  const list = Array.isArray(obj.reviews) ? obj.reviews : [];
  for (const u of list) {
    if (!isHttpUrl(u)) problems.push(label + ": invalid review URL " + JSON.stringify(u));
  }
  if (obj.state === "REVIEWED" && !list.some(isHttpUrl)) {
    problems.push(label + ": REVIEWED needs at least one review link");
  }
}

export function rank(plan) {
  let list = null;
  if (Array.isArray(plan)) list = plan;
  else if (plan && typeof plan === "object") {
    list = Array.isArray(plan.picks) ? plan.picks : Array.isArray(plan.films) ? plan.films : Array.isArray(plan.candidates) ? plan.candidates : null;
  } else {
    return { ok: false, problems: ["plan must be a JSON array or object with picks, films, or candidates"], ranked: [] };
  }
  if (!list || !list.length) return { ok: false, problems: ["picks (or films/candidates) must be a non-empty array"], ranked: [] };
  const problems = [];
  const ranked = [];
  list.forEach((p, i) => {
    const obj = p && typeof p === "object" ? p : {};
    const label = (typeof obj.title === "string" && obj.title.trim()) ? obj.title.trim() : ("film #" + (i + 1));
    if (typeof obj.title !== "string" || !obj.title.trim()) problems.push(label + ": title is required");
    if (!STATES.includes(obj.state)) problems.push(label + ": state must be one of " + STATES.join(", "));
    validateReviews(obj, label, problems);
    let sc = null;
    try { sc = score(obj.scores, { state: STATES.includes(obj.state) ? obj.state : undefined, defaultSchedule: true }); } catch (e) { problems.push(label + ": " + e.message); }
    ranked.push({ title: obj.title, state: obj.state, score: sc });
  });
  ranked.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || String(a.title || "").localeCompare(String(b.title || "")));
  return { ok: problems.length === 0, problems, ranked };
}

export function check(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    return { ok: false, problems: ["plan must be a JSON object with a picks array"], itinerary: [] };
  }
  const sameVenue = plan.buffers?.same_venue ?? 15;
  const otherVenue = plan.buffers?.other_venue ?? 40;
  const problems = [];
  if (!(typeof sameVenue === "number" && Number.isFinite(sameVenue) && sameVenue >= 0)) problems.push("buffers.same_venue must be a finite non-negative number");
  if (!(typeof otherVenue === "number" && Number.isFinite(otherVenue) && otherVenue >= 0)) problems.push("buffers.other_venue must be a finite non-negative number");
  if (plan.allow_repeat !== undefined && typeof plan.allow_repeat !== "boolean") {
    problems.push("top-level allow_repeat must be a boolean");
  }
  if (!Array.isArray(plan.picks) || !plan.picks.length) {
    problems.push("picks must be a non-empty array");
    return { ok: false, problems, itinerary: [] };
  }

  let sawOffset = false, sawNaive = false;
  const trackTz = (s) => { if (HAS_OFFSET.test(s)) sawOffset = true; else sawNaive = true; };

  let arrMin = null, depMin = null;
  if (plan.arrival !== undefined) {
    arrMin = parseMinutes(plan.arrival);
    if (!Number.isFinite(arrMin)) problems.push("arrival must be a valid ISO-8601 timestamp");
    else trackTz(String(plan.arrival).trim());
  }
  if (plan.departure !== undefined) {
    depMin = parseMinutes(plan.departure);
    if (!Number.isFinite(depMin)) problems.push("departure must be a valid ISO-8601 timestamp");
    else trackTz(String(plan.departure).trim());
  }
  if (Number.isFinite(arrMin) && Number.isFinite(depMin) && !(depMin > arrMin)) {
    problems.push("departure must come after arrival");
  }

  const windows = [];
  if (plan.availability !== undefined) {
    if (!Array.isArray(plan.availability) || !plan.availability.length) {
      problems.push("availability must be a non-empty array of { start, end } windows");
    } else {
      plan.availability.forEach((w, idx) => {
        const ws = parseMinutes(w?.start), we = parseMinutes(w?.end);
        if (!Number.isFinite(ws) || !Number.isFinite(we) || !(we > ws)) {
          problems.push("availability window #" + (idx + 1) + " must have valid ISO-8601 start < end");
        } else {
          trackTz(String(w.start).trim());
          trackTz(String(w.end).trim());
          windows.push([ws, we]);
        }
      });
    }
  }

  const picks = plan.picks.map((p, i) => {
    const obj = p && typeof p === "object" ? p : {};
    const label = (typeof obj.title === "string" && obj.title.trim()) ? obj.title.trim() : ("pick #" + (i + 1));
    const sStr = typeof obj.start === "string" ? obj.start.trim() : "";
    const eStr = typeof obj.end === "string" ? obj.end.trim() : "";
    const from = parseMinutes(sStr), to = parseMinutes(eStr);
    if (Number.isFinite(from)) trackTz(sStr);
    if (Number.isFinite(to)) trackTz(eStr);
    return { ...obj, _label: label, n: i + 1, from, to };
  });

  if (sawOffset && sawNaive) problems.push("timestamps mix explicit timezone offsets and naive local times; use one consistent format");

  for (const p of picks) {
    if (typeof p.title !== "string" || !p.title.trim()) problems.push(p._label + ": title is required");
    if (typeof p.venue !== "string" || !p.venue.trim()) problems.push(p._label + ": venue is required");
    if (!Number.isFinite(p.from) || !Number.isFinite(p.to)) problems.push(p._label + ": start and end must be valid ISO-8601 timestamps");
    else if (!(p.to > p.from)) problems.push(p._label + ": the end must come after the start");
    else {
      if (Number.isFinite(arrMin) && p.from < arrMin) problems.push(p._label + ": starts before arrival (" + plan.arrival + ")");
      if (Number.isFinite(depMin) && p.to > depMin) problems.push(p._label + ": ends after departure (" + plan.departure + ")");
      if (windows.length && !windows.some(([ws, we]) => p.from >= ws && p.to <= we)) {
        problems.push(p._label + ": falls outside availability windows");
      }
    }
    if (!STATES.includes(p.state)) problems.push(p._label + ": state must be one of " + STATES.join(", "));
    if (p.allow_repeat !== undefined && typeof p.allow_repeat !== "boolean") {
      problems.push(p._label + ": allow_repeat must be a boolean");
    }
    validateReviews(p, p._label, problems);
  }

  const allOrdered = [...picks].sort((a, b) => {
    const af = Number.isFinite(a.from) ? a.from : Infinity;
    const bf = Number.isFinite(b.from) ? b.from : Infinity;
    return af - bf || (Number.isFinite(a.to) ? a.to : Infinity) - (Number.isFinite(b.to) ? b.to : Infinity);
  });

  const planRepeat = plan.allow_repeat === true;
  const repeatAllowedFilms = new Set(allOrdered.filter((p) => p.allow_repeat === true).map((p) => norm(p.film_id || p.title)).filter(Boolean));
  const seenExact = new Set();
  const seenFilm = new Set();
  for (const p of allOrdered) {
    const exactKey = [p.title, p.start, p.venue].map(norm).join("|");
    if (seenExact.has(exactKey)) {
      problems.push(p._label + " at " + p.start + " is listed twice");
    } else {
      seenExact.add(exactKey);
      const filmKey = norm(p.film_id || p.title);
      if (filmKey) {
        if (seenFilm.has(filmKey) && !(planRepeat || repeatAllowedFilms.has(filmKey))) {
          problems.push(p._label + " is scheduled more than once (set allow_repeat: true if intentional)");
        }
        seenFilm.add(filmKey);
      }
    }
  }

  const validTimed = allOrdered.filter((p) => Number.isFinite(p.from) && Number.isFinite(p.to) && p.to > p.from);
  const safeSame = Number.isFinite(sameVenue) && sameVenue >= 0 ? sameVenue : 15;
  const safeOther = Number.isFinite(otherVenue) && otherVenue >= 0 ? otherVenue : 40;
  const maxBuf = Math.max(safeSame, safeOther);
  for (let i = 0; i < validTimed.length; i++) {
    for (let j = i + 1; j < validTimed.length; j++) {
      const a = validTimed[i], b = validTimed[j];
      const gap = Math.round((b.from - a.to) * 100) / 100;
      const sameV = norm(a.venue) && norm(a.venue) === norm(b.venue);
      const need = sameV ? safeSame : safeOther;
      if (gap < 0) {
        problems.push(a._label + " and " + b._label + " overlap");
      } else if (gap < need) {
        problems.push("only " + gap + " minutes from " + a._label + " (" + a.venue + ") to " + b._label + " (" + b.venue + "); allow " + need);
      } else if (gap >= maxBuf) {
        break;
      }
    }
  }

  const scored = allOrdered.map((p) => {
    try {
      return { title: p.title, start: p.start, venue: p.venue, state: p.state, score: score(p.scores, { state: STATES.includes(p.state) ? p.state : undefined }) };
    } catch (e) {
      problems.push(p._label + ": " + e.message);
      return { title: p.title, start: p.start, venue: p.venue, state: p.state, score: null };
    }
  });
  return { ok: problems.length === 0, problems, itinerary: scored };
}

function main() {
  const args = process.argv.slice(2);
  const mode = args[0] === "rank" ? "rank" : "check";
  const file = mode === "rank" ? args[1] : args[0];
  if (!file || args.length > (mode === "rank" ? 2 : 1)) {
    console.error("usage: itinerary.mjs [rank] <picks.json>");
    process.exit(2);
  }
  let plan;
  try { plan = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error("can't read " + file + ": " + e.message); process.exit(2); }
  const r = mode === "rank" ? rank(plan) : check(plan);
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (isMain()) main();
