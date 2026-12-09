#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BOOK_CLI_CONVERSION_LIMITS, neutralizeExtractedMarkdownBody } from "../core/converters.js";
import {
  EXIT_CODES,
  SkillError,
  emitJson,
  runCli,
  writeFileAtomic,
  writeJsonAtomic,
} from "../skill-cli.mjs";
import {
  BOOK_EXTENSIONS,
  BookPipelineError,
  RESERVED_DIRS,
  RESERVED_ROOT_FILES,
  assertInsideRoot,
  assertNotSourceCollision,
  assertNotTrackedGitWorktree,
  isSymlinkPath,
  realPathOrResolve,
  resolveBookRoot,
  resolveStateRoot,
  storePaths,
} from "./paths.mjs";
import { SLUG_WORD_CHARS, canonicalBookSourceSlug, slugifySegment } from "./slug.mjs";
import { buildGbrainWritePlan, renderAtomMarkdown } from "./verify.mjs";

export const DEFAULT_LEASE_MS = 30 * 60 * 1000;
export const DEFAULT_BREAK_TTL_MS = 30 * 1000;
export const MAX_BOOK_SOURCE_BYTES = BOOK_CLI_CONVERSION_LIMITS.maxInputBytes;
const HASH_CHUNK_BYTES = 64 * 1024;
const VALID_SLUG_SEGMENT_RE = new RegExp("^[" + SLUG_WORD_CHARS + "\\p{Lu}._-]+$", "u");

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function fileStatKey(st) {
  return String(st.dev) + ":" + String(st.ino) + ":" + String(st.size) + ":" + String(st.mtimeMs);
}

export function hashFileBoundedSync(filePath, maxBytes = MAX_BOOK_SOURCE_BYTES) {
  const fd = openSync(filePath, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_SOURCE_TOO_LARGE",
        "Source book file exceeds maxInputBytes (" + st.size + " > " + maxBytes + " bytes): " + filePath,
        {
          exitCode: EXIT_CODES.USAGE,
          fix: "Split the book into smaller volumes (<= 256 MiB per file).",
          detail: { bytes: st.size, max_input_bytes: maxBytes, path: filePath },
        },
      );
    }
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let totalRead = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > maxBytes) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_SOURCE_TOO_LARGE",
          "Source book file grew beyond maxInputBytes (" + totalRead + " > " + maxBytes + " bytes): " + filePath,
          {
            exitCode: EXIT_CODES.USAGE,
            fix: "Split the book into smaller volumes (<= 256 MiB per file).",
            detail: { bytes: totalRead, max_input_bytes: maxBytes, path: filePath },
          },
        );
      }
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return { sha256: hash.digest("hex"), statKey: fileStatKey(st) };
  } finally {
    closeSync(fd);
  }
}

function readJsonSafe(filePath, fallback = null) {
  if (!existsSync(filePath)) return fallback;
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

function shelfPriority(shelf) {
  const low = String(shelf ?? "").toLowerCase();
  if (low === "p1" || low === "priority-1" || low.startsWith("p1-") || low.startsWith("p1_")) return 1;
  if (low === "p2" || low === "priority-2" || low.startsWith("p2-") || low.startsWith("p2_")) return 2;
  if (low === "p3" || low === "priority-3" || low.startsWith("p3-") || low.startsWith("p3_")) return 3;
  return 3;
}

function parseRedirectTarget(redirectFile) {
  const text = readFileSync(redirectFile, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:target|path|redirect)\s*:\s*(.+)$/i);
    if (m) {
      return m[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return null;
}

function scanDirectoryForBooks(dir, shelf, bookRoot, results, seenPaths) {
  if (!existsSync(dir)) return;
  const redirectPath = join(dir, ".redirect.yaml");
  if (existsSync(redirectPath)) {
    const rawTarget = parseRedirectTarget(redirectPath);
    if (rawTarget) {
      const candidate = resolve(dir, rawTarget);
      const safeTarget = assertInsideRoot(candidate, bookRoot, "GSKILLS_BOOKS_REDIRECT_ESCAPED");
      if (existsSync(safeTarget) && statSync(safeTarget).isDirectory() && !seenPaths.has("dir:" + safeTarget)) {
        seenPaths.add("dir:" + safeTarget);
        scanDirectoryForBooks(safeTarget, shelf, bookRoot, results, seenPaths);
      }
    }
  }

  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_UNREADABLE",
      "Unable to read book shelf directory " + dir + ": " + (err?.code || err?.message || "unknown error"),
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Check directory permissions on " + dir + " and retry.",
      },
    );
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (RESERVED_DIRS.has(entry.name)) continue;
      continue;
    }
    if (!entry.isFile()) continue;
    if (RESERVED_ROOT_FILES.has(entry.name)) continue;
    const origExt = extname(entry.name);
    const ext = origExt.toLowerCase();
    if (!BOOK_EXTENSIONS.has(ext)) continue;

    const real = realPathOrResolve(full);
    if (seenPaths.has(real)) continue;
    seenPaths.add(real);

    const cleanShelf = slugifySegment(shelf).replace(/^[.-]+/, "") || "inbox";
    const cleanSlug = slugifySegment(basename(entry.name, origExt)).replace(/^[.-]+/, "") || "untitled";
    results.push({
      shelf: cleanShelf,
      slug: cleanSlug,
      shelf_slug: cleanShelf + "/" + cleanSlug,
      canonical_source_slug: canonicalBookSourceSlug(cleanShelf, cleanSlug),
      priority: shelfPriority(cleanShelf),
      path: full,
      real_path: real,
      format: ext.slice(1),
    });
  }
}

export function scanBooks(bookRoot, { file = null, shelf = "inbox" } = {}) {
  const results = [];
  const seenPaths = new Set();

  if (file) {
    const abs = resolve(file);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new BookPipelineError("GSKILLS_BOOKS_SOURCE_MISSING", "Source book file not found: " + abs, {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Verify the --file path exists.",
      });
    }
    const origExt = extname(abs);
    const ext = origExt.toLowerCase();
    if (!BOOK_EXTENSIONS.has(ext)) {
      throw new BookPipelineError("GSKILLS_BOOKS_UNSUPPORTED_FORMAT", "Unsupported book extension: " + ext, {
        exitCode: EXIT_CODES.USAGE,
        fix: "Use an .epub, .pdf, .md, or .txt file.",
      });
    }
    const cleanShelf = slugifySegment(shelf).replace(/^[.-]+/, "") || "inbox";
    const cleanSlug = slugifySegment(basename(abs, origExt)).replace(/^[.-]+/, "") || "untitled";
    return [
      {
        shelf: cleanShelf,
        slug: cleanSlug,
        shelf_slug: cleanShelf + "/" + cleanSlug,
        canonical_source_slug: canonicalBookSourceSlug(cleanShelf, cleanSlug),
        priority: shelfPriority(cleanShelf),
        path: abs,
        real_path: realPathOrResolve(abs),
        format: ext.slice(1),
      },
    ];
  }

  if (!existsSync(bookRoot)) return [];

  // Check root-level .redirect.yaml if present
  const rootRedirect = join(bookRoot, ".redirect.yaml");
  if (existsSync(rootRedirect)) {
    const rawTarget = parseRedirectTarget(rootRedirect);
    if (rawTarget) {
      assertInsideRoot(resolve(bookRoot, rawTarget), bookRoot, "GSKILLS_BOOKS_REDIRECT_ESCAPED");
    }
  }

  // 1. Scan <book-root>/sources/<shelf>/* (immutable source namespace)
  const sourcesDir = join(bookRoot, "sources");
  if (existsSync(sourcesDir) && statSync(sourcesDir).isDirectory()) {
    scanDirectoryForBooks(sourcesDir, "inbox", bookRoot, results, seenPaths);
    for (const entry of readdirSync(sourcesDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || RESERVED_DIRS.has(entry.name)) continue;
      if (entry.isDirectory()) {
        scanDirectoryForBooks(join(sourcesDir, entry.name), entry.name, bookRoot, results, seenPaths);
      }
    }
  }

  // 2. Scan root-level book files in <book-root> (implicit shelf "inbox")
  scanDirectoryForBooks(bookRoot, "inbox", bookRoot, results, seenPaths);

  // 3. Scan top-level shelf directories directly under <book-root> (excluding reserved dirs & sources/)
  for (const entry of readdirSync(bookRoot, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "sources" || RESERVED_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) {
      scanDirectoryForBooks(join(bookRoot, entry.name), entry.name, bookRoot, results, seenPaths);
    }
  }

  // Fail closed on colliding shelf_slug entries so book identity never drifts with sibling files
  const bySlug = new Map();
  for (const item of results) {
    const arr = bySlug.get(item.shelf_slug) ?? [];
    arr.push(item);
    bySlug.set(item.shelf_slug, arr);
  }
  const collisions = [...bySlug.entries()].filter(([, group]) => group.length > 1);
  if (collisions.length > 0) {
    const [dupSlug, group] = collisions[0];
    const pathsList = group.map((g) => g.path).sort().join(", ");
    throw new BookPipelineError(
      "GSKILLS_BOOKS_SLUG_COLLISION",
      `Multiple source files normalize to the same shelf/slug "${dupSlug}": ${pathsList}`,
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Rename one of the colliding source files so each book has a unique slug, or ingest explicitly with --file <path> --slug <unique-slug>.",
        detail: { shelf_slug: dupSlug, paths: group.map((g) => g.path).sort() },
      },
    );
  }

  results.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.shelf_slug.localeCompare(b.shelf_slug) || a.real_path.localeCompare(b.real_path);
  });

  return results;
}

// Crash-safe bounded .break mutex with expiry recovery on .break itself!
function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

export function withBreakMutex(
  paths,
  fn,
  { breakTtlMs = DEFAULT_BREAK_TTL_MS, waitTimeoutMs = 5000, now = () => Date.now() } = {},
) {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const host = hostname();
  const deadline = now() + waitTimeoutMs;

  while (true) {
    const ts = now();
    const payload = JSON.stringify({
      token,
      pid: process.pid,
      hostname: host,
      created_at: new Date(ts).toISOString(),
      expires_at: new Date(ts + breakTtlMs).toISOString(),
    });
    try {
      const fd = openSync(paths.breakLockFile, "wx", 0o600);
      try {
        writeFileSync(fd, payload, "utf8");
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      // Check if existing .break mutex itself is expired (with dead holder) or corrupt -> recover atomically!
      const inspectBreak = () => {
        let st;
        try {
          st = lstatSync(paths.breakLockFile);
        } catch (e) {
          return e?.code === "ENOENT" ? { stale: false, missing: true } : { stale: false };
        }
        try {
          const existing = JSON.parse(readFileSync(paths.breakLockFile, "utf8"));
          const expMs = Date.parse(existing?.expires_at ?? "");
          if (!Number.isFinite(expMs) || now() > expMs) {
            const sameHost = !existing?.hostname || existing.hostname === host;
            const withinLiveGrace = Number.isFinite(expMs) && now() <= expMs + breakTtlMs * 5;
            if (sameHost && withinLiveGrace && isProcessAlive(existing?.pid)) {
              return { stale: false, alivePastTtl: true };
            }
            return { stale: true, token: existing?.token ?? null, ino: st.ino, dev: st.dev };
          }
          return { stale: false };
        } catch {
          // Corrupt or empty .break file; require mtime past breakTtlMs before reclaiming
          if (now() - st.mtimeMs > breakTtlMs) {
            return { stale: true, token: null, ino: st.ino, dev: st.dev };
          }
          return { stale: false };
        }
      };

      const check = inspectBreak();
      if (check.stale) {
        // Serialize stale reclaim with a short-lived exclusive .reclaim guard so two waiters cannot race and delete a new winner's .break
        const reclaimFile = paths.breakLockFile + ".reclaim";
        let reclaimFd = null;
        try {
          reclaimFd = openSync(reclaimFile, "wx", 0o600);
          closeSync(reclaimFd);
          reclaimFd = -1;
          const recheck = inspectBreak();
          if (
            recheck.stale &&
            recheck.ino === check.ino &&
            recheck.dev === check.dev &&
            recheck.token === check.token
          ) {
            const staleTombstone = paths.breakLockFile + ".stale." + randomUUID();
            try {
              renameSync(paths.breakLockFile, staleTombstone);
              try { unlinkSync(staleTombstone); } catch {}
            } catch {}
          }
        } catch (reErr) {
          if (reErr?.code === "EEXIST") {
            try {
              const rst = lstatSync(reclaimFile);
              if (now() - rst.mtimeMs > breakTtlMs) {
                try { unlinkSync(reclaimFile); } catch {}
              }
            } catch {}
          }
        } finally {
          if (reclaimFd === -1) {
            try { unlinkSync(reclaimFile); } catch {}
          }
        }
        continue;
      }
      if (now() >= deadline) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_MUTEX_TIMEOUT",
          "Timed out waiting for queue lease mutex: " + paths.breakLockFile,
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Retry after the concurrent queue mutation finishes; if no worker is running, remove stale mutex file " + paths.breakLockFile + ".",
          },
        );
      }
      sleepSync(25);
    }
  }

  const assertStillOwned = () => {
    let cur = null;
    try {
      cur = JSON.parse(readFileSync(paths.breakLockFile, "utf8"));
    } catch {}
    if (cur?.token !== token) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_MUTEX_LOST",
        "Queue mutex ownership was lost before committing: " + paths.breakLockFile,
        {
          exitCode: EXIT_CODES.UNAVAILABLE,
          fix: "Retry the queue operation after concurrent workers finish.",
        },
      );
    }
  };

  try {
    return fn({ assertStillOwned });
  } finally {
    try {
      const cur = JSON.parse(readFileSync(paths.breakLockFile, "utf8"));
      if (cur?.token === token) unlinkSync(paths.breakLockFile);
    } catch {}
  }
}

function readLiveLock(paths) {
  let raw;
  try {
    raw = readFileSync(paths.lockFile, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new BookPipelineError(
      "GSKILLS_BOOKS_LOCK_CORRUPT",
      "Unable to read active queue lock file: " + paths.lockFile + " (" + (err?.code || err?.message) + ").",
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Inspect " + paths.lockFile + " and confirm no worker is running before removing it.",
      },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_LOCK_CORRUPT",
      "Queue lock file is corrupt JSON (failing closed to prevent concurrent takeover): " + paths.lockFile,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Inspect " + paths.lockFile + " and confirm no worker is active before removing it.",
      },
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.lease_id !== "string" ||
    !parsed.lease_id ||
    typeof parsed.expires_at !== "string" ||
    !Number.isFinite(Date.parse(parsed.expires_at))
  ) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_LOCK_CORRUPT",
      "Queue lock file is missing required lease_id or valid expires_at field (failing closed): " + paths.lockFile,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Inspect " + paths.lockFile + " and confirm no worker is active before removing it.",
      },
    );
  }
  return parsed;
}

function isLockExpired(lock, nowMs) {
  if (!lock) return true;
  const exp = Date.parse(lock.expires_at ?? "");
  return !Number.isFinite(exp) || nowMs > exp;
}

export function loadDoneLedger(paths) {
  const data = readJsonSafe(paths.doneFile, null);
  if (!data || typeof data !== "object") {
    return { schema_version: 1, store_id: paths.storeId, books: {} };
  }
  return {
    schema_version: 1,
    store_id: paths.storeId,
    books: data.books && typeof data.books === "object" ? data.books : {},
  };
}

export function claimBook({
  root = null,
  file = null,
  shelf = "inbox",
  resumeSlug = null,
  ownerRunId = null,
  leaseMs = DEFAULT_LEASE_MS,
  breakTtlMs = DEFAULT_BREAK_TTL_MS,
  maxInputBytes = MAX_BOOK_SOURCE_BYTES,
  now = () => Date.now(),
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const bookRoot = resolveBookRoot({ root, file, env, cwd });
  const paths = storePaths(bookRoot, env);
  assertNotTrackedGitWorktree(paths.stateDir, env);

  const books = scanBooks(bookRoot, { file, shelf });
  let hashed = null;

  for (let attempt = 0; attempt < 4; attempt++) {
    const step = withBreakMutex(
      paths,
      ({ assertStillOwned }) => {
        const nowMs = now();
        const existing = readLiveLock(paths);
        if (existing && !isLockExpired(existing, nowMs)) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_QUEUE_LOCKED",
            `Book queue is locked by lease ${existing.lease_id} for ${existing.slug} until ${existing.expires_at}.`,
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: `Wait for expiry or confirm the holder stopped, then run: --release --lease ${existing.lease_id} (or --force-release --expected-lease ${existing.lease_id})`,
              detail: {
                lease_id: existing.lease_id,
                slug: existing.slug,
                claimed_at: existing.claimed_at,
                expires_at: existing.expires_at,
                owner_run_id: existing.owner_run_id,
              },
            },
          );
        }

        const done = loadDoneLedger(paths);
        let candidate = null;
        if (resumeSlug) {
          candidate = books.find((b) => b.shelf_slug === resumeSlug || b.slug === resumeSlug) ?? null;
          if (!candidate) {
            throw new BookPipelineError("GSKILLS_BOOKS_NOT_FOUND", "No book matching resume target: " + resumeSlug, {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Check available books with --list.",
            });
          }
        } else {
          candidate = books.find((b) => !done.books[b.shelf_slug]) ?? null;
        }

        if (!candidate) {
          return {
            done: true,
            result: {
              claimed: false,
              reason: "queue_empty",
              store_id: paths.storeId,
              pending_count: 0,
            },
          };
        }

        let leasedSourceSha256 = null;
        if (candidate.path && existsSync(candidate.path)) {
          const st = statSync(candidate.path);
          if (st.isFile()) {
            const curKey = fileStatKey(st);
            if (!hashed || hashed.path !== candidate.path || hashed.statKey !== curKey) {
              return { done: false, hashPath: candidate.path };
            }
            leasedSourceSha256 = hashed.sha256;
          }
        }

        const tookOverExpired = Boolean(existing && isLockExpired(existing, nowMs));
        const lease = {
          lease_id: randomUUID(),
          store_id: paths.storeId,
          slug: candidate.shelf_slug,
          source_path: candidate.path ? realPathOrResolve(candidate.path) : null,
          source_sha256: leasedSourceSha256,
          owner_run_id: ownerRunId || randomUUID(),
          claimed_at: new Date(nowMs).toISOString(),
          heartbeat_at: new Date(nowMs).toISOString(),
          expires_at: new Date(nowMs + leaseMs).toISOString(),
        };
        assertStillOwned();
        writeJsonAtomic(paths.lockFile, lease, { mode: 0o600, force: true });

        return {
          done: true,
          result: {
            claimed: true,
            took_over_expired: tookOverExpired,
            previous_lease_id: tookOverExpired ? existing.lease_id : null,
            lease,
            book: candidate,
            store_id: paths.storeId,
          },
        };
      },
      { breakTtlMs, now },
    );

    if (step.done) return step.result;
    const h = hashFileBoundedSync(step.hashPath, maxInputBytes);
    hashed = h ? { path: step.hashPath, statKey: h.statKey, sha256: h.sha256 } : null;
  }

  throw new BookPipelineError(
    "GSKILLS_BOOKS_SOURCE_CHANGED",
    "Source book file changed repeatedly while computing SHA-256 during claim; retry once file writes settle.",
    { exitCode: EXIT_CODES.UNAVAILABLE, fix: "Retry --claim after file writes complete." },
  );
}

export function heartbeatLease({
  root = null,
  leaseId,
  leaseMs = DEFAULT_LEASE_MS,
  breakTtlMs = DEFAULT_BREAK_TTL_MS,
  now = () => Date.now(),
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  if (!leaseId) {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "--heartbeat requires --lease <lease_id>.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Pass --lease <lease_id>.",
    });
  }
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);

  return withBreakMutex(
    paths,
    () => {
      const nowMs = now();
      const current = readLiveLock(paths);
      if (!current || current.lease_id !== leaseId || isLockExpired(current, nowMs)) {
        const slugHint = current?.slug || "<shelf/slug>";
        throw new BookPipelineError(
          "GSKILLS_BOOKS_LEASE_LOST",
          "Lease " + leaseId + " is no longer active (expired, released, or taken over).",
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Re-claim the book with: --claim --resume " + slugHint,
            detail: { expected_lease: leaseId, current_lease: current?.lease_id ?? null },
          },
        );
      }
      const renewed = {
        ...current,
        heartbeat_at: new Date(nowMs).toISOString(),
        expires_at: new Date(nowMs + leaseMs).toISOString(),
      };
      writeJsonAtomic(paths.lockFile, renewed, { mode: 0o600, force: true });
      return { renewed: true, lease: renewed };
    },
    { breakTtlMs, now },
  );
}

export function releaseLease({
  root = null,
  leaseId,
  force = false,
  expectedLease = null,
  breakTtlMs = DEFAULT_BREAK_TTL_MS,
  now = () => Date.now(),
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const targetLease = force ? expectedLease : leaseId;
  if (!targetLease) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_USAGE",
      force ? "--force-release requires --expected-lease <lease_id>." : "--release requires --lease <lease_id>.",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: force ? "Pass --force-release --expected-lease <lease_id>." : "Pass --release --lease <lease_id>.",
      },
    );
  }
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);

  return withBreakMutex(
    paths,
    () => {
      const nowMs = now();
      const current = readLiveLock(paths);
      if (!current || current.lease_id !== targetLease || (!force && isLockExpired(current, nowMs))) {
        const slugHint = current?.slug || "<shelf/slug>";
        throw new BookPipelineError(
          "GSKILLS_BOOKS_LEASE_LOST",
          "Lease " + targetLease + " does not match active lock (cannot release).",
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Inspect active lease or re-claim with: --claim --resume " + slugHint,
            detail: { expected_lease: targetLease, current_lease: current?.lease_id ?? null },
          },
        );
      }
      try { unlinkSync(paths.lockFile); } catch {}
      return { released: true, forced: force, lease_id: targetLease, slug: current.slug };
    },
    { breakTtlMs, now },
  );
}

function isPublicVisibility(value) {
  return String(value ?? "").trim().toLowerCase() === "public";
}

function isPublicBookEntry(entry) {
  if (!isPublicVisibility(entry?.visibility)) return false;
  const sens = entry?.sensitivity;
  if (sens === undefined || sens === null || String(sens).trim() === "") return true;
  return String(sens).trim().toLowerCase() === "public";
}

function isGeneratedLibraryFile(filePath) {
  if (!existsSync(filePath)) return true;
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) return false;
  const head = readFileSync(filePath, "utf8").slice(0, 4096);
  if (!head.startsWith("---\n") && !head.startsWith("---\r\n")) return false;
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(head);
  if (!fmMatch) return false;
  const fmLines = fmMatch[1].split(/\r?\n/);
  const hasSubtype = fmLines.some((l) => /^subtype:[ \t]*["']?book-library["']?[ \t]*$/.test(l));
  const hasDreamGenerated = fmLines.some((l) => /^dream_generated:[ \t]*true[ \t]*$/.test(l));
  return hasSubtype && hasDreamGenerated;
}

export function renderLibraryMarkdown(entries, { visibility = "public" } = {}) {
  const filtered = [...entries]
    .filter((e) => (visibility === "private" ? !isPublicBookEntry(e) : isPublicBookEntry(e)))
    .sort((a, b) => a.shelf_slug.localeCompare(b.shelf_slug));

  const title = visibility === "private" ? "Private Book Library" : "Book Library";
  const lines = [
    "---",
    "title: " + JSON.stringify(title),
    "type: note",
    "subtype: book-library",
    "visibility: " + visibility,
    "dream_generated: true",
    "extract_atoms: false",
    "---",
    "",
    "# " + title,
    "",
  ];

  if (!filtered.length) {
    lines.push("_No completed books recorded yet._", "");
    return lines.join("\n");
  }

  lines.push("| Shelf / Slug | Title | Atoms | Outcome | Skill | Digest |");
  lines.push("| --- | --- | ---: | --- | --- | --- |");
  for (const e of filtered) {
    const safeTitle = String(e.title || e.shelf_slug).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    const skillCell = e.skill_slug ? e.skill_slug : "-";
    const digestCell = e.digest_slug || e.digest_path || "-";
    lines.push(
      `| ${e.shelf_slug} | ${safeTitle} | ${e.atoms_verified ?? 0} | ${e.outcome || "complete"} | ${skillCell} | ${digestCell} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function buildLibraryCasPayload(entries, { visibility = "public", expectedRevision = null, slug = "library" } = {}) {
  const content = renderLibraryMarkdown(entries, { visibility });
  return {
    operation: "put_page",
    params: {
      slug,
      content,
      ...(expectedRevision !== null ? { expected_revision: expectedRevision } : {}),
    },
    content_sha256: createHash("sha256").update(content, "utf8").digest("hex"),
  };
}

export function writeStoreBookIndex(paths, doneLedger) {
  const entries = Object.values(doneLedger.books ?? {}).sort((a, b) =>
    String(a.shelf_slug).localeCompare(String(b.shelf_slug)),
  );
  const index = {
    schema_version: 1,
    store_id: paths.storeId,
    book_root: paths.bookRoot,
    library_path: paths.libraryFile,
    library_private_path: paths.libraryPrivateFile,
    updated_at: new Date().toISOString(),
    books: entries.map((e) => {
      const vis = e.visibility || "private";
      // Fail closed on legacy done.json entries that lack explicit sensitivity so unverified concepts never surface
      const sens = e.sensitivity || "private";
      return {
        store_id: paths.storeId,
        book_id: e.book_id,
        shelf_slug: e.shelf_slug,
        title: e.title || e.shelf_slug,
        visibility: vis,
        sensitivity: sens,
        atoms_verified: e.atoms_verified ?? 0,
        ...(typeof e.public_atoms_verified === "number" ? { public_atoms_verified: e.public_atoms_verified } : {}),
        outcome: e.outcome || "complete",
        skill_slug: e.skill_slug ?? null,
        digest_slug: e.digest_slug ?? null,
        digest_path: e.digest_path ?? null,
        concepts: Array.isArray(e.concepts) ? [...e.concepts].sort() : [],
      };
    }),
  };
  writeJsonAtomic(paths.indexFile, index, { mode: 0o600, force: true });
  return index;
}

export function readMergedBookIndex(stateRoot) {
  const base = join(stateRoot, "books", "state");
  const stores = [];
  const books = [];
  if (existsSync(base)) {
    for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const idxPath = join(base, entry.name, "book-index.json");
      if (!existsSync(idxPath)) continue;
      try {
        const doc = JSON.parse(readFileSync(idxPath, "utf8"));
        if (doc && Array.isArray(doc.books)) {
          stores.push({
            store_id: doc.store_id || entry.name,
            book_root: doc.book_root || null,
            library_path: doc.library_path || null,
            library_private_path: doc.library_private_path || null,
            book_count: doc.books.length,
          });
          for (const b of doc.books) {
            books.push({
              ...b,
              store_id: doc.store_id || entry.name,
              book_root: doc.book_root || null,
              library_path: doc.library_path || null,
            });
          }
        }
      } catch {}
    }
  }
  return {
    schema_version: 1,
    stores,
    books,
  };
}

export function syncLibraryFiles(paths, doneLedger, sourcePaths = [], env = process.env) {
  assertNotTrackedGitWorktree(paths.bookRoot, env);
  const entries = Object.values(doneLedger.books ?? {});
  const publicEntries = entries.filter((e) => isPublicBookEntry(e));
  const privateEntries = entries.filter((e) => !isPublicBookEntry(e));

  assertNotSourceCollision(paths.libraryFile, sourcePaths);
  if (!isGeneratedLibraryFile(paths.libraryFile)) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_LIBRARY_CONFLICT",
      "Refusing to overwrite existing non-generated library.md: " + paths.libraryFile,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Move or rename your existing library.md before running book queue commands.",
      },
    );
  }
  if (privateEntries.length > 0) {
    assertNotSourceCollision(paths.libraryPrivateFile, sourcePaths);
    if (!isGeneratedLibraryFile(paths.libraryPrivateFile)) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_LIBRARY_CONFLICT",
        "Refusing to overwrite existing non-generated library-private.md: " + paths.libraryPrivateFile,
        {
          exitCode: EXIT_CODES.UNAVAILABLE,
          fix: "Move or rename your existing library-private.md before running book queue commands.",
        },
      );
    }
  }

  const publicMd = renderLibraryMarkdown(publicEntries, { visibility: "public" });
  mkdirSync(paths.bookRoot, { recursive: true });
  writeFileAtomic(paths.libraryFile, publicMd, { mode: 0o644, force: true });

  let privateWritten = false;
  if (privateEntries.length > 0) {
    const privateMd = renderLibraryMarkdown(privateEntries, { visibility: "private" });
    writeFileAtomic(paths.libraryPrivateFile, privateMd, { mode: 0o600, force: true });
    privateWritten = true;
  } else if (existsSync(paths.libraryPrivateFile) && isGeneratedLibraryFile(paths.libraryPrivateFile)) {
    try { unlinkSync(paths.libraryPrivateFile); } catch {}
  }

  return {
    library_path: paths.libraryFile,
    library_private_path: privateWritten ? paths.libraryPrivateFile : null,
    public_count: publicEntries.length,
    private_count: privateEntries.length,
  };
}

export function markDone({
  root = null,
  leaseId,
  fromVerifyPath = null,
  verifyReceipt = null,
  allowEmpty = false,
  reason = null,
  stageReached = "stage3",
  outcome = null,
  skillSlug = null,
  maxInputBytes = MAX_BOOK_SOURCE_BYTES,
  breakTtlMs = DEFAULT_BREAK_TTL_MS,
  now = () => Date.now(),
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  if (!leaseId) {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "--mark-done requires --lease <lease_id>.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Pass --lease <lease_id> from --claim.",
    });
  }
  const receipt = verifyReceipt ?? (fromVerifyPath ? readJsonSafe(resolve(cwd, fromVerifyPath), null) : null);
  if (!receipt || typeof receipt !== "object") {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "--mark-done requires --from-verify <verify-receipt.json>.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Run Stage-3 verify first and pass --from-verify <verify-receipt.json>.",
    });
  }

  if (receipt.mode !== "book") {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_INVALID_RECEIPT",
      "Refusing --mark-done: verification receipt must set mode: 'book' (got " + JSON.stringify(receipt.mode ?? null) + ").",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Generate the verification receipt using Stage-3 book verification (verifyAtoms in book mode).",
      },
    );
  }
  if (typeof receipt.shelf_slug !== "string" || !receipt.shelf_slug.trim()) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_INVALID_RECEIPT",
      "Refusing --mark-done: verification receipt is missing required shelf_slug.",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Pass a Stage-3 verify receipt bound to the leased shelf_slug.",
      },
    );
  }
  if (typeof receipt.original_source_sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(receipt.original_source_sha256)) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_INVALID_RECEIPT",
      "Refusing --mark-done: verification receipt requires a valid 64-hex original_source_sha256.",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Pass a Stage-3 verify receipt produced from a Stage-1 ingest manifest.",
      },
    );
  }
  if (typeof receipt.atoms_verified !== "number" || !Number.isInteger(receipt.atoms_verified) || receipt.atoms_verified < 0) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_INVALID_RECEIPT",
      "Refusing --mark-done: atoms_verified must be a non-negative integer.",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Pass a valid Stage-3 verify receipt.",
      },
    );
  }
  if (typeof receipt.rejection_rate !== "number" || !Number.isFinite(receipt.rejection_rate) || receipt.rejection_rate < 0 || receipt.rejection_rate > 1) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_INVALID_RECEIPT",
      "Refusing --mark-done: rejection_rate must be a finite number in [0, 1].",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Pass a valid Stage-3 verify receipt.",
      },
    );
  }

  const atomsVerified = receipt.atoms_verified;
  const rejectionRate = receipt.rejection_rate;

  if ((atomsVerified === 0 || rejectionRate > 0.5) && !allowEmpty) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_NO_VERIFIED_ATOMS",
      `Refusing --mark-done: atoms_verified=${atomsVerified}, rejection_rate=${rejectionRate}.`,
      {
        exitCode: EXIT_CODES.FINDINGS,
        fix: "Fix Stage-2 extraction / verification failures, or explicitly pass --allow-empty --reason <why>.",
        detail: { atoms_verified: atomsVerified, rejection_rate: rejectionRate },
      },
    );
  }
  if (allowEmpty && (!reason || !String(reason).trim())) {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "--allow-empty requires --reason <why>.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Pass --allow-empty --reason <explanation>.",
    });
  }

  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  assertNotTrackedGitWorktree(paths.stateDir, env);
  assertNotTrackedGitWorktree(paths.bookRoot, env);

  let liveHashed = null;

  for (let attempt = 0; attempt < 4; attempt++) {
    const step = withBreakMutex(
      paths,
      ({ assertStillOwned }) => {
        const nowMs = now();
        const current = readLiveLock(paths);
        if (!current || current.lease_id !== leaseId || isLockExpired(current, nowMs)) {
          const slugHint = current?.slug || receipt.shelf_slug || "<shelf/slug>";
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_LOST",
            "Lease " + leaseId + " is no longer active; refusing --mark-done.",
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Re-claim the book with: --claim --resume " + slugHint,
              detail: { expected_lease: leaseId, current_lease: current?.lease_id ?? null },
            },
          );
        }

        if (receipt.shelf_slug !== current.slug) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_MISMATCH",
            "Verification receipt is for " + receipt.shelf_slug + ", which does not match leased book " + current.slug + ".",
            {
              exitCode: EXIT_CODES.USAGE,
              fix: "Pass the verification receipt for " + current.slug + " or claim " + receipt.shelf_slug + " separately.",
              detail: { leased_slug: current.slug, receipt_slug: receipt.shelf_slug },
            },
          );
        }

        // Bind receipt to the leased book's source SHA-256 (captured at claim time) and Stage-1 manifest if present
        if (current.source_sha256 && current.source_sha256 !== receipt.original_source_sha256) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_MISMATCH",
            "Verification receipt original_source_sha256 does not match the leased book bytes for " + current.slug + ".",
            {
              exitCode: EXIT_CODES.USAGE,
              fix: "Re-ingest and re-verify the current edition of " + current.slug + " before --mark-done.",
              detail: { expected_sha256: current.source_sha256, receipt_sha256: receipt.original_source_sha256 },
            },
          );
        }

        // Re-hash live source bytes on disk to detect mid-lease replacement or deletion
        const scannedBooks = scanBooks(bookRoot);
        const matchedScanned = scannedBooks.find((b) => b.shelf_slug === current.slug);
        const relinks = loadRelinks(paths);
        const relinkRec = relinks[current.slug];
        const relinkPath = typeof relinkRec === "string" ? relinkRec : relinkRec?.path;
        const liveSourcePath =
          (current.source_path && existsSync(current.source_path) ? current.source_path : null) ||
          (matchedScanned?.path && existsSync(matchedScanned.path) ? matchedScanned.path : null) ||
          (relinkPath && existsSync(relinkPath) ? relinkPath : null);
        if (current.source_sha256) {
          if (!liveSourcePath || !existsSync(liveSourcePath)) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_SOURCE_DRIFT",
              "Leased source file for " + current.slug + " is missing on disk; refusing --mark-done.",
              {
                exitCode: EXIT_CODES.UNAVAILABLE,
                fix: "Restore or --relink " + current.slug + " and re-verify before --mark-done.",
                detail: { slug: current.slug, expected_sha256: current.source_sha256 },
              },
            );
          }
          const st = statSync(liveSourcePath);
          if (!st.isFile()) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_SOURCE_DRIFT",
              "Leased source path for " + current.slug + " is not a regular file; refusing --mark-done.",
              {
                exitCode: EXIT_CODES.UNAVAILABLE,
                fix: "Restore or --relink " + current.slug + " to a regular source file and re-verify before --mark-done.",
                detail: { slug: current.slug, path: liveSourcePath },
              },
            );
          }
          const curKey = fileStatKey(st);
          if (!liveHashed || liveHashed.path !== liveSourcePath || liveHashed.statKey !== curKey) {
            return { done: false, hashPath: liveSourcePath };
          }
          if (liveHashed.sha256 !== receipt.original_source_sha256) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_SOURCE_DRIFT",
              "Source file bytes for " + current.slug + " changed mid-lease; refusing --mark-done.",
              {
                exitCode: EXIT_CODES.UNAVAILABLE,
                fix: "Re-ingest and re-verify the updated source for " + current.slug + " before --mark-done.",
                detail: {
                  slug: current.slug,
                  expected_sha256: receipt.original_source_sha256,
                  live_sha256: liveHashed.sha256,
                },
              },
            );
          }
        }
      const [mShelf, mSlug] = current.slug.split("/");
      const receiptAtoms = Array.isArray(receipt.atoms) ? receipt.atoms : [];
      const normalizeSha256Hex = (val) =>
        typeof val === "string" && /^[0-9a-f]{64}$/i.test(val) ? val.toLowerCase() : null;
      let receiptNormalizedSha256 = null;
      if (receipt.normalized_sha256 !== undefined && receipt.normalized_sha256 !== null) {
        receiptNormalizedSha256 = normalizeSha256Hex(receipt.normalized_sha256);
        if (!receiptNormalizedSha256) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_MISMATCH",
            "Verification receipt normalized_sha256 is not a valid 64-hex SHA-256 for " + current.slug + ".",
            {
              exitCode: EXIT_CODES.USAGE,
              fix: "Re-verify against the current Stage-1 ingest manifest before --mark-done.",
              detail: { receipt_normalized_sha256: receipt.normalized_sha256 },
            },
          );
        }
      }
      let manifestNormalizedSha256 = null;
      if (mShelf && mSlug) {
        const manifestPath = join(paths.chunksDir, mShelf, mSlug, "manifest.json");
        const manifest = readJsonSafe(manifestPath, null);
        if (manifest?.original_source_sha256 && manifest.original_source_sha256 !== receipt.original_source_sha256) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_MISMATCH",
            "Verification receipt original_source_sha256 does not match Stage-1 manifest for " + current.slug + ".",
            {
              exitCode: EXIT_CODES.USAGE,
              fix: "Re-verify against the current Stage-1 ingest manifest before --mark-done.",
              detail: { expected_sha256: manifest.original_source_sha256, receipt_sha256: receipt.original_source_sha256 },
            },
          );
        }
        if (manifest?.normalized_sha256 !== undefined && manifest?.normalized_sha256 !== null) {
          manifestNormalizedSha256 = normalizeSha256Hex(manifest.normalized_sha256);
          if (!manifestNormalizedSha256) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_LEASE_MISMATCH",
              "Stage-1 manifest normalized_sha256 is invalid for " + current.slug + ".",
              {
                exitCode: EXIT_CODES.USAGE,
                fix: "Re-ingest the book before --mark-done.",
                detail: { manifest_normalized_sha256: manifest.normalized_sha256 },
              },
            );
          }
          if (receiptNormalizedSha256 && receiptNormalizedSha256 !== manifestNormalizedSha256) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_LEASE_MISMATCH",
              "Verification receipt normalized_sha256 does not match Stage-1 manifest for " + current.slug + ".",
              {
                exitCode: EXIT_CODES.USAGE,
                fix: "Re-verify against the current Stage-1 ingest manifest before --mark-done.",
                detail: {
                  expected_normalized_sha256: manifestNormalizedSha256,
                  receipt_normalized_sha256: receiptNormalizedSha256,
                },
              },
            );
          }
        }
      }
      for (const atom of receiptAtoms) {
        const hasOffset = atom?.source_offset !== undefined && atom?.source_offset !== null;
        const rawAtomNorm = atom?.normalized_sha256;
        let atomNormSha = null;
        if (rawAtomNorm !== undefined && rawAtomNorm !== null) {
          atomNormSha = normalizeSha256Hex(rawAtomNorm);
          if (!atomNormSha) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_LEASE_MISMATCH",
              "Verified atom normalized_sha256 is not a valid 64-hex SHA-256 for " + current.slug + ".",
              {
                exitCode: EXIT_CODES.USAGE,
                fix: "Re-verify atoms against the current Stage-1 ingest manifest before --mark-done.",
                detail: { atom_normalized_sha256: rawAtomNorm, atom_slug: atom?.slug ?? null },
              },
            );
          }
        } else if (hasOffset) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_MISMATCH",
            "Verified atom with source_offset is missing required 64-hex normalized_sha256 for " + current.slug + ".",
            {
              exitCode: EXIT_CODES.USAGE,
              fix: "Pin atom.normalized_sha256 from Stage-3 verification before --mark-done.",
              detail: { atom_slug: atom?.slug ?? null },
            },
          );
        }
        if (atomNormSha && manifestNormalizedSha256 && atomNormSha !== manifestNormalizedSha256) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_MISMATCH",
            "Verified atom normalized_sha256 does not match Stage-1 manifest for " + current.slug + ".",
            {
              exitCode: EXIT_CODES.USAGE,
              fix: "Re-verify atoms against the current Stage-1 ingest manifest before --mark-done.",
              detail: {
                expected_normalized_sha256: manifestNormalizedSha256,
                atom_normalized_sha256: atomNormSha,
                atom_slug: atom?.slug ?? null,
              },
            },
          );
        }
        if (atomNormSha && receiptNormalizedSha256 && atomNormSha !== receiptNormalizedSha256) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LEASE_MISMATCH",
            "Verified atom normalized_sha256 does not match verification receipt for " + current.slug + ".",
            {
              exitCode: EXIT_CODES.USAGE,
              fix: "Re-verify atoms so every atom matches the receipt normalized_sha256 before --mark-done.",
              detail: {
                receipt_normalized_sha256: receiptNormalizedSha256,
                atom_normalized_sha256: atomNormSha,
                atom_slug: atom?.slug ?? null,
              },
            },
          );
        }
      }
      const boundNormalizedSha256 = receiptNormalizedSha256 || manifestNormalizedSha256 || null;
      const shelfSlug = current.slug;
      const done = loadDoneLedger(paths);
      const resolvedOutcome =
        outcome ||
        (skillSlug
          ? "complete"
          : atomsVerified >= 5
            ? "partial_verified"
            : "stage4_not_applicable");

      const entryVis = receipt.visibility || "private";
      const entrySens = receipt.sensitivity || (isPublicVisibility(entryVis) ? "public" : "private");
      const entryPublicAllowed =
        isPublicVisibility(entryVis) && String(entrySens).trim().toLowerCase() === "public";
      const publicReceiptAtoms = entryPublicAllowed
        ? receiptAtoms.filter(
            (a) =>
              isPublicVisibility(a?.visibility) &&
              String(a?.sensitivity ?? "private").trim().toLowerCase() === "public",
          )
        : [];
      const publicAtomsVerified = !entryPublicAllowed
        ? 0
        : receiptAtoms.length > 0
          ? publicReceiptAtoms.length
          : typeof receipt.public_atoms_verified === "number"
            ? receipt.public_atoms_verified
            : undefined;
      const filteredConcepts = entryPublicAllowed
        ? receiptAtoms.length > 0
          ? [...new Set(publicReceiptAtoms.flatMap((a) => (Array.isArray(a?.concepts) ? a.concepts : [])))].sort()
          : publicAtomsVerified === 0
            ? []
            : Array.isArray(receipt.concepts)
              ? [...new Set(receipt.concepts)].sort()
              : []
        : receiptAtoms.length > 0
          ? [...new Set(receiptAtoms.flatMap((a) => (Array.isArray(a?.concepts) ? a.concepts : [])))].sort()
          : Array.isArray(receipt.concepts)
            ? [...new Set(receipt.concepts)].sort()
            : [];

      const proposedEntry = {
        book_id: receipt.original_source_sha256 || receipt.book_id || null,
        ...(boundNormalizedSha256 ? { normalized_sha256: boundNormalizedSha256 } : {}),
        shelf_slug: shelfSlug,
        title: receipt.title || shelfSlug,
        normalizer_version: receipt.normalizer_version || "books-norm-v1",
        completed_at: new Date(nowMs).toISOString(),
        atoms_verified: atomsVerified,
        ...(publicAtomsVerified !== undefined ? { public_atoms_verified: publicAtomsVerified } : {}),
        rejection_rate: rejectionRate,
        stage_reached: stageReached,
        outcome: resolvedOutcome,
        skill_slug: skillSlug ?? receipt.skill_slug ?? null,
        visibility: entryVis,
        sensitivity: entrySens,
        concepts: filteredConcepts,
        digest_slug: receipt.digest_slug ?? (mShelf && mSlug ? canonicalBookSourceSlug(mShelf, mSlug) : null),
        digest_path: receipt.digest_path ?? null,
        atom_paths: [],
        ...(allowEmpty ? { allow_empty_reason: String(reason).trim() } : {}),
      };
      const proposedBooks = { ...done.books, [shelfSlug]: proposedEntry };
      const proposedHasPrivate = Object.values(proposedBooks).some((e) => !isPublicBookEntry(e));

        // Preflight ALL library outputs against the proposed ledger BEFORE mutating done.json or book-index.json
        const scannedSources = scannedBooks.map((b) => b.path);
        assertNotSourceCollision(paths.libraryFile, scannedSources);
        if (!isGeneratedLibraryFile(paths.libraryFile)) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_LIBRARY_CONFLICT",
            "Refusing to overwrite existing non-generated library.md: " + paths.libraryFile,
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Move or rename your existing library.md before running --mark-done.",
            },
          );
        }
        if (proposedHasPrivate) {
          assertNotSourceCollision(paths.libraryPrivateFile, scannedSources);
          if (!isGeneratedLibraryFile(paths.libraryPrivateFile)) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_LIBRARY_CONFLICT",
              "Refusing to overwrite existing non-generated library-private.md: " + paths.libraryPrivateFile,
              {
                exitCode: EXIT_CODES.UNAVAILABLE,
                fix: "Move or rename your existing library-private.md before running --mark-done.",
              },
            );
          }
        }

        // Persist standalone digest & verified atom files when receipt.atoms are supplied
        let filedDigestPath = proposedEntry.digest_path;
        const filedAtomPaths = [];
        if (receiptAtoms.length > 0 && mShelf && mSlug) {
          const canonicalBookRoot = realPathOrResolve(paths.bookRoot);
          const safeAtomsDir = assertInsideRoot(
            paths.atomsDir,
            paths.bookRoot,
            "GSKILLS_BOOKS_PATH_ESCAPED",
          );
          const safeDigestsDir = assertInsideRoot(
            paths.digestsDir,
            paths.bookRoot,
            "GSKILLS_BOOKS_PATH_ESCAPED",
          );
          if (safeAtomsDir === canonicalBookRoot || safeDigestsDir === canonicalBookRoot) {
            throw new BookPipelineError(
              "GSKILLS_BOOKS_PATH_ESCAPED",
              "Refusing to file atoms or digests directly into the book root: atoms/ and digests/ must be dedicated subdirectories.",
              {
                exitCode: EXIT_CODES.UNAVAILABLE,
                fix: "Remove any symlink pointing atoms/ or digests/ at the book root before running --mark-done.",
              },
            );
          }
          const bookAtomDir = assertInsideRoot(
            join(safeAtomsDir, mShelf, mSlug),
            safeAtomsDir,
            "GSKILLS_BOOKS_PATH_ESCAPED",
          );
          const bookDigestDir = assertInsideRoot(
            join(safeDigestsDir, mShelf),
            safeDigestsDir,
            "GSKILLS_BOOKS_PATH_ESCAPED",
          );
          assertInsideRoot(bookAtomDir, paths.bookRoot, "GSKILLS_BOOKS_PATH_ESCAPED");
          assertInsideRoot(bookDigestDir, paths.bookRoot, "GSKILLS_BOOKS_PATH_ESCAPED");

          // Preflight every planned atom and digest path against all source books BEFORE writing anything
          const allSourcePaths = liveSourcePath ? [...scannedSources, liveSourcePath] : scannedSources;
          const plannedAtomWrites = [];
          for (let ai = 0; ai < receiptAtoms.length; ai++) {
            const atom = receiptAtoms[ai];
            const leafRaw = String(atom?.slug || `atom-${ai + 1}`).split("/").pop() || `atom-${ai + 1}`;
            const safeLeaf = slugifySegment(leafRaw) || `atom-${ai + 1}`;
            const atomJsonPath = assertInsideRoot(
              join(bookAtomDir, safeLeaf + ".json"),
              safeAtomsDir,
              "GSKILLS_BOOKS_PATH_ESCAPED",
            );
            const atomMdPath = assertInsideRoot(
              join(bookAtomDir, safeLeaf + ".md"),
              safeAtomsDir,
              "GSKILLS_BOOKS_PATH_ESCAPED",
            );
            assertNotSourceCollision(atomJsonPath, allSourcePaths);
            assertNotSourceCollision(atomMdPath, allSourcePaths);
            const atomPublic =
              isPublicVisibility(atom?.visibility) &&
              String(atom?.sensitivity ?? "private").trim().toLowerCase() === "public";
            plannedAtomWrites.push({ atom, atomJsonPath, atomMdPath, aMode: atomPublic ? 0o644 : 0o600 });
          }
          const digestPath = assertInsideRoot(
            join(bookDigestDir, mSlug + ".md"),
            safeDigestsDir,
            "GSKILLS_BOOKS_PATH_ESCAPED",
          );
          assertNotSourceCollision(digestPath, allSourcePaths);

          mkdirSync(bookAtomDir, { recursive: true, mode: entryPublicAllowed ? 0o755 : 0o700 });
          mkdirSync(bookDigestDir, { recursive: true, mode: entryPublicAllowed ? 0o755 : 0o700 });
          for (const planned of plannedAtomWrites) {
            writeJsonAtomic(planned.atomJsonPath, planned.atom, { mode: planned.aMode, force: true });
            writeFileAtomic(planned.atomMdPath, renderAtomMarkdown(planned.atom), { mode: planned.aMode, force: true });
            filedAtomPaths.push(planned.atomJsonPath);
          }
          const digestPublic = entryPublicAllowed && publicReceiptAtoms.length > 0;
          const digestAtoms = entryPublicAllowed ? publicReceiptAtoms : receiptAtoms;
          const digestLines = [
            "---",
            "title: " + JSON.stringify(proposedEntry.title),
            "type: media",
            "subtype: book-digest",
            "visibility: " + JSON.stringify(digestPublic ? entryVis : "private"),
            "sensitivity: " + JSON.stringify(digestPublic ? entrySens : "private"),
            "dream_generated: true",
            "extract_atoms: false",
            "shelf_slug: " + JSON.stringify(shelfSlug),
            ...(proposedEntry.book_id ? ["original_source_sha256: " + JSON.stringify(proposedEntry.book_id)] : []),
            ...(boundNormalizedSha256 ? ["normalized_sha256: " + JSON.stringify(boundNormalizedSha256)] : []),
            "atoms_verified: " + (digestPublic ? publicReceiptAtoms.length : atomsVerified),
            "---",
            "",
            "# " + proposedEntry.title,
            "",
            ...digestAtoms.map((a) => "- **" + (a.title || a.slug) + "**: " + (a.lesson || a.body || "")),
            "",
          ];
          writeFileAtomic(digestPath, digestLines.join("\n"), {
            mode: digestPublic ? 0o644 : 0o600,
            force: true,
          });
          filedDigestPath = digestPath;
        }
        proposedEntry.digest_path = filedDigestPath;
        proposedEntry.atom_paths = filedAtomPaths;

        done.books[shelfSlug] = proposedEntry;
        assertStillOwned();
        writeJsonAtomic(paths.doneFile, done, { mode: 0o600, force: true });
        const index = writeStoreBookIndex(paths, done);
        const lib = syncLibraryFiles(paths, done, scannedSources, env);

        // Release lease atomically inside the same .break critical section
        try { unlinkSync(paths.lockFile); } catch {}

        return {
          done: true,
          result: {
            done: true,
            entry: done.books[shelfSlug],
            index_path: paths.indexFile,
            digest_path: filedDigestPath,
            atom_paths: filedAtomPaths,
            book_count: index.books.length,
            library: lib,
          },
        };
      },
      { breakTtlMs, now },
    );

    if (step.done) return step.result;
    const h = hashFileBoundedSync(step.hashPath, maxInputBytes);
    liveHashed = h ? { path: step.hashPath, statKey: h.statKey, sha256: h.sha256 } : null;
  }

  throw new BookPipelineError(
    "GSKILLS_BOOKS_SOURCE_CHANGED",
    "Source book file changed repeatedly while verifying SHA-256 during --mark-done; retry once writes settle.",
    { exitCode: EXIT_CODES.UNAVAILABLE, fix: "Re-ingest/verify and retry --mark-done after file writes settle." },
  );
}

export function retryBook({ root = null, shelfSlug, env = process.env, cwd = process.cwd() } = {}) {
  if (!shelfSlug) {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "--retry requires <shelf/slug>.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Pass --retry <shelf/slug>.",
    });
  }
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  assertNotTrackedGitWorktree(paths.stateDir, env);
  assertNotTrackedGitWorktree(paths.bookRoot, env);
  return withBreakMutex(paths, ({ assertStillOwned }) => {
    const done = loadDoneLedger(paths);
    const existed = Object.hasOwn(done.books, shelfSlug);
    const proposedBooks = { ...done.books };
    delete proposedBooks[shelfSlug];
    const proposedHasPrivate = Object.values(proposedBooks).some((e) => !isPublicBookEntry(e));

    // Preflight library ownership and collisions BEFORE mutating done.json or book-index.json
    const scannedSources = scanBooks(bookRoot).map((b) => b.path);
    assertNotSourceCollision(paths.libraryFile, scannedSources);
    if (!isGeneratedLibraryFile(paths.libraryFile)) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_LIBRARY_CONFLICT",
        "Refusing to overwrite existing non-generated library.md: " + paths.libraryFile,
        {
          exitCode: EXIT_CODES.UNAVAILABLE,
          fix: "Move or rename your existing library.md before running --retry.",
        },
      );
    }
    if (proposedHasPrivate) {
      assertNotSourceCollision(paths.libraryPrivateFile, scannedSources);
      if (!isGeneratedLibraryFile(paths.libraryPrivateFile)) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_LIBRARY_CONFLICT",
          "Refusing to overwrite existing non-generated library-private.md: " + paths.libraryPrivateFile,
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Move or rename your existing library-private.md before running --retry.",
          },
        );
      }
    }

    delete done.books[shelfSlug];
    assertStillOwned();
    writeJsonAtomic(paths.doneFile, done, { mode: 0o600, force: true });
    writeStoreBookIndex(paths, done);
    syncLibraryFiles(paths, done, scannedSources, env);
    return { requeued: true, shelf_slug: shelfSlug, was_done: existed };
  });
}

// Run-bound unattended spend/approval transaction
const VALID_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function approvalPath(paths, runId) {
  const raw = String(runId ?? "");
  if (!VALID_RUN_ID_RE.test(raw) || raw === "." || raw === ".." || raw.includes("..")) {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "Invalid --run-id: " + JSON.stringify(raw), {
      exitCode: EXIT_CODES.USAGE,
      fix: "Provide a --run-id matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ without '..'.",
    });
  }
  return assertInsideRoot(join(paths.approvalsDir, raw + ".json"), paths.approvalsDir, "GSKILLS_BOOKS_USAGE");
}

function readApprovalRecord(paths, runId) {
  const fp = approvalPath(paths, runId);
  const rec = readJsonSafe(fp, null);
  if (!rec || typeof rec !== "object" || rec.schema_version !== 1 || rec.run_id !== runId || !rec.binding || typeof rec.binding !== "object") {
    return { fp, rec: null };
  }
  return { fp, rec };
}

export function preflightApproval({
  root = null,
  runId = null,
  originalSourceSha256,
  stage = "stage2",
  maxChunks,
  totalTokens = 0,
  chunkCount = 0,
  gbrainFactsEnabled = null,
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  if (!originalSourceSha256 || !Number.isInteger(maxChunks) || maxChunks < 1) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_USAGE",
      "preflight requires original_source_sha256 and positive integer --max-chunks.",
      { exitCode: EXIT_CODES.USAGE, fix: "Pass --source-sha256 <hex> --max-chunks <n>." },
    );
  }
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  assertNotTrackedGitWorktree(paths.stateDir, env);
  mkdirSync(paths.approvalsDir, { recursive: true, mode: 0o700 });

  const id = runId || "run-" + randomUUID().slice(0, 12);
  const fp = approvalPath(paths, id);
  return withBreakMutex(paths, ({ assertStillOwned }) => {
    if (existsSync(fp)) {
      let existing = null;
      try {
        existing = JSON.parse(readFileSync(fp, "utf8"));
      } catch {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_APPROVAL_CONFLICT",
          "Existing approval record for run_id " + id + " is unreadable; refusing to overwrite.",
          {
            exitCode: EXIT_CODES.USAGE,
            fix: "Create a new approval run with a fresh --run-id.",
          },
        );
      }
      const sameBinding =
        existing?.binding?.run_id === id &&
        existing?.binding?.original_source_sha256 === originalSourceSha256 &&
        existing?.binding?.stage === stage &&
        existing?.binding?.max_chunks === maxChunks;
      if (!sameBinding) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_APPROVAL_CONFLICT",
          "Approval run_id " + id + " already exists with a different binding; refusing to overwrite.",
          {
            exitCode: EXIT_CODES.USAGE,
            fix: "Pass a fresh --run-id (or omit --run-id) for a changed source, stage, or --max-chunks.",
            detail: { existing_binding: existing?.binding ?? null },
          },
        );
      }
    }

    const record = {
      schema_version: 1,
      run_id: id,
      status: "pending",
      binding: {
        run_id: id,
        original_source_sha256: originalSourceSha256,
        stage,
        max_chunks: maxChunks,
      },
      manifest_summary: {
        total_tokens: totalTokens,
        chunk_count: chunkCount,
        gbrain_facts_extraction_enabled: gbrainFactsEnabled,
      },
      created_at: new Date().toISOString(),
      approved_at: null,
      approved_by: null,
    };
    assertStillOwned();
    writeJsonAtomic(fp, record, { mode: 0o600, force: true });
    return { ...record, record_path: fp };
  });
}

export function approveRun({
  root = null,
  runId,
  originalSourceSha256 = null,
  stage = null,
  maxChunks = null,
  by = "user",
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  return withBreakMutex(paths, ({ assertStillOwned }) => {
    const { fp, rec } = readApprovalRecord(paths, runId);
    if (!rec) {
      throw new BookPipelineError("GSKILLS_BOOKS_APPROVAL_NOT_FOUND", "No preflight approval record for run_id: " + runId, {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Run --preflight first.",
      });
    }
    const b = rec.binding;
    const validBinding =
      b &&
      b.run_id === runId &&
      typeof b.original_source_sha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(b.original_source_sha256) &&
      typeof b.stage === "string" &&
      b.stage.trim().length > 0 &&
      Number.isInteger(b.max_chunks) &&
      b.max_chunks >= 1;
    if (!validBinding) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_APPROVAL_MISMATCH",
        "Preflight approval record has an invalid or missing binding for " + runId,
        {
          exitCode: EXIT_CODES.USAGE,
          fix: "Create a fresh --preflight record before approving.",
        },
      );
    }
    if (
      (originalSourceSha256 !== null && originalSourceSha256 !== undefined && b.original_source_sha256 !== originalSourceSha256) ||
      (stage !== null && stage !== undefined && b.stage !== stage) ||
      (maxChunks !== null && maxChunks !== undefined && b.max_chunks !== maxChunks)
    ) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_APPROVAL_MISMATCH",
        "Approval parameters do not match the preflight binding for " + runId,
        {
          exitCode: EXIT_CODES.USAGE,
          fix: "Re-run --preflight with a new --run-id for the updated source/stage/max-chunks before approving.",
          detail: { expected: b },
        },
      );
    }
    const updated = {
      ...rec,
      status: "approved",
      approved_at: new Date().toISOString(),
      approved_by: by,
    };
    assertStillOwned();
    writeJsonAtomic(fp, updated, { mode: 0o600, force: true });
    return updated;
  });
}

export function getApprovalStatus({
  root = null,
  runId,
  originalSourceSha256 = null,
  stage = null,
  maxChunks = null,
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  const { rec } = readApprovalRecord(paths, runId);
  if (!rec) {
    return { run_id: runId, status: "pending", authorized: false, reason: "missing_record" };
  }
  const hasAllBindings =
    typeof originalSourceSha256 === "string" &&
    /^[0-9a-f]{64}$/i.test(originalSourceSha256) &&
    typeof stage === "string" &&
    stage.trim().length > 0 &&
    Number.isInteger(maxChunks) &&
    maxChunks >= 1;
  const drifted =
    (originalSourceSha256 && rec.binding.original_source_sha256 !== originalSourceSha256) ||
    (stage && rec.binding.stage !== stage) ||
    (maxChunks !== null && rec.binding.max_chunks !== maxChunks);
  if (drifted) {
    return {
      ...rec,
      status: "pending",
      authorized: false,
      can_execute: false,
      binding_verified: false,
      reason: "binding_mismatch",
    };
  }
  const fullyAuthorized = rec.status === "approved" && hasAllBindings;
  return {
    ...rec,
    authorized: fullyAuthorized,
    can_execute: fullyAuthorized,
    binding_verified: hasAllBindings,
    ...(!hasAllBindings && rec.status === "approved" ? { reason: "binding_unverified" } : {}),
  };
}

export function resumeApprovedRun(opts = {}) {
  const {
    runId = null,
    originalSourceSha256 = null,
    stage = null,
    maxChunks = null,
  } = opts ?? {};
  const missing = [];
  if (typeof originalSourceSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(originalSourceSha256)) {
    missing.push("originalSourceSha256");
  }
  if (typeof stage !== "string" || stage.trim().length === 0) {
    missing.push("stage");
  }
  if (!Number.isInteger(maxChunks) || maxChunks < 1) {
    missing.push("maxChunks");
  }
  if (missing.length > 0) {
    return {
      run_id: runId,
      status: "pending",
      authorized: false,
      can_execute: false,
      reason: "missing_binding",
      missing,
    };
  }
  const st = getApprovalStatus(opts);
  if (!st.authorized) {
    return {
      ...st,
      status: "pending",
      authorized: false,
      can_execute: false,
    };
  }
  return {
    ...st,
    status: "approved",
    authorized: true,
    can_execute: true,
  };
}

// Hardened --trace & --relink
function loadRelinks(paths) {
  const data = readJsonSafe(paths.relinkFile, null);
  return data && typeof data === "object" ? data : {};
}

export function relinkBook({ root = null, shelfSlug, newPath, env = process.env, cwd = process.cwd() } = {}) {
  if (!shelfSlug || !newPath) {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "--relink requires <shelf/slug> <new-path>.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Pass --relink <shelf/slug> <path-inside-book-root>.",
    });
  }
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  const safePath = assertInsideRoot(resolve(cwd, newPath), bookRoot, "GSKILLS_BOOKS_TRACE_PATH_ESCAPED");
  if (!existsSync(safePath) || !statSync(safePath).isFile()) {
    throw new BookPipelineError("GSKILLS_BOOKS_TRACE_SOURCE_MISSING", "Relink target does not exist: " + safePath, {
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: "Provide an existing source file inside " + bookRoot,
    });
  }

  const [shelf, slug] = shelfSlug.split("/");
  const manifestPath = join(paths.chunksDir, shelf || "inbox", slug || shelfSlug, "manifest.json");
  const manifest = readJsonSafe(manifestPath, null);
  const actualSha = createHash("sha256").update(readFileSync(safePath)).digest("hex");
  if (manifest && manifest.original_source_sha256 && manifest.original_source_sha256 !== actualSha) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
      `Relink target SHA-256 (${actualSha.slice(0, 12)}) does not match recorded original_source_sha256 (${manifest.original_source_sha256.slice(0, 12)}).`,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Point --relink at the exact original file edition, or re-ingest the new edition.",
        detail: { expected_sha256: manifest.original_source_sha256, actual_sha256: actualSha },
      },
    );
  }

  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const relinks = loadRelinks(paths);
  relinks[shelfSlug] = { path: safePath, sha256: actualSha, relinked_at: new Date().toISOString() };
  writeJsonAtomic(paths.relinkFile, relinks, { mode: 0o600, force: true });
  return { relinked: true, shelf_slug: shelfSlug, path: safePath, sha256: actualSha };
}

export function traceAtom({
  root = null,
  atom,
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  if (!atom || typeof atom !== "object") {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "traceAtom requires an atom record with original_source_ref and original_source_sha256.", {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  const relinks = loadRelinks(paths);
  const shelfSlug = atom.shelf_slug || (atom.digest_slug ? String(atom.digest_slug).replace(/^media\/books\//, "") : null);
  const rawSourceRef = (shelfSlug && relinks[shelfSlug]?.path) || atom.original_source_ref;

  if (!rawSourceRef) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_TRACE_SOURCE_MISSING",
      "Atom carries no original_source_ref; degrade to digest: " + (atom.digest_slug || "(none)"),
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: shelfSlug ? `Degrade to digest or run: --relink ${shelfSlug} <path>` : "Degrade to digest.",
        detail: { digest_slug: atom.digest_slug ?? null },
      },
    );
  }

  // Enforce strict realpath containment under configured <book-root> (blocks arbitrary file reads!)
  const safeSource = assertInsideRoot(resolve(cwd, rawSourceRef), bookRoot, "GSKILLS_BOOKS_TRACE_PATH_ESCAPED");
  if (!existsSync(safeSource) || !statSync(safeSource).isFile()) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_TRACE_SOURCE_MISSING",
      "Original source file is missing at " + safeSource + "; degrade to digest " + (atom.digest_slug || "(none)"),
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: shelfSlug ? `Degrade to digest or relink moved file: --relink ${shelfSlug} <new-path>` : "Relink moved file.",
        detail: { source_ref: safeSource, digest_slug: atom.digest_slug ?? null },
      },
    );
  }

  if (typeof atom.original_source_sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(atom.original_source_sha256)) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
      "Atom is missing required 64-hex original_source_sha256; refusing unverified source trace.",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Pass a verified Stage-3 atom record with original_source_sha256.",
      },
    );
  }

  const hashedSrc = hashFileBoundedSync(safeSource);
  const currentSha = hashedSrc?.sha256 ?? "";
  if (currentSha !== atom.original_source_sha256) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
      `Original source file hash changed (${currentSha.slice(0, 12)} !== ${atom.original_source_sha256.slice(0, 12)}); degrade to digest ${atom.digest_slug || "(none)"}.`,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: shelfSlug ? `Restore original file or run: --relink ${shelfSlug} <original-file-path>` : "Restore original file.",
        detail: {
          expected_sha256: atom.original_source_sha256,
          actual_sha256: currentSha,
          digest_slug: atom.digest_slug ?? null,
        },
      },
    );
  }

  // Resolve persisted normalized.txt (0600) with containment + SHA-256 + bounds verification
  let excerpt = null;
  let normalizedVerified = false;
  if (shelfSlug) {
    const parts = String(shelfSlug).split("/").filter(Boolean);
    if (parts.length !== 2 || parts.some((p) => p === "." || p === ".." || !VALID_SLUG_SEGMENT_RE.test(p))) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_TRACE_PATH_ESCAPED",
        "Invalid shelf_slug in atom record: " + JSON.stringify(shelfSlug),
        {
          exitCode: EXIT_CODES.USAGE,
          fix: "Use a clean <shelf>/<slug> identifier without path traversal segments.",
        },
      );
    }
    const [shelf, slug] = parts;
    const normPath = assertInsideRoot(
      join(paths.normalizedDir, shelf, slug, "normalized.txt"),
      paths.normalizedDir,
      "GSKILLS_BOOKS_TRACE_PATH_ESCAPED",
    );
    const manifestPath = assertInsideRoot(
      join(paths.chunksDir, shelf, slug, "manifest.json"),
      paths.chunksDir,
      "GSKILLS_BOOKS_TRACE_PATH_ESCAPED",
    );
    if (existsSync(normPath)) {
      const manifest = readJsonSafe(manifestPath, null);
      if (!manifest || manifest.original_source_sha256 !== atom.original_source_sha256) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
          "Persisted Stage-1 manifest is missing or belongs to a different source edition than atom.original_source_sha256.",
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Re-ingest the exact source edition or degrade to digest.",
            detail: { expected_sha256: atom.original_source_sha256, manifest_sha256: manifest?.original_source_sha256 ?? null },
          },
        );
      }
      if (atom.normalizer_version && manifest.normalizer_version && manifest.normalizer_version !== atom.normalizer_version) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
          `Normalizer version drift (${manifest.normalizer_version} !== ${atom.normalizer_version}).`,
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Re-ingest or degrade to digest.",
          },
        );
      }
      const normText = readFileSync(normPath, "utf8");
      const actualNormSha = createHash("sha256").update(normText, "utf8").digest("hex");
      const manifestNormSha = typeof manifest.normalized_sha256 === "string" && /^[0-9a-f]{64}$/i.test(manifest.normalized_sha256)
        ? manifest.normalized_sha256.toLowerCase()
        : null;
      const atomNormSha = typeof atom.normalized_sha256 === "string" && /^[0-9a-f]{64}$/i.test(atom.normalized_sha256)
        ? atom.normalized_sha256.toLowerCase()
        : null;
      if (!manifestNormSha || actualNormSha !== manifestNormSha) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
          "Persisted normalized.txt SHA-256 is missing or does not match Stage-1 manifest normalized_sha256.",
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Re-ingest the book or degrade to digest.",
            detail: { expected_sha256: manifestNormSha, actual_sha256: actualNormSha },
          },
        );
      }
      if (atom.normalized_sha256 !== undefined && (!atomNormSha || actualNormSha !== atomNormSha)) {
        throw new BookPipelineError(
          "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
          "Atom normalized_sha256 does not match persisted normalized.txt (re-ingestion or OCR drift detected).",
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Re-verify against the current normalized edition or degrade to digest.",
            detail: { expected_sha256: atom.normalized_sha256, actual_sha256: actualNormSha },
          },
        );
      }
      if (Array.isArray(atom.source_offset) && atom.source_offset.length === 2) {
        if (!atomNormSha) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
            "Atom with source_offset is missing required 64-hex normalized_sha256; refusing unpinned excerpt verification.",
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Pin atom.normalized_sha256 from Stage-3 verification or degrade to digest.",
            },
          );
        }
        const [start, end] = atom.source_offset;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > normText.length) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
            `Atom source_offset [${start}, ${end}] is out of bounds for normalized.txt (length ${normText.length}).`,
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Re-ingest or degrade to digest.",
            },
          );
        }
        const sliced = normText.slice(start, end);
        if (typeof atom.book_quote !== "string" || atom.book_quote.trim().length === 0) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
            "Atom with source_offset is missing required book_quote for excerpt comparison.",
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Include the verified book_quote on the atom record or degrade to digest.",
            },
          );
        }
        const quoteMatches =
          sliced === atom.book_quote || neutralizeExtractedMarkdownBody(sliced) === atom.book_quote;
        if (!quoteMatches) {
          throw new BookPipelineError(
            "GSKILLS_BOOKS_TRACE_HASH_MISMATCH",
            "Normalized excerpt at source_offset does not match recorded atom.book_quote.",
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Re-verify the atom against current normalized.txt or degrade to digest.",
              detail: { source_offset: atom.source_offset },
            },
          );
        }
        excerpt = sliced;
        normalizedVerified = true;
      }
    }
  }

  return {
    verified: true,
    source_path: safeSource,
    original_source_sha256: currentSha,
    normalizer_version: atom.normalizer_version || null,
    digest_slug: atom.digest_slug || null,
    page_range: atom.page_range || null,
    chapter: atom.chapter || null,
    source_offset: atom.source_offset || null,
    normalized_verified: normalizedVerified,
    excerpt,
  };
}

export function queryBooks({ root = null, query = "", merged = false, env = process.env, cwd = process.cwd() } = {}) {
  const q = String(query ?? "").trim().toLowerCase();
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  let books;
  let libraryPaths = [];
  if (merged) {
    const m = readMergedBookIndex(resolveStateRoot(env));
    books = m.books;
    libraryPaths = m.stores.map((s) => s.library_path).filter(Boolean);
  } else {
    const bookRoot = resolveBookRoot({ root, env, cwd });
    const paths = storePaths(bookRoot, env);
    const idx = readJsonSafe(paths.indexFile, null);
    books = idx?.books ?? [];
    if (idx?.library_path) libraryPaths = [idx.library_path];
  }

  const scored = books
    .map((b) => {
      const hay = [b.title, b.shelf_slug, b.skill_slug, ...(b.concepts ?? [])]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      let score = 0;
      if (!tokens.length) score = 1;
      else {
        if (b.title && b.title.toLowerCase().includes(q)) score += 5;
        for (const t of tokens) if (hay.includes(t)) score += 1;
      }
      return { book: b, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.book.shelf_slug.localeCompare(b.book.shelf_slug));

  return {
    query: q,
    matches: scored.map((x) => ({ ...x.book, score: x.score })),
    library_paths: libraryPaths,
  };
}

function isInsideManagedDir(candidatePath, managedDir) {
  const check = (cand, dir) => {
    const rel = relative(dir, cand);
    return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
  };
  return (
    check(resolve(candidatePath), resolve(managedDir)) ||
    check(realPathOrResolve(candidatePath), realPathOrResolve(managedDir))
  );
}

export function migrateStoreToGbrain({ root = null, outPath = null, force = false, env = process.env, cwd = process.cwd() } = {}) {
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);
  const done = loadDoneLedger(paths);
  const entries = Object.values(done.books ?? {}).sort((a, b) =>
    String(a.shelf_slug).localeCompare(String(b.shelf_slug)),
  );
  const plans = [];
  const migratedEntries = [];
  const skipped = [];
  for (const entry of entries) {
    const digestPath = entry.digest_path;
    const atomPaths = Array.isArray(entry.atom_paths) ? entry.atom_paths : [];
    const atoms = [];
    const missingAtomPaths = [];
    let pathEscaped = false;
    for (const ap of atomPaths) {
      if (!ap || !existsSync(ap)) {
        missingAtomPaths.push(ap || "<empty>");
        continue;
      }
      try {
        assertInsideRoot(paths.atomsDir, paths.bookRoot, "GSKILLS_BOOKS_PATH_ESCAPED");
        const safeAtomPath = assertInsideRoot(ap, paths.atomsDir, "GSKILLS_BOOKS_PATH_ESCAPED");
        assertInsideRoot(safeAtomPath, paths.bookRoot, "GSKILLS_BOOKS_PATH_ESCAPED");
        const doc = readJsonSafe(safeAtomPath, null);
        if (doc && typeof doc === "object") atoms.push(doc);
        else missingAtomPaths.push(ap);
      } catch (err) {
        skipped.push({
          shelf_slug: entry.shelf_slug,
          reason: err?.code || "invalid_atom_path",
          message: err instanceof Error ? err.message : String(err),
        });
        pathEscaped = true;
        break;
      }
    }
    if (pathEscaped) continue;

    if (!digestPath || !existsSync(digestPath)) {
      skipped.push({
        shelf_slug: entry.shelf_slug,
        reason: "missing_digest",
        missing_digest_path: digestPath || null,
        ...(missingAtomPaths.length ? { missing_atom_paths: missingAtomPaths } : {}),
      });
      continue;
    }

    const expectedAtoms = typeof entry.atoms_verified === "number" ? entry.atoms_verified : atomPaths.length;
    if (missingAtomPaths.length > 0 || (expectedAtoms > 0 && atoms.length < expectedAtoms)) {
      skipped.push({
        shelf_slug: entry.shelf_slug,
        reason: "missing_atoms",
        expected_atoms: expectedAtoms,
        found_atoms: atoms.length,
        missing_atom_paths: missingAtomPaths,
      });
      continue;
    }

    let digestContent = null;
    try {
      assertInsideRoot(paths.digestsDir, paths.bookRoot, "GSKILLS_BOOKS_PATH_ESCAPED");
      const safeDigestPath = assertInsideRoot(digestPath, paths.digestsDir, "GSKILLS_BOOKS_PATH_ESCAPED");
      assertInsideRoot(safeDigestPath, paths.bookRoot, "GSKILLS_BOOKS_PATH_ESCAPED");
      digestContent = readFileSync(safeDigestPath, "utf8");
    } catch (err) {
      skipped.push({
        shelf_slug: entry.shelf_slug,
        reason: err?.code || "invalid_digest_path",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const digestSlug = entry.digest_slug || canonicalBookSourceSlug(...entry.shelf_slug.split("/"));
    try {
      const writePlan = buildGbrainWritePlan({ digestSlug, digestContent, atoms });
      plans.push({
        shelf_slug: entry.shelf_slug,
        digest_slug: digestSlug,
        atoms_count: atoms.length,
        write_plan: writePlan,
      });
      migratedEntries.push(entry);
    } catch (err) {
      skipped.push({
        shelf_slug: entry.shelf_slug,
        reason: err?.code || "invalid_digest",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const libraryPayloads = {
    public: buildLibraryCasPayload(migratedEntries, { visibility: "public", slug: "books/library" }),
    ...(migratedEntries.some((e) => !isPublicBookEntry(e))
      ? { private: buildLibraryCasPayload(migratedEntries, { visibility: "private", slug: "books/library-private" }) }
      : {}),
  };
  const result = {
    schema_version: 1,
    store_id: paths.storeId,
    book_root: bookRoot,
    books_migrated: plans.length,
    skipped_count: skipped.length,
    plans,
    skipped,
    library_payloads: libraryPayloads,
  };
  if (outPath) {
    const dest = resolve(cwd, outPath);
    if (isSymlinkPath(dest)) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_PATH_ESCAPED",
        "Refusing to write migration output through symlink: " + dest,
        {
          exitCode: EXIT_CODES.USAGE,
          fix: "Pass --out pointing to a regular file path outside managed books and state directories.",
          detail: { path: dest },
        },
      );
    }
    const managedRoots = [paths.bookRoot, paths.stateDir, paths.booksStateBase, paths.stateRoot];
    if (managedRoots.some((dir) => isInsideManagedDir(dest, dir))) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_OUT_MANAGED_PATH",
        "Refusing to write migration output inside managed books root or gskills state directory: " + dest,
        {
          exitCode: EXIT_CODES.USAGE,
          fix: "Pass --out pointing outside the books root and gskills state directory.",
          detail: { path: dest },
        },
      );
    }
    assertNotTrackedGitWorktree(dest, env);
    writeJsonAtomic(dest, result, { mode: 0o600, force: Boolean(force), skill: "book-to-skills" });
    result.out_path = dest;
  }
  return result;
}

const FLAG_SPEC = {
  root: { type: "string" },
  file: { type: "string" },
  shelf: { type: "string", default: "inbox" },
  list: { type: "boolean", default: false },
  claim: { type: "boolean", default: false },
  resume: { type: "string" },
  heartbeat: { type: "boolean", default: false },
  release: { type: "boolean", default: false },
  "force-release": { type: "boolean", default: false },
  lease: { type: "string" },
  "expected-lease": { type: "string" },
  "lease-ms": { type: "number", default: DEFAULT_LEASE_MS },
  "mark-done": { type: "boolean", default: false },
  "from-verify": { type: "string" },
  "allow-empty": { type: "boolean", default: false },
  reason: { type: "string" },
  "skill-slug": { type: "string" },
  retry: { type: "string" },
  preflight: { type: "boolean", default: false },
  approve: { type: "boolean", default: false },
  "approval-status": { type: "boolean", default: false },
  "resume-approval": { type: "boolean", default: false },
  "migrate-to-gbrain": { type: "boolean", default: false },
  out: { type: "string" },
  force: { type: "boolean", default: false },
  "run-id": { type: "string" },
  "source-sha256": { type: "string" },
  manifest: { type: "string" },
  "total-tokens": { type: "number" },
  "chunk-count": { type: "number" },
  stage: { type: "string" },
  "max-chunks": { type: "number" },
  relink: { type: "string" },
  trace: { type: "string" },
  path: { type: "string" },
  query: { type: "string" },
  merged: { type: "boolean", default: false },
  json: { type: "boolean", default: false },
};

export async function main(argv = process.argv.slice(2)) {
  return runCli({
    skill: "book-to-skills",
    argv,
    spec: FLAG_SPEC,
    usage: "node lib/books/queue.mjs [--list|--claim|--heartbeat|--release|--force-release|--mark-done|--retry|--preflight|--approve|--approval-status|--relink|--trace|--query] [options]",
    main: async ({ flags }) => {
      try {
        let out;
        if (flags.claim) {
          out = claimBook({
            root: flags.root,
            file: flags.file,
            shelf: flags.shelf,
            resumeSlug: flags.resume || null,
            leaseMs: flags["lease-ms"],
          });
        } else if (flags.heartbeat) {
          out = heartbeatLease({ root: flags.root, leaseId: flags.lease, leaseMs: flags["lease-ms"] });
        } else if (flags.release || flags["force-release"]) {
          out = releaseLease({
            root: flags.root,
            leaseId: flags.lease,
            force: flags["force-release"],
            expectedLease: flags["expected-lease"],
          });
        } else if (flags["mark-done"]) {
          out = markDone({
            root: flags.root,
            leaseId: flags.lease,
            fromVerifyPath: flags["from-verify"],
            allowEmpty: flags["allow-empty"],
            reason: flags.reason,
            skillSlug: flags["skill-slug"] || null,
          });
        } else if (flags.retry) {
          out = retryBook({ root: flags.root, shelfSlug: flags.retry });
        } else if (flags.preflight) {
          let mDoc = null;
          if (flags.manifest) {
            mDoc = readJsonSafe(resolve(flags.manifest), null);
            if (!mDoc) {
              throw new BookPipelineError("GSKILLS_BOOKS_SOURCE_MISSING", "Manifest not found: " + flags.manifest, {
                exitCode: EXIT_CODES.UNAVAILABLE,
              });
            }
          }
          out = preflightApproval({
            root: flags.root,
            runId: flags["run-id"] || null,
            originalSourceSha256: flags["source-sha256"] || mDoc?.original_source_sha256,
            stage: flags.stage || "stage2",
            maxChunks: flags["max-chunks"],
            totalTokens: flags["total-tokens"] ?? mDoc?.total_tokens ?? 0,
            chunkCount: flags["chunk-count"] ?? mDoc?.chunk_count ?? (Array.isArray(mDoc?.chunks) ? mDoc.chunks.length : 0),
          });
        } else if (flags.approve) {
          let mDoc = null;
          if (flags.manifest) {
            mDoc = readJsonSafe(resolve(flags.manifest), null);
            if (!mDoc) {
              throw new BookPipelineError("GSKILLS_BOOKS_SOURCE_MISSING", "Manifest not found: " + flags.manifest, {
                exitCode: EXIT_CODES.UNAVAILABLE,
              });
            }
          }
          out = approveRun({
            root: flags.root,
            runId: flags["run-id"],
            originalSourceSha256: flags["source-sha256"] ?? mDoc?.original_source_sha256 ?? null,
            stage: flags.stage ?? null,
            maxChunks: flags["max-chunks"] ?? null,
          });
        } else if (flags["resume-approval"]) {
          out = resumeApprovedRun({
            root: flags.root,
            runId: flags["run-id"],
            originalSourceSha256: flags["source-sha256"] || null,
            stage: flags.stage || null,
            maxChunks: flags["max-chunks"] ?? null,
          });
        } else if (flags["approval-status"]) {
          out = getApprovalStatus({
            root: flags.root,
            runId: flags["run-id"],
            originalSourceSha256: flags["source-sha256"] || null,
            stage: flags.stage || null,
            maxChunks: flags["max-chunks"] ?? null,
          });
        } else if (flags["migrate-to-gbrain"]) {
          out = migrateStoreToGbrain({
            root: flags.root,
            outPath: flags.out || null,
            force: Boolean(flags.force),
          });
        } else if (flags.relink) {
          out = relinkBook({ root: flags.root, shelfSlug: flags.relink, newPath: flags.path });
        } else if (flags.trace) {
          const atomPath = resolve(flags.trace);
          const atomDoc = readJsonSafe(atomPath, null);
          if (!atomDoc) {
            throw new BookPipelineError("GSKILLS_BOOKS_SOURCE_MISSING", "Atom JSON file not found: " + atomPath, {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Pass --trace <path-to-atom.json>.",
            });
          }
          out = traceAtom({ root: flags.root, atom: atomDoc });
        } else if (flags.query !== undefined) {
          out = queryBooks({ root: flags.root, query: flags.query, merged: flags.merged });
        } else {
          const bookRoot = resolveBookRoot({ root: flags.root, file: flags.file });
          const paths = storePaths(bookRoot);
          const books = scanBooks(bookRoot, { file: flags.file, shelf: flags.shelf });
          const done = loadDoneLedger(paths);
          const pending = books.filter((b) => !done.books[b.shelf_slug]);
          out = { store_id: paths.storeId, book_root: bookRoot, total: books.length, pending_count: pending.length, pending, completed: Object.keys(done.books).sort() };
        }
        if (flags.json) emitJson(out);
        else process.stdout.write(JSON.stringify(out, null, 2) + "\n");
        return EXIT_CODES.OK;
      } catch (err) {
        if (err instanceof BookPipelineError) {
          throw new SkillError(err.code, err.message, {
            exitCode: err.exitCode,
            fix: err.fix,
            context: err.detail,
          });
        }
        throw err;
      }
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
