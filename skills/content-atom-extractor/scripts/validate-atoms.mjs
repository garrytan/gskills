#!/usr/bin/env node
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SECTIONS = ["The Atom", "Source Quote", "Source Context", "Why It's Notable", "Draft Angles", "Links"];
export const ANGLES = ["Post", "Thread opener", "Essay hook", "Video cold open"];
const FIELDS = ["title", "type", "atom_type", "source_type", "lesson", "score", "sensitivity"];
const TYPES = new Set(["anecdote", "quote", "insight", "framework", "story_angle", "statistic"]);
const SOURCE_TYPES = new Set(["article", "essay", "book", "newsletter", "transcript", "thread", "video", "podcast", "meeting", "note", "other"]);
const SUBTYPES = new Set(["extraction", "manual", "lore", "extraction-summary"]);
const SENSITIVITY = new Set(["public", "needs-review", "private"]);
const SUMMARY_FILE = /^_extraction(?:[-_.].*)?\.md$/i;
const normEol = (text) => String(text).replace(/\r\n?/g, "\n");

function parseYamlScalar(raw) {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed.startsWith("#") || /^(?:null|~)$/i.test(trimmed)) return "";
  const dbl = trimmed.match(/^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/);
  if (dbl) return dbl[1].replace(/\\(["\\])/g, "$1");
  const sgl = trimmed.match(/^'((?:''|[^'])*)'(?:\s+#.*)?$/);
  if (sgl) return sgl[1].replace(/''/g, "'");
  const cleaned = trimmed.replace(/\s+#.*$/, "").trim();
  return /^(?:null|~)$/i.test(cleaned) ? "" : cleaned;
}

export function frontmatter(text) {
  const m = normEol(text).match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return null;
  const data = {};
  const lines = m[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([a-z_]+):(?:\s+(.*))?$/);
    if (!kv) continue;
    const key = kv[1];
    const raw = (kv[2] ?? "").trim();
    if (/^[>|][+-]?\d*$/.test(raw) || raw === "") {
      const cont = [];
      let j = i + 1;
      while (j < lines.length && /^[ \t]+\S/.test(lines[j])) {
        cont.push(lines[j].trim());
        j++;
      }
      if (cont.length) {
        data[key] = cont.join(raw.startsWith("|") ? "\n" : " ").trim();
        i = j - 1;
        continue;
      }
      data[key] = "";
      continue;
    }
    data[key] = parseYamlScalar(raw);
  }
  return data;
}

export function section(text, name) {
  const re = new RegExp("^## " + name.replace(/'/g, "['\u2019]") + "\\s*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))", "mi");
  return normEol(text).match(re)?.[1].trim() ?? null;
}

export function angles(draftSection) {
  const clean = normEol(draftSection);
  const out = {};
  for (const name of ANGLES) {
    const m = clean.match(new RegExp("(?:^|\\n)(?:[-*+]\\s+|\\d+\\.\\s+)?\\*\\*" + name + "(?::\\*\\*|\\*\\*:)\\s*([\\s\\S]*?)(?=\\n(?:[-*+]\\s+|\\d+\\.\\s+)?\\*\\*[A-Z][^*]*(?::\\*\\*|\\*\\*:)|$)"));
    out[name] = m ? m[1].replace(/^>\s?/gm, "").trim() : "";
  }
  return out;
}

function tokens(s) {
  const norm = String(s || "").toLowerCase().trim();
  const matched = norm.match(/[\p{L}\p{N}']+/gu) || [];
  const out = new Set();
  for (const tok of matched) {
    if (!/[a-z0-9]/i.test(tok) && tok.length >= 2) {
      for (let i = 0; i < tok.length - 1; i++) out.add(tok.slice(i, i + 2));
    } else {
      out.add(tok);
    }
  }
  return out;
}

export function overlap(a, b) {
  const na = String(a || "").toLowerCase().replace(/\s+/g, " ").trim();
  const nb = String(b || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const A = tokens(na), B = tokens(nb);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / Math.min(A.size, B.size);
}

export function validateAtom(text) {
  const normalized = normEol(text);
  const problems = [];
  const fm = frontmatter(normalized);
  if (!fm) return { ok: false, problems: ["no frontmatter block"], score: null };
  for (const f of FIELDS) if (!fm[f]) problems.push("frontmatter is missing " + f);
  if (fm.type && fm.type !== "atom") problems.push("type must be atom");
  if (fm.subtype && !SUBTYPES.has(fm.subtype)) problems.push("unknown subtype " + fm.subtype);
  if (fm.atom_type && !TYPES.has(fm.atom_type)) problems.push("unknown atom_type " + fm.atom_type);
  if (fm.source_type && !SOURCE_TYPES.has(fm.source_type)) problems.push("unknown source_type " + fm.source_type);
  if (fm.sensitivity && !SENSITIVITY.has(fm.sensitivity)) problems.push("sensitivity must be public, needs-review or private");
  const score = Number(fm.score);
  if (fm.score && !(score >= 0 && score <= 100)) problems.push("score must be 0 to 100");
  const isPrivate = fm.sensitivity === "private";
  if (!fm.source_url && !fm.source_slug) problems.push("frontmatter needs source_url or source_slug");
  if (isPrivate && fm.visibility !== "private") problems.push("a private atom needs visibility: private");
  for (const s of SECTIONS) if (s !== "Draft Angles" && !section(normalized, s)) problems.push("section missing or empty: " + s);
  const atom = section(normalized, "The Atom") || "";
  if (atom && atom.length < 140) problems.push("the atom is under 140 characters");
  const quote = section(normalized, "Source Quote") || "";
  if (quote && !/^>\s?\S/m.test(quote)) problems.push("the source quote must be a blockquote");
  const draftText = section(normalized, "Draft Angles") || "";
  const drafts = angles(draftText);
  if (isPrivate) {
    const hasDraftLabel = /(?:^|\n)(?:[-*+]\s+|\d+\.\s+)?\*\*(?:Post|Thread opener|Essay hook|Video cold open)(?::\*\*|\*\*:)/i.test(normalized);
    if (draftText.trim() || hasDraftLabel) problems.push("a private atom must have no draft angles");
  } else {
    if (!draftText) problems.push("section missing or empty: Draft Angles");
    for (const a of ANGLES) if (!drafts[a]) problems.push("draft angle missing: " + a);
  }
  if (drafts.Post && drafts.Post.length > 280) problems.push("the post is over 280 characters");
  for (let i = 0; i < ANGLES.length; i++) for (let j = i + 1; j < ANGLES.length; j++) {
    const [x, y] = [drafts[ANGLES[i]], drafts[ANGLES[j]]];
    if (x && y && overlap(x, y) > 0.5) problems.push(ANGLES[i] + " and " + ANGLES[j] + " share more than half their words");
  }
  return { ok: problems.length === 0, problems, score: Number.isFinite(score) ? score : null };
}

export function validateFolder(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".md") && statSync(join(dir, f)).isFile());
  const atomResults = [];
  const summaries = [];
  let hasPrivate = false;
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8");
    const fm = frontmatter(text);
    if (fm?.sensitivity === "private") hasPrivate = true;
    const isExtractionSummary = fm?.type === "atom" && fm?.subtype === "extraction-summary";
    const hasAtomMarker = (fm?.type === "atom" && !isExtractionSummary) || Boolean(fm?.atom_type) || Boolean(section(text, "The Atom"));
    const isSummary = !hasAtomMarker && (
      isExtractionSummary || fm?.type === "atom-extraction" || (SUMMARY_FILE.test(f) && !fm?.type)
    );
    if (isSummary) {
      summaries.push({ file: f, fm });
      continue;
    }
    atomResults.push({ file: f, ...validateAtom(text) });
  }
  const summaryFailures = [];
  if (hasPrivate) {
    for (const s of summaries) {
      if (s.fm?.visibility !== "private") {
        summaryFailures.push({ file: s.file, ok: false, problems: ["a run summary in a folder with private atoms needs visibility: private"], score: null });
      }
    }
  }
  const scores = atomResults.map((r) => r.score).filter((s) => s != null);
  const warnings = [];
  const folderFailures = [];
  if (atomResults.length === 0 && summaries.length === 0) {
    const msg = "no atom or summary markdown files found in folder; check the path and .md extensions";
    warnings.push(msg);
    folderFailures.push({ file: dir, ok: false, problems: [msg], score: null });
  } else if (atomResults.length > 0 && summaries.length === 0) {
    warnings.push("no extraction summary file found in folder");
  }
  if (scores.length >= 10 && scores.filter((s) => s > 65).length / scores.length > 0.5) warnings.push("more than half the batch scores above 65; recalibrate");
  const failed = [...atomResults.filter((r) => !r.ok), ...summaryFailures, ...folderFailures];
  return { ok: failed.length === 0, atoms: atomResults.length, summaries: summaries.length, failed, warnings };
}

async function main() {
  const dir = process.argv[2];
  if (!dir || dir === "-h" || dir === "--help") { console.error("usage: validate-atoms.mjs <folder of atom pages>"); process.exit(2); }
  const r = validateFolder(dir);
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
