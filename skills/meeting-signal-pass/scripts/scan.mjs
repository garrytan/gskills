#!/usr/bin/env node
// Lists candidate lines from a meeting page for the follow-up pass: what the
// user said they would do, what others asked of them, the decisions and action
// items already written, and who spoke how much. It only finds candidates; the
// agent reads each one in context and decides.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

const COMMIT = /\b(i'?ll|i will|i'm going to|i am going to|let me|i can (send|intro|introduce|share|connect|follow)|we'?ll|we will|i owe|i need to|i should|happy to (send|intro|introduce|share)|will (send|intro|introduce|share|follow up)|follow up)\b/i;
const ASK = /\b(can you|could you|would you|will you|please (send|share|intro|introduce)|send me|intro me|introduce me|let me know|get back to (me|us))\b/i;
const DAYWORD = /\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|this week|end of (the )?(day|week|month)|eod|eow|by \d{1,2}(st|nd|rd|th)?)\b/i;

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

const clean = (s) => s.replace(/\*\*/g, "").trim();
const same = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase() || clean(a).toLowerCase().split(/\s+/)[0] === clean(b).toLowerCase().split(/\s+/)[0] && !/\s/.test(clean(b));

export function turns(markdown) {
  const lines = markdown.split("\n");
  const out = [];
  let inTranscript = false;
  lines.forEach((raw, i) => {
    const h = /^#{1,3}\s+(.*)$/.exec(raw);
    if (h) { inTranscript = /transcript/i.test(h[1]); return; }
    let m = /^\s*\*\*([^*]{1,80})\*\*\s*(?:\(([\d:]+)\))?\s*:\s*(.+)$/.exec(raw);
    if (!m && inTranscript) {
      const p = /^\s*(?:\[([\d:]+)\]\s*)?([A-Z][\w .'-]{0,60}?|UNKNOWN_\d+|Speaker \d+)\s*:\s+(.+)$/.exec(raw);
      if (p) m = [p[0], p[2], p[1], p[3]];
    }
    if (m && !/^(date|attendees|organizer|duration|title|location)$/i.test(clean(m[1]))) out.push({ line: i + 1, speaker: clean(m[1]), at: m[2] ?? null, text: m[3].trim() });
  });
  return out;
}

function section(markdown, name) {
  const lines = markdown.split("\n");
  const items = [];
  let on = false;
  lines.forEach((raw, i) => {
    const h = /^#{2,3}\s+(.*)$/.exec(raw);
    if (h) { on = name.test(h[1]); return; }
    if (on && /^\s*[-*]\s+/.test(raw)) items.push({ line: i + 1, text: raw.replace(/^\s*[-*]\s+(\[[ xX]\]\s*)?/, "").trim(), done: /\[[xX]\]/.test(raw) });
  });
  return items;
}

export function scan(markdown, { speaker } = {}) {
  const all = turns(markdown);
  const counts = {};
  for (const t of all) counts[t.speaker] = (counts[t.speaker] ?? 0) + 1;
  const matched = speaker ? [...new Set(all.filter((t) => same(t.speaker, speaker)).map((t) => t.speaker))] : [];
  const ambiguous = matched.length > 1;
  const mine = speaker && !ambiguous ? all.filter((t) => same(t.speaker, speaker)) : [];
  const tag = (t) => ({ line: t.line, ...(t.at ? { at: t.at } : {}), speaker: t.speaker, text: t.text.length > 300 ? t.text.slice(0, 297) + "..." : t.text, ...(DAYWORD.test(t.text) ? { has_date: true } : {}) });
  return {
    speaker: speaker ?? null,
    user_spoke: speaker && !ambiguous ? mine.length > 0 : null,
    ...(ambiguous ? { speaker_ambiguous: matched, note: "more than one speaker matches that name; pass the full label with --speaker" } : {}),
    speakers: Object.entries(counts).map(([name, turns]) => ({ name, turns })).sort((a, b) => b.turns - a.turns),
    commitments: mine.filter((t) => COMMIT.test(t.text)).map(tag),
    asked_of_user: speaker && !ambiguous ? all.filter((t) => !same(t.speaker, speaker) && ASK.test(t.text)).map(tag) : [],
    action_items: section(markdown, /action items?|next steps|follow[- ]?ups?/i),
    decisions: section(markdown, /decisions?/i),
    transcript_turns: all.length,
  };
}

export function main(argv = process.argv.slice(2), { run = defaultRun, env = process.env, write = (s) => process.stdout.write(s + "\n") } = {}) {
  const opt = { file: null, slug: null, speaker: readEnv("GSKILLS_SPEAKER_NAME", { env }) ?? null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--file") opt.file = argv[++i];
    else if (a === "--speaker") opt.speaker = argv[++i];
    else if (a === "-h" || a === "--help") { write("usage: scan.mjs <meeting-slug> | --file <page.md>  [--speaker <the user's name in the transcript>]"); return 0; }
    else if (!a.startsWith("-") && !opt.slug) opt.slug = a;
    else { write("unknown option: " + a); return 2; }
  }
  if (!opt.file && !opt.slug) { write("give a meeting page slug or --file"); return 2; }
  let markdown;
  if (opt.file) {
    try { markdown = readFileSync(opt.file, "utf8"); } catch { write(JSON.stringify({ ok: false, problem: "could not read the file" })); return 1; }
  } else {
    const r = run("gbrain", ["get", opt.slug]);
    if (r.code !== 0) { write(JSON.stringify({ ok: false, problem: r.code === 127 ? "GBrain is not installed" : "that page could not be read" })); return 1; }
    markdown = r.out;
    const sidecar = /sources\/meetings\/[\w-]+-transcript/.exec(markdown)?.[0];
    if (turns(markdown).length === 0 && sidecar) {
      const t = run("gbrain", ["get", sidecar]);
      if (t.code === 0) markdown += "\n\n## Transcript\n\n" + t.out.replace(/^---\n[\s\S]*?\n---\n?/, "");
    }
  }
  const result = scan(markdown, { speaker: opt.speaker ?? undefined });
  write(JSON.stringify({ ok: true, ...(opt.speaker ? {} : { note: "no speaker name given: commitments and asks need --speaker or GSKILLS_SPEAKER_NAME" }), ...result }, null, 2));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
