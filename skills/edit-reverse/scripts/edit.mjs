#!/usr/bin/env node
// Measure the pacing of a video edit (shots, cut rate, long holds, silences) and build a new cut from the user's own
// footage to match those numbers. Works on files the user already has; it downloads nothing and overwrites nothing
// unless asked.
import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ff = (bin, args) => spawnSync(bin, args, { encoding: "utf8", maxBuffer: 1 << 28 });
const tail = (s) => String(s || "").trim().split("\n").slice(-3).join(" | ");
const LOCAL_ONLY = ["-protocol_whitelist", "file"];
export const MUSIC_LEVEL = 0.25;

// Escape a file path for FFmpeg's two-level filter_complex option parser inside single quotes.
function escapeFilterPath(p) {
  return String(p)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "'\\\\''")
    .replace(/:/g, "\\:")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function parseSize(size) {
  const m = /^(\d+)x(\d+)$/.exec(String(size || ""));
  if (!m) throw new Error("size must be WxH with positive even integers (e.g. 1920x1080 or 1080x1920), got " + JSON.stringify(size));
  const w = Number(m[1]), h = Number(m[2]);
  if (!(w >= 2 && h >= 2 && w % 2 === 0 && h % 2 === 0)) throw new Error("size width and height must be positive even integers, got " + JSON.stringify(size));
  return [w, h];
}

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
    if (len < minShot && shots.length) {
      shots[shots.length - 1].end = r2(edges[i + 1]);
      shots[shots.length - 1].length = r2(edges[i + 1] - shots[shots.length - 1].start);
      continue;
    }
    shots.push({ index: shots.length + 1, start: r2(edges[i]), end: r2(edges[i + 1]), length: r2(len) });
  }
  if (shots.length > 1 && shots[0].length < minShot) {
    shots[1].start = 0;
    shots[1].length = r2(shots[1].end);
    shots.shift();
    shots.forEach((s, idx) => { s.index = idx + 1; });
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

function assertStats(obj, label) {
  const okNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (
    !obj || typeof obj !== "object" || Array.isArray(obj) ||
    !okNum(obj.cuts_per_minute) || !okNum(obj.median_shot) ||
    !Array.isArray(obj.median_by_third) || obj.median_by_third.length !== 3 ||
    !obj.median_by_third.every((v) => v === null || okNum(v))
  ) {
    throw new Error(label + " is not a stats.json from analyze");
  }
}

export function compare(ref, got, { tolerance = 0.15 } = {}) {
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error("tolerance must be a finite number >= 0");
  assertStats(ref, "reference stats");
  assertStats(got, "new stats");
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
  const r = run("ffprobe", ["-v", "error", ...LOCAL_ONLY, "-show_entries", "format=duration:stream=codec_type,duration:stream_disposition=attached_pic", "-of", "json", video]);
  if (r.error?.code === "ENOENT") throw new Error("ffprobe is not installed (install ffmpeg/ffprobe on PATH)");
  if (r.status !== 0) throw new Error("ffprobe failed on " + video + ": " + (tail(r.stderr) || r.error?.message || "exit " + r.status));
  const j = JSON.parse(r.stdout);
  const streams = j.streams || [];
  const timeline = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const duration = Number(timeline?.duration);
  return { duration: duration > 0 ? duration : Number(j.format?.duration), video: !!timeline, audio: streams.some((s) => s.codec_type === "audio") };
}

export function analyze(video, outDir = "analysis", { threshold = 0.3, frames = false, overwrite = false, run = ff } = {}) {
  if (!video) return { ok: false, error: "give the video file to analyze" };
  if (!outDir || typeof outDir !== "string") outDir = "analysis";
  if (!(Number.isFinite(threshold) && threshold > 0 && threshold < 1)) return { ok: false, error: "threshold must be a number between 0 and 1" };
  if (!existsSync(video)) return { ok: false, error: "no file at " + video };
  const realVid = realTarget(video);
  const realOut = realTarget(outDir);
  if (realOut === resolve(".")) return { ok: false, error: "refusing to use current working directory (.) as output folder; choose a dedicated folder" };
  if (realVid === realOut || realVid.startsWith(realOut + "/") || realVid.startsWith(realOut + "\\")) return { ok: false, error: "input video " + video + " lives inside output folder " + outDir + "; choose a separate output folder" };
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) return { ok: false, error: outDir + " exists and is not a directory" };
    if (!overwrite) return { ok: false, error: outDir + " already exists; pick a new folder or pass --overwrite" };
    for (const reserved of ["shots.tsv", "silences.json", "stats.json"]) {
      const rp = join(outDir, reserved);
      if (existsSync(rp) && statSync(rp).isDirectory()) return { ok: false, error: "unexpected directory at reserved output path " + rp };
    }
    if (frames && existsSync(join(outDir, "frames")) && !statSync(join(outDir, "frames")).isDirectory()) {
      return { ok: false, error: "unexpected non-directory at " + join(outDir, "frames") };
    }
  }
  let info;
  try { info = probe(video, run); } catch (e) { return { ok: false, error: e.message }; }
  if (!info.video) return { ok: false, error: video + " has no video stream (cover art does not count)" };
  if (!(info.duration > 0)) return { ok: false, error: "ffprobe could not read a duration from " + video };
  const scene = run("ffmpeg", ["-hide_banner", "-nostdin", ...LOCAL_ONLY, "-i", video, "-map", "0:V:0", "-filter:v", "select='gt(scene," + threshold + ")',showinfo", "-an", "-f", "null", "-"]);
  if (scene.error?.code === "ENOENT") return { ok: false, error: "ffmpeg is not installed (install ffmpeg/ffprobe on PATH)" };
  if (scene.status !== 0) return { ok: false, error: "scene detection failed: " + (tail(scene.stderr) || scene.error?.message || "exit " + scene.status) };
  let silences = null;
  if (info.audio) {
    const quiet = run("ffmpeg", ["-hide_banner", "-nostdin", ...LOCAL_ONLY, "-i", video, "-vn", "-af", "silencedetect=noise=-35dB:d=0.4", "-f", "null", "-"]);
    if (quiet.error?.code === "ENOENT") return { ok: false, error: "ffmpeg is not installed" };
    if (quiet.status !== 0) return { ok: false, error: "silence detection failed: " + (tail(quiet.stderr) || quiet.error?.message || "exit " + quiet.status) };
    silences = parseSilences(quiet.stderr || "");
  }
  const shots = shotsFrom(parseCuts(scene.stderr || ""), info.duration);
  const st = { ...stats(shots, info.duration, silences), threshold };
  let firstMade = null;
  const createdParents = [];
  for (let p = dirname(resolve(outDir)); !existsSync(p) && p !== dirname(p); p = dirname(p)) createdParents.push(p);
  mkdirSync(dirname(resolve(outDir)), { recursive: true });
  const staging = mkdtempSync(join(dirname(resolve(outDir)), "." + basename(resolve(outDir)) + "-"));
  const reportFiles = ["shots.tsv", "silences.json", "stats.json"];
  const FRAME_MANIFEST = ".edit-reverse-frames.json";
  let published = false;
  try {
    const framesOut = join(outDir, "frames");
    if (existsSync(framesOut) && lstatSync(framesOut).isSymbolicLink()) {
      return { ok: false, error: framesOut + " is a symlink; refusing to modify frames folder" };
    }
    const generated = [];
    if (frames) {
      mkdirSync(join(staging, "frames"));
      for (const s of shots) {
        const fname = String(s.index).padStart(3, "0") + ".jpg";
        const frame = join(staging, "frames", fname);
        const r = run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-ss", String((s.start + s.end) / 2), ...LOCAL_ONLY, "-i", video, "-map", "0:V:0", "-frames:v", "1", "-vf", "scale=480:-2", frame]);
        if (r.status !== 0) {
          return { ok: false, error: "the frame for shot " + s.index + " failed: " + (tail(r.stderr) || r.error?.message || "exit " + r.status) + "; " + outDir + " is unchanged" };
        }
        const file = lstatSync(frame, { throwIfNoEntry: false });
        if (!file?.isFile() || !file.size) return { ok: false, error: "missing or empty frame for shot " + s.index + "; " + outDir + " is unchanged" };
        const decoded = run("ffmpeg", ["-v", "error", "-nostdin", "-xerror", "-err_detect", "explode", "-f", "mjpeg", ...LOCAL_ONLY, "-i", frame, "-abort_on", "empty_output", "-f", "null", "-"]);
        if (decoded.status !== 0) return { ok: false, error: "cannot decode frame for shot " + s.index + "; " + outDir + " is unchanged" };
        generated.push(fname);
      }
    }
    writeFileSync(join(staging, "shots.tsv"), "index\tstart\tend\tlength\n" + shots.map((s) => [s.index, s.start, s.end, s.length].join("\t")).join("\n") + "\n");
    writeFileSync(join(staging, "silences.json"), JSON.stringify(silences, null, 2));
    writeFileSync(join(staging, "stats.json"), JSON.stringify(st, null, 2));
    mkdirSync(outDir, { recursive: true });
    for (const n of reportFiles) {
      renameSync(join(staging, n), join(outDir, n));
    }
    const readOwnedFrames = () => {
      const mp = join(framesOut, FRAME_MANIFEST);
      if (!existsSync(mp)) return null;
      try {
        const parsed = JSON.parse(readFileSync(mp, "utf8"));
        if (parsed?.generator !== "edit-reverse" || !Array.isArray(parsed.files)) return null;
        return parsed.files.filter((f) => typeof f === "string" && /^\d{3,}\.jpg$/.test(f) && basename(f) === f);
      } catch {
        return null;
      }
    };
    if (frames) {
      mkdirSync(framesOut, { recursive: true });
      const prevOwned = readOwnedFrames();
      if (prevOwned) {
        for (const entry of prevOwned) rmSync(join(framesOut, entry), { force: true });
      } else {
        for (const entry of readdirSync(framesOut)) {
          if (/^\d{3,}\.jpg$/.test(entry)) unlinkSync(join(framesOut, entry));
        }
      }
      for (const entry of readdirSync(join(staging, "frames"))) {
        renameSync(join(staging, "frames", entry), join(framesOut, entry));
      }
      writeFileSync(join(framesOut, FRAME_MANIFEST), JSON.stringify({ generator: "edit-reverse", files: generated }) + "\n");
    } else if (existsSync(framesOut) && !lstatSync(framesOut).isSymbolicLink() && statSync(framesOut).isDirectory()) {
      const prevOwned = readOwnedFrames();
      if (prevOwned) {
        for (const entry of prevOwned) rmSync(join(framesOut, entry), { force: true });
        rmSync(join(framesOut, FRAME_MANIFEST), { force: true });
        try { rmdirSync(framesOut); } catch {}
      }
    }
    published = true;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (!published) {
      for (const d of createdParents) { try { rmdirSync(d); } catch {} }
    }
  }
  return { ok: true, out: outDir, audio: info.audio, ...st };
}

export function readEdl(text) {
  return text.split("\n").map((l, i) => [l.replace(/\r$/, ""), i + 1]).filter(([l]) => l.trim() && !l.startsWith("#")).map(([l, line]) => {
    const cols = l.split("\t");
    const src = (cols[0] ?? "").trim();
    const a = (cols[1] ?? "").trim();
    const b = (cols[2] ?? "").trim();
    const caption = cols.length > 3 ? cols.slice(3).join("\t") : "";
    const inS = a === "" ? NaN : Number(a);
    const outS = b === "" ? NaN : Number(b);
    if (!src || !Number.isFinite(inS) || !Number.isFinite(outS) || !(inS >= 0) || !(outS > inS)) {
      throw new Error("EDL line " + line + ": need source<TAB>in<TAB>out[<TAB>caption] with finite numeric in (>= 0) and out (> in)");
    }
    if (outS - inS < 0.05) throw new Error("EDL line " + line + ": shot must be at least 0.05 s long");
    return { src, in: inS, out: outS, caption };
  });
}

// audio[i] says whether clip i has an audio stream; a clip without one gets silence of its own length.
export function buildArgs(edl, output, { size = "1920x1080", music = null, font = null, captionDir = null, audio = edl.map(() => true), overwrite = false } = {}) {
  const [w, h] = parseSize(size);
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin", overwrite ? "-y" : "-n"];
  edl.forEach((s) => args.push("-ss", String(s.in), "-t", String(r2(s.out - s.in)), ...LOCAL_ONLY, "-i", s.src));
  if (music) args.push(...LOCAL_ONLY, "-i", music);
  const total = edl.reduce((n, s) => n + (s.out - s.in), 0);
  const fmt = ",asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
  const fontOpt = font ? ":fontfile='" + escapeFilterPath(resolve(font)) + "'" : "";
  const parts = edl.map((s, i) => {
    const d = r2(s.out - s.in);
    let f = "[" + i + ":V:0]scale=" + w + ":" + h + ":force_original_aspect_ratio=increase,crop=" + w + ":" + h + ",setsar=1,fps=30";
    if (s.caption && captionDir) f += ",drawtext=textfile='" + escapeFilterPath(join(captionDir, "c" + i + ".txt")) + "'" + fontOpt + ":expansion=none:fontcolor=white:fontsize=" + Math.max(16, Math.round(Math.min(w, h) / 22)) + ":borderw=3:bordercolor=black:x=(w-text_w)/2:y=h*0.78";
    return f + "[v" + i + "];" + (audio[i] ? "[" + i + ":a]apad,atrim=0:" + d : "anullsrc=r=48000:cl=stereo,atrim=0:" + d) + fmt + "[a" + i + "]";
  });
  let filter = parts.join(";") + ";" + edl.map((_, i) => "[v" + i + "][a" + i + "]").join("") + "concat=n=" + edl.length + ":v=1:a=1[v]" + (music ? "[speech]" : "[a]");
  if (music) filter += ";[" + edl.length + ":a]volume=" + MUSIC_LEVEL + ",atrim=0:" + r2(total) + ",afade=t=out:st=" + r2(Math.max(0, total - 1)) + ":d=1" + fmt + "[bed];[speech][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]";
  args.push("-filter_complex", filter, "-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "160k");
  args.push("-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", output);
  return args;
}

// Checks every shot against its clip's length and the music for sound, then renders to a sibling staging file
// before publishing to out; never overwrites an existing output unless asked, and never clobbers on failure.
function publishOut(stagingOut, outResolved, overwrite) {
  if (overwrite) { renameSync(stagingOut, outResolved); return; }
  try {
    linkSync(stagingOut, outResolved);
    unlinkSync(stagingOut);
  } catch (e) {
    if (e.code === "EEXIST") throw new Error(outResolved + " appeared while rendering; pick a new name or pass --overwrite");
    if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS") {
      try { copyFileSync(stagingOut, outResolved, constants.COPYFILE_EXCL); } catch (ce) {
        if (ce.code === "EEXIST") throw new Error(outResolved + " appeared while rendering; pick a new name or pass --overwrite");
        throw ce;
      }
      unlinkSync(stagingOut);
    } else {
      throw e;
    }
  }
}

export function build(edl, out, { size = "1920x1080", music = null, font = null, references = [], overwrite = false, run = ff } = {}) {
  if (!out) return { ok: false, error: "give the new output file" };
  if (!edl.length) return { ok: false, error: "the edit list is empty" };
  try { parseSize(size); } catch (e) { return { ok: false, error: e.message }; }
  if (font && !localFile(font)) return { ok: false, error: "font file not found: " + font };
  const inputs = [...edl.map((s) => s.src), ...(music ? [music] : [])];
  const remote = inputs.find((p) => !localFile(p));
  if (remote) return { ok: false, error: remote + " is not a local file; the edit list and --music take files on this machine only" };
  const refs = Array.isArray(references) ? references.filter(Boolean) : [];
  for (const refFile of refs) {
    if (!localFile(refFile)) return { ok: false, error: "reference file not found: " + refFile };
    if (sameFile(out, refFile) || sameFile(resolve(out), refFile)) return { ok: false, error: out + " matches reference " + refFile + "; refusing to overwrite the reference video" };
    const bad = inputs.find((p) => sameFile(p, refFile) || sameFile(resolve(p), refFile));
    if (bad) return { ok: false, error: bad + " matches reference " + refFile + "; nothing from the reference may enter the new video" };
  }
  if (inputs.some((p) => sameFile(p, out) || sameFile(resolve(p), out))) return { ok: false, error: out + " is one of the inputs; give the cut a new name" };
  if (existsSync(out) && !overwrite) return { ok: false, error: out + " already exists; pick a new name or pass --overwrite" };
  const shots = edl.map((s) => ({ ...s, src: resolve(s.src) }));
  const bed = music ? resolve(music) : null;
  const audio = [];
  try {
    for (const [i, s] of edl.entries()) {
      const p = probe(shots[i].src, run);
      if (!p.video) return { ok: false, error: "shot " + (i + 1) + ": " + s.src + " has no video stream (cover art does not count)" };
      if (p.duration > 0 && (!(s.in < p.duration) || s.out > p.duration + 0.05)) return { ok: false, error: "shot " + (i + 1) + ": " + s.src + " is " + r2(p.duration) + " s long, so " + s.in + " to " + s.out + " runs past its end" };
      audio.push(p.audio);
    }
    if (bed && !probe(bed, run).audio) return { ok: false, error: music + " has no audio stream" };
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const captionDir = mkdtempSync(join(tmpdir(), "edit-captions-"));
  const outResolved = resolve(out);
  const outParent = dirname(outResolved);
  const createdParents = [];
  for (let p = outParent; !existsSync(p) && p !== dirname(p); p = dirname(p)) createdParents.push(p);
  mkdirSync(outParent, { recursive: true });
  const stagingOut = join(outParent, "." + basename(outResolved) + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8) + ".mp4");
  let published = false;
  try {
    shots.forEach((s, i) => s.caption && writeFileSync(join(captionDir, "c" + i + ".txt"), s.caption));
    const r = run("ffmpeg", buildArgs(shots, stagingOut, { size, music: bed, font, captionDir, audio, overwrite: true }));
    if (r.error?.code === "ENOENT") return { ok: false, error: "ffmpeg is not installed (install ffmpeg/ffprobe on PATH)" };
    if (r.status !== 0) return { ok: false, error: "ffmpeg failed: " + String(r.stderr || r.error?.message || "exit " + r.status).slice(-1500) };
    if (!existsSync(stagingOut)) return { ok: false, error: "ffmpeg exited 0 without creating output file" };
    const check = run("ffmpeg", ["-v", "error", "-nostdin", "-xerror", ...LOCAL_ONLY, "-i", stagingOut, "-map", "0:V:0", "-frames:v", "1", "-abort_on", "empty_output", "-f", "null", "-"]);
    if (check.status !== 0) return { ok: false, error: "no decodable video frame in the rendered cut: " + (tail(check.stderr) || check.error?.message || "exit " + check.status) };
    try { publishOut(stagingOut, outResolved, overwrite); published = true; } catch (e) { return { ok: false, error: e.message }; }
  } finally {
    rmSync(captionDir, { recursive: true, force: true });
    rmSync(stagingOut, { force: true });
    if (!published) {
      for (const d of createdParents) { try { rmdirSync(d); } catch {} }
    }
  }
  return { ok: true, output: out, shots: edl.length, silent_clips: audio.filter((x) => !x).length };
}

export function parseSub(argv, { valueFlags = [], boolFlags = [], multiFlags = [] } = {}) {
  const values = {}, flags = {}, multi = {}, pos = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      if (boolFlags.includes(name)) {
        if (eq >= 0) throw new Error("--" + name + " does not take a value");
        flags[name] = true;
      } else if (multiFlags.includes(name)) {
        const val = eq >= 0 ? tok.slice(eq + 1) : (i + 1 < argv.length ? argv[++i] : null);
        if (val === null) throw new Error("missing value for --" + name);
        (multi[name] ||= []).push(val);
      } else if (valueFlags.includes(name)) {
        if (eq >= 0) values[name] = tok.slice(eq + 1);
        else if (i + 1 < argv.length) values[name] = argv[++i];
        else throw new Error("missing value for --" + name);
      } else {
        throw new Error("unknown option --" + name);
      }
    } else if (tok.startsWith("-") && tok.length > 1) {
      throw new Error("unknown option " + tok);
    } else {
      pos.push(tok);
    }
  }
  return { values, flags, multi, pos };
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const usage = "usage: edit.mjs analyze <video> <new out dir> [--threshold 0.3] [--frames] [--overwrite] | build <edl.tsv> <out.mp4> [--size 1920x1080] [--music bed.mp3] [--font font.ttf] [--overwrite] | compare <reference stats.json> <new stats.json> [--tolerance 0.15]";
  const fail = (msg, code = 1) => { console.error(msg); process.exit(code); };
  if (cmd === "analyze") {
    let p;
    try { p = parseSub(rest, { valueFlags: ["threshold"], boolFlags: ["frames", "overwrite"] }); } catch (e) { fail(e.message, 2); }
    const threshold = Number(p.values.threshold ?? 0.3), frames = Boolean(p.flags.frames), overwrite = Boolean(p.flags.overwrite);
    const [video, out] = p.pos;
    if (!video || p.pos.length > 2) fail(usage, 2);
    if (!(Number.isFinite(threshold) && threshold > 0 && threshold < 1)) fail("threshold must be a number between 0 and 1", 2);
    const r = analyze(video, out || "analysis", { threshold, frames, overwrite });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "build") {
    let p;
    try { p = parseSub(rest, { valueFlags: ["size", "music", "font"], multiFlags: ["reference"], boolFlags: ["overwrite"] }); } catch (e) { fail(e.message, 2); }
    const size = p.values.size ?? "1920x1080", music = p.values.music ?? null, font = p.values.font ?? null, references = p.multi.reference || [], overwrite = Boolean(p.flags.overwrite);
    const [edlFile, out] = p.pos;
    if (p.pos.length !== 2) fail(usage, 2);
    let edl;
    try { edl = readEdl(readFileSync(edlFile, "utf8")); } catch (e) { fail(e.message, 2); }
    const r = build(edl, out, { size, music, font, references, overwrite });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "compare") {
    let p;
    try { p = parseSub(rest, { valueFlags: ["tolerance"] }); } catch (e) { fail(e.message, 2); }
    const tolerance = Number(p.values.tolerance ?? 0.15);
    if (p.pos.length !== 2) fail(usage, 2);
    if (!(Number.isFinite(tolerance) && tolerance >= 0)) fail("tolerance must be a finite number >= 0", 2);
    let ref, got, r;
    try {
      [ref, got] = p.pos.map((f) => JSON.parse(readFileSync(f, "utf8")));
      r = compare(ref, got, { tolerance });
    } catch (e) { fail(e.message, 2); }
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else {
    console.error(usage);
    process.exit(2);
  }
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } };
if (isMain()) main();
