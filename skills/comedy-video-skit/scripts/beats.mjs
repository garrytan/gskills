#!/usr/bin/env node
// Beat timings for a short comedy video prompt: hook, setup, escalation, a one-second pause, the twist, the reaction.
// Optional --max-shot partitions any 6..60 s skit into N shots that each fit within the model's single-shot cap.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SHARES = [["HOOK", 0.15], ["SETUP", 0.25], ["ESCALATION", 0.25], ["PAUSE", 0], ["TWIST", 0.1], ["REACTION", 0]];
const stamp = (s) => String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");

export function beats(total = 10) {
  if (!Number.isInteger(total) || total < 6 || total > 60) throw new Error("length must be an integer from 6 to 60 seconds");
  const lens = SHARES.map(([name, share]) => (name === "PAUSE" || name === "REACTION" ? 1 : Math.max(1, Math.round(total * share))));
  const sum = () => lens.reduce((a, b) => a + b, 0);
  while (sum() > total) { const i = lens[1] >= lens[2] ? 1 : 2; if (lens[i] <= 1) break; lens[i]--; }
  let extra = total - sum();
  // Cap REACTION so long skits (31..60s) don't end on 10+ silent seconds while keeping 6..30s identical.
  const maxReaction = Math.max(5, Math.round(total * 0.12));
  const addReaction = Math.min(extra, Math.max(0, maxReaction - lens[5]));
  lens[5] += addReaction;
  extra -= addReaction;
  // Distribute remaining seconds evenly across SETUP and ESCALATION.
  let turn = 0;
  while (extra > 0) {
    lens[turn % 2 === 0 ? 1 : 2]++;
    extra--;
    turn++;
  }
  const out = [];
  let t = 0;
  SHARES.forEach(([name], i) => { out.push({ beat: name, from: t, to: t + lens[i], label: stamp(t) + "\u2013" + stamp(t + lens[i]) }); t += lens[i]; });
  return out;
}

// Partition a beat list into shots of at most maxShot seconds each, resetting each shot's timestamps to 00:00
// while also preserving compiled-timeline offsets so punchline timing is unambiguous.
export function shots(total = 10, maxShot = 60) {
  if (!Number.isInteger(maxShot) || maxShot < 4 || maxShot > 60) throw new Error("--max-shot must be an integer from 4 to 60 seconds");
  const raw = beats(total);
  const chunks = [];
  for (const b of raw) {
    let rem = b.to - b.from;
    let part = 0;
    while (rem > maxShot) {
      part++;
      chunks.push({ beat: b.beat + " (part " + part + ")", len: maxShot });
      rem -= maxShot;
    }
    chunks.push({ beat: part > 0 ? b.beat + " (part " + (part + 1) + ")" : b.beat, len: rem });
  }
  const pauseIdx = chunks.findIndex((c) => c.beat === "PAUSE");
  const tailLen = pauseIdx >= 0 ? chunks.slice(pauseIdx).reduce((a, c) => a + c.len, 0) : Infinity;
  const groups = [];
  let cur = [], curLen = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const startFinalTail = i === pauseIdx && tailLen <= maxShot && curLen + tailLen > maxShot && cur.length > 0;
    if (startFinalTail || (cur.length > 0 && curLen + c.len > maxShot)) {
      groups.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(c);
    curLen += c.len;
  }
  if (cur.length) groups.push(cur);
  let globalT = 0;
  return groups.map((g, idx) => {
    let t = 0;
    const shotStart = globalT;
    const list = g.map((c) => {
      const item = {
        beat: c.beat,
        from: t,
        to: t + c.len,
        label: stamp(t) + "\u2013" + stamp(t + c.len),
        globalFrom: globalT,
        globalTo: globalT + c.len,
        globalLabel: stamp(globalT) + "\u2013" + stamp(globalT + c.len),
      };
      t += c.len;
      globalT += c.len;
      return item;
    });
    return { shot: idx + 1, duration: t, compiledStart: shotStart, compiledEnd: globalT, beats: list };
  });
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) { console.error("usage: beats.mjs [integer seconds 6..60] [--max-shot integer 4..60]"); process.exit(2); }
  let maxShot = null;
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--max-shot") {
      if (i + 1 >= args.length) { console.error("--max-shot needs an integer value"); process.exit(2); }
      maxShot = Number(args[++i]);
    } else if (args[i].startsWith("-")) {
      console.error("unknown option " + args[i]);
      process.exit(2);
    } else {
      pos.push(args[i]);
    }
  }
  if (pos.length > 1) { console.error("usage: beats.mjs [integer seconds 6..60] [--max-shot integer 4..60]"); process.exit(2); }
  const total = pos[0] === undefined ? 10 : Number(pos[0]);
  try {
    if (maxShot !== null) {
      const plan = shots(total, maxShot);
      let twistInfo = null;
      for (const s of plan) {
        console.log("SHOT " + s.shot + " (" + s.duration + "s; compiled " + stamp(s.compiledStart) + "\u2013" + stamp(s.compiledEnd) + ")");
        for (const b of s.beats) {
          console.log("  " + b.label + " " + b.beat + " (compiled " + b.globalLabel + ")");
          if (!twistInfo && b.beat.startsWith("TWIST")) twistInfo = { shot: s.shot, local: stamp(b.from), compiled: stamp(b.globalFrom) };
        }
      }
      if (twistInfo) console.log("PUNCHLINE CLOCK: Shot " + twistInfo.shot + " @ " + twistInfo.local + " (compiled " + twistInfo.compiled + ")");
    } else {
      const list = beats(total);
      for (const b of list) console.log(b.label + " " + b.beat);
      const tw = list.find((b) => b.beat === "TWIST");
      if (tw) console.log("PUNCHLINE CLOCK: Shot 1 @ " + stamp(tw.from) + " (compiled " + stamp(tw.from) + ")");
    }
  } catch (e) {
    console.error("usage: beats.mjs [integer seconds 6..60] [--max-shot integer 4..60] (" + e.message + ")");
    process.exit(2);
  }
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (isMain()) main();
