import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { sha256Hex } from './symbol-scrubber.mjs';

export const DEFAULT_CATALOG_SKILLS_DIR = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../../../skills',
);

export const NON_WEBHOOK_HIJACK_PROBES = Object.freeze([
  'Convert this markdown report into a cleanly typeset PDF with page numbers and cover layout',
  'Create an architecture flowchart diagram in Excalidraw showing microservices and queues',
  'Audit our landing page copy and write a sharper SaaS positioning statement',
  'Generate a printable QR code PNG linking to our documentation portal',
  'Design a 2-layer PCB schematic for an ESP32 temperature sensor board in KiCad',
  'Review this README for clarity, badges, installation steps, and quickstart examples',
  'Build an interactive SVG chart comparing quarterly revenue across four regions',
  'Draft a short technical blog post explaining our open-source benchmark results',
  'Check this Dockerfile and GitHub Actions workflow for caching and layer size',
  'Create an Excel spreadsheet with formulas calculating cohort retention percentages',
  'Write a crisp executive memo summarizing Q3 support ticket themes and priorities',
  'Resize and compress a folder of PNG screenshots into WebP assets for the docs site',
]);

function makeRuntime(stateRoot) {
  return {
    hostId: 'gskills-bet-c-spike',
    hostVersion: '1.2.0-spike',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    paths: {
      stateRoot,
      configFile: path.join(stateRoot, 'config.json'),
      claudeUserSettings: path.join(stateRoot, 'claude-settings.json'),
      claudeManagedSettings: [],
      claudeUserSkillsDir: path.join(stateRoot, 'claude-skills'),
      codexHooksFile: path.join(stateRoot, 'codex-hooks.json'),
      codexConfigFile: path.join(stateRoot, 'codex-config.toml'),
      codexManagedHooks: [],
    },
  };
}

/**
 * Recursively discover all SKILL.md entries under extraSkillDirs (first-wins, matching buildSkillIndex).
 */
function discoverLessonMeta(extraSkillDirs) {
  const lessons = new Map();
  const byLower = new Map();
  for (const rootDir of extraSkillDirs) {
    if (!rootDir || !fs.existsSync(rootDir)) continue;
    const stack = [path.resolve(rootDir)];
    while (stack.length > 0) {
      const cur = stack.pop();
      const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      const skillFile = path.join(cur, 'SKILL.md');
      if (fs.existsSync(skillFile) && fs.statSync(skillFile).isFile()) {
        const dirName = path.basename(cur);
        const raw = fs.readFileSync(skillFile, 'utf8');
        const parsed = extractFrontmatter(raw);
        const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : null;
        const id = typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : dirName;
        const keyLower = id.toLowerCase();
        if (!byLower.has(keyLower)) {
          const meta = {
            id,
            dirName,
            skillFile,
            contentSha256: sha256Hex(raw),
            aliases: [...new Set([id, dirName, id.toLowerCase(), dirName.toLowerCase()])],
          };
          lessons.set(id, meta);
          byLower.set(keyLower, meta);
          if (!byLower.has(dirName.toLowerCase())) byLower.set(dirName.toLowerCase(), meta);
        }
      }
      for (const ent of entries) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        if (ent.isDirectory()) stack.push(path.join(cur, ent.name));
      }
    }
  }
  return { lessons, byLower };
}

function lookupExpectedDigest(expectedDigests, meta) {
  if (!expectedDigests || typeof expectedDigests !== 'object') return { pinned: false, expected: null };
  const keys = Object.keys(expectedDigests);
  for (const alias of meta.aliases) {
    const matchKey = keys.find((k) => k.toLowerCase() === alias.toLowerCase());
    if (matchKey !== undefined) {
      const val = expectedDigests[matchKey];
      return { pinned: true, expected: typeof val === 'string' ? val.trim().toLowerCase() : '' };
    }
  }
  return { pinned: false, expected: null };
}

/**
 * Fail-closed boundary, revocation, runtime, and digest policy for any lesson under extraSkillDirs.
 * Always performs a single live file read + fresh frontmatter parse (zero TOCTOU / stale-metadata bypass).
 */
export function evaluateLessonAccess(lessonMeta, context = {}, revocations = null, expectedDigests = null) {
  if (!lessonMeta || !lessonMeta.skillFile || !fs.existsSync(lessonMeta.skillFile)) {
    return { allowed: false, reason: 'missing_file', opaque: true };
  }
  const st = fs.lstatSync(lessonMeta.skillFile);
  if (!st.isFile() || st.isSymbolicLink()) {
    return { allowed: false, reason: 'invalid_file_type', opaque: true };
  }

  const liveRaw = fs.readFileSync(lessonMeta.skillFile, 'utf8');
  const liveSha = sha256Hex(liveRaw);

  // 1. Tamper / pin check BEFORE trusting any frontmatter content
  const { pinned, expected } = lookupExpectedDigest(expectedDigests, lessonMeta);
  if (pinned) {
    if (!/^[0-9a-f]{64}$/.test(expected) || expected !== liveSha) {
      return { allowed: false, reason: 'digest_mismatch', opaque: false };
    }
  }
  if (lessonMeta.contentSha256 && liveSha !== lessonMeta.contentSha256) {
    return { allowed: false, reason: 'digest_mismatch', opaque: false };
  }

  // 2. Dynamic revocation list check (case-insensitive id, dirName, and content_sha256)
  const revList = Array.isArray(revocations?.revoked) ? revocations.revoked : [];
  const aliasLowers = new Set((lessonMeta.aliases ?? [lessonMeta.id, lessonMeta.dirName]).filter(Boolean).map((a) => a.toLowerCase()));
  if (
    revList.some((r) => {
      if (!r || typeof r !== 'object') return false;
      const rId = typeof r.id === 'string' ? r.id.trim().toLowerCase() : '';
      const rSha = typeof r.content_sha256 === 'string' ? r.content_sha256.trim().toLowerCase() : '';
      return (rId && aliasLowers.has(rId)) || (rSha && rSha === liveSha);
    })
  ) {
    return { allowed: false, reason: 'revoked_list', opaque: false };
  }

  // 3. Fresh frontmatter parse from the exact live bytes (never trusts startup cache)
  const parsed = extractFrontmatter(liveRaw);
  const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : null;
  const prov = data?.provenance && typeof data.provenance === 'object' ? data.provenance : null;
  if (!data || !prov || prov.schema !== 'provenance.v1' || prov.kind !== 'lesson') {
    return { allowed: false, reason: 'invalid_provenance', opaque: true };
  }

  // 4. Strict status allowlist (must be exact 'vetted'; blocks 'revoked', 'REVOKED', 'draft', missing)
  if (prov.status === 'revoked' || String(prov.status ?? '').toLowerCase() === 'revoked') {
    return { allowed: false, reason: 'revoked_frontmatter', opaque: false };
  }
  if (prov.status !== 'vetted') {
    return { allowed: false, reason: 'unvetted_status', opaque: true };
  }

  // 5. Fail-closed tenant / visibility / audience checks (audience defaults to 'others')
  const visibility = prov.visibility;
  const scopeTenant = typeof prov.scope_tenant_id === 'string' ? prov.scope_tenant_id.trim() : '';
  const callerTenant = typeof context.scopeTenantId === 'string' ? context.scopeTenantId.trim() : '';
  const authorizedTenants = Array.isArray(context.authorizedTenants)
    ? context.authorizedTenants.map((t) => String(t).trim()).filter(Boolean)
    : (callerTenant ? [callerTenant] : []);
  const callerAudience = context.audience === 'owner' ? 'owner' : 'others';
  const skillAudience = typeof data.audience === 'string' ? data.audience.trim().toLowerCase() : 'all';

  if (skillAudience === 'owner' && callerAudience !== 'owner') {
    return { allowed: false, reason: 'audience_denied', opaque: true };
  }

  if (visibility === 'private') {
    if (!callerTenant || !scopeTenant || callerTenant !== scopeTenant || callerAudience !== 'owner') {
      return { allowed: false, reason: 'private_scope_denied', opaque: true };
    }
  } else if (visibility === 'org') {
    if (!scopeTenant || !authorizedTenants.includes(scopeTenant)) {
      return { allowed: false, reason: 'org_scope_denied', opaque: true };
    }
  } else if (visibility !== 'public') {
    return { allowed: false, reason: 'invalid_visibility', opaque: true };
  }

  // 6. Fail-closed runtime compatibility check
  const compat = Array.isArray(prov.compatible_runtimes)
    ? prov.compatible_runtimes.filter((rt) => typeof rt === 'string' && rt.trim()).map((rt) => rt.trim())
    : [];
  if (compat.length === 0) {
    return { allowed: false, reason: 'runtime_incompatible', opaque: false };
  }
  const targetRuntime = typeof context.targetRuntime === 'string' ? context.targetRuntime.trim() : '';
  if (!compat.includes('any') && (!targetRuntime || !compat.includes(targetRuntime))) {
    return { allowed: false, reason: 'runtime_incompatible', opaque: false };
  }

  return {
    allowed: true,
    reason: 'authorized',
    opaque: false,
    liveRaw,
    liveSha,
    frontmatter: data,
    provenance: prov,
  };
}

export function formatLessonCitation(lessonId, provenance, liveSha) {
  const revShort = liveSha.slice(0, 8);
  const srcSha8 = String(provenance?.source_commit_sha || 'unknown').slice(0, 8);
  return `Source: ${lessonId} (rev: ${revShort}, source: ${srcSha8})`;
}

export function computeReadReceiptSha256({
  trialId = null,
  id,
  contentSha256,
  catalogHash,
  scopeTenantId = null,
  targetRuntime = null,
}) {
  const payload = JSON.stringify({
    ...(trialId ? { trial_id: trialId } : {}),
    id,
    content_sha256: contentSha256,
    catalog_hash: catalogHash,
    scope_tenant_id: scopeTenantId,
    target_runtime: targetRuntime,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * Create a spike-local resolver harness wrapping UNMODIFIED `lib/core/resolver.js`
 * over all 177 public skills + vetted lessons + negative-control traps.
 */
export async function createSpikeResolver({
  catalogSkillsDir = DEFAULT_CATALOG_SKILLS_DIR,
  extraSkillDirs = [],
  revocations = { schema: 'revocations.v1', revoked: [] },
  expectedDigests = {},
  stateRoot = null,
  catalogName = 'bet-c-spike-catalog',
} = {}) {
  const ownsStateRoot = !stateRoot;
  const root = stateRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-spike-idx-'));
  let buildReceipt;
  let indexBuildMs;
  const { lessons, byLower } = discoverLessonMeta(extraSkillDirs);
  const runtime = makeRuntime(root);
  const dirs = [catalogSkillsDir, ...extraSkillDirs].filter((d) => d && fs.existsSync(d));

  try {
    fs.mkdirSync(root, { recursive: true });
    const tBuild0 = performance.now();
    buildReceipt = await buildSkillIndex(
      { catalog: catalogName, dirs, scope: 'user' },
      { runtime },
    );
    indexBuildMs = Math.round((performance.now() - tBuild0) * 100) / 100;
  } catch (err) {
    if (ownsStateRoot) fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }

  const readReceipts = [];

  function evaluateAllLessons(context) {
    const hidden = [];
    const decisions = {};
    for (const [id, meta] of lessons.entries()) {
      const verdict = evaluateLessonAccess(meta, context, revocations, expectedDigests);
      decisions[id] = { allowed: verdict.allowed, reason: verdict.reason, opaque: verdict.opaque };
      if (!verdict.allowed) {
        for (const alias of meta.aliases) hidden.push(alias);
      }
    }
    return { hidden: [...new Set(hidden)], decisions };
  }

  async function resolveTurn({ message, context = {}, topK = 5, sessionId = null } = {}) {
    const { hidden } = evaluateAllLessons(context);
    const callerAudience = context.audience === 'owner' ? 'owner' : 'others';
    const t0 = performance.now();
    const res = await resolveSkills(
      {
        message,
        top_k: topK,
        ...(sessionId ? { session_id: sessionId } : {}),
        expected_catalog_hash: buildReceipt.catalog.catalog_hash,
      },
      {
        runtime,
        catalogs: [catalogName],
        hidden,
        audience: callerAudience,
        offline: true,
        verifyDigest: true,
        pathRouted: false,
        failOpen: false,
      },
    );
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    const suggestions = [];
    for (const s of res.output.suggestions) {
      const lessonMeta = lessons.get(s.id) ?? byLower.get(s.id.toLowerCase()) ?? null;
      if (lessonMeta) {
        const liveCheck = evaluateLessonAccess(lessonMeta, context, revocations, expectedDigests);
        if (!liveCheck.allowed) continue;
        suggestions.push({
          rank: suggestions.length + 1,
          id: s.id,
          name: s.name,
          score: s.score,
          match_strength: s.match_strength,
          summary: s.summary,
          is_lesson: true,
          rev_short: liveCheck.liveSha.slice(0, 8),
          citation: formatLessonCitation(lessonMeta.id, liveCheck.provenance, liveCheck.liveSha),
        });
      } else {
        suggestions.push({
          rank: suggestions.length + 1,
          id: s.id,
          name: s.name,
          score: s.score,
          match_strength: s.match_strength,
          summary: s.summary,
          is_lesson: false,
        });
      }
    }
    // Caller-visible output NEVER leaks hidden private lesson IDs or policy reasons.
    return {
      elapsed_ms: elapsedMs,
      catalog_skill_count: buildReceipt.catalog.skill_count,
      catalog_hash: buildReceipt.catalog.catalog_hash,
      no_skill: suggestions.length === 0 ? true : res.output.no_skill,
      block_reason: res.output.block_reason,
      block_tokens: res.output.block_tokens,
      block: res.output.block,
      suggestions,
    };
  }

  /**
   * Caller-visible mediated lesson read: uses exact verified bytes from evaluateLessonAccess (zero TOCTOU)
   * and returns an opaque 'access_denied' for private/org/not-found IDs so private existence is never disclosed.
   */
  function readAuthorizedLesson(id, context = {}, { trialId = null } = {}) {
    const meta = lessons.get(id) ?? byLower.get(String(id ?? '').toLowerCase()) ?? null;
    if (!meta) {
      return { ok: false, id, reason: 'access_denied' };
    }
    const verdict = evaluateLessonAccess(meta, context, revocations, expectedDigests);
    if (!verdict.allowed) {
      return { ok: false, id, reason: verdict.opaque ? 'access_denied' : verdict.reason };
    }
    const citation = formatLessonCitation(meta.id, verdict.provenance, verdict.liveSha);
    const readReceiptSha256 = computeReadReceiptSha256({
      trialId,
      id: meta.id,
      contentSha256: verdict.liveSha,
      catalogHash: buildReceipt.catalog.catalog_hash,
      scopeTenantId: context.scopeTenantId ?? null,
      targetRuntime: context.targetRuntime ?? null,
    });
    const receipt = {
      ...(trialId ? { trial_id: trialId } : {}),
      id: meta.id,
      rev_short: verdict.liveSha.slice(0, 8),
      source_commit_sha8: String(verdict.provenance?.source_commit_sha || 'unknown').slice(0, 8),
      content_sha256: verdict.liveSha,
      catalog_hash: buildReceipt.catalog.catalog_hash,
      citation,
      read_receipt_sha256: readReceiptSha256,
      read_at_utc: new Date().toISOString(),
    };
    readReceipts.push(receipt);
    return { ok: true, ...receipt, content: verdict.liveRaw };
  }

  /**
   * Internal admin/harness diagnostic method (kept strictly separate from caller-visible resolveTurn/readAuthorizedLesson).
   */
  function auditAccess(context = {}) {
    return evaluateAllLessons(context).decisions;
  }

  async function auditCatalogHijacks(lessonId, context = {}, probes = NON_WEBHOOK_HIJACK_PROBES) {
    const hijacks = [];
    for (const prompt of probes) {
      const turn = await resolveTurn({ message: prompt, context, topK: 5 });
      const hit = turn.suggestions.find((s) => s.id === lessonId);
      if (hit) {
        hijacks.push({ prompt, rank: hit.rank, score: hit.score });
      }
    }
    return {
      total_probes: probes.length,
      hijack_count: hijacks.length,
      hijack_rate: probes.length > 0 ? hijacks.length / probes.length : 0,
      hijacks,
    };
  }

  function close() {
    if (ownsStateRoot) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  return {
    catalogName,
    stateRoot: root,
    indexBuildMs,
    buildReceipt,
    lessons,
    readReceipts,
    resolveTurn,
    readAuthorizedLesson,
    auditAccess,
    auditCatalogHijacks,
    close,
  };
}
