#!/usr/bin/env node
// Counts what can be counted about a meeting (minutes, who talked how much,
// decisions, action items) and rolls up a week of scored meetings. Judgments
// such as "could this have been an email" are the agent's; this script only
// does the arithmetic, so the numbers are never guessed.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyRunResult,
  cursorKeyForConnection,
  formatUnavailableStderr,
  makeScriptRunner,
  SKILL_EXIT_UNAVAILABLE,
} from "../../../lib/gbrain-bin.mjs";

function json(r) {
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out); } catch { return null; }
}

const normEol = (s) => String(s || "").replace(/\r\n?/g, "\n");
const stripProvenance = (s) => String(s || "").replace(/\s*\((?:labelled|labeled)\s+[^)]+\)\s*$/i, "").trim();
const clean = (s) => stripProvenance(String(s || "").replace(/\*\*/g, "").replace(/:$/, "").trim());
const isUser = (name, speaker) => {
  if (!speaker) return false;
  const cn = clean(name).toLowerCase();
  const cs = clean(speaker).toLowerCase();
  return cn === cs || (!/\s/.test(cs) && cn.split(/\s+/)[0] === cs);
};
const secs = (t) => t.split(":").map(Number).reduce((a, b) => a * 60 + b, 0);
const META_LABEL = /^(date|time|attendees|participants|organizer|duration|title|location|status|context|summary|note|notes|agenda|source|recording|transcript|project|goal|topic|owner|link|links)$/i;
const EMPTY_BULLET = /^\s*[-*]\s+(\[[ xX]\]\s*)?_?(none|no decisions|no action items|n\/a)_?(?:\s|$|[.—–-])/i;
const PLAIN_SPEAKER_RE = /^\s*(?:\[([\d:]+)\]\s*)?(UNKNOWN_\d+|Speaker (?:[A-Z]|\d+)|\p{Lu}[\p{L}'.-]*(?:\s+(?:(?:de|da|di|du|del|della|van|von|der|den|la|le|el|al|bin|ibn|st\.?)|\p{Lu}[\p{L}'.-]*)){0,4}(?:\s*\((?:labelled|labeled)\s+[^)]+\))?)\s*:\s+(.+)$/u;
const FORBIDDEN_SLUGS = new Set(["__proto__", "constructor", "prototype"]);
function isValidCalendarDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ""));
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
function localDateString(ms) {
  const d = new Date(ms);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
const SIDECAR = /sources\/meetings\/[\w-]+-transcript/;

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
    if (on && /^\s*[-*]\s+\S/.test(raw) && !EMPTY_BULLET.test(raw)) n++;
  }
  return n;
}

function parseTranscriptWords(text, { structuredPage = false } = {}) {
  const words = {};
  const lines = normEol(text).split("\n");
  let lastAt = 0;
  let inTranscript = !structuredPage;
  let activeSpeaker = null;
  for (const raw of lines) {
    if (structuredPage) {
      const h2 = /^##\s+(.*)$/.exec(raw);
      if (h2) { inTranscript = /transcript/i.test(h2[1]); activeSpeaker = null; continue; }
      const h3 = /^###\s+(.*)$/.exec(raw);
      if (h3) {
        if (!inTranscript && /transcript/i.test(h3[1])) inTranscript = true;
        activeSpeaker = null;
        continue;
      }
    } else if (/^#{1,6}\s+/.test(raw)) {
      activeSpeaker = null;
      continue;
    }
    if (!inTranscript) continue;
    if (!raw.trim()) { activeSpeaker = null; continue; }
    let m = /^\s*\*\*\[([\d:]+)\]\s+([^*:]{1,80}?)(?::\*\*|\*\*\s*:)\s*(.+)$/.exec(raw);
    if (m) m = [m[0], m[2], m[1], m[3]];
    if (!m) m = /^\s*\*\*([^*:]{1,80})(?::\*\*\s*(?:\(([\d:]+)\))?|\*\*\s*(?:\(([\d:]+)\))?\s*:)\s*(.+)$/.exec(raw);
    if (m && m.length === 5) m = [m[0], m[1], m[2] ?? m[3], m[4]];
    if (!m) {
      const p = PLAIN_SPEAKER_RE.exec(raw);
      if (p) m = [p[0], p[2], p[1], p[3]];
    }
    if (m && !META_LABEL.test(clean(m[1]))) {
      const sp = clean(m[1]);
      activeSpeaker = sp;
      words[sp] = (words[sp] ?? 0) + m[3].split(/\s+/).filter(Boolean).length;
      if (m[2]) lastAt = Math.max(lastAt, secs(m[2]));
    } else if (activeSpeaker && !/^\s*([-*]|>)/.test(raw)) {
      words[activeSpeaker] = (words[activeSpeaker] ?? 0) + raw.trim().split(/\s+/).filter(Boolean).length;
    }
  }
  return { words, lastAt };
}

export function card(rawMd, { speaker, transcriptText = null, preferTranscript = false } = {}) {
  const md = normEol(rawMd);
  const fm = frontmatter(md);
  const structuredPage = /^---\n/.test(md) || /^#{2,3}\s+/m.test(md);
  let parsed = parseTranscriptWords(md, { structuredPage });
  if (transcriptText !== null && (preferTranscript || Object.keys(parsed.words).length === 0)) {
    const stripped = normEol(transcriptText).replace(/^---\n[\s\S]*?\n---\n/, "");
    const side = parseTranscriptWords(stripped, { structuredPage: false });
    if (Object.keys(side.words).length > 0 || Object.keys(parsed.words).length === 0) parsed = side;
  }
  const { words, lastAt } = parsed;
  const start = Date.parse(fm.start ?? ""), end = Date.parse(fm.end ?? "");
  const dur = /\*\*Duration:\*\*\s*(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?)?)?)?/i.exec(md);
  const stated = dur && (dur[1] || dur[2]) ? Number(dur[1] ?? 0) * 60 + Number(dur[2] ?? 0) : null;
  const fmDur = Number(fm.duration_minutes ?? fm.duration);
  const minutes = stated ? stated : Number.isFinite(fmDur) && fmDur > 0 ? fmDur : !Number.isNaN(start) && !Number.isNaN(end) && end > start ? Math.round((end - start) / 60_000) : lastAt ? Math.round(lastAt / 60) : null;
  const total = Object.values(words).reduce((a, b) => a + b, 0);
  const matchedSpeakers = speaker ? Object.keys(words).filter((n) => isUser(n, speaker)) : [];
  const ambiguous = matchedSpeakers.length > 1;
  const matched = matchedSpeakers.length === 1;
  const mine = matched ? words[matchedSpeakers[0]] : 0;
  const decisions = bullets(md, /decisions?/i), actions = bullets(md, /action items?|next steps/i);
  const ratio = speaker && total && matched ? Math.round((mine / total) * 100) / 100 : null;
  return {
    minutes,
    speakers: Object.entries(words).map(([name, w]) => ({ name, words: w, share: total ? Math.round((w / total) * 100) / 100 : 0 })).sort((a, b) => b.words - a.words),
    user_talk_share: ratio,
    ...(ambiguous ? { speaker_ambiguous: matchedSpeakers, note: "more than one speaker matches that name; pass the full label with --speaker" } : {}),
    ...(speaker && total > 0 && matchedSpeakers.length === 0 ? { speaker_matched: false, note: "configured speaker name did not match any transcript speaker; user_talk_share is unknown" } : {}),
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

export const scoresPath = (env = process.env) => {
  const home = (env === process.env ? process.env.GSKILLS_HOME : env?.GSKILLS_HOME)?.trim();
  return join(home || join(homedir(), ".gskills"), "skill-state", cursorKeyForConnection("meeting-scores.json", null, env));
};

export function loadScores(path) {
  if (!existsSync(path)) return {};
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a scores file");
  return data;
}

export function checkScore(s) {
  const problems = [];
  if (!s || typeof s !== "object" || Array.isArray(s)) return ["score must be a JSON object"];
  if (typeof s.slug !== "string" || !s.slug.trim()) problems.push("slug is required");
  else if (FORBIDDEN_SLUGS.has(s.slug.trim())) problems.push("slug uses a reserved object key");
  if (!isValidCalendarDate(s.date ?? "")) problems.push("date must be a valid calendar date YYYY-MM-DD (the meeting's date)");
  if (s.skip === false && s.score_skip === true) {
    problems.push("conflicting skip and score_skip values");
    return problems;
  }
  if (s.skip === true || (s.skip === undefined && s.score_skip === true)) return problems;
  if (!ASYNC.has(s.async)) problems.push("async must be live-required, could-be-async or mixed");
  if (!(Number.isInteger(s.leverage) && s.leverage >= 1 && s.leverage <= 5)) problems.push("leverage must be a whole number from 1 to 5");
  if (typeof s.kind !== "string" || !s.kind.trim()) problems.push("kind is required");
  if (s.minutes !== undefined && s.minutes !== null && !(typeof s.minutes === "number" && Number.isFinite(s.minutes) && s.minutes >= 0)) problems.push("minutes must be a non-negative number");
  const share = s.talk_share ?? s.user_talk_share;
  if (share !== undefined && share !== null && !(typeof share === "number" && Number.isFinite(share) && share >= 0 && share <= 1)) problems.push("talk_share must be a number between 0 and 1");
  if (s.decisions !== undefined && s.decisions !== null && !(Number.isInteger(s.decisions) && s.decisions >= 0)) problems.push("decisions must be a non-negative whole number");
  if (s.actions !== undefined && s.actions !== null && !(Number.isInteger(s.actions) && s.actions >= 0)) problems.push("actions must be a non-negative whole number");
  if (s.advice !== undefined && (!Array.isArray(s.advice) || s.advice.some((a) => typeof a !== "string"))) problems.push("advice must be a list of short phrases");
  return problems;
}

export function rollup(scores, since, { until = null } = {}) {
  const all = Object.values(scores || {}).filter((s) => s && typeof s === "object" && typeof s.date === "string" && s.date >= since && (!until || s.date <= until));
  const scored = all.filter((s) => s.skip !== true);
  const kinds = {};
  const advice = new Map();
  let best = null;
  for (const s of scored) {
    const k = s.kind || "other";
    kinds[k] ??= { meetings: 0, minutes: 0, leverage_sum: 0, could_be_async: 0 };
    kinds[k].meetings++;
    kinds[k].minutes += Number(s.minutes) || 0;
    kinds[k].leverage_sum += s.leverage;
    if (s.async === "could-be-async") kinds[k].could_be_async++;
    if (
      !best
      || s.leverage > best.leverage
      || (s.leverage === best.leverage && (Number(s.minutes) || 0) > (Number(best.minutes) || 0))
      || (s.leverage === best.leverage && (Number(s.minutes) || 0) === (Number(best.minutes) || 0) && (s.date > best.date || (s.date === best.date && s.slug < best.slug)))
    ) {
      best = { slug: s.slug, date: s.date, kind: k, leverage: s.leverage, minutes: Number(s.minutes) || 0 };
    }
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
    ...(best ? { highest_leverage: best } : {}),
    repeated_advice: [...advice.values()].filter((e) => e.meetings.length >= 2).sort((a, b) => b.meetings.length - a.meetings.length),
  };
}

export function main(argv = process.argv.slice(2), { run, env = process.env, write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n"), nowMs = Date.now(), readStdin = () => readFileSync(0, "utf8") } = {}) {
  const exec = run ?? makeScriptRunner({ env });
  const [cmd, ...rest] = argv;
  if (cmd === "-h" || cmd === "--help" || rest.includes("-h") || rest.includes("--help")) {
    write("usage: scorecard.mjs card <meeting-slug> | card --file <page.md> [--transcript <transcript.md>] [--speaker <name>]\n       scorecard.mjs save < score.json\n       scorecard.mjs rollup [--since YYYY-MM-DD] [--until YYYY-MM-DD]");
    return 0;
  }
  const defaultSpeaker = (env === process.env ? process.env.GSKILLS_SPEAKER_NAME : env?.GSKILLS_SPEAKER_NAME)?.trim() || null;
  const opt = { file: null, transcript: null, slug: null, since: null, until: null, speaker: defaultSpeaker };
  const takeVal = (flag, idx) => {
    const val = rest[idx];
    if (!val || val.startsWith("-")) { write("missing value for " + flag); return null; }
    return val;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--file") { const v = takeVal(a, ++i); if (v === null) return 2; opt.file = v; }
    else if (a === "--transcript") { const v = takeVal(a, ++i); if (v === null) return 2; opt.transcript = v; }
    else if (a === "--speaker") { const v = takeVal(a, ++i); if (v === null) return 2; opt.speaker = v; }
    else if (a === "--since") { const v = takeVal(a, ++i); if (v === null) return 2; opt.since = v; }
    else if (a === "--until") { const v = takeVal(a, ++i); if (v === null) return 2; opt.until = v; }
    else if (!a.startsWith("-") && !opt.slug) opt.slug = a;
    else { write("unknown option: " + a); return 2; }
  }
  if (cmd === "card") {
    let md;
    let transcriptText = null;
    let sidecarNote = null;
    if (opt.file) {
      try { md = normEol(readFileSync(opt.file, "utf8")); } catch { write(JSON.stringify({ ok: false, problem: "could not read the file" })); return 1; }
      if (opt.transcript) {
        try { transcriptText = normEol(readFileSync(opt.transcript, "utf8")); } catch { write(JSON.stringify({ ok: false, problem: "could not read the transcript file" })); return 1; }
      } else {
        const sidecar = SIDECAR.exec(md)?.[0];
        if (sidecar && card(md).speakers.length === 0) {
          sidecarNote = "linked transcript sidecar (" + sidecar + ") was not fetched in --file mode; pass --transcript <file> or run by GBrain slug";
        }
      }
    } else if (opt.slug) {
      const r = exec("gbrain", ["get", opt.slug]);
      if (r.code !== 0) {
        const refusal = classifyRunResult(r);
        if (refusal.unavailable) {
          const problem = r.code === 127 && (refusal.code === "launcher_missing" || refusal.code === "GSKILLS_GBRAIN_MISSING")
            ? "GBrain is not installed"
            : refusal.message;
          write(JSON.stringify({ ok: false, problem, code: refusal.code, kind: refusal.kind, ...(refusal.fixLine ? { fix: refusal.fixLine } : {}) }));
          writeErr(formatUnavailableStderr(refusal));
          return SKILL_EXIT_UNAVAILABLE;
        }
        write(JSON.stringify({ ok: false, problem: "that page could not be read" }));
        return 1;
      }
      md = normEol(r.out);
      if (opt.transcript) {
        try { transcriptText = normEol(readFileSync(opt.transcript, "utf8")); } catch { write(JSON.stringify({ ok: false, problem: "could not read the transcript file" })); return 1; }
      } else {
        const sidecar = SIDECAR.exec(md)?.[0];
        if (sidecar && card(md).speakers.length === 0) {
          const t = exec("gbrain", ["get", sidecar]);
          if (t.code === 0) transcriptText = normEol(t.out);
          else {
            const sideRefusal = classifyRunResult(t);
            sidecarNote = sideRefusal.unavailable
              ? "linked transcript sidecar (" + sidecar + ") unavailable: " + sideRefusal.message
              : "linked transcript sidecar (" + sidecar + ") could not be read";
          }
        }
      }
    } else { write("card needs a meeting page slug or --file"); return 2; }
    const res = card(md, { speaker: opt.speaker ?? undefined, transcriptText, preferTranscript: Boolean(opt.transcript) });
    write(JSON.stringify({
      ok: true,
      ...(opt.speaker ? {} : { note: "no speaker name: set GSKILLS_SPEAKER_NAME or pass --speaker to get the user's talk share" }),
      ...(sidecarNote ? { transcript_status: "unreadable", transcript_note: sidecarNote } : {}),
      ...res,
    }, null, 2));
    return 0;
  }
  if (cmd === "save") {
    let entry;
    try { entry = JSON.parse(readStdin()); } catch { write(JSON.stringify({ ok: false, problem: "save reads one JSON object on stdin" })); return 2; }
    const problems = checkScore(entry);
    if (problems.length) { write(JSON.stringify({ ok: false, problems })); return 2; }
    if (entry.skip === undefined && entry.score_skip === true) entry.skip = true;
    if (entry.talk_share === undefined && entry.user_talk_share !== undefined) entry.talk_share = entry.user_talk_share;
    const path = scoresPath(env);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const lock = path + ".lock";
    let held = false;
    for (let i = 0; i < 40 && !held; i++) {
      try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); held = true; } catch (e) {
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
    const today = localDateString(nowMs);
    const since = opt.since ?? localDateString(nowMs - 6 * 86_400_000);
    const until = opt.until ?? today;
    if (!isValidCalendarDate(since)) { write("--since must be a valid YYYY-MM-DD date"); return 2; }
    if (!isValidCalendarDate(until)) { write("--until must be a valid YYYY-MM-DD date"); return 2; }
    if (since > until) { write("--since must be on or before --until"); return 2; }
    let scores;
    try { scores = loadScores(scoresPath(env)); } catch { write(JSON.stringify({ ok: false, problem: "the scores file can't be read" })); return 1; }
    const listRes = exec("gbrain", ["list", "--type", "meeting", "--updated-after", since + "T00:00:00Z", "--limit", "100", "--json"]);
    const listRefusal = classifyRunResult(listRes);
    const rows = json(listRes);
    const inWindow = (row) => {
      const slug = typeof row === "string" ? row : row?.slug ?? "";
      const m = /(?:^|[^\d])(\d{4}-\d{2}-\d{2})(?:$|[^\d])/.exec(slug);
      if (m) return m[1] >= since && m[1] <= until;
      const updated = typeof row === "object" && typeof row?.updated_at === "string" ? row.updated_at.slice(0, 10) : null;
      return updated ? updated >= since && updated <= until : true;
    };
    const unscoredRows = Array.isArray(rows) ? rows.filter((x) => x && typeof x.slug === "string" && !x.slug.startsWith("calendar/") && !scores[x.slug] && inWindow(x)) : null;
    const unscored = unscoredRows ? unscoredRows.map((x) => x.slug) : null;
    const truncated = Array.isArray(rows) && rows.length >= 100;
    write(JSON.stringify({
      ok: true,
      since,
      until,
      ...rollup(scores, since, { until }),
      unscored,
      ...(truncated ? { unscored_truncated: true } : {}),
      ...(unscored === null ? { note: listRefusal.unavailable ? listRefusal.message : "GBrain could not list meeting pages, so unscored meetings are unknown" } : {}),
      ...(unscored === null && listRefusal.unavailable && listRefusal.fixLine ? { fix: listRefusal.fixLine } : {}),
    }, null, 2));
    if (unscored === null && listRefusal.unavailable) {
      writeErr(formatUnavailableStderr(listRefusal));
      return SKILL_EXIT_UNAVAILABLE;
    }
    return 0;
  }
  write("usage: scorecard.mjs card <meeting-slug> | card --file <page.md> [--transcript <transcript.md>] [--speaker <name>]\n       scorecard.mjs save < score.json\n       scorecard.mjs rollup [--since YYYY-MM-DD] [--until YYYY-MM-DD]");
  return 2;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
