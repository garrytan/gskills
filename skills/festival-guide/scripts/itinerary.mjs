#!/usr/bin/env node
// Checks a festival itinerary: no overlaps, time to get between venues, no duplicate screenings, one review state per
// pick with links for reviewed ones, and a 100-point score from the guide's weights.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const STATES = ["REVIEWED", "ADVANCE BUZZ", "NO CREDIBLE COVERAGE FOUND", "IDENTITY UNRESOLVED"];
export const WEIGHTS = { taste: 35, reviews: 20, makers: 15, cast: 10, festival: 10, schedule: 10 };

const minutes = (t) => Date.parse(t + (/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? "" : "Z")) / 60000;

export function score(scores = {}) {
  let total = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) {
    const v = scores[k] ?? (k === "reviews" ? 0.5 : 0);
    if (!(v >= 0 && v <= 1)) throw new Error("score " + k + " must be between 0 and 1, got " + JSON.stringify(scores[k]));
    total += v * w;
  }
  return Math.round(total * 10) / 10;
}

export function check(plan) {
  const sameVenue = plan.buffers?.same_venue ?? 15, otherVenue = plan.buffers?.other_venue ?? 40;
  const problems = [];
  const picks = (plan.picks || []).map((p, i) => ({ ...p, n: i + 1, from: minutes(p.start), to: minutes(p.end) }));
  for (const p of picks) {
    if (!(p.to > p.from)) problems.push(p.title + ": the end must come after the start");
    if (!STATES.includes(p.state)) problems.push(p.title + ": state must be one of " + STATES.join(", "));
    if (p.state === "REVIEWED" && !(p.reviews || []).some((u) => /^https?:\/\//.test(u))) problems.push(p.title + ": REVIEWED needs at least one review link");
  }
  const seen = new Set();
  for (const p of picks) {
    const key = [p.title, p.start, p.venue].map((x) => String(x).trim().toLowerCase()).join("|");
    if (seen.has(key)) problems.push(p.title + " at " + p.start + " is listed twice");
    seen.add(key);
  }
  const ordered = [...picks].sort((a, b) => a.from - b.from);
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1], b = ordered[i];
    const gap = b.from - a.to;
    const need = a.venue === b.venue ? sameVenue : otherVenue;
    if (gap < 0) problems.push(a.title + " and " + b.title + " overlap");
    else if (gap < need) problems.push("only " + gap + " minutes from " + a.title + " (" + a.venue + ") to " + b.title + " (" + b.venue + "); allow " + need);
  }
  const scored = ordered.map((p) => { try { return { title: p.title, start: p.start, venue: p.venue, state: p.state, score: score(p.scores) }; } catch (e) { problems.push(p.title + ": " + e.message); return { title: p.title, start: p.start, venue: p.venue, state: p.state, score: null }; } });
  return { ok: problems.length === 0, problems, itinerary: scored };
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: itinerary.mjs <picks.json>"); process.exit(2); }
  let plan;
  try { plan = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error("can't read " + file + ": " + e.message); process.exit(2); }
  const r = check(plan);
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
