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

function discoverLessonMeta(extraSkillDirs) {
  const lessons = new Map();
  for (const dir of extraSkillDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const skillFile = path.join(dir, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      const raw = fs.readFileSync(skillFile, 'utf8');
      const parsed = extractFrontmatter(raw);
      const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : {};
      const id = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : ent.name;
      const provenance = data.provenance && typeof data.provenance === 'object' ? data.provenance : null;
      lessons.set(id, {
        id,
        dirName: ent.name,
        skillFile,
        contentSha256: sha256Hex(raw),
        audience: data.audience ?? 'all',
        provenance,
      });
    }
  }
  return lessons;
}

/**
 * Evaluate strict tenant/visibility/revocation/runtime/digest boundary policy for a lesson.
 * Fail-closed: any missing/invalid metadata on a `provenance.kind === 'lesson'` entry denies access.
 */
export function evaluateLessonAccess(lessonMeta, context = {}, revocations = null, expectedDigests = null) {
  const prov = lessonMeta?.provenance;
  if (!prov || prov.kind !== 'lesson') {
    return { allowed: true, reason: 'standard_skill' };
  }
  const revList = Array.isArray(revocations?.revoked) ? revocations.revoked : [];
  const liveRaw = fs.existsSync(lessonMeta.skillFile) ? fs.readFileSync(lessonMeta.skillFile, 'utf8') : null;
  if (liveRaw === null) {
    return { allowed: false, reason: 'missing_file' };
  }
  const liveSha = sha256Hex(liveRaw);

  if (expectedDigests && expectedDigests[lessonMeta.id] && expectedDigests[lessonMeta.id] !== liveSha) {
    return { allowed: false, reason: 'digest_mismatch' };
  }
  if (prov.status === 'revoked') {
    return { allowed: false, reason: 'revoked_frontmatter' };
  }
  if (revList.some((r) => r && (r.id === lessonMeta.id || r.content_sha256 === liveSha))) {
    return { allowed: false, reason: 'revoked_list' };
  }

  const visibility = prov.visibility;
  const scopeTenant = prov.scope_tenant_id;
  const callerTenant = context.scopeTenantId ?? null;
  const authorizedTenants = Array.isArray(context.authorizedTenants)
    ? context.authorizedTenants
    : (callerTenant ? [callerTenant] : []);
  const audience = context.audience ?? 'owner';

  if (visibility === 'private') {
    if (!callerTenant || callerTenant !== scopeTenant || audience !== 'owner') {
      return { allowed: false, reason: 'private_scope_denied' };
    }
  } else if (visibility === 'org') {
    if (!scopeTenant || !authorizedTenants.includes(scopeTenant)) {
      return { allowed: false, reason: 'org_scope_denied' };
    }
  } else if (visibility !== 'public') {
    return { allowed: false, reason: 'invalid_visibility' };
  }

  const targetRuntime = context.targetRuntime ?? null;
  if (targetRuntime) {
    const compat = Array.isArray(prov.compatible_runtimes) ? prov.compatible_runtimes : [];
    if (!compat.includes('any') && !compat.includes(targetRuntime)) {
      return { allowed: false, reason: 'runtime_incompatible' };
    }
  }

  return { allowed: true, reason: 'authorized', liveSha };
}

export function formatLessonCitation(lessonMeta, liveSha = lessonMeta.contentSha256) {
  const revShort = liveSha.slice(0, 8);
  const srcSha8 = String(lessonMeta.provenance?.source_commit_sha || 'unknown').slice(0, 8);
  return `Source: ${lessonMeta.id} (rev: ${revShort}, source: ${srcSha8})`;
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
  fs.mkdirSync(root, { recursive: true });
  const runtime = makeRuntime(root);
  const dirs = [catalogSkillsDir, ...extraSkillDirs].filter((d) => d && fs.existsSync(d));
  const lessons = discoverLessonMeta(extraSkillDirs);

  const tBuild0 = performance.now();
  const buildReceipt = await buildSkillIndex(
    { catalog: catalogName, dirs, scope: 'user' },
    { runtime },
  );
  const indexBuildMs = Math.round((performance.now() - tBuild0) * 100) / 100;

  const readReceipts = [];

  function computeHiddenIds(context) {
    const hidden = [];
    const decisions = {};
    for (const [id, meta] of lessons.entries()) {
      const verdict = evaluateLessonAccess(meta, context, revocations, expectedDigests);
      decisions[id] = verdict;
      if (!verdict.allowed) hidden.push(id);
    }
    return { hidden, decisions };
  }

  async function resolveTurn({ message, context = {}, topK = 5, sessionId = null } = {}) {
    const { hidden, decisions } = computeHiddenIds(context);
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
        audience: context.audience ?? 'owner',
        offline: true,
        verifyDigest: true,
        pathRouted: false,
        failOpen: false,
      },
    );
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    const suggestions = res.output.suggestions.map((s, idx) => {
      const lessonMeta = lessons.get(s.id) ?? null;
      return {
        rank: idx + 1,
        id: s.id,
        name: s.name,
        score: s.score,
        match_strength: s.match_strength,
        summary: s.summary,
        is_lesson: Boolean(lessonMeta?.provenance?.kind === 'lesson'),
        ...(lessonMeta?.provenance?.kind === 'lesson'
          ? {
              rev_short: lessonMeta.contentSha256.slice(0, 8),
              citation: formatLessonCitation(lessonMeta),
            }
          : {}),
      };
    });
    return {
      elapsed_ms: elapsedMs,
      catalog_skill_count: buildReceipt.catalog.skill_count,
      catalog_hash: buildReceipt.catalog.catalog_hash,
      no_skill: res.output.no_skill,
      block_reason: res.output.block_reason,
      block_tokens: res.output.block_tokens,
      block: res.output.block,
      suggestions,
      hidden_ids: hidden,
      access_decisions: decisions,
    };
  }

  function readAuthorizedLesson(id, context = {}) {
    const meta = lessons.get(id);
    if (!meta) {
      return { ok: false, id, reason: 'not_found' };
    }
    const verdict = evaluateLessonAccess(meta, context, revocations, expectedDigests);
    if (!verdict.allowed) {
      return { ok: false, id, reason: verdict.reason };
    }
    const content = fs.readFileSync(meta.skillFile, 'utf8');
    const liveSha = sha256Hex(content);
    const citation = formatLessonCitation(meta, liveSha);
    const receiptPayload = JSON.stringify({
      id,
      content_sha256: liveSha,
      catalog_hash: buildReceipt.catalog.catalog_hash,
      scope_tenant_id: context.scopeTenantId ?? null,
      target_runtime: context.targetRuntime ?? null,
    });
    const receipt = {
      id,
      rev_short: liveSha.slice(0, 8),
      source_commit_sha8: String(meta.provenance?.source_commit_sha || 'unknown').slice(0, 8),
      content_sha256: liveSha,
      citation,
      read_receipt_sha256: crypto.createHash('sha256').update(receiptPayload).digest('hex'),
      read_at_utc: new Date().toISOString(),
    };
    readReceipts.push(receipt);
    return { ok: true, ...receipt, content };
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
    auditCatalogHijacks,
    close,
  };
}
