#!/usr/bin/env node
// Beat timings for a short comedy video prompt: hook, setup, escalation, a one-second pause, the twist, the reaction.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SHARES = [["HOOK", 0.15], ["SETUP", 0.25], ["ESCALATION", 0.25], ["PAUSE", 0], ["TWIST", 0.1], ["REACTION", 0]];
const stamp = (s) => { const t = Math.round(s); return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0"); };

export function beats(total = 10) {
  if (!Number.isFinite(total) || total < 6 || total > 60) throw new Error("length must be 6 to 60 seconds");
  const lens = SHARES.map(([name, share]) => (name === "PAUSE" || name === "REACTION" ? 1 : Math.max(1, Math.round(total * share))));
  const sum = () => lens.reduce((a, b) => a + b, 0);
  while (sum() > total) { const i = lens[1] >= lens[2] ? 1 : 2; if (lens[i] <= 1) break; lens[i]--; }
  lens[5] += total - sum();
  const out = [];
  let t = 0;
  SHARES.forEach(([name], i) => { out.push({ beat: name, from: t, to: t + lens[i], label: stamp(t) + "–" + stamp(t + lens[i]) }); t += lens[i]; });
  return out;
}

function main() {
  const total = Number(process.argv[2] || 10);
  for (const b of beats(total)) console.log(b.label + " " + b.beat);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
