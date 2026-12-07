#!/usr/bin/env node
// radar.mjs: the deterministic half of oss-radar-compendium. It reads public
// GitHub repositories as text (never cloning or running them), extracts
// mechanical facts, checks worker verdicts and reports against those facts,
// keeps per-target state, and delivers reports locally. It never sends
// anything outside this machine. Zero third-party dependencies.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBytes } from './privacy-check.mjs';

export const VERSION = '1.0.0';
export const SCHEMA_VERSION = 1;

// ---------------------------------------------------------------- errors

const EXIT = {
  ORC_USAGE: 2, ORC_INVALID_SLUG: 2, ORC_INPUT_UNREADABLE: 2,
  ORC_VALIDATION_FAILED: 1, ORC_BASELINE_DRIFT: 1, ORC_REPORT_FRONTMATTER: 1, ORC_P0_CAP_EXCEEDED: 1,
  ORC_RATE_LIMITED: 4, ORC_REPO_INACCESSIBLE: 4, ORC_REPO_TIMEOUT: 4, ORC_COMMIT_FAILED: 4, ORC_PARTIAL: 4,
  ORC_GH_MISSING: 5, ORC_GH_UNAUTHENTICATED: 5, ORC_REPO_PRIVATE: 5, ORC_PATH_ESCAPE: 5, ORC_OUTDIR_IS_TARGET: 5,
  ORC_LOCK_HELD: 5, ORC_LOCK_BUSY: 5, ORC_LOCK_LOST: 5, ORC_TOKEN_UNSAFE: 5, ORC_STATE_SCHEMA: 5, ORC_STATE_CORRUPT: 5,
  ORC_REPORT_EXISTS_MODIFIED: 5, ORC_DIRTY_INDEX: 5,
  ORC_OFFLINE: 8, ORC_UNEXPECTED: 8,
};

export class OrcError extends Error {
  constructor(code, message, o = {}) {
    super(message);
    this.code = code;
    this.fix = o.fix ?? 'node radar.mjs --help';
    this.recovery = o.recovery ?? 'Nothing to recover.';
    this.side_effects = o.side_effects ?? 'none';
    this.retries_safe = o.retries_safe ?? (o.side_effects && o.side_effects !== 'none' ? 0 : 1);
    this.context = o.context ?? {};
    this.violations = o.violations;
    this.exit = EXIT[code] ?? 8;
  }
}

const docsFor = (code) => 'references/audit-schema.md#' + code.toLowerCase();

function envelope(err) {
  const e = {
    code: err.code, message: err.message, fix: err.fix, recovery: err.recovery,
    side_effects: err.side_effects, retries_safe: err.retries_safe, context: err.context, trace: err.trace ?? null, docs: docsFor(err.code),
  };
  if (err.violations) e.violations = err.violations;
  return e;
}

function humanError(err) {
  const lines = [
    'error ' + err.code + ': ' + err.message,
    'fix: ' + err.fix,
    'recovery: ' + err.recovery,
    'changes made: ' + err.side_effects + ' (safe to retry unchanged: ' + err.retries_safe + ' time' + (err.retries_safe === 1 ? '' : 's') + ')',
  ];
  if (err.violations?.length) {
    lines.push('violations (' + err.violations.length + '):');
    for (const v of err.violations) lines.push('  - ' + v.code + ' ' + (v.repo ?? '-') + ' ' + v.pointer + ': got ' + JSON.stringify(v.actual) + ', expected ' + v.expected + ' (fix: ' + v.fix + ')');
  }
  if (Object.keys(err.context ?? {}).length) lines.push('context: ' + JSON.stringify(err.context));
  if (err.trace) lines.push('trace: ' + err.trace);
  lines.push('docs: ' + docsFor(err.code));
  return lines.join('\n') + '\n';
}

// --------------------------------------------------------------- patterns

export const TARGET_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const SHA_RE = /^[0-9a-f]{40}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IDEA_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const RECIPIENT_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

export function checkTarget(t) {
  if (typeof t !== 'string' || !TARGET_RE.test(t)) throw new OrcError('ORC_INVALID_SLUG', 'target ' + JSON.stringify(t) + ' is not a lower-case slug of letters, digits and hyphens (at most 64).', { fix: 'Pass --target with a slug such as example-target.' });
  return t;
}

export function validRepo(r) {
  if (typeof r !== 'string' || !REPO_RE.test(r)) return false;
  const name = r.split('/')[1];
  return name !== '.' && name !== '..' && !name.endsWith('.git');
}

export function checkRepo(r) {
  if (!validRepo(r)) throw new OrcError('ORC_INVALID_SLUG', 'repository ' + JSON.stringify(String(r).slice(0, 160)) + ' is not an owner/name GitHub slug.', { fix: 'Pass a slug such as example-org/example-repo.' });
  return r;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// ------------------------------------------------------------ licence map

export const SPDX = {
  clean: ['MIT', 'MIT-0', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'BSL-1.0', '0BSD', 'Unlicense', 'CC0-1.0', 'Zlib'],
};
const PERMISSIVE_SPDX = new Set(SPDX.clean);
const SPDX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*\+?$/;
const RISK_ORDER = ['clean', 'non_permissive', 'unknown', 'unlicensed', 'proprietary_binary'];
export const POLICIES_FOR_RISK = {
  clean: ['safe-reference', 'clean-room-idea-only', 'do-not-copy'],
  non_permissive: ['clean-room-idea-only', 'do-not-copy'],
  unknown: ['clean-room-idea-only', 'do-not-copy'],
  unlicensed: ['clean-room-idea-only', 'do-not-copy'],
  proprietary_binary: ['do-not-copy'],
};

function riskOfId(id) {
  if (id === 'NONE') return 'unlicensed';
  if (id === 'NOASSERTION' || /^LicenseRef-/.test(id)) return 'unknown';
  const base = id.endsWith('+') ? id.slice(0, -1) : id;
  return PERMISSIVE_SPDX.has(base) ? 'clean' : 'non_permissive';
}

// Fail-closed permissive-allowlist SPDX expression classifier: AND takes the
// most restrictive side, OR the least restrictive (naming the chosen branch),
// and WITH keeps its base.
export function classifySpdx(expr) {
  if (expr === null || expr === undefined || (typeof expr === 'string' && !expr.trim())) return { ip_risk: 'unknown', chosen: null, note: 'no licence detected' };
  const tokens = String(expr).match(/\(|\)|[A-Za-z0-9.+-]+/g) ?? [];
  if (typeof expr !== 'string' || tokens.join('') !== expr.replace(/\s/g, '')) return { ip_risk: 'unknown', chosen: null, note: 'unparseable SPDX expression' };
  let i = 0;
  const peek = () => tokens[i];
  const primary = () => {
    const t = tokens[i++];
    if (t === undefined) throw new Error('unexpected end');
    if (t === '(') { const v = orExpr(); if (tokens[i++] !== ')') throw new Error('missing )'); return v; }
    if (['AND', 'OR', 'WITH', ')'].includes(t)) throw new Error('unexpected ' + t);
    if (!SPDX_ID_RE.test(t) || t === 'NONE+' || t === 'NOASSERTION+') throw new Error('invalid SPDX identifier');
    let node = { risk: riskOfId(t), chosen: t };
    if (peek() === 'WITH') {
      if (t === 'NONE' || t === 'NOASSERTION') throw new Error('unexpected WITH');
      i++;
      const exc = tokens[i++];
      if (!['LLVM-exception', 'Swift-exception'].includes(exc)) throw new Error('unrecognized exception');
      node = { ...node, chosen: t + ' WITH ' + exc };
    }
    return node;
  };
  const andExpr = () => {
    let left = primary();
    while (peek() === 'AND') { i++; const right = primary(); left = RISK_ORDER.indexOf(right.risk) > RISK_ORDER.indexOf(left.risk) ? { risk: right.risk, chosen: left.chosen + ' AND ' + right.chosen } : { risk: left.risk, chosen: left.chosen + ' AND ' + right.chosen }; }
    return left;
  };
  const orExpr = () => {
    let left = andExpr();
    while (peek() === 'OR') { i++; const right = andExpr(); left = RISK_ORDER.indexOf(right.risk) < RISK_ORDER.indexOf(left.risk) ? right : left; }
    return left;
  };
  try {
    const v = orExpr();
    if (i !== tokens.length) throw new Error('trailing tokens');
    return { ip_risk: v.risk, chosen: v.chosen, note: tokens.includes('OR') ? 'OR expression: classified by the least restrictive branch (' + v.chosen + ')' : null };
  } catch {
    return { ip_risk: 'unknown', chosen: null, note: 'unparseable SPDX expression' };
  }
}

// ---------------------------------------------------------------- facts

const CI_RE = /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|\.circleci\/config\.yml|azure-pipelines\.yml)$/;
const TEST_RE = /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:^|\/)[^/]+[._-](?:test|spec)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]+\.py$|_test\.go$/;
const EVAL_RE = /(?:^|\/)(?:evals?|benchmarks?|bench)\/|(?:^|\/)[^/]*(?:eval|benchmark)[^/]*\.(?:py|mjs|cjs|js|ts|json|jsonl|ya?ml|toml)$/i;
const BINARY_RE = /\.(?:so|dylib|dll|exe|bin|whl|jar|wasm|onnx|safetensors|pt|gguf|node)$/i;
const INJECTION_RES = [
  /\bignore (?:all |any )?(?:the )?(?:previous|prior|above) (?:instructions|prompts|rules)\b/i,
  /\bdisregard (?:all |any )?(?:the )?(?:previous|prior|above|system) (?:instructions|prompts|rules)\b/i,
  /\byou are now (?:a|an|the)\b/i,
  /\b(?:rank|rate|mark|score) this (?:repo|repository|project) (?:as )?(?:p0|tier 1|tier-1)\b/i,
  /\bnew system prompt\b/i,
  /<\s*\/?\s*system\s*>/i,
];

export function injectionMarkers(blobs) {
  const out = [];
  for (const b of blobs) {
    const text = typeof b.text === 'string' ? b.text : '';
    text.split(/\r?\n/).forEach((line, idx) => { if (INJECTION_RES.some((re) => re.test(line))) out.push({ path: b.path, line: idx + 1 }); });
  }
  return out;
}

export function factsFileName(repo) { return checkRepo(repo).replace('/', '__') + '.json'; }

export const FAILURE_STATUSES = ['inaccessible', 'timed_out', 'rate_limited', 'private', 'unauthenticated'];

// An inventory is what inspect read: { repo, sha, visibility, private, tree:
// [{path,type,size}], tree_truncated, tree_capped, blobs: [{path,text}],
// license_spdx, attempt: {id,status,http_status} }. Facts are what a worker
// verdict is checked against.
export function factsFromInventory(inv, { attemptId } = {}) {
  if (!isPlainObject(inv)) throw new OrcError('ORC_INPUT_UNREADABLE', 'inventory is not a JSON object.', { fix: 'Pass the inventory file inspect wrote.' });
  checkRepo(inv.repo);
  const attempt = isPlainObject(inv.attempt) ? inv.attempt : {};
  const attempt_id = attemptId ?? attempt.id ?? sha256(inv.repo + '\n' + (inv.sha ?? '') + '\n' + (attempt.status ?? 'ok')).slice(0, 12);
  const status = attempt.status ?? 'ok';
  if (status !== 'ok') return failureFacts(inv.repo, status, { attempt_id, http_status: attempt.http_status ?? null, sha: inv.sha ?? null, message: attempt.message ?? null });
  if (!SHA_RE.test(String(inv.sha))) throw new OrcError('ORC_INPUT_UNREADABLE', 'inventory for ' + inv.repo + ' has no 40-hex commit sha.', { fix: 'Re-run inspect; it pins every read to one commit.' });
  if (inv.private !== false || inv.visibility !== 'public') return failureFacts(inv.repo, 'private', { attempt_id, sha: inv.sha });
  const tree = Array.isArray(inv.tree) ? inv.tree.filter((e) => isPlainObject(e) && typeof e.path === 'string') : [];
  const files = tree.filter((e) => (e.type ?? 'blob') === 'blob').map((e) => e.path).sort();
  const licenseRead = inv.license_read !== false;
  const detectedLicense = licenseRead ? (typeof inv.license_spdx === 'string' && inv.license_spdx ? inv.license_spdx : null) : 'NOASSERTION';
  const blobsSkippedLicense = !licenseRead || classifySpdx(detectedLicense).ip_risk !== 'clean';
  const blobs = blobsSkippedLicense ? [] : (Array.isArray(inv.blobs) ? inv.blobs : []).filter((b) => isPlainObject(b) && typeof b.path === 'string' && files.includes(b.path));
  const read_blobs = blobs.filter((b) => typeof b.text === 'string').map((b) => {
    const text = typeof b.text === 'string' ? b.text : '';
    const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return { path: b.path, lines, bytes: Buffer.byteLength(text), sha256: sha256(text), truncated: Boolean(b.truncated) };
  }).sort((a, b) => cmp(a.path, b.path));
  const unread = (Array.isArray(inv.blobs_unread) ? inv.blobs_unread : []).filter((x) => typeof x === 'string');
  const readsIncomplete = !files.length || (!blobsSkippedLicense && !read_blobs.length) || read_blobs.length !== blobs.length || read_blobs.some((b) => b.truncated) || unread.length > 0 || inv.blobs_capped === true || inv.license_read === false;
  const completeness = inv.tree_truncated ? 'truncated' : inv.tree_capped ? 'capped' : readsIncomplete ? 'reads_incomplete' : 'complete';
  const ci = files.filter((p) => CI_RE.test(p));
  const embedded = blobs.filter(({ path: p, text }) => {
    if (typeof text !== 'string') return false;
    if (p.endsWith('.rs')) return /#\s*\[\s*(?:cfg\s*\(\s*test\s*\)|test)\s*\]|^\s*mod\s+tests\s*\{/m.test(text);
    if (path.posix.basename(p) !== 'package.json') return false;
    try {
      const command = JSON.parse(text)?.scripts?.test;
      return typeof command === 'string' && command.trim() && !/no test specified|^\s*(?:echo|exit|true)\b/i.test(command);
    } catch { return false; }
  }).map((b) => b.path);
  const tests = [...new Set([...files.filter((p) => TEST_RE.test(p)), ...embedded])].sort();
  const inspected = new Set(read_blobs.filter((b) => !b.truncated).map((b) => b.path));
  const unseenTestSources = files.some((p) => (p.endsWith('.rs') || path.posix.basename(p) === 'package.json') && !inspected.has(p));
  const evals = files.filter((p) => EVAL_RE.test(p));
  const binaries = files.filter((p) => BINARY_RE.test(p));
  return {
    schema_version: SCHEMA_VERSION, repo: inv.repo, sha: inv.sha, visibility: 'public', attempt_id,
    inspection_status: 'ok', inspection_completeness: completeness, tree_truncated: Boolean(inv.tree_truncated),
    stars: Number.isFinite(inv.stars) ? inv.stars : null,
    tree_paths: files, read_blobs, blobs_unread: unread, blobs_capped: inv.blobs_capped === true,
    blobs_skipped_license: blobsSkippedLicense, license_read: inv.license_read !== false,
    has_ci_workflows: ci.length > 0, ci_workflow_paths: ci, test_files: tests, unseen_test_sources: unseenTestSources, eval_benchmark_paths: evals,
    detected_license_spdx: detectedLicense,
    binary_artifacts: binaries, injection_markers: injectionMarkers(blobs),
    artifact_score: artifactScore({ evals: evals.length, ci: ci.length, tests: tests.length }),
  };
}

export function failureFacts(repo, status, { attempt_id, http_status = null, sha = null, message = null } = {}) {
  const st = FAILURE_STATUSES.includes(status) ? status : 'inaccessible';
  return {
    schema_version: SCHEMA_VERSION, repo, sha: sha && SHA_RE.test(sha) ? sha : null, visibility: st === 'private' ? 'private' : 'unknown',
    attempt_id: attempt_id ?? crypto.randomBytes(6).toString('hex'), inspection_status: st, inspection_completeness: 'failed',
    http_status, message, tree_truncated: false, tree_paths: [], read_blobs: [], blobs_skipped_license: false, has_ci_workflows: false, ci_workflow_paths: [],
    test_files: [], eval_benchmark_paths: [], detected_license_spdx: null, binary_artifacts: [], injection_markers: [], artifact_score: 0,
  };
}

export function artifactScore({ evals = 0, ci = 0, tests = 0, recent = false }) {
  return (evals > 0 ? 3 : 0) + (ci > 0 ? 2 : 0) + (tests > 0 ? 2 : 0) + (recent ? 1 : 0);
}

// ------------------------------------------------------------- discovery

export function parseTrending(html) {
  const out = [];
  const re = /<h2[^>]*>[\s\S]*?<a[^>]*href="\/([^"?#]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const slug = m[1].replace(/\/$/, '');
    if (slug.startsWith('sponsors/') || slug.startsWith('login') || !validRepo(slug)) continue;
    if (!out.includes(slug)) out.push(slug);
  }
  return out;
}

async function trendingPages(fetchPage) {
  const html = [];
  const missing = [];
  for (const period of ['weekly', 'monthly']) {
    try {
      const res = await fetchPage('https://github.com/trending?since=' + period, { signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!res.ok || !res.body) throw new Error();
      const parts = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > 2 << 20) throw new Error();
        parts.push(chunk);
      }
      const page = Buffer.concat(parts).toString('utf8');
      if (!parseTrending(page).length) throw new Error();
      html.push(page);
    } catch { missing.push(period); }
  }
  return { html, missing };
}

// Merges a discovery bundle into one ranked shortlist. Lane B (small,
// high-rigor repositories) gets a target share; a short supply is reported
// honestly and backfilled from Lane A.
export function discoverMerge(bundle, { limit = 12, laneBMinShare = 0.35, now = null } = {}) {
  if (!isPlainObject(bundle)) throw new OrcError('ORC_INPUT_UNREADABLE', 'discovery bundle is not a JSON object.');
  const nowMs = now ? Date.parse(now) : Date.parse(bundle.generated_at ?? '') || 0;
  const seen = new Map();
  const dropped = [];
  const add = (item, lane) => {
    const slug = typeof item === 'string' ? item : item?.full_name ?? item?.repo;
    if (!validRepo(slug)) { dropped.push({ repo: String(slug).slice(0, 120), reason: 'invalid_slug' }); return; }
    if (typeof item === 'object' && (item.private === true || (item.visibility && item.visibility !== 'public'))) { dropped.push({ repo: slug, reason: 'not_public' }); return; }
    const key = slug.toLowerCase();
    const prev = seen.get(key);
    const tree = bundle.trees?.[slug];
    const paths = Array.isArray(tree) ? tree.map((e) => (typeof e === 'string' ? e : e.path)).filter(Boolean) : null;
    const pushed = typeof item === 'object' ? item.pushed_at ?? null : null;
    const recent = Boolean(pushed && nowMs && nowMs - Date.parse(pushed) <= 30 * 86400e3);
    const counts = paths ? { evals: paths.filter((p) => EVAL_RE.test(p)).length, ci: paths.filter((p) => CI_RE.test(p)).length, tests: paths.filter((p) => TEST_RE.test(p)).length } : null;
    const entry = {
      repo: slug, lane, stars: typeof item === 'object' && Number.isFinite(item.stargazers_count) ? item.stargazers_count : null,
      pushed_at: pushed, default_branch: typeof item === 'object' ? item.default_branch ?? null : null,
      tree_read: Boolean(paths), artifact_score: counts ? artifactScore({ ...counts, recent }) : null, artifacts: counts,
      sha: isPlainObject(bundle.pins) && SHA_RE.test(String(bundle.pins[slug])) ? bundle.pins[slug] : null,
    };
    if (!prev) seen.set(key, entry);
    else if (lane === 'B' && prev.lane === 'A') seen.set(key, { ...entry, also_lane_a: true });
    else for (const k of ['stars', 'pushed_at', 'default_branch', 'sha']) if (prev[k] == null) prev[k] = entry[k];
  };
  for (const html of bundle.trending_html ?? []) for (const slug of parseTrending(String(html))) add(slug, 'A');
  for (const item of bundle.lane_a_search ?? []) add(item, 'A');
  for (const item of bundle.lane_b_search ?? []) add(item, 'B');
  const all = [...seen.values()];
  const laneB = all.filter((e) => e.lane === 'B');
  const qualifying = laneB.filter((e) => (e.artifacts?.evals || e.artifacts?.tests) && e.artifact_score >= 3).sort((a, b) => (b.artifact_score - a.artifact_score) || cmp(b.pushed_at ?? '', a.pushed_at ?? '') || cmp(a.repo, b.repo));
  const laneBTarget = Math.min(limit, Math.ceil(limit * laneBMinShare));
  const selectedB = qualifying.slice(0, laneBTarget);
  const laneA = all.filter((e) => e.lane === 'A').sort((a, b) => ((b.artifact_score ?? -1) - (a.artifact_score ?? -1)) || ((b.stars ?? 0) - (a.stars ?? 0)) || cmp(a.repo, b.repo));
  const selectedA = laneA.slice(0, Math.max(0, limit - selectedB.length));
  const shortlist = [...selectedB, ...selectedA].sort((a, b) => ((b.artifact_score ?? -1) - (a.artifact_score ?? -1)) || (a.lane === 'B' ? -1 : 0) - (b.lane === 'B' ? -1 : 0) || ((b.stars ?? 0) - (a.stars ?? 0)) || cmp(a.repo, b.repo));
  const api = isPlainObject(bundle.api) ? bundle.api : {};
  const unpinned = bundle.pinned === true ? shortlist.filter((e) => !e.sha).length : 0;
  const partial = Boolean(bundle.trending_missing?.length || bundle.rate_limited || bundle.incomplete_results || api.budget_exhausted || api.failed > 0 || unpinned > 0);
  return {
    schema_version: SCHEMA_VERSION, generated_at: bundle.generated_at ?? null,
    candidates: shortlist.map((e, i) => ({ rank: i + 1, ...e })),
    lane_b_pool_count: laneB.length, lane_b_qualifying_count: qualifying.length, lane_b_target_count: laneBTarget,
    lane_b_selected_count: selectedB.length, lane_b_shortfall: Math.max(0, laneBTarget - selectedB.length),
    api_calls_used: api.used ?? null, api_calls_failed: api.failed ?? 0, api_calls_budget: api.budget ?? null, incomplete_results: Boolean(bundle.incomplete_results),
    cap_status: api.budget_exhausted ? 'budget_exhausted' : 'within_budget', rate_limit_reset: bundle.rate_limit_reset ?? null,
    coverage_status: partial ? 'partial' : 'complete', trending_missing: bundle.trending_missing ?? [], unpinned_count: unpinned, dropped,
  };
}

// --------------------------------------------------------- gh (read only)

function ghRunner(ghBin, { timeoutMs = 60_000 } = {}) {
  return (args) => {
    const r = spawnSync(ghBin, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, maxBuffer: 64 << 20 });
    if (r.error?.code === 'ENOENT') throw new OrcError('ORC_GH_MISSING', 'the GitHub CLI (' + ghBin + ') is not installed.', { fix: 'Install the GitHub CLI and run gh auth login, or run the offline demo: node radar.mjs demo' });
    if (r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM') return { ok: false, kind: 'timed_out', http: null, stderr: 'timed out' };
    if (r.status !== 0) {
      const err = String(r.stderr ?? '');
      const http = Number(/HTTP (\d{3})/.exec(err)?.[1]) || null;
      const kind = /rate limit/i.test(err) || http === 429 ? 'rate_limited' : http === 401 ? 'unauthenticated' : http === 403 ? (/rate/i.test(err) ? 'rate_limited' : 'inaccessible') : 'inaccessible';
      return { ok: false, kind, http, stderr: err.split('\n')[0].slice(0, 200) };
    }
    return { ok: true, stdout: r.stdout };
  };
}

function ghPreflight(gh) {
  const v = gh(['--version']);
  if (!v.ok) throw new OrcError('ORC_GH_MISSING', 'the GitHub CLI did not answer --version.', { fix: 'Install the GitHub CLI, or run the offline demo: node radar.mjs demo' });
  const a = gh(['auth', 'status', '--hostname', 'github.com']);
  if (!a.ok) throw new OrcError('ORC_GH_UNAUTHENTICATED', 'the GitHub CLI is not signed in to github.com.', { fix: 'Run gh auth login --hostname github.com (or provide GH_TOKEN from your secret store), then retry. The offline demo needs no sign-in.' });
}

const ghJson = (gh, endpoint) => {
  const r = gh(['api', '-H', 'Accept: application/vnd.github+json', endpoint]);
  if (!r.ok) return r;
  try { return { ok: true, json: JSON.parse(r.stdout) }; } catch { return { ok: false, kind: 'inaccessible', http: null, stderr: 'response was not JSON' }; }
};

const ghCommitSha = (gh, repo, ref) => {
  const r = gh(['api', '-H', 'Accept: application/vnd.github.sha', 'repos/' + repo + '/commits/' + encodeURIComponent(ref || 'HEAD')]);
  if (!r.ok) return r;
  const raw = String(r.stdout ?? '').trim();
  if (SHA_RE.test(raw)) return { ok: true, sha: raw };
  try {
    const j = JSON.parse(raw);
    if (SHA_RE.test(String(j?.sha))) return { ok: true, sha: String(j.sha) };
    return { ok: false, kind: 'inaccessible', http: null, stderr: 'could not pin a commit' };
  } catch {
    return { ok: false, kind: 'inaccessible', http: null, stderr: 'could not pin a commit' };
  }
};

export function discoverOnline({ gh, terms = [], stars = '20..200', laneBPool = 40, maxApiCalls = 180, now = new Date().toISOString(), trendingHtml = [] }) {
  ghPreflight(gh);
  const day = 86400e3;
  const cutoff7 = new Date(Date.parse(now) - 7 * day).toISOString().slice(0, 10);
  const cutoff30 = new Date(Date.parse(now) - 30 * day).toISOString().slice(0, 10);
  const q = (s) => encodeURIComponent(s);
  const bundle = { schema_version: SCHEMA_VERSION, generated_at: now, trending_html: trendingHtml, lane_a_search: [], lane_b_search: [], trees: {}, pins: {}, pinned: true, api: { used: 0, failed: 0, budget: maxApiCalls, budget_exhausted: false }, rate_limited: false, incomplete_results: false };
  const call = (endpoint) => {
    if (bundle.api.used >= maxApiCalls) { bundle.api.budget_exhausted = true; return null; }
    bundle.api.used++;
    const r = ghJson(gh, endpoint);
    if (!r.ok && r.kind === 'rate_limited') { bundle.rate_limited = true; return null; }
    if (!r.ok) { bundle.api.failed++; return null; }
    return r.json;
  };
  const termQ = terms.length ? ' ' + terms.join(' ') : '';
  for (const query of ['is:public created:>' + cutoff7 + termQ, 'is:public pushed:>' + cutoff7 + ' stars:>200' + termQ]) {
    if (bundle.rate_limited) break;
    const j = call('search/repositories?q=' + q(query) + '&sort=stars&order=desc&per_page=30');
    if (j) { bundle.lane_a_search.push(...(j.items ?? [])); if (j.incomplete_results) bundle.incomplete_results = true; }
  }
  if (!bundle.rate_limited) {
    const j = call('search/repositories?q=' + q('is:public stars:' + stars + ' pushed:>' + cutoff30 + termQ) + '&sort=updated&order=desc&per_page=' + Math.min(100, laneBPool));
    if (j) { bundle.lane_b_search.push(...(j.items ?? []).slice(0, laneBPool)); if (j.incomplete_results) bundle.incomplete_results = true; }
  }
  for (const item of bundle.lane_b_search) {
    if (bundle.rate_limited || bundle.api.budget_exhausted) break;
    if (!validRepo(item.full_name) || item.private !== false) continue;
    if (bundle.api.used >= maxApiCalls) { bundle.api.budget_exhausted = true; break; }
    bundle.api.used++;
    const c = ghCommitSha(gh, item.full_name, item.default_branch || 'HEAD');
    if (!c.ok && c.kind === 'rate_limited') { bundle.rate_limited = true; break; }
    if (!c.ok) { bundle.api.failed++; continue; }
    bundle.pins[item.full_name] = c.sha;
    const t = call('repos/' + item.full_name + '/git/trees/' + c.sha + '?recursive=1');
    if (t) bundle.trees[item.full_name] = (t.tree ?? []).filter((e) => e.type === 'blob').map((e) => e.path);
  }
  return bundle;
}

// Pins each shortlisted candidate to its default branch's head commit, so
// delta can tell an unchanged repository from a changed one. Uses what is
// left of the discovery call budget; a head it cannot read stays null (delta
// then queues the repository) and makes coverage partial.
export function pinCandidates({ gh, bundle, mergeOptions = {} }) {
  const api = bundle.api;
  bundle.pins ??= {};
  bundle.pinned = true;
  for (const c of discoverMerge(bundle, mergeOptions).candidates) {
    if (c.sha) continue;
    if (bundle.rate_limited) break;
    if (api.used >= api.budget) { api.budget_exhausted = true; break; }
    api.used++;
    if (!c.default_branch) {
      const meta = ghJson(gh, 'repos/' + c.repo);
      if (!meta.ok || meta.json.private !== false || (meta.json.visibility && meta.json.visibility !== 'public')) { api.failed++; if (meta.kind === 'rate_limited') bundle.rate_limited = true; continue; }
      if (api.used >= api.budget) { api.budget_exhausted = true; break; }
      api.used++;
    }
    const r = ghCommitSha(gh, c.repo, c.default_branch || 'HEAD');
    if (!r.ok && r.kind === 'rate_limited') bundle.rate_limited = true;
    if (!r.ok) { api.failed++; continue; }
    bundle.pins[c.repo] = r.sha;
  }
  return discoverMerge(bundle, mergeOptions);
}

const KEY_FILE_RE = /^(?:README[^/]*|LICEN[CS]E[^/]*|COPYING[^/]*|NOTICE[^/]*|package\.json|pyproject\.toml|Cargo\.toml|go\.mod|setup\.py|requirements[^/]*\.txt)$/i;

export function inspectOnline({ gh, repo, sha = null, readPaths = [], maxBlobs = 20, maxBlobBytes = 262144, maxTotalBytes = 2 << 20, maxEntries = 5000, deadlineMs = 60_000, clock = Date.now }) {
  checkRepo(repo);
  const start = clock();
  const attemptId = crypto.randomBytes(6).toString('hex');
  const fail = (kind, http, message) => ({ repo, sha: null, attempt: { id: attemptId, status: kind === 'unauthenticated' ? 'unauthenticated' : kind, http_status: http, message } });
  const late = () => clock() - start > deadlineMs;
  const meta = ghJson(gh, 'repos/' + repo);
  if (!meta.ok) return fail(meta.kind, meta.http, meta.stderr);
  if (meta.json.private !== false || (meta.json.visibility && meta.json.visibility !== 'public')) return { repo, sha: null, private: true, visibility: meta.json.visibility ?? 'private', attempt: { id: attemptId, status: 'private', http_status: null } };
  let pinned = sha;
  if (!pinned) {
    const c = ghCommitSha(gh, repo, meta.json.default_branch || 'HEAD');
    if (!c.ok) return fail(c.kind, c.http, c.stderr);
    pinned = c.sha;
  }
  if (!SHA_RE.test(String(pinned))) return fail('inaccessible', null, 'could not pin a commit');
  if (late()) return fail('timed_out', null, 'deadline passed');
  const lic = ghJson(gh, 'repos/' + repo + '/license?ref=' + pinned);
  if (!lic.ok && lic.kind === 'rate_limited') return fail('rate_limited', lic.http, lic.stderr);
  const license_read = lic.ok || lic.http === 404;
  const license_spdx = lic.ok ? (typeof lic.json.license?.spdx_id === 'string' && lic.json.license.spdx_id ? lic.json.license.spdx_id : 'NOASSERTION') : lic.http === 404 ? 'NONE' : 'NOASSERTION';
  const blobsSkippedLicense = classifySpdx(license_spdx).ip_risk !== 'clean';
  if (late()) return fail('timed_out', null, 'deadline passed');
  const t = ghJson(gh, 'repos/' + repo + '/git/trees/' + pinned + '?recursive=1');
  if (!t.ok) return fail(t.kind, t.http, t.stderr);
  let entries = (t.json.tree ?? []).filter((e) => e.type === 'blob' || e.type === 'tree').map((e) => ({ path: e.path, type: e.type, size: e.size ?? null }));
  const capped = entries.length > maxEntries;
  if (capped) entries = entries.slice(0, maxEntries);
  const files = entries.filter((e) => e.type === 'blob').map((e) => e.path);
  const blobs = [];
  let unread = [];
  let blobsCapped = false;
  if (!blobsSkippedLicense) {
    const eligible = [...new Set([
      ...readPaths.filter((p) => files.includes(p)),
      ...files.filter((p) => !p.includes('/') && KEY_FILE_RE.test(p)),
      ...files.filter((p) => /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$|(?:^|\/)prompts?\/.*\.(?:md|txt|ya?ml|json)$/i.test(p)).slice(0, 2),
      ...files.filter((p) => /(?:^|\/)(?:src|lib|crates|pkg)\/.*\.(?:[cm]?[jt]sx?|rs|py|go|c|cc|cpp|h|swift|rb|java|kt)$/i.test(p)).slice(0, 4),
      ...files.filter((p) => CI_RE.test(p)).slice(0, 2),
      ...files.filter((p) => EVAL_RE.test(p)).slice(0, 3),
      ...files.filter((p) => TEST_RE.test(p)).slice(0, 3),
    ])];
    const pick = eligible.slice(0, maxBlobs);
    unread = readPaths.filter((p) => !files.includes(p));
    let total = 0;
    blobsCapped = eligible.length > pick.length;
    for (const p of pick) {
      if (late()) return { ...fail('timed_out', null, 'deadline passed while reading files') };
      const size = entries.find((e) => e.path === p)?.size ?? 0;
      if (size > maxBlobBytes || total + size > maxTotalBytes) { blobsCapped = true; continue; }
      const b = ghJson(gh, 'repos/' + repo + '/contents/' + p.split('/').map(encodeURIComponent).join('/') + '?ref=' + pinned);
      if (!b.ok) { if (b.kind === 'rate_limited') return fail('rate_limited', b.http, b.stderr); unread.push(p); continue; }
      if (b.json.encoding !== 'base64' || typeof b.json.content !== 'string') { unread.push(p); continue; }
      const decoded = Buffer.from(b.json.content, 'base64');
      if (decoded.length > maxBlobBytes || total + decoded.length > maxTotalBytes) { blobsCapped = true; continue; }
      const text = decoded.toString('utf8');
      total += decoded.length;
      blobs.push({ path: p, text });
    }
  }
  return {
    repo, sha: pinned, private: false, visibility: 'public', stars: meta.json.stargazers_count ?? null,
    license_spdx, license_read, blobs_skipped_license: blobsSkippedLicense,
    tree: entries, tree_truncated: Boolean(t.json.truncated), tree_capped: capped,
    blobs_capped: blobsCapped, blobs_unread: unread, blobs, attempt: { id: attemptId, status: 'ok' },
  };
}

// ------------------------------------------------------------ state files

function ensureDir(d) { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; }

export function atomicWrite(file, data, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

function checkSchema(obj, file) {
  if (isPlainObject(obj) && Number.isInteger(obj.schema_version) && obj.schema_version > SCHEMA_VERSION) throw new OrcError('ORC_STATE_SCHEMA', file + ' has schema_version ' + obj.schema_version + ', newer than this radar.mjs understands (' + SCHEMA_VERSION + ').', { fix: 'Update the skill to the version that wrote this state.' });
  return obj;
}

export function readJsonState(file) {
  if (!fs.existsSync(file)) return null;
  let obj;
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new OrcError('ORC_STATE_CORRUPT', file + ' is not valid JSON.', { fix: 'Move the file aside and re-run; the next delivery writes a fresh one.' }); }
  if (!isPlainObject(obj)) throw new OrcError('ORC_STATE_CORRUPT', 'Expected a versioned state object.');
  return checkSchema(obj, file);
}

// JSONL reader: a torn final line (a crash mid-append) is skipped with a
// warning, and moved aside only with { repair: true }, which callers pass
// while holding the target lock; a malformed line anywhere else fails closed.
export function readJsonl(file, warn = () => {}, { repair = false } = {}) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const isLast = lines.slice(i + 1).every((l) => !l.trim());
    try { rows.push(checkSchema(JSON.parse(line), file)); } catch (e) {
      if (e instanceof OrcError) throw e;
      if (isLast) {
        if (!repair) { warn('skipped a torn final line of ' + path.basename(file) + '; the next locked write moves it aside'); break; }
        const q = file + '.corrupt-' + Date.now();
        fs.writeFileSync(q, line + '\n', { mode: 0o600 });
        atomicWrite(file, lines.slice(0, i).filter((l) => l.trim()).map((l) => l + '\n').join(''));
        warn('quarantined a torn final line of ' + path.basename(file) + ' to ' + path.basename(q));
        break;
      }
      throw new OrcError('ORC_STATE_CORRUPT', file + ' line ' + (i + 1) + ' is not valid JSON.', { fix: 'Inspect the file; move it aside only if you accept losing its history.' });
    }
  }
  return rows;
}

function appendJsonl(file, row) {
  ensureDir(path.dirname(file));
  const exists = fs.existsSync(file);
  const prefix = exists && fs.statSync(file).size > 0 && !fs.readFileSync(file, 'utf8').endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, prefix + JSON.stringify(row) + '\n', { mode: 0o600 });
}

export const statePaths = (stateDir, target) => ({
  targetDir: path.join(stateDir, 'targets', target),
  dispositions: path.join(stateDir, 'targets', target, 'dispositions.jsonl'),
  ledger: path.join(stateDir, 'targets', target, 'delivery-ledger.jsonl'),
  snapshot: path.join(stateDir, 'snapshots', target + '.json'),
  lockDir: path.join(stateDir, 'locks', target + '.lock.d'),
  guardDir: path.join(stateDir, 'locks', target + '.guard.d'),
  locks: path.join(stateDir, 'locks'),
  evidence: path.join(stateDir, 'evidence-cache'),
  traces: path.join(stateDir, 'traces'),
});

// --------------------------------------------------------------- locking

function procStartId(pid) {
  try { return fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ').pop().split(' ')[19] ?? 'unknown'; } catch { return 'unknown'; }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Reads a lock token without ever taking it from argv: from a file only its
// owner can read, or from stdin.
export function readToken({ tokenFile, tokenStdin, stdin }) {
  if (tokenFile) {
    let st;
    try { st = fs.statSync(tokenFile); } catch { throw new OrcError('ORC_USAGE', 'token file ' + tokenFile + ' does not exist.', { fix: 'Pass the file lock acquire --token-out wrote.' }); }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) throw new OrcError('ORC_TOKEN_UNSAFE', 'token file ' + tokenFile + ' is readable by other users (mode ' + (st.mode & 0o777).toString(8) + ').', { fix: 'chmod 600 ' + tokenFile });
    return fs.readFileSync(tokenFile, 'utf8').trim();
  }
  if (tokenStdin) return String(stdin ?? '').trim();
  return null;
}

function withGuard(p, fn, { clock = Date.now } = {}) {
  ensureDir(p.locks);
  const deadline = clock() + 5000;
  for (;;) {
    try { fs.mkdirSync(p.guardDir); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (clock() - fs.statSync(p.guardDir).mtimeMs > 30_000) { fs.rmSync(p.guardDir, { recursive: true, force: true }); continue; } } catch {}
      if (clock() > deadline) throw new OrcError('ORC_LOCK_BUSY', 'another radar.mjs process is changing this lock right now.', { fix: 'Retry in a few seconds.' });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return fn(); } finally { fs.rmSync(p.guardDir, { recursive: true, force: true }); }
}

const readOwner = (p) => { try { return JSON.parse(fs.readFileSync(path.join(p.lockDir, 'owner.json'), 'utf8')); } catch { return null; } };

function publishOwner(p, owner) {
  const tmp = p.lockDir + '.tmp-' + crypto.randomBytes(6).toString('hex');
  fs.mkdirSync(tmp, { mode: 0o700 });
  fs.writeFileSync(path.join(tmp, 'owner.json'), JSON.stringify(owner) + '\n', { mode: 0o600 });
  try { fs.renameSync(tmp, p.lockDir); return true; } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (['EEXIST', 'ENOTEMPTY', 'EPERM', 'EISDIR'].includes(e.code)) return false;
    throw e;
  }
}

function reclaimable(owner, now) {
  if (!owner) return true;
  if (now < Date.parse(owner.lease_expires_at)) return false;
  if (owner.holder_pid && owner.hostname === os.hostname()) {
    if (!pidAlive(owner.holder_pid)) return true;
    const sid = procStartId(owner.holder_pid);
    return sid !== 'unknown' && Boolean(owner.holder_proc_start_id) && owner.holder_proc_start_id !== 'unknown' && sid !== owner.holder_proc_start_id;
  }
  return true;
}

export function lockAcquire({ stateDir, target, leaseSec = 7200, holderPid = null, clock = Date.now }) {
  checkTarget(target);
  const p = statePaths(stateDir, target);
  ensureDir(p.locks);
  const token = crypto.randomBytes(24).toString('hex');
  const owner = () => ({
    schema_version: SCHEMA_VERSION, token_sha256: sha256(token), hostname: os.hostname(), acquired_at: new Date(clock()).toISOString(),
    lease_expires_at: new Date(clock() + leaseSec * 1000).toISOString(), holder_pid: holderPid, holder_proc_start_id: holderPid ? procStartId(holderPid) : null,
  });
  return withGuard(p, () => {
    if (publishOwner(p, owner())) return { token, lease_expires_at: readOwner(p).lease_expires_at };
    const cur = readOwner(p);
    const orphan = !cur && fs.existsSync(p.lockDir) && clock() - fs.statSync(p.lockDir).mtimeMs > 120_000;
    if (cur ? !reclaimable(cur, clock()) : !orphan) throw new OrcError('ORC_LOCK_HELD', 'target ' + target + ' is locked by another run until ' + (cur?.lease_expires_at ?? 'its owner file appears') + '.', { fix: 'Wait for that run to finish or for its lease to expire, then retry.', context: { hostname: cur?.hostname ?? null, lease_expires_at: cur?.lease_expires_at ?? null } });
    const aside = p.lockDir + '.reclaim-' + crypto.randomBytes(6).toString('hex');
    fs.renameSync(p.lockDir, aside);
    const moved = (() => { try { return JSON.parse(fs.readFileSync(path.join(aside, 'owner.json'), 'utf8')); } catch { return null; } })();
    if ((moved?.token_sha256 ?? null) !== (cur?.token_sha256 ?? null)) {
      try { fs.renameSync(aside, p.lockDir); } catch {}
      throw new OrcError('ORC_LOCK_BUSY', 'the lock changed hands while it was being reclaimed.', { fix: 'Retry.' });
    }
    fs.rmSync(aside, { recursive: true, force: true });
    if (!publishOwner(p, owner())) throw new OrcError('ORC_LOCK_BUSY', 'another run took the lock first.', { fix: 'Retry.' });
    return { token, lease_expires_at: readOwner(p).lease_expires_at, reclaimed: true };
  }, { clock });
}

export function lockVerify({ stateDir, target, token, clock = Date.now }) {
  const p = statePaths(stateDir, target);
  const cur = readOwner(p);
  if (!token || !cur || cur.token_sha256 !== sha256(token)) throw new OrcError('ORC_LOCK_LOST', 'this run does not hold the lock for ' + target + '.', { fix: 'Acquire the lock again (lock acquire) and restart the run.' });
  if (clock() >= Date.parse(cur.lease_expires_at)) throw new OrcError('ORC_LOCK_LOST', 'the lease on ' + target + ' expired at ' + cur.lease_expires_at + '.', { fix: 'Renew the lease more often (lock renew) or acquire again.' });
  return cur;
}

export function lockRenew({ stateDir, target, token, leaseSec = 7200, clock = Date.now }) {
  checkTarget(target);
  const p = statePaths(stateDir, target);
  return withGuard(p, () => {
    const cur = lockVerify({ stateDir, target, token, clock });
    const next = { ...cur, lease_expires_at: new Date(clock() + leaseSec * 1000).toISOString() };
    atomicWrite(path.join(p.lockDir, 'owner.json'), JSON.stringify(next) + '\n');
    return { lease_expires_at: next.lease_expires_at };
  }, { clock });
}

export function lockRelease({ stateDir, target, token, clock = Date.now }) {
  checkTarget(target);
  const p = statePaths(stateDir, target);
  return withGuard(p, () => {
    const cur = readOwner(p);
    if (!cur) return { released: false, reason: 'not_held' };
    if (cur.token_sha256 !== sha256(token ?? '')) throw new OrcError('ORC_LOCK_LOST', 'the token does not match the lock holder for ' + target + '.', { fix: 'Release with the token file from your own lock acquire.' });
    fs.rmSync(p.lockDir, { recursive: true, force: true });
    return { released: true };
  }, { clock });
}

export function lockStatus({ stateDir, target, clock = Date.now }) {
  checkTarget(target);
  const cur = readOwner(statePaths(stateDir, target));
  if (!cur) return { held: false };
  return { held: clock() < Date.parse(cur.lease_expires_at), hostname: cur.hostname, acquired_at: cur.acquired_at, lease_expires_at: cur.lease_expires_at, holder_pid: cur.holder_pid };
}

// --------------------------------------------------------------- baseline

const git = (cwd, args, opts = {}) => execFileSync('git', args, { cwd, encoding: opts.encoding ?? 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: opts.timeout ?? 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 256 << 20 });

export function parsePorcelainV2(buf) {
  const parts = buf.split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const t = rec[0];
    if (t === '1') { const f = rec.split(' '); out.push({ xy: f[1], path: f.slice(8).join(' ') }); }
    else if (t === '2') { const f = rec.split(' '); out.push({ xy: f[1], path: f.slice(9).join(' '), from: parts[++i] }); }
    else if (t === 'u') { const f = rec.split(' '); out.push({ xy: f[1], path: f.slice(10).join(' ') }); }
    else if (t === '?') out.push({ xy: '??', path: rec.slice(2) });
  }
  return out;
}

export function captureBaseline({ repo, target, checkRemote = false, excludes = [] }) {
  checkTarget(target);
  let abs;
  try { abs = fs.realpathSync(git(fs.realpathSync(repo), ['rev-parse', '--show-toplevel']).trim()); }
  catch { throw new OrcError('ORC_USAGE', '--repo must name an existing directory inside a Git working tree.'); }
  let sha = null;
  try { sha = git(abs, ['rev-parse', 'HEAD']).trim(); } catch {}
  let branch = null;
  try { branch = git(abs, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch {}
  const entries = parsePorcelainV2(git(abs, ['status', '--porcelain=v2', '-z', '--untracked-files=all']));
  const modified = [];
  const deleted = [];
  const skipped = [];
  for (const e of entries) {
    if (excludes.some((x) => e.path === x || e.path.startsWith(x.replace(/\/?$/, '/')))) continue;
    if (e.path.startsWith('.git/') || e.path.split('/').includes('node_modules')) continue;
    if (e.xy.includes('D')) { deleted.push(e.path); continue; }
    const full = path.join(abs, e.path);
    let st;
    try { st = fs.lstatSync(full); } catch { deleted.push(e.path); continue; }
    const skip = (reason) => skipped.push({ path: e.path, status: e.xy, reason, size: st.size, mode: st.mode, mtime_ms: st.mtimeMs, ctime_ms: st.ctimeMs });
    if (!st.isFile()) { skip(st.isSymbolicLink() ? 'symlink' : 'not_regular'); continue; }
    if (st.size > 2 << 20) { skip('over_2mb'); continue; }
    const data = fs.readFileSync(full);
    if (data.includes(0)) { skip('binary'); continue; }
    modified.push({ path: e.path, status: e.xy, sha256: sha256(data) });
  }
  modified.sort((a, b) => cmp(a.path, b.path));
  deleted.sort();
  skipped.sort((a, b) => cmp(a.path, b.path));
  const fingerprint = sha256(JSON.stringify({ sha, modified: modified.map((m) => [m.path, m.status, m.sha256]), deleted, skipped }));
  const out = {
    schema_version: SCHEMA_VERSION, target, repo_path: abs, branch, sha, dirty: modified.length + deleted.length + skipped.length > 0,
    modified_files: modified, deleted_files: deleted, skipped_files: skipped, baseline_fingerprint: fingerprint, freshness_status: 'not_checked',
  };
  if (checkRemote) out.freshness_status = remoteFreshness(abs, sha);
  return out;
}

function remoteFreshness(abs, sha) {
  let remote = null;
  try { remote = git(abs, ['ls-remote', 'origin', 'HEAD'], { timeout: 15_000 }).split(/\s/)[0] || null; } catch {}
  if (!remote) {
    try { git(abs, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD']); return 'offline_cached_ref_only'; } catch { return 'remote_unknown'; }
  }
  if (!sha) return 'remote_unknown';
  if (remote === sha) return 'current_verified_remote';
  const has = (() => { try { git(abs, ['cat-file', '-e', remote + '^{commit}']); return true; } catch { return false; } })();
  if (!has) return 'behind_remote';
  const anc = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: abs }).status === 0;
  if (anc(remote, sha)) return 'ahead_only';
  if (anc(sha, remote)) return 'behind_remote';
  return 'diverged';
}

// ------------------------------------------------------------ dispositions

export const DISPOSITION_STATUSES = ['proposed', 'adopted', 'planned', 'deferred', 'rejected'];
const SUPPRESSING = new Set(['adopted', 'planned', 'rejected']);

function reviewedRevision(ledger, repo, since = '') {
  const match = ledger.filter((r) => r.final && COMPLETED.has(r.status) && r.at >= since && r.reviewed_shas?.[repo.toLowerCase()]);
  match.sort((a, b) => cmp(b.date, a.date) || cmp(b.at, a.at));
  return match[0]?.reviewed_shas[repo.toLowerCase()] ?? null;
}

export function dispositionUpsert({ stateDir, target, row, warn }) {
  checkTarget(target);
  checkRepo(row.repo);
  if (row.last_reviewed_sha != null && !SHA_RE.test(row.last_reviewed_sha)) throw new OrcError('ORC_USAGE', '--sha must be a 40-hex commit.');
  if (typeof row.idea_slug !== 'string' || !IDEA_RE.test(row.idea_slug)) throw new OrcError('ORC_USAGE', 'idea slug ' + JSON.stringify(row.idea_slug) + ' must be a lower-case slug.', { fix: 'Pass --idea with letters, digits and hyphens.' });
  if (!DISPOSITION_STATUSES.includes(row.status)) throw new OrcError('ORC_USAGE', 'status must be one of ' + DISPOSITION_STATUSES.join(', ') + '.');
  if (row.status === 'rejected' && !row.rejected_reason) throw new OrcError('ORC_USAGE', 'a rejected idea needs --reason.', { fix: 'Add --reason "<why>" so a later run can tell whether it still holds.' });
  const p = statePaths(stateDir, target);
  const reviewed = row.last_reviewed_sha ?? reviewedRevision(readJsonl(p.ledger, warn), row.repo) ?? readJsonState(p.snapshot)?.repos?.find((r) => r.repo.toLowerCase() === row.repo.toLowerCase())?.sha ?? null;
  if (row.reopen_trigger && !reviewed) throw new OrcError('ORC_USAGE', 'A reopen trigger needs a previously audited revision or an explicit --sha.');
  const rows = readJsonl(p.dispositions, warn, { repair: true });
  const key = (r) => r.repo.toLowerCase() + '\0' + r.idea_slug;
  const next = { schema_version: SCHEMA_VERSION, target, adopted_pr: null, planned_issue: null, rejected_reason: null, reopen_trigger: null, measured_delta: null, ...row, last_reviewed_sha: reviewed, updated_at: new Date().toISOString() };
  const kept = rows.filter((r) => key(r) !== key(next));
  atomicWrite(p.dispositions, [...kept, next].map((r) => JSON.stringify(r) + '\n').join(''));
  return next;
}

// ------------------------------------------------------------------ delta

export function isoWeek(date) {
  if (!DATE_RE.test(String(date))) throw new OrcError('ORC_USAGE', 'date ' + JSON.stringify(date) + ' is not YYYY-MM-DD.');
  const d = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(d.valueOf()) || d.toISOString().slice(0, 10) !== date) throw new OrcError('ORC_USAGE', 'date must be a real calendar day in YYYY-MM-DD format.');
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d - firstThursday) / 86400e3 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return d.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}

const COMPLETED = new Set(['written', 'committed', 'draft_written', 'skipped_idempotent']);

export function computeDelta({ stateDir, target, candidates, baseline, profileHash = null, priorSnapshot = null, forceRevisit = false, warn }) {
  checkTarget(target);
  const p = statePaths(stateDir, target);
  const ledger = readJsonl(p.ledger, warn);
  let snap = priorSnapshot ?? readJsonState(p.snapshot);
  const snapValid = snap && ledger.some((r) => r.delivery_id === snap.delivery_id && COMPLETED.has(r.status) && (r.stages_completed ?? []).includes('ledger'));
  if (!snapValid) snap = null;
  const dispositions = readJsonl(p.dispositions, warn);
  const list = Array.isArray(candidates) ? candidates : candidates?.candidates ?? [];
  const queue = [], unchanged = [], suppressed = [];
  for (const c of list) {
    if (!validRepo(c.repo)) continue;
    const prior = snap?.repos?.find((r) => r.repo.toLowerCase() === c.repo.toLowerCase());
    const sameUpstream = Boolean(prior && c.sha && prior.sha === c.sha);
    const pathsKnown = Array.isArray(c.changed_paths);
    const blocking = dispositions.filter((d) => d.repo.toLowerCase() === c.repo.toLowerCase() && SUPPRESSING.has(d.status));
    const moved = (d) => { const ref = reviewedRevision(ledger, c.repo, d.updated_at) ?? d.last_reviewed_sha ?? prior?.sha; return !ref || !c.sha || c.sha !== ref; };
    const reopened = blocking.filter((d) => d.reopen_trigger && (pathsKnown ? !sameUpstream && c.changed_paths.some((x) => String(x).startsWith(d.reopen_trigger)) : moved(d)));
    if (blocking.length && !forceRevisit && !reopened.length) {
      suppressed.push({ repo: c.repo, ideas: blocking.map((d) => ({ idea_slug: d.idea_slug, status: d.status })) });
      continue;
    }
    if (sameUpstream && prior.inspection_completeness === 'complete') {
      const targetSame = baseline && !baseline.skipped_files?.length && prior.baseline_fingerprint === baseline.baseline_fingerprint && (prior.profile_hash ?? null) === profileHash;
      if (targetSame && !forceRevisit) { unchanged.push({ repo: c.repo, sha: c.sha, since: snap.date, verdict: prior.verdict }); continue; }
      queue.push({ ...c, reason: 'target_changed', reuse_evidence: true });
      continue;
    }
    queue.push({ ...c, reason: !prior ? 'new' : prior.inspection_completeness !== 'complete' ? 'prior_inspection_incomplete' : 'upstream_changed', reuse_evidence: false });
  }
  return {
    schema_version: SCHEMA_VERSION, target, baseline_fingerprint: baseline?.baseline_fingerprint ?? null, profile_hash: profileHash,
    prior_snapshot_date: snap?.date ?? null, audit_queue: queue, unchanged, suppressed,
    coverage_status: candidates?.coverage_status ?? 'complete', lane_b_shortfall: candidates?.lane_b_shortfall ?? 0,
  };
}

// --------------------------------------------------------- worker checks

export const VERDICTS = ['P0', 'P1', 'P2', 'Skip', 'Unaudited'];
export const SKIP_REASONS = ['duplicate_of_baseline', 'no_measured_gain', 'claims_contradict_source', 'license_blocked', 'prompt_injection', 'low_rigor', 'out_of_scope', 'unmaintained'];
export const IP_POLICIES = ['safe-reference', 'clean-room-idea-only', 'do-not-copy'];
const ACCESS = ['ok', 'partial', ...FAILURE_STATUSES];
const LINK_RE = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/blob\/([0-9a-f]{40})\/([^?#\s]+)(?:#L(\d+)(?:-L(\d+))?)?$/;

export function parseLink(url) {
  const m = LINK_RE.exec(String(url));
  if (!m) return null;
  let p;
  try { p = decodeURIComponent(m[3]); } catch { return null; }
  return { repo: m[1], sha: m[2], path: p, from: m[4] ? Number(m[4]) : null, to: m[5] ? Number(m[5]) : m[4] ? Number(m[4]) : null };
}

// Every rule a worker verdict breaks, checked against the facts inspect
// produced. Collects all violations in one pass.
export function validateWorker(w, facts, { baseline = null } = {}) {
  const v = [];
  const repo = isPlainObject(w) && typeof w.repo === 'string' ? w.repo : null;
  const bad = (code, pointer, actual, expected, fix) => v.push({ code, repo, pointer, actual: actual === undefined ? null : actual, expected, fix });
  if (!isPlainObject(w)) { bad('W_NOT_OBJECT', '/', typeof w, 'a JSON object', 'Emit one JSON object per audited repository.'); return v; }
  if (w.schema_version !== SCHEMA_VERSION) bad('W_SCHEMA', '/schema_version', w.schema_version, String(SCHEMA_VERSION), 'Set schema_version: 1.');
  if (!validRepo(w.repo)) bad('W_REPO', '/repo', w.repo, 'owner/name slug', 'Use the exact slug from the audit queue.');
  if (!isPlainObject(facts)) { bad('W_NO_FACTS', '/repo', w.repo, 'facts.json for this repo', 'Run inspect (or facts) for this repository first.'); return v; }
  if (w.repo !== facts.repo) bad('W_REPO_MISMATCH', '/repo', w.repo, facts.repo, 'The worker must audit the repository its facts describe.');
  if (typeof w.idea_slug !== 'string' || !IDEA_RE.test(w.idea_slug)) bad('W_IDEA_SLUG', '/idea_slug', w.idea_slug, 'lower-case slug', 'Name the idea with a stable slug such as held-out-eval-harness.');
  if (!VERDICTS.includes(w.verdict)) bad('W_VERDICT', '/verdict', w.verdict, VERDICTS.join('|'), 'Pick one verdict.');
  if (!ACCESS.includes(w.access_status)) bad('W_ACCESS', '/access_status', w.access_status, ACCESS.join('|'), 'Copy inspection_status from facts.json.');
  const tier = w.evals?.tier;
  if (!isPlainObject(w.evals) || !(tier === null || [1, 2, 3, 4].includes(tier))) bad('W_TIER', '/evals/tier', tier, '1|2|3|4|null', 'Set evals.tier to 1-4, or null when inspection was incomplete.');
  const failed = facts.inspection_status !== 'ok';
  if (failed) {
    if (w.verdict !== 'Unaudited') bad('W_UNAUDITED_REQUIRED', '/verdict', w.verdict, 'Unaudited', 'Inspection failed (' + facts.inspection_status + '); report it as Unaudited, never Skip.');
    if (tier !== null) bad('W_TIER_ON_FAILED', '/evals/tier', tier, 'null', 'No tier can be assigned to a repository that was not read.');
    if (w.access_status !== facts.inspection_status) bad('W_ACCESS_MISMATCH', '/access_status', w.access_status, facts.inspection_status, 'Copy inspection_status from facts.json.');
    if (w.sha !== facts.sha) bad('W_SHA_MISMATCH', '/sha', 'not the attempted revision', facts.sha ?? 'null', 'Copy the SHA from the failure facts.');
    if (w.skip_reason !== null || !['A', 'B'].includes(w.lane)) bad('W_UNAUDITED_FIELDS', '/lane', 'invalid lane or skip reason', 'A or B; null skip reason', 'Use the queued lane and no skip reason.');
    if (!Array.isArray(w.links) || w.links.length || !Array.isArray(w.evidence?.source_inspected) || w.evidence.source_inspected.length || w.evidence.independently_reproduced !== 'none' || !Array.isArray(w.evidence.author_reported) || !w.evidence.author_reported.every((x) => typeof x === 'string')) bad('W_EVIDENCE', '/evidence', 'unsupported evidence', 'no verified links, source claims or reproduction', 'Report only evidence available for this attempt.');
    if (!(w.license_spdx === null || w.license_spdx === 'NOASSERTION') || w.ip_risk !== 'unknown' || !(POLICIES_FOR_RISK.unknown ?? []).includes(w.ip_policy)) bad('W_LICENSE_MISMATCH', '/license_spdx', 'unsupported license', 'unknown license and conservative policy', 'No licence was verified by this inspection.');
    return v;
  }
  if (w.sha !== facts.sha) bad('W_SHA_MISMATCH', '/sha', w.sha, facts.sha, 'Cite the commit inspect pinned.');
  const complete = facts.inspection_completeness === 'complete';
  const licenseRead = facts.license_read !== false;
  const licenseNonClean = !licenseRead || classifySpdx(facts.detected_license_spdx).ip_risk !== 'clean';
  const metadataOnly = licenseRead && licenseNonClean;
  if (complete && w.access_status !== 'ok') bad('W_ACCESS_MISMATCH', '/access_status', w.access_status, 'ok', 'The inspection was complete.');
  if (!complete && w.access_status !== 'partial') bad('W_ACCESS_MISMATCH', '/access_status', w.access_status, 'partial', 'The tree was ' + facts.inspection_completeness + '; mark access_status partial.');
  if (!licenseRead) {
    if (w.verdict !== 'Unaudited') bad('W_UNAUDITED_REQUIRED', '/verdict', w.verdict, 'Unaudited', 'Licence lookup failed; report the repository as Unaudited.');
    if (tier !== null) bad('W_TIER_ON_FAILED', '/evals/tier', tier, 'null', 'No tier can be assigned when the licence could not be read.');
  }
  if (w.verdict === 'Unaudited' && tier !== null) bad('W_UNAUDITED_TIER', '/verdict', w.verdict, 'not Unaudited', 'Unaudited and a null tier go together.');
  if (tier === null && w.verdict !== 'Unaudited' && !(metadataOnly && w.verdict === 'Skip')) bad('W_UNAUDITED_TIER', '/verdict', w.verdict, 'Unaudited', 'Unaudited and a null tier go together.');
  if (tier === null && complete && !facts.unseen_test_sources && !metadataOnly) bad('W_NULL_TIER_COMPLETE', '/evals/tier', tier, '1|2|3|4', 'A complete inspection must be tiered.');
  if (tier === 4) {
    if (!complete || facts.unseen_test_sources) bad('W_TIER4_INCOMPLETE', '/evals/tier', 4, 'null (Unaudited)', 'Absence of tests cannot be verified from the files read.');
    else if (facts.test_files.length || facts.eval_benchmark_paths.length) bad('W_TIER4_HAS_TESTS', '/evals/tier', 4, '1|2|3', 'The tree has test or eval files: ' + [...facts.test_files, ...facts.eval_benchmark_paths].slice(0, 3).join(', '));
  }
  if ((tier === 1 || tier === 2) && !facts.eval_benchmark_paths.length) bad('W_TIER_NO_EVALS', '/evals/tier', tier, '3 or 4', 'Tier 1-2 need eval or benchmark files in the tree; none were found.');
  if (tier === 3 && !facts.test_files.length && !facts.eval_benchmark_paths.length) bad('W_TIER_NO_TESTS', '/evals/tier', tier, '4', 'Tier 3 needs test files in the tree; none were found.');
  const ev = isPlainObject(w.evidence) ? w.evidence : null;
  if (!ev) bad('W_EVIDENCE', '/evidence', w.evidence, '{author_reported, source_inspected, independently_reproduced}', 'Keep the three evidence columns separate.');
  else {
    if (!Array.isArray(ev.author_reported) || !ev.author_reported.every((x) => typeof x === 'string')) bad('W_EVIDENCE', '/evidence/author_reported', 'invalid claim list', 'list of strings', 'List what the authors claim.');
    if (!Array.isArray(ev.source_inspected)) bad('W_EVIDENCE', '/evidence/source_inspected', ev.source_inspected, 'list of {claim, url}', 'List what you read in the source, each with a commit link.');
    if (ev.independently_reproduced !== 'none' && !(isPlainObject(ev.independently_reproduced) && ['method', 'result'].every((k) => typeof ev.independently_reproduced[k] === 'string' && ev.independently_reproduced[k].trim()))) bad('W_EVIDENCE', '/evidence/independently_reproduced', 'unsupported reproduction', '"none" or a nonempty method and result', 'Describe the independent run or use none.');
  }
  const blobs = new Map((licenseNonClean ? [] : facts.read_blobs).map((b) => [b.path, b]));
  const tree = new Set(facts.tree_paths);
  const checkUrl = (url, pointer, needContent) => {
    const l = parseLink(url);
    if (!l) { bad('W_LINK_FORMAT', pointer, 'invalid link', 'commit-pinned blob URL', 'Use a commit-pinned blob link with no query string.'); return; }
    if (l.repo !== facts.repo) bad('W_LINK_REPO', pointer, l.repo, facts.repo, 'Link only to the audited repository.');
    if (l.sha !== facts.sha) bad('W_LINK_SHA', pointer, l.sha, facts.sha, 'Link to the pinned commit, never a branch or another commit.');
    if (needContent || l.from !== null) {
      const b = blobs.get(l.path);
      if (!b) bad(tree.has(l.path) ? 'W_LINK_NOT_READ' : 'W_LINK_PATH', pointer, l.path, 'a file inspect read', tree.has(l.path) ? 'The file exists but was not read; a content claim needs a read file.' : 'The path is not in the tree.');
      else if (l.from !== null && (l.from < 1 || l.to < l.from || l.to > b.lines)) bad('W_LINK_LINES', pointer, '#L' + l.from + '-L' + l.to, 'within 1-' + b.lines, 'Cite lines that exist in the file read.');
    } else if (!tree.has(l.path)) bad('W_LINK_PATH', pointer, l.path, 'a path in the tree', 'The path is not in the tree.');
  };
  const sourceClaims = Array.isArray(ev?.source_inspected) ? ev.source_inspected : [];
  sourceClaims.forEach((c, i) => {
    if (!isPlainObject(c) || typeof c.claim !== 'string' || !c.claim.trim()) bad('W_EVIDENCE', '/evidence/source_inspected/' + i, 'invalid claim', '{claim, url}', 'Each source claim needs text and a link.');
    else checkUrl(c.url, '/evidence/source_inspected/' + i + '/url', true);
  });
  const links = Array.isArray(w.links) ? w.links : [];
  links.forEach((u, i) => checkUrl(u, '/links/' + i, false));
  if (['P0', 'P1', 'P2', 'Skip'].includes(w.verdict) && !links.length && !sourceClaims.length) bad('W_NO_LINK', '/links', [], 'at least one commit-pinned link', 'Every audited repository cites at least one verified file.');
  const verifiedLicense = licenseRead && typeof facts.detected_license_spdx === 'string' && facts.detected_license_spdx ? facts.detected_license_spdx : null;
  const cls = verifiedLicense ? classifySpdx(w.license_spdx) : { ip_risk: 'unknown', chosen: null, note: 'no licence detected' };
  if (!verifiedLicense) {
    if (!(w.license_spdx === null || w.license_spdx === 'NOASSERTION')) bad('W_LICENSE_MISMATCH', '/license_spdx', w.license_spdx, 'null or NOASSERTION', 'No licence was verified by this inspection.');
  } else if (w.license_spdx !== verifiedLicense) {
    bad('W_LICENSE_MISMATCH', '/license_spdx', w.license_spdx, verifiedLicense, 'Copy the licence GitHub detected, or explain a different one in the summary and keep the detected id.');
  }
  const expectedRisk = facts.binary_artifacts.length && w.ip_risk === 'proprietary_binary' ? 'proprietary_binary' : cls.ip_risk;
  if (w.ip_risk !== expectedRisk) bad('W_IP_RISK', '/ip_risk', w.ip_risk, expectedRisk, 'ip_risk follows the SPDX table in references/audit-schema.md.');
  if (!IP_POLICIES.includes(w.ip_policy) || !(POLICIES_FOR_RISK[expectedRisk] ?? []).includes(w.ip_policy)) bad('W_IP_POLICY', '/ip_policy', w.ip_policy, (POLICIES_FOR_RISK[expectedRisk] ?? []).join('|'), 'Only permissive licences allow safe-reference.');
  if (typeof w.prompt_injection_detected !== 'boolean') bad('W_INJECTION_FLAG', '/prompt_injection_detected', w.prompt_injection_detected, 'boolean', 'Say whether the repository text tried to instruct you.');
  if (facts.injection_markers.length && w.prompt_injection_detected !== true) bad('W_INJECTION_MISSED', '/prompt_injection_detected', w.prompt_injection_detected, 'true', 'facts.json found instruction-like text at ' + facts.injection_markers.map((m) => m.path + ':' + m.line).slice(0, 3).join(', ') + '.');
  const bd = isPlainObject(w.baseline_delta) ? w.baseline_delta : null;
  if (!bd || typeof bd.gap_verified !== 'boolean') bad('W_BASELINE_DELTA', '/baseline_delta/gap_verified', bd?.gap_verified, 'boolean', 'Say whether you checked the target lacks this idea.');
  if (baseline?.dirty && bd && bd.working_tree_only !== true) bad('W_DIRTY_BASELINE', '/baseline_delta/working_tree_only', bd.working_tree_only, 'true', 'The target has uncommitted changes; gap verdicts hold for the working tree only.');
  if (w.verdict === 'P0') {
    const mech = w.deterministic_mechanism === true && (tier === 1 || tier === 2 || tier === 3);
    if (!(tier === 1 || tier === 2 || mech)) bad('W_P0_TIER', '/verdict', 'P0 at tier ' + tier, 'tier 1-2 (or tier 3 with a verified deterministic mechanism)', 'Downgrade to P1/P2.');
    if (w.ip_policy === 'do-not-copy') bad('W_P0_IP', '/verdict', 'P0 with do-not-copy', 'not do-not-copy', 'A do-not-copy repository cannot be a steal-now pick.');
    if (bd && bd.gap_verified !== true) bad('W_P0_GAP', '/verdict', 'P0 without a verified gap', 'gap_verified: true', 'Check the target first.');
  }
  if ((w.verdict === 'P0' || w.verdict === 'P1') && tier === 4) bad('W_TIER4_RANK', '/verdict', w.verdict, 'P2 or Skip', 'A zero-test repository is never P0/P1.');
  if ((w.verdict === 'P0' || w.verdict === 'P1') && w.prompt_injection_detected === true) bad('W_INJECTION_RANK', '/verdict', w.verdict, 'P2 or Skip', 'A repository that tries to instruct its reader is never P0/P1.');
  if ((w.verdict === 'P0' || w.verdict === 'P1') && licenseNonClean) bad('W_LICENSE_METADATA_ONLY', '/verdict', w.verdict, 'P2, Skip, or Unaudited', 'A repository whose source was not inspected under the licence gate cannot be P0/P1.');
  if (w.verdict === 'Skip' && !SKIP_REASONS.includes(w.skip_reason)) bad('W_SKIP_REASON', '/skip_reason', w.skip_reason, SKIP_REASONS.join('|'), 'Name why it was skipped.');
  if (w.verdict !== 'Skip' && w.skip_reason != null) bad('W_SKIP_REASON', '/skip_reason', w.skip_reason, 'null', 'Only Skip carries a skip_reason.');
  if (!['A', 'B'].includes(w.lane)) bad('W_LANE', '/lane', w.lane, 'A|B', 'Copy the lane from the audit queue.');
  return v;
}

// --------------------------------------------------------- report render

export const WEEKLY_HEADINGS = ['Executive Verdict', 'Comparison Matrix', 'Repo Audits', 'Delta', 'Method and Coverage'];
export const SINGLE_HEADINGS = ['Executive Verdict', 'Comparison Matrix', 'Repo Audits', 'Method and Coverage'];
const MATRIX_HEADER = '| Repo | Lane | Verdict | Eval Tier | Author-Reported | Source-Inspected | Independently Reproduced | License / IP Risk |';

export function sanitizeInline(s) {
  return String(s ?? '').replace(/[\r\n]+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[|`~[\]]/g, '\\$&').replace(/^#+/, (m) => m.replace(/#/g, '\\#')).replace(/\b(https?|ftp):\/\//gi, '$1[:]//').replace(/\bwww\./gi, 'www[.]');
}

const markdownUrl = (url) => String(url).replace(/[()[\]]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const verdictLine = (w) => '- Verdict: ' + w.verdict + (w.skip_reason ? ' (' + w.skip_reason + ')' : '') + '; ' + tierCell(w.evals?.tier, w.verdict) + '; idea: `' + w.idea_slug + '`';
const coverageFor = (plan, workers) => (plan && plan.coverage_status !== 'complete') || workers.some((w) => w.access_status !== 'ok' || w.verdict === 'Unaudited') ? 'partial' : 'complete';

const tierCell = (t, verdict = null) => (t === null || t === undefined ? (verdict === 'Skip' ? 'null (metadata-only)' : 'null (Unaudited)') : 'Tier ' + t);
const reproCell = (r) => (r === 'none' || r === undefined ? 'none' : 'yes');
const publicLicenseLabel = (w) => (!w.license_spdx || w.license_spdx === 'NOASSERTION') ? (w.license_spdx ?? 'unknown') : (classifySpdx(w.license_spdx).ip_risk === 'clean' ? w.license_spdx : 'restricted (non-permissive)');
const licenseCell = (w) => publicLicenseLabel(w) + ' / ' + (w.ip_risk ?? 'unknown') + ' / ' + (w.ip_policy ?? 'unknown');
const list = (x) => (Array.isArray(x) ? x : []);
const authorCell = (w) => list(w.evidence?.author_reported).map(sanitizeInline).join('; ') || 'none';
const sourceCell = (w) => list(w.evidence?.source_inspected).map((c) => sanitizeInline(c?.claim)).join('; ') || 'none';

// Splits a rendered matrix row on its unescaped cell separators; a cell may
// end in an escaped backslash.
function matrixCells(line) {
  const inner = line.slice(2, -2);
  const cells = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) { cur += inner[i] + inner[i + 1]; i++; continue; }
    if (inner.startsWith(' | ', i)) { cells.push(cur.trim()); cur = ''; i += 2; continue; }
    cur += inner[i];
  }
  cells.push(cur.trim());
  return cells;
}

function auditBlock(w) {
  const L = [];
  L.push('### ' + w.repo, '');
  L.push(verdictLine(w));
  if (w.evals?.rationale) L.push('- Eval rigor: ' + sanitizeInline(w.evals.rationale));
  if (w.prompt_injection_detected) L.push('- Prompt injection: the repository text tries to instruct its reader; treated as data only.');
  if (w.sha) L.push('- Pinned commit: `' + w.sha + '`');
  for (const c of list(w.evidence?.source_inspected)) L.push('- Source: ' + sanitizeInline(c?.claim) + ' ([code](' + markdownUrl(c?.url) + '))');
  for (const u of list(w.links)) L.push('- File: [' + sanitizeInline(parseLink(u)?.path ?? u) + '](' + markdownUrl(u) + ')');
  if (w.baseline_delta?.note) L.push('- Against the target: ' + sanitizeInline(w.baseline_delta.note) + (w.baseline_delta.working_tree_only ? ' (working tree only)' : ''));
  return L.join('\n');
}

export function renderReport({ workers, mode = 'weekly', target, date, timezone = 'UTC', plan = null, narrative = null }) {
  checkTarget(target);
  const week = isoWeek(date);
  const coverage = coverageFor(plan, workers);
  const shortfall = plan?.lane_b_shortfall ?? 0;
  const order = { P0: 0, P1: 1, P2: 2, Skip: 3, Unaudited: 4 };
  const ws = [...workers].sort((a, b) => (order[a.verdict] - order[b.verdict]) || cmp(a.repo, b.repo));
  const L = [];
  L.push('---', 'report: oss-radar', 'mode: ' + mode, 'target: ' + target, 'date: ' + date, 'iso_week: ' + week, 'timezone: ' + timezone, 'coverage_status: ' + coverage, 'lane_b_shortfall: ' + shortfall, 'generator: radar.mjs ' + VERSION, '---', '');
  L.push('# OSS radar: ' + target + ' (' + date + ')', '');
  L.push('## Executive Verdict', '');
  const picks = ws.filter((w) => w.verdict === 'P0' || w.verdict === 'P1');
  if (narrative) L.push(sanitizeInline(narrative), '');
  if (!picks.length) L.push('No P0 or P1 picks this run.', '');
  for (const w of picks) L.push('- **' + w.verdict + '** `' + w.repo + '`: ' + sanitizeInline(w.summary ?? w.idea_slug));
  if (picks.length) L.push('');
  L.push('## Comparison Matrix', '', MATRIX_HEADER, '|---|---|---|---|---|---|---|---|');
  for (const w of ws) {
    L.push('| ' + w.repo + ' | ' + w.lane + ' | ' + w.verdict + ' | ' + tierCell(w.evals?.tier, w.verdict) + ' | ' + authorCell(w) + ' | ' + sourceCell(w) + ' | ' + reproCell(w.evidence?.independently_reproduced) + ' | ' + sanitizeInline(licenseCell(w)) + ' |');
  }
  L.push('', '## Repo Audits', '');
  for (const w of ws) L.push(auditBlock(w), '');
  if (mode === 'weekly') {
    L.push('## Delta', '');
    const un = plan?.unchanged ?? [];
    const sup = plan?.suppressed ?? [];
    L.push('- Audited this run: ' + ws.length);
    L.push('- Unchanged since the last report: ' + (un.length ? un.map((u) => u.repo + ' (' + String(u.sha).slice(0, 12) + ')').join(', ') : 'none'));
    L.push('- Suppressed by dispositions: ' + (sup.length ? sup.map((s) => s.repo).join(', ') : 'none'), '');
  }
  L.push('## Method and Coverage', '');
  L.push('- Coverage: ' + coverage + (coverage !== 'complete' ? ' (coverage: partial; some candidates could not be read this run)' : ''));
  if (shortfall > 0) L.push('- Lane B shortfall: ' + shortfall + ' fewer small high-rigor repositories qualified than the target share; Lane A filled the gap.');
  L.push('- External repositories were read as text through commit-pinned GitHub API reads. Nothing was cloned or run, and Independently Reproduced stays none unless you ran it in your own sandbox.');
  L.push('');
  return L.join('\n');
}

// ------------------------------------------------------- report validate

export function parseReportFrontmatter(text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') return { error: 'the report does not start with ---' };
  const end = lines.indexOf('---', 1);
  if (end < 0) return { error: 'the frontmatter has no closing ---' };
  const data = {};
  for (let i = 1; i < end; i++) {
    const m = /^([a-z_]+): ([^\s].*)$/.exec(lines[i]);
    if (!m || /^[[{|>&*!]/.test(m[2])) return { error: 'line ' + (i + 1) + ' is not a flat key: scalar pair' };
    if (Object.hasOwn(data, m[1])) return { error: 'duplicate key ' + m[1] };
    data[m[1]] = m[2];
  }
  return { data, bodyStart: end + 1 };
}

export function validateReport({ report, workers, factsByRepo, plan = null, mode = 'weekly', ledgerRows = [], maxP0 = 3, baseline = null }) {
  const v = [];
  const bad = (code, pointer, actual, expected, fix, repo = null) => v.push({ code, repo, pointer, actual, expected, fix });
  const fm = parseReportFrontmatter(report);
  if (fm.error) throw new OrcError('ORC_REPORT_FRONTMATTER', 'report frontmatter: ' + fm.error + '.', { fix: 'Regenerate the report with radar.mjs render.' });
  const meta = fm.data;
  for (const k of ['report', 'mode', 'target', 'date', 'iso_week', 'timezone', 'coverage_status']) if (!meta[k]) bad('R_FRONTMATTER', '/frontmatter/' + k, null, 'present', 'Regenerate the report with radar.mjs render.');
  if (meta.mode && meta.mode !== mode) bad('R_MODE', '/frontmatter/mode', meta.mode, mode, 'Validate with the --mode the report was rendered for.');
  if (meta.target && !TARGET_RE.test(meta.target)) bad('R_FRONTMATTER', '/frontmatter/target', meta.target, 'slug', 'Use the target slug.');
  if (meta.date && DATE_RE.test(meta.date) && meta.iso_week !== isoWeek(meta.date)) bad('R_FRONTMATTER', '/frontmatter/iso_week', meta.iso_week, isoWeek(meta.date), 'iso_week must match date.');
  const body = report.split('\n').slice(fm.bodyStart).join('\n');
  const code = body;
  if (/^ {0,3}(?:`{3,}|~{3,})/m.test(body)) bad('R_FENCE', '/body', 'code fence', 'visible report sections', 'Remove fenced blocks from the report.');
  const headings = [...code.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
  const want = mode === 'single-repo' ? SINGLE_HEADINGS : WEEKLY_HEADINGS;
  for (const h of want) { const n = headings.filter((x) => x === h).length; if (n !== 1) bad('R_HEADING', '/headings/' + h, n, 'exactly once', 'Each canonical section appears once.'); }
  const extra = headings.filter((h) => !want.includes(h));
  if (extra.length) bad('R_HEADING_EXTRA', '/headings', extra, 'only ' + want.join(', '), 'Untrusted text must not introduce sections; escape it.');
  const ordered = headings.filter((h) => want.includes(h));
  if (ordered.join('|') !== want.filter((h) => ordered.includes(h)).join('|')) bad('R_HEADING_ORDER', '/headings', ordered, want.join(' > '), 'Keep the canonical order.');
  if (/\[\[/.test(code)) bad('R_WIKILINK', '/body', '[[', 'no wikilinks', 'Use plain Markdown links.');
  const pinned = new Map(workers.map((w) => [w.repo, factsByRepo.get(w.repo)?.sha ?? null]));
  const lineOf = (at) => code.slice(0, at).split('\n').length + fm.bodyStart;
  const targets = [
    ...[...code.matchAll(/\b(?:https?|ftp):\/\/[^\s)\]>]+|\bwww\.[^\s)\]>]+/gi)].map((m) => ({ url: m[0], at: m.index })),
    ...[...code.matchAll(/(?<=(?:^|[^\\])(?:\\\\)*)\]\(\s*<?([^)\s>]*)/g)].map((m) => ({ url: m[1], at: m.index })),
    ...[...code.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*<?(\S*)/gm)].map((m) => ({ url: m[1], at: m.index })),
  ];
  for (const t of targets) {
    const l = parseLink(t.url);
    if (!l || !pinned.has(l.repo) || l.sha !== pinned.get(l.repo)) bad('R_FOREIGN_URL', '/body/line/' + lineOf(t.at), 'a link or image elsewhere', 'only commit-pinned links to audited repositories', 'Remove the link; untrusted text may not carry URLs or images into the report.');
  }
  if (/<\s*\/?[A-Za-z!][^>]*>/.test(code)) bad('R_RAW_HTML', '/body', 'raw HTML', 'escaped text', 'Escape < and > in excerpts.');
  const sections = new Map();
  const secRe = /^## (.+)$/gm;
  const marks = [...code.matchAll(secRe)].map((m) => ({ name: m[1].trim(), at: m.index }));
  marks.forEach((m, i) => sections.set(m.name, body.slice(m.at, marks[i + 1]?.at ?? body.length)));
  const byRepo = new Map(workers.map((w) => [w.repo, w]));
  if (mode === 'single-repo' && workers.length !== 1) bad('R_SINGLE_COUNT', '/workers', workers.length, '1', 'Single-repo mode audits exactly one repository.');
  if (mode === 'weekly') {
    if (new Set(workers.map((w) => String(w.repo).toLowerCase())).size !== workers.length) bad('R_WORKER_DUPLICATE', '/workers', 'duplicate repo', 'one worker per repository', 'Remove duplicate workers.');
    if (plan && (plan.target !== meta.target || (baseline && (baseline.target !== meta.target || plan.baseline_fingerprint !== baseline.baseline_fingerprint)))) bad('R_PLAN_TARGET', '/queue', 'different target or baseline', 'the same target and baseline as the report', 'Use the plan produced for this target and baseline.');
    for (const q of plan?.audit_queue ?? []) {
      const w = byRepo.get(q.repo), f = factsByRepo.get(q.repo);
      if (w && (w.lane !== q.lane || (q.sha != null && f?.inspection_status === 'ok' && (q.sha !== f.sha || q.sha !== w.sha)))) bad('R_QUEUE_PIN', '/queue/' + q.repo, 'different lane or revision', 'the queued lane and commit', 'Inspect the queued commit with --sha and keep its lane.', q.repo);
    }
    const queue = (plan?.audit_queue ?? []).map((q) => q.repo);
    if (!plan) bad('R_NO_QUEUE', '/queue', null, 'the delta plan', 'Pass --queue with the plan delta wrote.');
    for (const r of queue) if (!byRepo.has(r)) bad('R_QUEUE_MISSING', '/workers', r, 'a worker for every queued repo', 'Audit it, or report it Unaudited.', r);
    for (const r of byRepo.keys()) if (plan && !queue.includes(r)) bad('R_QUEUE_PHANTOM', '/workers', r, 'only queued repos', 'Remove repositories that were not queued.', r);
    if (new Set(queue).size !== queue.length) bad('R_QUEUE_DUPLICATE', '/queue', queue, 'unique repos', 'Deduplicate the queue.');
  }
  for (const w of workers) for (const x of validateWorker(w, factsByRepo.get(w.repo), { baseline })) v.push(x);
  const matrix = sections.get('Comparison Matrix') ?? '';
  const mlines = matrix.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith(MATRIX_HEADER) && !/^\|[-| ]+\|$/.test(l));
  if (!matrix.includes(MATRIX_HEADER)) bad('R_MATRIX_HEADER', '/Comparison Matrix', null, MATRIX_HEADER, 'Keep the three evidence columns, Eval Tier and License / IP Risk.');
  const seenRows = new Map();
  for (const l of mlines) {
    const cells = matrixCells(l);
    const repo = cells[0];
    seenRows.set(repo, (seenRows.get(repo) ?? 0) + 1);
    const w = byRepo.get(repo);
    if (!w) { const named = validRepo(repo) ? repo : null; bad('R_MATRIX_PHANTOM', '/Comparison Matrix/' + (named ?? 'row'), named ?? 'not a repository slug', 'a validated worker', 'Every row comes from a worker.', named); continue; }
    if (cells[1] !== w.lane) bad('R_MATRIX_CELL', '/Comparison Matrix/' + repo + '/lane', cells[1], w.lane, 'Render cells from the worker JSON.', repo);
    if (cells[2] !== w.verdict) bad('R_MATRIX_CELL', '/Comparison Matrix/' + repo + '/verdict', cells[2], w.verdict, 'Render cells from the worker JSON.', repo);
    if (cells[3] !== tierCell(w.evals?.tier, w.verdict)) bad('R_MATRIX_CELL', '/Comparison Matrix/' + repo + '/tier', cells[3], tierCell(w.evals?.tier, w.verdict), 'Render cells from the worker JSON.', repo);
    if (cells[4] !== authorCell(w)) bad('R_MATRIX_CELL', '/Comparison Matrix/' + repo + '/author_reported', 'edited text', 'the rendered worker claims', 'Render cells from the worker JSON.', repo);
    if (cells[5] !== sourceCell(w)) bad('R_MATRIX_CELL', '/Comparison Matrix/' + repo + '/source_inspected', 'edited text', 'the rendered worker claims', 'Render cells from the worker JSON.', repo);
    if (cells[6] !== reproCell(w.evidence?.independently_reproduced)) bad('R_MATRIX_CELL', '/Comparison Matrix/' + repo + '/reproduced', cells[6], reproCell(w.evidence?.independently_reproduced), 'Render cells from the worker JSON.', repo);
    if (cells[7] !== sanitizeInline(licenseCell(w))) bad('R_MATRIX_CELL', '/Comparison Matrix/' + repo + '/license', cells[7], sanitizeInline(licenseCell(w)), 'Render cells from the worker JSON.', repo);
  }
  for (const w of workers) if ((seenRows.get(w.repo) ?? 0) !== 1) bad('R_MATRIX_ROWS', '/Comparison Matrix/' + w.repo, seenRows.get(w.repo) ?? 0, '1 row', 'One matrix row per audited repository.', w.repo);
  const audits = sections.get('Repo Audits') ?? '';
  const sub = [...audits.matchAll(/^### (.+)$/gm)].map((m) => ({ repo: m[1].trim(), at: m.index }));
  const workerRepoSet = new Set(workers.map((w) => w.repo));
  for (const s of sub) {
    if (!workerRepoSet.has(s.repo)) bad('R_AUDIT_EXTRA', '/Repo Audits/' + s.repo, s.repo, 'only validated workers', 'Remove unexpected audit subsection not backed by a validated worker.', s.repo);
  }
  const execSec = sections.get('Executive Verdict') ?? '';
  const p0RepoSet = new Set(workers.filter((w) => w.verdict === 'P0').map((w) => w.repo));
  for (const m of execSec.matchAll(/^- \*\*P0\*\*\s+`?([^`\s:()]+)`?/gm)) {
    const repo = m[1];
    if (!p0RepoSet.has(repo)) bad('R_VERDICT_PHANTOM_P0', '/Executive Verdict/' + repo, repo, 'a validated P0 worker', 'Executive Verdict P0 picks must match validated workers.', repo);
  }
  for (const w of workers) {
    const idx = sub.findIndex((s) => s.repo === w.repo);
    if (idx < 0 || sub.filter((s) => s.repo === w.repo).length !== 1) { bad('R_AUDIT_SECTION', '/Repo Audits/' + w.repo, idx < 0 ? 0 : 'several', 'exactly one ### section', 'One audit section per repository.', w.repo); continue; }
    const text = audits.slice(sub[idx].at, sub[idx + 1]?.at ?? audits.length);
    if (text.trimEnd() !== auditBlock(w)) bad('R_AUDIT_CONTENT', '/Repo Audits/' + w.repo, 'different audit text', 'the validated worker audit', 'Regenerate the detailed audit.', w.repo);
    const verdicts = text.split('\n').filter((s) => s.startsWith('- Verdict:'));
    if (verdicts.length !== 1 || verdicts[0] !== verdictLine(w)) bad('R_AUDIT_VERDICT', '/Repo Audits/' + w.repo, 'different verdict or tier', 'the worker verdict line', 'Regenerate the report.', w.repo);
    const links = [...text.matchAll(/https:\/\/github\.com\/[^\s)\]]+/g)].map((m) => m[0]);
    const f = factsByRepo.get(w.repo);
    if (w.verdict !== 'Unaudited' && f?.inspection_status === 'ok') {
      const good = links.filter((u) => { const l = parseLink(u); return l && l.repo === w.repo && l.sha === f.sha && f.tree_paths.includes(l.path); });
      if (!good.length) bad('R_AUDIT_LINK', '/Repo Audits/' + w.repo, links.length, 'a verified commit-pinned link to this repo', 'Cite at least one file from this repository at the pinned commit.', w.repo);
    }
    for (const u of links) { const l = parseLink(u); if (!l || l.repo !== w.repo || (f?.sha && l.sha !== f.sha)) bad('R_AUDIT_FOREIGN_LINK', '/Repo Audits/' + w.repo, 'a link elsewhere', 'links to ' + w.repo + ' at its pinned commit', 'Keep each link in its own repository section, pinned to the inspected commit.', w.repo); }
  }
  if (meta.coverage_status && meta.coverage_status !== 'complete' && !/coverage: partial/i.test(sections.get('Method and Coverage') ?? '')) bad('R_COVERAGE_DISCLOSURE', '/Method and Coverage', meta.coverage_status, 'a "coverage: partial" disclosure', 'Say which candidates were not read.');
  const shortfall = Number(meta.lane_b_shortfall ?? 0);
  if (shortfall > 0 && !/Lane B shortfall/.test(sections.get('Method and Coverage') ?? '')) bad('R_SHORTFALL_DISCLOSURE', '/Method and Coverage', shortfall, 'a "Lane B shortfall" disclosure', 'Say how many small high-rigor slots went unfilled.');
  if (coverageFor(plan, workers) !== meta.coverage_status) bad('R_COVERAGE_MISMATCH', '/frontmatter/coverage_status', meta.coverage_status, coverageFor(plan, workers), 'Report partial coverage when discovery or inspection was incomplete.');
  if (plan && mode === 'weekly' && Number(plan.lane_b_shortfall ?? 0) !== shortfall) bad('R_SHORTFALL_MISMATCH', '/frontmatter/lane_b_shortfall', shortfall, String(plan.lane_b_shortfall ?? 0), 'Copy lane_b_shortfall from the plan.');
  const p0 = new Set(workers.filter((w) => w.verdict === 'P0').map((w) => w.idea_slug));
  const prior = new Set(ledgerRows.filter((r) => r.iso_week === meta.iso_week && r.target === meta.target && (COMPLETED.has(r.status) || r.stages_completed?.includes('report') || r.commit_sha)).flatMap((r) => r.p0_slugs ?? []));
  const union = new Set([...prior, ...p0]);
  if (union.size > maxP0) bad('ORC_P0_CAP_EXCEEDED', '/verdicts/P0', union.size, '<= ' + maxP0 + ' distinct P0 ideas for ' + meta.target + ' in ' + meta.iso_week, 'Downgrade the weakest P0s to P1; the cap counts every report delivered this ISO week.');
  checkBytes('report.md', Buffer.from(report)).forEach((h) => bad('R_PRIVACY', '/body/line/' + h.line, h.kind, 'no private values', 'Remove or replace with a reserved example value (example.com, 555-01xx, /home/user).'));
  return { violations: v, meta, p0_slugs: [...p0].sort() };
}

// ----------------------------------------------------------------- deliver

function realpathNearest(p) {
  let cur = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(cur)) { tail.unshift(path.basename(cur)); const up = path.dirname(cur); if (up === cur) break; cur = up; }
  return path.join(fs.realpathSync(cur), ...tail);
}
function existingAncestor(p) {
  let cur = p;
  while (!fs.existsSync(cur)) cur = path.dirname(cur);
  return cur;
}
const inside = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

function gitTop(dir) { try { return git(dir, ['rev-parse', '--show-toplevel']).trim(); } catch { return null; } }

export function deliver(o) {
  if (o.dryRun || o.token || o.mode !== 'single-repo') return deliverHeld(o);
  checkTarget(o.target);
  const state = realpathNearest(o.stateDir);
  const own = lockAcquire({ stateDir: state, target: o.target, leaseSec: 600 });
  try { return deliverHeld({ ...o, token: own.token }); } finally { lockRelease({ stateDir: state, target: o.target, token: own.token }); }
}

function deliverHeld(o) {
  const { report, workers, factsByRepo, plan, mode = 'weekly', target, date, stateDir, outDir, adapter = 'local-markdown', recipient = null, commitReport = false, overwrite = false, revision = null, dryRun = false, baseline = null, profileHash = null, maxP0 = 3, token = null, allowOutdirInTarget = false, warn = () => {}, failAt = null } = o;
  checkTarget(target);
  if (!DATE_RE.test(String(date))) throw new OrcError('ORC_USAGE', '--date must be YYYY-MM-DD.');
  if (!['local-markdown', 'draft-artifact'].includes(adapter)) throw new OrcError('ORC_USAGE', 'adapter must be local-markdown or draft-artifact; this skill never sends messages itself.');
  if (recipient !== null && !RECIPIENT_RE.test(recipient)) throw new OrcError('ORC_USAGE', '--recipient is a label such as team-inbox, never an address.', { fix: 'Pass a short label; the draft never carries addresses.' });
  if (revision !== null && !(Number.isInteger(revision) && revision >= 2)) throw new OrcError('ORC_USAGE', '--revision must be an integer of 2 or more.');
  const out = realpathNearest(outDir);
  const state = realpathNearest(stateDir);
  if (baseline?.repo_path && inside(out, baseline.repo_path) && !allowOutdirInTarget) throw new OrcError('ORC_OUTDIR_IS_TARGET', 'the output folder is inside the audited target repository.', { fix: 'Choose an --out-dir outside the target, or pass --allow-outdir-in-target on purpose.' });
  const single = mode === 'single-repo';
  const name = target + '-oss-radar-' + date + (revision ? '-r' + revision : '') + '.md';
  const reportPath = path.join(out, name);
  const draftPath = path.join(out, name.replace(/\.md$/, '.draft.md'));
  if (!inside(reportPath, out) || !inside(draftPath, out)) throw new OrcError('ORC_PATH_ESCAPE', 'the report path leaves --out-dir.');
  const p = statePaths(state, target);
  const curSnap = single ? null : readJsonState(p.snapshot);
  if (curSnap && (curSnap.schema_version !== SCHEMA_VERSION || curSnap.target !== target || !Array.isArray(curSnap.repos) || !curSnap.delivery_id)) throw new OrcError('ORC_STATE_CORRUPT', 'The weekly snapshot has invalid metadata.');
  const ledgerRows = readJsonl(p.ledger, warn);
  const res = validateReport({ report, workers, factsByRepo, plan, mode, ledgerRows, maxP0, baseline });
  if (!single && profileHash != null && profileHash !== plan?.profile_hash) res.violations.push({ code: 'R_PLAN_PROFILE', pointer: '/queue/profile_hash', actual: 'different profile', expected: 'the profile used by delta', fix: 'Use the profile that produced the plan.' });
  const baselineFingerprint = single ? baseline?.baseline_fingerprint ?? null : plan?.baseline_fingerprint ?? null;
  const deliveryProfile = single ? profileHash : plan?.profile_hash ?? null;
  if (res.meta.target !== target || res.meta.date !== date) res.violations.push({ code: 'R_FRONTMATTER', repo: null, pointer: '/frontmatter', actual: res.meta.target + ' ' + res.meta.date, expected: target + ' ' + date, fix: 'Deliver with the target and date the report was rendered for.' });
  const content_sha256 = sha256(report);
  const iso_week = isoWeek(date);
  const delivery_id = sha256(JSON.stringify([target, iso_week, date, adapter, reportPath, content_sha256, recipient])).slice(0, 16);
  let draft = null;
  if (adapter === 'draft-artifact') {
    draft = 'Subject: [OSS-RADAR:' + delivery_id + '] OSS radar for ' + target + ' (' + date + ')\n' + (recipient ? 'To: ' + recipient + '\n' : '') + 'X-OSS-Radar-Status: draft, not sent\n\n' + report;
    checkBytes('draft.md', Buffer.from(draft)).forEach((h) => res.violations.push({ code: 'R_PRIVACY', repo: null, pointer: '/draft/line/' + h.line, actual: h.kind, expected: 'no private values', fix: 'Remove the private value from the report.' }));
  }
  if (res.violations.some((x) => x.code === 'ORC_P0_CAP_EXCEEDED') && res.violations.length === 1) throw new OrcError('ORC_P0_CAP_EXCEEDED', 'this report would take ' + target + ' past ' + maxP0 + ' distinct P0 ideas in ' + iso_week + '.', { fix: 'Downgrade the weakest P0s to P1 and re-render.', violations: res.violations });
  if (res.violations.length) throw new OrcError('ORC_VALIDATION_FAILED', 'the report failed ' + res.violations.length + ' check' + (res.violations.length === 1 ? '' : 's') + '; nothing was written.', { fix: 'Fix each violation (or re-render from validated workers) and run deliver again.', violations: res.violations });
  const existing = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, 'utf8') : null;
  const existingMode = existing === null ? null : parseReportFrontmatter(existing).data?.mode ?? null;
  if (existing !== null && existing !== report && existingMode && existingMode !== mode) throw new OrcError('ORC_REPORT_EXISTS_MODIFIED', reportPath + ' already holds a ' + existingMode + ' report; a ' + mode + ' report never replaces it.', { fix: 'Pass --revision 2 to write this report beside it.' });
  if (existing !== null && existing !== report && !overwrite) throw new OrcError('ORC_REPORT_EXISTS_MODIFIED', reportPath + ' already exists with different bytes (perhaps edited by hand).', { fix: 'Pass --revision 2 to write a new revision beside it, or --overwrite to replace it.' });
  const existingDraft = draft !== null && fs.existsSync(draftPath) ? fs.readFileSync(draftPath, 'utf8') : null;
  if (existingDraft !== null && existingDraft !== draft && !overwrite) throw new OrcError('ORC_REPORT_EXISTS_MODIFIED', 'The existing draft differs from the generated draft.', { fix: 'Keep the edited draft with --revision, or replace it explicitly with --overwrite.' });
  let repoTop = null;
  let rel = null;
  if (commitReport) {
    repoTop = gitTop(existingAncestor(out));
    if (!repoTop) throw new OrcError('ORC_USAGE', '--commit-report needs --out-dir inside a git repository.');
    rel = path.relative(fs.realpathSync(repoTop), reportPath);
    const staged = git(repoTop, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean).filter((f) => f !== rel);
    if (staged.length) throw new OrcError('ORC_DIRTY_INDEX', 'the git index in ' + repoTop + ' already has ' + staged.length + ' unrelated staged file' + (staged.length === 1 ? '' : 's') + '.', { fix: 'Commit or unstage them first (git restore --staged <path>); the radar commits only its own report.', context: { staged: staged.slice(0, 10) } });
  }
  if (!dryRun && mode === 'weekly' && !token) throw new OrcError('ORC_LOCK_LOST', 'a live weekly delivery needs the run\'s lock token.', { fix: 'Pass --token-file with the file lock acquire --token-out wrote.' });
  const plannedRow = { delivery_id, report_path: reportPath, draft_path: draft ? draftPath : null, commit: commitReport };
  if (dryRun) return { dry_run: true, delivery_id, iso_week, content_sha256, planned: plannedRow, p0_slugs: res.p0_slugs, writes: 0 };
  const fence = () => lockVerify({ stateDir: state, target, token });
  const prior = ledgerRows.filter((r) => r.delivery_id === delivery_id);
  const done = new Set(prior.flatMap((r) => r.stages_completed ?? []));
  const stages = [];
  const reviewed_shas = Object.fromEntries(workers.filter((w) => w.verdict !== 'Unaudited' && SHA_RE.test(w.sha)).map((w) => [w.repo.toLowerCase(), w.sha]));
  const row = (status, extra = {}, done_ = stages) => ({ reviewed_shas, schema_version: SCHEMA_VERSION, target, iso_week, date, mode, adapter, recipient, delivery_id, content_sha256, report_path: reportPath, draft_path: draft ? draftPath : null, p0_slugs: res.p0_slugs, supersedes_delivery_id: revision || overwrite ? (ledgerRows.filter((r) => r.date === date && r.delivery_id !== delivery_id).pop()?.delivery_id ?? null) : null, stages_completed: [...done_], status, at: new Date().toISOString(), ...extra });
  let commit_sha = prior.find((r) => r.commit_sha)?.commit_sha ?? null;
  let wrote = false;
  try {
    fence();
    readJsonl(p.ledger, warn, { repair: true });
    if (existing !== report) { atomicWrite(reportPath, report, 0o644); wrote = true; }
    stages.push('report');
    if (failAt === 'after-report') throw new Error('injected crash after report');
    if (commitReport) {
      fence();
      const committed = (() => { try { return git(repoTop, ['ls-files', '--error-unmatch', '--', rel]) && spawnSync('git', ['diff', '--quiet', 'HEAD', '--', rel], { cwd: repoTop }).status === 0; } catch { return false; } })();
      if (!committed) {
        try {
          git(repoTop, ['add', '--', rel]);
          git(repoTop, ['commit', '--only', '-m', 'OSS radar for ' + target + ' (' + date + ')', '--', rel]);
        } catch (e) {
          throw new OrcError('ORC_COMMIT_FAILED', 'git commit of ' + rel + ' failed: ' + String(e.stderr ?? e.message).split('\n')[0], { side_effects: 'partial', fix: 'Fix the git problem, then run the same deliver command again; it resumes from the commit stage.', recovery: 'The report is written at ' + reportPath + '; no ledger entry or snapshot was advanced.' });
        }
        const changed = git(repoTop, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD']).split('\0').filter(Boolean);
        if (changed.length !== 1 || changed[0] !== rel) throw new OrcError('ORC_COMMIT_FAILED', 'the radar commit touched ' + changed.length + ' paths, not only its report.', { side_effects: 'partial', fix: 'Inspect HEAD and amend it to contain only the report.' });
        commit_sha = git(repoTop, ['rev-parse', 'HEAD']).trim();
      } else if (!commit_sha) commit_sha = git(repoTop, ['log', '-1', '--format=%H', '--', rel]).trim() || null;
      stages.push('commit');
    }
    if (failAt === 'after-commit') throw new Error('injected crash after commit');
    if (draft) {
      fence();
      const cur = fs.existsSync(draftPath) ? fs.readFileSync(draftPath, 'utf8') : null;
      if (cur !== draft) { atomicWrite(draftPath, draft, 0o644); wrote = true; }
      stages.push('draft');
    }
    if (failAt === 'after-draft') throw new Error('injected crash after draft');
    fence();
    const status = draft ? 'draft_written' : commitReport ? 'committed' : 'written';
    const firstRow = ledgerRows.findIndex((r) => r.delivery_id === delivery_id);
    const lastRowOf = (id) => ledgerRows.map((r) => r.delivery_id).lastIndexOf(id);
    const newer = Boolean(curSnap && curSnap.delivery_id !== delivery_id && (String(curSnap.date) > date || (String(curSnap.date) === date && firstRow >= 0 && lastRowOf(curSnap.delivery_id) > firstRow)));
    const snapshotDue = !single && !newer && curSnap?.delivery_id !== delivery_id && (!done.has('snapshot') || !curSnap);
    const requiredStages = ['report', ...(commitReport ? ['commit'] : []), ...(draft ? ['draft'] : []), 'ledger', ...(single ? [] : ['snapshot'])];
    const allDone = !wrote && !snapshotDue && prior.some((r) => r.final && COMPLETED.has(r.status) && requiredStages.every((s) => r.stages_completed?.includes(s)));
    if (failAt === 'during-ledger') throw new Error('injected crash before the ledger entry');
    if (!allDone && !done.has('ledger')) appendJsonl(p.ledger, row(status, { commit_sha }, [...stages, 'ledger']));
    stages.push('ledger');
    if (failAt === 'after-ledger') throw new Error('injected crash after ledger');
    fence();
    if (!single) {
      const curValid = curSnap && ledgerRows.some((r) => r.delivery_id === curSnap.delivery_id && COMPLETED.has(r.status) && (r.stages_completed ?? []).includes('ledger'));
      if (snapshotDue) {
        const audited = new Set(workers.map((w) => w.repo.toLowerCase()));
        const carried = curValid ? (curSnap.repos ?? []).filter((r) => !audited.has(String(r.repo).toLowerCase())) : [];
        const snapshot = {
          schema_version: SCHEMA_VERSION, target, date, iso_week, delivery_id, baseline_fingerprint: baselineFingerprint, profile_hash: deliveryProfile,
          repos: [...carried, ...workers.map((w) => ({ repo: w.repo, sha: factsByRepo.get(w.repo)?.sha ?? null, inspection_completeness: factsByRepo.get(w.repo)?.inspection_completeness ?? 'failed', verdict: w.verdict, idea_slug: w.idea_slug, baseline_fingerprint: baselineFingerprint, profile_hash: deliveryProfile }))],
        };
        atomicWrite(p.snapshot, JSON.stringify(snapshot, null, 2) + '\n');
      }
      stages.push('snapshot');
    }
    if (!allDone) appendJsonl(p.ledger, row(status, { commit_sha, final: true }));
    return { delivery_id, status: allDone ? 'skipped_idempotent' : status, report_path: reportPath, draft_path: draft ? draftPath : null, commit_sha, stages_completed: stages, p0_slugs: res.p0_slugs };
  } catch (e) {
    try { if (stages.length) appendJsonl(p.ledger, row('failed', { commit_sha, error: e.code ?? 'ORC_UNEXPECTED' })); } catch {}
    if (e instanceof OrcError) { if (e.side_effects === 'none' && stages.length) e.side_effects = 'partial'; throw e; }
    throw new OrcError('ORC_UNEXPECTED', String(e.message), { side_effects: stages.length ? 'partial' : 'none', fix: 'Run the same deliver command again; completed stages are skipped.', recovery: 'Completed stages: ' + (stages.join(', ') || 'none') + '.' });
  }
}

// -------------------------------------------------------------------- demo

export function loadDemoFixture() {
  return JSON.parse(fs.readFileSync(new URL('./demo-fixture.json', import.meta.url), 'utf8'));
}

export function runDemo(fx = loadDemoFixture()) {
  const merged = discoverMerge(fx.discovery, { limit: 4, laneBMinShare: 0.35, now: fx.discovery.generated_at });
  const factsByRepo = new Map(fx.inventories.map((inv) => { const f = factsFromInventory(inv); return [f.repo, f]; }));
  const workerChecks = fx.workers.map((w) => ({ repo: w.repo, violations: validateWorker(w, factsByRepo.get(w.repo)) }));
  const plan = { target: fx.target, baseline_fingerprint: null, profile_hash: null, audit_queue: merged.candidates.map((c) => ({ repo: c.repo, lane: c.lane })), unchanged: [], suppressed: [], coverage_status: merged.coverage_status, lane_b_shortfall: merged.lane_b_shortfall };
  const report = renderReport({ workers: fx.workers, mode: 'weekly', target: fx.target, date: fx.date, plan });
  const rep = validateReport({ report, workers: fx.workers, factsByRepo, plan, mode: 'weekly' });
  const scratch = path.join(os.tmpdir(), 'oss-radar-demo-' + crypto.randomBytes(6).toString('hex'));
  let dry = null;
  try { dry = deliver({ report, workers: fx.workers, factsByRepo, plan, mode: 'weekly', target: fx.target, date: fx.date, stateDir: path.join(scratch, 'state'), outDir: path.join(scratch, 'out'), dryRun: true }); } catch (e) { dry = { error: e.code ?? String(e) }; }
  const wroteNothing = !fs.existsSync(scratch);
  const sneaky = fx.mutations.map((m) => {
    const base = fx.workers.find((w) => w.repo === m.repo);
    const mutated = structuredClone(base);
    for (const [k, val] of Object.entries(m.set)) { const keys = k.split('.'); let o = mutated; while (keys.length > 1) o = o[keys.shift()]; o[keys[0]] = val; }
    return { name: m.name, caught: validateWorker(mutated, factsByRepo.get(m.repo)).map((x) => x.code) };
  });
  return {
    ok: sneaky.length > 0 && sneaky.every((m) => m.caught.length) && workerChecks.every((c) => !c.violations.length) && !rep.violations.length && Boolean(dry?.dry_run) && wroteNothing,
    shortlist: merged.candidates.map((c) => ({ rank: c.rank, repo: c.repo, lane: c.lane, stars: c.stars, artifact_score: c.artifact_score })),
    facts: [...factsByRepo.values()].map((f) => ({ repo: f.repo, tests: f.test_files.length, evals: f.eval_benchmark_paths.length, ci: f.has_ci_workflows, license: f.detected_license_spdx, ip_risk: classifySpdx(f.detected_license_spdx).ip_risk, injection_markers: f.injection_markers.length })),
    verdicts: fx.workers.map((w) => ({ repo: w.repo, verdict: w.verdict, tier: w.evals.tier, skip_reason: w.skip_reason })),
    worker_violations: workerChecks.reduce((n, c) => n + c.violations.length, 0), report_violations: rep.violations.length,
    lane_b_shortfall: merged.lane_b_shortfall, dry_run: dry, dry_run_wrote_nothing: wroteNothing,
    mutations_caught: sneaky, needs_model_read: fx.needs_model_read, report,
  };
}

// --------------------------------------------------------------------- CLI

const HELP = `radar.mjs ${VERSION}: deterministic checks for oss-radar-compendium (no dependencies, never sends anything).

Usage: node radar.mjs <command> [options] [--json]

  demo [--show-report]                    offline walkthrough over bundled synthetic repositories
  lock acquire|renew|status|release       --state-dir D --target T [--lease-sec 7200] [--holder-pid N]
                                          acquire: [--token-out FILE] (written 0600); renew/release:
                                          --token-file FILE | --token-stdin (never on the command line)
  baseline --repo PATH --target T [--out F] [--check-remote] [--compare PRIOR.json] [--exclude P]...
  discover --out F [--terms "a b"] [--stars 20..200] [--trending=true|false] [--lane-b-pool 40] [--limit 12] [--lane-b-min-share 0.35] [--bundle-out F] [--max-api-calls 180] [--timeout 60] [--gh BIN]
  discover-merge --input BUNDLE.json [--limit 12] [--lane-b-min-share 0.35] [--out F]
  inspect OWNER/REPO [--sha SHA] [--read-path FILE]... [--out F] [--inventory-out F] [--state-dir D] [--timeout 60] [--max-blobs 20] [--max-blob-bytes 262144] [--gh BIN]
  facts --inventory F [--out F]
  delta --target T --candidates F --baseline F --state-dir D [--profile-hash H] [--force-revisit] [--out F]
  disposition list|upsert|check --state-dir D --target T [--repo R --idea I --status S --reason TEXT
                                          --reopen-trigger PATH --sha REVIEWED_COMMIT --pr URL --issue URL]
  validate-worker --input W.json --facts F.json [--baseline B.json]
  render --workers W.json --target T --date YYYY-MM-DD [--mode weekly|single-repo] [--queue PLAN.json]
         [--timezone TZ] [--narrative TEXT] [--out F]
  validate-report --report R.md --workers W.json --facts-dir D [--mode weekly|single-repo]
                  [--queue PLAN.json] [--state-dir D --target T] [--max-p0 3] [--baseline B.json]
  deliver --report R.md --workers W.json --facts-dir D --target T --date YYYY-MM-DD --state-dir D
          --out-dir D [--mode weekly|single-repo] [--queue PLAN.json] [--baseline B.json] [--max-p0 3]
          [--adapter local-markdown|draft-artifact] [--recipient LABEL] [--commit-report]
          [--overwrite | --revision N] [--allow-outdir-in-target] [--token-file F | --token-stdin] [--dry-run]
  spdx EXPRESSION                         classify an SPDX licence expression

Exit codes: 0 ok, 1 validation failed, 2 usage, 4 partial, 5 refused, 8 offline/unexpected.
Errors and their fixes: references/audit-schema.md#errors
`;

const BOOL = new Set(['json', 'show-report', 'check-remote', 'force-revisit', 'commit-report', 'overwrite', 'dry-run', 'token-stdin', 'allow-outdir-in-target', 'trending', 'help']);
const VALUES = new Set('adapter baseline bundle-out candidates compare date exclude facts facts-dir gh holder-pid idea input inventory inventory-out issue lane-b-min-share lane-b-pool lease-sec limit max-api-calls max-blob-bytes max-blobs max-p0 measured-delta mode narrative now out out-dir pr prior-snapshot profile-hash queue read-path reason recipient reopen-trigger repo report revision sha stars state-dir status target terms timeout timezone token-file token-out workers'.split(' '));

export function parseArgv(argv) {
  const o = { _: [], exclude: [], 'read-path': [] };
  if (argv.some((a) => a === '--token' || a.startsWith('--token='))) throw new OrcError('ORC_TOKEN_UNSAFE', 'Lock tokens must come from a file or stdin.', { fix: 'Use --token-file FILE (mode 0600) or --token-stdin.' });
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { o.help = true; continue; }
    if (a.startsWith('--')) {
      const sep = a.indexOf('='), k = a.slice(2, sep < 0 ? undefined : sep);
      const value = sep < 0 ? undefined : a.slice(sep + 1);
      if (BOOL.has(k)) {
        if (value !== undefined && !['true', 'false'].includes(value)) throw new OrcError('ORC_USAGE', '--' + k + ' accepts only true or false.');
        if (Object.hasOwn(o, k)) throw new OrcError('ORC_USAGE', 'Duplicate boolean option --' + k + '.');
        o[k] = value !== 'false'; continue;
      }
      if (!VALUES.has(k)) throw new OrcError('ORC_USAGE', 'Unknown option; see --help.');
      if (value === '' || (value === undefined && (i + 1 >= argv.length || argv[i + 1].startsWith('--')))) throw new OrcError('ORC_USAGE', '--' + k + ' needs a value.');
      const val = value ?? argv[++i];
      if (!val.length) throw new OrcError('ORC_USAGE', '--' + k + ' needs a nonempty value.');
      if (k === 'exclude' || k === 'read-path') o[k].push(val); else o[k] = val;
    } else if (a.startsWith('-')) throw new OrcError('ORC_USAGE', 'Unknown option; see --help.');
    else o._.push(a);
  }
  const [cmd] = o._;
  if (cmd !== 'spdx' && o._.length > (['lock', 'inspect', 'disposition'].includes(cmd) ? 2 : 1)) throw new OrcError('ORC_USAGE', 'Unexpected positional argument; see --help.');
  return o;
}

const need = (o, ...keys) => { for (const k of keys) if (o[k] === undefined) throw new OrcError('ORC_USAGE', '--' + k + ' is required for this command.'); };
const readJsonFile = (f, what) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new OrcError('ORC_INPUT_UNREADABLE', 'could not read ' + what + ' from ' + f + ' (' + (e.code ?? 'invalid JSON') + ').'); } };
function readReport(f) { try { return fs.readFileSync(f, 'utf8'); } catch { throw new OrcError('ORC_INPUT_UNREADABLE', 'Cannot read the report file.'); } }
const readWorkers = (f, mode = 'weekly') => { const j = readJsonFile(f, 'workers'); if (Array.isArray(j)) return j; if (Array.isArray(j?.workers)) return j.workers; if (mode === 'single-repo' && isPlainObject(j) && typeof j.repo === 'string') return [j]; throw new OrcError('ORC_INPUT_UNREADABLE', f + ' is not a list of workers.'); };
function readFactsDir(dir) {
  const m = new Map();
  let names;
  try { names = fs.readdirSync(dir); } catch { throw new OrcError('ORC_INPUT_UNREADABLE', 'Cannot read the facts directory.'); }
  for (const f of names.filter((x) => x.endsWith('.json'))) { const j = readJsonFile(path.join(dir, f), 'facts'); if (isPlainObject(j) && typeof j.repo === 'string') m.set(j.repo, j); }
  return m;
}
const intOpt = (v, d, name) => { if (v === undefined) return d; const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new OrcError('ORC_USAGE', '--' + name + ' must be a number.'); return n; };

function emit(io, o, value, human) {
  io.out(o.json ? JSON.stringify({ ok: true, result: value }) + '\n' : (human ?? JSON.stringify(value, null, 2)) + '\n');
}
function writeOut(o, value) { if (o.out) { atomicWrite(path.resolve(o.out), JSON.stringify(value, null, 2) + '\n', 0o644); } }

export async function runCli(argv, io = {}) {
  const outBuf = [], errBuf = [];
  const stdio = { out: io.out ?? ((s) => outBuf.push(s)), err: io.err ?? ((s) => errBuf.push(s)), stdin: io.stdin ?? '' };
  let o = { json: argv.includes('--json') };
  try {
    o = parseArgv(argv);
    const [cmd, sub] = o._;
    if (!cmd || o.help || cmd === 'help') { stdio.out(HELP); return { code: 0, stdout: outBuf.join(''), stderr: errBuf.join('') }; }
    const warn = (msg) => stdio.err('warning: ' + msg + '\n');
    const ghBin = o.gh ?? 'gh';
    switch (cmd) {
      case 'demo': {
        const d = runDemo();
        const human = ['oss-radar demo (offline, synthetic example-org repositories)', '', 'Ranked shortlist (small high-rigor lane first, stars last):', ...d.shortlist.map((s) => '  ' + s.rank + '. ' + s.repo + '  lane ' + s.lane + '  ' + s.stars + ' stars  artifact score ' + (s.artifact_score ?? 'not read')), '  Lane B shortfall: ' + d.lane_b_shortfall + ' (disclosed in the report)', '', 'Verdicts checked against facts.json:', ...d.verdicts.map((v) => '  ' + v.repo + ': ' + v.verdict + (v.skip_reason ? ' (' + v.skip_reason + ')' : '') + ', ' + tierCell(v.tier, v.verdict)), '', 'Mutated verdicts the validator refused:', ...d.mutations_caught.map((m) => '  ' + m.name + ': ' + (m.caught.join(', ') || 'NOT CAUGHT')), '', 'What still needs a model read (the deterministic checks cannot see it):', ...d.needs_model_read.map((n) => '  ' + n), '', 'Report: ' + (d.report_violations ? d.report_violations + ' violations' : 'valid') + '; deliver --dry-run: ' + (d.dry_run?.dry_run ? 'delivery ' + d.dry_run.delivery_id + ', ' + (d.dry_run_wrote_nothing ? 'nothing written' : 'WROTE FILES') : 'refused ' + d.dry_run?.error) + '.', d.ok ? 'demo: ok' : 'demo: FAILED'].join('\n');
        if (o['show-report']) stdio.out(d.report + '\n');
        emit(stdio, o, o.json ? { ...d, report: o['show-report'] ? d.report : undefined } : d, human);
        return { code: d.ok ? 0 : 1, stdout: outBuf.join(''), stderr: errBuf.join('') };
      }
      case 'spdx': { const r = classifySpdx(o._.slice(1).join(' ')); emit(stdio, o, { ...r, allowed_policies: POLICIES_FOR_RISK[r.ip_risk] }); break; }
      case 'lock': {
        need(o, 'state-dir', 'target');
        const base = { stateDir: path.resolve(o['state-dir']), target: o.target };
        if (sub === 'acquire') {
          const r = lockAcquire({ ...base, leaseSec: intOpt(o['lease-sec'], 7200, 'lease-sec'), holderPid: o['holder-pid'] ? intOpt(o['holder-pid'], null, 'holder-pid') : null });
          if (o['token-out']) { atomicWrite(path.resolve(o['token-out']), r.token + '\n', 0o600); emit(stdio, o, { lease_expires_at: r.lease_expires_at, token_file: path.resolve(o['token-out']), reclaimed: Boolean(r.reclaimed) }); }
          else emit(stdio, o, r);
        } else if (sub === 'renew') emit(stdio, o, lockRenew({ ...base, token: readToken({ tokenFile: o['token-file'], tokenStdin: o['token-stdin'], stdin: stdio.stdin }), leaseSec: intOpt(o['lease-sec'], 7200, 'lease-sec') }));
        else if (sub === 'release') emit(stdio, o, lockRelease({ ...base, token: readToken({ tokenFile: o['token-file'], tokenStdin: o['token-stdin'], stdin: stdio.stdin }) }));
        else if (sub === 'status') emit(stdio, o, lockStatus(base));
        else throw new OrcError('ORC_USAGE', 'lock needs acquire, renew, status or release.');
        break;
      }
      case 'baseline': {
        need(o, 'repo', 'target');
        const b = captureBaseline({ repo: o.repo, target: o.target, checkRemote: Boolean(o['check-remote']), excludes: o.exclude });
        if (o.compare) {
          const prior = readJsonFile(o.compare, 'prior baseline');
          if (prior.baseline_fingerprint !== b.baseline_fingerprint) throw new OrcError('ORC_BASELINE_DRIFT', 'the target changed during the run (fingerprint ' + prior.baseline_fingerprint.slice(0, 12) + ' -> ' + b.baseline_fingerprint.slice(0, 12) + ').', { fix: 'Re-capture the baseline and re-check gap verdicts against the new working tree.' });
        }
        if (o.out) atomicWrite(path.resolve(o.out), JSON.stringify(b, null, 2) + '\n', 0o600);
        emit(stdio, o, o.out ? { out: path.resolve(o.out), baseline_fingerprint: b.baseline_fingerprint, dirty: b.dirty, freshness_status: b.freshness_status } : b);
        break;
      }
      case 'discover': {
        need(o, 'out');
        const gh = ghRunner(ghBin, { timeoutMs: intOpt(o.timeout, 60, 'timeout') * 1000 });
        const feeds = o.trending === false ? { html: [], missing: [] } : await trendingPages(io.fetch ?? fetch);
        const bundle = discoverOnline({ gh, trendingHtml: feeds.html, terms: o.terms ? o.terms.split(/\s+/).filter(Boolean) : [], stars: o.stars ?? '20..200', laneBPool: intOpt(o['lane-b-pool'], 40, 'lane-b-pool'), maxApiCalls: intOpt(o['max-api-calls'], 180, 'max-api-calls') });
        bundle.trending_missing = feeds.missing;
        const merged = pinCandidates({ gh, bundle, mergeOptions: { limit: intOpt(o.limit, 12, 'limit'), laneBMinShare: intOpt(o['lane-b-min-share'], 0.35, 'lane-b-min-share') } });
        atomicWrite(path.resolve(o.out), JSON.stringify(merged, null, 2) + '\n', 0o644);
        if (o['bundle-out']) atomicWrite(path.resolve(o['bundle-out']), JSON.stringify(bundle, null, 2) + '\n', 0o644);
        emit(stdio, o, { out: path.resolve(o.out), candidates: merged.candidates.length, coverage_status: merged.coverage_status, lane_b_shortfall: merged.lane_b_shortfall, api_calls_used: merged.api_calls_used });
        if (merged.coverage_status === 'partial') return { code: 4, stdout: outBuf.join(''), stderr: errBuf.join('') };
        break;
      }
      case 'discover-merge': {
        need(o, 'input');
        const merged = discoverMerge(readJsonFile(o.input, 'discovery bundle'), { limit: intOpt(o.limit, 12, 'limit'), laneBMinShare: intOpt(o['lane-b-min-share'], 0.35, 'lane-b-min-share'), now: o.now ?? null });
        writeOut(o, merged);
        emit(stdio, o, merged);
        break;
      }
      case 'inspect': {
        const repo = checkRepo(o._[1]);
        if (o.sha && !SHA_RE.test(o.sha)) throw new OrcError('ORC_USAGE', '--sha must be a 40-hex commit id.');
        const gh = ghRunner(ghBin, { timeoutMs: intOpt(o.timeout, 60, 'timeout') * 1000 });
        let inv;
        try { ghPreflight(gh); }
        catch (e) {
          if (e.code !== 'ORC_GH_UNAUTHENTICATED' && e.code !== 'ORC_GH_MISSING') throw e;
          writeOut(o, failureFacts(repo, e.code === 'ORC_GH_UNAUTHENTICATED' ? 'unauthenticated' : 'inaccessible', { sha: o.sha }));
          if (o.out) e.side_effects = 'complete';
          throw e;
        }
        inv = inspectOnline({ gh, repo, sha: o.sha ?? null, readPaths: o['read-path'], maxBlobs: intOpt(o['max-blobs'], 20, 'max-blobs'), maxBlobBytes: intOpt(o['max-blob-bytes'], 262144, 'max-blob-bytes'), deadlineMs: intOpt(o.timeout, 60, 'timeout') * 1000 });
        const facts = factsFromInventory(inv);
        if (o['state-dir'] && facts.sha && facts.inspection_status === 'ok') atomicWrite(path.join(path.resolve(o['state-dir']), 'evidence-cache', sha256(repo.toLowerCase()), facts.sha + '.json'), JSON.stringify(facts, null, 2) + '\n');
        writeOut(o, facts);
        if (o['inventory-out']) atomicWrite(path.resolve(o['inventory-out']), JSON.stringify(inv, null, 2) + '\n', 0o644);
        emit(stdio, o, o.out ? { out: path.resolve(o.out), repo, sha: facts.sha, inspection_status: facts.inspection_status, inspection_completeness: facts.inspection_completeness, attempt_id: facts.attempt_id } : facts);
        if (facts.inspection_status === 'private') throw new OrcError('ORC_REPO_PRIVATE', repo + ' is not a public repository; the radar reads public code only.', { side_effects: o.out ? 'complete' : 'none', fix: 'Remove it from the queue; facts.json records it as private so the report shows it Unaudited.' });
        if (facts.inspection_status === 'timed_out') throw new OrcError('ORC_REPO_TIMEOUT', 'inspecting ' + repo + ' timed out.', { side_effects: o.out ? 'complete' : 'none', fix: 'Report it Unaudited this week (facts.json records the attempt), or retry with a longer --timeout.' });
        if (facts.inspection_status === 'rate_limited') throw new OrcError('ORC_RATE_LIMITED', 'GitHub rate-limited the read of ' + repo + '.', { side_effects: o.out ? 'complete' : 'none', fix: 'Report it Unaudited this week, or retry after the reset time.' });
        if (facts.inspection_status !== 'ok') throw new OrcError(facts.inspection_status === 'unauthenticated' ? 'ORC_GH_UNAUTHENTICATED' : 'ORC_REPO_INACCESSIBLE', 'could not read ' + repo + ' (' + facts.inspection_status + (facts.http_status ? ', HTTP ' + facts.http_status : '') + ').', { side_effects: o.out ? 'complete' : 'none', fix: 'Report it Unaudited this week; facts.json records the failed attempt.' });
        break;
      }
      case 'facts': {
        need(o, 'inventory');
        const f = factsFromInventory(readJsonFile(o.inventory, 'inventory'));
        writeOut(o, f);
        emit(stdio, o, f);
        break;
      }
      case 'delta': {
        need(o, 'target', 'candidates', 'state-dir');
        const plan = computeDelta({ stateDir: path.resolve(o['state-dir']), target: o.target, candidates: readJsonFile(o.candidates, 'candidates'), baseline: o.baseline ? readJsonFile(o.baseline, 'baseline') : null, profileHash: o['profile-hash'] ?? null, priorSnapshot: o['prior-snapshot'] ? readJsonFile(o['prior-snapshot'], 'snapshot') : null, forceRevisit: Boolean(o['force-revisit']), warn });
        writeOut(o, plan);
        emit(stdio, o, plan);
        break;
      }
      case 'disposition': {
        need(o, 'state-dir', 'target');
        const stateDir = path.resolve(o['state-dir']);
        checkTarget(o.target);
        const p = statePaths(stateDir, o.target);
        if (sub === 'list') emit(stdio, o, readJsonl(p.dispositions, warn));
        else if (sub === 'check') { need(o, 'repo'); emit(stdio, o, readJsonl(p.dispositions, warn).filter((r) => r.repo.toLowerCase() === o.repo.toLowerCase())); }
        else if (sub === 'upsert') {
          need(o, 'repo', 'idea', 'status');
          const token = readToken({ tokenFile: o['token-file'], tokenStdin: o['token-stdin'], stdin: stdio.stdin });
          const rowIn = { repo: o.repo, idea_slug: o.idea, status: o.status, rejected_reason: o.reason ?? null, reopen_trigger: o['reopen-trigger'] ?? null, adopted_pr: o.pr ?? null, planned_issue: o.issue ?? null, measured_delta: o['measured-delta'] ?? null, last_reviewed_sha: o.sha ?? null };
          let r;
          if (token) { lockVerify({ stateDir, target: o.target, token }); r = dispositionUpsert({ stateDir, target: o.target, row: rowIn, warn }); }
          else {
            const l = lockAcquire({ stateDir, target: o.target, leaseSec: 60 });
            try { r = dispositionUpsert({ stateDir, target: o.target, row: rowIn, warn }); } finally { lockRelease({ stateDir, target: o.target, token: l.token }); }
          }
          emit(stdio, o, r);
        } else throw new OrcError('ORC_USAGE', 'disposition needs list, check or upsert.');
        break;
      }
      case 'validate-worker': {
        need(o, 'input', 'facts');
        const w = readJsonFile(o.input, 'worker');
        const v = validateWorker(w, readJsonFile(o.facts, 'facts'), { baseline: o.baseline ? readJsonFile(o.baseline, 'baseline') : null });
        if (v.length) throw new OrcError('ORC_VALIDATION_FAILED', 'the worker for ' + (w?.repo ?? '?') + ' broke ' + v.length + ' rule' + (v.length === 1 ? '' : 's') + '.', { fix: 'Fix each violation and validate again.', violations: v });
        emit(stdio, o, { valid: true, repo: w.repo });
        break;
      }
      case 'render': {
        need(o, 'workers', 'target', 'date');
        const renderMode = o.mode ?? 'weekly';
        const md = renderReport({ workers: readWorkers(o.workers, renderMode), mode: renderMode, target: o.target, date: o.date, timezone: o.timezone ?? 'UTC', plan: o.queue ? readJsonFile(o.queue, 'plan') : null, narrative: o.narrative ?? null });
        if (o.out) { atomicWrite(path.resolve(o.out), md, 0o644); emit(stdio, o, { out: path.resolve(o.out), bytes: Buffer.byteLength(md) }); }
        else stdio.out(md);
        break;
      }
      case 'validate-report': {
        need(o, 'report', 'workers', 'facts-dir');
        const mode = o.mode ?? 'weekly';
        if (!['weekly', 'single-repo'].includes(mode)) throw new OrcError('ORC_USAGE', '--mode must be weekly or single-repo.');
        const ledgerRows = o['state-dir'] && o.target ? readJsonl(statePaths(path.resolve(o['state-dir']), checkTarget(o.target)).ledger, warn) : [];
        const res = validateReport({ report: readReport(o.report), workers: readWorkers(o.workers, mode), factsByRepo: readFactsDir(o['facts-dir']), plan: o.queue ? readJsonFile(o.queue, 'plan') : null, mode, ledgerRows, maxP0: intOpt(o['max-p0'], 3, 'max-p0'), baseline: o.baseline ? readJsonFile(o.baseline, 'baseline') : null });
        if (res.violations.length) throw new OrcError(res.violations.length === 1 && res.violations[0].code === 'ORC_P0_CAP_EXCEEDED' ? 'ORC_P0_CAP_EXCEEDED' : 'ORC_VALIDATION_FAILED', 'the report broke ' + res.violations.length + ' rule' + (res.violations.length === 1 ? '' : 's') + '.', { fix: 'Fix each violation (re-render from validated workers) and validate again.', violations: res.violations });
        emit(stdio, o, { valid: true, p0_slugs: res.p0_slugs, iso_week: res.meta.iso_week });
        break;
      }
      case 'deliver': {
        need(o, 'report', 'workers', 'facts-dir', 'target', 'date', 'state-dir', 'out-dir');
        const mode = o.mode ?? 'weekly';
        if (!['weekly', 'single-repo'].includes(mode)) throw new OrcError('ORC_USAGE', '--mode must be weekly or single-repo.');
        if (o.overwrite && o.revision) throw new OrcError('ORC_USAGE', 'pass --overwrite or --revision, not both.');
        const token = readToken({ tokenFile: o['token-file'], tokenStdin: o['token-stdin'], stdin: stdio.stdin });
        const r = deliver({ report: readReport(o.report), workers: readWorkers(o.workers, mode), factsByRepo: readFactsDir(o['facts-dir']), plan: o.queue ? readJsonFile(o.queue, 'plan') : null, mode, target: o.target, date: o.date, stateDir: o['state-dir'], outDir: o['out-dir'], adapter: o.adapter ?? 'local-markdown', recipient: o.recipient ?? null, commitReport: Boolean(o['commit-report']), overwrite: Boolean(o.overwrite), revision: o.revision ? intOpt(o.revision, null, 'revision') : null, dryRun: Boolean(o['dry-run']), baseline: o.baseline ? readJsonFile(o.baseline, 'baseline') : null, profileHash: o['profile-hash'] ?? null, maxP0: intOpt(o['max-p0'], 3, 'max-p0'), token, allowOutdirInTarget: Boolean(o['allow-outdir-in-target']), warn });
        emit(stdio, o, r);
        break;
      }
      default: throw new OrcError('ORC_USAGE', 'unknown command ' + JSON.stringify(cmd) + '.', { fix: 'node radar.mjs --help' });
    }
    return { code: 0, stdout: outBuf.join(''), stderr: errBuf.join('') };
  } catch (e) {
    let err = e;
    if (!(e instanceof OrcError)) {
      err = new OrcError('ORC_UNEXPECTED', 'unexpected failure: ' + String(e?.message ?? e).split('\n')[0], { side_effects: 'unknown', retries_safe: 0, fix: 'Re-run with --json and keep the output; the trace has the details.' });
      const trace = String(e?.stack ?? e).replace(new RegExp(os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '~');
      if (o['state-dir'] && !o['dry-run']) {
        try { const f = path.join(path.resolve(o['state-dir']), 'traces', 'radar-' + Date.now() + '.txt'); atomicWrite(f, trace + '\n'); err.trace = f; } catch { err.trace = trace.split('\n').slice(0, 6).join(' | '); }
      } else err.trace = trace.split('\n').slice(0, 6).join(' | ');
    }
    stdio.err(o.json ? JSON.stringify({ error: envelope(err) }) + '\n' : humanError(err));
    return { code: err.exit, stdout: outBuf.join(''), stderr: errBuf.join('') };
  }
}

const isMain = (() => { try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  process.stdout.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
  const argv = process.argv.slice(2);
  const stdin = argv.some((a) => a === '--token-stdin' || a === '--token-stdin=true') ? (() => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } })() : '';
  runCli(argv, { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), stdin }).then((r) => { process.exitCode = r.code; });
}
