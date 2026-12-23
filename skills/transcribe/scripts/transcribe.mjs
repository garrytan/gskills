#!/usr/bin/env node
import { execFile } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const readEnv = (name, env = process.env) => {
  const v = env?.[name];
  return typeof v === "string" && v.trim() ? v.trim() : "";
};

export const ENGINES = {
  assemblyai: { key: "ASSEMBLYAI_API_KEY", read: (env) => readEnv("ASSEMBLYAI_API_KEY", env), host: "api.assemblyai.com", speakers: true, approxUsdPerMin: 0.0065 },
  deepgram: { key: "DEEPGRAM_API_KEY", read: (env) => readEnv("DEEPGRAM_API_KEY", env), host: "api.deepgram.com", speakers: true, approxUsdPerMin: 0.0043 },
  groq: { key: "GROQ_API_KEY", read: (env) => readEnv("GROQ_API_KEY", env), host: "api.groq.com", speakers: false, approxUsdPerMin: 0.0019 },
};
const UPLOAD_LIMIT = 24 * 1024 * 1024;
const GROQ_MAX_MINUTES = 95;

const realTarget = (p) => {
  const a = resolve(p);
  try { return realpathSync(a); } catch {}
  try { return join(realpathSync(dirname(a)), basename(a)); } catch { return a; }
};

const sameFile = (a, b) => {
  if (realTarget(a) === realTarget(b)) return true;
  try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; }
};

function checkOutputParent(absPath, label) {
  let cur = dirname(absPath);
  while (cur && !existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (cur && existsSync(cur) && !statSync(cur).isDirectory()) {
    return label + " parent path is not a directory: " + cur;
  }
  return null;
}

function writeSafe(absPath, content, overwrite) {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmp = absPath + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  try {
    writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
    if (process.platform !== "win32") try { chmodSync(tmp, 0o600); } catch {}
    if (overwrite) {
      renameSync(tmp, absPath);
    } else {
      try {
        linkSync(tmp, absPath);
        unlinkSync(tmp);
      } catch (e) {
        if (e.code === "EEXIST") throw new Error(absPath + " appeared while transcribing; nothing was written over it");
        if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS") {
          try { copyFileSync(tmp, absPath, constants.COPYFILE_EXCL); } catch (ce) {
            if (ce.code === "EEXIST") throw new Error(absPath + " appeared while transcribing; nothing was written over it");
            throw ce;
          }
          unlinkSync(tmp);
        } else {
          throw e;
        }
      }
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 600000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export function parseArgs(argv) {
  const o = { engine: "assemblyai", maxMinutes: 180, yes: false, overwrite: false };
  const rest = [];
  let literalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (literalOnly) { rest.push(a); continue; }
    if (a === "--") { literalOnly = true; continue; }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(a + " needs a value");
      const v = argv[++i];
      if (v.startsWith("--")) throw new Error(a + " needs a value (got flag " + v + ")");
      return v;
    };
    if (a === "--engine") o.engine = next().toLowerCase();
    else if (a === "--speakers") o.speakers = Number(next());
    else if (a === "--title") o.title = next();
    else if (a === "--out") o.out = next();
    else if (a === "--segments") o.segments = next();
    else if (a === "--language") o.language = next();
    else if (a === "--resume") o.resume = next();
    else if (a === "--max-minutes") o.maxMinutes = Number(next());
    else if (a === "--yes") o.yes = true;
    else if (a === "--overwrite") o.overwrite = true;
    else if (a.startsWith("--") || (a.startsWith("-") && a.length > 1)) throw new Error("unknown option " + a);
    else rest.push(a);
  }
  if (!o.resume && rest.length !== 1) throw new Error("give exactly one audio or video file");
  if (o.resume && rest.length > 1) throw new Error("give at most one source filename label with --resume");
  if (rest[0] && /^[a-z][a-z0-9+.-]*:\/\//i.test(rest[0])) throw new Error("give a file on this computer, not an address: this skill transcribes recordings the user has, and never downloads media");
  if (!ENGINES[o.engine]) throw new Error("--engine must be assemblyai, deepgram or groq");
  if (o.resume && o.engine !== "assemblyai") throw new Error("--resume is only supported for --engine assemblyai");
  if (o.speakers !== undefined && !(Number.isInteger(o.speakers) && o.speakers >= 1 && o.speakers <= 20)) throw new Error("--speakers must be a whole number from 1 to 20");
  if (!(Number.isFinite(o.maxMinutes) && o.maxMinutes > 0 && o.maxMinutes <= 600)) throw new Error("--max-minutes must be between 1 and 600");
  o.input = rest[0] || "";
  return o;
}

export async function durationMinutes(file, run = defaultRun) {
  const abs = resolve(file);
  const r = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", abs]);
  if (r.code === "ENOENT") throw new Error("ffprobe (ffmpeg) is not installed; install ffmpeg so the length can be checked before anything is uploaded");
  let seconds = Number(String(r.stdout).trim());
  if (r.code === 0 && (!Number.isFinite(seconds) || seconds <= 0)) {
    const r2 = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "stream=duration", "-of", "default=nw=1:nk=1", abs]);
    if (r2.code === 0) {
      const nums = String(r2.stdout).split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
      if (nums.length) seconds = Math.max(...nums);
    }
  }
  if (r.code !== 0 || !Number.isFinite(seconds) || seconds <= 0) throw new Error("could not read the length of " + file + "; is it an audio or video file?");
  return seconds / 60;
}

async function hasVisualStream(file, run = defaultRun) {
  const r = await run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-select_streams", "v:0", "-show_entries", "stream=codec_type", "-of", "csv=p=0", resolve(file)]);
  if (r.code !== 0) return true;
  return /video/i.test(String(r.stdout || ""));
}

export async function shrink(file, dir, run = defaultRun) {
  const out = join(dir, "audio.mp3");
  const r = await run("ffmpeg", ["-v", "error", "-y", "-protocol_whitelist", "file", "-i", resolve(file), "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", out]);
  if (r.code === "ENOENT") throw new Error("ffmpeg is not installed; install ffmpeg to convert video or large audio before upload");
  if (r.code !== 0 || !existsSync(out)) throw new Error("ffmpeg could not convert the file to compact audio");
  return out;
}

const clock = (sec) => { const s = Math.max(0, Math.floor(sec)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(r).padStart(2, "0"); };

export function fromAssembly(job) {
  return (job.utterances || []).map((u) => ({ start: (u.start || 0) / 1000, end: (u.end || 0) / 1000, speaker: "Speaker " + (u.speaker ?? "?"), text: String(u.text ?? "").trim() }));
}
const speakerLabel = (idx) => {
  if (idx === undefined || idx === null || !Number.isInteger(idx) || idx < 0) return "Speaker ?";
  let n = idx + 1, s = "";
  while (n > 0) { const rem = (n - 1) % 26; s = String.fromCharCode(65 + rem) + s; n = Math.floor((n - 1) / 26); }
  return "Speaker " + s;
};
export function fromDeepgram(data) {
  return (data.results?.utterances || []).map((u) => ({ start: u.start || 0, end: u.end || 0, speaker: speakerLabel(u.speaker), text: String(u.transcript ?? "").trim() }));
}
export function fromGroq(data) {
  return (data.segments || []).map((s) => ({ start: s.start || 0, end: s.end || 0, speaker: null, text: String(s.text ?? "").trim() }));
}

export function toMarkdown(turns, { title, source, engine, minutes }) {
  const speakers = [...new Set(turns.map((t) => t.speaker).filter(Boolean))];
  const head = ["---", "title: " + JSON.stringify(title), "source_file: " + JSON.stringify(source), "engine: " + engine, "minutes: " + Math.round(minutes * 10) / 10, "speakers: " + speakers.length, "speaker_labels: " + (speakers.length > 0), "---", "", "# " + title, ""];
  const lines = turns.filter((t) => t.text).map((t) => "**[" + clock(t.start) + "]" + (t.speaker ? " " + t.speaker : "") + ":** " + t.text);
  return head.join("\n") + lines.join("\n\n") + "\n";
}

async function pollAssembly(id, { fetchImpl, key, sleep, pollMs }) {
  const h = { authorization: key };
  let transientErrors = 0;
  for (let i = 0; i < 720; i++) {
    let r;
    try {
      r = await fetchImpl("https://api.assemblyai.com/v2/transcript/" + encodeURIComponent(id), { headers: h, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      transientErrors++;
      if (transientErrors > 5) {
        const err = new Error("AssemblyAI status check network error for job " + id + ": " + e.message + " (resume with --resume " + id + ")");
        err.jobId = id;
        throw err;
      }
      await sleep(pollMs);
      continue;
    }
    if (!r.ok) {
      if ((r.status === 429 || r.status >= 500) && transientErrors < 5) {
        transientErrors++;
        await sleep(pollMs);
        continue;
      }
      const err = new Error("AssemblyAI status check failed with HTTP " + r.status + " for job " + id + " (resume with --resume " + id + ")");
      err.jobId = id;
      throw err;
    }
    transientErrors = 0;
    const job = await r.json();
    if (job.status === "completed") return { turns: fromAssembly(job), durationSec: job.audio_duration || null, jobId: id };
    if (job.status === "error") {
      const err = new Error("AssemblyAI could not transcribe job " + id + ": " + String(job.error || "no reason given").slice(0, 200));
      err.jobId = id;
      throw err;
    }
    await sleep(pollMs);
  }
  const err = new Error("AssemblyAI did not finish within an hour; resume with --resume " + id);
  err.jobId = id;
  throw err;
}

async function call(engine, file, o, { fetchImpl, key, sleep, pollMs, minutes }) {
  const bytes = readFileSync(file);
  const uploadTimeoutMs = Math.max(120000, Math.min(900000, Math.ceil(bytes.length / (50 * 1024)) * 1000));
  if (engine === "assemblyai") {
    const h = { authorization: key };
    const up = await fetchImpl("https://api.assemblyai.com/v2/upload", { method: "POST", headers: h, body: bytes, signal: AbortSignal.timeout(uploadTimeoutMs) });
    if (!up.ok) throw new Error("AssemblyAI upload failed with HTTP " + up.status);
    const { upload_url } = await up.json();
    const body = { audio_url: upload_url, speaker_labels: true, ...(o.speakers ? { speakers_expected: o.speakers } : {}), ...(o.language ? { language_code: o.language } : { language_detection: true }) };
    const start = await fetchImpl("https://api.assemblyai.com/v2/transcript", { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    if (!start.ok) throw new Error("AssemblyAI refused the job with HTTP " + start.status);
    const { id } = await start.json();
    console.error("AssemblyAI job submitted: " + id + " (if interrupted, resume without re-uploading via --resume " + id + ")");
    return await pollAssembly(id, { fetchImpl, key, sleep, pollMs });
  }
  if (engine === "deepgram") {
    const dgTimeoutMs = Math.max(180000, Math.min(900000, Math.ceil((minutes || 1) * 6000)));
    const q = new URLSearchParams({ model: "nova-3", diarize: "true", smart_format: "true", utterances: "true", punctuate: "true", ...(o.language ? { language: o.language } : { detect_language: "true" }) });
    const r = await fetchImpl("https://api.deepgram.com/v1/listen?" + q, { method: "POST", headers: { authorization: "Token " + key, "content-type": "application/octet-stream" }, body: bytes, signal: AbortSignal.timeout(dgTimeoutMs) });
    if (!r.ok) throw new Error("Deepgram failed with HTTP " + r.status);
    return { turns: fromDeepgram(await r.json()), jobId: null };
  }
  const form = new FormData();
  form.append("file", new Blob([bytes]), basename(file));
  form.append("model", "whisper-large-v3");
  form.append("response_format", "verbose_json");
  if (o.language) form.append("language", o.language);
  const r = await fetchImpl("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { authorization: "Bearer " + key }, body: form, signal: AbortSignal.timeout(uploadTimeoutMs) });
  if (!r.ok) throw new Error("Groq failed with HTTP " + r.status);
  return { turns: fromGroq(await r.json()), jobId: null };
}

export async function transcribe(o, { env = process.env, fetchImpl = fetch, run = defaultRun, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 5000 } = {}) {
  const outPath = o.out ? resolve(o.out) : null;
  const segPath = o.segments ? resolve(o.segments) : null;
  const preWarnings = [];
  if (o.speakers && o.engine === "deepgram") preWarnings.push("deepgram ignores --speakers (only assemblyai uses it as a speaker-count hint)");
  if (o.speakers > 1 && !ENGINES[o.engine].speakers) preWarnings.push("groq does not label speakers; use assemblyai or deepgram when who-said-what matters");

  if (outPath) {
    const err = checkOutputParent(outPath, "--out");
    if (err) return { ok: false, error: err };
  }
  if (segPath) {
    const err = checkOutputParent(segPath, "--segments");
    if (err) return { ok: false, error: err };
  }
  if (outPath && segPath && sameFile(outPath, segPath)) return { ok: false, error: "--out and --segments cannot point to the same file" };
  if (o.input && outPath && sameFile(o.input, outPath)) return { ok: false, error: o.out + " is the input file; pick a different --out path" };
  if (o.input && segPath && sameFile(o.input, segPath)) return { ok: false, error: o.segments + " is the input file; pick a different --segments path" };
  if (outPath && existsSync(outPath) && statSync(outPath).isDirectory()) return { ok: false, error: o.out + " is a directory; pass a file path for --out" };
  if (segPath && existsSync(segPath) && statSync(segPath).isDirectory()) return { ok: false, error: o.segments + " is a directory; pass a file path for --segments" };
  if (outPath && !o.overwrite && existsSync(outPath)) return { ok: false, error: o.out + " already exists; pick a new name or pass --overwrite" };
  if (segPath && !o.overwrite && existsSync(segPath)) return { ok: false, error: o.segments + " already exists; pick a new name or pass --overwrite" };

  // Resume an already-paid AssemblyAI job without re-uploading
  if (o.resume) {
    const key = ENGINES.assemblyai.read(env);
    if (!key) return { ok: false, error: "ASSEMBLYAI_API_KEY is not set" };
    const plan = { engine: "assemblyai", resume: o.resume, out: outPath || "stdout", segments: segPath, overwrite: Boolean(o.overwrite) };
    let res;
    try { res = await pollAssembly(o.resume, { fetchImpl, key, sleep, pollMs }); } catch (e) { return { ok: false, plan, job_id: e.jobId || o.resume, error: e.message }; }
    if (!res.turns.length) return { ok: false, plan, job_id: o.resume, error: "the engine returned no speech" };
    const minutes = res.durationSec ? res.durationSec / 60 : 0;
    const srcLabel = o.input ? basename(o.input) : o.resume;
    const title = o.title || srcLabel.replace(/\.[^.]+$/, "");
    const markdown = toMarkdown(res.turns, { title, source: srcLabel, engine: "assemblyai", minutes });
    const found = new Set(res.turns.map((t) => t.speaker).filter(Boolean)).size;
    const warnings = [];
    if (o.speakers && found < o.speakers) warnings.push("expected " + o.speakers + " speakers but the engine labelled only " + found + "; could reflect a silent participant, incorrect estimate, or merged labels — check before attributing quotes");
    try {
      if (outPath) writeSafe(outPath, markdown, Boolean(o.overwrite));
      if (segPath) writeSafe(segPath, JSON.stringify({ source: srcLabel, engine: "assemblyai", segments: res.turns }, null, 2) + "\n", Boolean(o.overwrite));
    } catch (e) {
      return { ok: false, plan, job_id: o.resume, error: e.message };
    }
    return { ok: true, plan, job_id: o.resume, speakers_found: found, turns: res.turns.length, warnings, path: outPath, segments: segPath, markdown: outPath ? undefined : markdown };
  }

  if (!existsSync(o.input)) return { ok: false, error: "file not found: " + o.input };
  let minutes;
  try { minutes = await durationMinutes(o.input, run); } catch (e) { return { ok: false, error: e.message }; }
  const plan = {
    engine: o.engine,
    uploads_to: ENGINES[o.engine].host,
    minutes: Math.round(minutes * 10) / 10,
    approx_cost_usd: Math.round(minutes * ENGINES[o.engine].approxUsdPerMin * 10000) / 10000,
    speakers: o.speakers || null,
    file: basename(o.input),
    out: outPath || "stdout",
    segments: segPath,
    overwrite: Boolean(o.overwrite),
    ...(preWarnings.length ? { pre_warnings: preWarnings } : {}),
  };
  if (outPath && sameFile(o.input, outPath)) return { ok: false, plan, error: o.out + " is the input file; pick a different --out path" };
  if (segPath && sameFile(o.input, segPath)) return { ok: false, plan, error: o.segments + " is the input file; pick a different --segments path" };
  if (minutes > o.maxMinutes) return { ok: false, plan, error: "the recording is " + plan.minutes + " minutes, over the " + o.maxMinutes + "-minute limit for one run; raise --max-minutes if the user agrees" };
  if (o.engine === "groq" && minutes > GROQ_MAX_MINUTES) return { ok: false, plan, error: "groq accepts audio up to 24 MB (~" + GROQ_MAX_MINUTES + " minutes at 32 kbps); this recording is " + plan.minutes + " minutes — use --engine assemblyai or --engine deepgram instead" };
  const key = ENGINES[o.engine].read(env);
  if (!key) return { ok: false, plan, error: ENGINES[o.engine].key + " is not set" };
  if (!o.yes) return { ok: false, needs_yes: true, plan, error: "nothing was uploaded: ask the user first: this is a paid transcription at " + plan.uploads_to + " (about $" + plan.approx_cost_usd + "); after a yes, rerun with --yes" };
  const dir = mkdtempSync(join(tmpdir(), "transcribe-"));
  try {
    // Only pure audio formats supported directly by all 3 providers skip ffmpeg audio-only conversion (.webm may carry video streams, .opus fails Groq)
    const needConvert = statSync(o.input).size > UPLOAD_LIMIT || !/\.(mp3|m4a|wav|flac|ogg)$/i.test(o.input) || (await hasVisualStream(o.input, run));
    const file = needConvert ? await shrink(o.input, dir, run) : o.input;
    if (o.engine === "groq" && statSync(file).size > UPLOAD_LIMIT) return { ok: false, plan, error: "converted audio is over 24 MB, above groq's upload limit; use --engine assemblyai or --engine deepgram instead" };
    let res;
    try { res = await call(o.engine, file, o, { fetchImpl, key, sleep, pollMs, minutes }); } catch (e) { return { ok: false, plan, ...(e.jobId ? { job_id: e.jobId } : {}), error: e.message + " (not retried, so nothing was charged twice)" }; }
    const turns = res.turns;
    if (!turns.length) return { ok: false, plan, ...(res.jobId ? { job_id: res.jobId } : {}), error: "the engine returned no speech" };
    const title = o.title || basename(o.input).replace(/\.[^.]+$/, "");
    const markdown = toMarkdown(turns, { title, source: basename(o.input), engine: o.engine, minutes });
    const found = new Set(turns.map((t) => t.speaker).filter(Boolean)).size;
    const warnings = [];
    if (o.speakers && ENGINES[o.engine].speakers && found < o.speakers) {
      warnings.push("expected " + o.speakers + " speakers but the engine labelled only " + found + (o.engine === "deepgram" ? " (deepgram ignores --speakers; switch to --engine assemblyai --speakers " + o.speakers + " rather than retrying deepgram)" : "; could reflect a silent participant, incorrect estimate, or merged labels — check before attributing quotes"));
    } else if (o.speakers && o.engine === "deepgram") {
      warnings.push("deepgram ignores --speakers (only assemblyai uses it as a speaker-count hint)");
    }
    if (o.speakers > 1 && !ENGINES[o.engine].speakers) warnings.push("groq does not label speakers; use assemblyai or deepgram when who-said-what matters");
    try {
      if (outPath) writeSafe(outPath, markdown, Boolean(o.overwrite));
      if (segPath) writeSafe(segPath, JSON.stringify({ source: basename(o.input), engine: o.engine, segments: turns }, null, 2) + "\n", Boolean(o.overwrite));
    } catch (e) {
      return { ok: false, plan, ...(res.jobId ? { job_id: res.jobId } : {}), error: e.message };
    }
    return { ok: true, plan, ...(res.jobId ? { job_id: res.jobId } : {}), speakers_found: found, turns: turns.length, warnings, path: outPath, segments: segPath, markdown: outPath ? undefined : markdown };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2), { run = transcribe } = {}) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message + "\nusage: transcribe.mjs <file> [--engine assemblyai|deepgram|groq] [--speakers N] [--title t] [--out file.md] [--segments file.json] [--language code] [--resume job-id] [--max-minutes 180] [--overwrite] [--yes]"); process.exit(2); }
  const r = await run(o);
  if (r.markdown) { process.stdout.write(r.markdown); delete r.markdown; }
  console.error(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? (r.warnings.length ? 3 : 0) : r.needs_yes ? 4 : 1;
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
