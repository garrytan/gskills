#!/usr/bin/env node
// Checks a track plan: every talk has an audience, no room is double-booked, and no two talks for the same audience
// run in the same slot. Prints a room-by-slot grid.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const norm = (s) => String(s).trim().toLowerCase();

export function check(plan) {
  const problems = [];
  const rooms = plan.rooms || [], slots = plan.slots || [], talks = plan.talks || [];
  if (!rooms.length || !slots.length) problems.push("the plan needs rooms and slots");
  const cell = new Map();
  for (const t of talks) {
    const name = t.id || t.title || "a talk";
    if (!Array.isArray(t.interests) || !t.interests.some((x) => String(x).trim())) problems.push(name + " has no audience interests");
    if (!rooms.includes(t.room)) problems.push(name + " is in room " + JSON.stringify(t.room) + ", which isn't in the rooms list");
    if (!slots.includes(t.slot)) problems.push(name + " is in slot " + JSON.stringify(t.slot) + ", which isn't in the slots list");
    const key = t.room + "\u0000" + t.slot;
    if (cell.has(key)) problems.push(name + " and " + cell.get(key) + " are both in " + t.room + " at " + t.slot);
    else cell.set(key, name);
  }
  const clashes = [];
  for (const slot of slots) {
    const here = talks.filter((t) => t.slot === slot);
    for (let i = 0; i < here.length; i++) for (let j = i + 1; j < here.length; j++) {
      const a = here[i], b = here[j];
      if (a.room === b.room) continue;
      const shared = (a.interests || []).map(norm).filter((x) => x && (b.interests || []).map(norm).includes(x));
      if (shared.length) clashes.push({ slot, talks: [a.id || a.title, b.id || b.title], rooms: [a.room, b.room], shared });
    }
  }
  for (const c of clashes) problems.push("at " + c.slot + ", " + c.talks.join(" and ") + " (" + c.rooms.join(", ") + ") both serve " + c.shared.join(", "));
  return { ok: problems.length === 0, problems, clashes };
}

export function grid(plan) {
  const rooms = plan.rooms || [], slots = plan.slots || [], talks = plan.talks || [];
  const label = (room) => {
    const counts = {};
    for (const t of talks.filter((x) => x.room === room)) for (const i of t.interests || []) counts[norm(i)] = (counts[norm(i)] || 0) + 1;
    return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || "no talks";
  };
  const head = "| Slot | " + rooms.map((r) => r + " (" + label(r) + ")").join(" | ") + " |";
  const rows = slots.map((s) => "| " + s + " | " + rooms.map((r) => { const t = talks.find((x) => x.room === r && x.slot === s); return t ? t.title + (t.confirmed === false ? " (unconfirmed)" : "") : "-"; }).join(" | ") + " |");
  return [head, "|" + " --- |".repeat(rooms.length + 1), ...rows].join("\n");
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: tracks.mjs <plan.json>"); process.exit(2); }
  let plan;
  try { plan = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error("can't read " + file + ": " + e.message); process.exit(2); }
  const r = check(plan);
  console.log(grid(plan));
  console.log(JSON.stringify({ ok: r.ok, problems: r.problems }, null, 2));
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
