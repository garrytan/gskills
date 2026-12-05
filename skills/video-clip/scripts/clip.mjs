#!/usr/bin/env node
// Frame-accurate clips with ffmpeg (re-encoded, never stream-copied), an optional paid transcription of a clip's
// audio, and a check that a clip's transcript starts and ends on the words the user wanted.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  const args = ["-hide_banner", "-loglevel", "error", overwrite ? "-y" : "-n", "-ss", from.toFixed(3), "-to", to.toFixed(3), "-i", input];
  if (vertical) args.push("-vf", VERTICAL);
  args.push("-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output);
  return { args, from, to, length: to - from };
}

// Sends one audio file to OpenAI's transcription endpoint and writes the text only when the request succeeds.
export async function transcribe(audio, out, { model = "gpt-transcribe", overwrite = false, key = process.env.OPENAI_API_KEY, fetchFn = fetch } = {}) {
  if (!key) return { ok: false, error: "OPENAI_API_KEY is not set" };
  if (!existsSync(audio)) return { ok: false, error: "no file at " + audio };
  if (sameFile(audio, out)) return { ok: false, error: out + " is the input audio; give the transcript a new name" };
  if (existsSync(out) && !overwrite) return { ok: false, error: out + " already exists; pick a new name or pass --overwrite" };
  const form = new FormData();
  form.append("file", new Blob([readFileSync(audio)]), basename(audio));
  form.append("model", model);
  form.append("response_format", "text");
  let res, body;
  try {
    res = await fetchFn("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + key }, body: form });
    body = await res.text();
  } catch (e) {
    return { ok: false, error: "the transcription request failed (" + e.message + "); nothing was written" };
  }
  if (!res.ok) {
    let code = "";
    try { code = JSON.parse(body).error?.code || ""; } catch {}
    return { ok: false, error: "the transcription request failed with HTTP " + res.status + (code ? " (" + code + ")" : "") + "; nothing was written" };
  }
  try {
    writeFileSync(out, body, { flag: overwrite ? "w" : "wx" });
  } catch (e) {
    return { ok: false, error: e.code === "EEXIST" ? out + " appeared while the request ran; nothing was written over it" : "could not write " + out + ": " + e.message };
  }
  return { ok: true, out, model, characters: body.length };
}

const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const norm = (s) => String(s).normalize("NFKC").toLowerCase().replace(/\p{P}+/gu, " ").split(/\s+/).filter(Boolean);

export function checkTranscript(text, { first = "", last = "" } = {}) {
  const got = norm(text);
  const f = norm(first), l = norm(last);
  if (!f.length && !l.length) return { ok: false, words: got.length, problems: ["give the words the clip should start or end on (--first, --last); with neither there is nothing to check"] };
  const joined = got.join(""), fj = f.join(""), lj = l.join("");
  const starts = f.every((w, i) => got[i] === w) || (UNSPACED.test(fj) && joined.startsWith(fj));
  const ends = l.every((w, i) => got[got.length - l.length + i] === w) || (UNSPACED.test(lj) && joined.endsWith(lj));
  const problems = [];
  if (f.length && !starts) problems.push("starts with \"" + got.slice(0, f.length + 2).join(" ") + "\", expected \"" + f.join(" ") + "\": move the start earlier (or later if extra words came in)");
  if (l.length && !ends) problems.push("ends with \"" + got.slice(-l.length - 2).join(" ") + "\", expected \"" + l.join(" ") + "\": move the end later (or earlier if extra words came in)");
  return { ok: problems.length === 0, words: got.length, problems };
}

async function main() {
  const [cmd, ...a] = process.argv.slice(2);
  const flag = (n, d) => { const i = a.indexOf("--" + n); if (i < 0) return d; const v = a[i + 1]; a.splice(i, 2); return v; };
  const bool = (n) => { const i = a.indexOf("--" + n); if (i < 0) return false; a.splice(i, 1); return true; };
  if (cmd === "cut") {
    const pre = Number(flag("pre", 0.4)), tail = Number(flag("tail", 0.5)), vertical = bool("vertical"), overwrite = bool("overwrite");
    const [input, start, end, output] = a;
    if (!output || !existsSync(input)) { console.error("usage: clip.mjs cut <input> <start> <end> <new output.mp4> [--pre 0.4] [--tail 0.5] [--vertical] [--overwrite]"); process.exit(2); }
    if (existsSync(output) && !overwrite) { console.error(output + " already exists; pick a new name or pass --overwrite"); process.exit(1); }
    const src = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", input], { encoding: "utf8" });
    if (src.status !== 0) { console.error("ffprobe could not read " + input + ": " + String(src.stderr).trim()); process.exit(1); }
    let c;
    try { c = cutArgs(input, start, end, output, { pre, tail, vertical, overwrite, duration: Number(String(src.stdout).trim()) }); } catch (e) { console.error(e.message); process.exit(2); }
    const r = spawnSync("ffmpeg", c.args, { stdio: ["ignore", "inherit", "inherit"] });
    if (r.status !== 0) process.exit(r.status || 1);
    const d = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", output], { encoding: "utf8" });
    if (d.status !== 0) { console.error("ffprobe could not read " + output + ": " + String(d.stderr).trim()); process.exit(1); }
    const duration = Number(String(d.stdout).trim());
    const fits = Math.abs(duration - c.length) <= 0.1;
    console.log(JSON.stringify({ ok: fits, output, from: c.from, to: c.to, expected_length: Number(c.length.toFixed(3)), duration, ...(fits ? {} : { error: "the clip is " + duration + " s, not the " + c.length.toFixed(3) + " s asked for; check the source and the times" }) }, null, 2));
    if (!fits) process.exit(1);
  } else if (cmd === "transcribe") {
    const model = flag("model", "gpt-transcribe"), overwrite = bool("overwrite");
    const [audio, out] = a;
    if (!out) { console.error("usage: clip.mjs transcribe <clip.wav> <new transcript.txt> [--model gpt-transcribe] [--overwrite]"); process.exit(2); }
    const r = await transcribe(audio, out, { model, overwrite });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "check") {
    const first = flag("first", ""), last = flag("last", "");
    const out = checkTranscript(readFileSync(a[0], "utf8"), { first, last });
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  } else {
    console.error("usage: clip.mjs cut ... | clip.mjs transcribe <clip.wav> <transcript.txt> | clip.mjs check <transcript.txt> --first \"<first words>\" --last \"<last words>\"");
    process.exit(2);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
