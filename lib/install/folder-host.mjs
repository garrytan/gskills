import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { hashTree, JUNK, sha256, treeDigest } from './util.mjs';

export const FOLDER_HOST_DIGEST_V2 = 2;

/**
 * Resolves symlinks on the nearest existing ancestor of p, then rejoins any
 * non-existent trailing segments so OS-level ancestor symlinks (e.g. macOS
 * /tmp -> /private/tmp) canonicalize consistently even before p exists.
 */
export function realPath(p) {
  const abs = path.resolve(p);
  const rest = [];
  let cur = abs;
  while (true) {
    try {
      const base = fs.realpathSync(cur);
      return rest.length ? path.join(base, ...rest.reverse()) : base;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isSameOrInside(candidateReal, rootReal) {
  return candidateReal === rootReal || candidateReal.startsWith(rootReal + path.sep);
}

/**
 * Walks dir using lstatSync ONLY (never follows symlinks).
 * Records regular files (with sha256 + mode bits), directories, and symlinks
 * (with readlink target, never traversing through them). Ignores OS junk files
 * only when they are regular files (never ignores a symlink named .DS_Store).
 */
export function inspectFolderInventory(dir, { excludeNames = JUNK, maxFiles = Infinity, maxBytes = Infinity } = {}) {
  let rootLst;
  try {
    rootLst = fs.lstatSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { kind: 'missing', entries: null, hasSymlink: false, unreadable: false };
    }
    return { kind: 'unreadable', entries: null, hasSymlink: false, unreadable: true };
  }
  if (rootLst.isSymbolicLink()) {
    let target = '';
    try { target = fs.readlinkSync(dir); } catch {}
    return { kind: 'symlink', entries: null, hasSymlink: true, target, unreadable: false };
  }
  if (!rootLst.isDirectory()) {
    return { kind: 'non_directory', entries: null, hasSymlink: false, unreadable: false };
  }

  const entries = Object.create(null);
  let hasSymlink = false;
  let unreadable = false;
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (cur, relPrefix) => {
    if (unreadable && (fileCount > maxFiles || totalBytes > maxBytes)) return;
    let items;
    try {
      items = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      unreadable = true;
      return;
    }
    for (const item of items) {
      const full = path.join(cur, item.name);
      const rel = relPrefix ? relPrefix + '/' + item.name : item.name;
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        unreadable = true;
        continue;
      }
      if (lst.isSymbolicLink()) {
        hasSymlink = true;
        let target = '';
        try { target = fs.readlinkSync(full); } catch { unreadable = true; }
        entries[rel] = { type: 'symlink', target };
        continue;
      }
      if (lst.isFile()) {
        if (excludeNames && excludeNames.has(item.name)) continue;
        fileCount += 1;
        totalBytes += lst.size;
        if (fileCount > maxFiles || lst.size > maxBytes || totalBytes > maxBytes) {
          unreadable = true;
          return;
        }
        try {
          entries[rel] = {
            type: 'file',
            sha256: sha256(fs.readFileSync(full)),
            mode: lst.mode & 0o777,
          };
        } catch {
          unreadable = true;
        }
        continue;
      }
      if (lst.isDirectory()) {
        entries[rel] = { type: 'dir' };
        walk(full, rel);
        continue;
      }
      unreadable = true;
      entries[rel] = { type: 'other' };
    }
  };

  walk(dir, '');
  return { kind: 'directory', entries, hasSymlink, unreadable };
}

/**
 * Deterministic SHA-256 digest of a typed folder inventory.
 */
export function inventoryDigest(inv) {
  if (!inv || inv.kind !== 'directory' || !inv.entries || inv.unreadable) return null;
  const sorted = Object.keys(inv.entries)
    .sort()
    .map((k) => [k, inv.entries[k]]);
  return sha256(JSON.stringify(sorted));
}

/**
 * Computes the same v2 typed inventory digest from an in-memory rendered file
 * map { [relPosix]: { content: Buffer | string, mode?: number } } so dry-run
 * planning matches live disk inventory digests byte-for-byte.
 */
export function inventoryDigestFromFilesMap(filesMap, { defaultFileMode = 0o644 } = {}) {
  const entries = Object.create(null);
  const dirs = new Set();
  for (const [rawRel, spec] of Object.entries(filesMap)) {
    const rel = rawRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!rel) continue;
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join('/'));
    }
    const buf = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(String(spec.content ?? ''), 'utf8');
    const mode = typeof spec.mode === 'number' ? (spec.mode & 0o777) : defaultFileMode;
    entries[rel] = { type: 'file', sha256: sha256(buf), mode };
  }
  for (const d of dirs) {
    if (!entries[d]) entries[d] = { type: 'dir' };
  }
  return inventoryDigest({ kind: 'directory', entries, hasSymlink: false, unreadable: false });
}

export function folderInventoryDigest(dir) {
  const inv = inspectFolderInventory(dir);
  return {
    ...inv,
    digest: inventoryDigest(inv),
  };
}

/**
 * Verifies a directory against a recorded digest, supporting both v2 typed
 * no-follow inventory digests and legacy v1 OpenClaw hashTree(markLinks:true)
 * digests for backward-compatible in-place migration.
 */
export function matchesRecordedDigest(dir, expectedDigest, { digestVersion = FOLDER_HOST_DIGEST_V2 } = {}) {
  const inv = inspectFolderInventory(dir);
  if (inv.kind !== 'directory' || inv.unreadable) {
    return { ok: false, inv, actual: null };
  }
  if (digestVersion === FOLDER_HOST_DIGEST_V2) {
    const actual = inventoryDigest(inv);
    return {
      ok: Boolean(!inv.hasSymlink && actual && expectedDigest && actual === expectedDigest),
      inv,
      actual,
    };
  }
  // Legacy v1 (OpenClaw standalone records prior to digest_v: 2).
  let legacyActual = null;
  try {
    legacyActual = treeDigest(hashTree(dir, { markLinks: true }));
  } catch {
    return { ok: false, inv, actual: null };
  }
  return {
    ok: Boolean(!inv.hasSymlink && legacyActual && expectedDigest && legacyActual === expectedDigest),
    inv,
    actual: legacyActual,
  };
}

/**
 * Validates and resolves a folder-host target root:
 * - Canonicalizes nearest existing ancestor via realpathSync (OS-level ancestor
 *   symlinks such as /tmp -> /private/tmp are allowed).
 * - Refuses symlinks AT the host root itself (and refuses non-directories).
 * - Refuses overlap (identical, parent, or child) with any forbidden path such
 *   as $GSKILLS_HOME or srcDir.
 * - Enforces creation policy: 'never' | 'if-parent-exists' | 'recursive'.
 */
export function resolveSafeHostRoot(
  rawDir,
  {
    forbidOverlap = [],
    label = 'folder host',
    source = 'default',
    missingCode = 'GSKILLS_USAGE',
    unsafeCode = 'GSKILLS_USAGE',
    missingFix = null,
    unsafeFix = null,
    createMode = 'if-parent-exists',
    dryRun = false,
  } = {},
) {
  if (typeof rawDir !== 'string' || !rawDir.trim() || rawDir.includes('\0')) {
    throw new GskillsError(unsafeCode, 'Invalid ' + label + ' directory path.', {
      side: 'none',
      fix: unsafeFix ?? 'Pass a valid directory path.',
      context: { workflows_dir: String(rawDir ?? ''), source, component: 'root', cause: 'invalid_path' },
    });
  }
  const abs = path.resolve(rawDir.trim());
  const lst = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (lst) {
    if (lst.isSymbolicLink()) {
      throw new GskillsError(unsafeCode, 'Refusing ' + label + ' root because it is a symbolic link: ' + abs, {
        side: 'none',
        fix: unsafeFix ?? 'Point at a real directory, not a symbolic link.',
        context: { workflows_dir: abs, source, component: 'root', cause: 'root_symlink' },
      });
    }
    if (!lst.isDirectory()) {
      throw new GskillsError(unsafeCode, 'Refusing ' + label + ' root because a non-directory exists at ' + abs + '.', {
        side: 'none',
        fix: unsafeFix ?? 'Remove the file at ' + abs + ' or choose another directory.',
        context: { workflows_dir: abs, source, component: 'root', cause: 'root_not_directory' },
      });
    }
  } else {
    // Check immediate parent for symlink before canonicalizing.
    const parent = path.dirname(abs);
    const parentLst = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (parentLst?.isSymbolicLink()) {
      // Allow OS-level symlinks only when parent resolves outside? Wait: if the
      // immediate parent itself is a user-created symlink, check whether it's an
      // OS root symlink (depth 1 like /tmp -> /private/tmp or /var -> /private/var).
      const parentParts = parent.split(path.sep).filter(Boolean);
      if (parentParts.length > 1) {
        throw new GskillsError(unsafeCode, 'Refusing ' + label + ' root under symbolic-link parent directory: ' + parent, {
          side: 'none',
          fix: unsafeFix ?? 'Pass a real directory path with no symlinked parent folder.',
          context: { workflows_dir: abs, source, component: 'parent', cause: 'parent_symlink' },
        });
      }
    } else if (parentLst && !parentLst.isDirectory()) {
      throw new GskillsError(unsafeCode, 'Refusing ' + label + ' root because parent path is not a directory: ' + parent, {
        side: 'none',
        fix: unsafeFix ?? 'Choose a valid directory path.',
        context: { workflows_dir: abs, source, component: 'parent', cause: 'parent_not_directory' },
      });
    }
  }

  const real = realPath(abs);

  for (const item of forbidOverlap) {
    if (!item?.path) continue;
    const fReal = realPath(item.path);
    if (isSameOrInside(real, fReal) || isSameOrInside(fReal, real)) {
      throw new GskillsError(
        unsafeCode,
        'Refusing ' + label + ' directory ' + abs + ' because it overlaps with ' + (item.label ?? item.path) + ' (' + fReal + ').',
        {
          side: 'none',
          fix: unsafeFix ?? 'Choose a workflows directory outside ' + (item.label ?? item.path) + '.',
          context: { workflows_dir: abs, source, component: 'overlap', cause: item.label ?? 'overlap' },
        },
      );
    }
  }

  const existed = Boolean(lst && lst.isDirectory());
  let created = false;
  if (!existed) {
    const parent = path.dirname(abs);
    const parentExists = Boolean(fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory());
    if (createMode === 'never') {
      throw new GskillsError(
        missingCode,
        label + ' directory does not exist: ' + abs + ' (source: ' + source + ').',
        {
          side: 'none',
          fix: missingFix ?? 'Create ' + abs + ' or pass an explicit directory.',
          context: { workflows_dir: abs, source },
        },
      );
    }
    if (createMode === 'if-parent-exists' && !parentExists) {
      throw new GskillsError(
        missingCode,
        label + ' directory ' + abs + ' (source: ' + source + ') does not exist and its parent directory ' + parent + ' is missing.',
        {
          side: 'none',
          fix: missingFix ?? 'Pass an explicit directory or create ' + parent + ' first.',
          context: { workflows_dir: abs, source, parent },
        },
      );
    }
    if (createMode === 'recursive') {
      // Walk downward from nearest existing ancestor verifying no non-directory
      // or non-root symlink blocks creation.
      const missingSegments = [];
      let anc = abs;
      while (!fs.lstatSync(anc, { throwIfNoEntry: false })) {
        missingSegments.push(path.basename(anc));
        const p = path.dirname(anc);
        if (p === anc) break;
        anc = p;
      }
      const ancLst = fs.lstatSync(anc, { throwIfNoEntry: false });
      if (ancLst && !ancLst.isDirectory()) {
        if (ancLst.isSymbolicLink()) {
          const ancParts = anc.split(path.sep).filter(Boolean);
          const ancTarget = fs.statSync(anc, { throwIfNoEntry: false });
          if (ancParts.length > 1 || !ancTarget?.isDirectory()) {
            throw new GskillsError(unsafeCode, 'Refusing to create ' + label + ' directory through symbolic link: ' + anc, {
              side: 'none',
              fix: unsafeFix ?? 'Pass a real directory path without symbolic links.',
              context: { workflows_dir: abs, source, component: 'ancestor', cause: 'ancestor_symlink' },
            });
          }
        } else {
          throw new GskillsError(unsafeCode, 'Refusing to create ' + label + ' directory under non-directory: ' + anc, {
            side: 'none',
            fix: unsafeFix ?? 'Choose a valid directory path.',
            context: { workflows_dir: abs, source, component: 'ancestor', cause: 'ancestor_not_directory' },
          });
        }
      }
    }
    if (!dryRun) {
      fs.mkdirSync(abs, { recursive: true });
      created = true;
    }
  }

  return {
    abs,
    real: existed || created ? fs.realpathSync(abs) : real,
    existed,
    created,
    source,
  };
}

/**
 * Ensures targetPath stays strictly inside rootAbs / rootReal and that NO
 * path segment from rootAbs downward is a symlink.
 */
export function assertSlotContained(
  rootAbs,
  rootReal,
  targetPath,
  {
    label = 'folder host',
    errorCode = 'GSKILLS_USAGE',
    fix = null,
    allowRoot = false,
  } = {},
) {
  const resolvedRoot = path.resolve(rootAbs);
  const abs = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, abs);
  if ((!rel && !allowRoot) || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new GskillsError(errorCode, 'Refusing ' + label + ' path outside root: ' + targetPath, {
      side: 'none',
      fix: fix ?? 'Ensure paths stay within ' + resolvedRoot + '.',
      context: { root: resolvedRoot, target: abs, component: 'containment', cause: 'outside_root' },
    });
  }
  let cur = resolvedRoot;
  if (rel) {
    for (const seg of rel.split(path.sep)) {
      cur = path.join(cur, seg);
      const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (lst && lst.isSymbolicLink()) {
        throw new GskillsError(errorCode, 'Refusing to follow symlink inside ' + label + ': ' + cur, {
          side: 'none',
          fix: fix ?? 'Remove the symlink at ' + cur + ' and retry.',
          context: { root: resolvedRoot, target: cur, component: 'containment', cause: 'symlink_segment' },
        });
      }
    }
  }
  const targetReal = realPath(abs);
  const ok = allowRoot
    ? (targetReal === rootReal || targetReal.startsWith(rootReal + path.sep))
    : (targetReal !== rootReal && targetReal.startsWith(rootReal + path.sep));
  if (!ok) {
    throw new GskillsError(errorCode, 'Refusing ' + label + ' path resolving outside root: ' + targetPath, {
      side: 'none',
      fix: fix ?? 'Ensure no parent symlinks escape ' + resolvedRoot + '.',
      context: { root: resolvedRoot, target: abs, component: 'containment', cause: 'realpath_escape' },
    });
  }
  return { abs, real: targetReal };
}

/**
 * Checks containment without throwing (for read-only inspection / uninstall).
 */
export function isSlotContained(rootAbs, rootReal, targetPath) {
  try {
    assertSlotContained(rootAbs, rootReal, targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a temporary staging folder OUTSIDE hostRoot, in the first of parents
 * that is writable. By default that is hostRoot's own parent (same filesystem,
 * so a rename into place works), then fallbackParent.
 */
export function createExternalStageDir(hostRoot, fallbackParent, prefix = '.gskills-stage-', parents = null) {
  const candidates = parents ?? [path.dirname(path.resolve(hostRoot)), fallbackParent].filter(Boolean);
  let lastErr = null;
  for (const parent of candidates) {
    try {
      fs.mkdirSync(parent, { recursive: true });
      const dir = path.join(path.resolve(parent), prefix + process.pid + '-' + randomBytes(4).toString('hex'));
      fs.mkdirSync(dir, { mode: 0o700 });
      return { dir };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('Unable to create staging directory outside ' + hostRoot);
}

// Every regular file under rootDir, by its path from there.
export function walkFiles(rootDir) {
  const entries = fs.existsSync(rootDir) ? fs.readdirSync(rootDir, { recursive: true, withFileTypes: true }) : [];
  return new Map(entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).map((f) => [path.relative(rootDir, f).split(path.sep).join('/'), f]).sort(([a], [b]) => a.localeCompare(b)));
}

// Every file under dir as the files map the slot writers take, with what a link
// leads to in place of the link. A link back into a folder it is in, or to
// nothing, is left out.
export function filesMapOf(dir) {
  const files = {};
  const walk = (at, rel, inside) => {
    const real = fs.realpathSync(at);
    if (inside.includes(real)) return;
    for (const name of fs.readdirSync(at)) {
      let st = null;
      try { st = fs.statSync(path.join(at, name)); } catch (e) { if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) throw e; }
      if (st?.isDirectory()) walk(path.join(at, name), rel + name + '/', [...inside, real]);
      else if (st?.isFile()) files[rel + name] = { content: fs.readFileSync(path.join(at, name)), mode: st.mode & 0o777 };
    }
  };
  walk(dir, '', []);
  return files;
}

/**
 * Writes a files map { [relPosix]: { content, mode } } into destDir, writing
 * companions first and SKILL.md last so a concurrent host reader never observes
 * SKILL.md before its companions exist.
 */
export function writeFilesMapToDir(destDir, filesMap, { defaultFileMode = 0o644 } = {}) {
  const keys = Object.keys(filesMap).sort((a, b) => {
    if (a === 'SKILL.md' && b !== 'SKILL.md') return 1;
    if (b === 'SKILL.md' && a !== 'SKILL.md') return -1;
    return a.localeCompare(b);
  });
  for (const rel of keys) {
    const spec = filesMap[rel];
    const dest = path.join(destDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const buf = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(String(spec.content ?? ''), 'utf8');
    const mode = typeof spec.mode === 'number' ? (spec.mode & 0o777) : defaultFileMode;
    fs.writeFileSync(dest, buf, { mode });
    // Ensure exact mode bits regardless of umask.
    try { fs.chmodSync(dest, mode); } catch {}
  }
}

/**
 * Writes a slot that is not there yet: the whole tree is built outside rootAbs
 * and renamed in, so a stop never leaves part of it. A folder somebody else
 * made in the meantime is left alone ({ status: 'preexisting_folder' }).
 */
export function claimNewSlot(destDir, filesMap, { rootAbs, rootReal, fallbackStageParent = null, stageParents = null, label = 'folder host', errorCode = 'GSKILLS_USAGE', fix = null } = {}) {
  assertSlotContained(rootAbs, rootReal, destDir, { label, errorCode, fix });
  const digest = inventoryDigestFromFilesMap(filesMap);
  if (!digest) throw new Error('Unable to compute deterministic digest for claimed slot at ' + destDir);
  if (fs.lstatSync(destDir, { throwIfNoEntry: false })) return { status: 'preexisting_folder', digest: null };
  const stage = createExternalStageDir(rootAbs, fallbackStageParent, '.gskills-stage-', stageParents);
  try {
    const next = path.join(stage.dir, 'next');
    writeFilesMapToDir(next, filesMap);
    try {
      fs.renameSync(next, destDir);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      fs.mkdirSync(destDir);
      try { writeFilesMapToDir(destDir, filesMap); } catch (e) { fs.rmSync(destDir, { recursive: true, force: true }); throw e; }
    }
    return { status: 'installed', digest };
  } catch (err) {
    if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(err.code)) return { status: 'preexisting_folder', digest: null };
    throw err;
  } finally {
    fs.rmSync(stage.dir, { recursive: true, force: true });
  }
}

/**
 * Atomic external-staging replacement for an existing managed slot:
 * - Stages the full next tree OUTSIDE hostRoot (never creating tmp folders
 *   inside workflows_dir).
 * - Verifies live digest immediately before swap AND re-verifies backupTree
 *   immediately before discarding it (mid-swap late-edit protection).
 * - Falls back cleanly on EXDEV (cross-filesystem staging).
 */
export function atomicReplaceSlot(
  destDir,
  filesMap,
  {
    rootAbs,
    rootReal,
    fallbackStageParent,
    expectedBeforeDigest = null,
    stageParents = null,
    label = 'folder host',
    errorCode = 'GSKILLS_USAGE',
    fix = null,
    onBeforeSwap = null,
  } = {},
) {
  assertSlotContained(rootAbs, rootReal, destDir, { label, errorCode, fix });
  const stage = createExternalStageDir(rootAbs, fallbackStageParent, '.gskills-stage-', stageParents);
  const nextDir = path.join(stage.dir, 'next');
  const prevDir = path.join(stage.dir, 'prev');
  let keepStage = false;
  try {
    fs.mkdirSync(nextDir, { mode: 0o755 });
    writeFilesMapToDir(nextDir, filesMap);
    const desiredDigest = inventoryDigest(inspectFolderInventory(nextDir));

    const preInv = inspectFolderInventory(destDir);
    if (preInv.kind === 'symlink' || preInv.hasSymlink) {
      return { status: 'symlink_unsafe', digest: null };
    }
    const preDigest = inventoryDigest(preInv);
    if (expectedBeforeDigest && preInv.kind === 'directory' && preDigest !== expectedBeforeDigest && preDigest !== desiredDigest) {
      return { status: 'edited_during_sync', digest: preDigest };
    }

    if (typeof onBeforeSwap === 'function') {
      onBeforeSwap({ destDir, nextDir, prevDir, desiredDigest });
    }

    // Re-check right before swap in case an edit landed between stage build and rename.
    const checkBefore = inspectFolderInventory(destDir);
    if (checkBefore.kind === 'symlink' || checkBefore.hasSymlink) {
      return { status: 'symlink_unsafe', digest: null };
    }
    const beforeSwapDigest = inventoryDigest(checkBefore);
    if (expectedBeforeDigest && checkBefore.kind === 'directory' && beforeSwapDigest !== expectedBeforeDigest && beforeSwapDigest !== desiredDigest) {
      return { status: 'edited_during_sync', digest: beforeSwapDigest };
    }

    let swapped = false;
    let exdev = false;
    if (checkBefore.kind === 'missing') {
      try {
        fs.renameSync(nextDir, destDir);
        swapped = true;
      } catch (err) {
        if (err && err.code === 'EXDEV') exdev = true;
        else throw err;
      }
    } else {
      try {
        fs.renameSync(destDir, prevDir);
      } catch (err) {
        if (err && err.code === 'EXDEV') {
          exdev = true;
        } else {
          throw err;
        }
      }
      if (!exdev) {
        try {
          fs.renameSync(nextDir, destDir);
          swapped = true;
        } catch (err) {
          // Restore prevDir immediately if placing nextDir failed.
          try { fs.renameSync(prevDir, destDir); } catch (back) {
            keepStage = true;
            throw new Error('Could not replace ' + destDir + ' (' + err.message + ') or put it back (' + back.message + '). It is in ' + prevDir + '.');
          }
          if (err && err.code === 'EXDEV') exdev = true;
          else throw err;
        }
      }
    }

    if (swapped && fs.existsSync(prevDir)) {
      // Mid-swap late-edit protection: verify prevDir still matches expectedBeforeDigest
      // before discarding it. If a late edit sneaked in right before rename, restore prevDir!
      const prevInv = inspectFolderInventory(prevDir);
      const prevDigest = inventoryDigest(prevInv);
      if (expectedBeforeDigest && prevDigest !== expectedBeforeDigest && prevDigest !== desiredDigest) {
        try {
          const discarded = path.join(stage.dir, 'discarded-next');
          fs.renameSync(destDir, discarded);
          fs.renameSync(prevDir, destDir);
        } catch (restoreErr) {
          keepStage = true;
          throw new Error('Could not put ' + destDir + ' back (' + restoreErr.message + '). It is in ' + prevDir + '.');
        }
        return { status: 'edited_during_sync', digest: prevDigest };
      }
    }

    if (exdev) {
      // Cross-filesystem fallback: capture pre-copy inventory BEFORE writing so
      // concurrent user files created during the copy are never pruned as stale.
      const preCopyInv = inspectFolderInventory(destDir);
      fs.mkdirSync(destDir, { recursive: true });
      const desiredSet = new Set(Object.keys(filesMap).map((k) => k.replace(/\\/g, '/')));
      writeFilesMapToDir(destDir, filesMap);
      if (preCopyInv.kind === 'directory' && preCopyInv.entries && !preCopyInv.unreadable) {
        const staleFiles = Object.entries(preCopyInv.entries)
          .filter(([rel, meta]) => meta.type === 'file' && !desiredSet.has(rel));
        for (const [rel, meta] of staleFiles) {
          const full = path.join(destDir, ...rel.split('/'));
          const curLst = fs.lstatSync(full, { throwIfNoEntry: false });
          if (!curLst || !curLst.isFile()) continue;
          try {
            if (sha256(fs.readFileSync(full)) === meta.sha256) {
              fs.rmSync(full, { force: true });
            }
          } catch {}
        }
        const dirs = Object.entries(preCopyInv.entries)
          .filter(([, meta]) => meta.type === 'dir')
          .map(([rel]) => rel)
          .sort((a, b) => b.split('/').length - a.split('/').length);
        for (const rel of dirs) {
          try { fs.rmdirSync(path.join(destDir, ...rel.split('/'))); } catch {}
        }
      }
    }

    const postLst = fs.lstatSync(destDir, { throwIfNoEntry: false });
    if (!desiredDigest || !postLst || postLst.isSymbolicLink() || !postLst.isDirectory()) {
      keepStage = true;
      throw new Error('Unable to verify deterministic digest after updating slot at ' + destDir);
    }
    return { status: 'updated', digest: desiredDigest };
  } finally {
    if (!keepStage) {
      try { fs.rmSync(stage.dir, { recursive: true, force: true }); } catch {}
    }
  }
}

/**
 * Removes a managed slot strictly inside rootAbs/rootReal only if it matches
 * its recorded digest and contains no symlinks.
 * When moveEditedTo is supplied (e.g. full uninstall moving edited Grok Bot
 * workflows into keepDir/grok-bot/<slug>), copies edited slots out first and
 * removes the workflow slot only after the copy succeeds.
 */
export function removeManagedSlotIfUnedited(
  destDir,
  {
    rootAbs,
    rootReal,
    expectedDigest = null,
    digestVersion = FOLDER_HOST_DIGEST_V2,
    moveEditedTo = null,
    pruneEmptyParents = false,
  } = {},
) {
  const lst = fs.lstatSync(destDir, { throwIfNoEntry: false });
  if (!lst) return { status: 'already_missing' };
  if (lst.isSymbolicLink() || !isSlotContained(rootAbs, rootReal, destDir)) {
    return { status: 'unsafe_skipped', reason: 'symlink_unsafe' };
  }
  const check = expectedDigest
    ? matchesRecordedDigest(destDir, expectedDigest, { digestVersion })
    : { ok: false, inv: inspectFolderInventory(destDir) };

  if (!check.ok) {
    if (moveEditedTo) {
      try {
        fs.mkdirSync(path.dirname(moveEditedTo), { recursive: true, mode: 0o700 });
        fs.cpSync(destDir, moveEditedTo, { recursive: true, verbatimSymlinks: true });
        fs.rmSync(destDir, { recursive: true, force: true });
        return { status: 'moved_edited', keptAt: moveEditedTo };
      } catch (err) {
        return { status: 'error', error: err };
      }
    }
    return { status: 'kept_edited', hasSymlink: Boolean(check.inv?.hasSymlink) };
  }

  try {
    fs.rmSync(destDir, { recursive: true, force: true });
    if (pruneEmptyParents) {
      const resolvedRoot = path.resolve(rootAbs);
      let parent = path.dirname(path.resolve(destDir));
      while (parent !== resolvedRoot && parent.startsWith(resolvedRoot + path.sep)) {
        try { fs.rmdirSync(parent); } catch { break; }
        parent = path.dirname(parent);
      }
    }
    return { status: 'removed' };
  } catch (err) {
    return { status: 'error', error: err };
  }
}
