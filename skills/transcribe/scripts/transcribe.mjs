#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

export const ENGINES = {
  assemblyai: { key: "ASSEMBLYAI_API_KEY", read: (env) => readEnv("ASSEMBLYAI_API_KEY", { env }), host: "api.assemblyai.com", speakers: true },
  deepgram: { key: "DEEPGRAM_API_KEY", read: (env) => readEnv("DEEPGRAM_API_KEY", { env }), host: "api.deepgram.com", speakers: true },
  groq: { key: "GROQ_API_KEY", read: (env) => readEnv("GROQ_API_KEY", { env }), host: "api.groq.com", speakers: false },
};
const UPLOAD_LIMIT = 24 * 1024 * 1024;

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 30 * 60000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export function parseArgs(argv) {
  const o = { engine: "assemblyai", maxMinutes: 180, yes: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--engine") o.engine = next().toLowerCase();
    else if (a === "--speakers") o.speakers = Number(next());
    else if (a === "--title") o.title = next();
    else if (a === "--out") o.out = next();
    else if (a === "--segments") o.segments = next();
    else if (a === "--language") o.language = next();
    else if (a === "--max-minutes") o.maxMinutes = Number(next());
    else if (a === "--yes") o.yes = true;
    else if (a.startsWith("--")) throw new Error("unknown option " + a);
    else rest.push(a);
  }
  if (rest.length !== 1) throw new Error("give exactly one audio or video file");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rest[0])) throw new Error("give a file on this computer, not an address: this skill transcribes recordings the user has, and never downloads media");
  if (!ENGINES[o.engine]) throw new Error("--engine must be assemblyai, deepgram or groq");
  if (o.speakers !== undefined && !(Number.isInteger(o.speakers) && o.speakers >= 1 && o.speakers <= 20)) throw new Error("--speakers must be a whole number from 1 to 20");
  if (!(Number.isFinite(o.maxMinutes) && o.maxMinutes > 0 && o.maxMinutes <= 600)) throw new Error("--max-minutes must be between 1 and 600");
  o.input = rest[0];
  return o;
}

export async function durationMinutes(file, run = defaultRun) {
  const r = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  if (r.code === "ENOENT") throw new Error("ffprobe (ffmpeg) is not installed; install ffmpeg so the length can be checked before anything is uploaded");
  const seconds = Number(String(r.stdout).trim());
  if (r.code !== 0 || !Number.isFinite(seconds) || seconds <= 0) throw new Error("could not read the length of " + file + "; is it an audio or video file?");
  return seconds / 60;
}

export async function shrink(file, dir, run = defaultRun) {
  const out = join(dir, "audio.mp3");
  const r = await run("ffmpeg", ["-v", "error", "-y", "-protocol_whitelist", "file", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", out]);
  if (r.code !== 0 || !existsSync(out)) throw new Error("ffmpeg could not convert the file to compact audio");
  return out;
}

const clock = (sec) => { const s = Math.max(0, Math.floor(sec)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(r).padStart(2, "0"); };

export function fromAssembly(job) {
  return (job.utterances || []).map((u) => ({ start: u.start / 1000, end: u.end / 1000, speaker: "Speaker " + u.speaker, text: u.text.trim() }));
}
export function fromDeepgram(data) {
  return (data.results?.utterances || []).map((u) => ({ start: u.start, end: u.end, speaker: "Speaker " + String.fromCharCode(65 + (u.speaker || 0)), text: u.transcript.trim() }));
}
export function fromGroq(data) {
  return (data.segments || []).map((s) => ({ start: s.start, end: s.end, speaker: null, text: s.text.trim() }));
}

export function toMarkdown(turns, { title, source, engine, minutes }) {
  const speakers = [...new Set(turns.map((t) => t.speaker).filter(Boolean))];
  const head = ["---", "title: " + JSON.stringify(title), "source_file: " + JSON.stringify(source), "engine: " + engine, "minutes: " + Math.round(minutes * 10) / 10, "speakers: " + speakers.length, "speaker_labels: " + (speakers.length > 0), "---", "", "# " + title, ""];
  const lines = turns.filter((t) => t.text).map((t) => "**[" + clock(t.start) + "]" + (t.speaker ? " " + t.speaker : "") + ":** " + t.text);
  return head.join("\n") + lines.join("\n\n") + "\n";
}

async function call(engine, file, o, { fetchImpl, key, sleep, pollMs }) {
  const bytes = readFileSync(file);
  if (engine === "assemblyai") {
    const h = { authorization: key };
    const up = await fetchImpl("https://api.assemblyai.com/v2/upload", { method: "POST", headers: h, body: bytes });
    if (!up.ok) throw new Error("AssemblyAI upload failed with HTTP " + up.status);
    const { upload_url } = await up.json();
    const body = { audio_url: upload_url, speaker_labels: true, ...(o.speakers ? { speakers_expected: o.speakers } : {}), ...(o.language ? { language_code: o.language } : { language_detection: true }) };
    const start = await fetchImpl("https://api.assemblyai.com/v2/transcript", { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!start.ok) throw new Error("AssemblyAI refused the job with HTTP " + start.status);
    const { id } = await start.json();
    for (let i = 0; i < 720; i++) {
      const r = await fetchImpl("https://api.assemblyai.com/v2/transcript/" + id, { headers: h });
      if (!r.ok) throw new Error("AssemblyAI status check failed with HTTP " + r.status);
      const job = await r.json();
      if (job.status === "completed") return fromAssembly(job);
      if (job.status === "error") throw new Error("AssemblyAI could not transcribe the file: " + String(job.error || "no reason given").slice(0, 200));
      await sleep(pollMs);
    }
    throw new Error("AssemblyAI did not finish within an hour; job id " + id);
  }
  if (engine === "deepgram") {
    const q = new URLSearchParams({ model: "nova-3", diarize: "true", smart_format: "true", utterances: "true", punctuate: "true", ...(o.language ? { language: o.language } : { detect_language: "true" }) });
    const r = await fetchImpl("https://api.deepgram.com/v1/listen?" + q, { method: "POST", headers: { authorization: "Token " + key, "content-type": "application/octet-stream" }, body: bytes });
    if (!r.ok) throw new Error("Deepgram failed with HTTP " + r.status);
    return fromDeepgram(await r.json());
  }
  const form = new FormData();
  form.append("file", new Blob([bytes]), basename(file));
  form.append("model", "whisper-large-v3");
  form.append("response_format", "verbose_json");
  if (o.language) form.append("language", o.language);
  const r = await fetchImpl("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { authorization: "Bearer " + key }, body: form });
  if (!r.ok) throw new Error("Groq failed with HTTP " + r.status);
  return fromGroq(await r.json());
}

export async function transcribe(o, { env = process.env, fetchImpl = fetch, run = defaultRun, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 5000 } = {}) {
  if (!existsSync(o.input)) return { ok: false, error: "file not found: " + o.input };
  const minutes = await durationMinutes(o.input, run);
  const plan = { engine: o.engine, uploads_to: ENGINES[o.engine].host, minutes: Math.round(minutes * 10) / 10, speakers: o.speakers || null, file: basename(o.input) };
  if (minutes > o.maxMinutes) return { ok: false, plan, error: "the recording is " + plan.minutes + " minutes, over the " + o.maxMinutes + "-minute limit for one run; raise --max-minutes if the user agrees" };
  if (!o.yes) return { ok: false, needs_yes: true, plan, error: "nothing was uploaded: confirm with the user that the file may go to " + plan.uploads_to + " for a paid transcription, then rerun with --yes" };
  const key = ENGINES[o.engine].read(env);
  if (!key) return { ok: false, plan, error: ENGINES[o.engine].key + " is not set" };
  const dir = mkdtempSync(join(tmpdir(), "transcribe-"));
  try {
    const big = statSync(o.input).size > UPLOAD_LIMIT || !/\.(mp3|m4a|wav|flac|ogg|opus|webm)$/i.test(o.input);
    const file = big ? await shrink(o.input, dir, run) : o.input;
    let turns;
    try { turns = await call(o.engine, file, o, { fetchImpl, key, sleep, pollMs }); } catch (e) { return { ok: false, plan, error: e.message + " (not retried, so nothing was charged twice)" }; }
    if (!turns.length) return { ok: false, plan, error: "the engine returned no speech" };
    const title = o.title || basename(o.input).replace(/\.[^.]+$/, "");
    const markdown = toMarkdown(turns, { title, source: basename(o.input), engine: o.engine, minutes });
    const found = new Set(turns.map((t) => t.speaker).filter(Boolean)).size;
    const warnings = [];
    if (o.speakers > 1 && ENGINES[o.engine].speakers && found < o.speakers) warnings.push("expected " + o.speakers + " speakers but the engine labelled only " + found + "; check the labels before attributing any quote");
    if (o.speakers > 1 && !ENGINES[o.engine].speakers) warnings.push("groq does not label speakers; use assemblyai or deepgram when who-said-what matters");
    if (o.out) {
      const out = resolve(o.out);
      mkdirSync(dirname(out), { recursive: true });
      const tmp = out + ".tmp-" + process.pid;
      writeFileSync(tmp, markdown);
      renameSync(tmp, out);
    }
    if (o.segments) {
      const seg = resolve(o.segments);
      mkdirSync(dirname(seg), { recursive: true });
      writeFileSync(seg, JSON.stringify({ source: basename(o.input), engine: o.engine, segments: turns }, null, 2) + "\n");
    }
    return { ok: true, plan, speakers_found: found, turns: turns.length, warnings, path: o.out ? resolve(o.out) : null, segments: o.segments ? resolve(o.segments) : null, markdown: o.out ? undefined : markdown };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2), { run = transcribe } = {}) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message + "\nusage: transcribe.mjs <file> [--engine assemblyai|deepgram|groq] [--speakers N] [--title t] [--out file.md] [--segments file.json] [--language code] [--max-minutes 180] [--yes]"); process.exit(2); }
  const r = await run(o);
  if (r.markdown) { process.stdout.write(r.markdown); delete r.markdown; }
  console.error(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? (r.warnings.length ? 3 : 0) : r.needs_yes ? 4 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
