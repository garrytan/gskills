import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gskillsStateRoot } from "../core/paths.js";
import { EXIT_CODES } from "../skill-cli.mjs";

export const BOOK_EXTENSIONS = new Set([".epub", ".pdf", ".md", ".markdown", ".txt"]);
export const RESERVED_DIRS = new Set(["digests", "atoms", "state", ".git", "node_modules"]);
export const RESERVED_ROOT_FILES = new Set(["library.md", "library-private.md", ".gskills-books"]);

export class BookPipelineError extends Error {
  constructor(code, message, { exitCode = EXIT_CODES.RUNTIME, fix = null, detail = null } = {}) {
    super(message);
    this.name = "BookPipelineError";
    this.code = code;
    this.exitCode = exitCode;
    this.fix = fix;
    this.detail = detail;
  }
}

export function realPathOrResolve(p) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    const base = abs.slice(parent.length).replace(/^[/\\]+/, "");
    return join(realPathOrResolve(parent), base);
  }
}

export function resolveStateRoot(env = process.env) {
  const explicit = env.GSKILLS_STATE_ROOT?.trim();
  if (explicit) return resolve(explicit);
  return gskillsStateRoot(env, env.HOME || homedir());
}

export function resolveBookRoot({ root = null, file = null, env = process.env, cwd = process.cwd() } = {}) {
  if (root) {
    return resolve(cwd, root);
  }
  const envDir = env.GSKILLS_BOOKS_DIR?.trim();
  if (envDir) {
    return resolve(cwd, envDir);
  }
  // Honor explicit ./books/.gskills-books marker consistently whether or not --file is passed
  const markerPath = join(cwd, "books", ".gskills-books");
  if (existsSync(markerPath)) {
    return resolve(cwd, "books");
  }
  return join(resolveStateRoot(env), "books");
}

export function computeStoreId(bookRoot) {
  const canonical = realPathOrResolve(bookRoot);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

export function storePaths(bookRoot, env = process.env) {
  const stateRoot = resolveStateRoot(env);
  const absRoot = resolve(bookRoot);
  const storeId = computeStoreId(absRoot);
  const booksStateBase = join(stateRoot, "books", "state");
  const stateDir = join(booksStateBase, storeId);
  return {
    bookRoot: absRoot,
    stateRoot,
    storeId,
    booksStateBase,
    stateDir,
    lockFile: join(stateDir, "book-queue.lock"),
    breakLockFile: join(stateDir, "book-queue.lock.break"),
    doneFile: join(stateDir, "book-processing-done.json"),
    indexFile: join(stateDir, "book-index.json"),
    approvalsDir: join(stateDir, "approvals"),
    chunksDir: join(stateDir, "chunks"),
    normalizedDir: join(stateDir, "normalized"),
    ocrCacheDir: join(stateDir, "ocr-cache"),
    writeLedgersDir: join(stateDir, "write-ledgers"),
    relinkFile: join(stateDir, "relinks.json"),
    digestsDir: join(absRoot, "digests"),
    atomsDir: join(absRoot, "atoms"),
    libraryFile: join(absRoot, "library.md"),
    libraryPrivateFile: join(absRoot, "library-private.md"),
  };
}

function findGitDirAncestor(targetPath) {
  let cur = resolve(targetPath);
  while (true) {
    if (existsSync(join(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

const GIT_NULL_DEV = process.platform === "win32" ? "NUL" : "/dev/null";
const GIT_SAFE_ARGS = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + GIT_NULL_DEV, "-c", "core.sshCommand=false", "-c", "protocol.allow=never"];

export function isInsideTrackedGitWorktree(targetPath, env = process.env) {
  const abs = realPathOrResolve(targetPath);
  const gitRoot = findGitDirAncestor(abs);
  if (!gitRoot) return false;
  const gitEnv = { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  try {
    const inside = execFileSync("git", [...GIT_SAFE_ARGS, "-C", gitRoot, "rev-parse", "--is-inside-work-tree"], {
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    if (inside !== "true") return false;
  } catch {
    // .git ancestor exists, but git could not verify worktree status (missing binary or timeout): fail closed
    return true;
  }
  // Check whether git ignores this path; git check-ignore exits 0 when ignored, 1 when not ignored.
  const rel = relative(gitRoot, abs);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(".." + sep)) return false;
  try {
    execFileSync("git", [...GIT_SAFE_ARGS, "-C", gitRoot, "check-ignore", "-q", rel], {
      env: gitEnv,
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5000,
    });
    return false;
  } catch {
    return true;
  }
}

export function assertNotTrackedGitWorktree(targetPath, env = process.env) {
  if (isInsideTrackedGitWorktree(targetPath, env)) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_GIT_WORKTREE_REFUSED",
      "Refusing to write books, atoms, digests, or chunks inside a tracked git worktree: " + resolve(targetPath),
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Set GSKILLS_BOOKS_DIR or pass --root pointing outside any git repository, or add the path to .gitignore.",
        detail: { path: resolve(targetPath) },
      },
    );
  }
}

export function assertInsideRoot(candidatePath, rootDir, code = "GSKILLS_BOOKS_PATH_TRAVERSAL") {
  const realRoot = realPathOrResolve(rootDir);
  const realCandidate = realPathOrResolve(candidatePath);
  const rel = relative(realRoot, realCandidate);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new BookPipelineError(
      code,
      "Path escapes configured books root: " + candidatePath,
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Ensure the target path resides within " + realRoot,
        detail: { candidate: candidatePath, root: realRoot },
      },
    );
  }
  return realCandidate;
}

export function assertNotSourceCollision(targetPath, sourcePaths) {
  const targetReal = realPathOrResolve(targetPath);
  for (const src of sourcePaths) {
    if (!src) continue;
    if (realPathOrResolve(src) === targetReal) {
      throw new BookPipelineError(
        "GSKILLS_BOOKS_PATH_COLLISION",
        "Refusing to overwrite immutable source file: " + targetPath,
        {
          exitCode: EXIT_CODES.USAGE,
          fix: "Write derived outputs under digests/ or state/, never onto source files.",
          detail: { target: targetPath, source: src },
        },
      );
    }
  }
}

export function isSymlinkPath(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
