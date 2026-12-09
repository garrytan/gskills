#!/usr/bin/env node
// Checks a track plan: unique non-empty rooms/slots, valid talks (title, audience tags, boolean confirmed,
// unique ids), no double-booked rooms, no audience clashes in the same slot, and no unexempted room splits.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const norm = (s) => String(s).trim().toLowerCase();
const escCell = (s) => String(s ?? "")
  .replace(/[\r\n]+/g, " ")
  .replace(/\\/g, "\\\\")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/`/g, "\\`")
  .replace(/\[/g, "\\[")
  .replace(/\]/g, "\\]")
  .replace(/\|/g, "\\|")
  .trim();

export function check(plan) {
  const problems = [];
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    return { ok: false, problems: ["the plan must be a JSON object with rooms, slots and talks"], clashes: [], room_splits: [] };
  }
  const rooms = Array.isArray(plan.rooms) ? plan.rooms : [];
  const slots = Array.isArray(plan.slots) ? plan.slots : [];
  const talks = Array.isArray(plan.talks) ? plan.talks : [];
  if (!rooms.length || !slots.length) problems.push("the plan needs rooms and slots");
  if (!talks.length) problems.push("the plan needs at least one talk");

  const validRooms = new Set();
  const seenRoomNorm = new Set();
  for (const [i, r] of rooms.entries()) {
    if (typeof r !== "string" || !r.trim()) problems.push("room #" + (i + 1) + " must be a non-empty string");
    else {
      const nr = norm(r);
      if (seenRoomNorm.has(nr)) problems.push("duplicate room " + JSON.stringify(r));
      seenRoomNorm.add(nr);
      validRooms.add(r);
    }
  }
  const validSlots = new Set();
  const seenSlotNorm = new Set();
  for (const [i, s] of slots.entries()) {
    if (typeof s !== "string" || !s.trim()) problems.push("slot #" + (i + 1) + " must be a non-empty string");
    else {
      const ns = norm(s);
      if (seenSlotNorm.has(ns)) problems.push("duplicate slot " + JSON.stringify(s));
      seenSlotNorm.add(ns);
      validSlots.add(s);
    }
  }

  const allowSplit = new Set(Array.isArray(plan.allow_split) ? plan.allow_split.filter((x) => typeof x === "string" && x.trim()).map(norm) : []);
  const cell = new Map();
  const audienceRooms = new Map();
  const seenIds = new Set();

  for (const [idx, t] of talks.entries()) {
    if (!t || typeof t !== "object") { problems.push("talk #" + (idx + 1) + " must be an object"); continue; }
    const name = (typeof t.id === "string" && t.id.trim()) ? t.id.trim() : (typeof t.title === "string" && t.title.trim()) ? t.title.trim() : ("talk #" + (idx + 1));
    if (typeof t.id !== "string" || !t.id.trim()) {
      problems.push(name + " is missing a non-empty string id");
    } else if (seenIds.has(t.id.trim())) {
      problems.push("duplicate talk id " + JSON.stringify(t.id.trim()));
    } else {
      seenIds.add(t.id.trim());
    }
    if (typeof t.title !== "string" || !t.title.trim()) problems.push(name + " has no title");
    if (typeof t.confirmed !== "boolean") problems.push(name + " needs a boolean confirmed status");
    const rawInterests = Array.isArray(t.interests) ? t.interests : [];
    const badInterest = rawInterests.some((x) => typeof x !== "string");
    if (badInterest) problems.push(name + " has a non-string audience interest");
    const validStringTags = rawInterests.filter((x) => typeof x === "string" && x.trim());
    if (validStringTags.length > 0 && rawInterests.some((x) => typeof x === "string" && !x.trim())) {
      problems.push(name + " has an empty audience interest");
    }
    const tags = [...new Set(rawInterests.filter((x) => typeof x === "string").map(norm).filter(Boolean))];
    if (!tags.length) problems.push(name + " has no audience interests");
    const roomOk = validRooms.has(t.room);
    const slotOk = validSlots.has(t.slot);
    if (!roomOk) problems.push(name + " is in room " + JSON.stringify(t.room) + ", which isn't in the rooms list");
    if (!slotOk) problems.push(name + " is in slot " + JSON.stringify(t.slot) + ", which isn't in the slots list");
    if (roomOk && slotOk) {
      const key = t.room + "\u0000" + t.slot;
      if (cell.has(key)) problems.push(name + " and " + cell.get(key) + " are both in " + t.room + " at " + t.slot);
      else cell.set(key, name);
    }
    if (roomOk) {
      let splitTags = tags;
      if (t.primary_interest !== undefined) {
        if (typeof t.primary_interest !== "string" || !t.primary_interest.trim()) {
          problems.push(name + " has an invalid primary_interest");
        } else {
          const pi = norm(t.primary_interest);
          if (!tags.includes(pi)) problems.push(name + " primary_interest " + JSON.stringify(t.primary_interest) + " must appear in interests");
          splitTags = [pi];
        }
      }
      for (const tag of splitTags) {
        if (allowSplit.has(tag)) continue;
        if (!audienceRooms.has(tag)) audienceRooms.set(tag, new Set());
        audienceRooms.get(tag).add(t.room);
      }
    }
  }

  const clashes = [];
  for (const slot of validSlots) {
    const here = talks.filter((t) => t && t.slot === slot && validRooms.has(t.room));
    for (let i = 0; i < here.length; i++) for (let j = i + 1; j < here.length; j++) {
      const a = here[i], b = here[j];
      if (a.room === b.room) continue;
      const bTags = new Set((Array.isArray(b.interests) ? b.interests : []).filter((x) => typeof x === "string").map(norm).filter(Boolean));
      const shared = [...new Set((Array.isArray(a.interests) ? a.interests : []).filter((x) => typeof x === "string").map(norm).filter((x) => x && bTags.has(x)))];
      if (shared.length) clashes.push({ slot, talks: [a.id || a.title, b.id || b.title], rooms: [a.room, b.room], shared });
    }
  }
  for (const c of clashes) problems.push("at " + c.slot + ", " + c.talks.join(" and ") + " (" + c.rooms.join(", ") + ") both serve " + c.shared.join(", "));
  const room_splits = [];
  for (const [interest, rset] of audienceRooms.entries()) {
    if (rset.size > 1) {
      const splitRooms = [...rset];
      room_splits.push({ interest, rooms: splitRooms });
      problems.push("audience " + JSON.stringify(interest) + " is split across multiple rooms: " + splitRooms.join(", "));
    }
  }
  return { ok: problems.length === 0, problems, clashes, room_splits };
}

export function grid(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return "";
  const rooms = Array.isArray(plan.rooms) ? plan.rooms.filter((r) => typeof r === "string" && r.trim()) : [];
  const slots = Array.isArray(plan.slots) ? plan.slots.filter((s) => typeof s === "string" && s.trim()) : [];
  const talks = Array.isArray(plan.talks) ? plan.talks.filter((x) => x && typeof x === "object") : [];
  const label = (room) => {
    const counts = new Map();
    for (const t of talks.filter((x) => x.room === room)) {
      for (const i of Array.isArray(t.interests) ? t.interests : []) {
        if (typeof i !== "string") continue;
        const k = norm(i);
        if (k) counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
    const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
    return ordered.length ? ordered.join(", ") : "no talks";
  };
  const fmtTalk = (t) => escCell(t.title || t.id || "(untitled)") + (t.confirmed === true ? "" : " (unconfirmed)");
  const head = "| Slot | " + rooms.map((r) => escCell(r) + " (" + escCell(label(r)) + ")").join(" | ") + " |";
  const rows = slots.map((s) => "| " + escCell(s) + " | " + rooms.map((r) => {
    const matched = talks.filter((x) => x.room === r && x.slot === s);
    return matched.length ? matched.map(fmtTalk).join("; ") : "-";
  }).join(" | ") + " |");
  return [head, "|" + " --- |".repeat(rooms.length + 1), ...rows].join("\n");
}

function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: tracks.mjs <plan.json>"); process.exit(2); }
  let plan;
  try { plan = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error("can't read " + file + ": " + e.message); process.exit(2); }
  const r = check(plan);
  const g = grid(plan);
  if (g) console.log(g);
  console.log(JSON.stringify({ ok: r.ok, problems: r.problems, clashes: r.clashes, room_splits: r.room_splits }, null, 2));
  process.exit(r.ok ? 0 : 1);
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (isMain()) main();
