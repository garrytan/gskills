#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { askModel } from "../../../lib/models.mjs";

export const WEIGHTS = { stops_the_scroll: 0.2, readability: 0.15, hierarchy: 0.15, stands_alone: 0.15, color_contrast: 0.1, density: 0.1, framing: 0.1, visual_vs_text: 0.05 };
const DIMS = Object.keys(WEIGHTS);
const CHECKS = ["has_data_claim", "source_visible", "key_content_survives_crop", "smallest_label_readable_at_preview", "content_cut_off"];

export function imageInfo(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { format: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i + 9 < buf.length;) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { format: "jpeg", width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const kind = buf.toString("ascii", 12, 16);
    if (kind === "VP8X") return { format: "webp", width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (kind === "VP8 ") return { format: "webp", width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") { const b = buf.readUInt32LE(21); return { format: "webp", width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
  }
  return null;
}

export function fileGates(info, bytes) {
  const gates = [];
  const notes = [];
  if (!info) return { gates: ["UNREADABLE: not a PNG, JPEG or WebP image"], notes };
  if (info.width < 1000) gates.push("RESOLUTION: " + info.width + " px wide; re-export at least 1200 px wide (2400 for sharp text on phones)");
  if (bytes > 5 * 1024 * 1024) notes.push("WRONG_FORMAT: " + (bytes / 1048576).toFixed(1) + " MB; most platforms recompress large files, keep it under 5 MB");
  const ratio = info.width / info.height;
  const near = (r) => Math.abs(ratio - r) / r < 0.04;
  if (!(near(16 / 9) || near(1) || near(4 / 5) || near(1.91))) notes.push("BAD_ASPECT: " + info.width + "x" + info.height + "; feeds crop to 16:9, 1:1 or 4:5, so check what survives the crop");
  return { gates, notes };
}

export function buildPrompt({ goal, caption }) {
  return [
    "You are judging an image before it is posted to a social feed (a chart, infographic, diagram or screenshot).",
    goal ? "What it must get across: " + goal : "",
    caption ? "The post text that will go with it: " + caption : "",
    "Score each dimension 1 to 10:",
    "stops_the_scroll: would an interested person stop scrolling for it in a small feed thumbnail?",
    "readability: can every label and number be read at phone size; any compression on text?",
    "hierarchy: does the key point hit first, with a clear reading order?",
    "stands_alone: would a stranger understand what, why and the takeaway without the post text?",
    "color_contrast: is text contrast high, does colour carry meaning, is it colour-blind safe?",
    "density: rich enough to reward a closer look, organised enough to read at a glance?",
    "framing: is the critical content inside the central 80 percent, balanced, no wasted space?",
    "visual_vs_text: does the graphic tell the story, or is it text with decoration?",
    "Also answer true or false: " + CHECKS.join(", ") + ".",
    "Then give 3 to 5 fixes, most impact first, each with the exact change (sizes, colours, crop).",
    'Reply with JSON only: {"scores":{...},"checks":{...},"fixes":["..."]}',
  ].filter(Boolean).join("\n");
}

export function score(scores, checks = {}) {
  for (const d of DIMS) { const n = Number(scores?.[d]); if (!(n >= 1 && n <= 10)) return { ok: false, error: "missing or invalid score for " + d }; }
  for (const c of CHECKS) if (typeof checks?.[c] !== "boolean") return { ok: false, error: "missing or non-true/false answer for the check " + c };
  const weighted = Math.round(DIMS.reduce((a, d) => a + Number(scores[d]) * WEIGHTS[d], 0) * 10) / 10;
  const caps = [];
  if (scores.readability < 6) caps.push([6, "readability below 6"]);
  if (scores.stands_alone < 6) caps.push([6, "does not stand alone"]);
  if (checks.has_data_claim && !checks.source_visible) caps.push([6, "a data claim with no visible source"]);
  if (checks.key_content_survives_crop === false) caps.push([5, "key content lost in the feed crop"]);
  if (checks.smallest_label_readable_at_preview === false) caps.push([4, "a label unreadable at preview size"]);
  const cap = caps.length ? Math.min(...caps.map((c) => c[0])) : 10;
  const overall = Math.min(weighted, cap);
  const verdict = overall >= 9 ? "ship it" : overall >= 7 ? "post after the top one or two fixes" : overall >= 5 ? "needs work: fix the top three and score again" : overall >= 3 ? "major rework" : "start over";
  const gates = [];
  if (checks.content_cut_off === true) gates.push("TRUNCATION: content is cut off mid-element; recapture with everything visible");
  if (checks.smallest_label_readable_at_preview === false) gates.push("LEGIBILITY: a key label can't be read at preview size; enlarge text to at least 16 px at 1200 px wide");
  return { ok: true, weighted, overall, caps: caps.map((c) => c[1] + " (cap " + c[0] + ")"), verdict, gates };
}

export async function evaluateImage(path, { goal, caption, scoresFile, ask = askModel } = {}) {
  const buf = readFileSync(path);
  const info = imageInfo(buf);
  const file = fileGates(info, statSync(path).size);
  if (!info) return { ok: false, path, error: file.gates[0] };
  if (file.gates.length) return { ok: true, path, model: null, image: info, verdict: "fix the file first, then score again", gates: file.gates, reject: true, notes: file.notes, fixes: [] };
  let scores, checks = {}, fixes = [], model = "self";
  if (scoresFile) {
    const own = JSON.parse(readFileSync(scoresFile, "utf8"));
    scores = own.scores; checks = own.checks || {}; fixes = own.fixes || [];
  } else {
    const mediaType = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp" }[info.format];
    const r = await ask("vision", buildPrompt({ goal, caption }), { images: [{ mediaType, data: buf.toString("base64") }], maxTokens: 2500, retries: 0 });
    if (!r.ok) return { ok: false, path, model: r.model, error: r.refused ? "the model declined: " + r.reason : r.error, file };
    const m = String(r.text).match(/\{[\s\S]*\}/);
    let v;
    try { v = JSON.parse(m ? m[0] : ""); } catch { return { ok: false, path, model: r.model, error: "the model did not return valid JSON", file }; }
    scores = v.scores; checks = v.checks || {}; fixes = Array.isArray(v.fixes) ? v.fixes : []; model = r.model;
  }
  const s = score(scores, checks);
  if (!s.ok) return { ok: false, path, model, error: s.error, file };
  const gates = [...file.gates, ...s.gates];
  return { ok: true, path, model, image: info, scores, checks, ...s, ...(gates.length ? { verdict: "rejected: fix what the gates name, then score again" } : {}), gates, reject: gates.length > 0, notes: file.notes, fixes };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const goal = opt("--goal"), caption = opt("--caption"), scoresFile = opt("--scores");
  if (!args[0] || ![".png", ".jpg", ".jpeg", ".webp"].includes(extname(args[0]).toLowerCase())) { console.error("usage: score.mjs <image.png|jpg|webp> [--goal <what it must show>] [--caption <post text>] [--scores <your-own-scores.json>]"); process.exit(2); }
  evaluateImage(args[0], { goal, caption, scoresFile }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(!r.ok ? 1 : r.reject || r.overall < 7 ? 3 : 0);
  }, (e) => { console.error(e.message); process.exit(1); });
}
