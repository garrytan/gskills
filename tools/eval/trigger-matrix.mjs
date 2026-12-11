#!/usr/bin/env node
/**
 * Offline 4-bucket skill-trigger matrix diagnostic and 4-axis scorecard for gskills.
 *
 * Evaluates installed skill catalogs on @gskills/core offline ($0 API) across four
 * invocation buckets (explicit, implicit, contextual, negative_control) and emits a
 * 4-axis diagnostic scorecard (outcome, process, style_hygiene, efficiency) per
 * bucket, per set, and per skill.
 *
 * Strictly excludes held-out benchmark rows (never reads or fits to heldout/test rows).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  BLOCK_TOKEN_CAP,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  IndexReader,
  RANKER_ID,
  RANKER_VERSION,
  buildSkillIndex,
  openCatalog,
} from '../../lib/core/resolver.js';
import {
  BODY_CAP_BYTES,
  SKILL_FILE_CAP_BYTES,
  extractFrontmatter,
  parseSkillDoc,
} from '../../lib/core/yaml.js';
import { DEFAULT_COMPOSE_LIMITS, validateComposeGraph } from '../../lib/compose-check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

export const BUCKETS = Object.freeze([
  'explicit',
  'implicit',
  'contextual',
  'negative_control',
]);

export const BUCKET_SHOULD_TRIGGER = Object.freeze({
  explicit: true,
  implicit: true,
  contextual: true,
  negative_control: false,
});

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'can', 'could',
  'do', 'does', 'did', 'for', 'from', 'had', 'has', 'have', 'how', 'if', 'in', 'into',
  'is', 'it', 'its', 'may', 'might', 'more', 'must', 'no', 'not', 'of', 'on', 'one',
  'only', 'or', 'other', 'out', 'over', 'per', 'should', 'so', 'some', 'such', 'than',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to', 'up',
  'use', 'used', 'using', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'will', 'with', 'without', 'would', 'you', 'your',
]);

const CONTEXT_WRAPPERS = Object.freeze([
  (intent) =>
    `Workspace context: open files src/server.ts, package.json, and docs/notes.md (branch feat/cleanup, 3 local edits). Keep the output concise and avoid unrequested file edits.\n\nRequest: ${intent}`,
  (intent) =>
    `Before touching src/utils/format.js or rerunning the unit test suite (14 passed, 0 failed in 0.8s), please handle this:\n${intent}\nConstraint: keep the answer concise and preserve existing workspace files.`,
  (intent) =>
    `Quick follow-up from our project sync — ignore the linter warnings in dist/app.js for now and focus only on this task: ${intent} (summarize key steps clearly).`,
  (intent) =>
    `Working directory contains tsconfig.json, README.md, and tests/smoke.test.mjs; do not modify git history. Main task: ${intent}`,
]);

const LOW_PREFIX_DENSITY_THRESHOLD = 0.35;
const HIGH_CODE_FENCE_SHARE_THRESHOLD = 0.4;
const HEADROOM_WARNING_RATIO = 0.1;
const STATIC_TRIGGER_OVERLAP_THRESHOLD = 0.5;
const DEFAULT_TOP_K = 5;
const DEFAULT_TOP_GATE = 0.6;
const DEFAULT_HARNESS = 'claude-code';

function sha8(input) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, 8);
}

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 1e4) / 1e4 : 0;
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1));
  return round4(sortedValues[idx]);
}

function summarizeNumbers(values) {
  if (!values.length) {
    return { count: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    mean: round4(sum / sorted.length),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: round4(sorted[sorted.length - 1]),
  };
}

function normalizeIntentKey(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeContent(text) {
  const raw = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9_-]{1,}/g);
  return raw ?? [];
}

function contentTokenSet(text) {
  const out = new Set();
  for (const tok of tokenizeContent(text)) {
    if (tok.length < 2 || STOPWORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function sliceUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) return { sliced: text, totalBytes: buf.length, slicedBytes: buf.length };
  const sliced = buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
  return { sliced, totalBytes: buf.length, slicedBytes: Buffer.byteLength(sliced, 'utf8') };
}

function parseJsonlLines(text, filePath) {
  const rows = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push({ row: parsed, line: i + 1 });
      }
    } catch (err) {
      throw new Error(`Invalid JSONL at ${filePath}:${i + 1}: ${err.message}`);
    }
  }
  return rows;
}

/** True when a benchmark or routing row belongs to a held-out evaluation split and must be excluded. */
export function isHeldoutRow(row) {
  if (!row || typeof row !== 'object') return true;
  const half = typeof row.half === 'string' ? row.half.toLowerCase().trim() : '';
  const split = typeof row.split === 'string' ? row.split.toLowerCase().trim() : '';
  return half === 'heldout' || half === 'test' || split === 'heldout' || split === 'test';
}

function sha256Hex(str) {
  return createHash('sha256').update(str).digest('hex');
}

function heldoutIntentFingerprint(text) {
  const canonical = normalizeIntentKey(text)
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return canonical ? sha256Hex(canonical) : '';
}

function walkJsonlFiles(dir, acc = []) {
  if (!dir || !fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonlFiles(full, acc);
    else if (entry.name.endsWith('.jsonl')) acc.push(full);
  }
  return acc;
}

/**
 * Collect one-way SHA-256 digests of normalized intents from every held-out row across
 * co-located routing-eval files, bench/rows, and bench/routing. Never retains or emits
 * held-out intent text; only guards against duplicate prompts leaking via dev sources.
 */
function collectHeldoutIntentHashes({ catalogMeta, benchRowsDir, benchRoutingDir }) {
  const hashes = new Set();
  const scannedFiles = new Set();
  const scanFile = (filePath) => {
    const resolved = path.resolve(filePath);
    if (scannedFiles.has(resolved)) return;
    scannedFiles.add(resolved);
    const parsed = parseJsonlLines(fs.readFileSync(resolved, 'utf8'), resolved);
    for (const { row } of parsed) {
      if (!isHeldoutRow(row)) continue;
      if (typeof row.intent !== 'string' || !row.intent.trim()) continue;
      const fp = heldoutIntentFingerprint(row.intent);
      if (fp) hashes.add(fp);
    }
  };
  for (const slug of catalogMeta.diskSlugs) {
    const meta = catalogMeta.skills.get(slug);
    if (!meta) continue;
    const rePath = path.join(meta.skillDir, 'routing-eval.jsonl');
    if (fs.existsSync(rePath)) scanFile(rePath);
  }
  // Always guard against the repository's canonical held-out benchmark corpora, plus any
  // caller-supplied bench override directories, so CLI overrides cannot bypass held-out isolation.
  const scanDirs = [
    path.join(REPO_ROOT, 'bench', 'rows'),
    path.join(REPO_ROOT, 'bench', 'routing'),
    benchRowsDir,
    benchRoutingDir,
  ].filter(Boolean);
  for (const dir of scanDirs) {
    for (const file of walkJsonlFiles(dir)) scanFile(file);
  }
  return hashes;
}

function validateExpectedSkill(row, filePath, line) {
  if (!Object.prototype.hasOwnProperty.call(row, 'expected_skill')) {
    throw new Error(`Missing required expected_skill field at ${filePath}:${line}`);
  }
  if (row.expected_skill === null) return null;
  if (typeof row.expected_skill !== 'string' || !row.expected_skill.trim()) {
    throw new Error(`Invalid expected_skill at ${filePath}:${line} (expected non-empty string or null)`);
  }
  return row.expected_skill.trim();
}

/** Check whether the raw YAML frontmatter declares description: as a single-line scalar. */
export function checkSingleLineYamlDescription(rawFrontmatter) {
  if (typeof rawFrontmatter !== 'string' || !rawFrontmatter) {
    return { ok: false, style: 'missing' };
  }
  const lines = rawFrontmatter.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^description:[ \t]*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const inline = m[1].trim();
    if (!inline) {
      return { ok: false, style: 'multiline_empty_header' };
    }
    if (/^[|>][+-]?\d*$/.test(inline)) {
      return { ok: false, style: inline.startsWith('|') ? 'literal_block' : 'folded_block' };
    }
    const next = lines[i + 1];
    if (next !== undefined && /^[ \t]+\S/.test(next) && !/^[ \t]+#/.test(next)) {
      return { ok: false, style: 'multiline_wrapped' };
    }
    return { ok: true, style: 'single_line' };
  }
  return { ok: false, style: 'missing' };
}

/** Measure token and structural density within the resolver's [0, 4096)-byte indexed body prefix. */
export function analyzeRoutingPrefix(body, triggers, description) {
  const { sliced, totalBytes, slicedBytes } = sliceUtf8Bytes(body ?? '', BODY_CAP_BYTES);
  const lines = sliced.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let codeFenceBytes = 0;
  const proseParts = [];

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (inFence) {
      codeFenceBytes += lineBytes;
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,})[^`]*$/.exec(line) || /^ {0,3}(~{3,})/.exec(line);
    if (open) {
      inFence = true;
      fenceChar = open[1][0];
      fenceLen = open[1].length;
      codeFenceBytes += lineBytes;
      continue;
    }
    proseParts.push(line);
  }

  const allTokens = tokenizeContent(sliced);
  const uniqueContent = new Set();
  for (const tok of allTokens) {
    if (tok.length >= 2 && !STOPWORDS.has(tok)) uniqueContent.add(tok);
  }
  const proseTokens = tokenizeContent(proseParts.join('\n'));
  const density = allTokens.length > 0 ? uniqueContent.size / allTokens.length : 0;
  const codeFenceShare = slicedBytes > 0 ? Math.min(1, codeFenceBytes / slicedBytes) : 0;
  const indexedWindowText = `${description ?? ''} ${sliced}`;
  const indexedSet = contentTokenSet(indexedWindowText);

  const triggerTerms = new Set();
  for (const trig of triggers ?? []) {
    for (const tok of contentTokenSet(trig)) triggerTerms.add(tok);
  }
  let triggerHits = 0;
  for (const tok of triggerTerms) {
    if (indexedSet.has(tok)) triggerHits++;
  }
  const triggerCoverageInPrefix = triggerTerms.size > 0 ? triggerHits / triggerTerms.size : 1;

  return {
    body_bytes: totalBytes,
    indexed_bytes: slicedBytes,
    truncated: totalBytes > BODY_CAP_BYTES,
    prefix_coverage_ratio: totalBytes > 0 ? round4(slicedBytes / totalBytes) : 1,
    total_tokens: allTokens.length,
    prose_tokens: proseTokens.length,
    unique_content_tokens: uniqueContent.size,
    unique_token_density: round4(density),
    code_fence_share: round4(codeFenceShare),
    trigger_coverage_in_prefix: round4(triggerCoverageInPrefix),
    low_density: density < LOW_PREFIX_DENSITY_THRESHOLD || codeFenceShare > HIGH_CODE_FENCE_SHARE_THRESHOLD,
  };
}

function listReferenceFiles(skillDir) {
  const refRoot = path.join(skillDir, 'references');
  if (!fs.existsSync(refRoot)) return [];
  let st;
  try {
    st = fs.statSync(refRoot);
  } catch {
    return [];
  }
  if (!st.isDirectory()) return [];
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md') && entry.name.toLowerCase() !== 'skill.md') {
        out.push(path.relative(skillDir, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(refRoot, 0);
  return out;
}

function normalizeHardeningDocs(raw) {
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
}

/** Load skill metadata, set memberships, and locked-upstream origin flags from disk. */
export function loadCatalogMetadata({
  skillsDir = path.join(REPO_ROOT, 'skills'),
  setsFile = path.join(REPO_ROOT, 'sets.json'),
  coverageFile = path.join(REPO_ROOT, 'coverage', 'gbrain-skills.json'),
} = {}) {
  const absSkillsDir = path.resolve(skillsDir);
  if (!fs.existsSync(absSkillsDir)) {
    throw new Error(`skills directory not found: ${absSkillsDir}`);
  }

  const diskSlugs = fs
    .readdirSync(absSkillsDir, { withFileTypes: true })
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && fs.existsSync(path.join(absSkillsDir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();

  let sets = null;
  const setBySkill = new Map();
  const setsBySkill = new Map();
  if (setsFile && fs.existsSync(setsFile)) {
    const setsDoc = JSON.parse(fs.readFileSync(setsFile, 'utf8'));
    if (setsDoc?.sets && typeof setsDoc.sets === 'object') {
      sets = setsDoc.sets;
      for (const [setName, info] of Object.entries(sets)) {
        for (const slug of info?.skills ?? []) {
          if (!setBySkill.has(slug)) setBySkill.set(slug, setName);
          const list = setsBySkill.get(slug) ?? [];
          if (!list.includes(setName)) list.push(setName);
          setsBySkill.set(slug, list);
        }
      }
    }
  }
  if (!sets) {
    sets = { default: { description: 'All skills in directory.', skills: [...diskSlugs] } };
    for (const slug of diskSlugs) {
      setBySkill.set(slug, 'default');
      setsBySkill.set(slug, ['default']);
    }
  }

  const lockedUpstream = new Set();
  if (coverageFile && fs.existsSync(coverageFile)) {
    try {
      const cov = JSON.parse(fs.readFileSync(coverageFile, 'utf8'));
      for (const [name, entry] of Object.entries(cov?.skills ?? {})) {
        if (entry?.disposition === 'move' && entry?.maintained_in !== 'gskills') {
          lockedUpstream.add(name);
        }
      }
    } catch {
      // Optional metadata file; treat as no locked upstream entries when unreadable.
    }
  }

  const skills = new Map();
  for (const slug of diskSlugs) {
    const skillDir = path.join(absSkillsDir, slug);
    const mdPath = path.join(skillDir, 'SKILL.md');
    const text = fs.readFileSync(mdPath, 'utf8');
    const fileBytes = Buffer.byteLength(text, 'utf8');
    const fm = extractFrontmatter(text);
    const doc = parseSkillDoc(text);
    const data = fm.data && typeof fm.data === 'object' ? fm.data : {};
    const hardeningDocs = normalizeHardeningDocs(data.hardening_docs);
    const hasHardeningFile = fs.existsSync(path.join(skillDir, 'hardening.md'));
    const refFiles = listReferenceFiles(skillDir);
    const yamlDescCheck = checkSingleLineYamlDescription(fm.raw);
    const prefixAnalysis = analyzeRoutingPrefix(fm.body, doc.triggers, doc.description);

    skills.set(slug, {
      slug,
      name: doc.name ?? slug,
      set: setBySkill.get(slug) ?? 'unassigned',
      sets: setsBySkill.get(slug) ?? ['unassigned'],
      origin: lockedUpstream.has(slug) ? 'locked_upstream' : 'editable',
      path: path.relative(REPO_ROOT, mdPath).startsWith('..') ? mdPath : path.relative(REPO_ROOT, mdPath).replace(/\\/g, '/'),
      absPath: mdPath,
      skillDir,
      text,
      fileBytes,
      description: doc.description,
      triggers: doc.triggers,
      composes: doc.composes ?? [],
      modelInvocable: doc.modelInvocable,
      eligible: doc.eligible,
      deprecated: doc.deprecated,
      hardeningDocs,
      hasHardeningFile,
      refFiles,
      yamlDescription: yamlDescCheck,
      routingPrefix: prefixAnalysis,
    });
  }

  return {
    skillsDir: absSkillsDir,
    diskSlugs,
    sets,
    setBySkill,
    lockedUpstream,
    skills,
  };
}

/**
 * Resolve which skill slugs belong to an install profile ("default", "all", or comma-separated set names).
 * Matches installer semantics by including the "default" set and transitive required composes closure
 * unless `isolatedSets: true` is explicitly requested.
 */
export function resolveInstallSlugs(catalogMeta, profile, { isolatedSets = false } = {}) {
  const diskSet = new Set(catalogMeta.diskSlugs);
  if (profile === 'all') {
    const listed = [];
    const seen = new Set();
    for (const info of Object.values(catalogMeta.sets)) {
      for (const s of info?.skills ?? []) {
        if (diskSet.has(s) && !seen.has(s)) {
          seen.add(s);
          listed.push(s);
        }
      }
    }
    for (const s of catalogMeta.diskSlugs) {
      if (!seen.has(s)) {
        seen.add(s);
        listed.push(s);
      }
    }
    return listed.sort();
  }
  const requestedSets = profile === 'default'
    ? ['default']
    : String(profile)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  if (requestedSets.length === 0) throw new Error('Install profile must name at least one set');
  const effectiveSets = [];
  if (!isolatedSets && catalogMeta.sets.default && !requestedSets.includes('default')) {
    effectiveSets.push('default');
  }
  for (const name of requestedSets) {
    if (name === 'all') return resolveInstallSlugs(catalogMeta, 'all');
    if (!catalogMeta.sets[name]) throw new Error(`Unknown install set: ${name}`);
    if (!effectiveSets.includes(name)) effectiveSets.push(name);
  }
  const out = new Set();
  for (const name of effectiveSets) {
    const entry = catalogMeta.sets[name];
    for (const s of entry.skills ?? []) {
      if (diskSet.has(s)) out.add(s);
    }
  }
  if (!isolatedSets) {
    const queue = [...out];
    while (queue.length > 0) {
      const slug = queue.shift();
      const meta = catalogMeta.skills.get(slug);
      if (!meta?.composes?.length) continue;
      for (const dep of meta.composes) {
        if (dep?.mode !== 'required') continue;
        const bare = typeof dep.skill === 'string' && dep.skill.startsWith('gsk:') ? dep.skill.slice(4) : dep.skill;
        if (typeof bare === 'string' && diskSet.has(bare) && !out.has(bare)) {
          out.add(bare);
          queue.push(bare);
        }
      }
    }
  }
  return [...out].sort();
}

/**
 * Load 4-bucket trigger probes strictly from co-located routing-eval.jsonl (non-heldout)
 * and bench/rows/*.jsonl (dev-half ONLY). Never reads or emits heldout/test rows.
 */
export function loadTriggerMatrixProbes({
  catalogMeta,
  installedSlugs,
  benchRowsDir = path.join(REPO_ROOT, 'bench', 'rows'),
  benchRoutingDir = undefined,
  includeBenchRows = true,
  includeContextWrappers = true,
} = {}) {
  const resolvedBenchRoutingDir = benchRoutingDir !== undefined
    ? benchRoutingDir
    : (benchRowsDir ? path.join(path.dirname(benchRowsDir), 'routing') : null);
  const heldoutIntentHashes = collectHeldoutIntentHashes({
    catalogMeta,
    benchRowsDir,
    benchRoutingDir: resolvedBenchRoutingDir,
  });

  const installedSet = new Set(installedSlugs);
  const explicit = [];
  const implicit = [];
  const contextual = [];
  const negativeControl = [];

  const seenImplicit = new Set();
  const seenContextual = new Set();
  const seenNegative = new Set();
  let excludedHeldoutCount = 0;
  let excludedHeldoutIntentCollisions = 0;

  // Bucket 1: Explicit (direct skill selector + explicit workflow phrasing)
  for (const slug of installedSlugs) {
    const humanized = slug.replace(/-/g, ' ');
    explicit.push({
      id: `exp:sigil:${slug}`,
      bucket: 'explicit',
      subkind: 'direct_selector',
      intent: `Use $${slug} for this request.`,
      expected_skill: slug,
      accepted: [slug],
      should_trigger: true,
      source: 'generated:explicit',
    });
    explicit.push({
      id: `exp:workflow:${slug}`,
      bucket: 'explicit',
      subkind: 'workflow_phrase',
      intent: `Run the ${humanized} workflow on this task.`,
      expected_skill: slug,
      accepted: [slug],
      should_trigger: true,
      source: 'generated:explicit',
    });
  }

  // Co-located skills/*/routing-eval.jsonl (strictly skipping any heldout/test rows)
  const colocatedSlugs = [...installedSlugs].sort();
  for (const fileSlug of colocatedSlugs) {
    const meta = catalogMeta.skills.get(fileSlug);
    if (!meta) continue;
    const rePath = path.join(meta.skillDir, 'routing-eval.jsonl');
    if (!fs.existsSync(rePath)) continue;
    const parsed = parseJsonlLines(fs.readFileSync(rePath, 'utf8'), rePath);
    for (const { row, line } of parsed) {
      if (isHeldoutRow(row)) {
        excludedHeldoutCount++;
        continue;
      }
      if (typeof row.intent !== 'string' || !row.intent.trim()) continue;
      const intent = row.intent.trim();
      const normKey = normalizeIntentKey(intent);
      const fp = heldoutIntentFingerprint(intent);
      if (fp && heldoutIntentHashes.has(fp)) {
        excludedHeldoutIntentCollisions++;
        continue;
      }
      const expected = validateExpectedSkill(row, rePath, line);
      const ambiguous = Array.isArray(row.ambiguous_with)
        ? row.ambiguous_with.filter((s) => typeof s === 'string' && installedSet.has(s))
        : [];

      if (expected === null) {
        if (!seenNegative.has(normKey)) {
          seenNegative.add(normKey);
          negativeControl.push({
            id: row.id ?? `coloc:neg:${fileSlug}:${line}`,
            bucket: 'negative_control',
            subkind: 'colocated_null',
            intent,
            expected_skill: null,
            accepted: [],
            should_trigger: false,
            source: `skills/${fileSlug}/routing-eval.jsonl`,
          });
        }
        continue;
      }

      if (typeof expected !== 'string' || !installedSet.has(expected)) continue;

      const isDisambiguation = expected !== fileSlug || ambiguous.length > 0;
      const accepted = [expected, ...ambiguous.filter((s) => s !== expected)];
      if (isDisambiguation) {
        const key = `${expected}|${normKey}`;
        if (!seenContextual.has(key)) {
          seenContextual.add(key);
          contextual.push({
            id: row.id ?? `coloc:disambig:${fileSlug}:${line}`,
            bucket: 'contextual',
            subkind: 'neighbor_disambiguation',
            intent,
            expected_skill: expected,
            accepted,
            should_trigger: true,
            source: `skills/${fileSlug}/routing-eval.jsonl`,
            neighbor_origin: fileSlug,
          });
        }
      } else {
        const key = `${expected}|${normKey}`;
        if (!seenImplicit.has(key)) {
          seenImplicit.add(key);
          implicit.push({
            id: row.id ?? `coloc:pos:${fileSlug}:${line}`,
            bucket: 'implicit',
            subkind: 'colocated_positive',
            intent,
            expected_skill: expected,
            accepted,
            should_trigger: true,
            source: `skills/${fileSlug}/routing-eval.jsonl`,
          });
        }
      }
    }
  }

  // bench/rows/*.jsonl — STRICTLY half === 'dev' ONLY!
  if (includeBenchRows && benchRowsDir && fs.existsSync(benchRowsDir)) {
    const files = fs
      .readdirSync(benchRowsDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort();
    for (const file of files) {
      const fullPath = path.join(benchRowsDir, file);
      const parsed = parseJsonlLines(fs.readFileSync(fullPath, 'utf8'), fullPath);
      for (const { row, line } of parsed) {
        if (isHeldoutRow(row) || row.half !== 'dev') {
          if (isHeldoutRow(row)) excludedHeldoutCount++;
          continue;
        }
        if (typeof row.intent !== 'string' || !row.intent.trim()) continue;
        const intent = row.intent.trim();
        const normKey = normalizeIntentKey(intent);
        const fp = heldoutIntentFingerprint(intent);
        if (fp && heldoutIntentHashes.has(fp)) {
          excludedHeldoutIntentCollisions++;
          continue;
        }
        const expected = validateExpectedSkill(row, fullPath, line);
        const ambiguous = Array.isArray(row.ambiguous_with)
          ? row.ambiguous_with.filter((s) => typeof s === 'string' && installedSet.has(s))
          : [];

        if (expected === null) {
          if (!seenNegative.has(normKey)) {
            seenNegative.add(normKey);
            negativeControl.push({
              id: row.id ?? `bench:neg:${file}:${line}`,
              bucket: 'negative_control',
              subkind: 'bench_dev_null',
              intent,
              expected_skill: null,
              accepted: [],
              should_trigger: false,
              source: `bench/rows/${file}:dev`,
            });
          }
          continue;
        }

        if (typeof expected !== 'string' || !installedSet.has(expected)) continue;
        const accepted = [expected, ...ambiguous.filter((s) => s !== expected)];
        if (ambiguous.length > 0) {
          const key = `${expected}|${normKey}`;
          if (!seenContextual.has(key)) {
            seenContextual.add(key);
            contextual.push({
              id: row.id ?? `bench:disambig:${file}:${line}`,
              bucket: 'contextual',
              subkind: 'bench_dev_disambiguation',
              intent,
              expected_skill: expected,
              accepted,
              should_trigger: true,
              source: `bench/rows/${file}:dev`,
            });
          }
        } else {
          const key = `${expected}|${normKey}`;
          if (!seenImplicit.has(key)) {
            seenImplicit.add(key);
            implicit.push({
              id: row.id ?? `bench:pos:${file}:${line}`,
              bucket: 'implicit',
              subkind: 'bench_dev_positive',
              intent,
              expected_skill: expected,
              accepted,
              should_trigger: true,
              source: `bench/rows/${file}:dev`,
            });
          }
        }
      }
    }
  }

  // Bucket 3b: Multi-file / workspace-noise contextual wrappers (1 deterministic probe per skill with implicit coverage)
  if (includeContextWrappers) {
    const firstImplicitBySkill = new Map();
    for (const p of implicit) {
      if (!firstImplicitBySkill.has(p.expected_skill)) {
        firstImplicitBySkill.set(p.expected_skill, p);
      }
    }
    for (const slug of installedSlugs) {
      const baseProbe = firstImplicitBySkill.get(slug);
      if (!baseProbe) continue;
      const wrapperIdx = parseInt(sha8(slug), 16) % CONTEXT_WRAPPERS.length;
      const wrapped = CONTEXT_WRAPPERS[wrapperIdx](baseProbe.intent);
      const key = `${slug}|${normalizeIntentKey(wrapped)}`;
      if (!seenContextual.has(key)) {
        seenContextual.add(key);
        contextual.push({
          id: `ctx:wrap:${slug}:${wrapperIdx}`,
          bucket: 'contextual',
          subkind: 'workspace_noise_wrapper',
          intent: wrapped,
          expected_skill: slug,
          accepted: [slug],
          should_trigger: true,
          source: `wrapped:${baseProbe.source}`,
        });
      }
    }
  }

  return {
    probes: [...explicit, ...implicit, ...contextual, ...negativeControl],
    counts: {
      explicit: explicit.length,
      implicit: implicit.length,
      contextual: contextual.length,
      negative_control: negativeControl.length,
      total: explicit.length + implicit.length + contextual.length + negativeControl.length,
      excluded_heldout_rows: excludedHeldoutCount,
      excluded_heldout_intent_collisions: excludedHeldoutIntentCollisions,
    },
  };
}

function makeRuntime(tempHome) {
  const stateRoot = path.join(tempHome, '.gbrain');
  const claudeDir = path.join(tempHome, '.claude');
  const codexDir = path.join(tempHome, '.codex');
  return {
    hostId: 'gskills',
    hostVersion: '1.1.1',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    paths: {
      stateRoot,
      configFile: path.join(stateRoot, 'config.json'),
      claudeUserSettings: path.join(claudeDir, 'settings.json'),
      claudeManagedSettings: [],
      claudeUserSkillsDir: path.join(claudeDir, 'skills'),
      codexHooksFile: path.join(codexDir, 'hooks.json'),
      codexConfigFile: path.join(codexDir, 'config.toml'),
    },
  };
}

function parseReasonFields(reason) {
  const fields = { name: [], triggers: [], routing: [], description: [], body: [] };
  if (typeof reason !== 'string' || !reason) return fields;
  for (const part of reason.split(';')) {
    const m = /^\s*(name|triggers|routing|description|body):\s*(.+)$/.exec(part);
    if (!m) continue;
    const field = m[1];
    fields[field] = m[2]
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return fields;
}

/**
 * Classify whether a hit for a skill came from parent SKILL.md, child references/*.md,
 * both (hybrid), or is ambiguous from postings alone (never miscounting shared vocabulary
 * as reference contribution when parent and child candidates compete in rank.ts).
 */
export function classifyParentVsReferenceHit(ix, docById, suggestion) {
  if (!suggestion || !ix) return 'unknown';
  const doc = docById.get(suggestion.id);
  if (doc === undefined) return 'unknown';
  if (suggestion.match_strength === 'named') return 'parent';
  const refCount = ix.docRefCount[doc] ?? 0;
  if (refCount === 0) return 'parent';

  const phraseCount = ix.docPhraseCount[doc] ?? 0;
  // Matches HUB_PHRASE_BASE (16) and REF_CHILD_BASE (4) in packages/core/src/resolver/rank.ts.
  const isHub = phraseCount > 16 || refCount > 4;
  const fields = parseReasonFields(suggestion.reason);

  // Inspect per-phrase candidate coverage for triggers/routing (rank.ts picks one winning phrase u:
  // phraseRef[u] === 0 is a parent phrase; phraseRef[u] > 0 is a child reference phrase).
  const checkPhraseField = (terms, expectedKind) => {
    if (!terms.length) return { active: false, parentCoversAll: false, childCoversAll: false, anyRef: false };
    let parentCand = null;
    let childCand = null;
    let anyRef = false;
    let resolvedTerms = 0;
    for (const term of terms) {
      const ti = ix.termIndex(term);
      if (ti < 0) continue;
      resolvedTerms++;
      const pIds = ix.phrasePostings(ti);
      const pSet = new Set();
      const cSet = new Set();
      for (let i = 0; i < pIds.length; i++) {
        const u = pIds[i];
        if (ix.phraseDoc[u] !== doc) continue;
        if (ix.phraseKind && ix.phraseKind[u] !== expectedKind) continue;
        if (ix.phraseRef[u] === 0) pSet.add(u);
        else {
          cSet.add(u);
          anyRef = true;
        }
      }
      if (parentCand === null) parentCand = pSet;
      else parentCand = new Set([...parentCand].filter((u) => pSet.has(u)));
      if (childCand === null) childCand = cSet;
      else childCand = new Set([...childCand].filter((u) => cSet.has(u)));
    }
    if (resolvedTerms === 0) return { active: false, parentCoversAll: false, childCoversAll: false, anyRef: false };
    return {
      active: true,
      parentCoversAll: Boolean(parentCand && parentCand.size > 0),
      childCoversAll: Boolean(childCand && childCand.size > 0),
      anyRef,
    };
  };

  const trigInfo = checkPhraseField(fields.triggers, 0);
  const routeInfo = checkPhraseField(fields.routing, 1);

  let descBodyParentOnly = 0;
  let descBodyRefOnly = 0;
  let descBodyShared = 0;

  const inspectCoreVsRef = (fieldName, terms) => {
    const col = fieldName === 'description' ? 1 : 2;
    const rCol = fieldName === 'description' ? 0 : 1;
    for (const term of terms) {
      const ti = ix.termIndex(term);
      if (ti < 0) continue;
      let inParent = false;
      let inRef = false;

      const { docs, tfs } = ix.postings(ti);
      for (let i = 0; i < docs.length; i++) {
        if (docs[i] === doc && tfs[i * 3 + col] > 0) {
          inParent = true;
          break;
        }
      }
      const { refs, tfs: rtfs } = ix.refPostings(ti);
      for (let i = 0; i < refs.length; i++) {
        if (ix.refDoc[refs[i]] === doc && rtfs[i * 2 + rCol] > 0) {
          inRef = true;
          break;
        }
      }

      if (inRef && !inParent) descBodyRefOnly++;
      else if (inParent && !inRef) descBodyParentOnly++;
      else if (inParent && inRef) descBodyShared++;
    }
  };

  inspectCoreVsRef('description', fields.description);
  inspectCoreVsRef('body', fields.body);

  const hasNameHit = fields.name.length > 0;
  const anyPhraseActive = trigInfo.active || routeInfo.active;
  const phraseParentOnly =
    (trigInfo.active && trigInfo.parentCoversAll && !trigInfo.childCoversAll)
    || (routeInfo.active && routeInfo.parentCoversAll && !routeInfo.childCoversAll);
  const phraseChildOnly =
    (trigInfo.active && trigInfo.childCoversAll && !trigInfo.parentCoversAll)
    || (routeInfo.active && routeInfo.childCoversAll && !routeInfo.parentCoversAll);
  const anyRefSignal = descBodyRefOnly > 0 || descBodyShared > 0 || trigInfo.anyRef || routeInfo.anyRef;

  if (!anyRefSignal) return 'parent';

  // Winning parent phrase proves Candidate 1 won unless a ref-only description/body term appeared.
  if (phraseParentOnly && descBodyRefOnly === 0) return 'parent';

  // Ref-exclusive terms or a child-only winning phrase prove a child reference candidate won.
  if (descBodyRefOnly > 0 || phraseChildOnly) {
    if (hasNameHit || descBodyParentOnly > 0) return 'hybrid';
    if (!isHub && descBodyShared > 0) return 'hybrid';
    return 'reference';
  }

  // On a hub, child candidates use scoreStandalone (name + child only) and never emit parent desc/body terms.
  if (isHub && descBodyParentOnly > 0) return 'parent';

  // Non-hub parent-only desc/body with no shared desc/body and no child phrase coverage proves parent won.
  if (descBodyParentOnly > 0 && descBodyShared === 0 && !anyPhraseActive) return 'parent';

  // Every reported term exists in both parent and reference postings; winning scope is not provable from postings alone.
  return 'ambiguous';
}

function computeStaticTriggerOverlaps(catalogMeta, installedSlugs) {
  const tokenSets = [];
  const exactTriggers = new Map();

  for (const slug of installedSlugs) {
    const meta = catalogMeta.skills.get(slug);
    if (!meta) continue;
    const allTokens = new Set();
    const seenPhrases = new Set();
    const normalizedPhrases = [];
    for (const trig of meta.triggers) {
      const norm = normalizeIntentKey(trig);
      if (norm && !seenPhrases.has(norm)) {
        seenPhrases.add(norm);
        normalizedPhrases.push(norm);
        if (!exactTriggers.has(norm)) exactTriggers.set(norm, []);
        exactTriggers.get(norm).push(slug);
      }
      for (const tok of contentTokenSet(trig)) allTokens.add(tok);
    }
    tokenSets.push({ slug, tokens: allTokens, phrases: normalizedPhrases });
  }

  const pairs = [];
  const pairByKey = new Map();

  for (const [phrase, owners] of exactTriggers.entries()) {
    if (owners.length < 2) continue;
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        const a = owners[i];
        const b = owners[j];
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        let entry = pairByKey.get(key);
        if (!entry) {
          entry = {
            skill_a: a < b ? a : b,
            skill_b: a < b ? b : a,
            exact_shared_triggers: [],
            jaccard: 0,
            shared_tokens: [],
          };
          pairByKey.set(key, entry);
          pairs.push(entry);
        }
        entry.exact_shared_triggers.push(phrase);
      }
    }
  }

  for (let i = 0; i < tokenSets.length; i++) {
    const a = tokenSets[i];
    if (a.tokens.size === 0) continue;
    for (let j = i + 1; j < tokenSets.length; j++) {
      const b = tokenSets[j];
      if (b.tokens.size === 0) continue;
      const shared = [];
      for (const tok of a.tokens) {
        if (b.tokens.has(tok)) shared.push(tok);
      }
      if (shared.length === 0) continue;
      const union = a.tokens.size + b.tokens.size - shared.length;
      const jaccard = union > 0 ? shared.length / union : 0;
      const key = a.slug < b.slug ? `${a.slug}|${b.slug}` : `${b.slug}|${a.slug}`;
      const existing = pairByKey.get(key);
      if (existing) {
        existing.jaccard = round4(jaccard);
        existing.shared_tokens = shared.sort().slice(0, 10);
      } else if (jaccard >= STATIC_TRIGGER_OVERLAP_THRESHOLD) {
        const entry = {
          skill_a: a.slug < b.slug ? a.slug : b.slug,
          skill_b: a.slug < b.slug ? b.slug : a.slug,
          exact_shared_triggers: [],
          jaccard: round4(jaccard),
          shared_tokens: shared.sort().slice(0, 10),
        };
        pairByKey.set(key, entry);
        pairs.push(entry);
      }
    }
  }

  return pairs.sort(
    (a, b) =>
      b.exact_shared_triggers.length - a.exact_shared_triggers.length
      || b.jaccard - a.jaccard
      || a.skill_a.localeCompare(b.skill_a)
      || a.skill_b.localeCompare(b.skill_b),
  );
}

/** Compute static style and hygiene metrics across all installed skills. */
export function analyzeStyleHygiene(catalogMeta, installedSlugs) {
  const skillsForCompose = installedSlugs.map((slug) => {
    const m = catalogMeta.skills.get(slug);
    return { slug, path: m.path, text: m.text };
  });
  const composeValidation = validateComposeGraph(skillsForCompose, {
    aliasMode: 'error',
    sets: catalogMeta.sets,
  });

  const prefixDensities = [];
  const prefixCoverageRatios = [];
  let truncatedCount = 0;
  const lowDensitySkills = [];

  let singleLinePass = 0;
  const multilineDescriptionSkills = [];

  const closureHeadroom = [];
  const nearClosureCapSkills = [];
  const nearFileCapSkills = [];
  const perSkillHygiene = new Map();

  for (const slug of installedSlugs) {
    const m = catalogMeta.skills.get(slug);
    const rp = m.routingPrefix;
    prefixDensities.push(rp.unique_token_density);
    prefixCoverageRatios.push(rp.prefix_coverage_ratio);
    if (rp.truncated) truncatedCount++;
    if (rp.low_density) {
      lowDensitySkills.push({
        slug,
        set: m.set,
        origin: m.origin,
        unique_token_density: rp.unique_token_density,
        code_fence_share: rp.code_fence_share,
        body_bytes: rp.body_bytes,
      });
    }

    if (m.yamlDescription.ok) {
      singleLinePass++;
    } else {
      multilineDescriptionSkills.push({
        slug,
        set: m.set,
        origin: m.origin,
        style: m.yamlDescription.style,
      });
    }

    const fileCapHeadroomPct = round4((SKILL_FILE_CAP_BYTES - m.fileBytes) / SKILL_FILE_CAP_BYTES);
    if (fileCapHeadroomPct <= HEADROOM_WARNING_RATIO) {
      nearFileCapSkills.push({
        slug,
        set: m.set,
        file_bytes: m.fileBytes,
        cap_bytes: SKILL_FILE_CAP_BYTES,
        headroom_pct: fileCapHeadroomPct,
      });
    }

    let closureInfo = null;
    if (m.composes.length > 0 && composeValidation.graphs[slug]) {
      const g = composeValidation.graphs[slug];
      const budget = g.tokenBudget ?? COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT;
      const reqHeadroomTokens = budget - g.requiredClosureTokens;
      const reqHeadroomPct = round4(reqHeadroomTokens / budget);
      const totHeadroomTokens = budget - g.totalClosureTokens;
      const totHeadroomPct = round4(totHeadroomTokens / budget);
      const within10Pct = reqHeadroomPct <= HEADROOM_WARNING_RATIO;
      const totalWithin10Pct = totHeadroomPct <= HEADROOM_WARNING_RATIO;
      closureInfo = {
        slug,
        set: m.set,
        origin: m.origin,
        own_tokens: g.ownTokens,
        direct_deps: g.directCount,
        transitive_deps: g.descendants.length,
        required_closure_tokens: g.requiredClosureTokens,
        total_closure_tokens: g.totalClosureTokens,
        token_budget: budget,
        required_headroom_tokens: reqHeadroomTokens,
        required_headroom_pct: reqHeadroomPct,
        total_headroom_tokens: totHeadroomTokens,
        total_headroom_pct: totHeadroomPct,
        within_10pct_cap: within10Pct,
        total_within_10pct_cap: totalWithin10Pct,
      };
      closureHeadroom.push(closureInfo);
      if (within10Pct) nearClosureCapSkills.push(closureInfo);
    }

    perSkillHygiene.set(slug, {
      routing_prefix: rp,
      single_line_yaml_description: m.yamlDescription.ok,
      yaml_description_style: m.yamlDescription.style,
      file_bytes: m.fileBytes,
      closure: closureInfo,
    });
  }

  closureHeadroom.sort((a, b) => a.required_headroom_pct - b.required_headroom_pct || a.slug.localeCompare(b.slug));
  nearClosureCapSkills.sort((a, b) => a.required_headroom_pct - b.required_headroom_pct || a.slug.localeCompare(b.slug));
  lowDensitySkills.sort((a, b) => a.unique_token_density - b.unique_token_density || a.slug.localeCompare(b.slug));

  const staticOverlapPairs = computeStaticTriggerOverlaps(catalogMeta, installedSlugs);

  return {
    routing_prefix_4096: {
      cap_bytes: BODY_CAP_BYTES,
      truncated_skills_count: truncatedCount,
      truncated_skills_rate: installedSlugs.length ? round4(truncatedCount / installedSlugs.length) : 0,
      unique_token_density: summarizeNumbers(prefixDensities),
      prefix_coverage_ratio: summarizeNumbers(prefixCoverageRatios),
      low_density_count: lowDensitySkills.length,
      low_density_skills: lowDensitySkills,
    },
    single_line_yaml_description: {
      pass_count: singleLinePass,
      fail_count: multilineDescriptionSkills.length,
      pass_rate: installedSlugs.length ? round4(singleLinePass / installedSlugs.length) : 0,
      multiline_skills: multilineDescriptionSkills,
    },
    closure_token_headroom: {
      token_budget: DEFAULT_COMPOSE_LIMITS.tokenBudget,
      block_token_cap: BLOCK_TOKEN_CAP,
      composable_skills_count: closureHeadroom.length,
      within_10pct_cap_count: nearClosureCapSkills.length,
      within_10pct_cap_skills: nearClosureCapSkills,
      total_closure_within_10pct_count: closureHeadroom.filter((c) => c.total_within_10pct_cap).length,
      near_file_cap_skills: nearFileCapSkills,
      all_composable: closureHeadroom,
    },
    static_trigger_overlap_pairs: staticOverlapPairs,
    perSkillHygiene,
  };
}

function scoreRecords(records, shouldTrigger) {
  const n = records.length;
  if (n === 0) {
    return shouldTrigger
      ? {
          total: 0,
          triggered: 0,
          trigger_rate: 0,
          top1_strict_hits: 0,
          top1_strict_accuracy: 0,
          top1_accepted_hits: 0,
          top1_accepted_accuracy: 0,
          topk_strict_hits: 0,
          topk_strict_recall: 0,
          topk_accepted_hits: 0,
          topk_accepted_recall: 0,
          block_reasons: {},
        }
      : {
          total: 0,
          false_triggers: 0,
          false_trigger_rate: 0,
          true_negatives: 0,
          specificity: 0,
          block_reasons: {},
        };
  }

  const blockReasons = {};
  let triggered = 0;
  let top1Strict = 0;
  let top1Accepted = 0;
  let topkStrict = 0;
  let topkAccepted = 0;

  for (const r of records) {
    const br = r.block_reason ?? 'triggered';
    blockReasons[br] = (blockReasons[br] ?? 0) + 1;
    if (r.triggered) triggered++;
    if (shouldTrigger) {
      if (r.top1_strict) top1Strict++;
      if (r.top1_accepted) top1Accepted++;
      if (r.topk_strict) topkStrict++;
      if (r.topk_accepted) topkAccepted++;
    }
  }

  if (shouldTrigger) {
    return {
      total: n,
      triggered,
      trigger_rate: round4(triggered / n),
      top1_strict_hits: top1Strict,
      top1_strict_accuracy: round4(top1Strict / n),
      top1_accepted_hits: top1Accepted,
      top1_accepted_accuracy: round4(top1Accepted / n),
      topk_strict_hits: topkStrict,
      topk_strict_recall: round4(topkStrict / n),
      topk_accepted_hits: topkAccepted,
      topk_accepted_recall: round4(topkAccepted / n),
      block_reasons: blockReasons,
    };
  }

  return {
    total: n,
    false_triggers: triggered,
    false_trigger_rate: round4(triggered / n),
    true_negatives: n - triggered,
    specificity: round4((n - triggered) / n),
    block_reasons: blockReasons,
  };
}

/**
 * Evaluate counterfactual gating rules (length-normalized score + top-1/top-2 margin)
 * strictly on recorded dev/co-located resolver scores without modifying core code.
 */
export function evaluateCounterfactualGates(records, catalogSize = 174) {
  const denom = catalogSize > 0 ? Math.log(1 + (catalogSize - 0.5) / 1.5) : 1;
  const ratioOf = (score) => (denom > 0 ? score / denom : score);
  const marginOf = (r) => (r.top1_score > 0 && r.top2_score > 0 ? (r.top1_score - r.top2_score) / r.top1_score : 1);
  const lenNormRatio = (r, alpha) => ratioOf(r.top1_score) / (1 + alpha * Math.log(Math.max(1, r.query_tokens / 4)));

  const neg = records.filter((r) => r.bucket === 'negative_control');
  const imp = records.filter((r) => r.bucket === 'implicit');
  const ctx = records.filter((r) => r.bucket === 'contextual');
  const posImpCtx = [...imp, ...ctx];

  const negBaselineFp = neg.filter((r) => r.triggered).length;
  const impBaselineTop1 = imp.filter((r) => r.top1_strict).length;
  const impBaselineTopk = imp.filter((r) => r.topk_strict).length;
  const ctxBaselineTop1 = ctx.filter((r) => r.top1_strict).length;
  const ctxBaselineTopk = ctx.filter((r) => r.topk_strict).length;
  const posBaselineTop1 = impBaselineTop1 + ctxBaselineTop1;
  const posBaselineTopk = impBaselineTopk + ctxBaselineTopk;

  const evalGate = (name, description, blocksRecord) => {
    let negRemoved = 0;
    let negRemaining = 0;
    let impTop1Lost = 0;
    let impTopkLost = 0;
    let ctxTop1Lost = 0;
    let ctxTopkLost = 0;

    for (const r of neg) {
      if (!r.triggered) continue;
      if (blocksRecord(r)) negRemoved++;
      else negRemaining++;
    }
    for (const r of imp) {
      if (!r.triggered) continue;
      if (blocksRecord(r)) {
        if (r.top1_strict) impTop1Lost++;
        if (r.topk_strict) impTopkLost++;
      }
    }
    for (const r of ctx) {
      if (!r.triggered) continue;
      if (blocksRecord(r)) {
        if (r.top1_strict) ctxTop1Lost++;
        if (r.topk_strict) ctxTopkLost++;
      }
    }

    const posTop1Lost = impTop1Lost + ctxTop1Lost;
    const posTopkLost = impTopkLost + ctxTopkLost;
    return {
      name,
      description,
      neg_fp_before: negBaselineFp,
      neg_fp_removed: negRemoved,
      neg_fp_after: negRemaining,
      neg_fp_rate_before: neg.length ? round4(negBaselineFp / neg.length) : 0,
      neg_fp_rate_after: neg.length ? round4(negRemaining / neg.length) : 0,
      neg_fp_reduction_pct: negBaselineFp ? round4(negRemoved / negBaselineFp) : 0,
      implicit_top1_lost: impTop1Lost,
      implicit_topk_lost: impTopkLost,
      contextual_top1_lost: ctxTop1Lost,
      contextual_topk_lost: ctxTopkLost,
      pos_top1_before: posBaselineTop1,
      pos_top1_lost: posTop1Lost,
      pos_top1_after: posBaselineTop1 - posTop1Lost,
      pos_topk_before: posBaselineTopk,
      pos_topk_lost: posTopkLost,
      pos_topk_after: posBaselineTopk - posTopkLost,
    };
  };

  const candidates = [
    evalGate(
      'len_norm_ratio_a0.20_r0.70',
      'Require ratio / (1 + 0.20 * ln(max(1, query_tokens / 4))) >= 0.70 (non-explicit)',
      (r) => !r.top1_explicit && lenNormRatio(r, 0.2) < 0.7,
    ),
    evalGate(
      'len_norm_ratio_a0.25_r0.72',
      'Require ratio / (1 + 0.25 * ln(max(1, query_tokens / 4))) >= 0.72 (non-explicit)',
      (r) => !r.top1_explicit && lenNormRatio(r, 0.25) < 0.72,
    ),
    evalGate(
      'margin_10pct_below_r1.05',
      'When top1 ratio < 1.05 and >=2 suggestions exist, require (s1 - s2)/s1 >= 0.10 (non-explicit)',
      (r) => !r.top1_explicit && ratioOf(r.top1_score) < 1.05 && marginOf(r) < 0.1,
    ),
    evalGate(
      'margin_15pct_below_r1.15',
      'When top1 ratio < 1.15 and >=2 suggestions exist, require (s1 - s2)/s1 >= 0.15 (non-explicit)',
      (r) => !r.top1_explicit && ratioOf(r.top1_score) < 1.15 && marginOf(r) < 0.15,
    ),
    evalGate(
      'combined_len_norm_plus_margin_conservative',
      'len_norm(a=0.20, r>=0.70) OR near-floor margin (<0.10 when ratio < 1.05), non-explicit',
      (r) => !r.top1_explicit && (lenNormRatio(r, 0.2) < 0.7 || (ratioOf(r.top1_score) < 1.05 && marginOf(r) < 0.1)),
    ),
    evalGate(
      'combined_len_norm_plus_margin_balanced',
      'len_norm(a=0.25, r>=0.72) OR near-floor margin (<0.12 when ratio < 1.10), non-explicit',
      (r) => !r.top1_explicit && (lenNormRatio(r, 0.25) < 0.72 || (ratioOf(r.top1_score) < 1.1 && marginOf(r) < 0.12)),
    ),
    evalGate(
      'combined_len_norm_plus_margin_strict',
      'len_norm(a=0.30, r>=0.78) OR near-floor margin (<0.15 when ratio < 1.15), non-explicit',
      (r) => !r.top1_explicit && (lenNormRatio(r, 0.3) < 0.78 || (ratioOf(r.top1_score) < 1.15 && marginOf(r) < 0.15)),
    ),
    evalGate(
      'body_only_drop_plus_margin_10pct',
      'Drop body-only top-1 OR near-floor margin (<0.10 when ratio < 1.05), non-explicit',
      (r) => !r.top1_explicit && (r.top1_strength === 'body' || (ratioOf(r.top1_score) < 1.05 && marginOf(r) < 0.1)),
    ),
  ];

  return {
    catalog_size: catalogSize,
    max_idf: round4(denom),
    negative_control_total: neg.length,
    implicit_total: imp.length,
    contextual_total: ctx.length,
    positive_implicit_contextual_total: posImpCtx.length,
    baseline_neg_fp: negBaselineFp,
    candidates,
  };
}

/**
 * Run a full offline 4-bucket evaluation and 4-axis diagnostic scorecard for one install profile.
 */
export async function evaluateInstall({
  catalogMeta,
  profile = 'all',
  isolatedSets = false,
  benchRowsDir = path.join(REPO_ROOT, 'bench', 'rows'),
  benchRoutingDir = undefined,
  includeBenchRows = true,
  includeContextWrappers = true,
  harness = DEFAULT_HARNESS,
  topK = DEFAULT_TOP_K,
  topGate = DEFAULT_TOP_GATE,
  includeCounterfactual = false,
  includeFailureSamples = true,
} = {}) {
  const installedSlugs = resolveInstallSlugs(catalogMeta, profile, { isolatedSets });
  const { probes, counts: probeCounts } = loadTriggerMatrixProbes({
    catalogMeta,
    installedSlugs,
    benchRowsDir,
    benchRoutingDir,
    includeBenchRows,
    includeContextWrappers,
  });

  const styleHygiene = analyzeStyleHygiene(catalogMeta, installedSlugs);

  const useDirectDir =
    installedSlugs.length === catalogMeta.diskSlugs.length
    && installedSlugs.every((s, i) => s === catalogMeta.diskSlugs[i]);

  // Fixed short internal catalog name avoids @gskills/core's 64-char limit on multi-set profiles;
  // full profile name stays in report metadata.
  const catalogName = 'trigger-matrix';
  let tmpRoot = null;
  let handle = null;
  let ix = null;

  try {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-trigger-matrix-'));
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });

    // Build directly from catalogMeta.skillsDir for full installs, or via fromJson + dirs
    // (mergeSkillFolders) for subset installs so every indexed skill keeps its real on-disk
    // path and subset runs produce byte-identical catalog_hash / index_hash with zero symlinks.
    const buildInput = { catalog: catalogName, dirs: [catalogMeta.skillsDir], harness };
    if (!useDirectDir) {
      const subsetEntries = installedSlugs
        .map((slug) => catalogMeta.skills.get(slug))
        .filter((m) => m && m.modelInvocable !== false && m.eligible !== false)
        .map((m) => ({ id: m.name, name: m.name, description: '', path: m.absPath }));
      buildInput.fromJson = JSON.stringify(subsetEntries);
      buildInput.fromJsonStdin = true;
    }

    const runtime = makeRuntime(homeDir);
    const buildStart = performance.now();
    const receipt = await buildSkillIndex(buildInput, { runtime, offline: true });
    const indexBuildMs = round4(performance.now() - buildStart);

    const indexPath = path.join(runtime.paths.stateRoot, 'skill-index', catalogName, 'index.bin');
    ix = IndexReader.open(indexPath);
    const docById = new Map();
    for (let d = 0; d < ix.n; d++) {
      docById.set(ix.meta(d).id, d);
    }

    handle = openCatalog([catalogName], { runtime, offline: true });

    // Single warm-up resolve so index pages and V8 paths settle before timing probes.
    if (installedSlugs.length > 0) {
      await handle.resolve({
        message: `Use $${installedSlugs[0]} for warm-up.`,
        harness,
        top_k: topK,
        top_gate: topGate,
      });
    }

    const records = [];
    const latenciesAll = [];
    const latenciesByBucket = Object.fromEntries(BUCKETS.map((b) => [b, []]));
    const blockTokensAll = [];
    const blockTokensTriggered = [];
    const blockTokensByBucket = Object.fromEntries(BUCKETS.map((b) => [b, []]));
    const blockTokensTriggeredByBucket = Object.fromEntries(BUCKETS.map((b) => [b, []]));

    const hitSourceAll = { parent: 0, reference: 0, hybrid: 0, ambiguous: 0, unknown: 0 };
    const hitSourceRefSkills = { parent: 0, reference: 0, hybrid: 0, ambiguous: 0, unknown: 0 };
    const refHitsBySkill = new Map();

    let composeTriggeredTurns = 0;
    let composeActivatedTurns = 0;
    const composeBySkill = new Map();
    const composeDiagnosticCounts = {};

    const hardeningObservedBySkill = new Map();

    const cannibalizationCounts = new Map();
    const fpBySkill = new Map();
    const perSkillRecords = new Map(installedSlugs.map((s) => [s, []]));

    for (const probe of probes) {
      const t0 = performance.now();
      const res = await handle.resolve({
        message: probe.intent,
        harness,
        top_k: topK,
        top_gate: topGate,
      });
      const elapsedMs = performance.now() - t0;
      const out = res.output;
      const suggestions = out.suggestions ?? [];
      const primarySuggestions = suggestions.filter((s) => s.match_strength !== 'composed');
      const top1 = primarySuggestions[0] ?? suggestions[0] ?? null;
      const top2 = primarySuggestions[1] ?? suggestions[1] ?? null;
      const triggered = suggestions.length > 0;
      const primaryIds = primarySuggestions.map((s) => s.id);
      const allIds = suggestions.map((s) => s.id);
      const acceptedSet = new Set(probe.accepted ?? []);

      const top1Strict = probe.should_trigger && top1?.id === probe.expected_skill;
      const top1Accepted = probe.should_trigger && Boolean(top1 && acceptedSet.has(top1.id));
      const topkStrict = probe.should_trigger && primaryIds.includes(probe.expected_skill);
      const topkAccepted = probe.should_trigger && primaryIds.some((id) => acceptedSet.has(id));

      latenciesAll.push(elapsedMs);
      latenciesByBucket[probe.bucket].push(elapsedMs);
      blockTokensAll.push(out.block_tokens ?? 0);
      blockTokensByBucket[probe.bucket].push(out.block_tokens ?? 0);
      if (triggered) {
        blockTokensTriggered.push(out.block_tokens ?? 0);
        blockTokensTriggeredByBucket[probe.bucket].push(out.block_tokens ?? 0);
      }

      let hitSource = null;
      if (probe.should_trigger) {
        const expectedHit = primarySuggestions.find((s) => s.id === probe.expected_skill);
        if (expectedHit) {
          hitSource = classifyParentVsReferenceHit(ix, docById, expectedHit);
          hitSourceAll[hitSource] = (hitSourceAll[hitSource] ?? 0) + 1;
          const skillMeta = catalogMeta.skills.get(probe.expected_skill);
          if (skillMeta?.refFiles.length) {
            hitSourceRefSkills[hitSource] = (hitSourceRefSkills[hitSource] ?? 0) + 1;
            const cur = refHitsBySkill.get(probe.expected_skill) ?? { parent: 0, reference: 0, hybrid: 0, ambiguous: 0, unknown: 0 };
            cur[hitSource] = (cur[hitSource] ?? 0) + 1;
            refHitsBySkill.set(probe.expected_skill, cur);
          }
        }
      }

      if (probe.should_trigger && topkStrict) {
        const expectedMeta = catalogMeta.skills.get(probe.expected_skill);
        if (expectedMeta?.composes.length) {
          composeTriggeredTurns++;
          const group = out.compose?.groups?.find((g) => g.primary === probe.expected_skill) ?? null;
          const composedChildren = suggestions.filter(
            (s) => s.match_strength === 'composed' || (Array.isArray(s.composed_for) && s.composed_for.includes(probe.expected_skill)),
          );
          const activated = Boolean(
            group && (group.status === 'runnable' || group.status === 'optional_omitted')
            && (group.required_children.length === 0 || composedChildren.length > 0),
          );
          if (activated) composeActivatedTurns++;
          const cs = composeBySkill.get(probe.expected_skill) ?? { triggered: 0, activated: 0, statuses: {} };
          cs.triggered++;
          if (activated) cs.activated++;
          const stKey = group?.status ?? 'missing_group';
          cs.statuses[stKey] = (cs.statuses[stKey] ?? 0) + 1;
          for (const diag of out.compose?.diagnostics ?? []) {
            if (diag.parent === probe.expected_skill || !diag.parent) {
              composeDiagnosticCounts[diag.code] = (composeDiagnosticCounts[diag.code] ?? 0) + 1;
            }
          }
          composeBySkill.set(probe.expected_skill, cs);
        }
      }

      if (probe.subkind === 'direct_selector' && probe.expected_skill) {
        const expectedMeta = catalogMeta.skills.get(probe.expected_skill);
        if (expectedMeta?.hardeningDocs.length) {
          const blockText = out.block ?? '';
          const missing = expectedMeta.hardeningDocs.filter((docName) => !blockText.includes(docName));
          hardeningObservedBySkill.set(probe.expected_skill, {
            slug: probe.expected_skill,
            set: expectedMeta.set,
            origin: expectedMeta.origin,
            declared_docs: expectedMeta.hardeningDocs,
            missing_in_block: missing,
            surfaced: missing.length === 0,
            block_triggered: triggered,
          });
        }
      }

      if ((probe.bucket === 'implicit' || probe.bucket === 'contextual') && !top1Accepted && top1) {
        const pairKey = `${probe.expected_skill}->${top1.id}`;
        const cur = cannibalizationCounts.get(pairKey) ?? {
          expected_skill: probe.expected_skill,
          winner_skill: top1.id,
          count: 0,
          buckets: { implicit: 0, contextual: 0 },
          sample_intents: [],
        };
        cur.count++;
        cur.buckets[probe.bucket] = (cur.buckets[probe.bucket] ?? 0) + 1;
        if (cur.sample_intents.length < 2) cur.sample_intents.push(probe.intent.slice(0, 160));
        cannibalizationCounts.set(pairKey, cur);
      }

      if (probe.bucket === 'negative_control' && triggered && top1) {
        const cur = fpBySkill.get(top1.id) ?? {
          skill: top1.id,
          set: catalogMeta.skills.get(top1.id)?.set ?? 'unknown',
          origin: catalogMeta.skills.get(top1.id)?.origin ?? 'unknown',
          top1_fp_count: 0,
          any_topk_fp_count: 0,
          sample_prompts: [],
        };
        cur.top1_fp_count++;
        if (cur.sample_prompts.length < 3) {
          cur.sample_prompts.push({
            id: probe.id,
            intent: probe.intent.slice(0, 180),
            score: top1.score,
            match_strength: top1.match_strength,
            reason: top1.reason,
          });
        }
        fpBySkill.set(top1.id, cur);

        for (const s of primarySuggestions) {
          const entry = fpBySkill.get(s.id) ?? {
            skill: s.id,
            set: catalogMeta.skills.get(s.id)?.set ?? 'unknown',
            origin: catalogMeta.skills.get(s.id)?.origin ?? 'unknown',
            top1_fp_count: 0,
            any_topk_fp_count: 0,
            sample_prompts: [],
          };
          entry.any_topk_fp_count++;
          fpBySkill.set(s.id, entry);
        }
      }

      const rec = {
        id: probe.id,
        bucket: probe.bucket,
        subkind: probe.subkind,
        source: probe.source,
        intent: probe.intent,
        query_tokens: tokenizeContent(probe.intent).length,
        expected_skill: probe.expected_skill,
        accepted: probe.accepted,
        should_trigger: probe.should_trigger,
        triggered,
        block_reason: out.block_reason ?? null,
        block_tokens: out.block_tokens ?? 0,
        timing_ms: round4(elapsedMs),
        top1_id: top1?.id ?? null,
        top1_score: top1?.score ?? 0,
        top1_strength: top1?.match_strength ?? null,
        top1_explicit: top1?.match_strength === 'named',
        top1_reason: top1?.reason ?? '',
        top2_id: top2?.id ?? null,
        top2_score: top2?.score ?? 0,
        primary_ids: primaryIds,
        all_ids: allIds,
        top1_strict: top1Strict,
        top1_accepted: top1Accepted,
        topk_strict: topkStrict,
        topk_accepted: topkAccepted,
        hit_source: hitSource,
      };
      records.push(rec);
      if (probe.expected_skill && perSkillRecords.has(probe.expected_skill)) {
        perSkillRecords.get(probe.expected_skill).push(rec);
      }
    }

    const byBucket = {};
    for (const bucket of BUCKETS) {
      const bRecs = records.filter((r) => r.bucket === bucket);
      const shouldTrigger = BUCKET_SHOULD_TRIGGER[bucket];
      const subkinds = [...new Set(bRecs.map((r) => r.subkind))].sort();
      const bySubkind = {};
      for (const sk of subkinds) {
        bySubkind[sk] = scoreRecords(bRecs.filter((r) => r.subkind === sk), shouldTrigger);
      }
      byBucket[bucket] = {
        should_trigger: shouldTrigger,
        outcome: scoreRecords(bRecs, shouldTrigger),
        by_subkind: bySubkind,
        efficiency: {
          latency_ms: summarizeNumbers(latenciesByBucket[bucket]),
          block_tokens_all: summarizeNumbers(blockTokensByBucket[bucket]),
          block_tokens_triggered: summarizeNumbers(blockTokensTriggeredByBucket[bucket]),
        },
      };
    }

    const perSkill = [];
    const zeroActivationNonExplicit = [];
    const zeroActivationAll = [];

    for (const slug of installedSlugs) {
      const meta = catalogMeta.skills.get(slug);
      const sRecs = perSkillRecords.get(slug) ?? [];
      const expRecs = sRecs.filter((r) => r.bucket === 'explicit');
      const impRecs = sRecs.filter((r) => r.bucket === 'implicit');
      const ctxRecs = sRecs.filter((r) => r.bucket === 'contextual');
      const nonExpRecs = [...impRecs, ...ctxRecs];
      const fpInfo = fpBySkill.get(slug);
      const hy = styleHygiene.perSkillHygiene.get(slug);
      const cInfo = composeBySkill.get(slug) ?? null;
      const rInfo = refHitsBySkill.get(slug) ?? null;
      const hInfo = hardeningObservedBySkill.get(slug) ?? null;

      const expScore = scoreRecords(expRecs, true);
      const impScore = scoreRecords(impRecs, true);
      const ctxScore = scoreRecords(ctxRecs, true);
      const nonExpTopkHits = nonExpRecs.filter((r) => r.topk_strict).length;
      const allTopkHits = sRecs.filter((r) => r.topk_strict).length;

      const zeroNonExp = nonExpRecs.length > 0 && nonExpTopkHits === 0;
      const zeroAll = sRecs.length > 0 && allTopkHits === 0;
      if (zeroNonExp) zeroActivationNonExplicit.push(slug);
      if (zeroAll) zeroActivationAll.push(slug);

      let topCannibalizer = null;
      for (const entry of cannibalizationCounts.values()) {
        if (entry.expected_skill !== slug) continue;
        if (!topCannibalizer || entry.count > topCannibalizer.count) {
          topCannibalizer = { winner_skill: entry.winner_skill, count: entry.count };
        }
      }

      perSkill.push({
        slug,
        set: meta.set,
        origin: meta.origin,
        indexed: docById.has(slug),
        outcome: {
          explicit_top1: expScore.top1_strict_accuracy,
          explicit_topk: expScore.topk_strict_recall,
          explicit_n: expScore.total,
          implicit_top1: impScore.top1_strict_accuracy,
          implicit_topk: impScore.topk_strict_recall,
          implicit_n: impScore.total,
          contextual_top1: ctxScore.top1_strict_accuracy,
          contextual_topk: ctxScore.topk_strict_recall,
          contextual_n: ctxScore.total,
          non_explicit_zero_activation: zeroNonExp,
          negative_control_top1_fp: fpInfo?.top1_fp_count ?? 0,
          negative_control_topk_fp: fpInfo?.any_topk_fp_count ?? 0,
          top_cannibalizer: topCannibalizer,
        },
        process: {
          has_references: meta.refFiles.length > 0,
          reference_files_count: meta.refFiles.length,
          hit_sources: rInfo,
          has_composes: meta.composes.length > 0,
          compose_activation: cInfo
            ? {
                triggered: cInfo.triggered,
                activated: cInfo.activated,
                rate: cInfo.triggered ? round4(cInfo.activated / cInfo.triggered) : 0,
                statuses: cInfo.statuses,
              }
            : null,
          hardening_docs_declared: meta.hardeningDocs,
          hardening_docs_gap: hInfo ? !hInfo.surfaced : false,
          has_undeclared_hardening_md: meta.hasHardeningFile && meta.hardeningDocs.length === 0,
        },
        style_hygiene: {
          body_bytes: hy.routing_prefix.body_bytes,
          prefix_truncated: hy.routing_prefix.truncated,
          prefix_unique_token_density: hy.routing_prefix.unique_token_density,
          prefix_code_fence_share: hy.routing_prefix.code_fence_share,
          single_line_yaml_description: hy.single_line_yaml_description,
          yaml_description_style: hy.yaml_description_style,
          closure_required_tokens: hy.closure?.required_closure_tokens ?? null,
          closure_headroom_pct: hy.closure?.required_headroom_pct ?? null,
          closure_within_10pct_cap: hy.closure?.within_10pct_cap ?? false,
        },
      });
    }

    const setNames = [...new Set(installedSlugs.map((s) => catalogMeta.skills.get(s).set))].sort();
    const bySet = {};
    for (const setName of setNames) {
      const setSkills = installedSlugs.filter((s) => catalogMeta.skills.get(s).set === setName);
      const setSkillSet = new Set(setSkills);
      const setPosRecs = records.filter((r) => r.should_trigger && setSkillSet.has(r.expected_skill));
      const setImpRecs = setPosRecs.filter((r) => r.bucket === 'implicit');
      const setCtxRecs = setPosRecs.filter((r) => r.bucket === 'contextual');
      const setExpRecs = setPosRecs.filter((r) => r.bucket === 'explicit');
      const setFpTop1 = setSkills.reduce((sum, s) => sum + (fpBySkill.get(s)?.top1_fp_count ?? 0), 0);
      const setZeroNonExp = setSkills.filter((s) => zeroActivationNonExplicit.includes(s));
      const setMultiline = setSkills.filter((s) => !styleHygiene.perSkillHygiene.get(s).single_line_yaml_description).length;
      const setHardeningGaps = setSkills.filter((s) => {
        const h = hardeningObservedBySkill.get(s);
        return h && !h.surfaced;
      }).length;

      bySet[setName] = {
        skills_count: setSkills.length,
        outcome: {
          explicit: scoreRecords(setExpRecs, true),
          implicit: scoreRecords(setImpRecs, true),
          contextual: scoreRecords(setCtxRecs, true),
          negative_control_top1_fp_count: setFpTop1,
          zero_activation_non_explicit_count: setZeroNonExp.length,
          zero_activation_non_explicit_skills: setZeroNonExp,
        },
        process: {
          hardening_docs_gap_count: setHardeningGaps,
        },
        style_hygiene: {
          multiline_description_count: setMultiline,
        },
      };
    }

    const posRecords = records.filter((r) => r.should_trigger);
    const nonExpPosRecords = records.filter((r) => r.bucket === 'implicit' || r.bucket === 'contextual');
    const negRecords = records.filter((r) => !r.should_trigger);

    const refTotalHits = hitSourceRefSkills.parent + hitSourceRefSkills.reference + hitSourceRefSkills.hybrid + hitSourceRefSkills.ambiguous;
    const allClassifiedHits = hitSourceAll.parent + hitSourceAll.reference + hitSourceAll.hybrid + hitSourceAll.ambiguous;

    const hardeningGapSkills = [...hardeningObservedBySkill.values()].filter((h) => !h.surfaced);
    const undeclaredHardeningMdSkills = installedSlugs
      .filter((s) => {
        const m = catalogMeta.skills.get(s);
        return m.hasHardeningFile && m.hardeningDocs.length === 0;
      })
      .map((s) => ({ slug: s, set: catalogMeta.skills.get(s).set, origin: catalogMeta.skills.get(s).origin }));

    const cannibalizationPairs = [...cannibalizationCounts.values()].sort(
      (a, b) => b.count - a.count || a.expected_skill.localeCompare(b.expected_skill) || a.winner_skill.localeCompare(b.winner_skill),
    );

    const topFpSkills = [...fpBySkill.values()]
      .filter((x) => x.top1_fp_count > 0 || x.any_topk_fp_count > 0)
      .sort((a, b) => b.top1_fp_count - a.top1_fp_count || b.any_topk_fp_count - a.any_topk_fp_count || a.skill.localeCompare(b.skill));

    const failingImplicitSamples = includeFailureSamples
      ? records
          .filter((r) => (r.bucket === 'implicit' || r.bucket === 'contextual') && !r.topk_strict)
          .map((r) => ({
            id: r.id,
            bucket: r.bucket,
            subkind: r.subkind,
            source: r.source,
            expected_skill: r.expected_skill,
            origin: catalogMeta.skills.get(r.expected_skill)?.origin ?? 'unknown',
            block_reason: r.block_reason,
            top1_id: r.top1_id,
            top1_score: r.top1_score,
            intent: r.intent,
          }))
      : [];

    return {
      profile,
      isolated_sets: Boolean(isolatedSets),
      harness,
      ranker: {
        id: RANKER_ID,
        version: RANKER_VERSION,
        variant: receipt.ranker.variant,
        top_k: topK,
        top_gate: topGate,
      },
      catalog: {
        installed_skills: installedSlugs.length,
        indexed_skills: receipt.catalog.skill_count,
        skipped_skills: receipt.catalog.skipped,
        catalog_hash: receipt.catalog.catalog_hash,
        index_hash: receipt.index.index_hash,
        sets_count: setNames.length,
      },
      probe_counts: probeCounts,
      scorecard: {
        outcome: {
          all_positive: scoreRecords(posRecords, true),
          non_explicit_positive: scoreRecords(nonExpPosRecords, true),
          negative_control: scoreRecords(negRecords, false),
          zero_activation_non_explicit_count: zeroActivationNonExplicit.length,
          zero_activation_non_explicit_skills: zeroActivationNonExplicit,
          zero_activation_all_count: zeroActivationAll.length,
          zero_activation_all_skills: zeroActivationAll,
          top_false_trigger_skills: topFpSkills.slice(0, 25),
        },
        process: {
          parent_vs_reference_hit_share: {
            all_hits: {
              ...hitSourceAll,
              total: allClassifiedHits,
              parent_share: allClassifiedHits ? round4(hitSourceAll.parent / allClassifiedHits) : null,
              reference_share: allClassifiedHits ? round4(hitSourceAll.reference / allClassifiedHits) : null,
              hybrid_share: allClassifiedHits ? round4(hitSourceAll.hybrid / allClassifiedHits) : null,
              ambiguous_share: allClassifiedHits ? round4(hitSourceAll.ambiguous / allClassifiedHits) : null,
            },
            skills_with_references: {
              ...hitSourceRefSkills,
              total: refTotalHits,
              parent_share: refTotalHits ? round4(hitSourceRefSkills.parent / refTotalHits) : null,
              reference_share: refTotalHits ? round4(hitSourceRefSkills.reference / refTotalHits) : null,
              hybrid_share: refTotalHits ? round4(hitSourceRefSkills.hybrid / refTotalHits) : null,
              ambiguous_share: refTotalHits ? round4(hitSourceRefSkills.ambiguous / refTotalHits) : null,
              by_skill: Object.fromEntries([...refHitsBySkill.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
            },
          },
          compose_closure: {
            composable_skills_installed: styleHygiene.closure_token_headroom.composable_skills_count,
            triggered_turns: composeTriggeredTurns,
            activated_turns: composeActivatedTurns,
            activation_rate: composeTriggeredTurns > 0 ? round4(composeActivatedTurns / composeTriggeredTurns) : null,
            diagnostics: composeDiagnosticCounts,
            by_skill: Object.fromEntries([...composeBySkill.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
          },
          hardening_docs_visibility: {
            declared_skills_count: hardeningObservedBySkill.size,
            visibility_gap_count: hardeningGapSkills.length,
            visibility_gap_skills: hardeningGapSkills,
            undeclared_hardening_md_count: undeclaredHardeningMdSkills.length,
            undeclared_hardening_md_skills: undeclaredHardeningMdSkills,
            resolver_renders_hardening_docs: hardeningObservedBySkill.size > 0 ? [...hardeningObservedBySkill.values()].some((h) => h.surfaced) : false,
          },
        },
        style_hygiene: {
          routing_prefix_4096: styleHygiene.routing_prefix_4096,
          single_line_yaml_description: styleHygiene.single_line_yaml_description,
          closure_token_headroom: styleHygiene.closure_token_headroom,
          static_trigger_overlap_pairs_count: styleHygiene.static_trigger_overlap_pairs.length,
          static_trigger_overlap_pairs: styleHygiene.static_trigger_overlap_pairs.slice(0, 30),
          runtime_cannibalization_pairs_count: cannibalizationPairs.length,
          runtime_cannibalization_pairs: cannibalizationPairs.slice(0, 30),
        },
        efficiency: {
          index_build_ms: indexBuildMs,
          latency_ms: summarizeNumbers(latenciesAll),
          block_tokens_all: summarizeNumbers(blockTokensAll),
          block_tokens_triggered: summarizeNumbers(blockTokensTriggered),
        },
      },
      by_bucket: byBucket,
      by_set: bySet,
      per_skill: perSkill,
      ...(includeCounterfactual ? { counterfactual_gates: evaluateCounterfactualGates(records, receipt.catalog.skill_count) } : {}),
      ...(includeFailureSamples ? { failing_positive_samples: failingImplicitSamples } : {}),
    };
  } finally {
    if (handle) handle.close();
    if (ix) ix.close();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function pct(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return 'N/A';
  return `${round2(x * 100)}%`;
}

/** Render one or more install evaluations as a concise, scannable Markdown scorecard. */
export function renderMarkdownReport(report) {
  const lines = [];
  lines.push('# 4-Bucket Skill-Trigger Matrix Diagnostic Scorecard');
  lines.push('');
  lines.push(`- **Generated (UTC):** ${report.generated_at}`);
  lines.push(`- **Ranker:** \`${report.ranker_id}@v${report.ranker_version}\` (offline, $0 API)`);
  lines.push(`- **Installs evaluated:** ${report.installs.map((i) => `${i.profile} (${i.catalog.installed_skills} skills)`).join(', ')}`);
  lines.push('');

  for (const inst of report.installs) {
    const sc = inst.scorecard;
    const setWord = inst.catalog.sets_count === 1 ? 'set' : 'sets';
    lines.push(`## Install Profile: \`${inst.profile}\` (${inst.catalog.installed_skills} skills, ${inst.catalog.sets_count} ${setWord})`);
    lines.push('');
    lines.push(`- **Probes:** ${inst.probe_counts.total} total (${inst.probe_counts.explicit} explicit, ${inst.probe_counts.implicit} implicit, ${inst.probe_counts.contextual} contextual, ${inst.probe_counts.negative_control} negative_control; ${inst.probe_counts.excluded_heldout_rows} held-out rows excluded, ${inst.probe_counts.excluded_heldout_intent_collisions ?? 0} cross-source held-out intent collisions dropped)`);
    lines.push('- **Bucket note:** `ambiguous_with` filters to neighbors present in the evaluated install, so a co-located row can classify as `implicit` in a subset install and `contextual` when its neighbor is also installed.');
    lines.push(`- **Index:** build ${sc.efficiency.index_build_ms} ms, variant \`${inst.ranker.variant}\`, \`top_k=${inst.ranker.top_k}\`, \`top_gate=${inst.ranker.top_gate}\`, skipped=${inst.catalog.skipped_skills.length}`);
    lines.push('');

    lines.push('### Axis 1: Outcome (Per Bucket)');
    lines.push('');
    lines.push('| Bucket | Target | Probes | Trigger Rate | Top-1 Strict | Top-1 Accepted | Top-k Strict | Neg-Control FP | Mean Tokens (Trig) | p50 / p95 / p99 ms |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const bucket of BUCKETS) {
      const b = inst.by_bucket[bucket];
      const o = b.outcome;
      const e = b.efficiency;
      const lat = `${e.latency_ms.p50} / ${e.latency_ms.p95} / ${e.latency_ms.p99}`;
      if (b.should_trigger) {
        lines.push(`| ${bucket} | trigger | ${o.total} | ${pct(o.trigger_rate)} | ${pct(o.top1_strict_accuracy)} (${o.top1_strict_hits}/${o.total}) | ${pct(o.top1_accepted_accuracy)} | ${pct(o.topk_strict_recall)} (${o.topk_strict_hits}/${o.total}) | — | ${e.block_tokens_triggered.mean} | ${lat} |`);
      } else {
        lines.push(`| ${bucket} | no-trigger | ${o.total} | ${pct(o.false_trigger_rate)} | — | — | — | ${pct(o.false_trigger_rate)} (${o.false_triggers}/${o.total}) | ${e.block_tokens_triggered.mean} | ${lat} |`);
      }
    }
    lines.push('');
    lines.push(`- **0%-activation skills (non-explicit):** ${sc.outcome.zero_activation_non_explicit_count}${sc.outcome.zero_activation_non_explicit_count ? ` (${sc.outcome.zero_activation_non_explicit_skills.join(', ')})` : ''}`);
    lines.push(`- **0%-activation skills (all buckets):** ${sc.outcome.zero_activation_all_count}${sc.outcome.zero_activation_all_count ? ` (${sc.outcome.zero_activation_all_skills.join(', ')})` : ''}`);
    lines.push('');

    lines.push('### Axis 2: Process');
    lines.push('');
    const pvrAll = sc.process.parent_vs_reference_hit_share.all_hits;
    const pvrRef = sc.process.parent_vs_reference_hit_share.skills_with_references;
    const cc = sc.process.compose_closure;
    const hd = sc.process.hardening_docs_visibility;
    lines.push(`- **Parent vs \`references/*.md\` hit share (all matched hits, n=${pvrAll.total}):** parent ${pct(pvrAll.parent_share)}, reference ${pct(pvrAll.reference_share)}, hybrid ${pct(pvrAll.hybrid_share)}, ambiguous ${pct(pvrAll.ambiguous_share)}`);
    lines.push(`- **Parent vs \`references/*.md\` hit share (skills with references, n=${pvrRef.total}):** parent ${pct(pvrRef.parent_share)}, reference ${pct(pvrRef.reference_share)}, hybrid ${pct(pvrRef.hybrid_share)}, ambiguous ${pct(pvrRef.ambiguous_share)}`);
    const compSkillWord = cc.composable_skills_installed === 1 ? 'composable skill' : 'composable skills';
    lines.push(`- **Compose-closure activation rate:** ${pct(cc.activation_rate)} (${cc.activated_turns}/${cc.triggered_turns} triggered turns across ${cc.composable_skills_installed} ${compSkillWord})`);
    lines.push(`- **\`hardening_docs\` visibility (${hd.resolver_renders_hardening_docs ? 'resolver renders declared docs' : 'resolver does not render declared docs'}):** ${hd.visibility_gap_count}/${hd.declared_skills_count} declared skills unsurfaced in resolver block${hd.visibility_gap_skills.length ? ` (${hd.visibility_gap_skills.map((h) => `${h.slug}: [${h.missing_in_block.join(', ')}]`).join('; ')})` : ''}; plus ${hd.undeclared_hardening_md_count} skills with companion \`hardening.md\` on disk lacking \`hardening_docs:\` frontmatter`);
    lines.push('');

    lines.push('### Axis 3: Style / Hygiene');
    lines.push('');
    const rp = sc.style_hygiene.routing_prefix_4096;
    const yd = sc.style_hygiene.single_line_yaml_description;
    const ch = sc.style_hygiene.closure_token_headroom;
    lines.push(`- **\`[0, 4096)\` routing-prefix density:** mean ${rp.unique_token_density.mean} (p50 ${rp.unique_token_density.p50}), truncated bodies ${rp.truncated_skills_count}/${inst.catalog.installed_skills} (${pct(rp.truncated_skills_rate)}), low-density flagged ${rp.low_density_count}`);
    lines.push(`- **Single-line YAML description check:** ${yd.pass_count}/${inst.catalog.installed_skills} single-line (${pct(yd.pass_rate)}), ${yd.fail_count} multiline block/wrapped descriptions`);
    lines.push(`- **Closure token headroom (cap ${ch.token_budget} tokens):** ${ch.within_10pct_cap_count}/${ch.composable_skills_count} composable skills within 10% of required-closure cap (${ch.total_closure_within_10pct_count} within 10% on total closure)`);
    lines.push(`- **Trigger overlap / cannibalization:** ${sc.style_hygiene.static_trigger_overlap_pairs_count} static trigger-overlap pairs, ${sc.style_hygiene.runtime_cannibalization_pairs_count} empirical runtime cannibalization pairs`);
    lines.push('');

    lines.push('### Axis 4: Efficiency');
    lines.push('');
    lines.push(`- **Resolver latency (warm, ms):** p50=${sc.efficiency.latency_ms.p50}, p95=${sc.efficiency.latency_ms.p95}, p99=${sc.efficiency.latency_ms.p99}, mean=${sc.efficiency.latency_ms.mean}, max=${sc.efficiency.latency_ms.max}`);
    lines.push(`- **Emitted block tokens:** mean(all)=${sc.efficiency.block_tokens_all.mean}, mean(triggered)=${sc.efficiency.block_tokens_triggered.mean}, p95(triggered)=${sc.efficiency.block_tokens_triggered.p95}, max=${sc.efficiency.block_tokens_triggered.max}`);
    lines.push('');

    lines.push('### Per-Set Summary');
    lines.push('');
    lines.push('| Set | Skills | Explicit Top-1 | Implicit Top-1 / Top-k | Contextual Top-1 / Top-k | Neg-Control Top-1 FPs | 0%-Act (Non-Exp) | Multiline Desc |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const [setName, s] of Object.entries(inst.by_set)) {
      const imp = s.outcome.implicit;
      const ctx = s.outcome.contextual;
      const exp = s.outcome.explicit;
      lines.push(`| ${setName} | ${s.skills_count} | ${pct(exp.top1_strict_accuracy)} | ${pct(imp.top1_strict_accuracy)} / ${pct(imp.topk_strict_recall)} (${imp.total}) | ${pct(ctx.top1_strict_accuracy)} / ${pct(ctx.topk_strict_recall)} (${ctx.total}) | ${s.outcome.negative_control_top1_fp_count} | ${s.outcome.zero_activation_non_explicit_count} | ${s.style_hygiene.multiline_description_count} |`);
    }
    lines.push('');

    if (sc.outcome.top_false_trigger_skills.length) {
      lines.push('### Top Negative-Control False-Triggering Skills');
      lines.push('');
      lines.push('| Skill | Set | Origin | Top-1 FPs | Any Top-k FPs |');
      lines.push('|---|---|---|---:|---:|');
      for (const f of sc.outcome.top_false_trigger_skills.slice(0, 12)) {
        lines.push(`| ${f.skill} | ${f.set} | ${f.origin} | ${f.top1_fp_count} | ${f.any_topk_fp_count} |`);
      }
      lines.push('');
    }

    if (sc.style_hygiene.runtime_cannibalization_pairs.length) {
      lines.push('### Top Runtime Cannibalization Pairs (Expected -> Top-1 Winner)');
      lines.push('');
      lines.push('| Expected Skill | Winner Skill | Misses | Implicit | Contextual |');
      lines.push('|---|---|---:|---:|---:|');
      for (const p of sc.style_hygiene.runtime_cannibalization_pairs.slice(0, 12)) {
        lines.push(`| ${p.expected_skill} | ${p.winner_skill} | ${p.count} | ${p.buckets.implicit} | ${p.buckets.contextual} |`);
      }
      lines.push('');
    }

    if (inst.counterfactual_gates?.candidates?.length) {
      lines.push('### Offline Dev Counterfactual Gate Sweep');
      lines.push('');
      lines.push('| Candidate Gate | Neg FP Before -> After | FPs Removed | Implicit Top-1 / Top-k Lost | Contextual Top-1 / Top-k Lost |');
      lines.push('|---|---:|---:|---:|---:|');
      for (const c of inst.counterfactual_gates.candidates) {
        lines.push(`| ${c.name} | ${pct(c.neg_fp_rate_before)} -> ${pct(c.neg_fp_rate_after)} (${c.neg_fp_before}->${c.neg_fp_after}) | ${c.neg_fp_removed} (${pct(c.neg_fp_reduction_pct)}) | -${c.implicit_top1_lost} / -${c.implicit_topk_lost} | -${c.contextual_top1_lost} / -${c.contextual_topk_lost} |`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = {
    install: 'both',
    isolatedSets: false,
    format: 'markdown',
    out: null,
    skillsDir: path.join(REPO_ROOT, 'skills'),
    setsFile: path.join(REPO_ROOT, 'sets.json'),
    coverageFile: path.join(REPO_ROOT, 'coverage', 'gbrain-skills.json'),
    benchRowsDir: path.join(REPO_ROOT, 'bench', 'rows'),
    includeBenchRows: true,
    includeContextWrappers: true,
    harness: DEFAULT_HARNESS,
    topK: DEFAULT_TOP_K,
    topGate: DEFAULT_TOP_GATE,
    counterfactual: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--json') opts.format = 'json';
    else if (a === '--markdown' || a === '--md') opts.format = 'markdown';
    else if (a === '--install' || a === '--sets') opts.install = next();
    else if (a === '--isolated-sets') opts.isolatedSets = true;
    else if (a === '--out') opts.out = next();
    else if (a === '--skills-dir') opts.skillsDir = next();
    else if (a === '--sets-file') opts.setsFile = next();
    else if (a === '--coverage-file') opts.coverageFile = next();
    else if (a === '--bench-rows-dir') opts.benchRowsDir = next();
    else if (a === '--bench-routing-dir') opts.benchRoutingDir = next();
    else if (a === '--no-bench-rows') opts.includeBenchRows = false;
    else if (a === '--no-context-wrappers') opts.includeContextWrappers = false;
    else if (a === '--harness') opts.harness = next();
    else if (a === '--top-k') opts.topK = Number(next());
    else if (a === '--top-gate') opts.topGate = Number(next());
    else if (a === '--counterfactual') opts.counterfactual = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }

  if (!Number.isInteger(opts.topK) || opts.topK < 1 || opts.topK > 8) {
    throw new Error('--top-k must be an integer from 1 to 8');
  }
  if (!Number.isFinite(opts.topGate) || opts.topGate < 0 || opts.topGate > 100) {
    throw new Error('--top-gate must be a finite number from 0 to 100');
  }
  return opts;
}

const USAGE = `Usage: node tools/eval/trigger-matrix.mjs [options]

Options:
  --install <default|all|both|set1,set2>  Install profile(s) to evaluate (default: both; named sets include default + required composes)
  --sets <profile>                        Alias for --install
  --isolated-sets                         Evaluate named sets alone without auto-including default or required composes
  --json                                  Emit structured JSON scorecard
  --markdown                              Emit Markdown scorecard (default)
  --out <path>                            Write output to a file instead of stdout
  --harness <name>                        Harness for block rendering (default: claude-code)
  --top-k <1..8>                          Resolver top_k (default: 5)
  --top-gate <0..100>                     Resolver top_gate (default: 0.6; 0 disables)
  --skills-dir <dir>                      Override skills directory
  --sets-file <path>                      Override sets.json path
  --bench-rows-dir <dir>                  Override bench/rows directory (dev half only)
  --bench-routing-dir <dir>               Additional bench/routing directory to scan for held-out fingerprints
  --no-bench-rows                         Skip bench/rows dev-half probes
  --no-context-wrappers                   Skip contextual workspace-noise wrapper probes
  --counterfactual                        Include offline dev counterfactual gate sweep
  -h, --help                              Show this help
`;

export async function runTriggerMatrix(opts = {}) {
  const catalogMeta = loadCatalogMetadata({
    skillsDir: opts.skillsDir ?? path.join(REPO_ROOT, 'skills'),
    setsFile: opts.setsFile ?? path.join(REPO_ROOT, 'sets.json'),
    coverageFile: opts.coverageFile ?? path.join(REPO_ROOT, 'coverage', 'gbrain-skills.json'),
  });

  const profiles = (opts.install ?? 'both') === 'both' ? ['default', 'all'] : [opts.install ?? 'all'];
  const installs = [];
  for (const profile of profiles) {
    installs.push(
      await evaluateInstall({
        catalogMeta,
        profile,
        isolatedSets: Boolean(opts.isolatedSets),
        benchRowsDir: opts.benchRowsDir ?? path.join(REPO_ROOT, 'bench', 'rows'),
        benchRoutingDir: opts.benchRoutingDir,
        includeBenchRows: opts.includeBenchRows !== false,
        includeContextWrappers: opts.includeContextWrappers !== false,
        harness: opts.harness ?? DEFAULT_HARNESS,
        topK: opts.topK ?? DEFAULT_TOP_K,
        topGate: opts.topGate ?? DEFAULT_TOP_GATE,
        includeCounterfactual: Boolean(opts.counterfactual),
      }),
    );
  }

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    ranker_id: RANKER_ID,
    ranker_version: RANKER_VERSION,
    installs,
  };
}

async function main(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`trigger-matrix: ${err.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const report = await runTriggerMatrix(opts);
  const rendered = opts.format === 'json'
    ? JSON.stringify(report, null, 2) + '\n'
    : renderMarkdownReport(report) + '\n';

  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, rendered, 'utf8');
  } else {
    process.stdout.write(rendered);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`trigger-matrix: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
