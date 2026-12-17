#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { EXIT_CODES, SkillError, runCli, schemaError, writeFileAtomic } from "../../../lib/skill-cli.mjs";

const skill = "video-clip";
const usage = "node timeline-pack.mjs FILE.srt|FILE.vtt|FILE.json [--duration SECONDS] [--svg FILE.svg [--force]] [--json]";
const example = '[{"start":0,"end":1.25,"text":"Opening"}]';

function invalid(pointer, expected) {
  throw schemaError({ skill, pointer, expected, example });
}

function clock(value, vtt, pointer) {
  const match = (vtt ? /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/ : /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/).exec(value);
  if (!match) invalid(pointer, vtt ? "[HH:]MM:SS.mmm" : "HH:MM:SS,mmm");
  return Number(match[1] ?? 0) * 3600000 + Number(match[2]) * 60000 + Number(match[3]) * 1000 + Number(match[4]);
}

function subtitles(text, vtt) {
  const blocks = text.replace(/\r\n?/g, "\n").trimEnd().split(/\n(?:[ \t]*\n)+/);
  if (vtt) {
    const header = blocks.shift();
    if (!/^WEBVTT(?:[ \t].*)?$/.test(header) || header.includes("-->")) invalid("/", "WEBVTT header and a blank line before the first cue");
  }
  const cues = [];
  for (const block of blocks) {
    if (vtt && !block.includes("-->") && (/^NOTE(?:[ \t\n]|$)/.test(block) || (!cues.length && /^(STYLE|REGION)[ \t]*\n/.test(block)))) continue;
    const lines = block.split("\n");
    const pointer = `/${cues.length}`;
    if (!vtt || !lines[0].includes("-->")) {
      const id = lines.shift();
      if (!vtt && !/^\d+$/.test(id)) invalid(pointer, "a numeric SRT cue identifier");
    }
    const times = lines.shift()?.trim().match(/^(\S+)[ \t]+-->[ \t]+(\S+)(.*)$/);
    const settings = times?.[3];
    if (!times || (settings && (!vtt || !/^(?:\s+[\w-]+:\S+)+$/.test(settings))) || lines.some(line => line.includes("-->"))) {
      invalid(pointer, "one timing line per cue, separated by blank lines");
    }
    cues.push({ start: clock(times[1], vtt, `${pointer}/start`), end: clock(times[2], vtt, `${pointer}/end`), text: lines.join("\n") });
  }
  return cues;
}

function millis(seconds, pointer) {
  if (!Number.isFinite(seconds)) invalid(pointer, "a number of seconds");
  const ms = Math.round(seconds * 1000);
  if (ms / 1000 !== seconds || !Number.isSafeInteger(ms)) invalid(pointer, "numeric seconds with millisecond precision");
  return ms;
}

function timeline(text, ext, limit) {
  const raw = text.replace(/^\uFEFF/, "");
  let cues;
  if (ext === ".json") {
    try { cues = JSON.parse(raw); } catch { invalid("/", "valid JSON"); }
  } else cues = subtitles(raw, ext === ".vtt");
  if (!Array.isArray(cues) || !cues.length || cues.length > 10000) invalid("/", "1 to 10000 transcript cues");
  let previous = 0;
  return cues.map((cue, i) => {
    if (typeof cue?.text !== "string" || !cue.text.trim()) invalid(`/${i}/text`, "nonempty transcript text");
    const start = ext === ".json" ? millis(cue.start, `/${i}/start`) : cue.start;
    const end = ext === ".json" ? millis(cue.end, `/${i}/end`) : cue.end;
    if (!Number.isSafeInteger(start) || start < previous) invalid(`/${i}/start`, `a start at or after ${previous / 1000} seconds`);
    if (!Number.isSafeInteger(end) || end <= start || end > limit) invalid(`/${i}/end`, "an end after the start and within the supplied duration");
    previous = end;
    return { start_ms: start, end_ms: end };
  });
}

function strip(cues, duration) {
  const scale = ms => 920 * ms / duration;
  const bars = cues.map(({ start_ms, end_ms }, i) =>
    `<rect x="${20 + scale(start_ms)}" y="30" width="${scale(end_ms - start_ms)}" height="28" fill="${i % 2 ? "#0e7490" : "#1e3a8a"}"><title>${i + 1}: ${start_ms}–${end_ms} ms</title></rect>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 84" role="img" aria-label="${cues.length} cuts over ${duration / 1000} seconds">
<rect width="960" height="84" fill="#f8fafc"/>
<rect x="20" y="30" width="920" height="28" fill="#e2e8f0"/>
${bars.join("\n")}
<g fill="#172554" font-family="sans-serif" font-size="14"><text x="20" y="21">${cues.length} cuts</text><text x="20" y="76">0 s</text><text x="940" y="76" text-anchor="end">${duration / 1000} s</text></g>
</svg>\n`;
}

process.exitCode = await runCli({
  skill, usage, spec: { duration: { type: "number" }, svg: { type: "string" } },
  selftest: [{ name: "Read exact cut boundaries", run: () => ({ ok: timeline(example, ".json", 2000)[0].end_ms === 1250 }) }],
  main({ positionals, flags }) {
    const [file] = positionals;
    const ext = extname(file ?? "").toLowerCase();
    if (positionals.length !== 1 || ![".srt", ".vtt", ".json"].includes(ext) || (flags.force && !flags.svg) || flags.disable.length ||
        flags.config !== undefined || flags["fail-on"] !== undefined || (flags.svg !== undefined && !/\.svg$/i.test(flags.svg))) {
      throw new SkillError("GSKILLS_VIDEO_USAGE", "Name one transcript and optionally a new SVG file.", { skill, exitCode: EXIT_CODES.USAGE, fix: usage });
    }
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 2 * 1024 * 1024) invalid("/", "a regular transcript file up to 2 MiB");
    const output = flags.force && statSync(flags.svg, { throwIfNoEntry: false });
    if (output && st.dev === output.dev && st.ino === output.ino) invalid("/svg", "a destination different from the transcript");
    const limit = flags.duration === undefined ? Infinity : millis(flags.duration, "/duration");
    if (limit <= 0) invalid("/duration", "a positive duration in seconds");
    const cues = timeline(readFileSync(file, "utf8"), ext, limit);
    const duration = Number.isFinite(limit) ? limit : cues.at(-1).end_ms;
    const svg = flags.svg && writeFileAtomic(flags.svg, strip(cues, duration), { skill, force: flags.force }).path;
    return {
      data: { ok: true, duration_ms: duration, cues, svg },
      text: `${cues.length} cuts on a ${duration / 1000} s timeline${svg ? `; preview: ${svg}` : ""}.\n` +
        cues.map(({ start_ms, end_ms }, i) => `${i + 1}: ${start_ms / 1000} → ${end_ms / 1000} s\n`).join(""),
    };
  },
});
