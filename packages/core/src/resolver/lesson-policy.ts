/**
 * Host-bound fail-closed lesson admission, scope bindings, monotonic revocation
 * anti-rollback, compatibility evaluation, and canonical content digest checks.
 *
 * Single shared boundary authority (`evaluateLessonBoundary`) enforced across:
 *   1. resolve.ts (prompt resolution, ranking, picker, vectors, explainTarget)
 *   2. compose.ts (expandComposedSkills + resolveClaudeSkillActivation)
 *   3. inproc-worker-host.ts (OpenClaw gskills_read + load-time digest check)
 *   4. pinned-block.ts (SessionStart pinned skills)
 *   5. book-index.ts (book-index surfacing)
 *   6. hooks/render.mjs & lib/install/compose-cli.mjs
 *
 * Read paths NEVER throw into failOpen catch blocks: corrupt, stale, symlinked,
 * or rolled-back policy files isolate failure strictly to lesson entries while
 * keeping all non-lesson public catalog skills completely unaffected.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ResolverError } from './errors.js';
import { ensureDir, writeFileDurable } from './fsutil.js';
import { acquireLease, releaseLease } from './lock.js';

export const LESSON_VISIBILITIES = ['private', 'scoped', 'public'] as const;
export type LessonVisibility = (typeof LESSON_VISIBILITIES)[number];

export const DEFAULT_REVOCATIONS_MAX_AGE_S = 86_400;
export const MIN_REVOCATIONS_MAX_AGE_S = 60;
export const MAX_REVOCATIONS_MAX_AGE_S = 604_800;
export const FUTURE_CLOCK_SKEW_MS = 300_000;
export const DEFAULT_AUTHORITY_ID = 'local-operator';

export const LESSONS_DIR_NAME = 'lessons';
export const LESSONS_VAULT_SUBDIR = 'vault';
export const LESSONS_STAGED_SUBDIR = 'staged';
export const REVOCATIONS_FILENAME = 'revocations.json';
export const POLICY_GEN_FILENAME = '.policy-gen';
export const REVOCATIONS_LOCK_FILENAME = 'revocations.lock';
export const PRIVATE_DIR_NAME = 'private';
export const SCOPE_BINDINGS_FILENAME = 'scope-bindings.json';
export const SCOPE_BINDINGS_LOCK_FILENAME = 'scope-bindings.lock';

const MAX_LESSON_FILES = 32;
const MAX_LESSON_FILE_BYTES = 48 * 1024;
const MAX_LESSON_TOTAL_BYTES = 256 * 1024;
const MAX_LESSON_DEPTH = 6;
const MAX_PROVENANCE_BYTES = 64 * 1024;
const MAX_REVOCATIONS_BYTES = 1024 * 1024;
const MAX_POLICY_GEN_BYTES = 8 * 1024;
const MAX_SCOPE_BINDINGS_BYTES = 256 * 1024;
const MAX_RUNTIME_MANIFEST_BYTES = 16 * 1024;
const POLICY_LEASE_MS = 15_000;

const LESSON_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const CAPABILITY_TAG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const TENANT_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const REPO_ID_RE = /^[a-z0-9][a-z0-9._/-]{0,126}[a-z0-9]$/;
const AUTHORITY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const OPEN_NOFOLLOW =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const cmpPosix = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface LessonMeta {
  id: string;
  sha: string;
  vis: LessonVisibility;
  ten?: string[];
  rep?: string[];
  req?: string[];
  inc?: string[];
  vlt?: true;
  inv?: true;
}

export interface CallerScope {
  tenant_id?: string;
  repo_id?: string;
  workspace_root?: string;
  runtime_tags?: readonly string[];
  host_mediated?: boolean;
  owner_private?: boolean;
  revocations_path?: string;
  revocations_max_age_s?: number;
  lessons_enabled?: boolean;
  authority_id?: string;
}

export interface RevocationRecord {
  revoked_at: string;
  reason?: string;
  policy_gen: number;
  revisions?: string[];
}

export interface RevocationDigestRecord {
  revoked_at: string;
  reason?: string;
  policy_gen: number;
  lesson_id?: string;
}

export interface RevocationStoreDoc {
  schema_version: 1;
  authority_id: string;
  policy_gen: number;
  updated_at: string;
  max_age_s: number;
  revoked_lessons: Record<string, RevocationRecord>;
  revoked_digests: Record<string, RevocationDigestRecord>;
}

export interface PolicyGenDoc {
  schema_version: 1;
  authority_id: string;
  min_policy_gen: number;
  updated_at: string;
}

export type RevocationStatus =
  | 'ok'
  | 'unconfigured'
  | 'stale'
  | 'corrupt'
  | 'rollback_detected';

export interface RevocationSnapshot {
  status: RevocationStatus;
  path: string;
  policyGenPath: string;
  doc?: RevocationStoreDoc;
  policyGen?: number;
  hwmPolicyGen?: number;
  ageS?: number;
  maxAgeS?: number;
  reason?: string;
}

export interface ScopeBindingEntry {
  workspace_root: string;
  tenant_id: string;
  repo_id?: string;
  host_mediated?: boolean;
  owner_private?: boolean;
  extra_runtime_tags?: string[];
  bound_at?: string;
}

export interface ScopeBindingsDoc {
  schema_version: 1;
  bindings: ScopeBindingEntry[];
}

export interface ScopeBindingsLoadResult {
  status: 'ok' | 'missing' | 'invalid';
  path: string;
  bindings: ScopeBindingEntry[];
  reason?: string;
}

export interface ScopeResolutionResult {
  status: 'bound' | 'unbound' | 'invalid' | 'kill_switch';
  scope: CallerScope;
  binding?: ScopeBindingEntry;
  reason?: string;
}

export type LessonDenyReason =
  | 'kill_switch'
  | 'lesson_policy_missing'
  | 'lesson_invalid'
  | 'revocation_unconfigured'
  | 'revocation_corrupt'
  | 'revocation_stale'
  | 'revocation_rollback'
  | 'revoked'
  | 'host_unmediated'
  | 'scope_unbound'
  | 'tenant_mismatch'
  | 'repo_mismatch'
  | 'private_unauthorized'
  | 'incompatible_missing_requires'
  | 'incompatible_conflict'
  | 'digest_mismatch';

export interface LessonBoundaryContext {
  callerScope?: CallerScope;
  audience?: 'owner' | 'others';
  revocations?: RevocationSnapshot;
  receipt?: { catalog?: { lesson_policy?: 1 } } | null;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  verifyDiskDigest?: boolean;
  skillDir?: string;
}

export type LessonBoundaryDecision =
  | { allow: true; isLesson: false }
  | { allow: true; isLesson: true; rev: string; sha256: string; vaulted: boolean }
  | { allow: false; isLesson: true; reason: LessonDenyReason; authorizedCaller: boolean };

export interface RevocationWatcher {
  current(nowMs?: number, maxAgeSOverride?: number): RevocationSnapshot;
  reset(): void;
}

export interface LessonDiagnosticSummary {
  configured: boolean;
  enabled: boolean;
  kill_switch: boolean;
  revocations: {
    status: RevocationStatus;
    path: string;
    authority_id: string | null;
    policy_gen: number | null;
    hwm_policy_gen: number | null;
    age_s: number | null;
    max_age_s: number | null;
    revoked_lessons: number;
    revoked_digests: number;
    reason?: string;
  };
  scope_bindings: {
    status: 'ok' | 'missing' | 'invalid';
    path: string;
    count: number;
    unmediated_count: number;
    reason?: string;
  };
  vault: {
    root: string;
    tenants: string[];
    lesson_count: number;
    tampered_lessons: string[];
  };
  staged_count: number;
  problems: Array<{ code: string; severity: 'error' | 'warning'; message: string; fix: string }>;
}

export const isValidLessonId = (v: unknown): v is string =>
  typeof v === 'string' && LESSON_ID_RE.test(v);

export const isValidSha256Hex = (v: unknown): v is string =>
  typeof v === 'string' && HEX64_RE.test(v);

export const isValidCapabilityTag = (v: unknown): v is string =>
  typeof v === 'string' && CAPABILITY_TAG_RE.test(v);

export const isValidTenantId = (v: unknown): v is string =>
  typeof v === 'string' && TENANT_ID_RE.test(v);

export const isValidRepoId = (v: unknown): v is string =>
  typeof v === 'string' && REPO_ID_RE.test(v) && !v.includes('..') && !v.includes('//');

export const isValidAuthorityId = (v: unknown): v is string =>
  typeof v === 'string' && AUTHORITY_ID_RE.test(v);

export const isLessonsKillSwitchOn = (env: NodeJS.ProcessEnv = process.env): boolean =>
  String(env?.GSKILLS_LESSONS ?? '').trim().toLowerCase() === 'off';

export const lessonsRoot = (stateRoot: string): string => join(stateRoot, LESSONS_DIR_NAME);
export const lessonsVaultRoot = (stateRoot: string): string => join(stateRoot, LESSONS_DIR_NAME, LESSONS_VAULT_SUBDIR);
export const lessonsStagedRoot = (stateRoot: string): string => join(stateRoot, LESSONS_DIR_NAME, LESSONS_STAGED_SUBDIR);
export const lessonsTenantVaultDir = (stateRoot: string, tenantId: string): string => {
  if (!isValidTenantId(tenantId)) {
    throw new ResolverError('skill_source_invalid', 'Invalid tenant id for lessons vault.', {
      suggestion: 'Pass a lowercase tenant slug matching ^[a-z0-9][a-z0-9._-]{1,63}$.',
    });
  }
  return join(lessonsVaultRoot(stateRoot), tenantId);
};

export const lessonVaultCatalogName = (tenantId: string): string => {
  if (!isValidTenantId(tenantId)) {
    throw new ResolverError('skill_source_invalid', 'Invalid tenant id for lessons vault catalog.', {
      suggestion: 'Pass a lowercase tenant slug matching ^[a-z0-9][a-z0-9._-]{1,63}$.',
    });
  }
  const slug = tenantId.replace(/[^a-z0-9-]/g, '-').slice(0, 32).replace(/-+$/g, '') || 't';
  const digest = createHash('sha256').update(tenantId, 'utf8').digest('hex').slice(0, 12);
  return `lesson-vault-${slug}-${digest}`;
};

export function resolveEffectiveCatalogsWithVault(
  stateRoot: string,
  baseCatalogs: readonly string[],
  callerScope?: CallerScope,
): string[] {
  if (!callerScope?.lessons_enabled || !callerScope.tenant_id || !isValidTenantId(callerScope.tenant_id)) {
    return [...baseCatalogs];
  }
  const vaultCat = lessonVaultCatalogName(callerScope.tenant_id);
  if (baseCatalogs.includes(vaultCat)) return [...baseCatalogs];
  const indexPath = join(stateRoot, 'skill-index', vaultCat, 'index.bin');
  const receiptPath = join(stateRoot, 'skill-index', vaultCat, 'receipt.json');
  try {
    const ist = lstatSync(indexPath);
    const rst = lstatSync(receiptPath);
    if (ist.isFile() && !ist.isSymbolicLink() && rst.isFile() && !rst.isSymbolicLink()) {
      return [...baseCatalogs, vaultCat];
    }
  } catch {
    // No vault catalog indexed for this tenant.
  }
  return [...baseCatalogs];
}
export const revocationsPath = (stateRoot: string): string => join(lessonsRoot(stateRoot), REVOCATIONS_FILENAME);
export const policyGenPath = (stateRoot: string): string => join(lessonsRoot(stateRoot), POLICY_GEN_FILENAME);
export const revocationsLockPath = (stateRoot: string): string => join(lessonsRoot(stateRoot), REVOCATIONS_LOCK_FILENAME);
export const scopeBindingsPath = (stateRoot: string): string => join(stateRoot, PRIVATE_DIR_NAME, SCOPE_BINDINGS_FILENAME);
export const scopeBindingsLockPath = (stateRoot: string): string => join(stateRoot, PRIVATE_DIR_NAME, SCOPE_BINDINGS_LOCK_FILENAME);

/**
 * Verify targetPath stays within rootDir and has ZERO symbolic link segments
 * from rootDir down through targetPath (including rootDir itself).
 */
export function assertNoSymlinkPath(
  rootDir: string,
  targetPath: string,
): { ok: true } | { ok: false; reason: 'outside_root' | 'symlink_segment' | 'stat_error'; path: string } {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  const rel = relative(absRoot, absTarget);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    return { ok: false, reason: 'outside_root', path: absTarget };
  }
  try {
    const rSt = lstatSync(absRoot, { throwIfNoEntry: false });
    if (rSt?.isSymbolicLink()) return { ok: false, reason: 'symlink_segment', path: absRoot };
  } catch {
    return { ok: false, reason: 'stat_error', path: absRoot };
  }
  if (!rel) return { ok: true };
  let cur = absRoot;
  for (const seg of rel.split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    try {
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) return { ok: false, reason: 'symlink_segment', path: cur };
    } catch {
      return { ok: false, reason: 'stat_error', path: cur };
    }
  }
  return { ok: true };
}

function readRegularBoundedNoFollow(
  filePath: string,
  maxBytes: number,
  opts: { requireOwnerOnlyMode?: boolean; rejectGroupWorldWrite?: boolean } = {},
):
  | { ok: true; buf: Buffer; mode: number; dev: number; ino: number; size: number; mtimeMs: number }
  | { ok: false; missing: boolean; reason: string } {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, missing: true, reason: 'missing' };
    return { ok: false, missing: false, reason: code ?? 'stat_failed' };
  }
  if (lst.isSymbolicLink()) return { ok: false, missing: false, reason: 'symlink' };
  if (!lst.isFile()) return { ok: false, missing: false, reason: 'not_regular_file' };

  let fd: number;
  try {
    fd = openSync(filePath, OPEN_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, missing: true, reason: 'missing' };
    if (code === 'ELOOP') return { ok: false, missing: false, reason: 'symlink' };
    return { ok: false, missing: false, reason: code ?? 'open_failed' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, missing: false, reason: 'not_regular_file' };
    if (st.dev !== lst.dev || st.ino !== lst.ino) return { ok: false, missing: false, reason: 'inode_mismatch' };
    const mode = st.mode & 0o777;
    if (opts.requireOwnerOnlyMode && (mode & 0o077) !== 0) {
      return { ok: false, missing: false, reason: 'permissions_too_wide' };
    }
    if (opts.rejectGroupWorldWrite && (mode & 0o022) !== 0) {
      return { ok: false, missing: false, reason: 'permissions_writable' };
    }
    if (st.size > maxBytes) return { ok: false, missing: false, reason: 'too_large' };
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.alloc(Math.min(maxBytes + 1, 16 * 1024));
    for (;;) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, missing: false, reason: 'too_large' };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return { ok: true, buf: Buffer.concat(chunks, total), mode, dev: st.dev, ino: st.ino, size: total, mtimeMs: st.mtimeMs };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Compute canonical tree SHA-256 matching PR 2 lib/install/lesson-vet.mjs
 * computeCanonicalLessonDigest() byte-for-byte (excludes provenance.json).
 */
export function computeCanonicalLessonTreeSha256(
  lessonDir: string,
): { ok: true; sha256: string; files: string[] } | { ok: false; reason: string } {
  const absDir = resolve(lessonDir);
  let rootSt;
  try {
    rootSt = lstatSync(absDir);
  } catch (err) {
    return { ok: false, reason: (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { ok: false, reason: rootSt.isSymbolicLink() ? 'symlink' : 'not_directory' };
  }

  const collected = new Map<string, Buffer>();
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (dir: string, depth: number): string | null => {
    if (depth > MAX_LESSON_DEPTH) return 'depth_exceeded';
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name));
    } catch {
      return 'readdir_failed';
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) return 'hidden_entry';
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) return 'symlink_entry';
      if (ent.isDirectory()) {
        const subErr = walk(full, depth + 1);
        if (subErr) return subErr;
        continue;
      }
      if (!ent.isFile()) return 'special_file';
      const rel = relative(absDir, full).split(sep).join('/');
      if (rel === 'provenance.json') continue;
      fileCount += 1;
      if (fileCount > MAX_LESSON_FILES) return 'file_count_exceeded';
      const rd = readRegularBoundedNoFollow(full, MAX_LESSON_FILE_BYTES);
      if (!rd.ok) return rd.reason;
      totalBytes += rd.buf.length;
      if (totalBytes > MAX_LESSON_TOTAL_BYTES) return 'total_bytes_exceeded';
      collected.set(rel, rd.buf);
    }
    return null;
  };

  const err = walk(absDir, 0);
  if (err) return { ok: false, reason: err };
  if (!collected.has('SKILL.md')) return { ok: false, reason: 'missing_skill_md' };

  const keys = [...collected.keys()].sort(cmpPosix);
  const hash = createHash('sha256');
  hash.update('gskills-lesson-tree/v1\n', 'utf8');
  for (const rel of keys) {
    const buf = collected.get(rel)!;
    hash.update(rel + '\0' + String(buf.length) + '\0', 'utf8');
    hash.update(buf);
    hash.update('\n', 'utf8');
  }
  return { ok: true, sha256: hash.digest('hex'), files: keys };
}

/** Detect if a directory path sits inside a lessons/vault/<tenant>/<lesson> layout. */
export function detectVaultTenantFromDir(skillDir: string, stateRoot?: string): string | null {
  const abs = resolve(skillDir);
  if (stateRoot) {
    const vRoot = resolve(lessonsVaultRoot(stateRoot));
    const rel = relative(vRoot, abs);
    if (rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
      const segs = rel.split(sep).filter(Boolean);
      if (segs.length >= 2 && isValidTenantId(segs[0])) return segs[0]!;
      return '';
    }
    return null;
  }
  const segs = abs.split(sep).filter(Boolean);
  for (let i = 0; i + 3 < segs.length; i++) {
    if (segs[i] === LESSONS_DIR_NAME && segs[i + 1] === LESSONS_VAULT_SUBDIR) {
      const cand = segs[i + 2]!;
      if (isValidTenantId(cand)) return cand;
      return '';
    }
  }
  return null;
}

export function isPathWithinVault(fileOrDirPath: string, stateRoot: string): boolean {
  const vRoot = resolve(lessonsVaultRoot(stateRoot));
  const abs = resolve(fileOrDirPath);
  const rel = relative(vRoot, abs);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

function parseValidatedTagList(raw: unknown, max: number): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > max) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isValidCapabilityTag(item)) return null;
    if (!seen.has(item)) { seen.add(item); out.push(item); }
  }
  return out;
}

function parseValidatedStringList(raw: unknown, pred: (v: unknown) => v is string, max: number): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > max) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!pred(item)) return null;
    if (!seen.has(item)) { seen.add(item); out.push(item); }
  }
  return out;
}

/**
 * Inspect a skill directory at index time for an additive provenance.v1 `lesson`
 * block (or vault membership).
 * - Returns `undefined` for normal non-lesson skills (0 bytes overhead).
 * - Returns `LessonMeta` with `inv: true` if provenance.json carries a malformed
 *   `lesson` block, digest mismatch, or vault placement violation (strict fail-closed).
 */
export function readLessonMetaForSkillDir(
  skillDir: string,
  opts: { stateRoot?: string; skipDigestCheck?: boolean } = {},
): LessonMeta | undefined {
  const absDir = resolve(skillDir);
  const vaultTenant = detectVaultTenantFromDir(absDir, opts.stateRoot);
  const isVaulted = vaultTenant !== null;
  const provPath = join(absDir, 'provenance.json');
  const rd = readRegularBoundedNoFollow(provPath, MAX_PROVENANCE_BYTES);
  if (!rd.ok) {
    if (rd.missing && !isVaulted) return undefined;
    if (!rd.missing || isVaulted) {
      return { id: basename(absDir), sha: '', vis: 'private', ...(isVaulted ? { vlt: true } : {}), inv: true };
    }
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rd.buf.toString('utf8'));
  } catch {
    return isVaulted
      ? { id: basename(absDir), sha: '', vis: 'private', vlt: true, inv: true }
      : undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return isVaulted
      ? { id: basename(absDir), sha: '', vis: 'private', vlt: true, inv: true }
      : undefined;
  }
  const doc = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(doc, 'lesson') || doc.lesson === undefined) {
    return isVaulted
      ? { id: basename(absDir), sha: '', vis: 'private', vlt: true, inv: true }
      : undefined;
  }

  const invalid = (id?: string): LessonMeta => ({
    id: id && isValidLessonId(id) ? id : basename(absDir),
    sha: '',
    vis: 'private',
    ...(isVaulted ? { vlt: true } : {}),
    inv: true,
  });

  const rawLes = doc.lesson;
  if (!rawLes || typeof rawLes !== 'object' || Array.isArray(rawLes)) return invalid();
  const les = rawLes as Record<string, unknown>;
  const lessonId = les.lesson_id;
  const sha = les.content_sha256;
  if (!isValidLessonId(lessonId) || !isValidSha256Hex(sha)) return invalid(typeof lessonId === 'string' ? lessonId : undefined);

  const scope = les.access_scope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return invalid(lessonId);
  const sc = scope as Record<string, unknown>;
  const vis = sc.visibility;
  if (vis !== 'private' && vis !== 'scoped' && vis !== 'public') return invalid(lessonId);

  const ten = parseValidatedStringList(sc.allowed_tenants, isValidTenantId, 32);
  const rep = parseValidatedStringList(sc.allowed_repos, isValidRepoId, 64);
  if (ten === null || rep === null) return invalid(lessonId);
  if (vis === 'scoped' && ten.length === 0) return invalid(lessonId);
  if (vis === 'public' && (ten.length > 0 || rep.length > 0)) return invalid(lessonId);

  const compat = les.compatibility;
  if (!compat || typeof compat !== 'object' || Array.isArray(compat)) return invalid(lessonId);
  const cp = compat as Record<string, unknown>;
  const req = parseValidatedTagList(cp.requires, 16);
  const inc = parseValidatedTagList(cp.incompatible_when, 16);
  if (req === null || inc === null || req.length === 0) return invalid(lessonId);

  if (isVaulted) {
    if (!vaultTenant) return invalid(lessonId);
    if (vis === 'scoped' && !ten.includes(vaultTenant)) return invalid(lessonId);
  }

  if (!opts.skipDigestCheck) {
    const tree = computeCanonicalLessonTreeSha256(absDir);
    if (!tree.ok || tree.sha256 !== sha) return invalid(lessonId);
  }

  return {
    id: lessonId,
    sha,
    vis,
    ...(ten.length ? { ten } : {}),
    ...(rep.length ? { rep } : {}),
    ...(req.length ? { req } : {}),
    ...(inc.length ? { inc } : {}),
    ...(isVaulted ? { vlt: true as const } : {}),
  };
}

function validateRevocationDoc(raw: unknown): RevocationStoreDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.schema_version !== 1) return null;
  if (!isValidAuthorityId(o.authority_id)) return null;
  if (!Number.isInteger(o.policy_gen) || (o.policy_gen as number) < 0) return null;
  if (typeof o.updated_at !== 'string' || !Number.isFinite(Date.parse(o.updated_at))) return null;
  const maxAge = o.max_age_s;
  if (typeof maxAge !== 'number' || !Number.isInteger(maxAge) || maxAge < MIN_REVOCATIONS_MAX_AGE_S || maxAge > MAX_REVOCATIONS_MAX_AGE_S) {
    return null;
  }
  if (!o.revoked_lessons || typeof o.revoked_lessons !== 'object' || Array.isArray(o.revoked_lessons)) return null;
  if (!o.revoked_digests || typeof o.revoked_digests !== 'object' || Array.isArray(o.revoked_digests)) return null;

  const revokedLessons: Record<string, RevocationRecord> = {};
  for (const [k, v] of Object.entries(o.revoked_lessons as Record<string, unknown>)) {
    if (!isValidLessonId(k) || !v || typeof v !== 'object' || Array.isArray(v)) return null;
    const rec = v as Record<string, unknown>;
    if (typeof rec.revoked_at !== 'string' || !Number.isFinite(Date.parse(rec.revoked_at))) return null;
    if (!Number.isInteger(rec.policy_gen) || (rec.policy_gen as number) < 0) return null;
    if (rec.reason !== undefined && typeof rec.reason !== 'string') return null;
    let revisions: string[] | undefined;
    if (rec.revisions !== undefined) {
      if (!Array.isArray(rec.revisions) || !rec.revisions.every(isValidSha256Hex)) return null;
      revisions = [...rec.revisions];
    }
    revokedLessons[k] = {
      revoked_at: rec.revoked_at,
      ...(rec.reason !== undefined ? { reason: rec.reason.slice(0, 256) } : {}),
      policy_gen: rec.policy_gen as number,
      ...(revisions && revisions.length ? { revisions } : {}),
    };
  }

  const revokedDigests: Record<string, RevocationDigestRecord> = {};
  for (const [k, v] of Object.entries(o.revoked_digests as Record<string, unknown>)) {
    if (!isValidSha256Hex(k) || !v || typeof v !== 'object' || Array.isArray(v)) return null;
    const rec = v as Record<string, unknown>;
    if (typeof rec.revoked_at !== 'string' || !Number.isFinite(Date.parse(rec.revoked_at))) return null;
    if (!Number.isInteger(rec.policy_gen) || (rec.policy_gen as number) < 0) return null;
    if (rec.reason !== undefined && typeof rec.reason !== 'string') return null;
    if (rec.lesson_id !== undefined && !isValidLessonId(rec.lesson_id)) return null;
    revokedDigests[k] = {
      revoked_at: rec.revoked_at,
      ...(rec.reason !== undefined ? { reason: rec.reason.slice(0, 256) } : {}),
      policy_gen: rec.policy_gen as number,
      ...(rec.lesson_id !== undefined ? { lesson_id: rec.lesson_id } : {}),
    };
  }

  return {
    schema_version: 1,
    authority_id: o.authority_id,
    policy_gen: o.policy_gen as number,
    updated_at: o.updated_at,
    max_age_s: maxAge,
    revoked_lessons: revokedLessons,
    revoked_digests: revokedDigests,
  };
}

function validatePolicyGenDoc(raw: unknown): PolicyGenDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.schema_version !== 1) return null;
  if (!isValidAuthorityId(o.authority_id)) return null;
  if (!Number.isInteger(o.min_policy_gen) || (o.min_policy_gen as number) < 0) return null;
  if (typeof o.updated_at !== 'string' || !Number.isFinite(Date.parse(o.updated_at))) return null;
  return {
    schema_version: 1,
    authority_id: o.authority_id,
    min_policy_gen: o.min_policy_gen as number,
    updated_at: o.updated_at,
  };
}

function evaluateRevocationStaleness(
  base: RevocationSnapshot,
  nowMs: number,
  maxAgeSOverride?: number,
): RevocationSnapshot {
  if (base.status !== 'ok' || !base.doc) return base;
  const effectiveMax = maxAgeSOverride !== undefined && Number.isFinite(maxAgeSOverride) && maxAgeSOverride > 0
    ? Math.min(base.doc.max_age_s, Math.max(MIN_REVOCATIONS_MAX_AGE_S, Math.floor(maxAgeSOverride)))
    : base.doc.max_age_s;
  const updatedMs = Date.parse(base.doc.updated_at);
  const deltaMs = nowMs - updatedMs;
  const ageS = Math.max(0, Math.floor(deltaMs / 1000));
  if (deltaMs < -FUTURE_CLOCK_SKEW_MS) {
    return { ...base, status: 'stale', ageS: 0, maxAgeS: effectiveMax, reason: 'revocations_future_timestamp' };
  }
  if (deltaMs > effectiveMax * 1000) {
    return { ...base, status: 'stale', ageS, maxAgeS: effectiveMax, reason: 'revocations_stale' };
  }
  return { ...base, ageS, maxAgeS: effectiveMax };
}

/**
 * Load and verify ~/.gskills/lessons/revocations.json + .policy-gen high-water
 * mark. NEVER throws — returns a typed RevocationSnapshot so corrupt/stale/
 * symlinked/rolled-back stores isolate strictly to lessons without collapsing
 * public catalog skills under failOpen: true.
 */
export function loadRevocationStore(
  stateRoot: string,
  opts: { path?: string; maxAgeS?: number; now?: () => number; authorityId?: string } = {},
): RevocationSnapshot {
  const nowMs = (opts.now ?? Date.now)();
  const revFile = opts.path ? resolve(opts.path) : revocationsPath(stateRoot);
  const hwmFile = opts.path ? join(dirname(revFile), POLICY_GEN_FILENAME) : policyGenPath(stateRoot);
  const expectedAuthority = opts.authorityId ?? DEFAULT_AUTHORITY_ID;

  const checkRoot = opts.path ? dirname(revFile) : stateRoot;
  const symRev = assertNoSymlinkPath(checkRoot, revFile);
  if (!symRev.ok) {
    return { status: 'corrupt', path: revFile, policyGenPath: hwmFile, reason: `revocations_${symRev.reason}` };
  }
  const symHwm = assertNoSymlinkPath(checkRoot, hwmFile);
  if (!symHwm.ok) {
    return { status: 'corrupt', path: revFile, policyGenPath: hwmFile, reason: `policy_gen_${symHwm.reason}` };
  }

  const hwmRd = readRegularBoundedNoFollow(hwmFile, MAX_POLICY_GEN_BYTES, { rejectGroupWorldWrite: true });
  let hwm: PolicyGenDoc | null = null;
  if (hwmRd.ok) {
    try {
      hwm = validatePolicyGenDoc(JSON.parse(hwmRd.buf.toString('utf8')));
    } catch {
      hwm = null;
    }
    if (!hwm) {
      return { status: 'corrupt', path: revFile, policyGenPath: hwmFile, reason: 'policy_gen_corrupt' };
    }
    if (hwm.authority_id !== expectedAuthority) {
      return {
        status: 'rollback_detected',
        path: revFile,
        policyGenPath: hwmFile,
        hwmPolicyGen: hwm.min_policy_gen,
        reason: 'authority_mismatch',
      };
    }
  } else if (!hwmRd.missing) {
    return { status: 'corrupt', path: revFile, policyGenPath: hwmFile, reason: `policy_gen_${hwmRd.reason}` };
  }

  const revRd = readRegularBoundedNoFollow(revFile, MAX_REVOCATIONS_BYTES, { rejectGroupWorldWrite: true });
  if (!revRd.ok) {
    if (revRd.missing) {
      if (hwm && hwm.min_policy_gen > 0) {
        return {
          status: 'rollback_detected',
          path: revFile,
          policyGenPath: hwmFile,
          hwmPolicyGen: hwm.min_policy_gen,
          reason: 'revocations_deleted_after_enrollment',
        };
      }
      return { status: 'unconfigured', path: revFile, policyGenPath: hwmFile, reason: 'revocations_missing' };
    }
    return { status: 'corrupt', path: revFile, policyGenPath: hwmFile, reason: `revocations_${revRd.reason}` };
  }

  let doc: RevocationStoreDoc | null = null;
  try {
    doc = validateRevocationDoc(JSON.parse(revRd.buf.toString('utf8')));
  } catch {
    doc = null;
  }
  if (!doc) {
    return {
      status: 'corrupt',
      path: revFile,
      policyGenPath: hwmFile,
      ...(hwm ? { hwmPolicyGen: hwm.min_policy_gen } : {}),
      reason: 'revocations_schema_invalid',
    };
  }

  if (doc.authority_id !== expectedAuthority) {
    return {
      status: 'rollback_detected',
      path: revFile,
      policyGenPath: hwmFile,
      doc,
      policyGen: doc.policy_gen,
      ...(hwm ? { hwmPolicyGen: hwm.min_policy_gen } : {}),
      reason: 'authority_mismatch',
    };
  }

  if (!hwm) {
    return {
      status: 'rollback_detected',
      path: revFile,
      policyGenPath: hwmFile,
      doc,
      policyGen: doc.policy_gen,
      reason: 'policy_gen_missing',
    };
  }

  if (doc.policy_gen < hwm.min_policy_gen) {
    return {
      status: 'rollback_detected',
      path: revFile,
      policyGenPath: hwmFile,
      doc,
      policyGen: doc.policy_gen,
      hwmPolicyGen: hwm.min_policy_gen,
      reason: 'policy_gen_rollback',
    };
  }

  const base: RevocationSnapshot = {
    status: 'ok',
    path: revFile,
    policyGenPath: hwmFile,
    doc,
    policyGen: doc.policy_gen,
    hwmPolicyGen: hwm.min_policy_gen,
  };
  return evaluateRevocationStaleness(base, nowMs, opts.maxAgeS);
}

function statKeyOf(filePath: string): string {
  try {
    const st = lstatSync(filePath);
    return `${st.isSymbolicLink() ? 'L' : st.isFile() ? 'F' : 'O'}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode & 0o777}`;
  } catch (err) {
    return `E:${(err as NodeJS.ErrnoException)?.code ?? 'ERR'}`;
  }
}

/**
 * Stat-cached revocation watcher used by warm CatalogHandle and in-process workers.
 * Checks lstat on revocations.json + .policy-gen every turn (~microseconds);
 * immediately reloads on any file/inode/mtime/mode change and always re-checks
 * staleness against the live turn clock.
 */
export function createRevocationWatcher(
  stateRoot: string,
  opts: { path?: string; authorityId?: string } = {},
): RevocationWatcher {
  const revFile = opts.path ? resolve(opts.path) : revocationsPath(stateRoot);
  const hwmFile = opts.path ? join(dirname(revFile), POLICY_GEN_FILENAME) : policyGenPath(stateRoot);
  let cachedKey: string | null = null;
  let cachedBase: RevocationSnapshot | null = null;
  let observedMaxGen = 0;

  return {
    current(nowMs = Date.now(), maxAgeSOverride?: number): RevocationSnapshot {
      const key = `${statKeyOf(revFile)}|${statKeyOf(hwmFile)}`;
      if (cachedBase === null || cachedKey !== key || (cachedBase.status !== 'ok' && cachedBase.status !== 'unconfigured')) {
        const loaded = loadRevocationStore(stateRoot, {
          path: opts.path,
          authorityId: opts.authorityId,
          now: () => nowMs,
          maxAgeS: maxAgeSOverride,
        });
        let effective: RevocationSnapshot = loaded;
        if (observedMaxGen > 0) {
          if (loaded.status === 'unconfigured') {
            effective = {
              status: 'rollback_detected',
              path: revFile,
              policyGenPath: hwmFile,
              hwmPolicyGen: observedMaxGen,
              reason: 'revocations_deleted_in_process',
            };
          } else if (
            (loaded.status === 'ok' || loaded.status === 'stale') &&
            loaded.doc &&
            loaded.doc.policy_gen < observedMaxGen
          ) {
            effective = {
              status: 'rollback_detected',
              path: revFile,
              policyGenPath: hwmFile,
              doc: loaded.doc,
              policyGen: loaded.doc.policy_gen,
              hwmPolicyGen: Math.max(loaded.hwmPolicyGen ?? 0, observedMaxGen),
              reason: 'policy_gen_rollback_in_process',
            };
          }
        }
        const seenGen = Math.max(loaded.policyGen ?? 0, loaded.hwmPolicyGen ?? 0);
        if (seenGen > observedMaxGen) observedMaxGen = seenGen;
        cachedKey = key;
        cachedBase = effective.status === 'stale' && effective.doc
          ? { ...effective, status: 'ok', reason: undefined }
          : effective;
        return effective;
      }
      return evaluateRevocationStaleness(cachedBase, nowMs, maxAgeSOverride);
    },
    reset(): void {
      cachedKey = null;
      cachedBase = null;
    },
  };
}

export function isLessonRevoked(
  snapshot: RevocationSnapshot,
  lessonId: string,
  contentSha256: string,
): boolean {
  if (snapshot.status !== 'ok' || !snapshot.doc) return true;
  if (Object.prototype.hasOwnProperty.call(snapshot.doc.revoked_digests, contentSha256)) {
    return true;
  }
  const entry = snapshot.doc.revoked_lessons[lessonId];
  if (!entry) return false;
  if (!entry.revisions || entry.revisions.length === 0) return true;
  return entry.revisions.includes(contentSha256);
}

/**
 * Locked, fsynced, anti-rollback RMW mutation of ~/.gskills/lessons/revocations.json
 * and its monotonic .policy-gen high-water mark.
 */
export async function mutateRevocationStore(
  stateRoot: string,
  mutator: (doc: RevocationStoreDoc, nextGen: number, nowIso: string) => RevocationStoreDoc,
  opts: { now?: () => number; authorityId?: string; maxAgeS?: number; allowInit?: boolean } = {},
): Promise<{ doc: RevocationStoreDoc; policyGen: PolicyGenDoc }> {
  const dir = lessonsRoot(stateRoot);
  const symDir = assertNoSymlinkPath(stateRoot, dir);
  if (!symDir.ok) {
    throw new ResolverError('skill_source_unreadable', `Lessons directory failed symlink check (${symDir.reason}).`, {
      suggestion: 'Ensure ~/.gskills/lessons is a regular directory without symbolic links.',
    });
  }
  ensureDir(dir);

  const revFile = revocationsPath(stateRoot);
  const hwmFile = policyGenPath(stateRoot);
  const lockFile = revocationsLockPath(stateRoot);
  for (const target of [revFile, hwmFile, lockFile]) {
    const sym = assertNoSymlinkPath(stateRoot, target);
    if (!sym.ok) {
      throw new ResolverError('skill_source_unreadable', `Revocation path failed symlink check (${sym.reason}).`, {
        suggestion: 'Remove symbolic links under ~/.gskills/lessons and retry.',
      });
    }
  }

  const nowFn = opts.now ?? Date.now;
  const authorityId = opts.authorityId ?? DEFAULT_AUTHORITY_ID;
  if (!isValidAuthorityId(authorityId)) {
    throw new ResolverError('skill_source_invalid', 'Invalid revocation authority_id.', {
      suggestion: 'Use a lowercase authority identifier such as "local-operator".',
    });
  }

  const lease = await acquireLease(lockFile, {
    purpose: 'revocations-rmw',
    leaseMs: POLICY_LEASE_MS,
    retries: 4,
    waitMs: 100,
    now: nowFn,
  });

  try {
    const current = loadRevocationStore(stateRoot, { now: nowFn, authorityId });
    if (current.status === 'corrupt' || current.status === 'rollback_detected') {
      throw new ResolverError(
        'skill_source_invalid',
        `Refusing to mutate revocation store in state "${current.status}" (${current.reason ?? 'invalid'}).`,
        { suggestion: 'Inspect ~/.gskills/lessons/revocations.json and .policy-gen before repairing.' },
      );
    }
    if (current.status === 'unconfigured' && !opts.allowInit) {
      throw new ResolverError(
        'skill_source_invalid',
        'Revocation store is not initialized.',
        { suggestion: 'Initialize it via gskills lesson refresh-revocations or gskills lesson revoke.' },
      );
    }

    const nowIso = new Date(nowFn()).toISOString();
    const prevDoc: RevocationStoreDoc = current.doc ?? {
      schema_version: 1,
      authority_id: authorityId,
      policy_gen: 0,
      updated_at: nowIso,
      max_age_s: opts.maxAgeS ?? DEFAULT_REVOCATIONS_MAX_AGE_S,
      revoked_lessons: {},
      revoked_digests: {},
    };
    const prevHwm = current.hwmPolicyGen ?? prevDoc.policy_gen;
    const nextGen = Math.max(prevDoc.policy_gen, prevHwm) + 1;

    const draft = mutator(
      {
        ...prevDoc,
        revoked_lessons: { ...prevDoc.revoked_lessons },
        revoked_digests: { ...prevDoc.revoked_digests },
      },
      nextGen,
      nowIso,
    );
    const nextDoc: RevocationStoreDoc = {
      schema_version: 1,
      authority_id: authorityId,
      policy_gen: nextGen,
      updated_at: nowIso,
      max_age_s: draft.max_age_s,
      revoked_lessons: draft.revoked_lessons,
      revoked_digests: draft.revoked_digests,
    };
    if (!validateRevocationDoc(nextDoc)) {
      throw new ResolverError('skill_source_invalid', 'Mutated revocation document failed schema validation.', {
        suggestion: 'Check lesson id, revision digest, and max_age_s bounds.',
      });
    }
    const nextHwm: PolicyGenDoc = {
      schema_version: 1,
      authority_id: authorityId,
      min_policy_gen: nextGen,
      updated_at: nowIso,
    };

    if (current.status === 'unconfigured') {
      const initHwm: PolicyGenDoc = {
        schema_version: 1,
        authority_id: authorityId,
        min_policy_gen: 0,
        updated_at: nowIso,
      };
      writeFileDurable(hwmFile, JSON.stringify(initHwm, null, 2) + '\n', 0o600);
    }
    writeFileDurable(revFile, JSON.stringify(nextDoc, null, 2) + '\n', 0o600);
    writeFileDurable(hwmFile, JSON.stringify(nextHwm, null, 2) + '\n', 0o600);
    return { doc: nextDoc, policyGen: nextHwm };
  } finally {
    releaseLease(lease);
  }
}

export async function revokeLesson(
  stateRoot: string,
  lessonId: string,
  opts: { revSha256?: string; reason?: string; now?: () => number; authorityId?: string } = {},
): Promise<{ doc: RevocationStoreDoc; policyGen: PolicyGenDoc }> {
  if (!isValidLessonId(lessonId)) {
    throw new ResolverError('skill_source_invalid', `Invalid lesson id "${lessonId}".`, {
      suggestion: 'Pass a lowercase lesson slug matching ^[a-z0-9][a-z0-9-]{0,63}$.',
    });
  }
  if (opts.revSha256 !== undefined && !isValidSha256Hex(opts.revSha256)) {
    throw new ResolverError('skill_source_invalid', 'Revision digest must be a 64-character lowercase hex SHA-256.', {
      suggestion: 'Pass a full 64-char content_sha256 or omit --rev to revoke all revisions of the lesson.',
    });
  }
  return mutateRevocationStore(
    stateRoot,
    (doc, nextGen, nowIso) => {
      if (opts.revSha256) {
        const existing = doc.revoked_lessons[lessonId];
        if (!existing) {
          doc.revoked_lessons[lessonId] = {
            revoked_at: nowIso,
            ...(opts.reason ? { reason: opts.reason.slice(0, 256) } : {}),
            policy_gen: nextGen,
            revisions: [opts.revSha256],
          };
        } else if (existing.revisions && existing.revisions.length > 0) {
          const merged = existing.revisions.includes(opts.revSha256)
            ? existing.revisions
            : [...existing.revisions, opts.revSha256];
          doc.revoked_lessons[lessonId] = {
            revoked_at: nowIso,
            ...(opts.reason ? { reason: opts.reason.slice(0, 256) } : existing.reason ? { reason: existing.reason } : {}),
            policy_gen: nextGen,
            revisions: merged,
          };
        } else {
          doc.revoked_lessons[lessonId] = {
            revoked_at: nowIso,
            ...(opts.reason ? { reason: opts.reason.slice(0, 256) } : existing.reason ? { reason: existing.reason } : {}),
            policy_gen: nextGen,
          };
        }
        doc.revoked_digests[opts.revSha256] = {
          revoked_at: nowIso,
          ...(opts.reason ? { reason: opts.reason.slice(0, 256) } : {}),
          policy_gen: nextGen,
        };
      } else {
        const prev = doc.revoked_lessons[lessonId];
        if (prev?.revisions) {
          for (const sha of prev.revisions) {
            const dRec = doc.revoked_digests[sha];
            if (dRec && !dRec.lesson_id) {
              doc.revoked_digests[sha] = { ...dRec, lesson_id: lessonId };
            }
          }
        }
        doc.revoked_lessons[lessonId] = {
          revoked_at: nowIso,
          ...(opts.reason ? { reason: opts.reason.slice(0, 256) } : {}),
          policy_gen: nextGen,
        };
      }
      return doc;
    },
    { now: opts.now, authorityId: opts.authorityId, allowInit: true },
  );
}

export async function unrevokeLesson(
  stateRoot: string,
  lessonId: string,
  opts: { revSha256?: string; now?: () => number; authorityId?: string } = {},
): Promise<{ doc: RevocationStoreDoc; policyGen: PolicyGenDoc; removed: boolean }> {
  if (!isValidLessonId(lessonId)) {
    throw new ResolverError('skill_source_invalid', `Invalid lesson id "${lessonId}".`, {
      suggestion: 'Pass a lowercase lesson slug matching ^[a-z0-9][a-z0-9-]{0,63}$.',
    });
  }
  if (opts.revSha256 !== undefined && !isValidSha256Hex(opts.revSha256)) {
    throw new ResolverError('skill_source_invalid', 'Revision digest must be a 64-character lowercase hex SHA-256.', {
      suggestion: 'Pass a full 64-char content_sha256 or omit --rev to unrevoke the lesson.',
    });
  }
  let removed = false;
  const res = await mutateRevocationStore(
    stateRoot,
    (doc, nextGen, nowIso) => {
      const existing = doc.revoked_lessons[lessonId];
      if (opts.revSha256) {
        if (Object.prototype.hasOwnProperty.call(doc.revoked_digests, opts.revSha256)) {
          delete doc.revoked_digests[opts.revSha256];
          removed = true;
        }
        if (existing?.revisions && existing.revisions.includes(opts.revSha256)) {
          const rest = existing.revisions.filter(r => r !== opts.revSha256);
          if (rest.length === 0) delete doc.revoked_lessons[lessonId];
          else doc.revoked_lessons[lessonId] = { ...existing, revisions: rest, policy_gen: nextGen, revoked_at: nowIso };
          removed = true;
        }
      } else {
        if (existing) {
          if (existing.revisions) {
            for (const sha of existing.revisions) delete doc.revoked_digests[sha];
          }
          delete doc.revoked_lessons[lessonId];
          removed = true;
        }
        for (const [sha, dRec] of Object.entries(doc.revoked_digests)) {
          if (dRec.lesson_id === lessonId) {
            delete doc.revoked_digests[sha];
            removed = true;
          }
        }
      }
      return doc;
    },
    { now: opts.now, authorityId: opts.authorityId, allowInit: false },
  );
  return { ...res, removed };
}

export async function refreshRevocationStore(
  stateRoot: string,
  opts: { maxAgeS?: number; now?: () => number; authorityId?: string; allowInit?: boolean } = {},
): Promise<{ doc: RevocationStoreDoc; policyGen: PolicyGenDoc }> {
  const maxAgeS = opts.maxAgeS;
  if (maxAgeS !== undefined && (!Number.isInteger(maxAgeS) || maxAgeS < MIN_REVOCATIONS_MAX_AGE_S || maxAgeS > MAX_REVOCATIONS_MAX_AGE_S)) {
    throw new ResolverError('skill_source_invalid', `max_age_s must be an integer between ${MIN_REVOCATIONS_MAX_AGE_S} and ${MAX_REVOCATIONS_MAX_AGE_S}.`, {
      suggestion: 'Pass --max-age-s within [60, 604800] seconds.',
    });
  }
  return mutateRevocationStore(
    stateRoot,
    (doc) => ({ ...doc, ...(maxAgeS !== undefined ? { max_age_s: maxAgeS } : {}) }),
    { now: opts.now, authorityId: opts.authorityId, maxAgeS, allowInit: opts.allowInit ?? true },
  );
}

/**
 * Deterministic, bounded (< 1ms, zero subprocess) runtime/capability tag detector
 * for a bound workspace root.
 */
export function detectWorkspaceRuntimeTags(workspaceRoot: string): string[] {
  const tags = new Set<string>();
  let root: string;
  try {
    root = realpathSync(workspaceRoot);
    if (!statSync(root).isDirectory()) return [];
  } catch {
    return [];
  }

  const hasFile = (name: string): boolean => {
    try {
      const st = lstatSync(join(root, name));
      return !st.isSymbolicLink() && st.isFile();
    } catch {
      return false;
    }
  };

  if (hasFile('package.json')) {
    tags.add('node');
    tags.add('javascript');
    const rd = readRegularBoundedNoFollow(join(root, 'package.json'), MAX_RUNTIME_MANIFEST_BYTES);
    if (rd.ok) {
      try {
        const pkg = JSON.parse(rd.buf.toString('utf8')) as Record<string, unknown>;
        const depNames = new Set<string>();
        for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          const obj = pkg[field];
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            for (const k of Object.keys(obj)) depNames.add(k.toLowerCase());
          }
        }
        const joined = [...depNames].join(' ');
        const scriptsText = pkg.scripts && typeof pkg.scripts === 'object' ? JSON.stringify(pkg.scripts).toLowerCase() : '';
        if (depNames.has('typescript') || hasFile('tsconfig.json')) tags.add('typescript');
        if (depNames.has('better-sqlite3') || depNames.has('sqlite3') || depNames.has('sqlite') || joined.includes('sqlite') || scriptsText.includes('sqlite')) tags.add('sqlite');
        if (depNames.has('pg') || depNames.has('postgres') || depNames.has('@neondatabase/serverless') || depNames.has('drizzle-orm')) tags.add('postgres');
        if (depNames.has('mysql') || depNames.has('mysql2')) tags.add('mysql');
        if (depNames.has('redis') || depNames.has('ioredis')) tags.add('redis');
        if (depNames.has('express') || depNames.has('fastify') || depNames.has('koa') || depNames.has('hono')) tags.add('http');
        if (depNames.has('bullmq') || depNames.has('bull') || depNames.has('amqplib') || depNames.has('kafkajs') || depNames.has('@aws-sdk/client-sqs')) {
          tags.add('async_queue');
          tags.add('worker');
        }
        if (depNames.has('next') || depNames.has('react')) tags.add('react');
      } catch {
        // Ignore unparseable package.json
      }
    }
  }
  if (hasFile('tsconfig.json')) tags.add('typescript');
  if (hasFile('pyproject.toml') || hasFile('requirements.txt') || hasFile('setup.py')) tags.add('python');
  if (hasFile('Cargo.toml')) tags.add('rust');
  if (hasFile('go.mod')) tags.add('go');
  if (hasFile('Gemfile')) tags.add('ruby');
  if (hasFile('pom.xml') || hasFile('build.gradle') || hasFile('build.gradle.kts')) tags.add('java');
  if (hasFile('Dockerfile') || hasFile('docker-compose.yml') || hasFile('compose.yaml')) tags.add('docker');
  if (hasFile('bun.lock') || hasFile('bun.lockb') || hasFile('bunfig.toml')) tags.add('bun');

  try {
    const top = readdirSync(root, { withFileTypes: true }).slice(0, 128);
    for (const ent of top) {
      const lower = ent.name.toLowerCase();
      if (lower.endsWith('.sqlite') || lower.endsWith('.sqlite3') || lower.endsWith('.db')) tags.add('sqlite');
      if (lower.endsWith('.sql')) tags.add('sql');
    }
  } catch { /* ignore */ }

  return [...tags].filter(isValidCapabilityTag).sort(cmpPosix);
}

/**
 * Load 0600 ~/.gskills/private/scope-bindings.json fail-closed (never throws).
 */
export function loadScopeBindings(stateRoot: string): ScopeBindingsLoadResult {
  const file = scopeBindingsPath(stateRoot);
  const sym = assertNoSymlinkPath(stateRoot, file);
  if (!sym.ok) {
    return { status: 'invalid', path: file, bindings: [], reason: `scope_bindings_${sym.reason}` };
  }
  const rd = readRegularBoundedNoFollow(file, MAX_SCOPE_BINDINGS_BYTES, { requireOwnerOnlyMode: true });
  if (!rd.ok) {
    if (rd.missing) return { status: 'missing', path: file, bindings: [] };
    return { status: 'invalid', path: file, bindings: [], reason: `scope_bindings_${rd.reason}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rd.buf.toString('utf8'));
  } catch {
    return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_invalid_shape' };
  }
  const doc = parsed as Record<string, unknown>;
  if (doc.schema_version !== 1 || !Array.isArray(doc.bindings)) {
    return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_invalid_schema' };
  }

  const out: ScopeBindingEntry[] = [];
  for (const item of doc.bindings) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_entry_invalid' };
    }
    const e = item as Record<string, unknown>;
    if (typeof e.workspace_root !== 'string' || !isAbsolute(e.workspace_root) || e.workspace_root.includes('\0')) {
      return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_workspace_invalid' };
    }
    if (!isValidTenantId(e.tenant_id)) {
      return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_tenant_invalid' };
    }
    if (e.repo_id !== undefined && !isValidRepoId(e.repo_id)) {
      return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_repo_invalid' };
    }
    if (e.host_mediated !== undefined && typeof e.host_mediated !== 'boolean') {
      return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_host_mediated_invalid' };
    }
    if (e.owner_private !== undefined && typeof e.owner_private !== 'boolean') {
      return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_owner_private_invalid' };
    }
    const extraTags = parseValidatedTagList(e.extra_runtime_tags, 32);
    if (extraTags === null) {
      return { status: 'invalid', path: file, bindings: [], reason: 'scope_bindings_tags_invalid' };
    }
    out.push({
      workspace_root: resolve(e.workspace_root),
      tenant_id: e.tenant_id,
      ...(e.repo_id !== undefined ? { repo_id: e.repo_id } : {}),
      ...(e.host_mediated !== undefined ? { host_mediated: e.host_mediated } : {}),
      ...(e.owner_private !== undefined ? { owner_private: e.owner_private } : {}),
      ...(extraTags.length ? { extra_runtime_tags: extraTags } : {}),
      ...(typeof e.bound_at === 'string' ? { bound_at: e.bound_at } : {}),
    });
  }
  return { status: 'ok', path: file, bindings: out };
}

/**
 * Write or update one workspace binding in 0600 ~/.gskills/private/scope-bindings.json.
 */
export async function writeScopeBinding(
  stateRoot: string,
  entry: Omit<ScopeBindingEntry, 'bound_at'>,
  opts: { now?: () => number } = {},
): Promise<{ path: string; entry: ScopeBindingEntry; total: number }> {
  if (!isValidTenantId(entry.tenant_id)) {
    throw new ResolverError('skill_source_invalid', 'Invalid tenant id for scope binding.', {
      suggestion: 'Pass --tenant with a lowercase slug matching ^[a-z0-9][a-z0-9._-]{1,63}$.',
    });
  }
  if (entry.repo_id !== undefined && !isValidRepoId(entry.repo_id)) {
    throw new ResolverError('skill_source_invalid', 'Invalid repo id for scope binding.', {
      suggestion: 'Pass --repo-id matching ^[a-z0-9][a-z0-9._/-]{0,126}[a-z0-9]$ without .. or //.',
    });
  }
  const absWs = resolve(entry.workspace_root);
  let realWs: string;
  try {
    const lst = lstatSync(absWs);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new ResolverError('skill_source_invalid', 'Workspace path must be a plain non-symlink directory.', {
        suggestion: 'Pass the real repository root directory path to gskills lesson bind.',
      });
    }
    realWs = realpathSync(absWs);
  } catch (err) {
    if (err instanceof ResolverError) throw err;
    throw new ResolverError('skill_source_unreadable', 'Workspace directory does not exist or is unreadable.', {
      suggestion: 'Pass an existing local repository directory to gskills lesson bind.',
    });
  }

  const privDir = join(stateRoot, PRIVATE_DIR_NAME);
  const symDir = assertNoSymlinkPath(stateRoot, privDir);
  if (!symDir.ok) {
    throw new ResolverError('skill_source_unreadable', `Private bindings directory failed symlink check (${symDir.reason}).`, {
      suggestion: 'Ensure ~/.gskills/private is a regular 0700 directory without symlinks.',
    });
  }
  ensureDir(privDir);

  const file = scopeBindingsPath(stateRoot);
  const lockFile = scopeBindingsLockPath(stateRoot);
  for (const target of [file, lockFile]) {
    const sym = assertNoSymlinkPath(stateRoot, target);
    if (!sym.ok) {
      throw new ResolverError('skill_source_unreadable', `Scope bindings path failed symlink check (${sym.reason}).`, {
        suggestion: 'Remove symbolic links under ~/.gskills/private and retry.',
      });
    }
  }

  const nowFn = opts.now ?? Date.now;
  const lease = await acquireLease(lockFile, {
    purpose: 'scope-bindings-rmw',
    leaseMs: POLICY_LEASE_MS,
    retries: 4,
    waitMs: 100,
    now: nowFn,
  });
  try {
    const loaded = loadScopeBindings(stateRoot);
    if (loaded.status === 'invalid') {
      throw new ResolverError('skill_source_invalid', `Refusing to overwrite invalid scope-bindings.json (${loaded.reason ?? 'invalid'}).`, {
        suggestion: 'Repair permissions (0600) or JSON syntax in ~/.gskills/private/scope-bindings.json first.',
      });
    }
    const nextEntry: ScopeBindingEntry = {
      workspace_root: realWs,
      tenant_id: entry.tenant_id,
      ...(entry.repo_id !== undefined ? { repo_id: entry.repo_id } : {}),
      host_mediated: Boolean(entry.host_mediated),
      ...(entry.owner_private !== undefined ? { owner_private: entry.owner_private } : {}),
      ...(entry.extra_runtime_tags?.length ? { extra_runtime_tags: [...new Set(entry.extra_runtime_tags)].sort(cmpPosix) } : {}),
      bound_at: new Date(nowFn()).toISOString(),
    };
    const filtered = loaded.bindings.filter(b => resolve(b.workspace_root) !== realWs);
    filtered.push(nextEntry);
    filtered.sort((a, b) => cmpPosix(a.workspace_root, b.workspace_root));
    const doc: ScopeBindingsDoc = { schema_version: 1, bindings: filtered };
    writeFileDurable(file, JSON.stringify(doc, null, 2) + '\n', 0o600);
    return { path: file, entry: nextEntry, total: filtered.length };
  } finally {
    releaseLease(lease);
  }
}

export async function removeScopeBinding(
  stateRoot: string,
  workspaceRoot: string,
  opts: { now?: () => number } = {},
): Promise<{ path: string; removed: boolean; total: number }> {
  const absWs = resolve(workspaceRoot);
  let realWs = absWs;
  try { realWs = realpathSync(absWs); } catch { /* allow unbinding removed directory */ }

  const privDir = join(stateRoot, PRIVATE_DIR_NAME);
  if (!existsSync(privDir)) return { path: scopeBindingsPath(stateRoot), removed: false, total: 0 };
  const file = scopeBindingsPath(stateRoot);
  const lockFile = scopeBindingsLockPath(stateRoot);
  for (const target of [privDir, file, lockFile]) {
    const sym = assertNoSymlinkPath(stateRoot, target);
    if (!sym.ok) {
      throw new ResolverError('skill_source_unreadable', `Scope bindings path failed symlink check (${sym.reason}).`, {
        suggestion: 'Remove symbolic links under ~/.gskills/private and retry.',
      });
    }
  }

  const nowFn = opts.now ?? Date.now;
  const lease = await acquireLease(lockFile, {
    purpose: 'scope-bindings-rmw',
    leaseMs: POLICY_LEASE_MS,
    retries: 4,
    waitMs: 100,
    now: nowFn,
  });
  try {
    const loaded = loadScopeBindings(stateRoot);
    if (loaded.status === 'missing') return { path: file, removed: false, total: 0 };
    if (loaded.status === 'invalid') {
      throw new ResolverError('skill_source_invalid', `Refusing to edit invalid scope-bindings.json (${loaded.reason ?? 'invalid'}).`, {
        suggestion: 'Repair permissions (0600) or JSON syntax in ~/.gskills/private/scope-bindings.json first.',
      });
    }
    const next = loaded.bindings.filter(b => resolve(b.workspace_root) !== realWs && resolve(b.workspace_root) !== absWs);
    const removed = next.length !== loaded.bindings.length;
    if (removed) {
      writeFileDurable(file, JSON.stringify({ schema_version: 1, bindings: next }, null, 2) + '\n', 0o600);
    }
    return { path: file, removed, total: next.length };
  } finally {
    releaseLease(lease);
  }
}

/**
 * Derive a trusted host CallerScope for a workspace directory from 0600
 * ~/.gskills/private/scope-bindings.json + auto-detected runtime_tags.
 * Unconfigured installs resolve to { lessons_enabled: false } (OFF by default).
 */
export function resolveCallerScopeForWorkspace(
  stateRoot: string,
  cwd: string | undefined,
  opts: {
    env?: NodeJS.ProcessEnv;
    hostMediated?: boolean;
    ownerPrivate?: boolean;
    extraRuntimeTags?: readonly string[];
    revocationsMaxAgeS?: number;
  } = {},
): ScopeResolutionResult {
  const env = opts.env ?? process.env;
  if (isLessonsKillSwitchOn(env)) {
    return { status: 'kill_switch', scope: { lessons_enabled: false }, reason: 'GSKILLS_LESSONS=off' };
  }
  const loaded = loadScopeBindings(stateRoot);
  if (loaded.status === 'invalid') {
    return { status: 'invalid', scope: { lessons_enabled: false }, reason: loaded.reason };
  }
  if (loaded.status === 'missing' || !cwd || !cwd.trim()) {
    return { status: 'unbound', scope: { lessons_enabled: false }, reason: loaded.status === 'missing' ? 'scope_bindings_missing' : 'cwd_missing' };
  }
  let realCwd: string;
  try {
    realCwd = realpathSync(resolve(cwd));
  } catch {
    return { status: 'unbound', scope: { lessons_enabled: false }, reason: 'cwd_unresolvable' };
  }

  let best: ScopeBindingEntry | null = null;
  let bestReal = '';
  for (const b of loaded.bindings) {
    let bReal: string;
    try { bReal = realpathSync(b.workspace_root); } catch { continue; }
    if (realCwd === bReal || realCwd.startsWith(bReal + sep)) {
      if (!best || bReal.length > bestReal.length) {
        best = b;
        bestReal = bReal;
      }
    }
  }
  if (!best) {
    return { status: 'unbound', scope: { lessons_enabled: false }, reason: 'workspace_not_bound' };
  }

  const detected = detectWorkspaceRuntimeTags(bestReal);
  const tagSet = new Set<string>(detected);
  for (const t of best.extra_runtime_tags ?? []) tagSet.add(t);
  for (const t of opts.extraRuntimeTags ?? []) {
    if (isValidCapabilityTag(t)) tagSet.add(t);
  }
  const hostMediated = opts.hostMediated !== undefined ? opts.hostMediated : Boolean(best.host_mediated);
  const ownerPrivate = opts.ownerPrivate !== undefined ? opts.ownerPrivate : Boolean(best.owner_private);

  return {
    status: 'bound',
    binding: best,
    scope: {
      tenant_id: best.tenant_id,
      ...(best.repo_id ? { repo_id: best.repo_id } : {}),
      workspace_root: bestReal,
      runtime_tags: [...tagSet].sort(cmpPosix),
      host_mediated: hostMediated,
      owner_private: ownerPrivate,
      lessons_enabled: true,
      ...(opts.revocationsMaxAgeS !== undefined ? { revocations_max_age_s: opts.revocationsMaxAgeS } : {}),
    },
  };
}

/**
 * THE SINGLE SHARED LESSON BOUNDARY EVALUATOR across all 6 surfaces.
 *
 * Non-lesson skills (`!meta.les`) immediately return `{ allow: true, isLesson: false }`
 * with zero overhead, preserving 100% compatibility for all 177 public catalog skills.
 */
export function evaluateLessonBoundary(
  meta: { id: string; path?: string; les?: LessonMeta },
  ctx: LessonBoundaryContext,
): LessonBoundaryDecision {
  const les = meta.les;
  if (!les) return { allow: true, isLesson: false };

  const env = ctx.env ?? process.env;
  if (isLessonsKillSwitchOn(env) || ctx.callerScope?.lessons_enabled === false) {
    return { allow: false, isLesson: true, reason: 'kill_switch', authorizedCaller: false };
  }

  if (ctx.receipt !== undefined && ctx.receipt?.catalog?.lesson_policy !== 1) {
    return { allow: false, isLesson: true, reason: 'lesson_policy_missing', authorizedCaller: false };
  }

  if (les.inv || !isValidLessonId(les.id) || !isValidSha256Hex(les.sha)) {
    return { allow: false, isLesson: true, reason: 'lesson_invalid', authorizedCaller: false };
  }

  const scope = ctx.callerScope;

  let scopeAuthorized = false;
  if (les.vis === 'public') {
    scopeAuthorized = true;
  } else if (les.vis === 'private') {
    if (ctx.audience === 'others' || scope?.owner_private !== true) {
      return { allow: false, isLesson: true, reason: 'private_unauthorized', authorizedCaller: false };
    }
    if (les.ten?.length && (!scope?.tenant_id || !les.ten.includes(scope.tenant_id))) {
      return { allow: false, isLesson: true, reason: 'tenant_mismatch', authorizedCaller: false };
    }
    if (les.rep?.length && (!scope?.repo_id || !les.rep.includes(scope.repo_id))) {
      return { allow: false, isLesson: true, reason: 'repo_mismatch', authorizedCaller: false };
    }
    scopeAuthorized = true;
  } else if (les.vis === 'scoped') {
    if (!scope?.tenant_id) {
      return { allow: false, isLesson: true, reason: 'scope_unbound', authorizedCaller: false };
    }
    if (!les.ten?.includes(scope.tenant_id)) {
      return { allow: false, isLesson: true, reason: 'tenant_mismatch', authorizedCaller: false };
    }
    if (les.rep?.length && (!scope.repo_id || !les.rep.includes(scope.repo_id))) {
      return { allow: false, isLesson: true, reason: 'repo_mismatch', authorizedCaller: false };
    }
    scopeAuthorized = true;
  } else {
    return { allow: false, isLesson: true, reason: 'lesson_invalid', authorizedCaller: false };
  }

  const requiresMediation = les.vis === 'scoped' || les.vis === 'private' || les.vlt === true;
  if (requiresMediation && scope?.host_mediated !== true) {
    return { allow: false, isLesson: true, reason: 'host_unmediated', authorizedCaller: scopeAuthorized };
  }

  const rev = ctx.revocations;
  if (!rev) {
    return { allow: false, isLesson: true, reason: 'revocation_unconfigured', authorizedCaller: scopeAuthorized };
  }
  if (rev.status === 'unconfigured') {
    return { allow: false, isLesson: true, reason: 'revocation_unconfigured', authorizedCaller: scopeAuthorized };
  }
  if (rev.status === 'corrupt') {
    return { allow: false, isLesson: true, reason: 'revocation_corrupt', authorizedCaller: scopeAuthorized };
  }
  if (rev.status === 'rollback_detected') {
    return { allow: false, isLesson: true, reason: 'revocation_rollback', authorizedCaller: scopeAuthorized };
  }
  if (rev.status === 'stale') {
    return { allow: false, isLesson: true, reason: 'revocation_stale', authorizedCaller: scopeAuthorized };
  }
  if (isLessonRevoked(rev, les.id, les.sha)) {
    return { allow: false, isLesson: true, reason: 'revoked', authorizedCaller: scopeAuthorized };
  }

  const tags = new Set((scope?.runtime_tags ?? []).map(t => t.toLowerCase()));
  if (les.req?.length) {
    for (const r of les.req) {
      if (!tags.has(r.toLowerCase())) {
        return { allow: false, isLesson: true, reason: 'incompatible_missing_requires', authorizedCaller: scopeAuthorized };
      }
    }
  }
  if (les.inc?.length) {
    for (const inc of les.inc) {
      if (tags.has(inc.toLowerCase())) {
        return { allow: false, isLesson: true, reason: 'incompatible_conflict', authorizedCaller: scopeAuthorized };
      }
    }
  }

  if (ctx.verifyDiskDigest) {
    const dir = ctx.skillDir ?? (meta.path ? dirname(meta.path) : null);
    if (!dir) {
      return { allow: false, isLesson: true, reason: 'digest_mismatch', authorizedCaller: scopeAuthorized };
    }
    const tree = computeCanonicalLessonTreeSha256(dir);
    if (!tree.ok || tree.sha256 !== les.sha) {
      return { allow: false, isLesson: true, reason: 'digest_mismatch', authorizedCaller: scopeAuthorized };
    }
  }

  return {
    allow: true,
    isLesson: true,
    rev: les.sha.slice(0, 8),
    sha256: les.sha,
    vaulted: Boolean(les.vlt || les.vis !== 'public'),
  };
}

/**
 * Inspect lesson subsystem health for `gskills lesson status` and `gskills doctor`.
 * On unconfigured installs (no lessons dir, no scope-bindings), returns zero problems.
 */
export function inspectLessonHealth(
  stateRoot: string,
  opts: { env?: NodeJS.ProcessEnv; now?: () => number; authorityId?: string } = {},
): LessonDiagnosticSummary {
  const env = opts.env ?? process.env;
  const killSwitch = isLessonsKillSwitchOn(env);
  const rev = loadRevocationStore(stateRoot, { now: opts.now, authorityId: opts.authorityId });
  const bindings = loadScopeBindings(stateRoot);
  const vRoot = lessonsVaultRoot(stateRoot);
  const sRoot = lessonsStagedRoot(stateRoot);

  const tenants: string[] = [];
  let lessonCount = 0;
  const tampered: string[] = [];
  const vaultExists = existsSync(vRoot);
  if (vaultExists) {
    const symV = assertNoSymlinkPath(stateRoot, vRoot);
    if (symV.ok) {
      try {
        for (const tEnt of readdirSync(vRoot, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name))) {
          if (!tEnt.isDirectory() || tEnt.isSymbolicLink() || !isValidTenantId(tEnt.name)) continue;
          tenants.push(tEnt.name);
          const tDir = join(vRoot, tEnt.name);
          for (const lEnt of readdirSync(tDir, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name))) {
            if (!lEnt.isDirectory() || lEnt.isSymbolicLink()) continue;
            const lDir = join(tDir, lEnt.name);
            if (!existsSync(join(lDir, 'SKILL.md'))) continue;
            lessonCount += 1;
            const lm = readLessonMetaForSkillDir(lDir, { stateRoot });
            if (!lm || lm.inv) tampered.push(`${tEnt.name}/${lEnt.name}`);
          }
        }
      } catch { /* ignore */ }
    }
  }

  let stagedCount = 0;
  if (existsSync(sRoot)) {
    try {
      stagedCount = readdirSync(sRoot, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.')).length;
    } catch { /* ignore */ }
  }

  const configured = rev.status !== 'unconfigured' || bindings.status !== 'missing' || lessonCount > 0;
  const unmediatedCount = bindings.bindings.filter(b => !b.host_mediated).length;
  const problems: LessonDiagnosticSummary['problems'] = [];

  if (configured) {
    if (rev.status === 'corrupt' || rev.status === 'rollback_detected' || rev.status === 'stale' || (rev.status === 'unconfigured' && (lessonCount > 0 || bindings.bindings.length > 0))) {
      problems.push({
        code: 'GSKILLS_REVOCATION_STORE_INVALID',
        severity: 'error',
        message: `Lesson revocation store is ${rev.status}${rev.reason ? ` (${rev.reason})` : ''}; scoped lessons are blocked fail-closed while public catalog skills stay live.`,
        fix: 'Run "gskills lesson refresh-revocations" (or repair ~/.gskills/lessons/revocations.json and .policy-gen).',
      });
    }
    if (bindings.status === 'invalid') {
      problems.push({
        code: 'GSKILLS_SCOPE_BINDINGS_INVALID',
        severity: 'error',
        message: `Scope bindings file ~/.gskills/private/scope-bindings.json is invalid (${bindings.reason ?? 'invalid'}); scoped lessons are blocked fail-closed.`,
        fix: 'Ensure ~/.gskills/private/scope-bindings.json is a regular 0600 JSON file and re-run "gskills lesson bind".',
      });
    }
    if (tampered.length > 0) {
      problems.push({
        code: 'GSKILLS_LESSON_UNAVAILABLE',
        severity: 'error',
        message: `Vaulted lesson(s) failed canonical content_sha256 or provenance verification: ${tampered.join(', ')}.`,
        fix: 'Re-vet and re-admit the affected lesson(s), or revoke them with "gskills lesson revoke <id>".',
      });
    }
    if (unmediatedCount > 0 && lessonCount > 0) {
      problems.push({
        code: 'GSKILLS_LESSON_HOST_UNMEDIATED',
        severity: 'warning',
        message: `${unmediatedCount} bound workspace(s) lack host_mediated raw-read isolation (host_unmediated); vaulted lessons stay omitted on same-UID unmediated hosts.`,
        fix: 'Use a mediated host (such as OpenClaw gskills_read with an isolated workspace readRoot) or sandbox the vault before setting --host-mediated.',
      });
    }
  }

  return {
    configured,
    enabled: configured && !killSwitch && rev.status === 'ok' && bindings.status === 'ok' && bindings.bindings.length > 0,
    kill_switch: killSwitch,
    revocations: {
      status: rev.status,
      path: rev.path,
      authority_id: rev.doc?.authority_id ?? null,
      policy_gen: rev.policyGen ?? null,
      hwm_policy_gen: rev.hwmPolicyGen ?? null,
      age_s: rev.ageS ?? null,
      max_age_s: rev.maxAgeS ?? rev.doc?.max_age_s ?? null,
      revoked_lessons: rev.doc ? Object.keys(rev.doc.revoked_lessons).length : 0,
      revoked_digests: rev.doc ? Object.keys(rev.doc.revoked_digests).length : 0,
      ...(rev.reason ? { reason: rev.reason } : {}),
    },
    scope_bindings: {
      status: bindings.status,
      path: bindings.path,
      count: bindings.bindings.length,
      unmediated_count: unmediatedCount,
      ...(bindings.reason ? { reason: bindings.reason } : {}),
    },
    vault: {
      root: vRoot,
      tenants,
      lesson_count: lessonCount,
      tampered_lessons: tampered,
    },
    staged_count: stagedCount,
    problems,
  };
}
