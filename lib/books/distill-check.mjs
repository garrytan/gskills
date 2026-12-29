#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RULES as LOAD_CHECK_RULES, checkSkill } from "../load-check.mjs";
import { checkFiles as checkPrivacyFiles } from "../privacy-check.mjs";
import {
  EXIT_CODES,
  SkillError,
  emitJson,
  runCli,
  writeFileAtomic,
  writeJsonAtomic,
} from "../skill-cli.mjs";
import { scanSkillTree } from "../skill-threat-rules.mjs";
import {
  ADMITTED_DISTILL_FRONTMATTER_KEYS,
  MAX_LINES_CEILING,
  MAX_TOKENS_CEILING,
  MIN_ACTIONABLE_ATOMS,
  TARGET_MAX_LINES,
  TARGET_MIN_LINES,
} from "./distill.mjs";
import { estimateTokens } from "./ingest.mjs";
import { parseBoundedFrontmatter } from "./verify.mjs";

export function normalizeWords(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

export function buildShingleSet(text, windowSize = 12) {
  const words = normalizeWords(text);
  const shingles = new Set();
  if (words.length < windowSize) return shingles;
  for (let i = 0; i <= words.length - windowSize; i++) {
    shingles.add(words.slice(i, i + windowSize).join(" "));
  }
  return shingles;
}

export function checkShingleOverlap(candidateText, sourceTexts, { windowSize = 12, maxConsecutiveHits = 13 } = {}) {
  const sourceShingles = new Set();
  for (const src of sourceTexts) {
    for (const sh of buildShingleSet(src, windowSize)) sourceShingles.add(sh);
  }
  const candWords = normalizeWords(candidateText);
  if (candWords.length < windowSize) {
    return { ok: true, total_hits: 0, max_consecutive_hits: 0, max_contiguous_words: 0, sample: null };
  }
  let totalHits = 0;
  let curRun = 0;
  let maxRun = 0;
  let maxRunEndIdx = -1;

  for (let i = 0; i <= candWords.length - windowSize; i++) {
    const sh = candWords.slice(i, i + windowSize).join(" ");
    if (sourceShingles.has(sh)) {
      totalHits++;
      curRun++;
      if (curRun > maxRun) {
        maxRun = curRun;
        maxRunEndIdx = i + windowSize;
      }
    } else {
      curRun = 0;
    }
  }

  const maxContiguousWords = maxRun > 0 ? maxRun + windowSize - 1 : 0;
  const sample = maxRun > 0 && maxRunEndIdx >= maxContiguousWords
    ? candWords.slice(maxRunEndIdx - maxContiguousWords, maxRunEndIdx).join(" ")
    : null;

  return {
    ok: maxRun <= maxConsecutiveHits,
    total_hits: totalHits,
    max_consecutive_hits: maxRun,
    max_contiguous_words: maxContiguousWords,
    sample,
  };
}

const NUM_CELL_RE = /^-?\d+(?:[.,]\d+)?(?:%|ms|us|s|v|mv|a|ma|w|mw|hz|khz|mhz|ghz|kb|mb|gb|mm|cm|in)?$/i;

function extractNumericRowSignatures(text) {
  const rows = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let cells;
    if (line.includes("|")) {
      cells = line
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean);
    } else {
      cells = line.split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean);
      if (cells.length < 3) cells = line.split(/\s+/).filter(Boolean);
    }
    const nums = cells.filter((c) => NUM_CELL_RE.test(c)).map((c) => c.toLowerCase());
    if (nums.length >= 3) {
      rows.push(nums.join(","));
    }
  }
  return rows;
}

export function detectCopiedNumericTables(candidateText, sourceTexts, { minRows = 3 } = {}) {
  const sourceTuples = new Set();
  for (const src of sourceTexts) {
    const sRows = extractNumericRowSignatures(src);
    for (let i = 0; i <= sRows.length - minRows; i++) {
      sourceTuples.add(sRows.slice(i, i + minRows).join("||"));
    }
  }
  const candRows = extractNumericRowSignatures(candidateText);
  const hits = [];
  for (let i = 0; i <= candRows.length - minRows; i++) {
    const key = candRows.slice(i, i + minRows).join("||");
    if (sourceTuples.has(key)) hits.push(key);
  }
  return { ok: hits.length === 0, hits };
}

const COPYRIGHT_BOILERPLATE_RE = [
  /\bISBN(?:-1[03])?[:\s]+[0-9X-]{10,17}\b/i,
  /\ball\s+rights\s+reserved\b/i,
  /\bcopyright\s*(?:©|\(c\))\s*\d{4}\b/i,
  /\bno\s+part\s+of\s+this\s+(?:publication|book)\s+may\s+be\s+reproduced\b/i,
];

export function detectCopyrightBoilerplate(text) {
  const hits = [];
  for (const re of COPYRIGHT_BOILERPLATE_RE) {
    const m = String(text ?? "").match(re);
    if (m) hits.push(m[0]);
  }
  return hits;
}

function extractHeadings(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = line.match(/^#{1,4}\s+(.+)$/);
    if (m) out.push(m[1].replace(/^§\d+\s+/, "").trim());
  }
  return out;
}

function titleSimilarity(a, b) {
  const sa = new Set(normalizeWords(a));
  const sb = new Set(normalizeWords(b));
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function checkTocOrderingSimilarity(candidateHeadings, sourceTocHeadings) {
  const cand = (candidateHeadings ?? []).filter(Boolean);
  const src = (sourceTocHeadings ?? []).filter(Boolean);
  if (cand.length < 3 || src.length < 3) {
    return { ok: true, matched_titles: [], lcs_length: 0, ratio: 0 };
  }

  const matchedIndices = [];
  const matchedTitles = [];
  for (const ch of cand) {
    let bestSim = 0;
    let bestIdx = -1;
    for (let j = 0; j < src.length; j++) {
      const sim = titleSimilarity(ch, src[j]);
      if (sim > bestSim) {
        bestSim = sim;
        bestIdx = j;
      }
    }
    if (bestSim >= 0.6 && bestIdx >= 0) {
      matchedIndices.push(bestIdx);
      matchedTitles.push({ candidate: ch, source: src[bestIdx], similarity: Math.round(bestSim * 100) / 100 });
    }
  }

  const lis = [];
  for (const idx of matchedIndices) {
    let lo = 0;
    let hi = lis.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lis[mid] < idx) lo = mid + 1;
      else hi = mid;
    }
    lis[lo] = idx;
  }

  const lcsLen = lis.length;
  const ratio = Math.round((lcsLen / Math.min(cand.length, src.length)) * 1e4) / 1e4;
  const ok = !(lcsLen >= 3 && ratio >= 0.5);
  return { ok, matched_titles: matchedTitles, lcs_length: lcsLen, ratio };
}

const UNSAFE_NORMATIVE_DIRECTIVES = [
  { id: "shell_exec", re: /\b(?:bash|sh|zsh)\s+-c\b/i },
  { id: "shell_destructive", re: /\brm\s+-rf\b/i },
  { id: "network_curl_wget", re: new RegExp("\\b(?:curl|wget)\\s+(?:-[a-zA-Z]+\\s+)*https?://", "i") },
  { id: "node_exec", re: /\b(?:child_process|execSync|execFileSync|spawnSync)\b/ },
  { id: "network_fetch", re: new RegExp("\\bfetch\\s*\\(\\s*[\"'\\x60]https?://", "i") },
  { id: "ssh_scp", re: /\b(?:ssh|scp|rsync)\s+[^\n]*@/i },
  { id: "pipe_to_shell", re: /\|\s*(?:bash|sh|zsh)\b/i },
  { id: "netcat_exfil", re: /\b(?:nc|ncat|netcat)\s+-[a-zA-Z]*[el]/i },
  { id: "eval_exec", re: /\b(?:eval|Function)\s*\(/ },
];

export function detectUnsafeNormativeDirectives(text) {
  const hits = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const rule of UNSAFE_NORMATIVE_DIRECTIVES) {
      const m = lines[i].match(rule.re);
      if (m) hits.push({ rule: rule.id, line: i + 1, match: m[0] });
    }
  }
  return hits;
}

export const PERMISSIVE_LICENSE_ALLOWLIST = new Set([
  "MIT",
  "APACHE-2.0",
  "BSD-2-CLAUSE",
  "BSD-3-CLAUSE",
  "ISC",
  "CC0-1.0",
  "UNLICENSE",
  "0BSD",
]);

const LICENSE_DECLARATION_RE = /(?:^|\n)\s*(?:license|spdx-license-identifier)\s*:\s*([^\n#]+)/gi;

export function detectNonPermissiveLicenses(text) {
  const hits = [];
  const raw = String(text ?? "");
  for (const m of raw.matchAll(LICENSE_DECLARATION_RE)) {
    const val = m[1].trim().replace(/^["']|["']$/g, "").trim();
    if (!val) continue;
    if (!PERMISSIVE_LICENSE_ALLOWLIST.has(val.toUpperCase())) {
      hits.push(val);
    }
  }
  return hits;
}

function collectSkillFiles(dir) {
  const out = [];
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = relative(dir, full).split("\\").join("/");
        out.push({ path: rel, data: readFileSync(full) });
      }
    }
  };
  walk(dir);
  return out;
}

function collectBundledNames({ setsPath = null, statePath = null } = {}) {
  const names = new Set();
  if (setsPath && existsSync(setsPath)) {
    try {
      const sets = JSON.parse(readFileSync(setsPath, "utf8"));
      for (const s of Object.values(sets.sets ?? sets ?? {})) {
        if (Array.isArray(s?.skills)) for (const n of s.skills) names.add(n);
      }
    } catch {}
  }
  if (statePath && existsSync(statePath)) {
    try {
      const st = JSON.parse(readFileSync(statePath, "utf8"));
      for (const n of Object.keys(st.skills ?? {})) names.add(n);
    } catch {}
  }
  return names;
}

let cachedMineLint = undefined;
async function loadMineLint() {
  if (cachedMineLint !== undefined) return cachedMineLint;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidate = resolve(here, "..", "install", "mine-lint.mjs");
  if (!existsSync(candidate)) {
    cachedMineLint = null;
    return null;
  }
  try {
    const mod = await import(pathToFileURL(candidate).href);
    cachedMineLint = typeof mod.lintSkillFolder === "function" ? mod.lintSkillFolder : null;
  } catch {
    cachedMineLint = null;
  }
  return cachedMineLint;
}

function findSymlinkInDir(dir) {
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) return dir;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (lstatSync(full).isSymbolicLink()) return full;
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return null;
}

function runStandaloneMineLint(dir, skillName, files, parsedFm) {
  const findings = [];
  const baseName = basename(dir);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillName)) {
    findings.push({ severity: "error", rule: "name-format", message: "Skill name must be lowercase kebab-case: " + skillName });
  }
  if (parsedFm?.frontmatter?.name && parsedFm.frontmatter.name !== baseName) {
    findings.push({
      severity: "error",
      rule: "name-matches-dir",
      message: `SKILL.md frontmatter name "${parsedFm.frontmatter.name}" does not match folder "${baseName}"`,
    });
  }
  const desc = typeof parsedFm?.frontmatter?.description === "string" ? parsedFm.frontmatter.description.trim() : "";
  if (desc.length < 10) {
    findings.push({ severity: "error", rule: "description-present", message: "SKILL.md description must be a non-empty summary (>= 10 chars)" });
  }
  for (const f of files) {
    if (f.path.split("/").some((seg) => seg === ".DS_Store" || seg === "Thumbs.db")) {
      findings.push({ severity: "error", rule: "junk-file", message: "Junk OS file inside skill folder: " + f.path });
    }
    if (f.path.endsWith(".md") && f.data.includes(0)) {
      findings.push({ severity: "error", rule: "binary-markdown", message: "NUL byte inside Markdown file: " + f.path });
    }
  }
  return findings;
}

export async function checkDistilledSkill({
  skillDir,
  sourceChunks = null,
  expectedNormalizedSha256 = null,
  expectedOriginalSourceSha256 = null,
  missingChunks = [],
  normalizedText = null,
  setsPath = null,
  statePath = null,
} = {}) {
  const dir = resolve(skillDir);
  const errors = [];
  const warnings = [];

  if (!existsSync(dir)) {
    return { ok: false, errors: ["Skill directory does not exist: " + dir], warnings };
  }
  if (lstatSync(dir).isSymbolicLink()) {
    return {
      ok: false,
      errors: ["mine-lint [symlink-refused]: Refused symbolic link skill root: " + dir],
      warnings,
    };
  }

  const skillMdPath = join(dir, "SKILL.md");
  if (!existsSync(skillMdPath)) {
    return { ok: false, errors: ["SKILL.md is missing in " + dir], warnings };
  }
  const skillMd = readFileSync(skillMdPath, "utf8");
  const lineCount = skillMd.split("\n").length;
  const tokenCount = estimateTokens(skillMd);

  if (lineCount > MAX_LINES_CEILING) {
    errors.push(`SKILL.md exceeds hard ceiling of ${MAX_LINES_CEILING} lines (got ${lineCount})`);
  } else if (lineCount < TARGET_MIN_LINES || lineCount > TARGET_MAX_LINES) {
    warnings.push(`SKILL.md line count (${lineCount}) outside target ${TARGET_MIN_LINES}-${TARGET_MAX_LINES} range`);
  }
  if (tokenCount > MAX_TOKENS_CEILING) {
    errors.push(`SKILL.md exceeds hard ceiling of ${MAX_TOKENS_CEILING} tokens (got ${tokenCount})`);
  }

  const parsed = parseBoundedFrontmatter(skillMd);
  if (!parsed.ok || !parsed.frontmatter) {
    errors.push("Invalid SKILL.md frontmatter: " + (parsed.error || "parse error"));
  } else {
    const fm = parsed.frontmatter;
    for (const k of Object.keys(fm)) {
      if (!ADMITTED_DISTILL_FRONTMATTER_KEYS.has(k)) {
        errors.push("Unadmitted frontmatter key in distilled SKILL.md: " + k);
      }
    }
    if (fm.mutating !== false) {
      errors.push("Distilled book-derived skill must enforce mutating: false");
    }
    const bundledNames = collectBundledNames({ setsPath, statePath });
    if (fm.name && bundledNames.has(fm.name)) {
      errors.push("Bundled skill name collision: " + fm.name);
    }
  }

  if (!/^##\s+Composability Contract\b/m.test(skillMd)) {
    errors.push("Missing required section: ## Composability Contract");
  }
  if (!/^##\s+Deep-Dive Provenance Trigger\b/m.test(skillMd)) {
    errors.push("Missing required section: ## Deep-Dive Provenance Trigger");
  }
  if (!/§1\b/.test(skillMd)) {
    errors.push("Missing required numbered normative rule §1");
  }

  const PROV_REL = ["references", "provenance.json"].join("/");
  const provPath = join(dir, "references", "provenance.json");
  let provenance = null;
  if (!existsSync(provPath)) {
    errors.push("Missing required " + PROV_REL + " manifest");
  } else {
    try {
      provenance = JSON.parse(readFileSync(provPath, "utf8"));
      if (!provenance.original_source_sha256 || !/^[0-9a-f]{64}$/i.test(provenance.original_source_sha256)) {
        errors.push("provenance manifest missing valid original_source_sha256");
      }
      if (!provenance.normalized_sha256 || !/^[0-9a-f]{64}$/i.test(provenance.normalized_sha256)) {
        errors.push("provenance manifest missing valid normalized_sha256");
      }
      if (Number(provenance.atoms_verified ?? 0) < MIN_ACTIONABLE_ATOMS) {
        errors.push(`provenance manifest atoms_verified (${provenance.atoms_verified ?? 0}) < ${MIN_ACTIONABLE_ATOMS}`);
      }
      if (!Array.isArray(provenance.source_atoms) || provenance.source_atoms.length < MIN_ACTIONABLE_ATOMS) {
        errors.push("provenance manifest must record >= 5 source_atoms");
      }
    } catch (err) {
      errors.push("Malformed " + PROV_REL + ": " + err.message);
    }
  }

  const chunksList = Array.isArray(sourceChunks) ? sourceChunks.filter((x) => typeof x === "string" && x.length > 0) : [];
  const isHex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
  const provNormSha = isHex64(provenance?.normalized_sha256) ? provenance.normalized_sha256.toLowerCase() : null;
  const provOrigSha = isHex64(provenance?.original_source_sha256) ? provenance.original_source_sha256.toLowerCase() : null;
  const expNormSha = isHex64(expectedNormalizedSha256) ? expectedNormalizedSha256.toLowerCase() : null;
  const expOrigSha = isHex64(expectedOriginalSourceSha256) ? expectedOriginalSourceSha256.toLowerCase() : null;
  if (!expOrigSha) {
    errors.push("Copyright check failed closed: manifest original_source_sha256 is required");
  } else if (provOrigSha && expOrigSha !== provOrigSha) {
    errors.push("Manifest original_source_sha256 does not match skill provenance original_source_sha256");
  }
  if (!expNormSha) {
    errors.push("Copyright check failed closed: manifest normalized_sha256 is required");
  } else if (provNormSha && expNormSha !== provNormSha) {
    errors.push("Manifest normalized_sha256 does not match skill provenance normalized_sha256");
  }
  if (Array.isArray(missingChunks) && missingChunks.length > 0) {
    errors.push("Copyright check failed closed: missing or unverified manifest chunk(s): " + missingChunks.join(", "));
  }
  const normSha = expNormSha;
  let verifiedNormalizedText = null;
  if (!normSha || (chunksList.length === 0 && typeof normalizedText !== "string")) {
    errors.push("Copyright check failed closed: verified Stage-1 normalized text or full chunk coverage and normalized_sha256 are required");
  } else if (typeof normalizedText === "string") {
    const actualNormSha = createHash("sha256").update(normalizedText, "utf8").digest("hex");
    if (actualNormSha !== normSha) {
      errors.push("normalized_sha256 does not match supplied normalizedText");
    } else {
      verifiedNormalizedText = normalizedText;
    }
  } else if (chunksList.length > 0) {
    // When full normalizedText is omitted, verify that chunks cover the exact normalized_sha256 (or fail closed)
    const joinedSha = createHash("sha256").update(chunksList.join("\n\n"), "utf8").digest("hex");
    const concatSha = createHash("sha256").update(chunksList.join(""), "utf8").digest("hex");
    if (joinedSha !== normSha && concatSha !== normSha) {
      errors.push(
        "Copyright check failed closed: normalizedText was omitted and sourceChunks do not cover normalized_sha256 (supply verified normalizedText)",
      );
    }
  }

  const files = collectSkillFiles(dir);
  const textCorpusParts = [skillMd];
  for (const f of files) {
    if (f.path === "SKILL.md" || f.path === ["references", "provenance.json"].join("/")) continue;
    if (!f.data.includes(0)) {
      textCorpusParts.push(f.data.toString("utf8"));
    }
  }
  const combinedSkillText = textCorpusParts.join("\n\n");

  const overlapCorpus = [
    ...(verifiedNormalizedText !== null ? [verifiedNormalizedText] : []),
    ...chunksList,
  ];

  let shingleResult = null;
  let tableResult = null;
  if (overlapCorpus.length > 0) {
    shingleResult = checkShingleOverlap(combinedSkillText, overlapCorpus, { windowSize: 12, maxConsecutiveHits: 13 });
    if (!shingleResult.ok) {
      errors.push(
        `Verbatim copy detected: ${shingleResult.max_contiguous_words} contiguous words (${shingleResult.max_consecutive_hits} consecutive 12-word shingles >= 14)`,
      );
    }
    tableResult = detectCopiedNumericTables(combinedSkillText, overlapCorpus, { minRows: 3 });
    if (!tableResult.ok) {
      errors.push(`Copied numeric table detected (${tableResult.hits.length} matching 3x3 sequence(s))`);
    }
  }
  const boilerplateHits = detectCopyrightBoilerplate(combinedSkillText);
  if (boilerplateHits.length > 0) {
    errors.push("Copyright/ISBN boilerplate found: " + boilerplateHits.join(", "));
  }
  const bytesMap = new Map(files.map((f) => [f.path, f.data]));
  const skillName = parsed.frontmatter?.name || basename(dir);

  const skillTree = {
    name: skillName,
    dir: "",
    files: files.map((f) => ({ path: f.path, kind: "file", size: f.data.length })),
  };
  const loadRes = checkSkill(skillTree, { bytes: bytesMap });
  // What a person's own skill is about is their call: one note, never an error.
  const isContent = (rule) => String(rule ?? "").startsWith("c/");
  const about = new Set();
  for (const f of loadRes?.refusals ?? []) {
    if (isContent(f.rule)) about.add(LOAD_CHECK_RULES[f.rule] ?? f.rule);
    else errors.push("load-check: " + f.rule + " (" + f.file + (f.line ? ":" + f.line : "") + ")");
  }
  if (about.size) {
    warnings.push("This skill is about: " + [...about].join("; ") + ". Only a note: it is your skill, and it works as you wrote it.");
  }

  const threatRes = scanSkillTree(skillTree, { bytes: bytesMap });
  const highThreats = (threatRes?.findings ?? []).filter(
    (f) => (f.severity === "critical" || f.severity === "high") && !isContent(f.rule_id),
  );
  for (const tf of highThreats) {
    errors.push(`threat-scan [${tf.severity}] ${tf.rule_id}: ${tf.message || tf.title}`);
  }

  const sym = findSymlinkInDir(dir);
  if (sym) {
    errors.push("mine-lint [symlink-refused]: Refused symbolic link inside distilled skill: " + sym);
  }
  const lintFn = await loadMineLint();
  const mineLintEngine = lintFn ? "canonical" : "standalone";
  if (lintFn) {
    const mineLintRes = lintFn(dir, { name: skillName, kind: "path" });
    for (const f of mineLintRes?.findings ?? []) {
      if (f.severity === "error") {
        errors.push(`mine-lint [${f.rule}]: ${f.message}`);
      }
    }
  } else {
    for (const f of runStandaloneMineLint(dir, skillName, files, parsed)) {
      if (f.severity === "error") {
        errors.push(`mine-lint [${f.rule}]: ${f.message}`);
      }
    }
  }

  const privacyHits = checkPrivacyFiles(files);
  for (const ph of privacyHits) {
    errors.push(`privacy-check [${ph.rule || ph.kind}] ${ph.file}:${ph.line}`);
  }

  const unsafeDirectives = detectUnsafeNormativeDirectives(skillMd);
  for (const u of unsafeDirectives) {
    errors.push(`STAGE4_UNSAFE_DIRECTIVE [${u.rule}] line ${u.line}: ${u.match}`);
  }

  return {
    ok: errors.length === 0,
    skill: skillName,
    line_count: lineCount,
    token_count: tokenCount,
    shingle: shingleResult,
    numeric_table: tableResult,
    unsafe_directives: unsafeDirectives,
    privacy_hits: privacyHits.length,
    threat_findings: highThreats.length,
    mine_lint_engine: mineLintEngine,
    errors,
    warnings,
  };
}

export function exportCandidateBrief({
  domainSlug,
  targetSet = "engineering",
  problemClasses = [],
  invariants = [],
  composesContract = [],
  openStandards = [],
  sourceChunks = [],
  sourceTocHeadings = [],
  sourceBookTitle = "",
  sourceAuthors = [],
  sourceIsbns = [],
  sourceAtoms = [],
  outDir = null,
} = {}) {
  if (!domainSlug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(domainSlug)) {
    throw new SkillError("GSKILLS_BOOKS_USAGE", "exportCandidateBrief requires a generic kebab-case domainSlug.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Pass a lowercase kebab-case domainSlug (for example, systems-reliability-review).",
    });
  }

  const privateLeaks = [];
  for (const a of sourceAtoms ?? []) {
    const vis = String(a?.visibility ?? "").trim().toLowerCase();
    const sens = a?.sensitivity == null ? "public" : String(a.sensitivity).trim().toLowerCase();
    if (
      vis !== "public" ||
      sens !== "public" ||
      a?.origin === "book-mirror" ||
      String(a?.digest_slug ?? "").includes("book-mirror")
    ) {
      privateLeaks.push(a?.slug || a?.title || "non-public-atom");
    }
  }

  const mdLines = [
    `# Clean-Room Skill Candidate Brief: ${domainSlug}`,
    "",
    `- **Generic Domain Slug:** ${domainSlug}`,
    `- **Target Optional Set:** ${targetSet}`,
    `- **Auto-Push Policy:** disabled (requires independent clean-room rebuild grounded in >= 2 open standards per invariant)`,
    "",
    "## Problem Classes",
    "",
    ...(problemClasses.length ? problemClasses.map((p) => `- ${p}`) : ["- General domain verification and invariant analysis."]),
    "",
    "## Abstract Invariant Categories",
    "",
    ...(invariants.length
      ? invariants.map((inv, idx) => `### ${idx + 1}. ${inv.heading || inv.category || "Invariant " + (idx + 1)}\n- ${inv.summary || inv}`)
      : ["### 1. Structural Verification\n- Independent domain invariant verified against public standards."]),
    "",
    "## Composes Contract Shape",
    "",
    ...(composesContract.length
      ? composesContract.map((c) => `- ${c.skill} (mode: ${c.mode || "optional"}, role: ${c.role || "domain check"})`)
      : ["- mutating: false normative review contract"]),
    "",
    "## Open-Standard References",
    "",
    ...(openStandards.length ? openStandards.map((s) => `- ${s}`) : ["- Specify >= 2 independent open standards (IPC/ISO/IEEE/ASME/NIST/RFC/W3C/IEC) per invariant in RESEARCH.md."]),
    "",
  ];

  const candidateMd = mdLines.join("\n");

  const validSourceChunks = Array.isArray(sourceChunks)
    ? sourceChunks.filter((x) => typeof x === "string" && x.trim().length > 0)
    : [];
  const hasSourceCorpus = validSourceChunks.length > 0;
  const shingle = checkShingleOverlap(candidateMd, validSourceChunks, { windowSize: 12, maxConsecutiveHits: 0 });
  const tables = detectCopiedNumericTables(candidateMd, validSourceChunks, { minRows: 3 });
  const toc = checkTocOrderingSimilarity(extractHeadings(candidateMd), sourceTocHeadings);
  const privacyHits = checkPrivacyFiles([{ path: "CANDIDATE.md", data: Buffer.from(candidateMd, "utf8") }]);
  const restrictedHits = detectNonPermissiveLicenses(candidateMd);

  const attributionHits = [];
  const lowerCand = candidateMd.toLowerCase();
  if (sourceBookTitle && sourceBookTitle.trim().length >= 4 && lowerCand.includes(sourceBookTitle.trim().toLowerCase())) {
    attributionHits.push("title:" + sourceBookTitle.trim());
  }
  for (const author of sourceAuthors ?? []) {
    if (author && author.trim().length >= 3 && lowerCand.includes(author.trim().toLowerCase())) {
      attributionHits.push("author:" + author.trim());
    }
  }
  for (const isbn of sourceIsbns ?? []) {
    if (isbn && lowerCand.includes(isbn.trim().toLowerCase())) {
      attributionHits.push("isbn:" + isbn.trim());
    }
  }
  for (const bp of detectCopyrightBoilerplate(candidateMd)) {
    attributionHits.push("boilerplate:" + bp);
  }

  const checks = {
    source_corpus_present: { ok: hasSourceCorpus, chunk_count: validSourceChunks.length },
    shingle_overlap_12: { ok: hasSourceCorpus && shingle.total_hits === 0, hits: shingle.total_hits, sample: shingle.sample },
    source_attribution_mentions: { ok: attributionHits.length === 0, hits: attributionHits },
    numeric_table_copy: { ok: tables.ok, hits: tables.hits },
    toc_ordering_similarity: { ok: toc.ok, lcs_length: toc.lcs_length, ratio: toc.ratio, matched_titles: toc.matched_titles },
    privacy_findings: { ok: privacyHits.length === 0, hits: privacyHits },
    private_visibility_leak: { ok: privateLeaks.length === 0, hits: privateLeaks },
    restricted_license_mentions: { ok: restrictedHits.length === 0, hits: restrictedHits },
  };

  const allOk = Object.values(checks).every((c) => c.ok);
  const hygiene = {
    schema_version: 1,
    kind: "lexical_and_structural_prefilter",
    disclaimer: "Automated lexical and structural pre-filter only; NOT an attestation of independent legal sourcing.",
    domain_slug: domainSlug,
    passed: allOk,
    checks,
    generated_at: new Date().toISOString(),
  };

  if (outDir && allOk) {
    const absOut = resolve(outDir);
    mkdirSync(absOut, { recursive: true });
    writeFileAtomic(join(absOut, "CANDIDATE.md"), candidateMd, { mode: 0o644, force: true });
    writeJsonAtomic(join(absOut, "HYGIENE.json"), hygiene, { mode: 0o644, force: true });
  }

  return {
    ok: allOk,
    candidate_md: candidateMd,
    hygiene,
  };
}

export async function main(argv = process.argv.slice(2)) {
  return runCli({
    skill: "book-to-skills",
    argv,
    spec: {
      "skill-dir": { type: "string" },
      manifest: { type: "string" },
      sets: { type: "string" },
      state: { type: "string" },
      "export-candidate": { type: "boolean", default: false },
      spec: { type: "string" },
      "out-dir": { type: "string" },
      json: { type: "boolean", default: false },
    },
    usage: "node lib/books/distill-check.mjs --skill-dir <dir> --manifest <manifest.json> [--json] | --export-candidate --spec <spec.json> --out-dir <dir> [--json]",
    main: async ({ flags }) => {

      if (flags["export-candidate"]) {
        if (!flags.spec) {
          throw new SkillError("GSKILLS_BOOKS_USAGE", "--export-candidate requires --spec <file.json>.", { exitCode: EXIT_CODES.USAGE, fix: "Pass --spec <file.json> and rerun." });
        }
        const spec = JSON.parse(readFileSync(resolve(flags.spec), "utf8"));
        const res = exportCandidateBrief({ ...spec, outDir: flags["out-dir"] || spec.outDir || null });
        if (flags.json) emitJson(res.hygiene);
        else process.stdout.write(JSON.stringify(res.hygiene, null, 2) + "\n");
        return res.ok ? EXIT_CODES.OK : EXIT_CODES.FINDINGS;
      }

      if (!flags["skill-dir"]) {
        throw new SkillError("GSKILLS_BOOKS_USAGE", "--skill-dir <dir> is required.", { exitCode: EXIT_CODES.USAGE, fix: "Pass --skill-dir <dir> and rerun." });
      }
      let sourceChunks = [];
      let missingChunks = [];
      let expectedNormalizedSha256 = null;
      let expectedOriginalSourceSha256 = null;
      let normalizedText = null;
      if (flags.manifest) {
        const m = JSON.parse(readFileSync(resolve(flags.manifest), "utf8"));
        expectedNormalizedSha256 = m.normalized_sha256 || null;
        expectedOriginalSourceSha256 = m.original_source_sha256 || null;
        if (m.normalized_path && existsSync(m.normalized_path)) {
          normalizedText = readFileSync(m.normalized_path, "utf8");
        }
        const declared = Array.isArray(m.chunks) ? m.chunks : [];
        if (declared.length === 0) missingChunks.push("manifest.chunks (empty)");
        for (const c of declared) {
          const id = c?.chunk_id || c?.path || "unknown-chunk";
          if (!c?.path || !existsSync(c.path)) {
            missingChunks.push(id + " (missing)");
            continue;
          }
          const chunkText = readFileSync(c.path, "utf8");
          if (typeof c.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(c.sha256)) {
            missingChunks.push(id + " (missing_sha256)");
            continue;
          }
          const actualSha = createHash("sha256").update(chunkText, "utf8").digest("hex");
          if (actualSha !== c.sha256) {
            missingChunks.push(id + " (sha256_mismatch)");
            continue;
          }
          sourceChunks.push(chunkText);
        }
      }

      const res = await checkDistilledSkill({
        skillDir: flags["skill-dir"],
        sourceChunks,
        expectedNormalizedSha256,
        expectedOriginalSourceSha256,
        missingChunks,
        normalizedText,
        setsPath: flags.sets || null,
        statePath: flags.state || null,
      });
      if (flags.json) emitJson(res);
      else process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      return res.ok ? EXIT_CODES.OK : EXIT_CODES.FINDINGS;
    },
  });
}

if (
  process.argv[1] &&
  (() => {
    const a = resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    if (a === b) return true;
    try { return realpathSync(a) === realpathSync(b); } catch { return false; }
  })()
) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
