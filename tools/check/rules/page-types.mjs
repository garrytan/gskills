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

function parseTemplateFrontmatter(fmLines) {
  const keys = new Map();
  for (let i = 0; i < fmLines.length; i++) {
    const { n, text } = fmLines[i];
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(text);
    if (!kv) continue;
    const key = kv[1];
    const rawRest = (kv[2] ?? "").trim();
    const rest = rawRest.startsWith("#") ? "" : rawRest;
    const items = [];
    if (rest.startsWith("[")) {
      const bracketEnd = rest.lastIndexOf("]");
      const inner = bracketEnd > 0 ? rest.slice(1, bracketEnd) : rest.slice(1);
      for (const part of inner.split(",")) {
        const v = stripCommentAndQuotes(part);
        if (v) items.push(v);
      }
    } else if (!rest) {
      let j = i + 1;
      while (j < fmLines.length) {
        const sub = fmLines[j].text;
        if (!sub.trim() || /^\s+#/.test(sub)) { j++; continue; }
        const item = /^\s+-\s+(.*)$/.exec(sub);
        if (item) {
          const v = stripCommentAndQuotes(item[1]);
          if (v) items.push(v);
          j++;
          continue;
        }
        if (/^\s+/.test(sub)) { j++; continue; }
        break;
      }
    }
    keys.set(key, { line: n, raw: rest, items });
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

function inspectFence(out, rel, fenceLines) {
  let isMeeting = false;
  let meetingLine = 0;
  let i = 0;
  while (i < fenceLines.length && !fenceLines[i].text.trim()) i++;
  if (i >= fenceLines.length || fenceLines[i].text.trim() !== "---") return { isMeeting, meetingLine };
  const start = i + 1;
  let end = start;
  while (end < fenceLines.length && fenceLines[end].text.trim() !== "---") end++;
  const fmLines = fenceLines.slice(start, end);
  const bodyLines = end < fenceLines.length ? fenceLines.slice(end + 1) : [];
  const keys = parseTemplateFrontmatter(fmLines);
  // Skip YAML examples of SKILL.md frontmatter itself.
  if (keys.has("name") && (keys.has("description") || keys.has("triggers"))) return { isMeeting, meetingLine };
  if (keys.has("type")) {
    const entry = keys.get("type");
    const res = validateTypeValue(out, rel, entry.line, entry.raw);
    if (res.isMeeting) {
      isMeeting = true;
      meetingLine = entry.line;
      const att = keys.get("attendees");
      if (!att) {
        out.push(finding(id, rel, entry.line, "type: meeting frontmatter template must include attendees: as a YAML list of [[people/<slug>]] wikilinks"));
      } else {
        const allValues = att.items.length ? att.items : (att.raw && !att.raw.startsWith("[") ? [stripCommentAndQuotes(att.raw)] : []);
        const valid = allValues.length > 0 && allValues.every((v) => WIKI_PERSON_ONLY.test(v) || PLACEHOLDER.test(v));
        if (!valid) {
          out.push(finding(id, rel, att.line, "type: meeting frontmatter attendees: must be a non-empty list of bare [[people/<slug>]] wikilinks (e.g. - \"[[people/alice-example]]\")"));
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
    i = 1;
    while (i < lines.length && lines[i].trim() !== "---") i++;
    i++;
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
          const r = inspectFence(out, rel, fenceLines);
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
    const r = inspectFence(out, rel, fenceLines);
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
    if (res.isMeeting) { isMeeting = true; if (!meetingLine) meetingLine = line; }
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
      const hasAttendeesKey = /\battendees:/i.test(combinedText);
      const hasPeopleWikilink = WIKI_PERSON.test(combinedText);
      if (!hasAttendeesKey || !hasPeopleWikilink) {
        out.push(finding(id, skillPath, meetingLine, "meeting skill must document structured attendees: frontmatter wikilinks (e.g. - \"[[people/alice-example]]\") so GBrain captures attended edges"));
      }
    }
  }
  return out;
}
