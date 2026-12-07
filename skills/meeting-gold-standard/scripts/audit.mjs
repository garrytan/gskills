#!/usr/bin/env node
// Audits one meeting page against a fixed bar: the facts in its frontmatter,
// links to the people who were there, decisions and action items with owners,
// quotes that really appear in the transcript, and speakers who were really
// in the meeting. Prints a score, what blocks, and where; changes nothing.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function defaultRun(cmd, args) {
  try { return { code: 0, out: execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

const squash = (s) => s.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^a-z0-9']+/g, " ").trim();
const clean = (s) => s.replace(/\*\*/g, "").trim();

function parse(md) {
  const lines = md.split("\n");
  const fmEnd = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const fm = {};
  let listKey = null;
  for (let i = 1; i < fmEnd; i++) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (kv) { listKey = kv[2] === "" ? kv[1] : null; fm[kv[1]] = kv[2].startsWith("[") ? kv[2].slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean) : kv[2] === "" ? [] : kv[2].replace(/^["']|["']$/g, ""); continue; }
    const item = /^\s+-\s+(.*)$/.exec(lines[i]);
    if (item && listKey) fm[listKey].push(item[1].replace(/^["']|["']$/g, ""));
  }
  const sections = [];
  let cur = { name: "", start: fmEnd + 2, lines: [] };
  lines.forEach((raw, i) => {
    if (i <= fmEnd) return;
    const h = /^#{2,3}\s+(.*)$/.exec(raw);
    if (h) { sections.push(cur); cur = { name: h[1].trim(), start: i + 1, lines: [] }; return; }
    cur.lines.push({ n: i + 1, text: raw });
  });
  sections.push(cur);
  return { fm, sections, fmEnd };
}

const SIDECAR = /sources\/meetings\/[\w-]+-transcript/;
const fromSlug = (s) => s.replace(/^people\//, "").replace(/\.md$/, "").replace(/-/g, " ");

export function audit(md, { transcriptText = null } = {}) {
  const { fm, sections, fmEnd } = parse(md);
  const blocking = [], warnings = [];
  let score = 0;
  const find = (re) => sections.find((s) => re.test(s.name));
  const body = sections.flatMap((s) => s.lines);

  if (fmEnd < 0) blocking.push({ code: "no_frontmatter", line: 1, detail: "the page has no frontmatter block" });
  const h1 = body.find((l) => /^#\s+\S/.test(l.text))?.text.replace(/^#\s+/, "") ?? "";
  const dated = (s) => /\b\d{4}-\d{2}-\d{2}\b/.test(s);
  const checks = [["type", fm.type === "meeting"], ["title", !!(fm.title || h1)], ["date", !!(fm.date || fm.start || body.some((l) => /^\*\*Date:\*\*/i.test(l.text) && dated(l.text)) || dated(h1))]];
  for (const [name, ok] of checks) { if (ok) score += 5; else blocking.push({ code: "frontmatter_" + name, line: 1, detail: name === "type" ? "type must be meeting" : "frontmatter needs a " + name }); }
  const statedLine = body.find((l) => /^(\*\*)?Attendees:(\*\*)?/i.test(l.text));
  const lineItems = statedLine ? statedLine.text.replace(/^(\*\*)?Attendees:(\*\*)?/i, "").split(",").map((x) => x.trim()).filter(Boolean) : [];
  const attendeeSec = find(/^(attendees|participants)$/i);
  const secBullets = attendeeSec ? attendeeSec.lines.filter((l) => /^\s*[-*]\s+\S/.test(l.text)).map((l) => ({ n: l.n, raw: l.text.replace(/^\s*[-*]\s+/, "").trim() })) : [];
  const LINK_ONLY = /^(?:\[\[people\/[^\]|]+(?:\|[^\]]+)?\]\]|\[[^\]]+\]\((?:\.\.\/)*people\/[^)]+\))$/i;
  const HAS_LINK = /(?:\[\[people\/[^\]|]+(?:\|[^\]]+)?\]\]|\[[^\]]+\]\((?:\.\.\/)*people\/[^)]+\))/i;
  for (const item of lineItems) if (HAS_LINK.test(item) && !LINK_ONLY.test(item)) warnings.push({ code: "attendee_line_trailing_text", line: statedLine.n, detail: "attendee line has trailing text or roles beside a link; move roles to another section so GBrain captures the attended edge: " + item });
  for (const b of secBullets) if (HAS_LINK.test(b.raw) && !LINK_ONLY.test(b.raw)) warnings.push({ code: "attendee_line_trailing_text", line: b.n, detail: "attendee bullet has trailing text or roles beside a link; move roles to another section so GBrain captures the attended edge: " + b.raw });
  const fmAttendees = Array.isArray(fm.attendees) ? fm.attendees : [];
  const attendees = [...fmAttendees, ...lineItems, ...secBullets.map((b) => b.raw)];
  const nameOf = (a) => {
    const link = /\[([^\]]+)\]\([^)]*\)/.exec(a) ?? /\[\[[^\]|]*\|([^\]]+)\]\]/.exec(a);
    if (link) return link[1].trim();
    const wiki = /\[\[([^\]]+)\]\]/.exec(a);
    if (wiki) return fromSlug(wiki[1]);
    return /^people\//.test(a) ? fromSlug(a) : a.replace(/<[^>]*>/g, "").trim();
  };
  const seen = new Set();
  const names = attendees.map(nameOf).filter((a) => a && !a.includes("@") && !seen.has(a.toLowerCase()) && seen.add(a.toLowerCase()));
  if (attendees.length) score += 5; else warnings.push({ code: "no_attendees", line: 1, detail: "no attendees listed" });

  const text = body.map((l) => l.text).join("\n");
  const linkSource = text + "\n" + fmAttendees.filter((a) => /\[\[people\//i.test(a)).join("\n");
  const linked = names.filter((n) => new RegExp("\\[\\[people/[^\\]]*\\]\\]|\\]\\((\\.\\./)*people/", "i").test(linkSource) && (linkSource.toLowerCase().includes("people/" + n.toLowerCase().replace(/[^a-z0-9]+/g, "-")) || new RegExp("\\[" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\]\\(", "i").test(linkSource)));
  if (names.length) {
    score += Math.round((linked.length / names.length) * 20);
    for (const n of names.filter((x) => !linked.includes(x))) warnings.push({ code: "attendee_unlinked", line: statedLine?.n ?? attendeeSec?.start ?? 1, detail: "attendee has no link to a people page: " + n });
  } else score += 20;

  const summary = sections[0].lines.some((l) => l.text.trim() && !/^#|^(\*\*)?(date|attendees|organizer|duration):/i.test(l.text)) || !!find(/summary|overview|tl;?dr/i);
  if (summary) score += 5; else warnings.push({ code: "no_summary", line: fmEnd + 2, detail: "no summary before the first section" });
  if (find(/decisions?/i)) score += 5; else warnings.push({ code: "no_decisions_section", line: fmEnd + 2, detail: "no Key Decisions section (write 'none' if there were none)" });
  const actions = find(/action items?|next steps/i);
  if (actions) {
    const items = actions.lines.filter((l) => /^\s*[-*]\s+/.test(l.text));
    const ownerless = items.filter((l) => !/\[[ xX]\]/.test(l.text) || !/\b[A-Z][a-z]+\b|→|->|@/.test(l.text.replace(/^\s*[-*]\s+\[[ xX]\]\s*/, "")));
    score += ownerless.length ? 2 : 5;
    for (const l of ownerless) warnings.push({ code: "action_item_shape", line: l.n, detail: "an action item needs a checkbox and an owner" });
  } else warnings.push({ code: "no_action_items_section", line: fmEnd + 2, detail: "no Action Items section (write 'none' if there were none)" });
  const transcript = find(/transcript/i);
  const sourceLink = /\]\((\.\.\/)*sources\/|\[\[sources\//.test(text) || SIDECAR.test(text);
  if (transcript || sourceLink) score += 5; else warnings.push({ code: "no_transcript", line: fmEnd + 2, detail: "no transcript section and no link to the source transcript" });
  const tSource = transcript ? transcript.lines : transcriptText !== null ? transcriptText.split("\n").map((t, i) => ({ n: i + 1, text: t })) : null;
  if (!transcript && sourceLink && transcriptText === null) warnings.push({ code: "transcript_unreadable", line: fmEnd + 2, detail: "the page links a transcript that could not be read, so quotes and speakers were not checked" });

  const tLines = tSource ? tSource.map((l) => squash(l.text)).join(" ") : null;
  const quoted = (l) => [...l.text.matchAll(/["\u201c]([^"\u201d]{20,400})["\u201d]/g)].map((m) => ({ n: l.n, q: m[1] }));
  const blockquote = (l) => {
    const t = l.text.replace(/^\s*>\s?/, "").replace(/^\*\*[^*]{1,80}:?\*\*:?\s*/, "").replace(/\s+[\u2014\u2013-]+\s*[^\u2014\u2013-]{1,80}$/, "").trim();
    return t ? [{ n: l.n, q: t }] : [];
  };
  const quotes = sections.filter((s) => s !== transcript).flatMap((s) => s.lines.flatMap((l) => {
    const marked = quoted(l);
    return marked.length || !/quote/i.test(s.name) || !/^\s*>/.test(l.text) ? marked : blockquote(l);
  }));
  let ungrounded = 0;
  for (const { n, q } of quotes) {
    if (q.split(/\s+/).length < 5) continue;
    if (tLines === null) { warnings.push({ code: "quote_unverifiable", line: n, detail: "a quote with no transcript on the page to check it against" }); continue; }
    if (!tLines.includes(squash(q))) { ungrounded++; blocking.push({ code: "quote_not_in_transcript", line: n, detail: "a quote that does not appear in the transcript; fix it from the transcript or remove the quote marks" }); }
  }
  score += quotes.length && tLines !== null ? Math.round(((quotes.length - ungrounded) / quotes.length) * 25) : 25;

  if (tSource) {
    const speakers = new Set();
    for (const l of tSource) {
      const m = /^\s*\*\*([^*]{1,80})\*\*\s*(?:\([\d:]+\))?\s*:/.exec(l.text) ?? /^\s*(?:\[[\d:]+\]\s*)?(UNKNOWN_\d+|Speaker \d+|[A-Z][A-Za-z'.-]*(?: [A-Z][A-Za-z'.-]*){0,2})\s*:\s+/.exec(l.text);
      if (m && !/^(date|time|attendees|organizer|duration|title|location|source|note|notes|summary|agenda|transcript|recording)$/i.test(clean(m[1]))) speakers.add(clean(m[1]));
    }
    const known = names.map((n) => n.toLowerCase());
    const odd = [...speakers].filter((s) => !/^(UNKNOWN_\d+|Speaker \d+|Unknown speaker)$/i.test(s) && known.length && !known.some((k) => k === s.toLowerCase() || k.split(/\s+/)[0] === s.toLowerCase().split(/\s+/)[0]));
    const at = transcript ? transcript.start : 1;
    for (const s of odd) blocking.push({ code: "speaker_not_an_attendee", line: at, detail: (transcript ? "" : "in the linked transcript: ") + "a transcript speaker who is not among the attendees: " + s + "; check the speaker labels against the recording before trusting the page" });
    const unresolved = [...speakers].filter((s) => /^(UNKNOWN_\d+|Speaker \d+|Unknown speaker)$/i.test(s));
    if (unresolved.length) warnings.push({ code: "speakers_unresolved", line: at, detail: unresolved.length + " unresolved speaker labels" });
    score += odd.length ? 0 : 15;
  } else score += 15;

  const unchecked = tSource ? [] : [...(quotes.some((q) => q.q.split(/\s+/).length >= 5) ? ["quotes"] : []), "speakers"];
  return { score: Math.min(100, score), passed: blocking.length === 0 && score >= 80, blocking, warnings, ...(unchecked.length ? { unchecked } : {}) };
}

export function main(argv = process.argv.slice(2), { run = defaultRun, write = (s) => process.stdout.write(s + "\n") } = {}) {
  let file = null, slug = null, tfile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file") file = argv[++i];
    else if (argv[i] === "--transcript") tfile = argv[++i];
    else if (argv[i] === "-h" || argv[i] === "--help") { write("usage: audit.mjs <meeting-slug> | --file <page.md> [--transcript <transcript.md>]"); return 0; }
    else if (!argv[i].startsWith("-") && !slug) slug = argv[i];
    else { write("unknown option: " + argv[i]); return 2; }
  }
  let md;
  if (file) { try { md = readFileSync(file, "utf8"); } catch { write(JSON.stringify({ ok: false, problem: "could not read the file" })); return 1; } }
  else if (slug) { const r = run("gbrain", ["get", slug]); if (r.code !== 0) { write(JSON.stringify({ ok: false, problem: r.code === 127 ? "GBrain is not installed" : "that page could not be read" })); return 1; } md = r.out; }
  else { write("give a meeting page slug or --file"); return 2; }
  let transcriptText = null;
  if (tfile) { try { transcriptText = readFileSync(tfile, "utf8"); } catch { write(JSON.stringify({ ok: false, problem: "could not read the transcript file" })); return 1; } }
  else {
    const sidecar = SIDECAR.exec(md)?.[0];
    if (sidecar) { const t = run("gbrain", ["get", sidecar]); if (t.code === 0) transcriptText = t.out.replace(/^---\n[\s\S]*?\n---\n/, ""); }
  }
  const r = audit(md, { transcriptText });
  write(JSON.stringify({ ok: true, ...r }, null, 2));
  return r.passed ? 0 : 3;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
