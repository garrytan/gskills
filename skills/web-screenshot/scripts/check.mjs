#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { askModel } from "../../../lib/models.mjs";

export const DIMENSIONS = ["readability", "focus", "framing", "stands_alone", "contrast", "density"];
const PASS = 7;

export function buildPrompt(goal) {
  return [
    "You are checking a screenshot before it is shared.",
    goal ? "What it must show: " + goal : "",
    "Score each dimension from 1 to 10: " + DIMENSIONS.join(", ") + ".",
    "readability: can every label and number be read at normal size. focus: is there one clear subject. framing: is the subject whole and not cut off.",
    "stands_alone: would a stranger understand it without the page. contrast: does it read clearly. density: neither empty nor cluttered.",
    'Reply with JSON only: {"scores":{...},"overall":<number>,"fix":"<the one change most likely to raise the lowest score>"}',
  ].filter(Boolean).join("\n");
}

export function parseVerdict(text) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, error: "the model did not return JSON" };
  let v;
  try { v = JSON.parse(m[0]); } catch { return { ok: false, error: "the model returned malformed JSON" }; }
  const scores = {};
  for (const d of DIMENSIONS) {
    const n = Number(v.scores?.[d]);
    if (!(n >= 1 && n <= 10)) return { ok: false, error: "missing or invalid score for " + d };
    scores[d] = n;
  }
  const overall = Math.round((DIMENSIONS.reduce((a, d) => a + scores[d], 0) / DIMENSIONS.length) * 10) / 10;
  const lowest = DIMENSIONS.reduce((a, d) => (scores[d] < scores[a] ? d : a));
  return { ok: true, pass: overall >= PASS && scores.readability >= 6, overall, scores, lowest, fix: String(v.fix || "") };
}

export async function checkShot(path, { goal, ask = askModel } = {}) {
  const mediaType = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }[extname(path).toLowerCase()];
  if (!mediaType) throw new Error("expects a .png, .jpg or .webp image");
  const r = await ask("vision", buildPrompt(goal), { images: [{ mediaType, data: readFileSync(path).toString("base64") }], maxTokens: 1500 });
  if (!r.ok) return { ok: false, path, model: r.model, error: r.refused ? "the model declined: " + r.reason : r.error };
  return { path, model: r.model, ...parseVerdict(r.text) };
}

async function main() {
  const args = process.argv.slice(2);
  const i = args.indexOf("--goal");
  const goal = i >= 0 ? args.splice(i, 2)[1] : undefined;
  if (!args[0]) { console.error("usage: check.mjs <image> [--goal <what it must show>]"); process.exit(2); }
  const r = await checkShot(args[0], { goal });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
  if (!r.pass) process.exit(3);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
