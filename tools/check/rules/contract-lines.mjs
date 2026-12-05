import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { finding } from "../lib.mjs";

export const id = "contract-lines";
export const description = "every cases/<skill>/contract-lines.json is well-formed and matches the contract lines extracted from skills/<skill>/";

export const CODE_SCHEMA = "GSKILLS_CHECK_CONTRACT_LINES_SCHEMA";
export const CODE_MISSING_SKILL = "GSKILLS_CHECK_CONTRACT_LINES_MISSING_SKILL";
export const CODE_DRIFT = "GSKILLS_CHECK_CONTRACT_LINES_DRIFT";
export const CODE_UNREGISTERED = "GSKILLS_CHECK_CONTRACT_LINES_UNREGISTERED";
const DOCS = "tools/check/README.md#gskills_check_contract_lines";

// Ported verbatim from the pinned eval runner's extractor
// (gstack-evals src/skill-eval/lock/contract-lines.ts at ec8fb19b8869ae4f65b580857071b4ac9e49ed1f)
// so this offline check agrees byte for byte with cases/*/contract-lines.json.
const CONTRACT_FILE = /^cases\/([^/]+)\/contract-lines\.json$/;
const SEALED_MANIFEST = /^cases\/([^/]+)\/sealed\.manifest\.json$/;
const SUBFILE_RE = /^(?:sections|references)\/.+\.md$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ENTRY_ID = /^B:(.+):(\d{4,})$/;
const SHELL_FENCE = /^(?:bash|sh|shell|zsh|console)$/i;
const FORMAT_LINE = [/^#{1,6}\s+\S/, /^(?:[A-Z][A-Z0-9_]+(?:\s+[A-Z0-9<>_]+)*|[A-Z]<N>)(?:\s*\([^)]*\))?\s*(?::|—)/];
const TERMINAL = /[.?!:;]["'”’)\]*_`]*\s*$/;
const LIST_MARKER = /^\s*(?:[-*+]\s|\d+[.)]\s|[A-Z]\)\s)/;
const FENCE = /^\s*(?:>\s*)?(```+|~~~+)\s*([\w-]*)/;

export const CATEGORY_RULES = {
  must: [/\bmust\b/i, /\bALWAYS\b/, /\b(?:required|mandatory|non-negotiable)\b/i],
  never: [/\bnever\b/i],
  stop: [/\bSTOP\b/, /\bstop (?:immediately|here|the loop|and (?:wait|read|reassess))\b/i],
  prohibition: [/\b(?:do not|don['’]t|does not|doesn['’]t|must not|should not|cannot|can['’]t|may not)\b/i, /\bNOT\b/, /\bskips?\b/i, /\bavoid\b/i],
  ask: [/\bAskUserQuestion\b/, /\bask(?:s|ing)?\b/i, /\bapprov(?:e|es|ed|al)\b/i, /\bconfirm(?:s|ed|ation)?\b/i, /\bwait(?:s|ing)?\b/i, /\buser responds\b/i],
  output: [
    /\boutput\b/i,
    /\bformat\b/i,
    /\b(?:header|heading)s?\b/i,
    /\b(?:design doc(?:ument)?s?|wireframe|mockups?|sketch|screenshot|assignment)\b/i,
    /\b(?:write|writes|save|saves|append|appends|log|print|emit|present|show|display)\b[^.]*?(?:\.(?:md|json|jsonl|html|png)\b|\bfile\b|\bline\b|\bentry\b)/i,
    /\b(?:say|says|display|tell the user)\b[^.]{0,60}?["“:]/i,
  ],
};

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const shortSha = (hex) => hex.slice(0, 12);
const fileStem = (file) => file.replace(/^sections\//, "").replace(/\.md$/, "");
const locKey = (file, line) => file + "\0" + line;

export function normalize(s) {
  return s
    .replace(/^\s*(?:>\s?)+/, "")
    .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6})\s+/, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/`/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/(?<=^|[\s(["'])\*(?=\S)(.+?)(?<=\S)\*(?=$|[\s).,;:!?"'\]])/g, "$1")
    .replace(/(?<=^|[\s(["'])_(?=\S)(.+?)(?<=\S)_(?=$|[\s).,;:!?"'\]])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseUnits(file, text) {
  const lines = text.split(/\r?\n/);
  const units = [];
  let i = 0;
  if (lines[0] === "---") {
    i = 1;
    while (i < lines.length && lines[i] !== "---") i++;
    i++;
  }
  let fence = null;
  let heading = "";
  let cur = null;
  const flush = () => {
    if (cur) {
      cur.unit.norm = normalize(cur.raw);
      if (cur.unit.norm) units.push(cur.unit);
    }
    cur = null;
  };
  for (; i < lines.length; i++) {
    const ln = lines[i] ?? "";
    const n = i + 1;
    const fm = ln.match(FENCE);
    if (fm) {
      flush();
      fence = fence === null ? (fm[2] ?? "") : null;
      continue;
    }
    const t = ln.trim();
    if (fence !== null) {
      if (!SHELL_FENCE.test(fence) && FORMAT_LINE.some((r) => r.test(t))) {
        units.push({ file, line: n, end_line: n, kind: "format", heading, norm: normalize(t) });
      }
      continue;
    }
    if (!t || /^<!--.*-->$/.test(t) || /^(?:-{3,}|\*{3,})$/.test(t) || /^>\s*$/.test(t)) {
      flush();
      continue;
    }
    const hm = t.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      flush();
      heading = normalize(hm[2] ?? "");
      units.push({ file, line: n, end_line: n, kind: "heading", heading, norm: heading });
      continue;
    }
    if (t.startsWith("|")) {
      flush();
      if (!/^\|[-:|\s]+\|$/.test(t)) units.push({ file, line: n, end_line: n, kind: "table", heading, norm: normalize(t) });
      continue;
    }
    const quote = t.startsWith(">");
    const body = quote ? t.replace(/^(?:>\s?)+/, "") : t;
    if (cur && !TERMINAL.test(cur.last) && !LIST_MARKER.test(body) && (quote === cur.quote || !quote)) {
      cur.raw += " " + body;
      cur.unit.end_line = n;
      cur.last = body;
    } else {
      flush();
      cur = { unit: { file, line: n, end_line: n, kind: "prose", heading, norm: "" }, raw: body, quote, last: body };
    }
  }
  flush();
  return units;
}

export function categoriesForText(text) {
  return Object.keys(CATEGORY_RULES).filter((c) => CATEGORY_RULES[c].some((r) => r.test(text)));
}

export function lineCategories(unit) {
  if (unit.kind === "format") return ["output"];
  return categoriesForText(unit.norm);
}

export const lineId = (unit) => "B:" + fileStem(unit.file) + ":" + String(unit.line).padStart(4, "0");

export function extractContractLines(files) {
  return files.flatMap((f) => parseUnits(f.path, f.text)).flatMap((u) => {
    const categories = lineCategories(u);
    return categories.length ? [{ ...u, id: lineId(u), categories, text_sha256: sha256(u.norm) }] : [];
  });
}

function isSupportedSkillFile(file) {
  if (typeof file !== "string" || !file || file.includes("\\") || file.startsWith("/") || file.endsWith("/")) return false;
  const parts = file.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  return file === "SKILL.md" || SUBFILE_RE.test(file);
}

function lstatOrNull(p) {
  try { return lstatSync(p); } catch { return null; }
}

function findSymlink(root, relPath) {
  const parts = relPath.split("/");
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const st = lstatOrNull(cur);
    if (!st) return null;
    if (st.isSymbolicLink()) return parts.slice(0, i + 1).join("/");
  }
  return null;
}

function scanSubtree(root, relDir) {
  const links = [];
  const unreadable = [];
  const walk = (rel) => {
    const abs = join(root, rel);
    const st = lstatOrNull(abs);
    if (!st) return;
    if (st.isSymbolicLink()) { links.push(rel); return; }
    if (!st.isDirectory()) return;
    let entries;
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch { unreadable.push(rel); return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = rel + "/" + entry.name;
      if (entry.isSymbolicLink()) links.push(child);
      else if (entry.isDirectory()) walk(child);
    }
  };
  walk(relDir);
  return { links, unreadable };
}

function findEntryLines(raw, entries) {
  const byId = new Map();
  const re = /(?:^|[^\\])"id"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let line = 1;
  let pos = 0;
  for (let m; (m = re.exec(raw)); ) {
    const start = m.index + (raw[m.index] === '"' ? 0 : 1);
    for (; pos < start; pos++) if (raw.charCodeAt(pos) === 10) line++;
    let val;
    try { val = JSON.parse('"' + m[1] + '"'); } catch { continue; }
    const list = byId.get(val);
    if (list) list.push(line);
    else byId.set(val, [line]);
  }
  return entries.map((e) => (e && typeof e === "object" && !Array.isArray(e) && typeof e.id === "string" ? (byId.get(e.id)?.shift() ?? 0) : 0));
}

function pickClosest(candidates, file, line) {
  let bestIdx = 0;
  for (let i = 1; i < candidates.length; i++) {
    const a = candidates[i], b = candidates[bestIdx];
    const aSame = a.file === file, bSame = b.file === file;
    if (aSame !== bSame) { if (aSame) bestIdx = i; continue; }
    const da = Math.abs(a.line - line), db = Math.abs(b.line - line);
    if (da < db || (da === db && a.line < b.line)) bestIdx = i;
  }
  return candidates.splice(bestIdx, 1)[0];
}

export function run(ctx) {
  const out = [];
  const fileSet = new Set(ctx.files);
  const linkedCases = new Set();

  // Detect symlinked or unreadable cases/, cases/<skill>, cases/<skill>/contract-lines.json,
  // or cases/<skill>/sealed.manifest.json even when listFiles() skips symlinks.
  const casesSt = lstatOrNull(join(ctx.root, "cases"));
  if (casesSt?.isSymbolicLink()) {
    out.push(finding(id, "cases", 0, CODE_SCHEMA + ": cases is a symbolic link; contract-lines inputs must be plain files and folders. Docs: " + DOCS));
    return out;
  }
  if (casesSt?.isDirectory()) {
    let caseEntries;
    try { caseEntries = readdirSync(join(ctx.root, "cases"), { withFileTypes: true }); } catch {
      out.push(finding(id, "cases", 0, CODE_SCHEMA + ": cases directory is not readable. Docs: " + DOCS));
      return out;
    }
    for (const entry of caseEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = "cases/" + entry.name + "/contract-lines.json";
      const manifestRel = "cases/" + entry.name + "/sealed.manifest.json";
      if (entry.isSymbolicLink()) {
        linkedCases.add(entry.name);
        out.push(finding(id, "cases/" + entry.name, 0, CODE_SCHEMA + ": cases/" + entry.name + " is a symbolic link; contract-lines inputs must be plain files and folders. Docs: " + DOCS));
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (lstatOrNull(join(ctx.root, rel))?.isSymbolicLink()) {
        linkedCases.add(entry.name);
        out.push(finding(id, rel, 0, CODE_SCHEMA + ": " + rel + " is a symbolic link; contract-lines inputs must be plain files and folders. Docs: " + DOCS));
      }
      if (lstatOrNull(join(ctx.root, manifestRel))?.isSymbolicLink()) {
        linkedCases.add(entry.name);
        out.push(finding(id, manifestRel, 0, CODE_SCHEMA + ": " + manifestRel + " is a symbolic link; contract-lines inputs must be plain files and folders. Docs: " + DOCS));
      }
    }
  }

  for (const rel of ctx.files) {
    const sm = SEALED_MANIFEST.exec(rel);
    if (!sm || linkedCases.has(sm[1])) continue;
    const expected = "cases/" + sm[1] + "/contract-lines.json";
    if (!fileSet.has(expected)) {
      out.push(finding(id, expected, 0, CODE_SCHEMA + ": " + expected + " is missing for sealed case " + rel + "; rebuild " + expected + " (see cases/README.md). Docs: " + DOCS));
    }
  }

  for (const rel of ctx.files) {
    const m = CONTRACT_FILE.exec(rel);
    if (!m) continue;
    const skill = m[1];
    if (linkedCases.has(skill)) continue;
    const contractLink = findSymlink(ctx.root, rel);
    if (contractLink) {
      out.push(finding(id, rel, 0, CODE_SCHEMA + ": " + contractLink + " is a symbolic link; contract-lines inputs must be plain files and folders. Docs: " + DOCS));
      continue;
    }
    const raw = ctx.text(rel);
    if (raw == null) {
      out.push(finding(id, rel, 0, CODE_SCHEMA + ": " + rel + " is not readable text. Docs: " + DOCS));
      continue;
    }
    let entries;
    try { entries = JSON.parse(raw); } catch {
      out.push(finding(id, rel, 0, CODE_SCHEMA + ": " + rel + " is not valid JSON; rebuild " + rel + " (see cases/README.md). Docs: " + DOCS));
      continue;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      out.push(finding(id, rel, 0, CODE_SCHEMA + ": " + rel + " must be a non-empty JSON array of contract line objects. Docs: " + DOCS));
      continue;
    }

    const skillPrefix = "skills/" + skill + "/";
    const entryLines = findEntryLines(raw, entries);
    const seenIds = new Set();
    const schemaErrorIds = new Set();
    const validEntries = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const jsonLine = entryLines[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        out.push(finding(id, rel, 0, CODE_SCHEMA + ": entry #" + (i + 1) + " must be an object with id, file, text and text_sha256. Docs: " + DOCS));
        continue;
      }
      let bad = false;
      const failEntry = (msg) => {
        bad = true;
        out.push(finding(id, rel, jsonLine, CODE_SCHEMA + ": " + msg + ". Docs: " + DOCS));
      };

      const fileOk = isSupportedSkillFile(entry.file);
      const knownFile = fileOk && fileSet.has(skillPrefix + entry.file);
      if (!fileOk) failEntry("entry #" + (i + 1) + ' has an invalid file path (expected "SKILL.md" or a .md path under sections/ or references/)');

      let parsedLine = 0;
      let idClean = false;
      const idStr = typeof entry.id === "string" ? entry.id : "";
      const idMatch = ENTRY_ID.exec(idStr);
      if (!idMatch) {
        failEntry("entry #" + (i + 1) + ' has an invalid id (expected "B:<stem>:<NNNN>")');
      } else {
        parsedLine = Number(idMatch[2]);
        if (!Number.isSafeInteger(parsedLine) || parsedLine < 1 || String(parsedLine).padStart(4, "0") !== idMatch[2]) {
          failEntry("entry #" + (i + 1) + " has an invalid line number in id (expected a 1-based line number padded to at least 4 digits)");
        } else if (fileOk && idMatch[1] !== fileStem(entry.file)) {
          failEntry("entry #" + (i + 1) + " id stem does not match its file field");
        } else {
          idClean = fileOk;
        }
        const safeIdLabel = idClean && knownFile ? " (" + idStr + ")" : "";
        if (seenIds.has(idStr)) failEntry("entry #" + (i + 1) + " repeats an earlier contract line id" + safeIdLabel);
        else seenIds.add(idStr);
      }

      const label = "entry #" + (i + 1) + (idClean && knownFile ? " (" + idStr + ")" : "");
      const textOk = typeof entry.text === "string" && entry.text.trim().length > 0;
      if (!textOk) failEntry(label + " must have a non-empty text string");

      const shaOk = typeof entry.text_sha256 === "string" && HEX64.test(entry.text_sha256);
      if (!shaOk) failEntry(label + " must have a 64-character lowercase hex text_sha256");
      else if (textOk && sha256(entry.text) !== entry.text_sha256) failEntry(label + " has text_sha256 that does not match sha256(text); rebuild " + rel + " (see cases/README.md)");

      if (bad) {
        if (idClean) schemaErrorIds.add(idStr);
        continue;
      }
      validEntries.push({ entryNum: i + 1, id: idStr, file: entry.file, line: parsedLine, text: entry.text, text_sha256: entry.text_sha256, jsonLine });
    }

    const skillMdRel = skillPrefix + "SKILL.md";
    const skillMdLink = findSymlink(ctx.root, skillMdRel);
    if (skillMdLink) {
      out.push(finding(id, rel, 0, CODE_MISSING_SKILL + ": " + skillMdLink + " is a symbolic link; skill files must be plain files and folders. Docs: " + DOCS));
      continue;
    }
    const skillMdText = fileSet.has(skillMdRel) ? ctx.text(skillMdRel) : null;
    if (skillMdText == null) {
      out.push(finding(id, rel, 0, CODE_MISSING_SKILL + ": " + skillMdRel + " is missing or unreadable. Docs: " + DOCS));
      continue;
    }

    const skillFiles = [{ path: "SKILL.md", text: skillMdText }];
    const loadedFiles = new Set(["SKILL.md"]);
    const unreadableFiles = new Set();
    const blockedPrefixes = new Set();
    for (const subDir of ["sections", "references"]) {
      const scan = scanSubtree(ctx.root, skillPrefix + subDir);
      for (const linkRel of scan.links) {
        blockedPrefixes.add(linkRel);
        out.push(finding(id, rel, 0, CODE_MISSING_SKILL + ": " + linkRel + " is a symbolic link; skill files must be plain files and folders. Docs: " + DOCS));
      }
      for (const badDir of scan.unreadable) {
        blockedPrefixes.add(badDir);
        out.push(finding(id, rel, 0, CODE_MISSING_SKILL + ": " + badDir + " directory is not readable. Docs: " + DOCS));
      }
    }
    const isBlockedPath = (fullRel) => [...blockedPrefixes].some((p) => fullRel === p || fullRel.startsWith(p + "/"));
    const subPaths = ctx.files
      .filter((f) => f.startsWith(skillPrefix) && SUBFILE_RE.test(f.slice(skillPrefix.length)))
      .map((f) => f.slice(skillPrefix.length))
      .sort();
    for (const sub of subPaths) {
      const fullRel = skillPrefix + sub;
      if (isBlockedPath(fullRel)) {
        unreadableFiles.add(sub);
        continue;
      }
      const subLink = findSymlink(ctx.root, fullRel);
      if (subLink) {
        blockedPrefixes.add(subLink);
        unreadableFiles.add(sub);
        out.push(finding(id, rel, 0, CODE_MISSING_SKILL + ": " + subLink + " is a symbolic link; skill files must be plain files and folders. Docs: " + DOCS));
        continue;
      }
      const text = ctx.text(fullRel);
      if (text == null) {
        unreadableFiles.add(sub);
        out.push(finding(id, rel, 0, CODE_MISSING_SKILL + ": " + fullRel + " is not readable text. Docs: " + DOCS));
        continue;
      }
      skillFiles.push({ path: sub, text });
      loadedFiles.add(sub);
    }

    const allUnits = skillFiles.flatMap((f) => parseUnits(f.path, f.text));
    const allByLoc = new Map();
    const allByNorm = new Map();
    const extracted = [];
    const extractedByLoc = new Map();
    for (const u of allUnits) {
      const loc = locKey(u.file, u.line);
      allByLoc.set(loc, u);
      const list = allByNorm.get(u.norm);
      if (list) list.push(u);
      else allByNorm.set(u.norm, [u]);
      const categories = lineCategories(u);
      if (categories.length) {
        const item = { ...u, id: lineId(u), categories, text_sha256: sha256(u.norm) };
        extracted.push(item);
        extractedByLoc.set(loc, item);
      }
    }

    const matchedRecorded = new Set();
    const claimedExtracted = new Set();

    // Pass 1: exact (id, file, line, text) matches.
    for (const r of validEntries) {
      const e = extractedByLoc.get(locKey(r.file, r.line));
      if (e && e.id === r.id && e.norm === r.text) {
        matchedRecorded.add(r);
        claimedExtracted.add(e);
      }
    }

    // Pass 2: exact text matches shifted to another line or moved to another skill file.
    const pool = new Map();
    for (const e of extracted) {
      if (claimedExtracted.has(e) || schemaErrorIds.has(e.id)) continue;
      const list = pool.get(e.norm);
      if (list) list.push(e);
      else pool.set(e.norm, [e]);
    }
    for (const r of validEntries) {
      if (matchedRecorded.has(r)) continue;
      const candidates = pool.get(r.text);
      if (!candidates || !candidates.length) continue;
      const best = pickClosest(candidates, r.file, r.line);
      matchedRecorded.add(r);
      claimedExtracted.add(best);
      if (best.file === r.file) {
        out.push(finding(id, rel, r.jsonLine, CODE_DRIFT + ": " + r.id + " shifted from " + skillPrefix + r.file + ":" + r.line + " to " + skillPrefix + best.file + ":" + best.line + " (" + best.id + "); rebuild " + rel + " (see cases/README.md). Docs: " + DOCS));
      } else {
        const fromLabel = loadedFiles.has(r.file) ? r.id + " (" + skillPrefix + r.file + ":" + r.line + ")" : "entry #" + r.entryNum;
        out.push(finding(id, rel, r.jsonLine, CODE_DRIFT + ": " + fromLabel + " moved to " + skillPrefix + best.file + ":" + best.line + " (" + best.id + "); rebuild " + rel + " (see cases/README.md). Docs: " + DOCS));
      }
    }

    // Pass 3: remaining recorded entries (missing file, downgraded, edited/weakened in place, or removed).
    for (const r of validEntries) {
      if (matchedRecorded.has(r)) continue;
      if (!loadedFiles.has(r.file)) {
        if (!unreadableFiles.has(r.file) && !isBlockedPath(skillPrefix + r.file)) {
          const citedLink = findSymlink(ctx.root, skillPrefix + r.file);
          if (citedLink) out.push(finding(id, rel, r.jsonLine, CODE_MISSING_SKILL + ": " + citedLink + " is a symbolic link; skill files must be plain files and folders. Docs: " + DOCS));
          else out.push(finding(id, rel, r.jsonLine, CODE_MISSING_SKILL + ": entry #" + r.entryNum + " references a missing skill file under " + skillPrefix + ". Rebuild " + rel + " or restore the file. Docs: " + DOCS));
        }
        continue;
      }
      const loc = locKey(r.file, r.line);
      const atLine = allByLoc.get(loc);
      const extractedAtLine = extractedByLoc.get(loc);
      if (atLine && (!extractedAtLine || !claimedExtracted.has(extractedAtLine))) {
        if (atLine.norm === r.text) {
          out.push(finding(id, rel, r.jsonLine, CODE_DRIFT + ": " + r.id + " matches " + skillPrefix + r.file + ":" + r.line + " (sha256=" + shortSha(r.text_sha256) + ") but is no longer extracted as a contract line; rebuild " + rel + " (see cases/README.md). Docs: " + DOCS));
          continue;
        }
        const oldCats = categoriesForText(r.text);
        const newCats = lineCategories(atLine);
        const dropped = oldCats.filter((c) => !newCats.includes(c));
        const change = dropped.length
          ? (newCats.length === 0 ? " (weakened: dropped " + dropped.join(", ") + "; no longer a contract line)" : " (dropped " + dropped.join(", ") + ")")
          : "";
        out.push(finding(id, rel, r.jsonLine, CODE_DRIFT + ": " + r.id + " drifted at " + skillPrefix + r.file + ":" + r.line + change + " (expected sha256=" + shortSha(r.text_sha256) + ", found sha256=" + shortSha(sha256(atLine.norm)) + "). Rebuild " + rel + " or restore the contract line. Docs: " + DOCS));
        if (extractedAtLine) claimedExtracted.add(extractedAtLine);
        continue;
      }
      const plain = (allByNorm.get(r.text) ?? []).find((u) => !extractedByLoc.has(locKey(u.file, u.line)));
      if (plain) {
        out.push(finding(id, rel, r.jsonLine, CODE_DRIFT + ": " + r.id + " matches plain text at " + skillPrefix + plain.file + ":" + plain.line + " (sha256=" + shortSha(r.text_sha256) + ") but is no longer extracted as a contract line; rebuild " + rel + " (see cases/README.md). Docs: " + DOCS));
        continue;
      }
      const oldCats = categoriesForText(r.text);
      const catNote = oldCats.length ? " (" + oldCats.join(", ") + ")" : "";
      out.push(finding(id, rel, r.jsonLine, CODE_DRIFT + ": " + r.id + catNote + " is missing from " + skillPrefix + r.file + " (expected at line " + r.line + ", sha256=" + shortSha(r.text_sha256) + "). Rebuild " + rel + " or restore the contract line. Docs: " + DOCS));
    }

    // Pass 4: extracted contract lines missing from cases/<skill>/contract-lines.json.
    for (const e of extracted) {
      if (claimedExtracted.has(e) || schemaErrorIds.has(e.id)) continue;
      out.push(finding(id, skillPrefix + e.file, e.line, CODE_UNREGISTERED + ": unregistered contract line " + e.id + " (" + e.categories.join(", ") + ", sha256=" + shortSha(e.text_sha256) + ") is missing from " + rel + ". Rebuild " + rel + " (see cases/README.md). Docs: " + DOCS));
    }
  }
  return out;
}
