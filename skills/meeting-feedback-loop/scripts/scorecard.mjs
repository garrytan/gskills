#!/usr/bin/env node
// Counts what can be counted about a meeting (minutes, who talked how much,
// decisions, action items) and rolls up a week of scored meetings. Judgments
// such as "could this have been an email" are the agent's; this script only
// does the arithmetic, so the numbers are never guessed.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

function json(r) {
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

const clean = (s) => s.replace(/\*\*/g, "").trim();
const isUser = (name, speaker) => !!speaker && (clean(name).toLowerCase() === speaker.toLowerCase() || (!/\s/.test(speaker) && clean(name).toLowerCase().split(/\s+/)[0] === speaker.toLowerCase()));
const secs = (t) => t.split(":").map(Number).reduce((a, b) => a * 60 + b, 0);

function frontmatter(md) {
  const m = /^---\n([\s\S]*?)\n---/.exec(md);
  const data = {};
  if (m) for (const line of m[1].split("\n")) { const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line); if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim(); }
  return data;
}

function bullets(md, heading) {
  let on = false, n = 0;
  for (const raw of md.split("\n")) {
    const h = /^#{2,3}\s+(.*)$/.exec(raw);
    if (h) { on = heading.test(h[1]); continue; }
    if (on && /^\s*[-*]\s+\S/.test(raw)) n++;
  }
  return n;
}

export function card(md, { speaker } = {}) {
  const fm = frontmatter(md);
  const words = {};
  let lastAt = 0, inTranscript = false;
  for (const raw of md.split("\n")) {
    const h = /^#{1,3}\s+(.*)$/.exec(raw);
    if (h) { inTranscript = /transcript/i.test(h[1]); continue; }
    let m = /^\s*\*\*\[([\d:]+)\]\s+([^*:]{1,80}?)(?::\*\*|\*\*\s*:)\s*(.+)$/.exec(raw);
    if (m) m = [m[0], m[2], m[1], m[3]];
    if (!m) m = /^\s*\*\*([^*]{1,80})\*\*\s*(?:\(([\d:]+)\))?\s*:\s*(.+)$/.exec(raw);
    if (!m && inTranscript) { const p = /^\s*(?:\[([\d:]+)\]\s*)?([A-Z][\w .'-]{0,60}?|UNKNOWN_\d+|Speaker (?:[A-Z]|\d+))\s*:\s+(.+)$/.exec(raw); if (p) m = [p[0], p[2], p[1], p[3]]; }
    if (!m || /^(date|attendees|organizer|duration|title|location)$/i.test(clean(m[1]))) continue;
    words[clean(m[1])] = (words[clean(m[1])] ?? 0) + m[3].split(/\s+/).filter(Boolean).length;
    if (m[2]) lastAt = Math.max(lastAt, secs(m[2]));
  }
  const start = Date.parse(fm.start ?? ""), end = Date.parse(fm.end ?? "");
  const dur = /\*\*Duration:\*\*\s*(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i.exec(md);
  const stated = dur && (dur[1] || dur[2]) ? Number(dur[1] ?? 0) * 60 + Number(dur[2] ?? 0) : null;
  const minutes = stated ? stated : !Number.isNaN(start) && !Number.isNaN(end) && end > start ? Math.round((end - start) / 60_000) : lastAt ? Math.round(lastAt / 60) : null;
  const total = Object.values(words).reduce((a, b) => a + b, 0);
  const mine = Object.entries(words).filter(([n]) => isUser(n, speaker)).reduce((a, [, w]) => a + w, 0);
  const decisions = bullets(md, /decisions?/i), actions = bullets(md, /action items?|next steps/i);
  const ratio = speaker && total ? Math.round((mine / total) * 100) / 100 : null;
  return {
    minutes,
    speakers: Object.entries(words).map(([name, w]) => ({ name, words: w, share: total ? Math.round((w / total) * 100) / 100 : 0 })).sort((a, b) => b.words - a.words),
    user_talk_share: ratio,
    decisions,
    actions,
    decisions_per_30_min: minutes ? Math.round((decisions / minutes) * 30 * 10) / 10 : null,
    flags: [
      ...(ratio !== null && ratio >= 0.8 ? ["monologue: the user did 80% or more of the talking; it may want to be a written document"] : []),
      ...(total && decisions === 0 && actions === 0 && (minutes ?? 0) >= 20 ? ["low yield: 20 minutes or more with no decision and no action item"] : []),
      ...(total === 0 ? ["no transcript: score from the notes, or skip"] : []),
    ],
  };
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const ASYNC = new Set(["live-required", "could-be-async", "mixed"]);

export const scoresPath = (env = process.env) => join(readEnv("GSKILLS_HOME", { env }) ?? join(homedir(), ".gskills"), "skill-state", "meeting-scores.json");

export function loadScores(path) {
  if (!existsSync(path)) return {};
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a scores file");
  return data;
}

export function checkScore(s) {
  const problems = [];
  if (typeof s?.slug !== "string" || !s.slug.trim()) problems.push("slug is required");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s?.date ?? "")) problems.push("date must be YYYY-MM-DD (the meeting's date)");
  if (s?.skip === true) return problems;
  if (!ASYNC.has(s?.async)) problems.push("async must be live-required, could-be-async or mixed");
  if (!(Number.isInteger(s?.leverage) && s.leverage >= 1 && s.leverage <= 5)) problems.push("leverage must be a whole number from 1 to 5");
  if (typeof s?.kind !== "string" || !s.kind.trim()) problems.push("kind is required");
  if (s?.advice !== undefined && (!Array.isArray(s.advice) || s.advice.some((a) => typeof a !== "string"))) problems.push("advice must be a list of short phrases");
  return problems;
}

export function rollup(scores, since) {
  const all = Object.values(scores).filter((s) => s.date >= since);
  const scored = all.filter((s) => s.skip !== true);
  const kinds = {};
  const advice = new Map();
  for (const s of scored) {
    const k = s.kind || "other";
    kinds[k] ??= { meetings: 0, minutes: 0, leverage_sum: 0, could_be_async: 0 };
    kinds[k].meetings++;
    kinds[k].minutes += Number(s.minutes) || 0;
    kinds[k].leverage_sum += s.leverage;
    if (s.async === "could-be-async") kinds[k].could_be_async++;
    for (const a of new Set((s.advice ?? []).map(norm).filter(Boolean))) {
      const e = advice.get(a) ?? { advice: (s.advice ?? []).find((x) => norm(x) === a), meetings: [] };
      e.meetings.push(s.slug);
      advice.set(a, e);
    }
  }
  const byKind = Object.entries(kinds).map(([kind, v]) => ({ kind, meetings: v.meetings, minutes: v.minutes, avg_leverage: Math.round((v.leverage_sum / v.meetings) * 10) / 10, could_be_async: v.could_be_async })).sort((a, b) => b.minutes - a.minutes);
  return {
    scored: scored.length,
    skipped: all.length - scored.length,
    minutes: byKind.reduce((a, k) => a + k.minutes, 0),
    async_minutes: scored.filter((s) => s.async === "could-be-async").reduce((a, s) => a + (Number(s.minutes) || 0), 0),
    by_kind: byKind,
    repeated_advice: [...advice.values()].filter((e) => e.meetings.length >= 2).sort((a, b) => b.meetings.length - a.meetings.length),
  };
}

export function main(argv = process.argv.slice(2), { run = defaultRun, env = process.env, write = (s) => process.stdout.write(s + "\n"), nowMs = Date.now(), readStdin = () => readFileSync(0, "utf8") } = {}) {
  const [cmd, ...rest] = argv;
  const opt = { file: null, slug: null, since: null, speaker: readEnv("GSKILLS_SPEAKER_NAME", { env }) ?? null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--file") opt.file = rest[++i];
    else if (a === "--speaker") opt.speaker = rest[++i];
    else if (a === "--since") opt.since = rest[++i];
    else if (!a.startsWith("-") && !opt.slug) opt.slug = a;
    else { write("unknown option: " + a); return 2; }
  }
  if (cmd === "card") {
    let md;
    if (opt.file) { try { md = readFileSync(opt.file, "utf8"); } catch { write(JSON.stringify({ ok: false, problem: "could not read the file" })); return 1; } }
    else if (opt.slug) { const r = run("gbrain", ["get", opt.slug]); if (r.code !== 0) { write(JSON.stringify({ ok: false, problem: "that page could not be read" })); return 1; } md = r.out; }
    else { write("card needs a meeting page slug or --file"); return 2; }
    const sidecar = /sources\/meetings\/[\w-]+-transcript/.exec(md)?.[0];
    if (sidecar && card(md).speakers.length === 0) {
      const t = run("gbrain", ["get", sidecar]);
      if (t.code === 0) md += "\n## Transcript\n" + t.out.replace(/^---\n[\s\S]*?\n---\n/, "");
    }
    write(JSON.stringify({ ok: true, ...(opt.speaker ? {} : { note: "no speaker name: set GSKILLS_SPEAKER_NAME or pass --speaker to get the user's talk share" }), ...card(md, { speaker: opt.speaker ?? undefined }) }, null, 2));
    return 0;
  }
  if (cmd === "save") {
    let entry;
    try { entry = JSON.parse(readStdin()); } catch { write(JSON.stringify({ ok: false, problem: "save reads one JSON object on stdin" })); return 2; }
    const problems = checkScore(entry);
    if (problems.length) { write(JSON.stringify({ ok: false, problems })); return 2; }
    const path = scoresPath(env);
    mkdirSync(dirname(path), { recursive: true });
    const lock = path + ".lock";
    let held = false;
    for (let i = 0; i < 40 && !held; i++) {
      try { writeFileSync(lock, String(process.pid), { flag: "wx" }); held = true; } catch (e) {
        if (e.code !== "EEXIST") throw e;
        let stale = false;
        try { stale = Date.now() - statSync(lock).mtimeMs > 60_000; } catch {}
        if (stale) { write(JSON.stringify({ ok: false, problem: "a save lock over a minute old is in the way, probably left by a save that crashed; nothing was written. If no save is running, delete the lock file and try again", path: lock })); return 1; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    if (!held) { write(JSON.stringify({ ok: false, problem: "another save is running; nothing was written, try again", path })); return 1; }
    try {
      let scores;
      try { scores = loadScores(path); } catch { write(JSON.stringify({ ok: false, problem: "the scores file exists but can't be read; fix or move it, nothing was written", path })); return 1; }
      const keep = ["slug", "date", "skip", "kind", "async", "leverage", "minutes", "talk_share", "decisions", "actions", "advice"];
      scores[entry.slug] = Object.fromEntries(keep.filter((k) => entry[k] !== undefined).map((k) => [k, entry[k]]));
      const tmp = path + "." + process.pid + ".tmp";
      writeFileSync(tmp, JSON.stringify(scores, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, path);
    } finally { rmSync(lock, { force: true }); }
    write(JSON.stringify({ ok: true, saved: entry.slug }));
    return 0;
  }
  if (cmd === "rollup") {
    const since = opt.since ?? new Date(nowMs - 7 * 86_400_000).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) { write("--since must be YYYY-MM-DD"); return 2; }
    let scores;
    try { scores = loadScores(scoresPath(env)); } catch { write(JSON.stringify({ ok: false, problem: "the scores file can't be read" })); return 1; }
    const rows = json(run("gbrain", ["list", "--type", "meeting", "--updated-after", since + "T00:00:00Z", "--limit", "100", "--json"]));
    const unscored = Array.isArray(rows) ? rows.map((x) => x.slug).filter((s) => !s.startsWith("calendar/") && !scores[s]) : null;
    write(JSON.stringify({ ok: true, since, ...rollup(scores, since), unscored, ...(unscored === null ? { note: "GBrain could not list meeting pages, so unscored meetings are unknown" } : {}) }, null, 2));
    return 0;
  }
  write("usage: scorecard.mjs card <meeting-slug> | card --file <page.md>  [--speaker <name>]\n       scorecard.mjs save < score.json\n       scorecard.mjs rollup [--since YYYY-MM-DD]");
  return cmd === "-h" || cmd === "--help" ? 0 : 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
