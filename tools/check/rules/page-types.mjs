import { finding, lineOf, parseFrontmatter, skillDirs } from "../lib.mjs";

export const id = "page-types";
export const description = "maintained-in-gskills skills emit only canonical gbrain-base-v2 user-authored page types and meeting skills document structured attendees wikilinks";

export const CANONICAL_PAGE_TYPES = new Set([
  "person", "company", "account", "media", "tweet", "social-digest",
  "analysis", "atom", "concept", "source", "deal", "email", "slack",
  "meeting", "conversation", "writing", "project", "note", "event", "diary",
]);

export const ENGINE_ONLY_PAGE_TYPES = new Set([
  "facts", "rule", "agent_policy", "agent_action",
  "question", "code", "extract_receipt", "stored-object",
]);

const PAGE_FENCE_LANGS = new Set(["", "markdown", "md", "yaml", "yml"]);
const PLACEHOLDER = /^(?:<[^>]+>|\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\.\.\.)$/;
const WIKI_PERSON = /\[\[people\/[^\]|]+(?:\|[^\]]+)?\]\]/i;
const WIKI_PERSON_ONLY = /^\[\[people\/[^\]|]+(?:\|[^\]]+)?\]\]$/i;
const LINK_ONLY = /^(?:\[\[people\/[^\]|]+(?:\|[^\]]+)?\]\]|\[[^\]]+\]\((?:\.\.\/)*people\/[^)]+\))$/i;
const HAS_LINK = /(?:\[\[people\/[^\]|]+(?:\|[^\]]+)?\]\]|\[[^\]]+\]\((?:\.\.\/)*people\/[^)]+\))/i;

export function lockedUpstreamSkills(ctx) {
  if (!ctx.files.includes("coverage/gbrain-skills.json")) return new Set();
  const raw = ctx.text("coverage/gbrain-skills.json");
  if (raw == null) return new Set();
  let map;
  try { map = JSON.parse(raw); } catch { return new Set(); }
  const locked = new Set();
  for (const [name, entry] of Object.entries(map?.skills ?? {})) {
    if (entry?.disposition === "move" && entry?.maintained_in !== "gskills") locked.add(name);
  }
  return locked;
}

function stripCommentAndQuotes(raw) {
  const s = raw.trim();
  if (!s || s.startsWith("#")) return "";
  const dbl = /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/.exec(s);
  if (dbl) return dbl[1].replace(/\\(["\\])/g, "$1").trim();
  const sgl = /^'((?:''|[^'])*)'(?:\s+#.*)?$/.exec(s);
  if (sgl) return sgl[1].replace(/''/g, "'").trim();
  return s.replace(/\s+#.*$/, "").trim();
}

function validateTypeValue(out, rel, line, raw) {
  const cleaned = stripCommentAndQuotes(raw);
  if (!cleaned || PLACEHOLDER.test(cleaned)) return { isMeeting: false };
  const tokens = cleaned.split("|").map((t) => stripCommentAndQuotes(t)).filter(Boolean);
  let isMeeting = false;
  for (const tok of tokens) {
    if (PLACEHOLDER.test(tok)) continue;
    if (tok === "meeting") isMeeting = true;
    if (ENGINE_ONLY_PAGE_TYPES.has(tok)) {
      out.push(finding(id, rel, line, "GBrain page frontmatter emits engine-only type " + JSON.stringify(tok) + "; skills must never hand-emit engine types (use one of the 20 canonical gbrain-base-v2 types)"));
    } else if (!CANONICAL_PAGE_TYPES.has(tok)) {
      out.push(finding(id, rel, line, "GBrain page frontmatter emits non-canonical type " + JSON.stringify(tok) + "; use one of the 20 canonical gbrain-base-v2 types (plus subtype: for specialization)"));
    }
  }
  return { isMeeting };
}

function parseYamlItem(raw) {
  const s = raw.trim();
  if (!s || s.startsWith("#")) return null;
  const dbl = /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/.exec(s);
  if (dbl) return { raw: s, quoted: true, value: dbl[1].replace(/\\(["\\])/g, "$1").trim() };
  const sgl = /^'((?:''|[^'])*)'(?:\s+#.*)?$/.exec(s);
  if (sgl) return { raw: s, quoted: true, value: sgl[1].replace(/''/g, "'").trim() };
  return { raw: s, quoted: false, value: s.replace(/\s+#.*$/, "").trim() };
}

function splitFlowList(inner) {
  const parts = [];
  let cur = "", quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === "\\" && i + 1 < inner.length) { cur += inner[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ",") { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseTemplateFrontmatter(fmLines) {
  const keys = new Map();
  for (let i = 0; i < fmLines.length; i++) {
    const { n, text } = fmLines[i];
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(text);
    if (!kv) continue;
    const key = kv[1];
    const rawRest = (kv[2] ?? "").trim();
    const rest = rawRest.startsWith("#") ? "" : rawRest;
    let kind = "empty";
    const items = [];
    if (rest.startsWith("[")) {
      kind = "flow";
      const withoutComment = rest.replace(/\s+#[^"'\]]*$/, "").trim();
      const closed = withoutComment.endsWith("]");
      const inner = closed ? withoutComment.slice(1, -1) : withoutComment.slice(1);
      for (const part of splitFlowList(inner)) {
        const parsed = parseYamlItem(part);
        if (parsed && parsed.value) items.push(parsed);
      }
      if (!closed) kind = "malformed";
    } else if (rest) {
      kind = "scalar";
    } else {
      let j = i + 1;
      while (j < fmLines.length) {
        const sub = fmLines[j].text;
        if (!sub.trim() || /^\s*#/.test(sub)) { j++; continue; }
        const item = /^\s*-\s+(.*)$/.exec(sub);
        if (item) {
          kind = "block";
          const parsed = parseYamlItem(item[1]);
          if (parsed && parsed.value) items.push(parsed);
          j++;
          continue;
        }
        if (/^\s+/.test(sub)) { j++; continue; }
        break;
      }
    }
    keys.set(key, { line: n, raw: rest, kind, items });
  }
  return keys;
}

function checkMeetingTemplateBody(out, rel, bodyLines) {
  let inAttendeesSection = false;
  for (const { n, text } of bodyLines) {
    const heading = /^#{1,6}\s+(.*)$/.exec(text);
    if (heading) {
      inAttendeesSection = /^(?:attendees|participants)$/i.test(heading[1].trim());
      continue;
    }
    if (inAttendeesSection) {
      const bullet = /^\s*[-*]\s+(.*)$/.exec(text);
      if (bullet) {
        const raw = bullet[1].trim();
        if (!raw || PLACEHOLDER.test(raw)) continue;
        if (HAS_LINK.test(raw) && !LINK_ONLY.test(raw)) {
          out.push(finding(id, rel, n, "meeting template attendee bullet has trailing text or roles beside a link; keep attendee bullets link-only and put roles in a separate section"));
        } else if (!LINK_ONLY.test(raw)) {
          out.push(finding(id, rel, n, "meeting template attendee bullet must link to a people page (e.g. - [[people/alice-example]])"));
        }
      }
      continue;
    }
    const inline = /^\s*(?:\*\*)?Attendees:(?:\*\*)?\s*(.+)$/i.exec(text);
    if (inline) {
      for (const item of inline[1].split(",").map((x) => x.trim()).filter(Boolean)) {
        if (PLACEHOLDER.test(item)) continue;
        if (HAS_LINK.test(item) && !LINK_ONLY.test(item)) {
          out.push(finding(id, rel, n, "meeting template inline Attendees line has trailing text or roles beside a link; keep attendee links bare and put roles in a separate section"));
        } else if (!LINK_ONLY.test(item)) {
          out.push(finding(id, rel, n, "meeting template inline Attendees line must contain only links to people pages (e.g. **Attendees:** [[people/alice-example]])"));
        }
      }
    }
  }
}

const PAGE_FRONTMATTER_HINTS = ["title", "subtype", "attendees", "date", "tags", "visibility", "sensitivity", "source_url", "source_slug", "facts_backstop"];

function dedentFenceLines(rawLines) {
  let minIndent = Infinity;
  for (const l of rawLines) {
    if (!l.text.trim()) continue;
    const m = /^([ \t]*)/.exec(l.text);
    const n = m ? m[1].length : 0;
    if (n < minIndent) minIndent = n;
  }
  if (!Number.isFinite(minIndent) || minIndent === 0) return rawLines;
  return rawLines.map((l) => ({ n: l.n, text: l.text.trim() ? l.text.slice(minIndent) : "" }));
}

function inspectFence(out, rel, rawFenceLines, fenceLang) {
  let isMeeting = false;
  let meetingLine = 0;
  const fenceLines = dedentFenceLines(rawFenceLines);
  let i = 0;
  while (i < fenceLines.length && !fenceLines[i].text.trim()) i++;
  if (i >= fenceLines.length) return { isMeeting, meetingLine };
  let fmLines, bodyLines;
  if (fenceLines[i].text.trim() === "---") {
    const start = i + 1;
    let end = start;
    while (end < fenceLines.length && fenceLines[end].text.trim() !== "---") end++;
    fmLines = fenceLines.slice(start, end);
    bodyLines = end < fenceLines.length ? fenceLines.slice(end + 1) : [];
  } else if (fenceLang === "yaml" || fenceLang === "yml") {
    fmLines = fenceLines.slice(i);
    bodyLines = [];
  } else {
    return { isMeeting, meetingLine };
  }
  const keys = parseTemplateFrontmatter(fmLines);
  // Skip YAML examples of SKILL.md frontmatter itself.
  if (keys.has("name") && (keys.has("description") || keys.has("triggers"))) return { isMeeting, meetingLine };
  // For yaml/yml fences without --- delimiters, require another page frontmatter key beside type: to avoid non-page config snippets.
  if (fenceLines[i].text.trim() !== "---" && !PAGE_FRONTMATTER_HINTS.some((k) => keys.has(k))) return { isMeeting, meetingLine };
  if (keys.has("type")) {
    const entry = keys.get("type");
    const res = validateTypeValue(out, rel, entry.line, entry.raw);
    if (res.isMeeting) {
      isMeeting = true;
      meetingLine = entry.line;
      const att = keys.get("attendees");
      if (!att) {
        out.push(finding(id, rel, entry.line, "type: meeting frontmatter template must include attendees: as a YAML list of [[people/<slug>]] wikilinks"));
      } else if (att.kind !== "flow" && att.kind !== "block") {
        out.push(finding(id, rel, att.line, "type: meeting frontmatter attendees: must be a YAML sequence of quoted [[people/<slug>]] strings, not a scalar (e.g. - \"[[people/alice-example]]\")"));
      } else {
        const unquotedWiki = att.items.find((it) => !it.quoted && it.raw.startsWith("[["));
        if (unquotedWiki) {
          out.push(finding(id, rel, att.line, "type: meeting frontmatter attendees: wikilinks must be quoted YAML strings (e.g. - \"[[people/alice-example]]\") so YAML does not parse [[...]] as a nested list"));
        } else {
          const valid = att.items.length > 0 && att.items.every((it) => WIKI_PERSON_ONLY.test(it.value) || PLACEHOLDER.test(it.value));
          if (!valid) {
            out.push(finding(id, rel, att.line, "type: meeting frontmatter attendees: must be a non-empty list of bare [[people/<slug>]] wikilinks (e.g. - \"[[people/alice-example]]\")"));
          }
        }
      }
      checkMeetingTemplateBody(out, rel, bodyLines);
    }
  }
  return { isMeeting, meetingLine };
}

function inspectMarkdownFile(out, rel, text, skipOwnFrontmatter) {
  const lines = text.split(/\r?\n/);
  let i = 0;
  if (skipOwnFrontmatter && lines[0]?.trim() === "---") {
    let end = -1;
    for (let k = 1; k < lines.length; k++) {
      if (lines[k].trim() === "---") { end = k; break; }
    }
    i = end > 0 ? end + 1 : 1;
  }
  let isMeeting = false;
  let meetingLine = 0;
  const proseLines = lines.map(() => "");
  let fence = null;
  let fenceLines = [];

  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!fence) {
      const open = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.exec(line);
      if (open) {
        fence = { ch: open[1][0], len: open[1].length, lang: (open[2] ?? "").toLowerCase() };
        fenceLines = [];
        continue;
      }
      proseLines[i] = line;
    } else {
      const close = new RegExp("^\\s*" + fence.ch + "{" + fence.len + ",}\\s*$");
      if (close.test(line)) {
        if (PAGE_FENCE_LANGS.has(fence.lang)) {
          const r = inspectFence(out, rel, fenceLines, fence.lang);
          if (r.isMeeting) { isMeeting = true; if (!meetingLine) meetingLine = r.meetingLine; }
        }
        fence = null;
        fenceLines = [];
        continue;
      }
      fenceLines.push({ n: i + 1, text: line });
    }
  }
  if (fence && PAGE_FENCE_LANGS.has(fence.lang)) {
    const r = inspectFence(out, rel, fenceLines, fence.lang);
    if (r.isMeeting) { isMeeting = true; if (!meetingLine) meetingLine = r.meetingLine; }
  }

  const prose = proseLines.join("\n");
  for (const m of prose.matchAll(/`([^`]+)`/g)) {
    const span = m[1].replace(/\s+/g, " ").trim();
    const tm = /^type:\s*([^,;()]+)$/.exec(span);
    if (!tm) continue;
    const rawVal = tm[1].trim();
    const parts = rawVal.split("|").map((p) => p.trim()).filter(Boolean);
    if (!parts.length || !parts.every((p) => /^["']?[A-Za-z0-9_-]+["']?$/.test(p))) continue;
    const line = lineOf(prose, m.index);
    const res = validateTypeValue(out, rel, line, rawVal);
    const lineStart = prose.lastIndexOf("\n", m.index) + 1;
    const prefix = prose.slice(Math.max(lineStart, m.index - 60), m.index);
    const negated = /\b(?:never|not|do not|don't|avoid|instead of|rather than|forbid|prohibit)\b[^.!?;]*$/i.test(prefix);
    if (res.isMeeting && !negated) { isMeeting = true; if (!meetingLine) meetingLine = line; }
  }

  return { isMeeting, meetingLine };
}

export function run(ctx) {
  const out = [];
  const locked = lockedUpstreamSkills(ctx);
  for (const dir of skillDirs(ctx.files)) {
    if (locked.has(dir)) continue;
    const prefix = "skills/" + dir + "/";
    const mdFiles = ctx.files.filter((f) => f.startsWith(prefix) && f.endsWith(".md")).sort();
    const skillPath = prefix + "SKILL.md";
    const skillText = ctx.text(skillPath);
    let createsMeetings = false;
    let meetingLine = 1;
    let combinedText = "";

    if (skillText != null) {
      const fm = parseFrontmatter(skillText);
      if (!fm.error && Array.isArray(fm.data?.writes_to) && fm.data.writes_to.some((p) => /^meetings(?:\/|$)/i.test(String(p)))) {
        createsMeetings = true;
        meetingLine = fm.lineOfKey?.writes_to ?? 1;
      }
    }

    for (const rel of mdFiles) {
      const text = ctx.text(rel);
      if (text == null) continue;
      combinedText += "\n" + text;
      const r = inspectMarkdownFile(out, rel, text, rel === skillPath);
      if (r.isMeeting) {
        createsMeetings = true;
        if (meetingLine === 1 && r.meetingLine) meetingLine = r.meetingLine;
      }
    }

    if (createsMeetings) {
      const hasAttendeesKey = /(?:^|\n)\s*attendees:\s*(?:\n|$|\[)|`attendees:`/m.test(combinedText);
      const hasPeopleWikilink = WIKI_PERSON.test(combinedText);
      if (!hasAttendeesKey || !hasPeopleWikilink) {
        out.push(finding(id, skillPath, meetingLine, "meeting skill must document structured attendees: frontmatter wikilinks (e.g. - \"[[people/alice-example]]\") so GBrain captures attended edges"));
      }
    }
  }
  return out;
}
