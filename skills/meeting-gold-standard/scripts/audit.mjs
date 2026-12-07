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

function stripYamlVal(raw) {
  const s = raw.trim();
  if (!s || s.startsWith("#")) return "";
  const dbl = /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/.exec(s);
  if (dbl) return dbl[1].replace(/\\(["\\])/g, "$1").trim();
  const sgl = /^'((?:''|[^'])*)'(?:\s+#.*)?$/.exec(s);
  if (sgl) return sgl[1].replace(/''/g, "'").trim();
  return s.replace(/\s+#.*$/, "").trim();
}

function splitTopLevel(s, { parens = false } = {}) {
  const out = [];
  let cur = "", quote = null, depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === "\\" && i + 1 < s.length) { cur += s[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (parens && (ch === "(" || ch === "[")) { depth++; cur += ch; continue; }
    if (parens && (ch === ")" || ch === "]")) { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function parse(md) {
  const lines = md.split("\n");
  const fmEnd = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const fm = {};
  let listKey = null;
  for (let i = 1; i < fmEnd; i++) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (kv) {
      const val = kv[2].startsWith("#") ? "" : kv[2].trim();
      listKey = val === "" ? kv[1] : null;
      if (val.startsWith("[")) {
        const cleanFlow = val.replace(/\s+#[^"'\]]*$/, "").trim();
        const inner = cleanFlow.endsWith("]") ? cleanFlow.slice(1, -1) : cleanFlow.slice(1);
        fm[kv[1]] = splitTopLevel(inner).map(stripYamlVal).filter(Boolean);
      } else {
        fm[kv[1]] = val === "" ? [] : stripYamlVal(val);
      }
      continue;
    }
    const item = /^\s*-\s+(.*)$/.exec(lines[i]);
    if (item && listKey) {
      const v = stripYamlVal(item[1]);
      if (v) fm[listKey].push(v);
    }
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
  const nonTranscriptLines = sections.filter((s) => !/transcript/i.test(s.name)).flatMap((s) => s.lines);
  const statedLine = nonTranscriptLines.find((l) => /^(\*\*)?Attendees:(\*\*)?/i.test(l.text));
  const lineItems = statedLine ? splitTopLevel(statedLine.text.replace(/^(\*\*)?Attendees:(\*\*)?/i, ""), { parens: true }).map((x) => x.trim()).filter(Boolean) : [];
  const attendeeSec = find(/^(attendees|participants)$/i);
  const secBullets = attendeeSec ? attendeeSec.lines.filter((l) => /^[-*]\s+\S/.test(l.text)).map((l) => ({ n: l.n, raw: l.text.replace(/^[-*]\s+/, "").trim() })) : [];
  const normSlug = (s) => s.replace(/^(?:\.\.\/)+/, "").replace(/\.md$/i, "").trim().toLowerCase();
  const cleanPlainName = (s) => s
    .replace(/<[^>]*>/g, "")
    .replace(/\*\*|__|[*_]/g, "")
    .replace(/\s*(?:[\u2014\u2013]|\s-\s|\().*$/, "")
    .replace(/^(?:dr|mr|mrs|ms|prof)\.\s+/i, "")
    .trim();
  const parseAttendee = (raw) => {
    const trimmed = raw.trim();
    const exactWiki = /^\[\[(people\/[^\]|]+?)(?:\|([^\]]+))?\]\]$/i.exec(trimmed);
    if (exactWiki) {
      const targetSlug = normSlug(exactWiki[1]);
      return { raw: trimmed, targetSlug, label: (exactWiki[2] ?? fromSlug(targetSlug)).trim(), linked: true, trailingText: false };
    }
    const exactMd = /^\[([^\]]+)\]\((?:\.\.\/)*(people\/[^)]+)\)$/i.exec(trimmed);
    if (exactMd) {
      const targetSlug = normSlug(exactMd[2]);
      return { raw: trimmed, targetSlug, label: exactMd[1].trim(), linked: true, trailingText: false };
    }
    const anyWiki = /\[\[(people\/[^\]|]+?)(?:\|([^\]]+))?\]\]/i.exec(trimmed);
    if (anyWiki) {
      const targetSlug = normSlug(anyWiki[1]);
      return { raw: trimmed, targetSlug, label: (anyWiki[2] ?? fromSlug(targetSlug)).trim(), linked: false, trailingText: true };
    }
    const anyMd = /\[([^\]]+)\]\((?:\.\.\/)*(people\/[^)]+)\)/i.exec(trimmed);
    if (anyMd) {
      const targetSlug = normSlug(anyMd[2]);
      return { raw: trimmed, targetSlug, label: anyMd[1].trim(), linked: false, trailingText: true };
    }
    const otherLink = /^\[([^\]]+)\]\([^)]*\)$/.exec(trimmed) ?? /^\[\[[^\]|]*\|([^\]]+)\]\]$/.exec(trimmed);
    if (otherLink) return { raw: trimmed, targetSlug: null, label: otherLink[1].trim(), linked: false, trailingText: false };
    if (/^people\/[a-z0-9._-]+(?:\.md)?$/i.test(trimmed)) {
      const targetSlug = normSlug(trimmed);
      return { raw: trimmed, targetSlug, label: fromSlug(targetSlug), linked: false, trailingText: false };
    }
    return { raw: trimmed, targetSlug: null, label: cleanPlainName(trimmed), linked: false, trailingText: false };
  };
  const fmAttendees = Array.isArray(fm.attendees) ? fm.attendees : [];
  const fmParsed = fmAttendees.map((raw) => ({ ...parseAttendee(raw), line: 1, source: "frontmatter" }));
  const bodyParsed = [
    ...lineItems.map((raw) => ({ ...parseAttendee(raw), line: statedLine.n, source: "inline" })),
    ...secBullets.map((b) => ({ ...parseAttendee(b.raw), line: b.n, source: "section" })),
  ];
  for (const a of [...fmParsed, ...bodyParsed]) {
    if (a.trailingText) {
      const kind = a.source === "frontmatter" ? "frontmatter attendee item" : a.source === "section" ? "attendee bullet" : "attendee line";
      warnings.push({ code: "attendee_line_trailing_text", line: a.line, detail: kind + " has trailing text or roles beside a link; move roles to another section so GBrain captures the attended edge: " + a.raw });
    }
  }
  const labelSetOf = (a) => {
    const s = new Set();
    if (a.labels) for (const l of a.labels) if (l) s.add(l.toLowerCase());
    if (a.label) s.add(a.label.toLowerCase());
    if (a.targetSlug) s.add(fromSlug(a.targetSlug).toLowerCase());
    return s;
  };
  const sameAttendee = (a, b) => {
    if (a.targetSlug && b.targetSlug) return a.targetSlug === b.targetSlug;
    const aLabels = labelSetOf(a), bLabels = labelSetOf(b);
    for (const x of aLabels) if (bLabels.has(x)) return true;
    // Allow unlinked single-word first name (e.g. "Alice") to match a full name ("Alice Example").
    if (!a.targetSlug && a.label && !/\s/.test(a.label)) {
      const f = a.label.toLowerCase();
      for (const y of bLabels) if (y.split(/\s+/)[0] === f) return true;
    }
    if (!b.targetSlug && b.label && !/\s/.test(b.label)) {
      const f = b.label.toLowerCase();
      for (const x of aLabels) if (x.split(/\s+/)[0] === f) return true;
    }
    return false;
  };
  const comparable = (list) => list.filter((x) => x.targetSlug || (x.label && !x.label.includes("@")));
  const fmComparable = comparable(fmParsed);
  const bodyComparable = comparable(bodyParsed);
  if (fmComparable.length && bodyComparable.length) {
    const onlyInFm = fmComparable.filter((a) => !bodyComparable.some((b) => sameAttendee(a, b)));
    const onlyInBody = bodyComparable.filter((b) => !fmComparable.some((a) => sameAttendee(a, b)));
    if (onlyInFm.length || onlyInBody.length) {
      const parts = [];
      if (onlyInFm.length) parts.push("only in frontmatter: " + onlyInFm.map((x) => x.targetSlug ?? x.label).join(", "));
      if (onlyInBody.length) parts.push("only in body: " + onlyInBody.map((x) => x.targetSlug ?? x.label).join(", "));
      blocking.push({ code: "attendees_mismatch", line: statedLine?.n ?? attendeeSec?.start ?? 1, detail: "frontmatter attendees and body attendees disagree (" + parts.join("; ") + ")" });
    }
  }
  const allParsed = [...fmParsed, ...bodyParsed];
  const entries = [];
  for (const item of allParsed) {
    if (!item.label || item.label.includes("@")) continue;
    const existing = entries.find((e) => sameAttendee(e, item));
    if (existing) {
      if (item.linked) existing.linked = true;
      if (!existing.targetSlug && item.targetSlug) existing.targetSlug = item.targetSlug;
      if (item.label) existing.labels.add(item.label);
      if (item.targetSlug) existing.labels.add(fromSlug(item.targetSlug));
      if (item.linked && existing.label === fromSlug(existing.targetSlug ?? "") && item.label) existing.label = item.label;
    } else {
      const labels = new Set([item.label]);
      if (item.targetSlug) labels.add(fromSlug(item.targetSlug));
      entries.push({ targetSlug: item.targetSlug, label: item.label, labels, linked: item.linked, line: item.line });
    }
  }
  const names = [...new Set(entries.flatMap((e) => [...e.labels]))];
  if (allParsed.length) score += 5; else warnings.push({ code: "no_attendees", line: 1, detail: "no attendees listed" });

  const text = body.map((l) => l.text).join("\n");
  const bodyLinked = (entry) => {
    const slug = entry.targetSlug ?? ("people/" + entry.label.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    const escSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escLabel = entry.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("\\[\\[" + escSlug + "(?:\\|[^\\]]+)?\\]\\]", "i").test(text)
      || new RegExp("\\]\\((?:\\.\\./)*" + escSlug + "(?:\\.md)?\\)", "i").test(text)
      || new RegExp("\\[" + escLabel + "\\]\\((?:\\.\\./)*people/[^)]+\\)", "i").test(text)
      || new RegExp("\\[\\[people/[^\\]|]+\\|" + escLabel + "\\]\\]", "i").test(text);
  };
  const linked = entries.filter((e) => e.linked || bodyLinked(e));
  if (entries.length) {
    score += Math.round((linked.length / entries.length) * 20);
    for (const e of entries.filter((x) => !linked.includes(x))) warnings.push({ code: "attendee_unlinked", line: statedLine?.n ?? attendeeSec?.start ?? 1, detail: "attendee has no link to a people page: " + e.label });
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
      const m = /^\s*\*\*\[[\d:]+\]\s+([^*:]{1,80}?)(?::\*\*|\*\*\s*:)\s+\S/.exec(l.text)
        ?? /^\s*\*\*([^*]{1,80})\*\*\s*(?:\([\d:]+\))?\s*:/.exec(l.text)
        ?? /^\s*(?:\[[\d:]+\]\s*)?(UNKNOWN_\d+|Speaker (?:[A-Z]|\d+)|[A-Z][A-Za-z'.-]*(?: [A-Z][A-Za-z'.-]*){0,2})\s*:\s+/.exec(l.text);
      if (m && !/^(date|time|attendees|organizer|duration|title|location|source|note|notes|summary|agenda|transcript|recording)$/i.test(clean(m[1]))) speakers.add(clean(m[1]));
    }
    const known = names.map((n) => n.toLowerCase());
    const isUnresolvedSpeaker = (s) => /^(UNKNOWN_\d+|Speaker (?:[A-Z]|\d+)|Unknown speaker)$/i.test(s);
    const odd = [...speakers].filter((s) => !isUnresolvedSpeaker(s) && known.length && !known.some((k) => k === s.toLowerCase() || k.split(/\s+/)[0] === s.toLowerCase().split(/\s+/)[0]));
    const at = transcript ? transcript.start : 1;
    for (const s of odd) blocking.push({ code: "speaker_not_an_attendee", line: at, detail: (transcript ? "" : "in the linked transcript: ") + "a transcript speaker who is not among the attendees: " + s + "; check the speaker labels against the recording before trusting the page" });
    const unresolved = [...speakers].filter(isUnresolvedSpeaker);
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
