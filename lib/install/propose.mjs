// Privacy-firewalled, manifest-verified, idempotent upstream fix proposal
// workflow for gskills propose.
//
// Invariants:
// - Diffs strictly against manifest-verified Root 3 ($GSKILLS_HOME/app/skills/<slug>).
// - Never passes --label client-side on external gh issue create.
// - Computes canonical content_digest WITHOUT digest marker -> renders
//   <!-- gskills-proposal-digest: <sha256> --> once -> computes consent_token
//   over destination + exact final title/body bytes and displays those exact
//   bytes on every approval path.
// - Never prompts or submits inside agent harnesses or non-TTY (exit 6
//   GSKILLS_MINE_NEEDS_PERSON naming --via issue-url); --via issue-url and
//   configured --via private-drop are allowed from headless agents through the
//   exact same fail-closed outbound firewall.
// - Derives ALL state paths strictly from paths(env) under $GSKILLS_HOME.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { detectHarness } from '../follow/harness.mjs';
import { unifiedDiff } from '../gate/safety-diff.mjs';
import {
  formatMaskedFinding,
  loadRedactionTerms,
  redactionTermsPath,
  runOutboundFirewall,
  scrubText,
  SECURITY_DOC_URL,
} from '../outbound-firewall.mjs';
import { GskillsError } from './errors.mjs';
import { homeCommand } from './main.mjs';
import { loadLockedUpstreamSkills, validSkillName } from './merge-core.mjs';
import { fetchVerifiedTree, releaseOrigin, resolveEffectiveOrigin } from './release.mjs';
import { tryAcquireInstallLock } from './resolver.mjs';
import { activeAppGeneration } from './sync-state.mjs';
import {
  EXCLUDED_REPO_SKILL_DIRS,
  gskillsPaths,
  hashTree,
  JUNK,
  run as runCmd,
  sha256,
  treeDigest,
  which,
  writeFileAtomic,
} from './util.mjs';

export const PROPOSE_BUNDLE_SCHEMA = 1;
export const DEFAULT_PROPOSE_REPO = 'garrytan/gskills';
export const MAX_PROPOSAL_DIFF_BYTES = 128 * 1024;
export const MAX_PROPOSAL_FILE_BYTES = 256 * 1024;
export const MAX_PROPOSAL_FILES = 50;
export const MAX_PROPOSAL_DIFF_LINES = 5000;
export const MAX_ISSUE_URL_CHARS = 7500;
export const MAX_GITHUB_ISSUE_BODY_CHARS = 65536;
export const DIGEST_MARKER_PREFIX = '<!-- gskills-proposal-digest: ';
export const DIGEST_MARKER_SUFFIX = ' -->';
export const UPSTREAM_GBRAIN_REPO_URL = 'https://github.com/garrytan/gbrain';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BUNDLE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,120}$/;
const DIGEST_LOCK_STALE_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MARGIN_MS = 24 * 60 * 60 * 1000;
const DIFF_FENCE = '```';
const TICK = '`';

export function proposePaths(paths) {
  const proposals = path.join(paths.gskills, 'proposals');
  return {
    proposals,
    pending: path.join(proposals, 'pending'),
    locks: path.join(proposals, 'locks'),
    configDir: path.join(paths.gskills, 'propose'),
    configFile: path.join(paths.gskills, 'propose', 'config.json'),
    redactionFile: redactionTermsPath(paths.gskills),
  };
}

export function formatDigestMarker(contentDigest) {
  return DIGEST_MARKER_PREFIX + contentDigest + DIGEST_MARKER_SUFFIX;
}

export function extractDigestMarker(body) {
  const trimmed = String(body ?? '').trimEnd();
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
  const m = /^<!--\s*gskills-proposal-digest:\s*([0-9a-f]{64})\s*-->$/i.exec(lastLine);
  return m ? m[1].toLowerCase() : null;
}

export function computeConsentToken(destination, title, finalBody) {
  return sha256(String(destination) + '\n' + String(title) + '\n' + String(finalBody));
}

function makeScrubber(gskillsHome) {
  let denylistTerms = [];
  if (gskillsHome) {
    const loaded = loadRedactionTerms(redactionTermsPath(gskillsHome));
    if (loaded.ok) denylistTerms = loaded.terms;
  }
  return (text) => scrubText(text, { denylistTerms });
}

function readJsonStrict(filePath) {
  const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function loadInstalledManifest(paths) {
  const candidates = [
    paths.manifest,
    path.join(paths.app, 'gskills-manifest.json'),
  ];
  for (const p of candidates) {
    const doc = readJsonStrict(p);
    if (doc && Array.isArray(doc.skills)) {
      return { manifest: doc, path: p };
    }
  }
  return { manifest: null, path: null };
}

function receiptManifestPin(receipt) {
  const pin = receipt?.source?.manifest_sha256;
  return typeof pin === 'string' && /^[0-9a-f]{64}$/i.test(pin) ? pin.toLowerCase() : null;
}

function hasAnySymlink(rootDir) {
  const lst = fs.lstatSync(rootDir, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return true;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(d, e.name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) return true;
      if (st.isDirectory() && walk(full)) return true;
    }
    return false;
  };
  return walk(rootDir);
}

function hashFileStreamingSync(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

// Strictly hashes regular files under a skill dir (refusing symlinks & special
// files) without requiring untouched binary assets (e.g. bundled fonts) to be UTF-8.
function indexSkillFileHashesStrict(dir, { excludeTopDirs = null, allowFilter = null } = {}) {
  const rootLst = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!rootLst) return { ok: false, reason: 'missing', detail: 'skill directory does not exist' };
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return { ok: false, reason: 'symlink_or_not_dir', detail: 'skill path is a symbolic link or not a directory' };
  }
  const hashes = {};
  const execFlags = {};
  let hasSkillMd = false;
  const walk = (cur, rel) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git') continue;
      const full = path.join(cur, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      const lst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!lst) return { ok: false, reason: 'unreadable', detail: 'could not inspect entry', rel: r };
      if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink', detail: 'symlinks are not permitted in proposals', rel: r };
      if (!rel && excludeTopDirs?.has(e.name) && lst.isDirectory()) continue;
      if (lst.isDirectory()) {
        const sub = walk(full, r);
        if (!sub.ok) return sub;
        continue;
      }
      if (!lst.isFile()) return { ok: false, reason: 'special_file', detail: 'non-regular file is not permitted in proposals', rel: r };
      if (JUNK.has(e.name)) continue;
      if (r === 'SKILL.md') hasSkillMd = true;
      if (allowFilter && !allowFilter.has(r)) continue;
      hashes[r] = hashFileStreamingSync(full);
      execFlags[r] = (lst.mode & 0o111) !== 0;
    }
    return { ok: true };
  };
  const walked = walk(dir, '');
  if (!walked.ok) return walked;
  if (!hasSkillMd) {
    return { ok: false, reason: 'missing_skill_md', detail: 'skill directory is missing SKILL.md' };
  }
  return { ok: true, hashes, execFlags };
}

// Reads a skill folder strictly as UTF-8 text files (refusing symlinks,
// non-regular files, binary/non-UTF-8 files, and files exceeding maxFileBytes).
// Skips .git directories and OS junk files.
export function readSkillTextFilesStrict(dir, { excludeTopDirs = null, maxFileBytes = MAX_PROPOSAL_FILE_BYTES, allowFilter = null } = {}) {
  const rootLst = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!rootLst) {
    return { ok: false, reason: 'missing', detail: 'skill directory does not exist' };
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return { ok: false, reason: 'symlink_or_not_dir', detail: 'skill path is a symbolic link or not a directory' };
  }

  const files = {};
  const rawBuffers = [];
  const hashes = {};
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const chunk = Buffer.allocUnsafe(64 * 1024);

  const walk = (cur, rel) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git') continue;
      const full = path.join(cur, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      const lst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!lst) return { ok: false, reason: 'unreadable', detail: 'could not inspect entry', rel: r };
      if (lst.isSymbolicLink()) {
        return { ok: false, reason: 'symlink', detail: 'symlinks are not permitted in proposals', rel: r };
      }
      if (!rel && excludeTopDirs?.has(e.name) && lst.isDirectory()) continue;
      if (lst.isDirectory()) {
        const sub = walk(full, r);
        if (!sub.ok) return sub;
        continue;
      }
      if (!lst.isFile()) {
        return { ok: false, reason: 'special_file', detail: 'non-regular file is not permitted in proposals', rel: r };
      }
      if (JUNK.has(e.name)) continue;
      if (allowFilter && !allowFilter.has(r)) continue;
      const tooLarge = (bytes) => ({
        ok: false, reason: 'file_too_large', rel: r, bytes,
        detail: 'file exceeds ' + maxFileBytes + ' bytes (' + bytes + ' bytes)',
      });
      let fd;
      let buf;
      try {
        fd = fs.openSync(full, flags);
        const fst = fs.fstatSync(fd);
        if (!fst.isFile()) return { ok: false, reason: 'special_file', detail: 'non-regular file is not permitted in proposals', rel: r };
        if (fst.size > maxFileBytes) return tooLarge(fst.size);
        const chunks = [];
        let total = 0;
        for (;;) {
          const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, maxFileBytes + 1 - total), null);
          if (!n) break;
          total += n;
          if (total > maxFileBytes) return tooLarge(total);
          chunks.push(Buffer.from(chunk.subarray(0, n)));
        }
        buf = Buffer.concat(chunks, total);
      } catch {
        return { ok: false, reason: 'unreadable', detail: 'could not safely read file', rel: r };
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
      if (buf.includes(0)) {
        return { ok: false, reason: 'binary_file', detail: 'binary or NUL-containing file is not permitted in proposals', rel: r };
      }
      let text;
      try {
        text = utf8Decoder.decode(buf);
      } catch {
        return { ok: false, reason: 'binary_file', detail: 'non-UTF-8 file is not permitted in proposals', rel: r };
      }
      files[r] = text;
      hashes[r] = sha256(buf);
      rawBuffers.push({ label: r, data: buf });
    }
    return { ok: true };
  };

  const walked = walk(dir, '');
  if (!walked.ok) return walked;
  if (!allowFilter && !Object.prototype.hasOwnProperty.call(files, 'SKILL.md')) {
    return { ok: false, reason: 'missing_skill_md', detail: 'skill directory is missing SKILL.md' };
  }
  return { ok: true, files, rawBuffers, hashes };
}

// Verifies Root 3 ($GSKILLS_HOME/app/skills/<slug>) strictly against
// release-manifest.json's distribution_digest.
export function verifyRoot3Base(paths, slug) {
  const { manifest, path: manifestPath } = loadInstalledManifest(paths);
  if (!manifest) {
    return {
      ok: false,
      reason: 'manifest_missing',
      detail: 'release manifest is missing or unreadable at ' + paths.manifest,
      manifest: null,
      entry: null,
      baseDir: path.join(paths.app, 'skills', slug),
    };
  }
  const expectedManifestSha = receiptManifestPin(readJsonStrict(paths.receipt));
  if (!expectedManifestSha) {
    return {
      ok: false,
      reason: 'receipt_unverified',
      detail: 'install-receipt.json is missing or lacks a verified manifest_sha256 pin; run gskills sync to restore a verified release receipt',
      manifest,
      entry: null,
      baseDir: path.join(paths.app, 'skills', slug),
    };
  }
  if (hashFileStreamingSync(manifestPath) !== expectedManifestSha) {
    return {
      ok: false,
      reason: 'manifest_digest_mismatch',
      detail: 'installed release manifest does not match install-receipt.json manifest_sha256',
      manifest,
      entry: null,
      baseDir: path.join(paths.app, 'skills', slug),
    };
  }
  const entry = manifest.skills.find((s) => s?.name === slug) ?? null;
  if (!entry || typeof entry.distribution_digest !== 'string') {
    return {
      ok: false,
      reason: 'skill_not_in_manifest',
      detail: 'skill "' + slug + '" is not listed in the installed release manifest',
      manifest,
      entry: null,
      baseDir: path.join(paths.app, 'skills', slug),
    };
  }
  let pinnedApp = paths.app;
  try {
    pinnedApp = fs.realpathSync(paths.app);
  } catch {}
  const appSkillsLst = fs.lstatSync(path.join(pinnedApp, 'skills'), { throwIfNoEntry: false });
  if (!appSkillsLst || appSkillsLst.isSymbolicLink() || !appSkillsLst.isDirectory()) {
    return {
      ok: false,
      reason: 'base_dir_missing',
      detail: 'verified Root 3 reference parent ' + path.join(pinnedApp, 'skills') + ' is missing or a symbolic link',
      manifest,
      entry,
      baseDir: path.join(pinnedApp, 'skills', slug),
    };
  }
  const baseDir = path.join(pinnedApp, 'skills', slug);
  const lst = fs.lstatSync(baseDir, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
    return {
      ok: false,
      reason: 'base_dir_missing',
      detail: 'verified Root 3 reference directory ' + baseDir + ' is missing or a symbolic link',
      manifest,
      entry,
      baseDir,
    };
  }
  if (hasAnySymlink(baseDir)) {
    return {
      ok: false,
      reason: 'base_dir_symlink',
      detail: 'verified Root 3 reference directory ' + baseDir + ' contains a symbolic link',
      manifest,
      entry,
      baseDir,
    };
  }
  const actualDigest = treeDigest(hashTree(baseDir, { markLinks: true, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }));
  if (actualDigest !== entry.distribution_digest) {
    return {
      ok: false,
      reason: 'base_digest_mismatch',
      detail: 'Root 3 reference at ' + baseDir + ' does not match manifest distribution_digest (expected ' + entry.distribution_digest.slice(0, 12) + ', got ' + actualDigest.slice(0, 12) + ')',
      manifest,
      entry,
      baseDir,
      expected_digest: entry.distribution_digest,
      actual_digest: actualDigest,
    };
  }
  return {
    ok: true,
    manifest,
    manifestPath,
    entry,
    baseDir,
    digest: actualDigest,
  };
}

function findLocalVerifiedRepairSource(paths, slug, expectedDigest) {
  const candidates = [];
  const gensDir = path.join(paths.gskills, 'app-generations');
  if (fs.existsSync(gensDir)) {
    try {
      for (const gen of fs.readdirSync(gensDir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name))) {
        if (!gen.isDirectory()) continue;
        candidates.push(path.join(gensDir, gen.name, 'skills', slug));
      }
    } catch {}
  }
  if (fs.existsSync(paths.journalDir)) {
    try {
      for (const id of fs.readdirSync(paths.journalDir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name))) {
        if (!id.isDirectory()) continue;
        const backupDir = path.join(paths.journalDir, id.name, 'backup');
        if (!fs.lstatSync(backupDir, { throwIfNoEntry: false })?.isDirectory()) continue;
        for (const sub of fs.readdirSync(backupDir, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          candidates.push(path.join(backupDir, sub.name, 'skills', slug));
        }
      }
    } catch {}
  }
  for (const cand of candidates) {
    let lst;
    try {
      lst = fs.lstatSync(cand, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    if (hasAnySymlink(cand)) continue;
    const d = treeDigest(hashTree(cand, { markLinks: true, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }));
    if (d === expectedDigest) return cand;
  }
  return null;
}

function atomicReplaceDir(srcDir, destDir, { excludeTopDirs = null } = {}) {
  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const stage = path.join(parent, '.repair-' + path.basename(destDir) + '-' + process.pid + '-' + randomBytes(6).toString('hex'));
  const old = path.join(parent, '.old-' + path.basename(destDir) + '-' + process.pid + '-' + randomBytes(6).toString('hex'));
  let movedOld = false;
  try {
    fs.cpSync(srcDir, stage, {
      recursive: true,
      dereference: false,
      filter: (p) => {
        const rel = path.relative(srcDir, p).replace(/\\/g, '/');
        if (!rel || rel === '.') return true;
        const parts = rel.split('/');
        if (parts[0] === '.git') return false;
        if (excludeTopDirs?.has(parts[0])) return false;
        return !JUNK.has(parts[parts.length - 1]);
      },
    });
    if (fs.lstatSync(destDir, { throwIfNoEntry: false })) {
      fs.renameSync(destDir, old);
      movedOld = true;
    }
    fs.renameSync(stage, destDir);
    if (movedOld) fs.rmSync(old, { recursive: true, force: true });
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    if (movedOld && !fs.lstatSync(destDir, { throwIfNoEntry: false })) {
      try { fs.renameSync(old, destDir); } catch {}
    }
    throw e;
  }
}

// Verified same-release repair for $GSKILLS_HOME/app/skills/<slug> when missing
// or corrupted while $GSKILLS_HOME/skills/<slug> holds live edits. Never touches
// $GSKILLS_HOME/skills/<slug>.
function resolvePinnedAppDir(paths) {
  const gskillsReal = fs.existsSync(paths.gskills) ? fs.realpathSync(paths.gskills) : path.resolve(paths.gskills);
  const skillsReal = fs.existsSync(paths.skills) ? fs.realpathSync(paths.skills) : path.resolve(paths.skills);
  const lst = fs.lstatSync(paths.app, { throwIfNoEntry: false });
  if (!lst) return path.resolve(paths.app);
  if (lst.isSymbolicLink()) {
    const gen = activeAppGeneration(paths);
    if (!gen) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because $GSKILLS_HOME/app symlink does not point to a managed app-generations directory.', {
        fix: 'Inspect $GSKILLS_HOME/app or run gskills sync to restore a clean release generation.',
      });
    }
    const target = fs.realpathSync(paths.app);
    const genRoot = path.join(gskillsReal, 'app-generations');
    const relToGen = path.relative(genRoot, target);
    if (!relToGen || relToGen.startsWith('..') || path.isAbsolute(relToGen) || relToGen.includes(path.sep)) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because $GSKILLS_HOME/app resolves outside $GSKILLS_HOME/app-generations.');
    }
    if (target === skillsReal || !path.relative(skillsReal, target).startsWith('..')) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because resolved app directory overlaps live skills directory.');
    }
    return target;
  }
  if (!lst.isDirectory()) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because $GSKILLS_HOME/app is not a directory.');
  }
  const appReal = fs.realpathSync(paths.app);
  if (appReal === skillsReal || !path.relative(skillsReal, appReal).startsWith('..')) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because app directory overlaps live skills directory.');
  }
  return appReal;
}

function pathsOverlap(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  const relAB = path.relative(ra, rb);
  if (relAB && !relAB.startsWith('..') && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(rb, ra);
  if (relBA && !relBA.startsWith('..') && !path.isAbsolute(relBA)) return true;
  return false;
}

function resolveLinkTargetForOverlap(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    try {
      const rawTarget = fs.readlinkSync(p);
      const parent = path.dirname(p);
      let realParent = parent;
      try { realParent = fs.realpathSync(parent); } catch {}
      return path.resolve(realParent, rawTarget);
    } catch {
      return null;
    }
  }
}

function liveTreeOverlapsDest(livePath, destTargets) {
  const lst = fs.lstatSync(livePath, { throwIfNoEntry: false });
  if (!lst) return false;
  if (lst.isSymbolicLink()) {
    const target = resolveLinkTargetForOverlap(livePath);
    if (!target) return true;
    return destTargets.some((d) => pathsOverlap(d, target));
  }
  let realLive = null;
  try { realLive = fs.realpathSync(livePath); } catch { realLive = path.resolve(livePath); }
  if (destTargets.some((d) => pathsOverlap(d, realLive))) return true;
  if (!lst.isDirectory()) return false;
  const walk = (cur) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (e.name === '.git') continue;
      const full = path.join(cur, e.name);
      const childLst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!childLst) continue;
      if (childLst.isSymbolicLink()) {
        const target = resolveLinkTargetForOverlap(full);
        if (!target || destTargets.some((d) => pathsOverlap(d, target))) return true;
      } else if (childLst.isDirectory()) {
        if (walk(full)) return true;
      }
    }
    return false;
  };
  return walk(livePath);
}

function resolveRepairDest(paths, slug, { extraLivePaths = [] } = {}) {
  const appReal = resolvePinnedAppDir(paths);
  const skillsReal = fs.existsSync(paths.skills) ? fs.realpathSync(paths.skills) : path.resolve(paths.skills);
  const appSkillsDir = path.join(appReal, 'skills');
  const appSkillsLst = fs.lstatSync(appSkillsDir, { throwIfNoEntry: false });
  if (appSkillsLst) {
    if (appSkillsLst.isSymbolicLink() || !appSkillsLst.isDirectory()) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because $GSKILLS_HOME/app/skills is a symbolic link or not a directory.', {
        fix: 'Inspect $GSKILLS_HOME/app/skills or run gskills sync to restore a clean release generation.',
        context: { skill: slug },
      });
    }
    const appSkillsReal = fs.realpathSync(appSkillsDir);
    if (pathsOverlap(appSkillsReal, skillsReal) || path.relative(appReal, appSkillsReal) !== 'skills') {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because $GSKILLS_HOME/app/skills resolves outside app or overlaps live skills directory.', {
        context: { skill: slug },
      });
    }
  } else if (pathsOverlap(appSkillsDir, skillsReal)) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because app/skills overlaps live skills directory.', {
      context: { skill: slug },
    });
  }
  const dest = path.join(appSkillsDir, slug);
  const destLst = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (destLst && destLst.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because $GSKILLS_HOME/app/skills/' + slug + ' is a symbolic link.', {
      fix: 'Remove the symlink at $GSKILLS_HOME/app/skills/' + slug + ' and re-run --repair-base.',
      context: { skill: slug },
    });
  }
  const destTarget = destLst ? fs.realpathSync(dest) : path.resolve(dest);
  const destTargets = [destTarget];
  const logicalDest = path.resolve(paths.app, 'skills', slug);
  if (logicalDest !== destTarget) destTargets.push(logicalDest);
  if (destTargets.some((d) => pathsOverlap(d, skillsReal))) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because repair target overlaps live skills directory.', {
      context: { skill: slug },
    });
  }
  const liveCandidates = [path.join(paths.skills, slug), ...extraLivePaths.filter(Boolean)];
  for (const livePath of liveCandidates) {
    if (liveTreeOverlapsDest(livePath, destTargets)) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Refused --repair-base because live skill path overlaps the Root 3 repair target; repairing would overwrite live edits.', {
        fix: 'Copy your live edits into a real directory separate from $GSKILLS_HOME/app/skills/' + slug + ' before running --repair-base.',
        context: { skill: slug },
      });
    }
  }
  return dest;
}

export function repairRoot3Base(paths, slug, { env = process.env, origin = null, log = () => {}, extraLivePaths = [] } = {}) {
  resolveRepairDest(paths, slug, { extraLivePaths });
  const beforeGen = activeAppGeneration(paths);
  const receipt = readJsonStrict(paths.receipt);
  const loadedManifest = loadInstalledManifest(paths);
  const { manifest } = loadedManifest;
  const entry = manifest?.skills?.find((s) => s?.name === slug) ?? null;
  const expectManifest = receiptManifestPin(receipt);
  let localManifestTrusted = false;
  if (expectManifest && loadedManifest.path) {
    try {
      localManifestTrusted = hashFileStreamingSync(loadedManifest.path) === expectManifest;
    } catch {
      localManifestTrusted = false;
    }
  }

  // 1. Offline fast path: restore under the installer lock from a digest-verified local generation/backup
  //    only when the installed manifest itself matches receipt.source.manifest_sha256.
  if (localManifestTrusted && entry?.distribution_digest) {
    const localSrc = findLocalVerifiedRepairSource(paths, slug, entry.distribution_digest);
    if (localSrc) {
      const lock = tryAcquireInstallLock(paths, { env, uniqueToken: true });
      if (!lock.ok) {
        throw new GskillsError('GSKILLS_PROPOSE_BUSY', 'Cannot repair Root 3 reference for "' + slug + '" while another install or sync holds the installer lock.', {
          fix: 'Wait for the active install/sync to finish, then re-run ' + homeCommand(paths, env, 'propose ' + slug + ' --repair-base'),
          context: { skill: slug },
        });
      }
      try {
        const curGen = activeAppGeneration(paths);
        const curManifest = loadInstalledManifest(paths).manifest;
        const curEntry = curManifest?.skills?.find((s) => s?.name === slug) ?? null;
        if (curGen !== beforeGen || curEntry?.distribution_digest !== entry.distribution_digest) {
          throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Active release changed while preparing repair for "' + slug + '". Re-run to repair against the current release.', {
            fix: homeCommand(paths, env, 'propose ' + slug + ' --repair-base'),
            context: { skill: slug },
          });
        }
        const dest = resolveRepairDest(paths, slug, { extraLivePaths });
        atomicReplaceDir(localSrc, dest, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
        const check = verifyRoot3Base(paths, slug);
        if (check.ok) {
          return { repaired: true, method: 'local-verified-backup', digest: check.digest };
        }
      } finally {
        lock.release();
      }
    }
  }

  // 2. Same-release pinned fetch via fetchVerifiedTree({ tag, origin, expectCommit, expectManifest }).
  const src = receipt?.source ?? {};
  const tag = src.tag ?? manifest?.tag ?? null;
  const expectCommit = src.commit ?? manifest?.commit ?? null;
  // expectManifest was read from receipt.source.manifest_sha256 above.
  const rawOrigin = origin ?? src.origin ?? resolveEffectiveOrigin({ paths, env }).origin;
  const resolvedOrigin = rawOrigin ? releaseOrigin(rawOrigin, env) : null;
  if (!expectManifest || !tag || !expectCommit || !resolvedOrigin) {
    throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Cannot repair Root 3 reference for "' + slug + '" because install-receipt.json does not record a pinned release tag, commit, manifest digest, and origin.', {
      fix: homeCommand(paths, env, 'sync'),
      context: { skill: slug, has_receipt: Boolean(receipt), has_tag: Boolean(tag), has_commit: Boolean(expectCommit) },
    });
  }

  const fetched = fetchVerifiedTree({
    tag,
    origin: resolvedOrigin,
    expectCommit,
    expectManifest,
    allowIncompatible: false,
    env,
    log,
  });
  try {
    const fetchedEntry = fetched.manifest?.skills?.find((s) => s?.name === slug) ?? null;
    if (!fetchedEntry?.distribution_digest) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Pinned release ' + tag + ' does not contain skill "' + slug + '".', {
        context: { skill: slug, tag, commit: expectCommit },
      });
    }
    const fetchedSkillDir = path.join(fetched.dir, 'skills', slug);
    const actualDigest = treeDigest(hashTree(fetchedSkillDir, { markLinks: true, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }));
    if (actualDigest !== fetchedEntry.distribution_digest) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Fetched release copy for "' + slug + '" failed distribution_digest verification.', {
        context: { skill: slug, expected: fetchedEntry.distribution_digest, actual: actualDigest },
      });
    }
    const lock = tryAcquireInstallLock(paths, { env, uniqueToken: true });
    if (!lock.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_BUSY', 'Cannot repair Root 3 reference for "' + slug + '" while another install or sync holds the installer lock.', {
        fix: 'Wait for the active install/sync to finish, then re-run ' + homeCommand(paths, env, 'propose ' + slug + ' --repair-base'),
        context: { skill: slug },
      });
    }
    try {
      const curGen = activeAppGeneration(paths);
      const curReceipt = readJsonStrict(paths.receipt);
      const curCommit = curReceipt?.source?.commit ?? loadInstalledManifest(paths).manifest?.commit ?? null;
      if (curGen !== beforeGen || (curCommit && curCommit !== expectCommit)) {
        throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Active release generation changed during --repair-base fetch for "' + slug + '". Nothing was overwritten.', {
          fix: homeCommand(paths, env, 'propose ' + slug + ' --repair-base'),
          context: { skill: slug, expected_commit: expectCommit, active_commit: curCommit },
        });
      }
      if (fetched.manifestRaw) {
        const curManifestInfo = loadInstalledManifest(paths);
        let curMatches = false;
        if (curManifestInfo.manifest && curManifestInfo.path) {
          try {
            curMatches = sha256(fs.readFileSync(curManifestInfo.path)) === sha256(fetched.manifestRaw);
          } catch {
            curMatches = false;
          }
        }
        if (!curMatches) {
          writeFileAtomic(paths.manifest, fetched.manifestRaw);
        }
      }
      const dest = resolveRepairDest(paths, slug, { extraLivePaths });
      atomicReplaceDir(fetchedSkillDir, dest, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
      const check = verifyRoot3Base(paths, slug);
      if (!check.ok) {
        throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Root 3 reference for "' + slug + '" still failed verification after repair: ' + check.detail);
      }
      return { repaired: true, method: 'pinned-release-fetch', tag, commit: expectCommit, digest: check.digest };
    } finally {
      lock.release();
    }
  } finally {
    fetched.cleanup();
  }
}

function buildProposalBodyWithoutMarker({ slug, summary, baseRelease, baseCommit, baseDigest, filesChanged, repro, safetyNote, diffText }) {
  const lines = [];
  lines.push('## Summary');
  lines.push('');
  lines.push(summary || ('Proposed local improvement to ' + TICK + slug + TICK + ' (' + filesChanged.length + ' file' + (filesChanged.length === 1 ? '' : 's') + ' changed).'));
  lines.push('');
  lines.push('## Target Skill');
  lines.push('');
  lines.push('- **Skill:** ' + TICK + slug + TICK);
  lines.push('- **Base release:** ' + TICK + (baseRelease ?? 'unknown') + TICK);
  lines.push('- **Base commit:** ' + TICK + (baseCommit ?? 'unknown') + TICK);
  lines.push('- **Base distribution digest:** ' + TICK + baseDigest + TICK);
  lines.push('- **Changed files:** ' + filesChanged.map((f) => TICK + f + TICK).join(', '));
  lines.push('');
  lines.push('## Repro Task');
  lines.push('');
  if (repro && (repro.prompt || repro.expected || repro.actual || repro.notes)) {
    if (repro.prompt) lines.push('- **Prompt / scenario:** ' + repro.prompt);
    if (repro.expected) lines.push('- **Expected behavior:** ' + repro.expected);
    if (repro.actual) lines.push('- **Actual behavior before fix:** ' + repro.actual);
    if (repro.notes) lines.push('- **Notes:** ' + repro.notes);
  } else {
    lines.push('- **Prompt / scenario:** _(add a minimal failing task so maintainers can turn this fix into an automated regression eval in ' + TICK + 'skills/' + slug + '/evals/' + TICK + ')_');
  }
  if (safetyNote) {
    lines.push('');
    lines.push('## Safety Note');
    lines.push('');
    lines.push(safetyNote.trim());
  }
  const maxBacktickRun = Math.max(0, ...[...String(diffText ?? '').matchAll(/`+/g)].map((m) => m[0].length));
  const diffFence = '`'.repeat(Math.max(DIFF_FENCE.length, maxBacktickRun + 1));
  lines.push('');
  lines.push('## Unified Diff');
  lines.push('');
  lines.push(diffFence + 'diff');
  lines.push(diffText.replace(/\r?\n$/, ''));
  lines.push(diffFence);
  lines.push('');
  return lines.join('\n');
}

function resolveCandidateDir(paths, slug, fromOpt) {
  if (!fromOpt || fromOpt === 'installed') {
    return { kind: 'installed', dir: path.join(paths.skills, slug) };
  }
  if (fromOpt === 'workshop') {
    return { kind: 'workshop', dir: path.join(paths.gskills, 'workshop', slug) };
  }
  return { kind: 'path', dir: path.resolve(fromOpt) };
}

function validateRelativeFileList(rawFiles, { explicit = false } = {}) {
  if (rawFiles === null || rawFiles === undefined) {
    if (explicit) {
      throw new GskillsError('GSKILLS_USAGE', 'Explicit --files filter cannot be empty.');
    }
    return null;
  }
  if (!Array.isArray(rawFiles) || !rawFiles.length) {
    if (explicit || Array.isArray(rawFiles)) {
      throw new GskillsError('GSKILLS_USAGE', 'Explicit --files filter cannot be empty.');
    }
    return null;
  }
  const set = new Set();
  for (const raw of rawFiles) {
    const rel = String(raw).trim().replace(/^\.\//, '');
    if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0') || rel.split('/').includes('..')) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid --files entry "' + raw + '" (must be a clean relative path inside the skill directory).');
    }
    set.add(rel);
  }
  return set;
}

function checkProposalFileCount(slug, count) {
  if (count > MAX_PROPOSAL_FILES) {
    throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Proposal for "' + slug + '" modifies ' + count + ' files, exceeding the ' + MAX_PROPOSAL_FILES + '-file triage limit.', {
      fix: 'Split the change or pass --files to propose at most ' + MAX_PROPOSAL_FILES + ' files per proposal.',
      context: { skill: slug, files_count: count, max_files: MAX_PROPOSAL_FILES },
    });
  }
}

function resolvePrivateDropDir(paths, env, explicitDir = null) {
  const candidates = [
    explicitDir,
    env?.GSKILLS_PRIVATE_DROP_DIR,
    readJsonStrict(proposePaths(paths).configFile)?.private_drop_dir,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      return path.resolve(raw.trim());
    }
  }
  return null;
}

function acquireDigestLock(locksDir, contentDigest) {
  fs.mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(locksDir, contentDigest + '.lock');
  const myNonce = randomBytes(12).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, nonce: myNonce, created_at: new Date().toISOString() }) + '\n';

  const makeHandle = () => ({
    lockFile,
    release: () => {
      try {
        const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (cur?.nonce === myNonce) {
          fs.rmSync(lockFile, { force: true });
        }
      } catch {}
    },
  });

  const tryLink = () => {
    const tmp = path.join(locksDir, '.tmp-' + contentDigest.slice(0, 12) + '-' + process.pid + '-' + myNonce);
    fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(tmp, lockFile);
      return makeHandle();
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return tryLink();
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      const inspectLock = () => {
        try {
          const st = fs.lstatSync(lockFile);
          if (st.isSymbolicLink() || !st.isFile()) return { stale: true, nonce: null, ino: st.ino };
          const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          const ageMs = Date.now() - Date.parse(existing.created_at || '');
          let alive = false;
          if (Number.isInteger(existing.pid) && existing.pid > 0) {
            try {
              process.kill(existing.pid, 0);
              alive = true;
            } catch (killErr) {
              alive = killErr?.code === 'EPERM';
            }
          }
          return { stale: !alive || !Number.isFinite(ageMs) || ageMs > DIGEST_LOCK_STALE_MS, nonce: existing.nonce ?? null, ino: st.ino };
        } catch (readErr) {
          if (readErr?.code === 'ENOENT') return { gone: true };
          return { stale: true, nonce: null, ino: null };
        }
      };
      const info = inspectLock();
      if (info.gone) continue;
      if (info.stale && attempt === 0) {
        const reclaimGuard = path.join(locksDir, '.reclaim-' + contentDigest.slice(0, 12) + '.lock');
        const guardNonce = randomBytes(8).toString('hex');
        const guardPayload = JSON.stringify({ pid: process.pid, created_at: new Date().toISOString(), nonce: guardNonce }) + '\n';
        const inspectGuard = () => {
          try {
            const gst = fs.lstatSync(reclaimGuard);
            if (gst.isSymbolicLink() || !gst.isFile()) return { stale: true, nonce: null, ino: gst.ino };
            const raw = fs.readFileSync(reclaimGuard, 'utf8').trim();
            let gpid = null;
            let gageMs = Infinity;
            let gnonce = null;
            if (raw.startsWith('{')) {
              const parsed = JSON.parse(raw);
              gpid = parsed.pid;
              gageMs = Date.now() - Date.parse(parsed.created_at || '');
              gnonce = parsed.nonce ?? null;
            } else if (/^\d+$/.test(raw)) {
              gpid = Number(raw);
              gageMs = Date.now() - gst.mtimeMs;
            }
            let galive = false;
            if (Number.isInteger(gpid) && gpid > 0) {
              try {
                process.kill(gpid, 0);
                galive = true;
              } catch (killErr) {
                galive = killErr?.code === 'EPERM';
              }
            }
            return { stale: !galive || !Number.isFinite(gageMs) || gageMs > DIGEST_LOCK_STALE_MS, nonce: gnonce, ino: gst.ino };
          } catch (gErr) {
            if (gErr?.code === 'ENOENT') return { gone: true };
            return { stale: true, nonce: null, ino: null };
          }
        };
        const tryAcquireGuard = () => {
          const gtmp = path.join(locksDir, '.gtmp-' + contentDigest.slice(0, 12) + '-' + process.pid + '-' + guardNonce);
          fs.writeFileSync(gtmp, guardPayload, { flag: 'wx', mode: 0o600 });
          try {
            fs.linkSync(gtmp, reclaimGuard);
            return true;
          } finally {
            try { fs.rmSync(gtmp, { force: true }); } catch {}
          }
        };
        let gotGuard = false;
        for (let gAttempt = 0; gAttempt < 2; gAttempt++) {
          try {
            gotGuard = tryAcquireGuard();
            break;
          } catch (ge) {
            if (ge?.code !== 'EEXIST') break;
            const gInfo = inspectGuard();
            if (gInfo.gone) continue;
            if (gInfo.stale && gAttempt === 0) {
              try {
                const curSt = fs.lstatSync(reclaimGuard);
                if (gInfo.ino === null || curSt.ino === gInfo.ino) {
                  fs.rmSync(reclaimGuard, { force: true });
                  continue;
                }
              } catch {}
            }
            break;
          }
        }
        if (gotGuard) {
          try {
            const recheck = inspectLock();
            if (recheck.gone) continue;
            if (recheck.stale && recheck.nonce === info.nonce && recheck.ino === info.ino) {
              fs.rmSync(lockFile, { force: true });
              continue;
            }
          } finally {
            try {
              const cur = JSON.parse(fs.readFileSync(reclaimGuard, 'utf8'));
              if (cur?.nonce === guardNonce) fs.rmSync(reclaimGuard, { force: true });
            } catch {}
          }
        }
      }
      throw new GskillsError('GSKILLS_PROPOSE_BUSY', 'Another submission for digest ' + contentDigest.slice(0, 12) + ' is already in progress.', {
        context: { content_digest: contentDigest, lock_file: lockFile },
      });
    }
  }
  throw new GskillsError('GSKILLS_PROPOSE_BUSY', 'Another submission for digest ' + contentDigest.slice(0, 12) + ' is already in progress.', {
    context: { content_digest: contentDigest, lock_file: lockFile },
  });
}

function pinGhHostEnv(env) {
  return { ...(env ?? process.env), GH_HOST: 'github.com' };
}

function defaultGhRunner(args, { env = process.env, input = undefined } = {}) {
  const ghBin = which('gh', env);
  if (!ghBin) {
    return { missing: true, status: -1, stdout: '', stderr: 'gh CLI not found on PATH' };
  }
  const r = runCmd(ghBin, args, { env: pinGhHostEnv(env), input, timeout: 60_000 });
  return { missing: false, ...r };
}

function getGhLogin(ghRunner, env) {
  const res = ghRunner(['api', 'user', '--jq', '.login'], { env: pinGhHostEnv(env) });
  if (res.missing) return { ok: false, missing: true, error: 'gh CLI is not installed on PATH' };
  if (res.status !== 0) return { ok: false, missing: false, error: (res.stderr || res.stdout || 'gh authentication check failed').trim() };
  const login = String(res.stdout ?? '').trim().split(/\r?\n/)[0]?.trim();
  if (!login) return { ok: false, missing: false, error: 'gh api user returned empty login' };
  return { ok: true, login };
}

// Queries GitHub issues via:
//   GET /repos/<owner>/<repo>/issues?creator=<login>&state=all&since=<since>
// matching the exact body digest marker (NEVER open-only or label search!).
function applyClockSkewMargin(sinceIso) {
  const parsed = Date.parse(String(sinceIso ?? ''));
  if (!Number.isFinite(parsed)) return sinceIso;
  return isoSecondFloor(Math.max(0, parsed - CLOCK_SKEW_MARGIN_MS));
}

export function lookupIssueByDigest({ repo, login, since, contentDigest, ghRunner = defaultGhRunner, env = process.env, maxPages = 5 }) {
  if (typeof contentDigest !== 'string' || !/^[0-9a-f]{64}$/i.test(contentDigest)) {
    return { ok: false, conclusive: false, error: 'Invalid proposal content digest' };
  }
  const marker = formatDigestMarker(contentDigest.toLowerCase());
  const projection = `[
    .[] | ((.body // "") | sub("[[:space:]]+$"; "")) as $b | "${marker}" as $marker |
    {number, html_url, url, state, pull_request: (.pull_request != null),
     body: (if $b == $marker or ($b | endswith("\\n" + $marker)) then $marker else "" end)}
  ]`;
  const skewedSince = applyClockSkewMargin(since);
  const baseQs = 'creator=' + encodeURIComponent(login) + '&state=all&since=' + encodeURIComponent(skewedSince) + '&per_page=100';
  let lastEndpoint = 'repos/' + repo + '/issues?' + baseQs;

  for (let page = 1; page <= maxPages; page++) {
    const endpoint = page === 1 ? ('repos/' + repo + '/issues?' + baseQs) : ('repos/' + repo + '/issues?' + baseQs + '&page=' + page);
    lastEndpoint = endpoint;
    const res = ghRunner(['api', endpoint, '--jq', projection], { env: pinGhHostEnv(env) });
    if (res.missing) {
      return { ok: false, conclusive: false, error: 'gh CLI not found on PATH', endpoint };
    }
    if (res.status !== 0) {
      return { ok: false, conclusive: false, error: (res.stderr || res.stdout || 'gh api failed').trim().slice(0, 300), endpoint };
    }
    let items;
    try {
      items = JSON.parse(res.stdout || '[]');
    } catch (e) {
      return { ok: false, conclusive: false, error: 'malformed JSON from gh api: ' + (e?.message ?? String(e)), endpoint };
    }
    if (!Array.isArray(items)) {
      return { ok: false, conclusive: false, error: 'unexpected non-array response from gh api issues endpoint', endpoint };
    }
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.pull_request) continue;
      if (typeof item.body === 'string' && extractDigestMarker(item.body) === contentDigest.toLowerCase()) {
        return {
          ok: true,
          conclusive: true,
          found: true,
          endpoint,
          issue: {
            number: item.number ?? null,
            url: item.html_url ?? item.url ?? null,
            state: item.state ?? 'open',
          },
        };
      }
    }
    if (items.length < 100) {
      return { ok: true, conclusive: true, found: false, endpoint };
    }
  }
  return { ok: false, conclusive: false, found: false, error: 'issue query exceeded ' + maxPages + ' pages (500+ items); lookup inconclusive', endpoint: lastEndpoint };
}

export function buildIssueUrl({ repo, title, finalBody }) {
  const baseUrl = 'https://github.com/' + repo + '/issues/new';
  const titleOnly = baseUrl + '?title=' + encodeURIComponent(title);
  const fullUrl = titleOnly + '&body=' + encodeURIComponent(finalBody);
  if (fullUrl.length <= MAX_ISSUE_URL_CHARS) {
    return {
      url: fullUrl,
      url_length: fullUrl.length,
      max_url_length: MAX_ISSUE_URL_CHARS,
      paste_fallback: false,
    };
  }
  const fallbackUrl = titleOnly.length <= MAX_ISSUE_URL_CHARS ? titleOnly : baseUrl;
  return {
    url: fallbackUrl,
    url_length: fullUrl.length,
    max_url_length: MAX_ISSUE_URL_CHARS,
    paste_fallback: true,
    ...(fallbackUrl === baseUrl ? { title_omitted: true } : {}),
  };
}

function parseIssueUrlFromOutput(stdout, repo) {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('https://github\\.com/' + escaped + '/issues/(\\d+)', 'i').exec(String(stdout ?? ''));
  if (!m) return null;
  return { url: m[0], number: Number(m[1]) };
}

function isoSecondFloor(ms = Date.now()) {
  const floored = Math.floor(ms / 1000) * 1000;
  return new Date(floored).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Loads maintainer-verified proposal_digest -> released_commit/skill_digest
// disposition metadata from release-manifest.json or optional proposal-dispositions.json.
export function loadProposalDispositions(paths, { manifest = null, dispositionsFile = null } = {}) {
  const map = new Map();
  const ingest = (raw, source) => {
    if (!raw) return;
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        const digest = entry?.proposal_digest ?? entry?.content_digest;
        if (typeof digest === 'string' && /^[0-9a-f]{64}$/i.test(digest)) {
          map.set(digest.toLowerCase(), { ...entry, proposal_digest: digest.toLowerCase(), source });
        }
      }
      return;
    }
    if (typeof raw === 'object') {
      const inner = raw.dispositions ?? raw.proposals ?? raw;
      if (Array.isArray(inner)) {
        ingest(inner, source);
        return;
      }
      if (inner && typeof inner === 'object') {
        for (const [k, v] of Object.entries(inner)) {
          if (/^[0-9a-f]{64}$/i.test(k) && v && typeof v === 'object') {
            map.set(k.toLowerCase(), { ...v, proposal_digest: k.toLowerCase(), source });
          }
        }
      }
    }
  };

  const m = manifest ?? loadInstalledManifest(paths).manifest;
  if (m?.proposal_dispositions) ingest(m.proposal_dispositions, 'release-manifest');
  if (dispositionsFile) {
    const explicit = readJsonStrict(dispositionsFile);
    if (explicit) ingest(explicit, 'explicit');
  }
  for (const p of [
    path.join(paths.config, 'proposal-dispositions.json'),
    path.join(paths.app, 'config', 'proposal-dispositions.json'),
  ]) {
    const doc = readJsonStrict(p);
    if (doc) ingest(doc, p);
  }
  return map;
}

export function listLocalBundles(paths) {
  const pp = proposePaths(paths);
  if (!fs.existsSync(pp.proposals)) return [];
  const out = [];
  let entries;
  try { entries = fs.readdirSync(pp.proposals, { withFileTypes: true }); } catch { return []; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === 'pending' || e.name === 'locks') continue;
    const bundleFile = path.join(pp.proposals, e.name, 'bundle.json');
    const doc = readJsonStrict(bundleFile);
    if (doc && typeof doc.bundle_id === 'string') {
      out.push({ dir: path.join(pp.proposals, e.name), bundleFile, bundle: doc });
    }
  }
  return out.sort((a, b) => String(b.bundle.created_at ?? '').localeCompare(String(a.bundle.created_at ?? '')));
}

// Matches locally staged/submitted proposals against maintainer-verified
// disposition metadata (even after clean-room rewrites) or matching released
// skill distribution_digest so gskills sync & propose status can notify users.
export function matchShippedProposals(paths, { manifest = null, dispositionsFile = null } = {}) {
  const m = manifest ?? loadInstalledManifest(paths).manifest;
  const dispositions = loadProposalDispositions(paths, { manifest: m, dispositionsFile });
  const manifestDigests = new Map();
  for (const s of m?.skills ?? []) {
    if (s?.name && s?.distribution_digest) manifestDigests.set(s.name, s.distribution_digest);
  }
  const bundles = listLocalBundles(paths);
  const shipped = [];
  for (const { bundle, dir } of bundles) {
    const digest = String(bundle.content_digest ?? bundle.proposal_digest ?? '').toLowerCase();
    const disp = digest ? dispositions.get(digest) : null;
    if (disp) {
      shipped.push({
        bundle_id: bundle.bundle_id,
        skill: bundle.skill,
        content_digest: digest,
        matched_by: 'maintainer_disposition',
        released_commit: disp.released_commit ?? m?.commit ?? null,
        skill_digest: disp.skill_digest ?? manifestDigests.get(bundle.skill) ?? null,
        release_tag: disp.release_tag ?? m?.tag ?? null,
        pr_number: disp.pr_number ?? null,
        note: disp.note ?? 'Shipped upstream via maintainer clean-room rebuild.',
        bundle_dir: dir,
      });
      continue;
    }
    const releasedSkillDigest = manifestDigests.get(bundle.skill);
    if (releasedSkillDigest && bundle.candidate_digest && releasedSkillDigest === bundle.candidate_digest) {
      shipped.push({
        bundle_id: bundle.bundle_id,
        skill: bundle.skill,
        content_digest: digest,
        matched_by: 'skill_digest',
        released_commit: m?.commit ?? null,
        skill_digest: releasedSkillDigest,
        release_tag: m?.tag ?? null,
        pr_number: null,
        note: 'Installed release now matches your proposed skill bytes.',
        bundle_dir: dir,
      });
    }
  }
  return shipped;
}

function loadSavedBundleStrict(pp, bundleId) {
  const cleanId = String(bundleId ?? '').trim();
  if (!BUNDLE_ID_RE.test(cleanId)) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid --bundle id "' + String(bundleId) + '".');
  }
  const bundleDir = path.join(pp.proposals, cleanId);
  const dirLst = fs.lstatSync(bundleDir, { throwIfNoEntry: false });
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" not found under ' + pp.proposals + '.');
  }
  const readRegular = (filePath, maxBytes = 512 * 1024) => {
    const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" is missing or has a non-regular file: ' + path.basename(filePath));
    }
    if (lst.size > maxBytes) {
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Saved proposal bundle file exceeds limit: ' + path.basename(filePath));
    }
    return fs.readFileSync(filePath, 'utf8');
  };
  const bundleJsonPath = path.join(bundleDir, 'bundle.json');
  const proposalMdPath = path.join(bundleDir, 'proposal.md');
  const patchDiffPath = path.join(bundleDir, 'patch.diff');
  let bundle;
  try {
    bundle = JSON.parse(readRegular(bundleJsonPath));
  } catch {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" has unreadable bundle.json.');
  }
  if (!bundle || typeof bundle !== 'object' || bundle.bundle_id !== cleanId || !validSkillName(bundle.skill)) {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" metadata is invalid.');
  }
  const proposalMd = readRegular(proposalMdPath);
  const diffText = readRegular(patchDiffPath);
  const titlePrefix = '# ' + String(bundle.title ?? '') + '\n\n';
  if (!proposalMd.startsWith(titlePrefix)) {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" proposal.md does not match bundle title.');
  }
  const finalBody = proposalMd.slice(titlePrefix.length);
  if (sha256(finalBody) !== bundle.body_sha256 || sha256(diffText) !== bundle.diff_sha256) {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" failed integrity digest verification; re-run gskills propose to draft a fresh bundle.');
  }
  const digest = String(bundle.content_digest ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" has malformed content_digest.');
  }
  if (cleanId !== bundle.skill + '-' + digest.slice(0, 12)) {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" bundle_id does not match content_digest.');
  }
  const bodyMarker = extractDigestMarker(finalBody);
  if (!bodyMarker || bodyMarker !== digest) {
    throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + cleanId + '" body digest marker does not match content_digest.');
  }
  return { bundleDir, bundleJsonPath, proposalMdPath, patchDiffPath, bundle, finalTitle: bundle.title, finalBody, diffText };
}

// Reconstructs candidate files in memory from verified Root 3 base + saved diffText
// so --bundle resume runs the exact same Layer-1 safety audit as fresh draft!
function applySavedDiffForResumeAudit(baseFiles, diffText, slug) {
  const prefix = 'skills/' + slug + '/';
  const out = { ...baseFiles };
  const lines = String(diffText ?? '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  let i = 0;
  let count = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim() || l.startsWith('diff ') || l.startsWith('index ')) { i++; continue; }
    if (!l.startsWith('--- ')) return { ok: false, reason: 'malformed_diff' };
    const oldP = l.slice(4).trim().replace(/^a\//, '');
    i++;
    if (i >= lines.length || !lines[i].startsWith('+++ ')) return { ok: false, reason: 'malformed_diff' };
    const newP = lines[i].slice(4).trim().replace(/^b\//, '');
    i++;
    const full = newP === '/dev/null' ? oldP : newP;
    if (!full.startsWith(prefix)) return { ok: false, reason: 'outside_skill_root' };
    const rel = full.slice(prefix.length);
    if (!rel || rel.split('/').includes('..')) return { ok: false, reason: 'path_traversal' };
    const origLines = Object.prototype.hasOwnProperty.call(out, rel)
      ? out[rel].replace(/\r\n/g, '\n').split('\n')
      : [];
    if (origLines.length && origLines[origLines.length - 1] === '') origLines.pop();
    const resLines = [];
    let origIdx = 0;
    let sawHunk = false;
    while (i < lines.length && lines[i].startsWith('@@ ')) {
      sawHunk = true;
      const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
      if (!hm) return { ok: false, reason: 'malformed_hunk' };
      const oldStart = Number(hm[1]);
      const oldCount = hm[2] !== undefined ? Number(hm[2]) : 1;
      const newCount = hm[4] !== undefined ? Number(hm[4]) : 1;
      const targetIdx = oldCount === 0 ? Math.max(0, oldStart) : Math.max(0, oldStart - 1);
      if (targetIdx < origIdx || targetIdx > origLines.length) return { ok: false, reason: 'hunk_mismatch' };
      while (origIdx < targetIdx) resLines.push(origLines[origIdx++]);
      i++;
      let sOld = 0, sNew = 0;
      while (i < lines.length && (sOld < oldCount || sNew < newCount)) {
        const hl = lines[i];
        if (hl === '\\ No newline at end of file') { i++; continue; }
        if (hl.startsWith(' ')) {
          if (origLines[origIdx] !== hl.slice(1)) return { ok: false, reason: 'context_mismatch' };
          resLines.push(hl.slice(1)); origIdx++; sOld++; sNew++; i++;
        } else if (hl.startsWith('-')) {
          if (origLines[origIdx] !== hl.slice(1)) return { ok: false, reason: 'context_mismatch' };
          origIdx++; sOld++; i++;
        } else if (hl.startsWith('+')) {
          resLines.push(hl.slice(1)); sNew++; i++;
        } else {
          return { ok: false, reason: 'incomplete_hunk' };
        }
      }
      if (i < lines.length && lines[i] === '\\ No newline at end of file') i++;
      if (sOld !== oldCount || sNew !== newCount) return { ok: false, reason: 'incomplete_hunk' };
    }
    if (!sawHunk) return { ok: false, reason: 'incomplete_hunk' };
    while (origIdx < origLines.length) resLines.push(origLines[origIdx++]);
    if (newP === '/dev/null') delete out[rel];
    else out[rel] = resLines.join('\n') + (resLines.length ? '\n' : '');
    count++;
  }
  return count > 0 ? { ok: true, files: out } : { ok: false, reason: 'empty_diff' };
}

export async function proposeSkill(slug, {
  paths = null,
  env = process.env,
  from = 'installed',
  files = null,
  filesExplicit = false,
  bundleId: resumeBundleId = null,
  title = null,
  summary = null,
  repro = null,
  safetyNote = null,
  securityFlag = false,
  submit = false,
  confirm = null,
  via = null,
  privateDropDir = null,
  repo = DEFAULT_PROPOSE_REPO,
  repairBase = false,
  origin = null,
  lockedSkillsFile = null,
  terminal = { isTTY: false, ask: async () => '' },
  ghRunner = defaultGhRunner,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const p = paths ?? gskillsPaths(env);
  const pp = proposePaths(p);
  const scrub = makeScrubber(p.gskills);

  const effectiveVia = via ?? (submit ? 'gh' : null);
  if (effectiveVia && !['gh', 'issue-url', 'private-drop'].includes(effectiveVia)) {
    throw new GskillsError('GSKILLS_USAGE', 'Unsupported --via transport "' + String(effectiveVia) + '" (expected gh, issue-url, or private-drop).');
  }

  // 0. Explicit --security flag always redirects immediately to SECURITY.md
  //    (never prints secrets, never drafts or submits publicly).
  if (securityFlag) {
    throw new GskillsError('GSKILLS_PROPOSE_SECURITY_REDIRECT', 'Security vulnerability or advisory reports cannot be filed via public gskills propose.', {
      fix: 'Follow private disclosure instructions in ' + SECURITY_DOC_URL,
      context: { skill: slug ?? resumeBundleId ?? 'unknown', rule: 'security/flag', security_doc_url: SECURITY_DOC_URL },
    });
  }

  let bundleId;
  let bundleDir;
  let proposalMdPath;
  let proposalBodyPath;
  let patchDiffPath;
  let bundleJsonPath;
  let bundle;
  let finalTitle;
  let finalBody;
  let diffText;
  let contentDigest;
  let destination;
  let consentToken;
  let tok;
  let activeRepo = repo;

  if (resumeBundleId) {
    if (slug || filesExplicit || (files && files.length) || title || summary || repro || safetyNote || (from && from !== 'installed') || (repo && repo !== DEFAULT_PROPOSE_REPO)) {
      throw new GskillsError('GSKILLS_USAGE', 'Draft-only flags (<slug>, --from, --files, --title, --summary, --repro, --safety-note, --repo) cannot be combined with --bundle.', {
        fix: 'Pass only --bundle <id> with --submit --confirm <token>, --via issue-url, or --via private-drop.',
      });
    }
    const saved = loadSavedBundleStrict(pp, resumeBundleId);
    slug = saved.bundle.skill;
    activeRepo = saved.bundle.repo ?? DEFAULT_PROPOSE_REPO;
    if (!REPO_RE.test(activeRepo)) {
      throw new GskillsError('GSKILLS_USAGE', 'Saved bundle has invalid target repository "' + String(activeRepo) + '".');
    }

    // Re-check locked-upstream registry fail-closed on resume too!
    const lockedRes = loadLockedUpstreamSkills({ gskills: p.gskills, lockedSkillsFile });
    if (!lockedRes.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_LOCKED_UPSTREAM', 'Locked upstream skills registry could not be verified: ' + lockedRes.error, {
        fix: 'Repair locked-upstream-skills.json under your config directory or re-run ' + homeCommand(p, env, 'sync'),
      });
    }
    if (lockedRes.skills.has(slug)) {
      throw new GskillsError('GSKILLS_PROPOSE_LOCKED_UPSTREAM', 'Skill "' + slug + '" is locked to its upstream GBrain release copy and cannot be proposed to ' + activeRepo + '.', {
        fix: 'Propose your edit upstream in ' + UPSTREAM_GBRAIN_REPO_URL + ' so gskills pulls it on the next GBrain floor bump.',
        context: { skill: slug, upstream_repo: UPSTREAM_GBRAIN_REPO_URL },
      });
    }

    bundleId = saved.bundle.bundle_id;
    bundleDir = saved.bundleDir;
    proposalMdPath = saved.proposalMdPath;
    proposalBodyPath = path.join(bundleDir, 'proposal-body.md');
    patchDiffPath = saved.patchDiffPath;
    bundleJsonPath = saved.bundleJsonPath;
    bundle = saved.bundle;
    finalTitle = saved.finalTitle;
    finalBody = saved.finalBody;
    diffText = saved.diffText;
    contentDigest = bundle.content_digest;

    // Enforce immutable destination binding: never switch a private-drop bundle to GitHub or vice-versa!
    const expectedDest = effectiveVia === 'private-drop'
      ? 'private-drop'
      : 'https://github.com/' + activeRepo + '/issues';
    if (bundle.destination && bundle.destination !== expectedDest) {
      throw new GskillsError('GSKILLS_USAGE', 'Saved bundle "' + bundleId + '" was drafted for destination "' + bundle.destination + '" and cannot be resumed for "' + expectedDest + '".', {
        fix: 'Draft a fresh bundle for the desired destination with ' + homeCommand(p, env, 'propose ' + slug + (effectiveVia ? ' --via ' + effectiveVia : '')),
      });
    }
    destination = expectedDest;

    if ((effectiveVia === 'gh' || effectiveVia === 'issue-url') && finalBody.length > MAX_GITHUB_ISSUE_BODY_CHARS) {
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Proposal issue body for "' + slug + '" is ' + finalBody.length + ' characters, exceeding GitHub\'s ' + MAX_GITHUB_ISSUE_BODY_CHARS + '-character issue-body limit.', {
        fix: 'Draft a smaller proposal with --files or a shorter --summary / --repro.',
        context: { skill: slug, body_chars: finalBody.length, max_body_chars: MAX_GITHUB_ISSUE_BODY_CHARS },
      });
    }

    // Re-verify Root 3 base + reconstruct candidate in memory so Layer-1 safety audit runs on resume too!
    const resumeBaseCheck = verifyRoot3Base(p, slug);
    if (!resumeBaseCheck.ok || (bundle.base_digest && resumeBaseCheck.digest !== bundle.base_digest)) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Root 3 release base for "' + slug + '" changed or is unverified since bundle "' + bundleId + '" was drafted.', {
        fix: 'Draft a fresh proposal against the current release with ' + homeCommand(p, env, 'propose ' + slug),
        context: { skill: slug, bundle_id: bundleId },
      });
    }
    const resumeRelSet = new Set(['SKILL.md']);
    for (const fc of bundle.files_changed ?? []) {
      const prefix = 'skills/' + slug + '/';
      if (typeof fc === 'string' && fc.startsWith(prefix)) resumeRelSet.add(fc.slice(prefix.length));
    }
    const resumeBaseRead = readSkillTextFilesStrict(resumeBaseCheck.baseDir, {
      excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS,
      allowFilter: resumeRelSet,
    });
    if (!resumeBaseRead.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Root 3 reference for "' + slug + '" failed strict read during bundle resume: ' + resumeBaseRead.detail);
    }
    const resumedCand = applySavedDiffForResumeAudit(resumeBaseRead.files, diffText, slug);
    if (!resumedCand.ok) {
      throw new GskillsError('GSKILLS_USAGE', 'Saved proposal bundle "' + bundleId + '" diff failed verification against Root 3 base (' + resumedCand.reason + '); re-draft with gskills propose ' + slug + '.');
    }
    const savedSafetyNoteMatch = /\n## Safety Note\n\n([\s\S]*?)(?:\n\n## Unified Diff|$)/.exec(finalBody);
    const savedSafetyNote = savedSafetyNoteMatch ? savedSafetyNoteMatch[1].trim() : null;

    const fwReload = runOutboundFirewall({
      items: [
        { label: 'patch.diff', data: Buffer.from(diffText, 'utf8') },
        { label: 'proposal-title', data: Buffer.from(finalTitle, 'utf8') },
        { label: 'proposal-body', data: Buffer.from(finalBody, 'utf8') },
      ],
      baseSkill: { name: slug, files: resumeBaseRead.files },
      candidateSkill: { name: slug, files: resumedCand.files },
      gskillsHome: p.gskills,
      redactionFile: pp.redactionFile,
      safetyNote: savedSafetyNote,
      securityFlag,
      title: finalTitle,
      body: finalBody,
      diffText,
      repro: bundle.repro ?? null,
      checkSecurity: true,
    });
    if (!fwReload.ok) {
      if (fwReload.blocked_by === 'security_redirect') {
        throw new GskillsError('GSKILLS_PROPOSE_SECURITY_REDIRECT', 'Security vulnerability or advisory reports cannot be filed via public gskills propose.', {
          fix: 'Follow private disclosure instructions in ' + SECURITY_DOC_URL,
          context: { skill: slug, rule: fwReload.security_redirect.rule, security_doc_url: SECURITY_DOC_URL },
        });
      }
      if (fwReload.blocked_by === 'safety') {
        throw new GskillsError('GSKILLS_PROPOSE_SAFETY_BLOCKED', 'Layer-1 safety-diff audit blocked saved bundle "' + bundleId + '". Nothing was sent.', {
          fix: 'Address the safety findings and draft a fresh proposal with ' + homeCommand(p, env, 'propose ' + slug),
          context: { skill: slug, findings: fwReload.safety_findings },
        });
      }
      throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Outbound firewall blocked saved bundle "' + bundleId + '". Nothing was sent.', {
        fix: 'Fix privacy findings and draft a fresh proposal with ' + homeCommand(p, env, 'propose ' + slug),
        context: { skill: slug, findings: fwReload.privacy_findings },
      });
    }
    consentToken = computeConsentToken(destination, finalTitle, finalBody);
    tok = consentToken;
  } else {
    if (!validSkillName(slug)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid skill name "' + String(slug) + '" (expected lowercase kebab-case slug).', {
        fix: homeCommand(p, env, 'propose <slug>'),
      });
    }
    if (!REPO_RE.test(activeRepo)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid target repository "' + String(activeRepo) + '" (expected owner/repo).');
    }

    // 1. Fail-closed locked-upstream skill check.
    const lockedRes = loadLockedUpstreamSkills({ gskills: p.gskills, lockedSkillsFile });
    if (!lockedRes.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_LOCKED_UPSTREAM', 'Locked upstream skills registry could not be verified: ' + lockedRes.error, {
        fix: 'Repair locked-upstream-skills.json under your config directory or re-run ' + homeCommand(p, env, 'sync'),
      });
    }
    if (lockedRes.skills.has(slug)) {
      throw new GskillsError('GSKILLS_PROPOSE_LOCKED_UPSTREAM', 'Skill "' + slug + '" is locked to its upstream GBrain release copy and cannot be proposed to ' + activeRepo + '.', {
        fix: 'Propose your edit upstream in ' + UPSTREAM_GBRAIN_REPO_URL + ' so gskills pulls it on the next GBrain floor bump.',
        context: { skill: slug, upstream_repo: UPSTREAM_GBRAIN_REPO_URL },
      });
    }

    // 2. Verify Root 3 base ($GSKILLS_HOME/app/skills/<slug>) against manifest.
    let repairResult = null;
    let baseCheck = verifyRoot3Base(p, slug);
    if (!baseCheck.ok && repairBase) {
      const repairCand = resolveCandidateDir(p, slug, from);
      repairResult = repairRoot3Base(p, slug, { env, origin, log, extraLivePaths: repairCand?.dir ? [repairCand.dir] : [] });
      baseCheck = verifyRoot3Base(p, slug);
    }
    if (!baseCheck.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Cannot diff "' + slug + '" against an unverified Root 3 base: ' + baseCheck.detail, {
        fix: homeCommand(p, env, 'propose ' + slug + ' --repair-base') + '   (restores $GSKILLS_HOME/app/skills/' + slug + ' from the pinned release without touching your live edits)',
        context: { skill: slug, reason: baseCheck.reason },
      });
    }

    // 3. Index regular-file hashes strictly (excluding evals/) so untouched binary
    //    assets (e.g. bundled fonts) never block text-file proposals, while every
    //    changed or selected file is strictly UTF-8 / size / symlink verified.
    const allowFilter = validateRelativeFileList(files, { explicit: filesExplicit });
    const candLoc = resolveCandidateDir(p, slug, from);

    const baseIndex = indexSkillFileHashesStrict(baseCheck.baseDir, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
    if (!baseIndex.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Root 3 reference for "' + slug + '" failed strict check: ' + baseIndex.detail, {
        fix: homeCommand(p, env, 'propose ' + slug + ' --repair-base'),
        context: { skill: slug, reason: baseIndex.reason },
      });
    }
    const candIndex = indexSkillFileHashesStrict(candLoc.dir, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS, allowFilter });
    if (!candIndex.ok) {
      if (candIndex.reason === 'missing') {
        throw new GskillsError('GSKILLS_USAGE', 'Candidate skill directory not found at ' + candLoc.dir + '.', {
          fix: homeCommand(p, env, 'reconcile status'),
        });
      }
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Candidate skill "' + slug + '" was refused: ' + candIndex.detail + '.', {
        fix: 'Remove symlinks or special files from ' + candLoc.dir + ' before proposing.',
        context: { skill: slug, reason: candIndex.reason },
      });
    }

    const allRels = new Set([...Object.keys(baseIndex.hashes), ...Object.keys(candIndex.hashes)]);
    const targetRels = new Set();
    for (const rel of allRels) {
      if (allowFilter && !allowFilter.has(rel)) continue;
      if (Object.hasOwn(candIndex.execFlags, rel) && (baseIndex.execFlags[rel] ?? false) !== candIndex.execFlags[rel]) {
        throw new GskillsError('GSKILLS_USAGE', 'Proposal changes executable file mode bits on ' + rel + ', which text-only triage does not represent.', {
          fix: 'Preserve existing executable permissions and use regular 0644 permissions for new files before proposing.',
          context: { skill: slug, file: rel },
        });
      }
      if (baseIndex.hashes[rel] !== candIndex.hashes[rel]) targetRels.add(rel);
    }

    if (!targetRels.size) {
      throw new GskillsError('GSKILLS_PROPOSE_NO_CHANGES', 'No differences found between ' + candLoc.dir + ' and verified Root 3 base ($GSKILLS_HOME/app/skills/' + slug + ').', {
        fix: 'Edit the skill first, or run ' + homeCommand(p, env, 'reconcile status'),
        context: { skill: slug, source: candLoc.kind },
      });
    }

    checkProposalFileCount(slug, targetRels.size);
    const readRels = new Set([...targetRels, 'SKILL.md']);
    const baseRead = readSkillTextFilesStrict(baseCheck.baseDir, {
      excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS,
      allowFilter: readRels,
    });
    if (!baseRead.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_BASE_UNVERIFIED', 'Root 3 reference for "' + slug + '" failed strict text read on changed file: ' + baseRead.detail, {
        fix: homeCommand(p, env, 'propose ' + slug + ' --repair-base'),
        context: { skill: slug, reason: baseRead.reason },
      });
    }

    const candRead = readSkillTextFilesStrict(candLoc.dir, {
      excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS,
      maxFileBytes: MAX_PROPOSAL_FILE_BYTES,
      allowFilter: readRels,
    });
    if (!candRead.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Candidate skill "' + slug + '" was refused: ' + candRead.detail + '.', {
        fix: 'Remove symlinks, binary files, or files over 256 KB from ' + candLoc.dir + ' before proposing.',
        context: { skill: slug, reason: candRead.reason },
      });
    }

    const effectiveCandFiles = { ...baseRead.files };
    for (const rel of targetRels) {
      if (Object.prototype.hasOwnProperty.call(candRead.files, rel)) {
        effectiveCandFiles[rel] = candRead.files[rel];
      } else {
        delete effectiveCandFiles[rel];
      }
    }
    const prefixedBase = Object.fromEntries(Object.entries(baseRead.files).map(([k, v]) => ['skills/' + slug + '/' + k, v]));
    const prefixedCand = Object.fromEntries(Object.entries(effectiveCandFiles).map(([k, v]) => ['skills/' + slug + '/' + k, v]));
    const diff = unifiedDiff(prefixedBase, prefixedCand, { context: 3 });

    if (!diff.files.length) {
      throw new GskillsError('GSKILLS_PROPOSE_NO_CHANGES', 'No differences found between ' + candLoc.dir + ' and verified Root 3 base ($GSKILLS_HOME/app/skills/' + slug + ').', {
        fix: 'Edit the skill first, or run ' + homeCommand(p, env, 'reconcile status'),
        context: { skill: slug, source: candLoc.kind },
      });
    }
    const hunklessFiles = diff.files.filter((f) => !f.hunks || f.hunks.length === 0);
    if (hunklessFiles.length > 0) {
      throw new GskillsError('GSKILLS_USAGE', 'Proposal includes empty-file or trailing-newline-only changes with no unified diff hunks (' + hunklessFiles.map((f) => f.path).join(', ') + '), which cannot be verified cleanly in text-only triage.', {
        fix: 'Add file content or remove the newline-only / empty-file edit, then re-run ' + homeCommand(p, env, 'propose ' + slug),
        context: { skill: slug, files: hunklessFiles.map((f) => f.path) },
      });
    }

    for (const rel of targetRels) {
      if (!Object.hasOwn(candRead.files, rel)) continue;
      const candText = candRead.files[rel];
      if (candText.startsWith('\uFEFF')) {
        throw new GskillsError('GSKILLS_USAGE', 'UTF-8 BOM in ' + rel + ' cannot round-trip cleanly.', {
          fix: 'Save as UTF-8 without BOM before proposing.',
          context: { skill: slug, file: rel },
        });
      }
      const hasBase = Object.hasOwn(baseRead.files, rel);
      const invalidNewline = hasBase
        ? baseRead.files[rel].endsWith('\n') !== candText.endsWith('\n')
        : candText.length > 0 && !candText.endsWith('\n');
      if (candText.includes('\r') || invalidNewline) {
        throw new GskillsError('GSKILLS_USAGE', 'Proposal line endings cannot be reproduced by text-only triage.', {
          fix: 'Use LF line endings, preserve the final newline state of modified files, and end new files with a newline.',
          context: { skill: slug, file: rel },
        });
      }
    }
    checkProposalFileCount(slug, diff.files.length);

    diffText = diff.text;
    const diffBytes = Buffer.byteLength(diffText, 'utf8');
    if (diffBytes > MAX_PROPOSAL_DIFF_BYTES) {
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Unified diff for "' + slug + '" is ' + diffBytes + ' bytes, exceeding the ' + MAX_PROPOSAL_DIFF_BYTES + '-byte proposal limit.', {
        fix: 'Split the change or pass --files to propose a smaller focused diff.',
        context: { skill: slug, diff_bytes: diffBytes, max_diff_bytes: MAX_PROPOSAL_DIFF_BYTES },
      });
    }
    const diffLines = diffText ? diffText.replace(/\r\n/g, '\n').split('\n').length : 0;
    if (diffLines > MAX_PROPOSAL_DIFF_LINES) {
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Unified diff for "' + slug + '" has ' + diffLines + ' lines, exceeding the ' + MAX_PROPOSAL_DIFF_LINES + '-line triage limit.', {
        fix: 'Split the change or pass --files to propose a smaller focused diff.',
        context: { skill: slug, diff_lines: diffLines, max_diff_lines: MAX_PROPOSAL_DIFF_LINES },
      });
    }

    const filesChanged = diff.files.map((f) => f.path);
    destination = effectiveVia === 'private-drop'
      ? 'private-drop'
      : 'https://github.com/' + activeRepo + '/issues';
    finalTitle = (title && String(title).trim()) || ('Skill proposal: ' + slug + ' (' + filesChanged.length + ' file' + (filesChanged.length === 1 ? '' : 's') + ' changed)');
    const normalizedRepro = repro && typeof repro === 'object'
      ? {
          prompt: repro.prompt ? String(repro.prompt).trim() : null,
          expected: repro.expected ? String(repro.expected).trim() : null,
          actual: repro.actual ? String(repro.actual).trim() : null,
          notes: repro.notes ? String(repro.notes).trim() : null,
        }
      : (typeof repro === 'string' && repro.trim() ? { prompt: repro.trim(), expected: null, actual: null, notes: null } : null);
    if ([finalTitle, summary, ...Object.values(normalizedRepro ?? {})].some((value) => Boolean(value && /gskills-proposal-digest:/i.test(String(value))))) {
      throw new GskillsError('GSKILLS_USAGE', 'The proposal digest marker is reserved for the final line of the draft.', {
        fix: 'Remove gskills-proposal-digest: from the title, summary, or repro before proposing.',
      });
    }

    // 4. Exact-byte canonical digest WITHOUT marker -> render marker ONCE ->
    //    compute consent_token over destination + exact final title/body bytes!
    const bodyWithoutMarker = buildProposalBodyWithoutMarker({
      slug,
      summary: summary ? String(summary).trim() : null,
      baseRelease: baseCheck.manifest.tag ?? baseCheck.manifest.version ?? null,
      baseCommit: baseCheck.manifest.commit ?? null,
      baseDigest: baseCheck.digest,
      filesChanged,
      repro: normalizedRepro,
      safetyNote,
      diffText,
    });

    const canonicalWithoutMarker = JSON.stringify({
      schema_version: PROPOSE_BUNDLE_SCHEMA,
      skill: slug,
      destination,
      title: finalTitle,
      body_without_marker: bodyWithoutMarker,
      diff: diffText,
      repro: normalizedRepro,
    });
    contentDigest = sha256(canonicalWithoutMarker);
    finalBody = bodyWithoutMarker.trimEnd() + '\n\n' + formatDigestMarker(contentDigest) + '\n';

    if ((effectiveVia === 'gh' || effectiveVia === 'issue-url') && finalBody.length > MAX_GITHUB_ISSUE_BODY_CHARS) {
      throw new GskillsError('GSKILLS_PROPOSE_TOO_LARGE', 'Proposal issue body for "' + slug + '" is ' + finalBody.length + ' characters, exceeding GitHub\'s ' + MAX_GITHUB_ISSUE_BODY_CHARS + '-character issue-body limit.', {
        fix: 'Split the change with --files or shorten --summary / --repro.',
        context: { skill: slug, body_chars: finalBody.length, max_body_chars: MAX_GITHUB_ISSUE_BODY_CHARS },
      });
    }

    consentToken = computeConsentToken(destination, finalTitle, finalBody);
    tok = consentToken;

    // 5. Fail-closed outbound firewall over EVERY outbound byte BEFORE writing
    //    any preview file or contacting any destination!
    const addedLinesByFile = new Map();
    let curDiffFile = null;
    for (const line of diffText.split(/\r?\n/)) {
      if (line.startsWith('+++ ')) {
        curDiffFile = line.slice(4).trim().replace(/^b\//, '');
        continue;
      }
      if (line.startsWith('--- ')) continue;
      if (curDiffFile && line.startsWith('+')) {
        const list = addedLinesByFile.get(curDiffFile) ?? [];
        list.push(line.slice(1));
        addedLinesByFile.set(curDiffFile, list);
      }
    }
    const changedItems = [];
    for (const b of candRead.rawBuffers) {
      if (!targetRels.has(b.label)) continue;
      if (!Object.prototype.hasOwnProperty.call(baseRead.files, b.label)) {
        changedItems.push(b);
      } else {
        const prefixPath = 'skills/' + slug + '/' + b.label;
        const added = (addedLinesByFile.get(prefixPath) ?? []).join('\n');
        if (added) changedItems.push({ label: b.label, data: Buffer.from(added, 'utf8') });
      }
    }
    const outboundItems = [
      ...changedItems,
      { label: 'patch.diff', data: Buffer.from(diffText, 'utf8') },
      { label: 'proposal-title', data: Buffer.from(finalTitle, 'utf8') },
      { label: 'proposal-body', data: Buffer.from(finalBody, 'utf8') },
    ];
    const firewall = runOutboundFirewall({
      items: outboundItems,
      baseSkill: { name: slug, files: baseRead.files },
      candidateSkill: { name: slug, files: effectiveCandFiles },
      gskillsHome: p.gskills,
      redactionFile: pp.redactionFile,
      safetyNote,
      securityFlag,
      title: finalTitle,
      summary: summary ?? '',
      body: finalBody,
      diffText,
      repro: normalizedRepro,
      checkSecurity: true,
    });

    if (!firewall.ok) {
      if (firewall.blocked_by === 'privacy') {
        const masked = firewall.privacy_findings.map(formatMaskedFinding);
        const fixLine = firewall.redaction_file_error
          ? 'Fix $GSKILLS_HOME/private/redaction-terms.txt permissions (chmod 0600) and ensure it is a regular non-symlink file, then retry.'
          : 'Remove the flagged secrets, private hosts/IPs, URL credentials, personal paths, or denylisted terms, then re-run ' + homeCommand(p, env, 'propose ' + slug);
        throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Outbound firewall blocked proposal for "' + slug + '" (' + firewall.privacy_findings.length + ' privacy finding' + (firewall.privacy_findings.length === 1 ? '' : 's') + '). Nothing was written or sent.', {
          fix: fixLine,
          context: {
            skill: slug,
            findings: firewall.privacy_findings,
            summary: masked.slice(0, 10),
            ...(firewall.redaction_file_error ? { redaction_file_error: firewall.redaction_file_error } : {}),
          },
        });
      }
      if (firewall.blocked_by === 'security_redirect') {
        throw new GskillsError('GSKILLS_PROPOSE_SECURITY_REDIRECT', 'Security vulnerability or advisory reports cannot be filed via public gskills propose.', {
          fix: 'Follow private disclosure instructions in ' + SECURITY_DOC_URL,
          context: {
            skill: slug,
            rule: firewall.security_redirect.rule,
            security_doc_url: SECURITY_DOC_URL,
          },
        });
      }
      throw new GskillsError('GSKILLS_PROPOSE_SAFETY_BLOCKED', 'Layer-1 safety-diff audit blocked proposal for "' + slug + '" (' + firewall.safety_findings.length + ' finding' + (firewall.safety_findings.length === 1 ? '' : 's') + '). Nothing was written or sent.', {
        fix: 'Address the safety findings before proposing (for additive helper network/exec calls only, explain the reason with --safety-note "<rationale>").',
        context: {
          skill: slug,
          findings: firewall.safety_findings,
        },
      });
    }

    // Pre-write validations so side:'none' refusals write zero files on disk.
    if (effectiveVia === 'private-drop') {
      const preDropRoot = resolvePrivateDropDir(p, env, privateDropDir);
      if (!preDropRoot) {
        throw new GskillsError('GSKILLS_PROPOSE_PRIVATE_DROP_UNCONFIGURED', 'No private first-party drop directory is configured for --via private-drop.', {
          fix: 'Pass --private-drop-dir <dir>, set GSKILLS_PRIVATE_DROP_DIR, or set private_drop_dir in ' + pp.configFile,
          context: { skill: slug },
        });
      }
      const preLst = fs.lstatSync(preDropRoot, { throwIfNoEntry: false });
      if (preLst && (preLst.isSymbolicLink() || !preLst.isDirectory())) {
        throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Configured private drop directory must be a real non-symlink directory.', {
          context: { skill: slug, reason: 'private_drop_symlink' },
        });
      }
    }
    if (submit && effectiveVia === 'gh' && !detectHarness(env) && terminal?.isTTY && confirm !== null && confirm !== undefined && String(confirm).trim() !== consentToken) {
      throw new GskillsError('GSKILLS_PROPOSE_CONSENT_MISMATCH', 'Provided --confirm token does not match the exact final outbound bytes for ' + destination + '.', {
        fix: 'Run ' + homeCommand(p, env, 'propose ' + slug) + ' to review fresh bytes and get the current consent token.',
        context: { skill: slug, expected_consent_token: consentToken },
      });
    }

    // 6. Write scrubbed local bundle atomically under $GSKILLS_HOME/proposals/<bundle-id>/.
    const nowIso = new Date(now()).toISOString();
    bundleId = slug + '-' + contentDigest.slice(0, 12);
    bundleDir = path.join(pp.proposals, bundleId);
    proposalMdPath = path.join(bundleDir, 'proposal.md');
    proposalBodyPath = path.join(bundleDir, 'proposal-body.md');
    patchDiffPath = path.join(bundleDir, 'patch.diff');
    bundleJsonPath = path.join(bundleDir, 'bundle.json');
    for (const target of [pp.proposals, bundleDir, proposalMdPath, proposalBodyPath, patchDiffPath, bundleJsonPath]) {
      const lst = fs.lstatSync(target, { throwIfNoEntry: false });
      const directory = target === pp.proposals || target === bundleDir;
      if (lst && (lst.isSymbolicLink() || !(directory ? lst.isDirectory() : lst.isFile()))) {
        throw new GskillsError('GSKILLS_USAGE', 'Refused to write a proposal bundle through a symlink or unexpected file type.', {
          fix: 'Remove the symlink or unexpected entry at ' + target + ' before proposing.',
          context: { skill: slug, target: path.basename(target) },
        });
      }
    }
    let createdAt = nowIso;
    const prevBundle = readJsonStrict(bundleJsonPath);
    if (
      prevBundle &&
      prevBundle.bundle_id === bundleId &&
      prevBundle.content_digest === contentDigest &&
      typeof prevBundle.created_at === 'string' &&
      Number.isFinite(Date.parse(prevBundle.created_at)) &&
      Date.parse(prevBundle.created_at) <= Date.parse(nowIso)
    ) {
      createdAt = prevBundle.created_at;
    }

    const effectiveHashMap = new Map(Object.entries(baseIndex.hashes));
    for (const rel of targetRels) {
      if (Object.hasOwn(candRead.hashes, rel)) {
        effectiveHashMap.set(rel, candRead.hashes[rel]);
      } else {
        effectiveHashMap.delete(rel);
      }
    }
    const candidateDigest = treeDigest(Object.fromEntries(effectiveHashMap));

    bundle = {
      schema_version: PROPOSE_BUNDLE_SCHEMA,
      bundle_id: bundleId,
      skill: slug,
      created_at: createdAt,
      source_kind: candLoc.kind,
      base_release: baseCheck.manifest.tag ?? baseCheck.manifest.version ?? null,
      base_commit: baseCheck.manifest.commit ?? null,
      base_digest: baseCheck.digest,
      candidate_digest: candidateDigest,
      destination,
      repo: activeRepo,
      title: finalTitle,
      content_digest: contentDigest,
      proposal_digest: contentDigest,
      consent_token: tok,
      body_sha256: sha256(finalBody),
      diff_sha256: sha256(diffText),
      diff_bytes: diffBytes,
      files_changed: filesChanged,
      repro: normalizedRepro,
      safety_noted: firewall.safety_noted,
      status: 'draft',
      issue_url: null,
      issue_number: null,
      drop_path: null,
      ...(repairResult ? { base_repaired: repairResult } : {}),
    };

    fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(bundleDir, 0o700); } catch {}
    writeFileAtomic(proposalMdPath, '# ' + finalTitle + '\n\n' + finalBody, 0o600);
    writeFileAtomic(proposalBodyPath, finalBody, 0o600);
    writeFileAtomic(patchDiffPath, diffText, 0o600);
    writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);
  }

  // 7. Route A: --via issue-url (zero-network browser handoff, allowed headless/agent).
  if (effectiveVia === 'issue-url') {
    const urlInfo = buildIssueUrl({ repo: activeRepo, title: finalTitle, finalBody });
    writeFileAtomic(proposalBodyPath, finalBody, 0o600);
    bundle.status = 'url_prepared';
    bundle.issue_url_prepared = urlInfo.url;
    bundle.paste_fallback = urlInfo.paste_fallback;
    writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);
    return {
      ok: true,
      status: 'url_prepared',
      bundle_id: bundleId,
      bundle_dir: bundleDir,
      proposal_path: proposalMdPath,
      body_path: proposalBodyPath,
      patch_path: patchDiffPath,
      destination,
      title: finalTitle,
      body: finalBody,
      content_digest: contentDigest,
      consent_token: tok,
      ...urlInfo,
      bundle,
    };
  }

  // 8. Route B: --via private-drop (configured private first-party drop, zero public exposure).
  if (effectiveVia === 'private-drop') {
    const dropRoot = resolvePrivateDropDir(p, env, privateDropDir);
    if (!dropRoot) {
      throw new GskillsError('GSKILLS_PROPOSE_PRIVATE_DROP_UNCONFIGURED', 'No private first-party drop directory is configured for --via private-drop.', {
        fix: 'Pass --private-drop-dir <dir>, set GSKILLS_PRIVATE_DROP_DIR, or set private_drop_dir in ' + pp.configFile,
        context: { skill: slug, bundle_id: bundleId },
      });
    }
    const dropRootLst = fs.lstatSync(dropRoot, { throwIfNoEntry: false });
    if (dropRootLst && (dropRootLst.isSymbolicLink() || !dropRootLst.isDirectory())) {
      throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Configured private drop directory must be a real non-symlink directory.', {
        context: { skill: slug, reason: 'private_drop_symlink' },
      });
    }
    const dropManifest = { ...bundle, status: 'dropped_private', destination: 'private-drop' };
    delete dropManifest.drop_path;
    delete dropManifest.bundle_dir;
    if (dropManifest.base_repaired && typeof dropManifest.base_repaired === 'object') {
      const cleanRep = { ...dropManifest.base_repaired };
      delete cleanRep.baseDir;
      dropManifest.base_repaired = cleanRep;
    }
    const dropProposalText = '# ' + finalTitle + '\n\n' + finalBody;
    const dropManifestText = JSON.stringify(dropManifest, null, 2) + '\n';
    const dropFw = runOutboundFirewall({
      items: [
        { label: 'proposal.md', data: Buffer.from(dropProposalText, 'utf8') },
        { label: 'patch.diff', data: Buffer.from(diffText, 'utf8') },
        { label: 'bundle.json', data: Buffer.from(dropManifestText, 'utf8') },
      ],
      gskillsHome: p.gskills,
      redactionFile: pp.redactionFile,
      checkSecurity: false,
    });
    if (!dropFw.ok) {
      throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Outbound firewall blocked serialized private-drop files for "' + slug + '". Nothing was written to the drop directory.', {
        context: { skill: slug, findings: dropFw.privacy_findings },
      });
    }

    fs.mkdirSync(dropRoot, { recursive: true, mode: 0o700 });
    const dropDir = path.join(dropRoot, bundleId);
    const dropLst = fs.lstatSync(dropDir, { throwIfNoEntry: false });
    if (dropLst && dropLst.isSymbolicLink()) {
      throw new GskillsError('GSKILLS_PROPOSE_PRIVACY_BLOCKED', 'Target private drop bundle path is a symbolic link.', {
        context: { skill: slug, reason: 'private_drop_target_symlink' },
      });
    }
    fs.mkdirSync(dropDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dropDir, 0o700); } catch {}
    bundle.status = 'dropped_private';
    bundle.drop_path = dropDir;
    writeFileAtomic(path.join(dropDir, 'proposal.md'), dropProposalText, 0o600);
    writeFileAtomic(path.join(dropDir, 'patch.diff'), diffText, 0o600);
    writeFileAtomic(path.join(dropDir, 'bundle.json'), dropManifestText, 0o600);
    writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);
    return {
      ok: true,
      status: 'dropped_private',
      bundle_id: bundleId,
      bundle_dir: bundleDir,
      drop_path: dropDir,
      proposal_path: proposalMdPath,
      patch_path: patchDiffPath,
      destination: 'private-drop',
      title: finalTitle,
      body: finalBody,
      content_digest: contentDigest,
      consent_token: tok,
      bundle,
    };
  }

  // 9. Draft-only mode (default when neither --submit nor --via was passed).
  if (!submit) {
    return {
      ok: true,
      status: 'draft',
      bundle_id: bundleId,
      bundle_dir: bundleDir,
      proposal_path: proposalMdPath,
      patch_path: patchDiffPath,
      destination,
      title: finalTitle,
      body: finalBody,
      content_digest: contentDigest,
      consent_token: tok,
      submit_command: homeCommand(p, env, 'propose --bundle ' + bundleId + ' --submit --confirm ' + consentToken),
      issue_url_command: homeCommand(p, env, 'propose --bundle ' + bundleId + ' --via issue-url'),
      bundle,
    };
  }

  // 10. Public GitHub Issue submission (--submit --via gh):
  //     NEVER prompts or submits inside an agent harness or non-TTY!
  const agent = detectHarness(env);
  if (agent || !terminal?.isTTY) {
    const humanCmd = homeCommand(p, env, 'propose --bundle ' + bundleId + ' --submit --confirm ' + consentToken);
    const urlCmd = homeCommand(p, env, 'propose --bundle ' + bundleId + ' --via issue-url');
    throw new GskillsError(
      'GSKILLS_MINE_NEEDS_PERSON',
      'Public submission to ' + destination + ' requires a person in a real terminal' + (agent ? ' (refused inside ' + agent.harness + ')' : ' (stdin is not a TTY)') + '. Nothing was sent; scrubbed bundle is saved at ' + proposalMdPath + '.',
      {
        fix: humanCmd + '   (run by a person in a terminal), or prepare a zero-network browser link with: ' + urlCmd,
        context: {
          skill: slug,
          bundle_id: bundleId,
          proposal_path: proposalMdPath,
          content_digest: contentDigest,
          consent_token: tok,
          destination,
          issue_url_command: urlCmd,
        },
      },
    );
  }

  // Re-verify exact-byte consent token right before sending.
  const recomputedToken = computeConsentToken(destination, finalTitle, finalBody);
  const rtok = recomputedToken;
  if (confirm !== null && confirm !== undefined && String(confirm).trim() !== recomputedToken) {
    throw new GskillsError('GSKILLS_PROPOSE_CONSENT_MISMATCH', 'Provided --confirm token does not match the exact final outbound bytes for ' + destination + '.', {
      fix: 'Review ' + proposalMdPath + ' and re-run: ' + homeCommand(p, env, 'propose --bundle ' + bundleId + ' --submit --confirm ' + recomputedToken),
      context: { skill: slug, bundle_id: bundleId, expected_consent_token: recomputedToken },
    });
  }

  // Display exact final destination, title, and body bytes on EVERY approval path!
  log('=== Exact outbound proposal ===');
  log('Destination:   ' + destination);
  log('Content SHA:   ' + contentDigest);
  log('Consent token: ' + recomputedToken);
  log('Title:         ' + finalTitle);
  log('--- Body ---');
  log(finalBody);
  log('=== End outbound proposal ===');

  if (!confirm) {
    const answer = String(await terminal.ask('Submit these exact bytes publicly to ' + destination + '? Type "yes" to confirm: ')).trim().toLowerCase();
    if (answer !== 'yes') {
      throw new GskillsError('GSKILLS_PROPOSE_DECLINED', 'Submission declined. Nothing was sent; local bundle stays at ' + bundleDir + '.', {
        context: { skill: slug, bundle_id: bundleId, proposal_path: proposalMdPath },
      });
    }
  }

  // Verify gh CLI and login before creating pending lock/intent.
  const auth = getGhLogin(ghRunner, env);
  if (!auth.ok) {
    throw new GskillsError('GSKILLS_PROPOSE_UNAUTH', 'GitHub CLI authentication is required for --via gh: ' + scrub(auth.error), {
      fix: 'Run "gh auth login", or use zero-network handoff: ' + homeCommand(p, env, 'propose ' + slug + ' --via issue-url'),
      context: { skill: slug, bundle_id: bundleId, gh_missing: Boolean(auth.missing) },
    });
  }

  // Serialize local send attempts per content_digest.
  const lock = acquireDigestLock(pp.locks, contentDigest);
  let tmpBodyFile = null;
  try {
    fs.mkdirSync(pp.pending, { recursive: true, mode: 0o700 });
    const pendingPath = path.join(pp.pending, contentDigest + '.json');
    const priorPending = readJsonStrict(pendingPath);

    if (priorPending?.state === 'submitted' && priorPending.issue_url) {
      bundle.status = 'submitted';
      bundle.issue_url = priorPending.issue_url;
      bundle.issue_number = priorPending.issue_number ?? null;
      writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);
      return {
        ok: true,
        status: 'submitted',
        deduped: true,
        bundle_id: bundleId,
        bundle_dir: bundleDir,
        proposal_path: proposalMdPath,
        issue_url: priorPending.issue_url,
        issue_number: priorPending.issue_number ?? null,
        content_digest: contentDigest,
        consent_token: rtok,
        bundle,
      };
    }

    // If an unresolved pending/unknown record exists from a prior account,
    // reconcile under the ORIGINAL creator BEFORE overwriting pendingPath so
    // an account switch never discards the original creator or duplicates the issue.
    if (priorPending && (priorPending.state === 'pending' || priorPending.state === 'unknown') && priorPending.creator && priorPending.creator !== auth.login) {
      const priorRepo = priorPending.repo || activeRepo;
      const priorCheck = lookupIssueByDigest({
        repo: priorRepo,
        login: priorPending.creator,
        since: priorPending.created_at,
        contentDigest,
        ghRunner,
        env,
      });
      if (priorCheck.ok && priorCheck.found && priorCheck.issue?.url) {
        const reconciled = {
          ...priorPending,
          state: 'submitted',
          issue_url: priorCheck.issue.url,
          issue_number: priorCheck.issue.number,
          updated_at: new Date(now()).toISOString(),
        };
        writeFileAtomic(pendingPath, JSON.stringify(reconciled, null, 2) + '\n', 0o600);
        bundle.status = 'submitted';
        bundle.issue_url = priorCheck.issue.url;
        bundle.issue_number = priorCheck.issue.number;
        writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);
        return {
          ok: true,
          status: 'submitted',
          deduped: true,
          bundle_id: bundleId,
          bundle_dir: bundleDir,
          proposal_path: proposalMdPath,
          issue_url: priorCheck.issue.url,
          issue_number: priorCheck.issue.number,
          content_digest: contentDigest,
          consent_token: rtok,
          bundle,
        };
      }
      if (!priorCheck.ok || !priorCheck.conclusive) {
        // Preserve priorPending.creator untouched so later status check can reconcile it.
        throw new GskillsError('GSKILLS_PROPOSE_SUBMIT_UNKNOWN', 'Prior unresolved attempt under account "' + priorPending.creator + '" could not be reconciled: ' + scrub(priorCheck.error ?? 'lookup inconclusive') + '. Original creator record preserved.', {
          fix: homeCommand(p, env, 'propose status ' + bundleId),
          context: { skill: slug, bundle_id: bundleId, content_digest: contentDigest, original_creator: priorPending.creator },
        });
      }
    }

    const bundleCreatedMs = Date.parse(bundle?.created_at || '');
    const nowFloorMs = Math.floor(now() / 1000) * 1000;
    const earliestSearchIso = Number.isFinite(bundleCreatedMs) && bundleCreatedMs < nowFloorMs
      ? isoSecondFloor(bundleCreatedMs)
      : isoSecondFloor(now());
    const pendingCreatedAt = (priorPending && priorPending.creator === auth.login && priorPending.created_at)
      ? priorPending.created_at
      : earliestSearchIso;
    const pendingRec = {
      schema_version: 1,
      bundle_id: bundleId,
      skill: slug,
      repo: activeRepo,
      creator: auth.login,
      content_digest: contentDigest,
      consent_token: rtok,
      created_at: pendingCreatedAt,
      updated_at: new Date(now()).toISOString(),
      state: 'pending',
      issue_url: null,
      issue_number: null,
    };
    writeFileAtomic(pendingPath, JSON.stringify(pendingRec, null, 2) + '\n', 0o600);

    // Pre-create idempotency query: creator + state=all + since + exact body marker.
    const existing = lookupIssueByDigest({
      repo: activeRepo,
      login: auth.login,
      since: pendingCreatedAt,
      contentDigest,
      ghRunner,
      env,
    });
    if (existing.ok && existing.found && existing.issue?.url) {
      pendingRec.state = 'submitted';
      pendingRec.issue_url = existing.issue.url;
      pendingRec.issue_number = existing.issue.number;
      pendingRec.updated_at = new Date(now()).toISOString();
      writeFileAtomic(pendingPath, JSON.stringify(pendingRec, null, 2) + '\n', 0o600);
      bundle.status = 'submitted';
      bundle.issue_url = existing.issue.url;
      bundle.issue_number = existing.issue.number;
      writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);
      return {
        ok: true,
        status: 'submitted',
        deduped: true,
        bundle_id: bundleId,
        bundle_dir: bundleDir,
        proposal_path: proposalMdPath,
        issue_url: existing.issue.url,
        issue_number: existing.issue.number,
        content_digest: contentDigest,
        consent_token: rtok,
        bundle,
      };
    }
    if (!existing.ok) {
      pendingRec.state = 'unknown';
      pendingRec.last_error = scrub(existing.error);
      pendingRec.updated_at = new Date(now()).toISOString();
      writeFileAtomic(pendingPath, JSON.stringify(pendingRec, null, 2) + '\n', 0o600);
      throw new GskillsError('GSKILLS_PROPOSE_SUBMIT_UNKNOWN', 'Could not verify whether GitHub already has an issue for this proposal digest: ' + scrub(existing.error), {
        fix: homeCommand(p, env, 'propose status ' + bundleId),
        context: { skill: slug, bundle_id: bundleId, content_digest: contentDigest },
      });
    }

    // Create GitHub Issue via gh issue create -- NEVER pass --label client-side!
    tmpBodyFile = path.join(pp.locks, 'body-' + contentDigest.slice(0, 12) + '-' + process.pid + '-' + randomBytes(4).toString('hex') + '.md');
    writeFileAtomic(tmpBodyFile, finalBody, 0o600);
    const created = ghRunner(['issue', 'create', '--repo', activeRepo, '--title', finalTitle, '--body-file', tmpBodyFile], { env: pinGhHostEnv(env) });
    const parsedIssue = created.status === 0 ? parseIssueUrlFromOutput(created.stdout, activeRepo) : null;

    if (created.status !== 0 || !parsedIssue) {
      pendingRec.state = 'unknown';
      pendingRec.last_error = scrub((created.stderr || created.stdout || 'gh issue create exited ' + created.status).trim().slice(0, 400));
      pendingRec.updated_at = new Date(now()).toISOString();
      writeFileAtomic(pendingPath, JSON.stringify(pendingRec, null, 2) + '\n', 0o600);
      bundle.status = 'unknown';
      writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);
      throw new GskillsError('GSKILLS_PROPOSE_SUBMIT_UNKNOWN', 'GitHub issue submission exited with unknown remote state; do not retry blindly.', {
        fix: homeCommand(p, env, 'propose status ' + bundleId),
        context: {
          skill: slug,
          bundle_id: bundleId,
          content_digest: contentDigest,
          gh_exit: created.status,
          detail: pendingRec.last_error,
        },
      });
    }

    pendingRec.state = 'submitted';
    pendingRec.issue_url = parsedIssue.url;
    pendingRec.issue_number = parsedIssue.number;
    pendingRec.updated_at = new Date(now()).toISOString();
    writeFileAtomic(pendingPath, JSON.stringify(pendingRec, null, 2) + '\n', 0o600);
    bundle.status = 'submitted';
    bundle.issue_url = parsedIssue.url;
    bundle.issue_number = parsedIssue.number;
    writeFileAtomic(bundleJsonPath, JSON.stringify(bundle, null, 2) + '\n', 0o600);

    return {
      ok: true,
      status: 'submitted',
      deduped: false,
      bundle_id: bundleId,
      bundle_dir: bundleDir,
      proposal_path: proposalMdPath,
      issue_url: parsedIssue.url,
      issue_number: parsedIssue.number,
      content_digest: contentDigest,
      consent_token: rtok,
      bundle,
    };
  } finally {
    if (tmpBodyFile) {
      try { fs.rmSync(tmpBodyFile, { force: true }); } catch {}
    }
    lock.release();
  }
}

export function proposeStatus(target = null, {
  paths = null,
  env = process.env,
  ghRunner = defaultGhRunner,
  dispositionsFile = null,
  resolveRemote = true,
  now = () => Date.now(),
} = {}) {
  const p = paths ?? gskillsPaths(env);
  const pp = proposePaths(p);
  const scrub = makeScrubber(p.gskills);
  const bundles = listLocalBundles(p);

  const shippedList = matchShippedProposals(p, { dispositionsFile });
  const shippedByBundle = new Map(shippedList.map((s) => [s.bundle_id, s]));

  const filtered = target
    ? bundles.filter((b) =>
        b.bundle.bundle_id === target ||
        b.bundle.content_digest === target ||
        String(b.bundle.content_digest ?? '').startsWith(target),
      )
    : bundles;

  if (target && !filtered.length) {
    throw new GskillsError('GSKILLS_USAGE', 'No proposal bundle found matching "' + String(target) + '".', {
      fix: homeCommand(p, env, 'propose status'),
    });
  }

  const items = [];
  for (const { bundle, bundleFile, dir } of filtered) {
    const digest = bundle.content_digest ?? bundle.proposal_digest;
    const pendingPath = digest ? path.join(pp.pending, digest + '.json') : null;
    const pendingRec = pendingPath ? readJsonStrict(pendingPath) : null;
    let state = pendingRec?.state ?? bundle.status ?? 'draft';
    let issueUrl = pendingRec?.issue_url ?? bundle.issue_url ?? null;
    let issueNumber = pendingRec?.issue_number ?? bundle.issue_number ?? null;
    let remoteCheck = null;

    if (resolveRemote && pendingRec && (state === 'pending' || state === 'unknown')) {
      const login = pendingRec.creator || getGhLogin(ghRunner, env).login;
      const since = pendingRec.created_at;
      const targetRepo = pendingRec.repo || bundle.repo || DEFAULT_PROPOSE_REPO;
      if (!login || !since) {
        remoteCheck = { conclusive: false, found: false, reason: 'missing creator login or created_at timestamp' };
      } else {
        const looked = lookupIssueByDigest({
          repo: targetRepo,
          login,
          since,
          contentDigest: digest,
          ghRunner,
          env,
        });
        if (looked.ok && looked.found && looked.issue?.url) {
          state = 'submitted';
          issueUrl = looked.issue.url;
          issueNumber = looked.issue.number;
          remoteCheck = { conclusive: true, found: true, endpoint: looked.endpoint };
          try {
            const updatedPending = { ...pendingRec, state: 'submitted', issue_url: issueUrl, issue_number: issueNumber, updated_at: new Date(now()).toISOString() };
            writeFileAtomic(pendingPath, JSON.stringify(updatedPending, null, 2) + '\n', 0o600);
            const updatedBundle = { ...bundle, status: 'submitted', issue_url: issueUrl, issue_number: issueNumber };
            writeFileAtomic(bundleFile, JSON.stringify(updatedBundle, null, 2) + '\n', 0o600);
          } catch {}
        } else if (looked.ok && looked.conclusive && !looked.found) {
          remoteCheck = { conclusive: true, found: false, endpoint: looked.endpoint, safe_to_resubmit: true };
        } else {
          state = 'unknown';
          remoteCheck = {
            conclusive: false,
            found: false,
            endpoint: looked.endpoint,
            error: scrub(looked.error ?? 'lookup inconclusive'),
            auto_resend: false,
          };
        }
      }
    }

    const shipped = shippedByBundle.get(bundle.bundle_id) ?? null;
    const btok = bundle.consent_token;
    items.push({
      bundle_id: bundle.bundle_id,
      skill: bundle.skill,
      status: state,
      destination: bundle.destination,
      content_digest: digest,
      consent_token: btok,
      issue_url: issueUrl,
      issue_number: issueNumber,
      drop_path: bundle.drop_path ?? null,
      bundle_dir: dir,
      created_at: bundle.created_at,
      remote_check: remoteCheck,
      shipped,
    });
  }

  return {
    schema_version: 1,
    gskills_home: p.gskills,
    count: items.length,
    shipped_count: shippedList.length,
    proposals: items,
  };
}

const PROPOSE_HELP =
  'Usage:\n' +
  '  gskills propose <slug> [--from installed|workshop|<path>] [--files <a,b>]\n' +
  '  gskills propose --bundle <bundle-id> [--via issue-url|private-drop | --submit --confirm <token>]\n' +
  '    [--title <text>] [--summary <text>] [--repro <text>]\n' +
  '    [--repro-expected <text>] [--repro-actual <text>]\n' +
  '    [--safety-note <rationale>] [--security] [--repair-base]\n' +
  '    [--via gh|issue-url|private-drop] [--private-drop-dir <dir>]\n' +
  '    [--submit [--confirm <consent-token>]] [--repo <owner/repo>] [--json]\n' +
  '  gskills propose status [<bundle-id | content-digest>] [--no-remote] [--json]\n' +
  '  gskills propose list [--json]\n';

export async function proposeCommand(args, { paths, env = process.env, json = false, log = console.log, terminal = { isTTY: false, ask: async () => '' }, ghRunner = defaultGhRunner } = {}) {
  const first = args[0];
  if (!first || first === 'help' || first === '--help' || first === '-h') {
    if (json) log(JSON.stringify({ usage: PROPOSE_HELP }));
    else log(PROPOSE_HELP);
    return 0;
  }

  if (first === 'status' || first === 'list') {
    const rest = args.slice(1);
    let target = null;
    let wantJson = json;
    let resolveRemote = first === 'status';
    let dispositionsFile = null;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--json') wantJson = true;
      else if (a === '--no-remote') resolveRemote = false;
      else if (a === '--dispositions-file') {
        const v = rest[++i];
        if (!v || v.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Missing path for --dispositions-file.');
        dispositionsFile = v;
      } else if (a === '--help' || a === '-h') {
        if (wantJson) log(JSON.stringify({ usage: PROPOSE_HELP }));
        else log(PROPOSE_HELP);
        return 0;
      } else if (a.startsWith('-')) {
        throw new GskillsError('GSKILLS_USAGE', 'Unknown option "' + a + '" for gskills propose ' + first + '.');
      } else if (!target) {
        target = a;
      } else {
        throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra argument "' + a + '" for gskills propose ' + first + '.');
      }
    }
    const res = proposeStatus(target, { paths, env, ghRunner, dispositionsFile, resolveRemote });
    if (wantJson) {
      log(JSON.stringify(res, null, 2));
    } else if (!res.proposals.length) {
      log('No local proposals staged under ' + proposePaths(paths).proposals + '.');
    } else {
      for (const item of res.proposals) {
        const extra = item.issue_url ? ' -> ' + item.issue_url : (item.drop_path ? ' -> ' + item.drop_path : '');
        const shipTag = item.shipped ? ' [SHIPPED in ' + (item.shipped.release_tag ?? item.shipped.released_commit ?? 'release') + ']' : '';
        log('  ' + item.bundle_id + '  [' + item.status + ']  skill=' + item.skill + extra + shipTag);
        if (item.remote_check && !item.remote_check.conclusive) {
          log('    remote lookup inconclusive (state kept unknown; zero auto-resend): ' + (item.remote_check.error ?? item.remote_check.reason));
        }
      }
    }
    return 0;
  }

  let slug = null;
  let bundleId = null;
  let from = 'installed';
  let files = null;
  let filesExplicit = false;
  let title = null;
  let summary = null;
  let reproPrompt = null;
  let reproExpected = null;
  let reproActual = null;
  let reproNotes = null;
  let safetyNote = null;
  let securityFlag = false;
  let submit = false;
  let confirm = null;
  let via = null;
  let privateDropDir = null;
  let repo = DEFAULT_PROPOSE_REPO;
  let repairBase = false;
  let origin = null;
  let lockedSkillsFile = null;
  let wantJson = json;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const nextVal = () => {
      const v = args[++i];
      if (v === undefined || (v.startsWith('-') && v.length > 1)) {
        throw new GskillsError('GSKILLS_USAGE', 'Missing value for ' + a + '.');
      }
      return v;
    };
    if (a === '--json') wantJson = true;
    else if (a === '--submit') submit = true;
    else if (a === '--security') securityFlag = true;
    else if (a === '--repair-base') repairBase = true;
    else if (a === '--bundle') bundleId = nextVal();
    else if (a === '--from') from = nextVal();
    else if (a === '--files') {
      filesExplicit = true;
      files = nextVal().split(',').map((s) => s.trim()).filter(Boolean);
    }
    else if (a === '--title') title = nextVal();
    else if (a === '--summary') summary = nextVal();
    else if (a === '--repro' || a === '--repro-prompt') reproPrompt = nextVal();
    else if (a === '--repro-expected') reproExpected = nextVal();
    else if (a === '--repro-actual') reproActual = nextVal();
    else if (a === '--repro-notes') reproNotes = nextVal();
    else if (a === '--safety-note') safetyNote = nextVal();
    else if (a === '--confirm') confirm = nextVal();
    else if (a === '--via') via = nextVal();
    else if (a === '--private-drop-dir') privateDropDir = nextVal();
    else if (a === '--repo') repo = nextVal();
    else if (a === '--origin') origin = nextVal();
    else if (a === '--locked-skills-file') lockedSkillsFile = nextVal();
    else if (a === '--help' || a === '-h') {
      if (wantJson) log(JSON.stringify({ usage: PROPOSE_HELP }));
      else log(PROPOSE_HELP);
      return 0;
    } else if (a.startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown option "' + a + '" for gskills propose.');
    } else if (!slug) {
      slug = a;
    } else {
      throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra argument "' + a + '" for gskills propose.');
    }
  }

  if (!slug && !bundleId) {
    throw new GskillsError('GSKILLS_USAGE', 'Missing skill slug (or --bundle <id>) for gskills propose.', {
      fix: homeCommand(paths, env, 'propose <slug>'),
    });
  }

  const repro = (reproPrompt || reproExpected || reproActual || reproNotes)
    ? { prompt: reproPrompt, expected: reproExpected, actual: reproActual, notes: reproNotes }
    : null;

  const res = await proposeSkill(slug, {
    paths,
    env,
    from,
    files,
    filesExplicit,
    bundleId,
    title,
    summary,
    repro,
    safetyNote,
    securityFlag,
    submit,
    confirm,
    via,
    privateDropDir,
    repo,
    repairBase,
    origin,
    lockedSkillsFile,
    terminal,
    ghRunner,
    log: wantJson ? (line) => process.stderr.write(line + '\n') : log,
  });

  if (wantJson) {
    log(JSON.stringify(res, null, 2));
  } else if (res.status === 'draft') {
    log('Scrubbed proposal bundle written: ' + res.proposal_path);
    log('Destination:   ' + res.destination);
    log('Content SHA:   ' + res.content_digest);
    log('Consent token: ' + res.consent_token);
    log('');
    log('--- Exact outbound title ---');
    log(res.title);
    log('--- Exact outbound body ---');
    log(res.body);
    log('Next (human in terminal): ' + res.submit_command);
    log('Or zero-network browser handoff: ' + res.issue_url_command);
  } else if (res.status === 'url_prepared') {
    log('Zero-network issue URL prepared (status: url_prepared):');
    log('  URL:      ' + res.url);
    log('  Proposal: ' + res.proposal_path);
    if (res.body_path) log('  Body:     ' + res.body_path);
    if (res.paste_fallback) {
      const pasteHint = res.title_omitted
        ? 'copy the title and body from ' + res.proposal_path + ' (body only: ' + (res.body_path ?? res.proposal_path) + ')'
        : 'paste ' + (res.body_path ?? res.proposal_path) + ' into the issue body';
      log('  Note:     Full pre-filled URL exceeded ' + res.max_url_length + ' chars (' + res.url_length + ' chars); open the URL above and ' + pasteHint + '.');
    }
  } else if (res.status === 'dropped_private') {
    log('Proposal staged to private first-party drop (zero public exposure):');
    log('  Drop path: ' + res.drop_path);
    log('  Content SHA: ' + res.content_digest);
  } else if (res.status === 'submitted') {
    log((res.deduped ? 'Proposal already submitted (deduped by digest): ' : 'Proposal submitted: ') + res.issue_url);
  }
  return 0;
}
