#!/usr/bin/env node
// Frame-accurate clips with ffmpeg (re-encoded, never stream-copied), an optional paid transcription of a clip's
// audio, and a check that a clip's transcript starts and ends on the words the user wanted.
import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function seconds(t) {
  if (typeof t === "number") return t;
  const s = String(t).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (!m) throw new Error("not a time: " + t + " (use seconds, mm:ss or hh:mm:ss)");
  if (Number(m[3]) >= 60 || (m[1] !== undefined && Number(m[2]) >= 60)) throw new Error("not a time: " + t + " (seconds, and minutes after hours, go up to 59)");
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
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

export const VERTICAL = "crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)',scale=1080:1920,setsar=1";

// duration is the source's length when known: an end past it is refused, and only the tail padding is trimmed to fit.
export function cutArgs(input, start, end, output, { pre = 0.4, tail = 0.5, vertical = false, overwrite = false, duration = null } = {}) {
  if (sameFile(output, input)) throw new Error(output + " is the input file; give the clip a new name");
  const s = seconds(start), e = seconds(end);
  const ok = (x) => Number.isFinite(x) && x >= 0;
  const length = Number.isFinite(duration) && duration > 0 ? duration : null;
  if (!ok(s) || !ok(e)) throw new Error("the start and end must be times of zero or more");
  if (!(e > s)) throw new Error("the end must come after the start");
  if (!ok(pre) || !ok(tail)) throw new Error("--pre and --tail must be numbers of zero or more");
  if (length !== null && e > length + 0.05) throw new Error("the source is " + length.toFixed(2) + " s long, so an end at " + e + " s is past it");
  const from = Math.max(0, s - pre);
  const to = length === null ? e + tail : Math.min(e + tail, length);
  const safeIn = /^[-]|^[^/\\]+:/.test(String(input)) ? resolve(input) : input;
  const args = ["-hide_banner", "-loglevel", "error", overwrite ? "-y" : "-n", "-ss", from.toFixed(3), "-t", (to - from).toFixed(3), "-protocol_whitelist", "file", "-i", safeIn];
  if (vertical) args.push("-vf", VERTICAL);
  args.push("-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output);
  return { args, from, to, length: to - from };
}

function publishAtomically(tmpPath, absOut, overwrite) {
  if (overwrite) {
    renameSync(tmpPath, absOut);
    return;
  }
  try {
    linkSync(tmpPath, absOut);
    unlinkSync(tmpPath);
  } catch (e) {
    if (e.code === "EEXIST") throw new Error(absOut + " appeared while running; nothing was written over it");
    if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS") {
      try { copyFileSync(tmpPath, absOut, constants.COPYFILE_EXCL); } catch (ce) {
        if (ce.code === "EEXIST") throw new Error(absOut + " appeared while running; nothing was written over it");
        throw ce;
      }
      unlinkSync(tmpPath);
    } else {
      throw e;
    }
  }
}

// Sends one audio file to OpenAI's transcription endpoint and writes the text only when the request succeeds.
// Real network calls (default fetch) fail closed unless yes: true is explicitly passed.
export async function transcribe(audio, out, { model = "gpt-transcribe", overwrite = false, fetchFn = fetch, yes = false, key = (process.env.OPENAI_API_KEY || "").trim() } = {}) {
  if (!existsSync(audio)) return { ok: false, error: "no file at " + audio };
  if (sameFile(audio, out)) return { ok: false, error: out + " is the input audio; give the transcript a new name" };
  if (existsSync(out) && !overwrite) return { ok: false, error: out + " already exists; pick a new name or pass --overwrite" };
  const bytes = statSync(audio).size;
  const plan = { audio: basename(audio), bytes, out: resolve(out), model, uploads_to: "api.openai.com" };
  if (bytes > MAX_UPLOAD_BYTES) return { ok: false, plan, error: basename(audio) + " is " + bytes + " bytes, over OpenAI's 25 MB upload limit; transcribe only a short clip" };
  if (!key) return { ok: false, plan, error: "OPENAI_API_KEY is not set" };
  if (!yes) return { ok: false, needs_yes: true, plan, error: "nothing was uploaded: transcribing " + basename(audio) + " (" + bytes + " bytes) is a paid call to " + model + " at api.openai.com; ask the user, then rerun with --yes" };
  const absOut = resolve(out);
  try { mkdirSync(dirname(absOut), { recursive: true }); } catch (e) { return { ok: false, error: "could not create output folder: " + e.message }; }
  const form = new FormData();
  form.append("file", new Blob([readFileSync(audio)]), basename(audio));
  form.append("model", model);
  form.append("response_format", /4o-transcribe/i.test(model) ? "json" : "text");
  let res, body;
  try {
    res = await fetchFn("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + key }, body: form, signal: AbortSignal.timeout(120000) });
    body = await res.text();
  } catch (e) {
    return { ok: false, error: "the transcription request failed (" + e.message + "); nothing was written" };
  }
  if (!res.ok) {
    let code = "";
    try { code = JSON.parse(body).error?.code || ""; } catch {}
    return { ok: false, error: "the transcription request failed with HTTP " + res.status + (code ? " (" + code + ")" : "") + "; nothing was written" };
  }
  let text = body;
  if (body.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(body);
      if (typeof parsed?.text === "string") text = parsed.text;
    } catch {}
  }
  const tmp = join(dirname(absOut), "." + basename(absOut) + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8));
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    if (process.platform !== "win32") { try { chmodSync(tmp, 0o600); } catch {} }
    publishAtomically(tmp, absOut, overwrite);
  } catch (e) {
    rmSync(tmp, { force: true });
    const msg = /appeared while running/.test(e.message) ? out + " appeared while the request ran; nothing was written over it" : "could not write " + out + ": " + e.message;
    return { ok: false, error: msg };
  }
  return { ok: true, out, model, characters: text.length };
}

const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const norm = (s) => String(s).normalize("NFKC").toLowerCase().replace(/(?<=[\p{L}\p{N}])['\u2018\u2019](?=[\p{L}\p{N}])/gu, "").replace(/\p{P}+/gu, " ").split(/\s+/).filter(Boolean);

export function checkTranscript(text, { first = "", last = "" } = {}) {
  const got = norm(text);
  const f = norm(first), l = norm(last);
  if (String(first).trim() && !f.length) return { ok: false, words: got.length, problems: ["--first must contain at least one word (not punctuation alone)"] };
  if (String(last).trim() && !l.length) return { ok: false, words: got.length, problems: ["--last must contain at least one word (not punctuation alone)"] };
  if (!f.length && !l.length) return { ok: false, words: got.length, problems: ["give the words the clip should start or end on (--first, --last); with neither there is nothing to check"] };
  const joined = got.join(""), fj = f.join(""), lj = l.join("");
  const starts = f.every((w, i) => got[i] === w) || (UNSPACED.test(fj) && joined.startsWith(fj));
  const ends = l.every((w, i) => got[got.length - l.length + i] === w) || (UNSPACED.test(lj) && joined.endsWith(lj));
  const problems = [];
  if (f.length && !starts) problems.push("starts with \"" + got.slice(0, f.length + 2).join(" ") + "\", expected \"" + f.join(" ") + "\": move the start earlier (or later if extra words came in)");
  if (l.length && !ends) problems.push("ends with \"" + got.slice(-l.length - 2).join(" ") + "\", expected \"" + l.join(" ") + "\": move the end later (or earlier if extra words came in)");
  return { ok: problems.length === 0, words: got.length, problems };
}

export function parseSubArgs(argv, { valueFlags = [], boolFlags = [] } = {}) {
  const values = {};
  const flags = {};
  const pos = [];
  let literalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (literalOnly) { pos.push(a); continue; }
    if (a === "--") { literalOnly = true; continue; }
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (boolFlags.includes(name)) {
        flags[name] = true;
      } else if (valueFlags.includes(name)) {
        if (i + 1 >= argv.length) throw new Error(a + " needs a value");
        const v = argv[++i];
        if (v.startsWith("--")) throw new Error(a + " needs a value");
        values[name] = v;
      } else {
        throw new Error("unknown option " + a);
      }
    } else if (a.startsWith("-") && a.length > 1) {
      throw new Error("unknown option " + a);
    } else {
      pos.push(a);
    }
  }
  return { values, flags, pos };
}

function probeMedia(file) {
  const abs = resolve(file);
  const d = spawnSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "csv=p=0", abs], { encoding: "utf8" });
  if (d.error?.code === "ENOENT") return { missing: true };
  if (d.status !== 0) return { error: String(d.stderr || d.error?.message || "probe failed").trim() };
  let duration = Number(String(d.stdout).trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    const s = spawnSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "stream=duration", "-of", "csv=p=0", abs], { encoding: "utf8" });
    if (s.status === 0) {
      const nums = String(s.stdout).split(/\r?\n/).map((v) => Number(v.trim())).filter((n) => Number.isFinite(n) && n > 0);
      if (nums.length) duration = Math.max(...nums);
    }
  }
  const v = spawnSync("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-select_streams", "v:0", "-show_entries", "stream=codec_type,avg_frame_rate", "-of", "csv=p=0", abs], { encoding: "utf8" });
  const outStr = String(v.stdout || "").trim();
  const hasVideo = v.status === 0 && /video/i.test(outStr);
  let fps = null;
  const fm = outStr.match(/(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)/);
  if (fm && Number(fm[2]) > 0) { const val = Number(fm[1]) / Number(fm[2]); if (Number.isFinite(val) && val > 0) fps = val; }
  return { duration: Number.isFinite(duration) && duration > 0 ? duration : null, hasVideo, fps };
}

function runCut(rest) {
  let parsed;
  try { parsed = parseSubArgs(rest, { valueFlags: ["pre", "tail"], boolFlags: ["vertical", "overwrite"] }); } catch (e) { console.error(e.message); return 2; }
  const { values, flags, pos } = parsed;
  const [input, start, end, output] = pos;
  if (pos.length !== 4) { console.error("usage: clip.mjs cut <input> <start> <end> <output.mp4> [--pre 0.4] [--tail 0.5] [--vertical] [--overwrite]"); return 2; }
  if (!existsSync(input)) { console.error("no file at " + input); return 1; }
  const pre = values.pre !== undefined ? Number(values.pre) : 0.4;
  const tail = values.tail !== undefined ? Number(values.tail) : 0.5;
  const vertical = Boolean(flags.vertical);
  const overwrite = Boolean(flags.overwrite);
  if (sameFile(output, input)) { console.error(output + " is the input file; give the clip a new name"); return 2; }
  const absOut = resolve(output);
  if (existsSync(absOut) && !overwrite) { console.error(output + " already exists; pick a new name or pass --overwrite"); return 1; }
  const srcProbe = probeMedia(input);
  if (srcProbe.missing) { console.error("ffprobe (ffmpeg) is not installed; install ffmpeg to cut clips"); return 1; }
  if (srcProbe.error) { console.error("ffprobe could not read " + input + ": " + srcProbe.error); return 1; }
  if (!srcProbe.hasVideo) { console.error(input + " has no video stream; clip.mjs cut produces video MP4 clips"); return 1; }
  let c;
  try { c = cutArgs(input, start, end, output, { pre, tail, vertical, overwrite, duration: srcProbe.duration }); } catch (e) { console.error(e.message); return 2; }
  try { mkdirSync(dirname(absOut), { recursive: true }); } catch (e) { console.error("could not create output folder: " + e.message); return 1; }
  const ext = extname(absOut) || ".mp4";
  const tmpOut = join(dirname(absOut), "." + basename(absOut, ext) + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8) + ext);
  const tmpCut = cutArgs(input, start, end, tmpOut, { pre, tail, vertical, overwrite: true, duration: srcProbe.duration });
  try {
    const r = spawnSync("ffmpeg", tmpCut.args, { stdio: ["ignore", "inherit", "inherit"] });
    if (r.error?.code === "ENOENT") { console.error("ffmpeg is not installed; install ffmpeg to cut clips"); return 1; }
    if (r.status !== 0) return r.status || 1;
    const outProbe = probeMedia(tmpOut);
    if (outProbe.missing) { console.error("ffprobe (ffmpeg) is not installed"); return 1; }
    if (outProbe.error || !outProbe.duration) { console.error("ffprobe could not read " + output + ": " + (outProbe.error || "missing duration")); return 1; }
    if (!outProbe.hasVideo) { console.error("rendered clip has no video stream"); return 1; }
    const duration = outProbe.duration;
    const fps = outProbe.fps || srcProbe.fps;
    const tol = Math.max(0.105, fps && fps < 15 ? 1.5 / fps : 0.105);
    const fits = Math.abs(duration - c.length) <= tol;
    if (!fits) {
      console.log(JSON.stringify({ ok: false, output, from: c.from, to: c.to, expected_length: Number(c.length.toFixed(3)), duration, error: "the clip is " + duration + " s, not the " + c.length.toFixed(3) + " s asked for; check the source and the times" }, null, 2));
      return 1;
    }
    publishAtomically(tmpOut, absOut, overwrite);
    console.log(JSON.stringify({ ok: true, output, from: c.from, to: c.to, expected_length: Number(c.length.toFixed(3)), duration }, null, 2));
    return 0;
  } catch (e) {
    console.error(e.message);
    return 1;
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "cut") {
    process.exit(runCut(rest));
  } else if (cmd === "transcribe") {
    let parsed;
    try { parsed = parseSubArgs(rest, { valueFlags: ["model"], boolFlags: ["overwrite", "yes"] }); } catch (e) { console.error(e.message); process.exit(2); }
    const { values, flags, pos } = parsed;
    const [audio, out] = pos;
    if (pos.length !== 2) { console.error("usage: clip.mjs transcribe <clip.wav> <new transcript.txt> [--model gpt-transcribe] [--overwrite] [--yes]"); process.exit(2); }
    const r = await transcribe(audio, out, { model: values.model || "gpt-transcribe", overwrite: Boolean(flags.overwrite), yes: Boolean(flags.yes) });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : r.needs_yes ? 4 : 1);
  } else if (cmd === "check") {
    let parsed;
    try { parsed = parseSubArgs(rest, { valueFlags: ["first", "last"] }); } catch (e) { console.error(e.message); process.exit(2); }
    const { values, pos } = parsed;
    if (pos.length !== 1) { console.error("usage: clip.mjs check <transcript.txt> --first \"<first words>\" --last \"<last words>\""); process.exit(2); }
    if (!existsSync(pos[0])) { console.error("transcript file not found: " + pos[0] + " (if whisper wrote to the current directory, pass --output_dir or check ./" + basename(pos[0]) + ")"); process.exit(1); }
    const out = checkTranscript(readFileSync(pos[0], "utf8"), { first: values.first || "", last: values.last || "" });
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  } else {
    console.error("usage: clip.mjs cut ... | clip.mjs transcribe <clip.wav> <transcript.txt> [--yes] | clip.mjs check <transcript.txt> --first \"<first words>\" --last \"<last words>\"");
    process.exit(2);
  }
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) await main();
