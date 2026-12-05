import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../runner/src/cli.ts";
import { daemonId, DOCKER_LOCK, dockerCli, dockerSnapshot, lockDocker, lockOwner, unlockDocker } from "../../runner/src/custody.ts";
import { HERE, load, pinProblems, REPO, runnerDir } from "../../runner/src/runner.ts";

setDefaultTimeout(30_000);

// Real Docker, real arm builds, no session: set GSKILLS_EVAL_REAL_DOCKER=1 on a machine whose Docker daemon holds the
// runner's trial image (gskills-eval doctor). Each call stops before its first session, so no key or spend is needed.
const real = process.env.GSKILLS_EVAL_REAL_DOCKER === "1" && pinProblems(runnerDir()).length === 0;
const docker = dockerCli("docker");
const imageExists = (tag: string) => docker(["image", "inspect", tag]).ok;

describe.skipIf(!real)("custody on a real Docker daemon", () => {
  test("the daemon's lock network carries its holder's token and only that holder frees it", () => {
    const id = daemonId(docker);
    expect(id).toMatch(/\S/);
    expect(id).toBe(docker(["info", "--format", "{{.ID}}"]).out.trim());
    expect(lockOwner(docker)).toBeNull();
    expect(lockDocker(docker, "real-a")).toBe(true);
    try {
      expect(lockOwner(docker)).toBe("real-a");
      expect(lockDocker(docker, "real-b")).toBe(false);
      expect(unlockDocker(docker, "real-b")).toBe(false);
    } finally {
      expect(unlockDocker(docker, "real-a")).toBe(true);
    }
    expect(lockOwner(docker)).toBeNull();
  });

  test("custody-clean on a freed daemon takes the lock before it cleans: a custody call that took the daemon first keeps its objects, and the next custody-clean removes the arm image and frees the lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "gskills-custody-clean-real-"));
    const tag = "gskills-eval-arm:" + randomBytes(8).toString("hex");
    const before = dockerSnapshot(docker);
    expect(before).not.toBeNull();
    expect(spawnSync("docker", ["build", "-q", "-t", tag, "-"], { input: "FROM scratch\nLABEL gskills.test=custody-clean\n" }).status).toBe(0);
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "gskills-docker-before.json"), JSON.stringify({ pid: spawnSync("true").pid, token: "real-dead", daemon: daemonId(docker), before, keep: [], drop: [] }));
    const racer = join(root, "docker");
    writeFileSync(racer, "#!/bin/sh\ndocker \"$@\"\nrc=$?\ncase \"$1\" in images) [ -e " + join(root, "raced") + " ] || { touch " + join(root, "raced") + "; docker network create --internal --label gskills.custody.token=real-other " + DOCKER_LOCK + " >/dev/null; };; esac\nexit $rc\n");
    chmodSync(racer, 0o755);
    const clean = async (bin: string) => {
      const [log, error] = [console.log, console.error];
      console.log = console.error = () => {};
      return await main(["custody-clean", out], { ...process.env, GSTACK_EVALS_DOCKER_BIN: bin, GSKILLS_EVAL_HOME: join(root, "home") }).finally(() => Object.assign(console, { log, error }));
    };
    try {
      expect(lockOwner(docker)).toBeNull();
      expect(await clean(racer)).toBe(2);
      expect([imageExists(tag), lockOwner(docker), existsSync(join(out, "gskills-docker-before.json"))]).toEqual([true, "real-other", true]);
      expect(unlockDocker(docker, "real-other")).toBe(true);
      expect(await clean("docker")).toBe(0);
      expect([imageExists(tag), lockOwner(docker), existsSync(join(out, "gskills-docker-before.json"))]).toEqual([false, null, false]);
    } finally {
      unlockDocker(docker, "real-other");
      docker(["rmi", "-f", tag]);
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);

  test("a custody call that builds an edited arm and custom-seed arms leaves only its default-seed arm image, frees the daemon and deletes its listing", async () => {
    const root = mkdtempSync(join(tmpdir(), "gskills-custody-real-"));
    const env = { ...process.env, GSKILLS_EVAL_RUNNER: runnerDir(), GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "xdg"), TMPDIR: join(root, "tmp") };
    mkdirSync(env.TMPDIR, { recursive: true });
    const realState = (await load("src/trial/image.ts", process.env)).stateRoot(process.env);
    cpSync(join(realState, "images"), join(root, "xdg", "gstack-evals", "images"), { recursive: true });
    cpSync(join(REPO, "skills", "atom-keep-delete"), join(root, "edited"), { recursive: true });
    writeFileSync(join(root, "edited", "SKILL.md"), readFileSync(join(root, "edited", "SKILL.md"), "utf8") + "\nAn edited line for the custody test.\n");
    cpSync(join(HERE, "proof", "seed"), join(root, "seed"), { recursive: true });
    writeFileSync(join(root, "seed", "custody-test.md"), "A custom seed for the custody test.\n");
    writeFileSync(join(root, "max-sends.json"), "{}");
    const call = async (out: string, extra: string[]) => {
      const lines: string[] = [];
      const [log, error] = [console.log, console.error];
      console.log = console.error = (t: string) => lines.push(String(t));
      const exit = await main(["skill-eval", "--skill", "atom-keep-delete", "--host", "claude", ...extra, "--custody", root, "--max-sends", join(root, "max-sends.json"), "--budget", "5", "--out", join(root, out), "--ledger", join(root, "ledger.sqlite"), "--ledger-record", join(root, "record"), "--tasks", join(HERE, "proof", "tasks", "atom-keep-delete", "tasks.json"), "--tasks-only", "atoms-cull", "--model", "claude-opus-5-5", "--trials", "1", "--spend-cap", "5", "--item", "custody-real-test", "--dry-run"], env).finally(() => Object.assign(console, { log, error }));
      return { exit, lines };
    };
    const arms = () => readdirSync(join(root, "home", "state", "arms")).filter((k) => existsSync(join(root, "home", "state", "arms", k, "arm.json"))).map((k) => JSON.parse(readFileSync(join(root, "home", "state", "arms", k, "arm.json"), "utf8")));
    try {
      const edited = await call("out-edited", ["--arms", "full,edited", "--edited", join(root, "edited")]);
      expect(edited.lines.at(-1)).toMatch(/^SENT: 0$/);
      const seeded = await call("out-seed", ["--arms", "full,target-absent", "--seed", join(root, "seed")]);
      expect(seeded.lines.at(-1)).toMatch(/^SENT: 0$/);
      const built = arms();
      const custom = built.filter((a) => a.loadout.replace || a.loadout.seed !== join(HERE, "proof", "seed"));
      expect(built.length).toBe(4);
      expect(custom.length).toBe(3);
      for (const a of built) expect([a.loadout.arm, a.loadout.replace ? "edited" : a.loadout.seed === join(root, "seed") ? "custom seed" : "default seed", imageExists(a.image)]).toEqual([a.loadout.arm, custom.includes(a) ? (a.loadout.replace ? "edited" : "custom seed") : "default seed", !custom.includes(a)]);
      expect(docker(["network", "inspect", DOCKER_LOCK]).ok).toBe(false);
      for (const out of ["out-edited", "out-seed"]) expect(existsSync(join(root, out, "gskills-docker-before.json"))).toBe(false);
    } finally {
      await main(["clean", "--all"], env);
      rmSync(root, { recursive: true, force: true });
    }
  }, 3_600_000);
});
