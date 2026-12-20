// Operator lifecycle commands for scoped clean-room lessons:
//   gskills lesson admit <staged-dir|id[@rev]> --tenant <id> [--index] [--json]
//   gskills lesson bind <repo-path> --tenant <id> [--repo-id <id>] [--host-mediated] [--owner-private] [--tag <cap>...] [--json]
//   gskills lesson bind <repo-path> --unbind [--json]
//   gskills lesson revoke <lesson-id> [--rev <sha8|sha64>] [--reason <text>] [--json]
//   gskills lesson unrevoke <lesson-id> [--rev <sha8|sha64>] [--json]
//   gskills lesson refresh-revocations [--max-age-s <seconds>] [--json]
//   gskills lesson status [--cwd <dir>] [--json]
//   gskills lesson read <lesson-id> [--cwd <dir>] [--json]
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoSymlinkPath,
  buildSkillIndex,
  computeCanonicalLessonTreeSha256,
  detectWorkspaceRuntimeTags,
  evaluateLessonBoundary,
  inspectLessonHealth,
  isLessonRevoked,
  isLessonsKillSwitchOn,
  isValidCapabilityTag,
  isValidLessonId,
  isValidRepoId,
  isValidSha256Hex,
  isValidTenantId,
  lessonsStagedRoot,
  lessonsTenantVaultDir,
  lessonVaultCatalogName,
  lessonsVaultRoot,
  loadRevocationStore,
  readLessonMetaForSkillDir,
  refreshRevocationStore,
  removeScopeBinding,
  resolveCallerScopeForWorkspace,
  revokeLesson,
  unrevokeLesson,
  writeScopeBinding,
} from '../core/resolver.js';
import { GskillsError } from './errors.mjs';
import { validateLessonBlock } from './lesson-schema.mjs';
import { resolverRuntime } from './resolver.mjs';
import { gskillsPaths, readJson } from './util.mjs';

const HEX_PREFIX_RE = /^[0-9a-f]{8,64}$/;
const cmpPosix = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function mapPolicyMutationError(err, fallbackMsg) {
  if (err instanceof GskillsError) return err;
  const msg = String(err?.message ?? err ?? fallbackMsg);
  if (/revocation store|rollback|corrupt|authority_mismatch|symlink/i.test(msg)) {
    return new GskillsError('GSKILLS_REVOCATION_STORE_INVALID', msg, {
      side: 'none',
      cause: err,
      fix: 'Inspect ~/.gskills/lessons/revocations.json and .policy-gen before retrying.',
    });
  }
  if (/scope-bindings|scope bindings|permissions/i.test(msg)) {
    return new GskillsError('GSKILLS_SCOPE_BINDINGS_INVALID', msg, {
      side: 'none',
      cause: err,
      fix: 'Ensure ~/.gskills/private/scope-bindings.json is a regular 0600 JSON file and retry.',
    });
  }
  return new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', msg, {
    side: 'none',
    cause: err,
    fix: 'Check command arguments and retry.',
  });
}

function copyTreeNoSymlinks(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name));
  for (const ent of entries) {
    if (ent.name.startsWith('.')) {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Hidden files are refused inside a lesson bundle.', {
        side: 'none',
        fix: 'Re-vet the lesson cleanly with "gskills lesson vet".',
      });
    }
    const srcFull = path.join(srcDir, ent.name);
    const dstFull = path.join(dstDir, ent.name);
    if (ent.isSymbolicLink()) {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Symbolic links are refused inside a lesson bundle.', {
        side: 'none',
        fix: 'Replace symbolic links with regular files and re-vet.',
      });
    }
    if (ent.isDirectory()) {
      copyTreeNoSymlinks(srcFull, dstFull);
      continue;
    }
    if (!ent.isFile()) {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Special files are refused inside a lesson bundle.', {
        side: 'none',
        fix: 'Keep only regular files in the lesson bundle.',
      });
    }
    const buf = fs.readFileSync(srcFull);
    const fd = fs.openSync(dstFull, 'wx', 0o600);
    try {
      let off = 0;
      while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

function collectKnownDigestsForLesson(stateRoot, lessonId) {
  const digests = new Set();
  const rev = loadRevocationStore(stateRoot);
  if (rev.doc) {
    const rec = rev.doc.revoked_lessons[lessonId];
    if (rec?.revisions) for (const d of rec.revisions) digests.add(d);
    for (const d of Object.keys(rev.doc.revoked_digests)) digests.add(d);
  }
  const scanDir = (dir) => {
    if (!fs.existsSync(dir)) return;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        const provPath = path.join(dir, ent.name, 'provenance.json');
        if (!fs.existsSync(provPath)) continue;
        try {
          const doc = JSON.parse(fs.readFileSync(provPath, 'utf8'));
          if (doc?.lesson?.lesson_id === lessonId && isValidSha256Hex(doc.lesson.content_sha256)) {
            digests.add(doc.lesson.content_sha256);
          }
        } catch {}
      }
    } catch {}
  };
  scanDir(lessonsStagedRoot(stateRoot));
  const vRoot = lessonsVaultRoot(stateRoot);
  if (fs.existsSync(vRoot)) {
    try {
      for (const tEnt of fs.readdirSync(vRoot, { withFileTypes: true })) {
        if (tEnt.isDirectory() && !tEnt.isSymbolicLink()) scanDir(path.join(vRoot, tEnt.name));
      }
    } catch {}
  }
  return [...digests].sort(cmpPosix);
}

function resolveRevDigest(stateRoot, lessonId, rawRev) {
  if (!rawRev) return undefined;
  const norm = String(rawRev).trim().toLowerCase();
  if (/^[0-9a-f]{1,7}$/.test(norm)) {
    throw new GskillsError('GSKILLS_LESSON_AMBIGUOUS_REV', '--rev prefix "' + norm + '" is too short to disambiguate safely (minimum 8 hex characters).', {
      side: 'none',
      fix: 'Pass at least 8 hex characters (e.g. a1b2c3d4) or the full 64-character content_sha256.',
    });
  }
  if (!HEX_PREFIX_RE.test(norm)) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', '--rev must be an 8- to 64-character lowercase hex SHA-256 prefix.', {
      side: 'none',
      fix: 'Pass an 8-char revision prefix (e.g. a1b2c3d4) or full 64-char content_sha256.',
    });
  }
  if (norm.length === 64) return norm;
  const matches = collectKnownDigestsForLesson(stateRoot, lessonId).filter((d) => d.startsWith(norm));
  if (matches.length === 0) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'No staged, vaulted, or revoked revision matched prefix ' + norm + ' for lesson "' + lessonId + '".', {
      side: 'none',
      fix: 'Pass the full 64-character content_sha256 or omit --rev to target all revisions.',
    });
  }
  if (matches.length > 1) {
    throw new GskillsError('GSKILLS_LESSON_AMBIGUOUS_REV', 'Revision prefix "' + norm + '" matched ' + matches.length + ' distinct revisions of "' + lessonId + '".', {
      side: 'none',
      fix: 'Pass a longer unique prefix or the full 64-character content_sha256.',
      context: { match_count: matches.length },
    });
  }
  return matches[0];
}

function resolveStagedSourceDir(stateRoot, targetRef) {
  if (!targetRef || !String(targetRef).trim()) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills lesson admit requires <staged-dir|id[@rev]>.', {
      side: 'none',
      fix: 'Run "gskills lesson admit <staged-dir|id@sha8> --tenant <id>".',
    });
  }
  const trimmed = String(targetRef).trim();
  const stagedRoot = lessonsStagedRoot(stateRoot);

  // Direct directory path?
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.startsWith('.')) {
    const abs = path.resolve(trimmed);
    let st;
    try { st = fs.lstatSync(abs); } catch {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Staged lesson directory does not exist.', {
        side: 'none',
        fix: 'Stage a lesson first with "gskills lesson vet" and pass its staged path or id@rev.',
      });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson source must be a regular non-symlink directory.', {
        side: 'none',
        fix: 'Pass a regular staged lesson directory created by "gskills lesson vet".',
      });
    }
    return abs;
  }

  // Lookup in ~/.gskills/lessons/staged by id or id@revPrefix
  let idPart = trimmed;
  let revPrefix = null;
  if (trimmed.includes('@')) {
    const parts = trimmed.split('@');
    if (parts.length !== 2 || !isValidLessonId(parts[0]) || !HEX_PREFIX_RE.test(parts[1].toLowerCase())) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid lesson reference: expected <id> or <id>@<hex-rev>.', {
        side: 'none',
        fix: 'Run "gskills lesson admit <id>@<sha8> --tenant <id>".',
      });
    }
    idPart = parts[0];
    revPrefix = parts[1].toLowerCase();
  } else if (!isValidLessonId(idPart)) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid lesson id "' + idPart + '".', {
      side: 'none',
      fix: 'Pass a valid lowercase lesson id or staged directory path.',
    });
  }

  if (!fs.existsSync(stagedRoot)) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'No staged lessons found under ' + stagedRoot + '.', {
      side: 'none',
      fix: 'Run "gskills lesson vet <dir> --repo <project-root> ..." first.',
    });
  }
  const sym = assertNoSymlinkPath(stateRoot, stagedRoot);
  if (!sym.ok) {
    throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Staged lessons directory failed symlink check.', {
      side: 'none',
      fix: 'Ensure ~/.gskills/lessons/staged is a regular directory without symbolic links.',
    });
  }

  const candidates = [];
  for (const ent of fs.readdirSync(stagedRoot, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name))) {
    if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
    const dir = path.join(stagedRoot, ent.name);
    const provFile = path.join(dir, 'provenance.json');
    if (!fs.existsSync(provFile)) continue;
    try {
      const p = JSON.parse(fs.readFileSync(provFile, 'utf8'));
      const les = p?.lesson;
      if (les?.lesson_id !== idPart) continue;
      if (revPrefix && !String(les.content_sha256 ?? '').startsWith(revPrefix)) continue;
      candidates.push({ dir, sha: les.content_sha256 });
    } catch {}
  }
  if (candidates.length === 0) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'No staged lesson matched "' + trimmed + '".', {
      side: 'none',
      fix: 'Run "gskills lesson vet" first or check "gskills lesson status".',
    });
  }
  if (candidates.length > 1) {
    throw new GskillsError('GSKILLS_LESSON_AMBIGUOUS_REV', 'Reference "' + trimmed + '" matched ' + candidates.length + ' staged revisions.', {
      side: 'none',
      fix: 'Specify a unique "<id>@<sha8>" or full 64-char revision prefix.',
      context: { match_count: candidates.length },
    });
  }
  return candidates[0].dir;
}

export const LESSON_OPS_HELP =
  'Operator lifecycle commands:\n' +
  '  gskills lesson admit <staged-dir|id[@rev]> --tenant <id> [--index] [--json]\n' +
  '  gskills lesson bind <repo-path> --tenant <id> [--repo-id <id>] [--host-mediated] [--owner-private] [--tag <cap>...] [--json]\n' +
  '  gskills lesson bind <repo-path> --unbind [--json]\n' +
  '  gskills lesson revoke <lesson-id> [--rev <sha8|sha64>] [--reason <text>] [--json]\n' +
  '  gskills lesson unrevoke <lesson-id> [--rev <sha8|sha64>] [--json]\n' +
  '  gskills lesson refresh-revocations [--max-age-s <seconds>] [--json]\n' +
  '  gskills lesson status [--cwd <dir>] [--json]\n' +
  '  gskills lesson read <lesson-id> [--cwd <dir>] [--json]\n';

export async function admitLesson(targetRef, { tenant, index = false, gskillsHome, env = process.env, now = Date.now } = {}) {
  const stateRoot = gskillsHome ?? gskillsPaths(env).gskills;
  if (!isValidTenantId(tenant)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills lesson admit requires a valid --tenant <id>.', {
      side: 'none',
      fix: 'Pass --tenant matching ^[a-z0-9][a-z0-9._-]{1,63}$.',
    });
  }

  const srcDir = resolveStagedSourceDir(stateRoot, targetRef);
  const tree = computeCanonicalLessonTreeSha256(srcDir);
  if (!tree.ok) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Staged lesson tree failed integrity verification (' + tree.reason + ').', {
      side: 'none',
      fix: 'Re-vet the lesson cleanly with "gskills lesson vet".',
    });
  }

  const provPath = path.join(srcDir, 'provenance.json');
  let prov;
  try {
    const pSt = fs.lstatSync(provPath);
    if (pSt.isSymbolicLink() || !pSt.isFile()) throw new Error('non-regular provenance.json');
    prov = JSON.parse(fs.readFileSync(provPath, 'utf8'));
  } catch (err) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Staged lesson provenance.json is missing or unreadable.', {
      side: 'none',
      cause: err,
      fix: 'Re-vet the lesson cleanly with "gskills lesson vet".',
    });
  }

  const validated = validateLessonBlock(prov?.lesson, { expectedContentSha256: tree.sha256 });
  if (!validated.ok) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson provenance failed schema/digest verification (' + validated.errors.length + ' error(s)).', {
      side: 'none',
      fix: 'Re-vet the lesson cleanly with "gskills lesson vet".',
      context: { errors: validated.errors.slice(0, 10) },
    });
  }

  const les = prov.lesson;
  const vis = les.access_scope.visibility;
  if (vis === 'scoped' && !(les.access_scope.allowed_tenants ?? []).includes(tenant)) {
    throw new GskillsError('GSKILLS_LESSON_SCOPE_UNBOUND', 'Tenant "' + tenant + '" is not in lesson access_scope.allowed_tenants.', {
      side: 'none',
      fix: 'Admit into an authorized tenant or re-vet with --allow-tenant ' + tenant + '.',
    });
  }

  // Ensure revocation store is healthy (initialize cleanly on first enrollment; fail closed on corrupt/rollback/stale)
  let revSnap = loadRevocationStore(stateRoot, { now });
  if (revSnap.status === 'unconfigured') {
    try {
      await refreshRevocationStore(stateRoot, { now, allowInit: true });
      revSnap = loadRevocationStore(stateRoot, { now });
    } catch (err) {
      throw mapPolicyMutationError(err, 'Could not initialize revocation store.');
    }
  }
  if (revSnap.status !== 'ok') {
    throw new GskillsError('GSKILLS_REVOCATION_STORE_INVALID', 'Cannot admit lesson while revocation store is ' + revSnap.status + '.', {
      side: 'none',
      fix: 'Repair or refresh ~/.gskills/lessons/revocations.json before admitting lessons.',
    });
  }
  if (isLessonRevoked(revSnap, les.lesson_id, tree.sha256)) {
    throw new GskillsError('GSKILLS_LESSON_UNAVAILABLE', 'Lesson "' + les.lesson_id + '@' + tree.sha256.slice(0, 8) + '" is currently revoked.', {
      side: 'none',
      fix: 'Unrevoke the lesson explicitly or vet a fixed revision before admitting.',
    });
  }

  const tenantVault = lessonsTenantVaultDir(stateRoot, tenant);
  const symVault = assertNoSymlinkPath(stateRoot, tenantVault);
  if (!symVault.ok) {
    throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Lessons vault path failed symlink check (' + symVault.reason + ').', {
      side: 'none',
      fix: 'Remove symbolic links under ~/.gskills/lessons/vault and retry.',
    });
  }
  fs.mkdirSync(tenantVault, { recursive: true, mode: 0o700 });

  const destDir = path.join(tenantVault, les.lesson_id);
  const symDest = assertNoSymlinkPath(stateRoot, destDir);
  if (!symDest.ok) {
    throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Destination vault slot failed symlink check.', {
      side: 'none',
      fix: 'Remove symbolic links under ~/.gskills/lessons/vault and retry.',
    });
  }

  const tmpDir = path.join(tenantVault, '.admit-' + les.lesson_id + '-' + randomBytes(6).toString('hex'));
  const backupDir = path.join(tenantVault, '.prev-' + les.lesson_id + '-' + randomBytes(6).toString('hex'));
  let movedOld = false;
  try {
    copyTreeNoSymlinks(srcDir, tmpDir);
    const verifyDest = computeCanonicalLessonTreeSha256(tmpDir);
    if (!verifyDest.ok || verifyDest.sha256 !== tree.sha256) {
      throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Post-copy digest verification failed.', {
        side: 'none',
        fix: 'Retry admitting the staged lesson.',
      });
    }
    if (fs.existsSync(destDir)) {
      fs.renameSync(destDir, backupDir);
      movedOld = true;
    }
    fs.renameSync(tmpDir, destDir);
    if (movedOld) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    }
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    if (movedOld && !fs.existsSync(destDir) && fs.existsSync(backupDir)) {
      try { fs.renameSync(backupDir, destDir); } catch {}
    }
    if (err instanceof GskillsError) throw err;
    throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Failed to write lesson into isolated vault.', {
      side: 'unknown',
      cause: err,
      fix: 'Check permissions on ~/.gskills/lessons/vault and retry.',
    });
  }

  let catalog = null;
  if (index) {
    const catName = lessonVaultCatalogName(tenant);
    const paths = gskillsPaths({ ...env, GSKILLS_HOME: stateRoot });
    const state = readJson(paths.state, {});
    const baseRuntime = resolverRuntime(paths, state, { ...env, GSKILLS_HOME: stateRoot }, 'claude-code');
    const runtime = { ...baseRuntime, paths: { ...baseRuntime.paths, stateRoot } };
    await buildSkillIndex({ catalog: catName, dirs: [tenantVault], scope: 'user' }, { runtime, env: { ...env, GSKILLS_HOME: stateRoot } });
    catalog = catName;
  }

  return {
    status: 'admitted',
    lesson_id: les.lesson_id,
    rev: tree.sha256.slice(0, 8),
    content_sha256: tree.sha256,
    tenant,
    visibility: vis,
    vault_dir: destDir,
    ...(catalog ? { catalog } : {}),
  };
}

export async function bindWorkspaceOp(repoPath, {
  tenant,
  repoId,
  hostMediated = false,
  ownerPrivate = false,
  tags = [],
  unbind = false,
  gskillsHome,
  env = process.env,
  now = Date.now,
} = {}) {
  const stateRoot = gskillsHome ?? gskillsPaths(env).gskills;
  if (!repoPath || !String(repoPath).trim()) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills lesson bind requires <repo-path>.', {
      side: 'none',
      fix: 'Run "gskills lesson bind <repo-path> --tenant <id> [--repo-id <id>]".',
    });
  }
  if (unbind) {
    try {
      const res = await removeScopeBinding(stateRoot, repoPath, { now });
      return { status: res.removed ? 'unbound' : 'not_bound', ...res };
    } catch (err) {
      throw mapPolicyMutationError(err, 'Failed to remove scope binding.');
    }
  }
  if (!isValidTenantId(tenant)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills lesson bind requires a valid --tenant <id>.', {
      side: 'none',
      fix: 'Pass --tenant matching ^[a-z0-9][a-z0-9._-]{1,63}$.',
    });
  }
  if (repoId !== undefined && !isValidRepoId(repoId)) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid --repo-id value.', {
      side: 'none',
      fix: 'Pass --repo-id matching ^[a-z0-9][a-z0-9._/-]{0,126}[a-z0-9]$ without .. or //.',
    });
  }
  for (const t of tags) {
    if (!isValidCapabilityTag(t)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid --tag capability tag: ' + t, {
        side: 'none',
        fix: 'Use lowercase capability tags matching ^[a-z0-9][a-z0-9_-]{1,47}$.',
      });
    }
  }
  try {
    const written = await writeScopeBinding(stateRoot, {
      workspace_root: repoPath,
      tenant_id: tenant,
      ...(repoId !== undefined ? { repo_id: repoId } : {}),
      host_mediated: Boolean(hostMediated),
      ...(ownerPrivate ? { owner_private: true } : {}),
      ...(tags.length ? { extra_runtime_tags: tags } : {}),
    }, { now });

    // Initialize revocation store cleanly if unconfigured so the bound workspace isn't left unconfigured
    const revSnap = loadRevocationStore(stateRoot, { now });
    if (revSnap.status === 'unconfigured') {
      await refreshRevocationStore(stateRoot, { now, allowInit: true });
    }
    const detectedTags = detectWorkspaceRuntimeTags(written.entry.workspace_root);
    const effectiveTags = [...new Set([...detectedTags, ...(written.entry.extra_runtime_tags ?? [])])].sort(cmpPosix);
    return {
      status: 'bound',
      path: written.path,
      binding: written.entry,
      detected_runtime_tags: detectedTags,
      effective_runtime_tags: effectiveTags,
      host_status: written.entry.host_mediated ? 'host_mediated' : 'host_unmediated',
      total_bindings: written.total,
    };
  } catch (err) {
    throw mapPolicyMutationError(err, 'Failed to write scope binding.');
  }
}

export async function readLessonOp(lessonId, { cwd = process.cwd(), gskillsHome, env = process.env, now = Date.now } = {}) {
  const stateRoot = gskillsHome ?? gskillsPaths(env).gskills;
  if (!isValidLessonId(lessonId)) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid lesson id "' + String(lessonId ?? '') + '".', {
      side: 'none',
      fix: 'Pass a lowercase lesson slug to "gskills lesson read <id>".',
    });
  }
  if (isLessonsKillSwitchOn(env)) {
    throw new GskillsError('GSKILLS_LESSON_UNAVAILABLE', 'Lesson serving is disabled via GSKILLS_LESSONS=off.', {
      side: 'none',
      fix: 'Unset GSKILLS_LESSONS=off to re-enable lesson reads.',
    });
  }

  const scopeRes = resolveCallerScopeForWorkspace(stateRoot, cwd, { env });
  if (scopeRes.status === 'invalid') {
    throw new GskillsError('GSKILLS_SCOPE_BINDINGS_INVALID', 'Scope bindings are invalid (' + (scopeRes.reason ?? 'invalid') + ').', {
      side: 'none',
      fix: 'Repair 0600 ~/.gskills/private/scope-bindings.json with "gskills lesson bind".',
    });
  }
  if (scopeRes.status !== 'bound' || !scopeRes.scope.tenant_id) {
    throw new GskillsError('GSKILLS_LESSON_SCOPE_UNBOUND', 'Workspace is not bound to an authorized tenant.', {
      side: 'none',
      fix: 'Run "gskills lesson bind <repo-path> --tenant <id>" for this repository workspace.',
    });
  }

  const tenant = scopeRes.scope.tenant_id;
  const tenantVault = lessonsTenantVaultDir(stateRoot, tenant);
  const lessonDir = path.join(tenantVault, lessonId);
  const sym = assertNoSymlinkPath(stateRoot, lessonDir);
  if (!sym.ok) {
    throw new GskillsError('GSKILLS_LESSON_UNAVAILABLE', 'Lesson vault path failed symlink verification.', {
      side: 'none',
      fix: 'Run "gskills doctor" to inspect ~/.gskills/lessons/vault.',
    });
  }
  const skillFile = path.join(lessonDir, 'SKILL.md');
  if (!fs.existsSync(skillFile)) {
    throw new GskillsError('GSKILLS_LESSON_UNAVAILABLE', 'Lesson "' + lessonId + '" was not found in tenant vault.', {
      side: 'none',
      fix: 'Run "gskills lesson status" to inspect admitted lessons for this tenant.',
    });
  }

  const les = readLessonMetaForSkillDir(lessonDir, { stateRoot, skipDigestCheck: true });
  const revSnap = loadRevocationStore(stateRoot, { now });
  const dec = evaluateLessonBoundary(
    { id: lessonId, path: skillFile, les },
    {
      callerScope: scopeRes.scope,
      audience: scopeRes.scope.owner_private ? 'owner' : 'others',
      revocations: revSnap,
      env,
      now,
      verifyDiskDigest: true,
      skillDir: lessonDir,
    },
  );
  if (!dec.allow) {
    if (dec.reason === 'revocation_corrupt' || dec.reason === 'revocation_stale' || dec.reason === 'revocation_rollback' || dec.reason === 'revocation_unconfigured') {
      throw new GskillsError('GSKILLS_REVOCATION_STORE_INVALID', 'Lesson read blocked because revocation store is ' + revSnap.status + '.', {
        side: 'none',
        fix: 'Run "gskills lesson refresh-revocations" or inspect ~/.gskills/lessons/revocations.json.',
        context: { reason: dec.reason },
      });
    }
    throw new GskillsError('GSKILLS_LESSON_UNAVAILABLE', 'Lesson "' + lessonId + '" is unavailable (' + dec.reason + ').', {
      side: 'none',
      fix: dec.reason === 'host_unmediated'
        ? 'Same-UID unmediated hosts omit vaulted bytes; bind with --host-mediated only under an isolated read boundary.'
        : 'Inspect "gskills lesson status" for revocation, compatibility, or digest details.',
      context: { reason: dec.reason },
    });
  }

  const content = fs.readFileSync(skillFile, 'utf8');
  return {
    ok: true,
    id: lessonId,
    tenant,
    rev: dec.rev,
    content_sha256: dec.sha256,
    bytes: Buffer.byteLength(content, 'utf8'),
    content,
  };
}

export async function runLessonSubcommand(sub, args, { paths = gskillsPaths(process.env), env = process.env, json = false, log = (s) => process.stdout.write(s + '\n') } = {}) {
  const stateRoot = paths.gskills;
  const needVal = (flag, idx) => {
    const v = args[idx + 1];
    if (v === undefined || v.startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', flag + ' requires a value.', {
        side: 'none',
        fix: 'Run "gskills lesson --help" to see valid syntax.',
      });
    }
    return v;
  };

  if (sub === 'admit') {
    let target = null;
    let tenant = null;
    let index = false;
    let emitJson = Boolean(json);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--json') { emitJson = true; continue; }
      if (a === '--index') { index = true; continue; }
      if (a === '--tenant') { tenant = needVal(a, i++); continue; }
      if (a.startsWith('--tenant=')) { tenant = a.slice('--tenant='.length); continue; }
      if (a.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Unknown option for gskills lesson admit: ' + a, { side: 'none', fix: 'Run "gskills lesson --help".' });
      if (target === null) target = a;
      else throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra positional argument: ' + a, { side: 'none', fix: 'Pass one staged path or id@rev.' });
    }
    const res = await admitLesson(target, { tenant, index, gskillsHome: stateRoot, env });
    if (emitJson) log(JSON.stringify(res));
    else {
      log('gskills lesson admit: admitted to isolated vault');
      log('  lesson:     ' + res.lesson_id + '@' + res.rev);
      log('  tenant:     ' + res.tenant);
      log('  visibility: ' + res.visibility);
      log('  vault_dir:  ' + res.vault_dir);
      if (res.catalog) log('  catalog:    ' + res.catalog);
    }
    return 0;
  }

  if (sub === 'bind') {
    let repoPath = null;
    let tenant = null;
    let repoId;
    let hostMediated = false;
    let ownerPrivate = false;
    let unbind = false;
    const tags = [];
    let emitJson = Boolean(json);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--json') { emitJson = true; continue; }
      if (a === '--host-mediated') { hostMediated = true; continue; }
      if (a === '--owner-private') { ownerPrivate = true; continue; }
      if (a === '--unbind') { unbind = true; continue; }
      if (a === '--tenant') { tenant = needVal(a, i++); continue; }
      if (a.startsWith('--tenant=')) { tenant = a.slice('--tenant='.length); continue; }
      if (a === '--repo-id') { repoId = needVal(a, i++); continue; }
      if (a.startsWith('--repo-id=')) { repoId = a.slice('--repo-id='.length); continue; }
      if (a === '--tag') { tags.push(needVal(a, i++)); continue; }
      if (a.startsWith('--tag=')) { tags.push(a.slice('--tag='.length)); continue; }
      if (a.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Unknown option for gskills lesson bind: ' + a, { side: 'none', fix: 'Run "gskills lesson --help".' });
      if (repoPath === null) repoPath = a;
      else throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra positional argument: ' + a, { side: 'none', fix: 'Pass one repository path.' });
    }
    const res = await bindWorkspaceOp(repoPath, { tenant, repoId, hostMediated, ownerPrivate, tags, unbind, gskillsHome: stateRoot, env });
    if (emitJson) log(JSON.stringify(res));
    else if (unbind) {
      log('gskills lesson bind: ' + res.status + ' (' + res.total + ' binding(s) remaining)');
    } else {
      log('gskills lesson bind: bound workspace');
      log('  workspace:  ' + res.binding.workspace_root);
      log('  tenant:     ' + res.binding.tenant_id + (res.binding.repo_id ? ' (repo: ' + res.binding.repo_id + ')' : ''));
      log('  mediation:  ' + res.host_status);
      log('  tags:       ' + (res.effective_runtime_tags.join(', ') || '(none)'));
    }
    return 0;
  }

  if (sub === 'revoke' || sub === 'unrevoke') {
    let lessonId = null;
    let rawRev = null;
    let reason;
    let emitJson = Boolean(json);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--json') { emitJson = true; continue; }
      if (a === '--rev') { rawRev = needVal(a, i++); continue; }
      if (a.startsWith('--rev=')) { rawRev = a.slice('--rev='.length); continue; }
      if (sub === 'revoke' && a === '--reason') { reason = needVal(a, i++); continue; }
      if (sub === 'revoke' && a.startsWith('--reason=')) { reason = a.slice('--reason='.length); continue; }
      if (a.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Unknown option for gskills lesson ' + sub + ': ' + a, { side: 'none', fix: 'Run "gskills lesson --help".' });
      if (lessonId === null) lessonId = a;
      else throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra positional argument: ' + a, { side: 'none', fix: 'Pass one lesson id.' });
    }
    if (!lessonId || !isValidLessonId(lessonId)) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills lesson ' + sub + ' requires a valid <lesson-id>.', { side: 'none', fix: 'Run "gskills lesson ' + sub + ' <lesson-id> [--rev <sha>]".' });
    }
    const revSha256 = resolveRevDigest(stateRoot, lessonId, rawRev);
    try {
      if (sub === 'revoke') {
        const res = await revokeLesson(stateRoot, lessonId, { revSha256, reason });
        const payload = { status: 'revoked', lesson_id: lessonId, ...(revSha256 ? { rev: revSha256.slice(0, 8), content_sha256: revSha256 } : { scope: 'all_revisions' }), policy_gen: res.doc.policy_gen, updated_at: res.doc.updated_at };
        if (emitJson) log(JSON.stringify(payload));
        else log('gskills lesson revoke: revoked ' + lessonId + (revSha256 ? '@' + revSha256.slice(0, 8) : ' (all revisions)') + ' (policy_gen ' + res.doc.policy_gen + ')');
      } else {
        const res = await unrevokeLesson(stateRoot, lessonId, { revSha256 });
        const payload = { status: res.removed ? 'unrevoked' : 'not_revoked', lesson_id: lessonId, ...(revSha256 ? { rev: revSha256.slice(0, 8), content_sha256: revSha256 } : {}), policy_gen: res.doc.policy_gen, updated_at: res.doc.updated_at };
        if (emitJson) log(JSON.stringify(payload));
        else log('gskills lesson unrevoke: ' + payload.status + ' ' + lessonId + ' (policy_gen ' + res.doc.policy_gen + ')');
      }
      return 0;
    } catch (err) {
      throw mapPolicyMutationError(err, 'Failed to update revocation store.');
    }
  }

  if (sub === 'refresh-revocations') {
    let maxAgeS;
    let emitJson = Boolean(json);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--json') { emitJson = true; continue; }
      if (a === '--max-age-s') { maxAgeS = Number(needVal(a, i++)); continue; }
      if (a.startsWith('--max-age-s=')) { maxAgeS = Number(a.slice('--max-age-s='.length)); continue; }
      throw new GskillsError('GSKILLS_USAGE', 'Unknown option for gskills lesson refresh-revocations: ' + a, { side: 'none', fix: 'Run "gskills lesson --help".' });
    }
    try {
      const res = await refreshRevocationStore(stateRoot, { ...(maxAgeS !== undefined ? { maxAgeS } : {}), allowInit: true });
      const payload = { status: 'refreshed', authority_id: res.doc.authority_id, policy_gen: res.doc.policy_gen, updated_at: res.doc.updated_at, max_age_s: res.doc.max_age_s };
      if (emitJson) log(JSON.stringify(payload));
      else log('gskills lesson refresh-revocations: policy_gen ' + res.doc.policy_gen + ', max_age_s ' + res.doc.max_age_s + ', authority ' + res.doc.authority_id);
      return 0;
    } catch (err) {
      throw mapPolicyMutationError(err, 'Failed to refresh revocation store.');
    }
  }

  if (sub === 'status') {
    let cwd = process.cwd();
    let emitJson = Boolean(json);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--json') { emitJson = true; continue; }
      if (a === '--cwd') { cwd = needVal(a, i++); continue; }
      if (a.startsWith('--cwd=')) { cwd = a.slice('--cwd='.length); continue; }
      throw new GskillsError('GSKILLS_USAGE', 'Unknown option for gskills lesson status: ' + a, { side: 'none', fix: 'Run "gskills lesson --help".' });
    }
    const health = inspectLessonHealth(stateRoot, { env });
    const scopeRes = resolveCallerScopeForWorkspace(stateRoot, cwd, { env });
    const hostStatus = scopeRes.status === 'bound'
      ? (scopeRes.scope.host_mediated ? 'host_mediated' : 'host_unmediated')
      : scopeRes.status;
    const payload = {
      ...health,
      cwd: path.resolve(cwd),
      workspace_scope: {
        status: scopeRes.status,
        host_status: hostStatus,
        ...(scopeRes.binding ? { tenant_id: scopeRes.binding.tenant_id, ...(scopeRes.binding.repo_id ? { repo_id: scopeRes.binding.repo_id } : {}), workspace_root: scopeRes.binding.workspace_root } : {}),
        ...(scopeRes.scope.runtime_tags ? { runtime_tags: scopeRes.scope.runtime_tags } : {}),
        ...(scopeRes.reason ? { reason: scopeRes.reason } : {}),
      },
    };
    if (emitJson) log(JSON.stringify(payload));
    else {
      log('gskills lesson status:');
      log('  configured:  ' + health.configured + ' (enabled: ' + health.enabled + ', kill_switch: ' + health.kill_switch + ')');
      log('  revocations: ' + health.revocations.status + (health.revocations.policy_gen !== null ? ' (policy_gen ' + health.revocations.policy_gen + ', revoked ' + health.revocations.revoked_lessons + ' lesson(s))' : ''));
      log('  bindings:    ' + health.scope_bindings.status + ' (' + health.scope_bindings.count + ' bound, ' + health.scope_bindings.unmediated_count + ' unmediated)');
      log('  workspace:   ' + hostStatus + (scopeRes.binding ? ' (tenant: ' + scopeRes.binding.tenant_id + ')' : ''));
      log('  vault:       ' + health.vault.lesson_count + ' lesson(s) across ' + health.vault.tenants.length + ' tenant(s); ' + health.staged_count + ' staged');
      for (const p of health.problems) log('  [' + p.severity + '] ' + p.code + ': ' + p.message);
    }
    return 0;
  }

  if (sub === 'read') {
    let lessonId = null;
    let cwd = process.cwd();
    let emitJson = Boolean(json);
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--json') { emitJson = true; continue; }
      if (a === '--cwd') { cwd = needVal(a, i++); continue; }
      if (a.startsWith('--cwd=')) { cwd = a.slice('--cwd='.length); continue; }
      if (a.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Unknown option for gskills lesson read: ' + a, { side: 'none', fix: 'Run "gskills lesson --help".' });
      if (lessonId === null) lessonId = a;
      else throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra positional argument: ' + a, { side: 'none', fix: 'Pass one lesson id.' });
    }
    const res = await readLessonOp(lessonId, { cwd, gskillsHome: stateRoot, env });
    if (emitJson) log(JSON.stringify(res));
    else log(res.content);
    return 0;
  }

  return null;
}
