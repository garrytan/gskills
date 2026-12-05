#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LADDER = [1, 5, 10, 50, 100];
const RIGHTS = new Set(["own", "licensed", "permission", "public-domain"]);

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 600000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export function nextBatch(done, total) {
  const left = total - done;
  if (left <= 0) return 0;
  const step = LADDER.find((n) => n > done);
  return Math.min(left, step === undefined ? left : step - done);
}

const hms = (s) => { const t = Math.max(0, s); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60; return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0") + ":" + sec.toFixed(3).padStart(6, "0").replace(".", ","); };
const squash = (s) => String(s).toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();

export function clipText(segments, start, end) {
  return segments.filter((s) => s.end > start && s.start < end).map((s) => s.text.trim()).join(" ");
}

export function checkClip(clip, segments) {
  const problems = [];
  const words = (s) => String(s || "").trim().split(/\s+/).filter(Boolean).length;
  if (!(Number.isFinite(clip.clip_start) && Number.isFinite(clip.clip_end) && clip.clip_end > clip.clip_start)) problems.push("clip_end must be after clip_start, both in seconds");
  else if (clip.clip_end - clip.clip_start < 5 || clip.clip_end - clip.clip_start > 300) problems.push("a clip runs 5 to 300 seconds");
  if (!clip.short_title || words(clip.short_title) > 6) problems.push("short_title needs 1 to 6 words");
  if (!clip.hook_line || words(clip.hook_line) > 8) problems.push("hook_line needs 1 to 8 words");
  for (const f of ["short_title", "hook_line"]) if (/[.!?;:]$/.test(String(clip[f] || "").trim())) problems.push(f + " has no closing punctuation");
  if ("virality_score" in clip) problems.push("virality_score is not a field: scores are a model's judgment with a reason (score and score_reason)");
  if (clip.score !== undefined && !clip.score_reason) problems.push("a score needs a one-line score_reason");
  if (!RIGHTS.has(clip.rights)) problems.push("rights must say why this may be published: own, licensed, permission or public-domain");
  if (!problems.length || Number.isFinite(clip.clip_start)) {
    const text = squash(clipText(segments, clip.clip_start, clip.clip_end));
    for (const f of ["short_title", "hook_line", "score_reason"]) for (const m of String(clip[f] || "").matchAll(/["\u201c]([^"\u201d]+)["\u201d]/g)) if (!text.includes(squash(m[1]))) problems.push(f + " quotes words that aren't in the clip: \"" + m[1] + "\"");
  }
  return problems;
}

export function srt(segments, start, end) {
  return segments.filter((s) => s.end > start && s.start < end).map((s, i) => (i + 1) + "\n" + hms(Math.max(0, s.start - start)) + " --> " + hms(Math.min(end, s.end) - start) + "\n" + s.text.trim() + "\n").join("\n");
}

export async function cutClips(manifest, outDir, { run = defaultRun, transcripts = {} } = {}) {
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const results = [];
  for (const [i, clip] of manifest.entries()) {
    const segs = transcripts[clip.source] || [];
    const problems = checkClip(clip, segs);
    const name = String(i + 1).padStart(3, "0") + "-" + squash(clip.short_title || "clip").replace(/ /g, "-").slice(0, 40);
    if (problems.length) { results.push({ n: i + 1, name, ok: false, problems }); continue; }
    if (!existsSync(clip.source)) { results.push({ n: i + 1, name, ok: false, problems: ["source not found: " + clip.source] }); continue; }
    const audio = join(out, name + ".m4a");
    const r = await run("ffmpeg", ["-v", "error", "-y", "-ss", String(clip.clip_start), "-to", String(clip.clip_end), "-protocol_whitelist", "file", "-i", clip.source, "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "128k", audio]);
    if (r.code === "ENOENT") throw new Error("ffmpeg is not installed");
    if (r.code !== 0) { results.push({ n: i + 1, name, ok: false, problems: ["ffmpeg could not cut the clip"] }); continue; }
    if (segs.length) writeFileSync(join(out, name + ".srt"), srt(segs, clip.clip_start, clip.clip_end));
    results.push({ n: i + 1, name, ok: true, audio, captions: segs.length ? join(out, name + ".srt") : null });
  }
  return results;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "next") {
    const [done, total] = args.map(Number);
    if (!(Number.isInteger(done) && Number.isInteger(total) && done >= 0 && total >= 0)) { console.error("usage: clips.mjs next <files done> <files total>"); process.exit(2); }
    console.log(JSON.stringify({ next_batch: nextBatch(done, total), ladder: LADDER }));
    return;
  }
  if (cmd !== "check" && cmd !== "cut") { console.error("usage: clips.mjs check <clips.json> [--transcript <source>=<segments.json>]... | cut <clips.json> <output folder> [--transcript ...] | next <done> <total>"); process.exit(2); }
  const transcripts = {};
  for (let i = args.indexOf("--transcript"); i >= 0; i = args.indexOf("--transcript")) {
    const [src, file] = args.splice(i, 2)[1].split("=");
    const data = JSON.parse(readFileSync(file, "utf8"));
    transcripts[src] = data.segments || data;
  }
  const manifest = JSON.parse(readFileSync(args[0], "utf8"));
  if (cmd === "check") {
    const report = manifest.map((c, i) => ({ n: i + 1, title: c.short_title || null, problems: checkClip(c, transcripts[c.source] || []) }));
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.some((r) => r.problems.length) ? 3 : 0);
  }
  if (!args[1]) { console.error("cut needs an output folder"); process.exit(2); }
  const results = await cutClips(manifest, args[1], { transcripts });
  console.log(JSON.stringify(results, null, 2));
  process.exit(results.every((r) => r.ok) ? 0 : 3);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
