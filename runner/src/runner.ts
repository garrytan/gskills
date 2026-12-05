// The pinned runner: where the gstack-evals checkout lives, how it is fetched and checked against
// runner/pin.json, and how gskills-eval loads its modules. Nothing runs from a checkout that fails the check.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

export const HERE = resolve(import.meta.dir, "..");
export const REPO = resolve(HERE, "..");
export const PIN: { repo: string; commit: string; tree: string; bun_lock_sha256: string } = JSON.parse(readFileSync(join(HERE, "pin.json"), "utf8"));

/** gskills-eval's own folder for the runner checkout, arm builds and run output: $GSKILLS_EVAL_HOME, an existing workspace scratch folder, or the XDG cache. */
export function baseDir(env: Env = process.env): string {
  if (env.GSKILLS_EVAL_HOME) return resolve(env.GSKILLS_EVAL_HOME);
  const capy = join(homedir(), ".capy", "work");
  return existsSync(capy) ? join(capy, "gskills-eval") : join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "gskills-eval");
}

/** The Docker client every build, trial and cleanup uses, so one call never spans two daemons. */
export const dockerBin = (env: Env = process.env): string => env.GSTACK_EVALS_DOCKER_BIN || "docker";

export const runnerDir = (env: Env = process.env): string => (env.GSKILLS_EVAL_RUNNER ? resolve(env.GSKILLS_EVAL_RUNNER) : join(baseDir(env), "gstack-evals-" + PIN.commit.slice(0, 12)));

const git = (dir: string, args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });

/** Every way the checkout's files differ from the pin (commit, tree, tracked files, bun.lock), dependencies aside. */
function checkoutProblems(dir: string): string[] {
  const problems: string[] = [];
  const head = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  const tree = git(dir, ["rev-parse", "HEAD^{tree}"]).stdout.trim();
  if (head !== PIN.commit) problems.push("HEAD is " + (head || "unknown") + ", not the pinned " + PIN.commit);
  if (tree !== PIN.tree) problems.push("the tree is " + (tree || "unknown") + ", not the pinned " + PIN.tree);
  const dirty = git(dir, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim();
  if (dirty) problems.push("tracked files changed since the pinned commit: " + dirty.split("\n").slice(0, 3).join("; "));
  const lock = join(dir, "bun.lock");
  const sha = existsSync(lock) ? createHash("sha256").update(readFileSync(lock)).digest("hex") : null;
  if (sha !== PIN.bun_lock_sha256) problems.push("bun.lock is " + (sha ?? "missing") + ", not the pinned " + PIN.bun_lock_sha256);
  return problems;
}

/** Every way the checkout differs from the pin; empty when it matches. */
export function pinProblems(dir: string): string[] {
  if (!existsSync(join(dir, ".git"))) return [dir + " holds no git checkout; run gskills-eval fetch"];
  const problems = checkoutProblems(dir);
  if (!existsSync(join(dir, "node_modules"))) problems.push("dependencies are not installed; run gskills-eval fetch");
  return problems;
}

/**
 * Fetches the pinned commit (only that commit, from the pinned repository), checks it, and only then installs its locked
 * dependencies. A folder that holds anything else is refused and left as it was: files with no checkout, a checkout of
 * another repository, or a checkout of the runner at another commit. A fetch that stopped after `git init` is finished.
 */
export function fetchRunner(dir = runnerDir(), log: (line: string) => void = () => {}): string[] {
  const steps = [["-C", dir, "fetch", "-q", "--depth", "1", "origin", PIN.commit], ["-C", dir, "checkout", "-q", "--detach", PIN.commit]];
  if (existsSync(join(dir, ".git"))) {
    const origin = git(dir, ["config", "--get", "remote.origin.url"]).stdout.trim();
    const started = git(dir, ["rev-parse", "--verify", "-q", "HEAD"]).status === 0;
    if (!origin && !started) steps.unshift(["-C", dir, "remote", "add", "origin", PIN.repo]);
    else if (origin !== PIN.repo) return [dir + " is a git checkout whose origin is not the pinned runner " + PIN.repo + "; fetch leaves it as it is, so point GSKILLS_EVAL_RUNNER somewhere new"];
    else if (started) steps.length = 0;
  } else {
    if (existsSync(dir) && readdirSync(dir).length) return [dir + " is not empty and holds no git checkout; fetch only fills an empty or new folder, so point GSKILLS_EVAL_RUNNER somewhere new"];
    mkdirSync(dirname(dir), { recursive: true });
    steps.unshift(["init", "-q", dir], ["-C", dir, "remote", "add", "origin", PIN.repo]);
  }
  for (const args of steps) {
    log("git " + args.join(" "));
    const r = spawnSync("git", args, { encoding: "utf8" });
    if (r.status !== 0) return ["git " + args.join(" ") + " failed: " + (r.stderr || r.stdout).trim().split("\n").slice(-1)[0]];
  }
  const before = checkoutProblems(dir);
  if (before.length) return [...before, "fetch installs nothing in a checkout that is not the pinned runner; point GSKILLS_EVAL_RUNNER somewhere new"];
  if (!existsSync(join(dir, "node_modules"))) {
    log("bun install --frozen-lockfile");
    const r = spawnSync("bun", ["install", "--frozen-lockfile"], { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) {
      rmSync(join(dir, "node_modules"), { recursive: true, force: true });
      return ["bun install --frozen-lockfile failed: " + (r.stderr || r.stdout).trim().split("\n").slice(-1)[0]];
    }
  }
  return pinProblems(dir);
}

/** Imports a module of the pinned runner by its path inside the checkout, after checking the pin. */
export async function load(rel: string, env: Env = process.env): Promise<any> {
  const dir = runnerDir(env);
  const problems = pinProblems(dir);
  if (problems.length) throw new Error("E_RUNNER_PIN: " + problems.join("; ") + " (fix: gskills-eval fetch)");
  return import(join(dir, rel));
}
