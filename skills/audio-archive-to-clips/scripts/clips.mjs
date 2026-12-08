#!/usr/bin/env node
import { execFile } from "node:child_process";
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LADDER = [1, 5, 10, 50, 100];
const RIGHTS = new Set(["own", "licensed", "permission", "public-domain"]);
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 600000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export function nextBatch(done, total) {
  const left = total - done;
  if (left <= 0) return 0;
  const step = LADDER.find((n) => n > done);
  return Math.min(left, step === undefined ? left : step - done);
}

const hms = (s) => {
  const ms = Math.round(Math.max(0, s) * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  const rem = ms % 1000;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0") + "," + String(rem).padStart(3, "0");
};

const squash = (s) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
const escRe = (s) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
const validSeg = (s) => s && typeof s === "object" && Number.isFinite(s.start) && Number.isFinite(s.end) && s.start >= 0 && s.end > s.start && typeof s.text === "string";

const hasMeaningfulOverlap = (s, start, end) => {
  const ov = Math.min(end, s.end) - Math.max(start, s.start);
  const dur = s.end - s.start;
  return ov > 0 && ov >= Math.min(0.25, dur * 0.5);
};

export function clipText(segments, start, end) {
  return (Array.isArray(segments) ? segments : [])
    .filter((s) => validSeg(s) && hasMeaningfulOverlap(s, start, end) && s.text.trim())
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map((s) => s.text.trim())
    .join(" ");
}

function lookupSegments(transcripts, source) {
  if (!source || !transcripts) return [];
  if (Array.isArray(transcripts[source])) return transcripts[source];
  const resolved = resolve(String(source));
  if (Array.isArray(transcripts[resolved])) return transcripts[resolved];
  for (const [k, v] of Object.entries(transcripts)) {
    if (Array.isArray(v) && resolve(k) === resolved) return v;
  }
  return [];
}

function quoteMatches(haystack, needle) {
  if (!needle) return false;
  if (UNSPACED.test(needle)) return haystack.replace(/\s+/g, "").includes(needle.replace(/\s+/g, ""));
  return new RegExp("(^| )" + escRe(needle) + "( |$)").test(haystack);
}

// Compute union duration of clamped intervals so overlapping/duplicate segments never double-count coverage.
function unionCoverage(hit, start, end) {
  const ivs = hit
    .map((s) => [Math.max(start, s.start), Math.min(end, s.end)])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let covered = 0, curStart = null, curEnd = null;
  for (const [a, b] of ivs) {
    if (curStart === null) { curStart = a; curEnd = b; }
    else if (a <= curEnd) { curEnd = Math.max(curEnd, b); }
    else { covered += curEnd - curStart; curStart = a; curEnd = b; }
  }
  if (curStart !== null) covered += curEnd - curStart;
  return covered;
}

export function clipWarnings(clip, segments) {
  const warnings = [];
  const segs = (Array.isArray(segments) ? segments : []).filter(validSeg);
  if (!clip || !Number.isFinite(clip.clip_start) || !Number.isFinite(clip.clip_end) || clip.clip_end <= clip.clip_start || !segs.length) return warnings;
  const hit = segs.filter((s) => s.end > clip.clip_start && s.start < clip.clip_end && s.text.trim());
  if (!hit.length) return warnings;
  const len = clip.clip_end - clip.clip_start;
  if (hit.some((s) => s.start < clip.clip_start - 0.05 || s.end > clip.clip_end + 0.05)) {
    warnings.push("boundary falls inside a transcript segment; captions include the full straddling segment text");
  }
  if (hit.some((s) => (s.end - s.start) > Math.max(60, len * 3))) {
    warnings.push("transcript contains a very long segment (>3x clip length); use phrase-level Whisper segments (--engine groq) for accurate captions and quote grounding");
  }
  const covered = unionCoverage(hit, clip.clip_start, clip.clip_end);
  if (covered < len * 0.5) {
    warnings.push("transcript segments cover only " + Math.round((covered / len) * 100) + "% of the requested interval");
  }
  return warnings;
}

export function checkClip(clip, segments, { allowMissingTranscript = false } = {}) {
  const problems = [];
  if (!clip || typeof clip !== "object") return ["clip entry must be a JSON object"];
  const words = (s) => (typeof s === "string" ? s.trim().split(/\s+/).filter(Boolean).length : 0);
  if (typeof clip.source !== "string" || !clip.source.trim()) problems.push("source must be a non-empty file path");
  const validTimes = Number.isFinite(clip.clip_start) && Number.isFinite(clip.clip_end) && clip.clip_start >= 0 && clip.clip_end > clip.clip_start;
  if (!validTimes) problems.push("clip_end must be after clip_start, both in seconds (>= 0)");
  else if (clip.clip_end - clip.clip_start < 5 || clip.clip_end - clip.clip_start > 300) problems.push("a clip runs 5 to 300 seconds");
  const titleWords = words(clip.short_title);
  const hookWords = words(clip.hook_line);
  if (typeof clip.short_title !== "string" || titleWords < 1 || titleWords > 6) problems.push("short_title needs 1 to 6 words");
  if (typeof clip.hook_line !== "string" || hookWords < 1 || hookWords > 8) problems.push("hook_line needs 1 to 8 words");
  for (const f of ["short_title", "hook_line"]) {
    if (typeof clip[f] === "string" && /[.!?;:]$/.test(clip[f].trim())) problems.push(f + " has no closing punctuation");
  }
  if ("virality_score" in clip || "keyword_score" in clip) problems.push("virality_score / keyword_score is not allowed; use a 0-100 score with a one-line score_reason");
  if (!(typeof clip.score === "number" && Number.isFinite(clip.score) && clip.score >= 0 && clip.score <= 100)) {
    problems.push("score must be a finite number from 0 to 100");
  }
  if (typeof clip.score_reason !== "string" || !clip.score_reason.trim() || /[\r\n]/.test(clip.score_reason.trim())) {
    problems.push("a score needs a one-line score_reason");
  }
  if (!RIGHTS.has(clip.rights)) problems.push("rights must say why this may be published: own, licensed, permission or public-domain");
  const segs = (Array.isArray(segments) ? segments : []).filter(validSeg);
  if (!allowMissingTranscript && !segs.length) {
    problems.push("no transcript segments provided for " + (clip.source || "this clip") + " (pass --transcript <source>=<segments.json>)");
  } else if (validTimes && segs.length) {
    const rawText = clipText(segs, clip.clip_start, clip.clip_end);
    if (!rawText) {
      problems.push("no transcript segments overlap clip_start..clip_end (" + clip.clip_start + ".." + clip.clip_end + ")");
    } else {
      const text = squash(rawText);
      for (const f of ["short_title", "hook_line", "score_reason"]) {
        for (const m of String(clip[f] || "").matchAll(/["\u201c]([^"\u201d]+)["\u201d]/g)) {
          const q = squash(m[1]);
          if (!q || !quoteMatches(text, q)) problems.push(f + ' quotes words that aren\'t in the clip: "' + m[1] + '"');
        }
      }
    }
  }
  return problems;
}

export function srt(segments, start, end) {
  return (Array.isArray(segments) ? segments : [])
    .filter((s) => validSeg(s) && hasMeaningfulOverlap(s, start, end) && s.text.trim())
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map((s, i) => (i + 1) + "\n" + hms(Math.max(0, s.start - start)) + " --> " + hms(Math.min(end, s.end) - start) + "\n" + s.text.trim().replace(/\r?\n(?:\s*\r?\n)+/g, "\n") + "\n")
    .join("\n");
}

function publishFile(tmpPath, finalPath, overwrite) {
  if (overwrite) {
    renameSync(tmpPath, finalPath);
    return;
  }
  try {
    linkSync(tmpPath, finalPath);
    unlinkSync(tmpPath);
  } catch (e) {
    if (e.code === "EEXIST") throw new Error("output already exists: " + finalPath);
    if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS") {
      try { copyFileSync(tmpPath, finalPath, constants.COPYFILE_EXCL); } catch (ce) {
        if (ce.code === "EEXIST") throw new Error("output already exists: " + finalPath);
        throw ce;
      }
      unlinkSync(tmpPath);
    } else {
      throw e;
    }
  }
}

async function probeDuration(file, probeFn) {
  const r = await probeFn("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", resolve(file)]);
  if (r.code === "ENOENT") throw new Error("ffprobe (ffmpeg) is not installed");
  if (r.code !== 0) return null;
  const sec = Number(String(r.stdout || "").trim());
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

export async function cutClips(manifest, outDir, { run = defaultRun, probe = run === defaultRun ? defaultRun : null, transcripts = {}, overwrite = false } = {}) {
  if (!Array.isArray(manifest)) throw new Error("clips manifest must be a JSON array");
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const allSources = manifest
    .map((m) => m?.source)
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => { try { return realpathSync(resolve(p)); } catch { return resolve(p); } });
  const durations = new Map();
  const results = [];
  for (const [i, clip] of manifest.entries()) {
    const segs = lookupSegments(transcripts, clip?.source);
    const problems = checkClip(clip, segs);
    const warnings = clipWarnings(clip, segs);
    const name = String(i + 1).padStart(3, "0") + "-" + (squash(clip?.short_title || "clip").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, "-") || "clip").slice(0, 40);
    if (problems.length) { results.push({ n: i + 1, name, ok: false, problems }); continue; }
    if (!existsSync(clip.source)) { results.push({ n: i + 1, name, ok: false, problems: ["source not found: " + clip.source] }); continue; }
    if (probe) {
      const key = resolve(clip.source);
      if (!durations.has(key)) durations.set(key, await probeDuration(clip.source, probe));
      const srcDur = durations.get(key);
      if (srcDur === null) {
        results.push({ n: i + 1, name, ok: false, problems: ["could not read source duration with ffprobe for " + clip.source] });
        continue;
      }
      if (clip.clip_end > srcDur + 0.05) {
        results.push({ n: i + 1, name, ok: false, problems: ["clip_end (" + clip.clip_end + "s) exceeds source duration (" + srcDur.toFixed(2) + "s)"] });
        continue;
      }
    }
    const audio = join(out, name + ".m4a");
    const capPath = join(out, name + ".srt");

    const realOut = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
    if (allSources.includes(realOut(audio)) || allSources.includes(realOut(capPath))) {
      results.push({ n: i + 1, name, ok: false, problems: ["output path matches a manifest source recording; pick a fresh output folder"] });
      continue;
    }
    if (!overwrite && (existsSync(audio) || existsSync(capPath))) {
      results.push({ n: i + 1, name, ok: false, problems: ["output already exists (use a fresh folder or pass --overwrite): " + (existsSync(audio) ? audio : capPath)] });
      continue;
    }
    const captions = srt(segs, clip.clip_start, clip.clip_end);
    if (!captions.trim()) { results.push({ n: i + 1, name, ok: false, problems: ["no overlapping transcript segments to write captions"] }); continue; }
    const suffix = ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
    const tmpAudio = join(out, "." + name + suffix + ".m4a");
    const tmpCap = join(out, "." + name + suffix + ".srt");
    let publishedAudio = false;
    try {
      const r = await run("ffmpeg", ["-v", "error", overwrite ? "-y" : "-n", "-ss", String(clip.clip_start), "-to", String(clip.clip_end), "-protocol_whitelist", "file", "-i", clip.source, "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "128k", tmpAudio]);
      if (r.code === "ENOENT") throw new Error("ffmpeg is not installed");
      if (r.code !== 0) {
        const detail = String(r.stderr || "").trim().split("\n").slice(-2).join(" | ");
        results.push({ n: i + 1, name, ok: false, problems: ["ffmpeg could not cut the clip" + (detail ? ": " + detail : "")] });
        continue;
      }
      writeFileSync(tmpCap, captions, { flag: "wx" });
      if (existsSync(tmpAudio)) {
        publishFile(tmpAudio, audio, overwrite);
        publishedAudio = true;
      }
      publishFile(tmpCap, capPath, overwrite);
      results.push({ n: i + 1, name, ok: true, audio, captions: capPath, ...(warnings.length ? { warnings } : {}) });
    } catch (e) {
      if (publishedAudio && !overwrite) rmSync(audio, { force: true });
      results.push({ n: i + 1, name, ok: false, problems: [e.message] });
    } finally {
      rmSync(tmpAudio, { force: true });
      rmSync(tmpCap, { force: true });
    }
  }
  return results;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "next") {
    const [done, total] = args.map(Number);
    if (args.length !== 2 || !(Number.isInteger(done) && Number.isInteger(total) && done >= 0 && total >= 0)) { console.error("usage: clips.mjs next <files done> <files total>"); process.exit(2); }
    console.log(JSON.stringify({ next_batch: nextBatch(done, total), ladder: LADDER }));
    return;
  }
  if (cmd !== "check" && cmd !== "cut") {
    console.error("usage: clips.mjs check <clips.json> --transcript <source>=<segments.json>... | cut <clips.json> <output folder> --transcript <source>=<segments.json>... [--overwrite] | next <done> <total>");
    process.exit(2);
  }
  const overwriteIdx = args.indexOf("--overwrite");
  const overwrite = overwriteIdx >= 0 ? (args.splice(overwriteIdx, 1), true) : false;
  const transcripts = {};
  for (let i = args.indexOf("--transcript"); i >= 0; i = args.indexOf("--transcript")) {
    const spec = args[i + 1];
    if (!spec || !spec.includes("=")) { console.error("invalid --transcript value: expected <source>=<segments.json>"); process.exit(2); }
    args.splice(i, 2);
    const eq = spec.lastIndexOf("=");
    const src = spec.slice(0, eq), file = spec.slice(eq + 1);
    if (!src || !file) { console.error("invalid --transcript value: expected <source>=<segments.json>"); process.exit(2); }
    let data;
    try { data = JSON.parse(readFileSync(file, "utf8")); } catch (e) { console.error("can't read transcript " + file + ": " + e.message); process.exit(2); }
    const segs = Array.isArray(data?.segments) ? data.segments : Array.isArray(data) ? data : null;
    if (!segs || !segs.every(validSeg)) { console.error("transcript " + file + " must contain valid { start, end, text } segment objects (start >= 0, end > start)"); process.exit(2); }
    transcripts[src] = segs;
    transcripts[resolve(src)] = segs;
  }
  const unknown = args.find((a) => a.startsWith("-"));
  if (unknown) { console.error("unknown option " + unknown); process.exit(2); }
  if (!args[0]) { console.error("missing <clips.json> path"); process.exit(2); }
  let manifest;
  try { manifest = JSON.parse(readFileSync(args[0], "utf8")); } catch (e) { console.error("can't read " + args[0] + ": " + e.message); process.exit(2); }
  if (!Array.isArray(manifest)) { console.error(args[0] + " must be a JSON array of clip objects"); process.exit(2); }
  if (cmd === "check") {
    const report = manifest.map((c, i) => {
      const segs = lookupSegments(transcripts, c?.source);
      return { n: i + 1, title: c?.short_title || null, problems: checkClip(c, segs), warnings: clipWarnings(c, segs) };
    });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.some((r) => r.problems.length) ? 3 : 0);
  }
  if (!args[1]) { console.error("cut needs an output folder"); process.exit(2); }
  const results = await cutClips(manifest, args[1], { transcripts, overwrite });
  console.log(JSON.stringify(results, null, 2));
  process.exit(results.every((r) => r.ok) ? 0 : 3);
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (isMain()) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
