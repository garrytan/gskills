#!/usr/bin/env node
// Lists candidate lines from a meeting page for the follow-up pass: what the
// user said they would do, what others asked of them, what others promised,
// the decisions and action items already written, and who spoke how much.
// It only finds candidates; the agent reads each one in context and decides.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  classifyRunResult,
  formatUnavailableStderr,
  makeScriptRunner,
  SKILL_EXIT_UNAVAILABLE,
} from "../../../lib/gbrain-bin.mjs";

const COMMIT = /\b(i'?ll|i will|i'm going to|i am going to|let me|i can (send|intro|introduce|share|connect|follow)|we'?ll|we will|i owe|i need to|i should|happy to (send|intro|introduce|share)|will (send|intro|introduce|share|follow up))\b/i;
const ASK = /\b(can you|could you|would you|will you|please (send|share|intro|introduce)|send me|intro me|introduce me|let me know|get back to (me|us))\b/i;
const DAYWORD = /\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|this week|end of (the )?(day|week|month)|eod|eow|by \d{1,2}(st|nd|rd|th)?)\b/i;
const META_LABEL = /^(date|time|attendees|participants|organizer|duration|title|location|status|context|summary|note|notes|agenda|source|recording|transcript|project|goal|topic|owner|link|links)$/i;
const EMPTY_BULLET = /^\s*[-*]\s+(\[[ xX]\]\s*)?_?(none|no action items|no decisions|n\/a)_?(?:\s|$|[.—–-])/i;
const PLAIN_SPEAKER_RE = /^\s*(?:\[([\d:]+)\]\s*)?(UNKNOWN_\d+|Speaker (?:[A-Z]|\d+)|\p{Lu}[\p{L}'.-]*(?:\s+(?:(?:de|da|di|du|del|della|van|von|der|den|la|le|el|al|bin|ibn|st\.?)|\p{Lu}[\p{L}'.-]*)){0,4}(?:\s*\((?:labelled|labeled)\s+[^)]+\))?)\s*:\s+(.+)$/u;
const SIDECAR = /sources\/meetings\/[\w-]+-transcript/;



const normEol = (s) => String(s || "").replace(/\r\n?/g, "\n");
const normQuotes = (s) => String(s || "").replace(/[\u2018\u2019]/g, "'");
const stripProvenance = (s) => String(s || "").replace(/\s*\((?:labelled|labeled)\s+[^)]+\)\s*$/i, "").trim();
const clean = (s) => stripProvenance(String(s || "").replace(/\*\*/g, "").replace(/:$/, "").trim());
const same = (a, b) => {
  const ca = clean(a).toLowerCase(), cb = clean(b).toLowerCase();
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  const fa = ca.split(/\s+/)[0], fb = cb.split(/\s+/)[0];
  return fa === fb && (!/\s/.test(ca) || !/\s/.test(cb));
};

export function turns(rawMarkdown, { source = null, startLine = 1, rawTranscript = false } = {}) {
  const markdown = normEol(rawMarkdown);
  const lines = markdown.split("\n");
  const structuredPage = !rawTranscript && (/^---\n/.test(markdown) || /^#{2,3}\s+/m.test(markdown));
  const out = [];
  let inTranscript = !structuredPage;
  lines.forEach((raw, i) => {
    if (!rawTranscript) {
      const h2 = /^##\s+(.*)$/.exec(raw);
      if (h2) { inTranscript = /transcript/i.test(h2[1]); return; }
      const h3 = /^###\s+(.*)$/.exec(raw);
      if (h3) {
        if (!inTranscript && /transcript/i.test(h3[1])) inTranscript = true;
        return;
      }
    }
    if (!inTranscript) return;
    let m = /^\s*\*\*\[([\d:]+)\]\s+([^*:]{1,80}?)(?::\*\*|\*\*\s*:)\s*(.+)$/.exec(raw);
    if (m) m = [m[0], m[2], m[1], m[3]];
    if (!m) m = /^\s*\*\*([^*:]{1,80})(?::\*\*\s*(?:\(([\d:]+)\))?|\*\*\s*(?:\(([\d:]+)\))?\s*:)\s*(.+)$/.exec(raw);
    if (m && m.length === 5) m = [m[0], m[1], m[2] ?? m[3], m[4]];
    if (!m) {
      const p = PLAIN_SPEAKER_RE.exec(raw);
      if (p) m = [p[0], p[2], p[1], p[3]];
    }
    if (m && !META_LABEL.test(clean(m[1]))) {
      out.push({
        line: startLine + i,
        ...(source ? { source } : {}),
        speaker: clean(m[1]),
        at: m[2] ?? null,
        text: m[3].trim(),
      });
    } else if (out.length > 0 && raw.trim() && !/^#{1,6}\s/.test(raw) && !/^---+$/.test(raw.trim())) {
      out[out.length - 1].text += " " + raw.trim();
    }
  });
  return out;
}

function section(rawMarkdown, name) {
  const lines = normEol(rawMarkdown).split("\n");
  const items = [];
  let on = false;
  lines.forEach((raw, i) => {
    const h = /^#{2,3}\s+(.*)$/.exec(raw);
    if (h) { on = name.test(h[1]); return; }
    if (on && /^\s*[-*]\s+/.test(raw) && !EMPTY_BULLET.test(raw)) items.push({ line: i + 1, text: raw.replace(/^\s*[-*]\s+(\[[ xX]\]\s*)?/, "").trim(), done: /\[[xX]\]/.test(raw) });
  });
  return items;
}

function stripFrontmatterWithOffset(rawText) {
  const text = normEol(rawText);
  const m = /^---\n[\s\S]*?\n---\n?/.exec(text);
  if (!m) return { body: text, startLine: 1 };
  const skipped = m[0].split("\n").length - 1;
  return { body: text.slice(m[0].length), startLine: skipped + 1 };
}

export function scan(rawMarkdown, { speaker, transcriptText = null, transcriptSource = null } = {}) {
  const markdown = normEol(rawMarkdown);
  const inline = turns(markdown);
  let all = inline;
  let transcript_status = inline.length > 0 ? "inline" : "none";
  if (transcriptText !== null) {
    const { body, startLine } = stripFrontmatterWithOffset(transcriptText);
    const side = turns(body, { source: transcriptSource || "transcript", startLine, rawTranscript: true });
    if (side.length > 0 || inline.length === 0) {
      all = side;
      transcript_status = side.length > 0 ? "sidecar" : "unparsed";
    }
  }
  const counts = {};
  for (const t of all) counts[t.speaker] = (counts[t.speaker] ?? 0) + 1;
  const matched = speaker ? [...new Set(all.filter((t) => same(t.speaker, speaker)).map((t) => t.speaker))] : [];
  const ambiguous = matched.length > 1;
  const mine = speaker && !ambiguous ? all.filter((t) => same(t.speaker, speaker)) : [];
  const others = speaker && !ambiguous ? all.filter((t) => !same(t.speaker, speaker)) : [];
  const tag = (t) => ({
    line: t.line,
    ...(t.source ? { source: t.source } : {}),
    ...(t.at ? { at: t.at } : {}),
    speaker: t.speaker,
    text: t.text.length > 300 ? t.text.slice(0, 297) + "..." : t.text,
    ...(DAYWORD.test(normQuotes(t.text)) ? { has_date: true } : {}),
  });
  const noTurnsNote = all.length === 0 ? "no speaker turns recognised in transcript; inspect the notes or transcript directly" : null;
  const unmatchedSpeaker = speaker && !ambiguous && all.length > 0 && mine.length === 0;
  return {
    speaker: speaker ?? null,
    user_spoke: speaker && !ambiguous && all.length > 0 ? mine.length > 0 : null,
    ...(unmatchedSpeaker ? { speaker_matched: false, unmatched_speaker_note: "supplied speaker label matched no turn in the transcript; confirm which speaker label is the user before skipping commitments" } : speaker && !ambiguous && all.length > 0 ? { speaker_matched: true } : {}),
    ...(ambiguous ? { speaker_ambiguous: matched, note: "more than one speaker matches that name; pass the full label with --speaker" } : noTurnsNote ? { note: noTurnsNote } : {}),
    transcript_status,
    ...(transcriptSource ? { transcript_source: transcriptSource } : {}),
    speakers: Object.entries(counts).map(([name, turns]) => ({ name, turns })).sort((a, b) => b.turns - a.turns),
    commitments: mine.filter((t) => COMMIT.test(normQuotes(t.text))).map(tag),
    asked_of_user: others.filter((t) => ASK.test(normQuotes(t.text))).map(tag),
    owed_to_user: others.filter((t) => COMMIT.test(normQuotes(t.text))).map(tag),
    action_items: section(markdown, /action items?|next steps|follow[- ]?ups?/i),
    decisions: section(markdown, /decisions?/i),
    transcript_turns: all.length,
  };
}

export function main(argv = process.argv.slice(2), { run, env = process.env, write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n") } = {}) {
  const exec = run ?? makeScriptRunner({ env });
  if (argv.includes("-h") || argv.includes("--help")) {
    write("usage: scan.mjs <meeting-slug> | --file <page.md> [--transcript <transcript.md>] [--speaker <the user's name in the transcript>]");
    return 0;
  }
  const defaultSpeaker = (env === process.env ? process.env.GSKILLS_SPEAKER_NAME : env?.GSKILLS_SPEAKER_NAME)?.trim() || null;
  const opt = { file: null, transcript: null, slug: null, speaker: defaultSpeaker };
  const takeVal = (flag, idx) => {
    const val = argv[idx];
    if (!val || val.startsWith("-")) { write("missing value for " + flag); return null; }
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file") { const v = takeVal(a, ++i); if (v === null) return 2; opt.file = v; }
    else if (a === "--transcript") { const v = takeVal(a, ++i); if (v === null) return 2; opt.transcript = v; }
    else if (a === "--speaker") { const v = takeVal(a, ++i); if (v === null) return 2; opt.speaker = v; }
    else if (!a.startsWith("-") && !opt.slug) opt.slug = a;
    else { write("unknown option: " + a); return 2; }
  }
  if (opt.file && opt.slug) { write("pass either a meeting slug or --file, not both"); return 2; }
  if (!opt.file && !opt.slug) { write("give a meeting page slug or --file"); return 2; }
  let markdown;
  let transcriptText = null;
  let transcriptSource = null;
  let sidecarUnreadable = false;
  if (opt.file) {
    try { markdown = normEol(readFileSync(opt.file, "utf8")); } catch { write(JSON.stringify({ ok: false, problem: "could not read the file" })); return 1; }
    if (opt.transcript) {
      try { transcriptText = normEol(readFileSync(opt.transcript, "utf8")); transcriptSource = opt.transcript; }
      catch { write(JSON.stringify({ ok: false, problem: "could not read the transcript file" })); return 1; }
    } else {
      const sidecar = SIDECAR.exec(markdown)?.[0];
      if (turns(markdown).length === 0 && sidecar) {
        sidecarUnreadable = true;
        transcriptSource = sidecar;
      }
    }
  } else {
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
    markdown = normEol(r.out);
    if (opt.transcript) {
      try { transcriptText = normEol(readFileSync(opt.transcript, "utf8")); transcriptSource = opt.transcript; }
      catch { write(JSON.stringify({ ok: false, problem: "could not read the transcript file" })); return 1; }
    } else {
      const sidecar = SIDECAR.exec(markdown)?.[0];
      if (turns(markdown).length === 0 && sidecar) {
        const t = exec("gbrain", ["get", sidecar]);
        if (t.code === 0) { transcriptText = normEol(t.out); transcriptSource = sidecar; }
        else {
          const sideRefusal = classifyRunResult(t);
          if (sideRefusal.unavailable) {
            const problem = t.code === 127 && (sideRefusal.code === "launcher_missing" || sideRefusal.code === "GSKILLS_GBRAIN_MISSING")
              ? "GBrain is not installed"
              : sideRefusal.message;
            write(JSON.stringify({ ok: false, problem, code: sideRefusal.code, kind: sideRefusal.kind, ...(sideRefusal.fixLine ? { fix: sideRefusal.fixLine } : {}) }));
            writeErr(formatUnavailableStderr(sideRefusal));
            return SKILL_EXIT_UNAVAILABLE;
          }
          sidecarUnreadable = true;
          transcriptSource = sidecar;
        }
      }
    }
  }
  const result = scan(markdown, { speaker: opt.speaker ?? undefined, transcriptText, transcriptSource });
  if (sidecarUnreadable) {
    result.transcript_status = "unreadable";
    result.note = "linked transcript sidecar could not be read; pass --transcript <file> or run by GBrain slug; results reflect the meeting page notes only";
  }
  const speakerNote = !opt.speaker ? { speaker_note: "no speaker name given: commitments and asks need --speaker or GSKILLS_SPEAKER_NAME" } : {};
  write(JSON.stringify({ ok: true, ...speakerNote, ...result }, null, 2));
  return 0;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
