#!/usr/bin/env node
// Measure the pacing of a video edit (shots, cut rate, long holds, silences) and build a new cut from the user's own
// footage to match those numbers. Works on files the user already has; it downloads nothing and overwrites nothing
// unless asked.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ff = (bin, args) => spawnSync(bin, args, { encoding: "utf8", maxBuffer: 1 << 28 });
const tail = (s) => String(s || "").trim().split("\n").slice(-3).join(" | ");
const LOCAL_ONLY = ["-protocol_whitelist", "file"];
export const MUSIC_LEVEL = 0.25;

// The real path a file has, or would have once written, so ./x.mp4, x.mp4 and a symlink to it compare equal.
const realTarget = (p) => {
  const a = resolve(p);
  try { return realpathSync(a); } catch {}
  try { return join(realpathSync(dirname(a)), basename(a)); } catch { return a; }
};
const sameFile = (a, b) => {
  if (realTarget(a) === realTarget(b)) return true;
  try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; }
};
const localFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

export function parseCuts(stderr) {
  return [...stderr.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
}

export function parseSilences(stderr) {
  const out = [];
  let start = null;
  for (const line of stderr.split("\n")) {
    const s = /silence_start: (-?[0-9.]+)/.exec(line);
    const e = /silence_end: ([0-9.]+) \| silence_duration: ([0-9.]+)/.exec(line);
    if (s) start = Math.max(0, Number(s[1]));
    if (e && start !== null) { out.push({ start, end: Number(e[1]), length: Number(e[2]) }); start = null; }
  }
  return out;
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };
const r2 = (x) => Math.round(x * 100) / 100;

export function shotsFrom(cuts, duration, { minShot = 0.12 } = {}) {
  const edges = [0, ...cuts.filter((c) => c > 0 && c < duration), duration];
  const shots = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const len = edges[i + 1] - edges[i];
    if (len < minShot && shots.length) { shots[shots.length - 1].end = edges[i + 1]; shots[shots.length - 1].length = r2(edges[i + 1] - shots[shots.length - 1].start); continue; }
    shots.push({ index: shots.length + 1, start: r2(edges[i]), end: r2(edges[i + 1]), length: r2(len) });
  }
  return shots;
}

export function stats(shots, duration, silences = []) {
  const lengths = shots.map((s) => s.length);
  const med = median(lengths);
  const thirds = [0, 1, 2].map((k) => shots.filter((s) => s.start >= (duration * k) / 3 && s.start < (duration * (k + 1)) / 3).map((s) => s.length));
  const third = (t) => (t.length ? r2(median(t)) : null);
  const buckets = { "under 1s": 0, "1-2s": 0, "2-4s": 0, "4-8s": 0, "8s and over": 0 };
  for (const l of lengths) buckets[l < 1 ? "under 1s" : l < 2 ? "1-2s" : l < 4 ? "2-4s" : l < 8 ? "4-8s" : "8s and over"]++;
  return {
    duration: r2(duration),
    shots: shots.length,
    cuts_per_minute: r2(duration ? (Math.max(0, shots.length - 1) / duration) * 60 : 0),
    mean_shot: r2(lengths.reduce((a, b) => a + b, 0) / (lengths.length || 1)),
    median_shot: r2(med),
    median_by_third: thirds.map(third),
    first_cut: shots.length > 1 ? shots[1].start : null,
    long_holds: shots.filter((s) => s.length >= 2 * med && s.length >= 1).map((s) => ({ index: s.index, start: s.start, length: s.length, at_share: r2(s.start / duration) })),
    histogram: buckets,
    silences: silences === null ? null : silences.length,
  };
}

export function compare(ref, got, { tolerance = 0.15 } = {}) {
  const near = (a, b) => b !== null && b !== undefined && (a === 0 ? b === 0 : Math.abs(b - a) / a <= tolerance);
  const checks = [
    ["cuts per minute", ref.cuts_per_minute, got.cuts_per_minute],
    ["median shot", ref.median_shot, got.median_shot],
    ...ref.median_by_third.map((m, i) => ["median shot, part " + (i + 1), m, got.median_by_third[i]]).filter(([, m]) => m !== null),
  ].map(([name, want, have]) => ({ name, want, have, ok: near(want, have) }));
  return { ok: checks.every((c) => c.ok), checks };
}

// Duration (the video stream's when it has one), and whether there is an audio stream; throws with ffprobe's message when it fails.
export function probe(video, run = ff) {
  const r = run("ffprobe", ["-v", "error", ...LOCAL_ONLY, "-show_entries", "format=duration:stream=codec_type,duration", "-of", "json", video]);
  if (r.status !== 0) throw new Error("ffprobe failed on " + video + ": " + tail(r.stderr));
  const j = JSON.parse(r.stdout);
  const v = Number((j.streams || []).find((s) => s.codec_type === "video")?.duration);
  return { duration: v > 0 ? v : Number(j.format?.duration), audio: (j.streams || []).some((s) => s.codec_type === "audio") };
}

export function analyze(video, outDir, { threshold = 0.3, frames = false, overwrite = false, run = ff } = {}) {
  if (!existsSync(video)) return { ok: false, error: "no file at " + video };
  if (existsSync(outDir) && !overwrite) return { ok: false, error: outDir + " already exists; pick a new folder or pass --overwrite" };
  let info;
  try { info = probe(video, run); } catch (e) { return { ok: false, error: e.message }; }
  if (!(info.duration > 0)) return { ok: false, error: "ffprobe could not read a duration from " + video };
  const scene = run("ffmpeg", ["-hide_banner", "-nostdin", ...LOCAL_ONLY, "-i", video, "-filter:v", "select='gt(scene," + threshold + ")',showinfo", "-an", "-f", "null", "-"]);
  if (scene.status !== 0) return { ok: false, error: "scene detection failed: " + tail(scene.stderr) };
  let silences = null;
  if (info.audio) {
    const quiet = run("ffmpeg", ["-hide_banner", "-nostdin", ...LOCAL_ONLY, "-i", video, "-vn", "-af", "silencedetect=noise=-35dB:d=0.4", "-f", "null", "-"]);
    if (quiet.status !== 0) return { ok: false, error: "silence detection failed: " + tail(quiet.stderr) };
    silences = parseSilences(quiet.stderr || "");
  }
  const shots = shotsFrom(parseCuts(scene.stderr || ""), info.duration);
  const st = stats(shots, info.duration, silences);
  let firstMade = null;
  for (let p = dirname(resolve(outDir)); !existsSync(p); p = dirname(p)) firstMade = p;
  mkdirSync(dirname(resolve(outDir)), { recursive: true });
  const staging = join(dirname(resolve(outDir)), "." + basename(resolve(outDir)) + "-" + process.pid + "-" + Date.now());
  const names = ["shots.tsv", "silences.json", "stats.json", ...(frames ? ["frames"] : [])];
  try {
    if (frames) {
      mkdirSync(join(staging, "frames"), { recursive: true });
      for (const s of shots) {
        const r = run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-ss", String((s.start + s.end) / 2), ...LOCAL_ONLY, "-i", video, "-frames:v", "1", "-vf", "scale=480:-2", join(staging, "frames", String(s.index).padStart(3, "0") + ".jpg")]);
        if (r.status !== 0) {
          if (firstMade) rmSync(firstMade, { recursive: true, force: true });
          return { ok: false, error: "the frame for shot " + s.index + " failed: " + tail(r.stderr) + "; " + outDir + " is unchanged" };
        }
      }
    }
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "shots.tsv"), "index\tstart\tend\tlength\n" + shots.map((s) => [s.index, s.start, s.end, s.length].join("\t")).join("\n") + "\n");
    writeFileSync(join(staging, "silences.json"), JSON.stringify(silences, null, 2));
    writeFileSync(join(staging, "stats.json"), JSON.stringify(st, null, 2));
    mkdirSync(outDir, { recursive: true });
    for (const n of names) {
      rmSync(join(outDir, n), { recursive: true, force: true });
      renameSync(join(staging, n), join(outDir, n));
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { ok: true, out: outDir, audio: info.audio, ...st };
}

export function readEdl(text) {
  return text.split("\n").map((l, i) => [l.replace(/\r$/, ""), i + 1]).filter(([l]) => l.trim() && !l.startsWith("#")).map(([l, line]) => {
    const [src, a, b, caption = ""] = l.split("\t");
    const inS = Number(a), outS = Number(b);
    if (!src || !(inS >= 0) || !(outS > inS)) throw new Error("EDL line " + line + ": need source<TAB>in<TAB>out[<TAB>caption] with in of zero or more and out after it");
    return { src, in: inS, out: outS, caption };
  });
}

// audio[i] says whether clip i has an audio stream; a clip without one gets silence of its own length.
export function buildArgs(edl, output, { size = "1920x1080", music = null, captionDir = null, audio = edl.map(() => true), overwrite = false } = {}) {
  const [w, h] = size.split("x").map(Number);
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin", overwrite ? "-y" : "-n"];
  edl.forEach((s) => args.push("-ss", String(s.in), "-t", String(r2(s.out - s.in)), ...LOCAL_ONLY, "-i", s.src));
  if (music) args.push(...LOCAL_ONLY, "-i", music);
  const total = edl.reduce((n, s) => n + (s.out - s.in), 0);
  const fmt = ",asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
  const parts = edl.map((s, i) => {
    const d = r2(s.out - s.in);
    let f = "[" + i + ":v]scale=" + w + ":" + h + ":force_original_aspect_ratio=increase,crop=" + w + ":" + h + ",setsar=1,fps=30";
    if (s.caption && captionDir) f += ",drawtext=textfile='" + join(captionDir, "c" + i + ".txt") + "':expansion=none:fontcolor=white:fontsize=" + Math.round(h / 18) + ":borderw=3:bordercolor=black:x=(w-text_w)/2:y=h*0.78";
    return f + "[v" + i + "];" + (audio[i] ? "[" + i + ":a]apad,atrim=0:" + d : "anullsrc=r=48000:cl=stereo,atrim=0:" + d) + fmt + "[a" + i + "]";
  });
  let filter = parts.join(";") + ";" + edl.map((_, i) => "[v" + i + "][a" + i + "]").join("") + "concat=n=" + edl.length + ":v=1:a=1[v]" + (music ? "[speech]" : "[a]");
  if (music) filter += ";[" + edl.length + ":a]volume=" + MUSIC_LEVEL + ",atrim=0:" + r2(total) + ",afade=t=out:st=" + r2(Math.max(0, total - 1)) + ":d=1" + fmt + "[bed];[speech][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]";
  args.push("-filter_complex", filter, "-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "160k");
  args.push("-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", output);
  return args;
}

// Checks every shot against its clip's length and the music for sound, then renders; never overwrites unless asked.
export function build(edl, out, { size = "1920x1080", music = null, overwrite = false, run = ff } = {}) {
  if (!out) return { ok: false, error: "give the new output file" };
  if (!edl.length) return { ok: false, error: "the edit list is empty" };
  const inputs = [...edl.map((s) => s.src), ...(music ? [music] : [])];
  const remote = inputs.find((p) => !localFile(p));
  if (remote) return { ok: false, error: remote + " is not a local file; the edit list and --music take files on this machine only" };
  if (inputs.some((p) => sameFile(p, out) || sameFile(resolve(p), out))) return { ok: false, error: out + " is one of the inputs; give the cut a new name" };
  if (existsSync(out) && !overwrite) return { ok: false, error: out + " already exists; pick a new name or pass --overwrite" };
  const shots = edl.map((s) => ({ ...s, src: resolve(s.src) }));
  const bed = music ? resolve(music) : null;
  const audio = [];
  try {
    for (const [i, s] of edl.entries()) {
      const p = probe(shots[i].src, run);
      if (p.duration > 0 && (!(s.in < p.duration) || s.out > p.duration + 0.05)) return { ok: false, error: "shot " + (i + 1) + ": " + s.src + " is " + r2(p.duration) + " s long, so " + s.in + " to " + s.out + " runs past its end" };
      audio.push(p.audio);
    }
    if (bed && !probe(bed, run).audio) return { ok: false, error: music + " has no audio stream" };
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const captionDir = mkdtempSync(join(tmpdir(), "edit-captions-"));
  try {
    shots.forEach((s, i) => s.caption && writeFileSync(join(captionDir, "c" + i + ".txt"), s.caption));
    const r = run("ffmpeg", buildArgs(shots, out, { size, music: bed, captionDir, audio, overwrite }));
    if (r.status !== 0) return { ok: false, error: "ffmpeg failed: " + String(r.stderr || "").slice(-1500) };
  } finally {
    rmSync(captionDir, { recursive: true, force: true });
  }
  return { ok: true, output: out, shots: edl.length, silent_clips: audio.filter((x) => !x).length };
}

function main() {
  const [cmd, ...a] = process.argv.slice(2);
  const get = (n, d) => { const i = a.indexOf("--" + n); if (i < 0) return d; const v = a[i + 1]; a.splice(i, 2); return v; };
  const bool = (n) => { const i = a.indexOf("--" + n); if (i < 0) return false; a.splice(i, 1); return true; };
  const fail = (msg) => { console.error(msg); process.exit(1); };
  if (cmd === "analyze") {
    const threshold = Number(get("threshold", 0.3)), frames = bool("frames"), overwrite = bool("overwrite");
    const [video, out] = a;
    const r = analyze(video, out || "analysis", { threshold, frames, overwrite });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "build") {
    const size = get("size", "1920x1080"), music = get("music", null), overwrite = bool("overwrite");
    const [edlFile, out] = a;
    let edl;
    try { edl = readEdl(readFileSync(edlFile, "utf8")); } catch (e) { fail(e.message); }
    const r = build(edl, out, { size, music, overwrite });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "compare") {
    const tolerance = Number(get("tolerance", 0.15));
    const [ref, got] = a.map((f) => JSON.parse(readFileSync(f, "utf8")));
    const r = compare(ref, got, { tolerance });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else {
    console.error("usage: edit.mjs analyze <video> <new out dir> [--threshold 0.3] [--frames] [--overwrite] | build <edl.tsv> <out.mp4> [--size 1080x1920] [--music bed.mp3] [--overwrite] | compare <reference stats.json> <new stats.json>");
    process.exit(2);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
