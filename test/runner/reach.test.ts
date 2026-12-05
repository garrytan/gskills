import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armImage, type ArmBuild, type ArmKind } from "../../runner/src/arms.ts";
import { clean, lockState } from "../../runner/src/cli.ts";
import { bundledProbe, reachStops, resolverProbe, type Probe, type Reach } from "../../runner/src/reach.ts";
import { runnerArms } from "../../runner/src/rig.ts";

setDefaultTimeout(30_000);

const skill = { roots: ["s"], skillMd: "s/SKILL.md", dir: "/h/s", file: "/h/s/SKILL.md" };
const shown: Probe[] = [{ id: "tidy-notes", indexed: true, in_block: true, rank: 1 }];
const hidden: Probe[] = [{ id: "tidy-notes", indexed: false, in_block: false, rank: null }];
const arm = (name: string, kind: ArmKind, o: { copies?: number; holds?: boolean; probes?: Probe[]; bundled?: boolean; tree?: string; masked?: boolean; gbrainCopy?: boolean; claude?: boolean } = {}): Reach => ({
  name,
  kind,
  build: { copies: [...Array.from({ length: o.copies ?? 0 }, (_, i) => ({ dir: "c" + i, name: "tidy-notes" })), ...(o.gbrainCopy ? [{ dir: ".bun/install/global/node_modules/gbrain/skills/tidy-notes", name: "tidy-notes" }] : [])], skill: o.holds ? skill : null, gbrain_tree_sha256: o.tree ?? "t", loadout: { gbrain: "v1", host: o.claude ? "claude" : undefined, mask: o.masked || kind === "edited" ? ["tidy-notes"] : [] } as unknown as ArmBuild["loadout"] },
  probes: o.probes ?? hidden,
  bundled: o.bundled ?? false,
});
const full = arm("before", "full", { copies: 1, holds: true, probes: shown });
const codes = (arms: Reach[]) => reachStops("tidy-notes", arms).map((s) => s.code);

const fakeDocker = (name: string, body: string) => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-docker-"));
  writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n");
  chmodSync(join(dir, name), 0o755);
  return join(dir, name);
};

describe("reach", () => {
  test("a resolver that exits non-zero, or answers without an explain block, stops the call instead of reading as absent", () => {
    const b = { image: "img", loadout: { host: "claude" } } as ArmBuild;
    const error = JSON.stringify({ schema_version: 1, error: { code: "skill_index_missing", message: "not built" } });
    expect(() => resolverProbe(b, "tidy-notes", "t", fakeDocker("failed", "echo '" + error + "'; exit 1"))).toThrow(/E_INFRA_FAILURE/);
    expect(() => resolverProbe(b, "tidy-notes", "t", fakeDocker("silent", "echo '{}'; exit 0"))).toThrow(/E_INFRA_FAILURE/);
    expect(() => resolverProbe(b, "tidy-notes", "t", fakeDocker("empty", "echo '{\"explain\":{}}'; exit 0"))).toThrow(/E_INFRA_FAILURE/);
    const absent = JSON.stringify({ explain: { indexed: false, in_block: false, rank: null } });
    expect(resolverProbe(b, "tidy-notes", "t", fakeDocker("absent", "echo '" + absent + "'; exit 0")).every((p) => !p.indexed)).toBe(true);
  });

  test("the edited arm may not also serve GBrain's original copy of the skill", () => {
    expect(codes([full, arm("after", "edited", { copies: 1, holds: true, probes: shown, bundled: true })])).toEqual(["CALIBRATION_ORIGINAL_LEAK"]);
    expect(codes([full, arm("after", "edited", { copies: 1, holds: true, probes: shown })])).toEqual([]);
  });

  test("an arm that masks GBrain's copy may not keep it on disk, in GBrain's own resolver entry or in bundled-skill, in any arm of an edit call", () => {
    const gsk: Probe[] = [{ id: "gsk:tidy-notes", indexed: true, in_block: true, rank: 1 }, { id: "tidy-notes", indexed: false, in_block: false, rank: null }];
    const plain: Probe[] = [{ id: "gsk:tidy-notes", indexed: true, in_block: true, rank: 1 }, { id: "tidy-notes", indexed: true, in_block: false, rank: 4 }];
    const clean = arm("before", "full", { copies: 1, holds: true, probes: gsk, masked: true });
    expect(codes([clean, arm("after", "edited", { copies: 1, holds: true, probes: gsk })])).toEqual([]);
    expect(codes([clean, arm("after", "edited", { copies: 1, holds: true, probes: gsk, gbrainCopy: true })])).toEqual(["CALIBRATION_ORIGINAL_LEAK"]);
    expect(codes([clean, arm("after", "edited", { copies: 1, holds: true, probes: plain, claude: true })])).toEqual(["CALIBRATION_ORIGINAL_LEAK"]);
    expect(codes([arm("before", "full", { copies: 1, holds: true, probes: gsk, masked: true, bundled: true }), arm("after", "edited", { copies: 1, holds: true, probes: gsk })])).toEqual(["CALIBRATION_ORIGINAL_LEAK"]);
    expect(codes([arm("before", "full", { copies: 1, holds: true, probes: plain, masked: true, claude: true }), arm("after", "edited", { copies: 1, holds: true, probes: gsk })])).toEqual(["CALIBRATION_ORIGINAL_LEAK"]);
    expect(codes([clean, arm("told", "told", { copies: 1, holds: true, probes: gsk, masked: true, gbrainCopy: true }), arm("after", "edited", { copies: 1, holds: true, probes: gsk })])).toEqual(["CALIBRATION_ORIGINAL_LEAK"]);
    expect(codes([full, arm("after", "target-absent")])).toEqual([]);
  });

  test("a clean call has no stops", () => {
    expect(codes([full, arm("after", "target-absent"), arm("none", "untouched", { copies: 1, holds: true, probes: shown })])).toEqual([]);
  });

  test("an arm that removes the skill and still holds, indexes or serves it is NONE_LEAK", () => {
    expect(codes([full, arm("after", "target-absent", { copies: 1 })])).toEqual(["CALIBRATION_NONE_LEAK"]);
    expect(codes([full, arm("after", "target-absent", { probes: shown })])).toEqual(["CALIBRATION_NONE_LEAK"]);
    expect(codes([full, arm("after", "target-absent", { bundled: true })])).toEqual(["CALIBRATION_NONE_LEAK"]);
    expect(reachStops("tidy-notes", [full, arm("unmasked", "unmasked", { copies: 1 })])[0]!.fix).toContain("negative control");
  });

  test("an arm that should hold the skill and has no loaded copy, or no index entry, is CALIBRATION_SKILL", () => {
    expect(codes([arm("before", "full", { copies: 1, probes: shown }), arm("after", "target-absent")])).toEqual(["CALIBRATION_SKILL"]);
    expect(codes([full, arm("told", "told", { copies: 1, holds: true }), arm("after", "target-absent")])).toEqual(["CALIBRATION_SKILL"]);
  });

  test("arms that installed different GBrain trees stop the call", () => {
    expect(codes([full, arm("after", "target-absent", { tree: "other" })])).toEqual(["E_ARM_DRIFT"]);
  });

  test("only GBrain's own not-found answer counts as absent; any other failure is an infrastructure stop", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-docker-"));
    const fake = (name: string, body: string) => (writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n"), chmodSync(join(dir, name), 0o755), join(dir, name));
    const b = { image: "img" } as ArmBuild;
    expect(bundledProbe(b, "tidy-notes", fake("served", "echo body; exit 0"))).toBe(true);
    expect(bundledProbe(b, "tidy-notes", fake("absent", "echo 'gbrain 1 has no bundled skill named tidy-notes.' >&2; exit 1"))).toBe(false);
    expect(() => bundledProbe(b, "tidy-notes", fake("broken", "echo 'Cannot connect to the Docker daemon' >&2; exit 125"))).toThrow(/E_INFRA_FAILURE/);
  });
});

test("an arm the call runs bare reaches the runner with no skill, so calibration expects none there", () => {
  const b = (copy: boolean) => ({ home_tree_sha256: "h", skill: copy ? skill : null, plugins: [], home: "/h", loadout: {}, key: "k", gbrain_version: "1" }) as unknown as ArmBuild;
  const arms = runnerArms({ before: b(true), none: b(true), after: b(false) }, [{ name: "before", kind: "overlay" }, { name: "none", kind: "bare" }, { name: "after", kind: "bare" }]);
  expect(Object.fromEntries(Object.entries(arms).map(([n, a]) => [n, a.skill !== null]))).toEqual({ before: true, none: false, after: false });
});

describe("the state lock", () => {
  const home = () => ({ GSKILLS_EVAL_HOME: mkdtempSync(join(tmpdir(), "gskills-state-")) });
  const lockOf = (env: { GSKILLS_EVAL_HOME: string }) => join(env.GSKILLS_EVAL_HOME, "state", "lock");

  test("when another process takes over a dead holder's lock first, a second caller backs off and leaves its lock in place", () => {
    const env = home();
    mkdirSync(join(env.GSKILLS_EVAL_HOME, "state"), { recursive: true });
    writeFileSync(lockOf(env), "999999999");
    const other = process.pid + " other-process";
    expect(() => lockState(env, () => writeFileSync(lockOf(env), other))).toThrow(/E_BUSY/);
    expect(readFileSync(lockOf(env), "utf8")).toBe(other);
  });

  test("only one process at a time takes over a dead holder's lock, so none removes a lock another one just claimed", () => {
    const env = home();
    mkdirSync(join(env.GSKILLS_EVAL_HOME, "state"), { recursive: true });
    writeFileSync(lockOf(env), "999999999");
    expect(() => lockState(env, () => writeFileSync(lockOf(env) + ".takeover", process.pid + " other-process"))).toThrow(/E_BUSY/);
    expect(readFileSync(lockOf(env), "utf8")).toBe("999999999");
    writeFileSync(lockOf(env) + ".takeover", "999999999 dead-process");
    expect(() => lockState(env)).toThrow(/E_STALE_TAKEOVER/);
    expect(readFileSync(lockOf(env), "utf8")).toBe("999999999");
    rmSync(lockOf(env) + ".takeover");
    const release = lockState(env);
    expect(existsSync(lockOf(env) + ".takeover")).toBe(false);
    release();
  });

  test("an empty takeover marker is a takeover still being written, not a dead one", () => {
    const env = home();
    mkdirSync(join(env.GSKILLS_EVAL_HOME, "state"), { recursive: true });
    writeFileSync(lockOf(env), "999999999");
    writeFileSync(lockOf(env) + ".takeover", "");
    expect(() => lockState(env)).toThrow(/E_BUSY/);
    expect(readFileSync(lockOf(env), "utf8")).toBe("999999999");
  });

  test("a dead holder's lock is taken over once; the next caller finds it held", () => {
    const env = home();
    mkdirSync(join(env.GSKILLS_EVAL_HOME, "state"), { recursive: true });
    writeFileSync(lockOf(env), "999999999");
    const release = lockState(env);
    expect(() => lockState(env)).toThrow(/E_BUSY/);
    release();
    expect(existsSync(lockOf(env))).toBe(false);
  });

  test("release leaves a lock another process now holds", () => {
    const env = home();
    const release = lockState(env);
    writeFileSync(lockOf(env), String(process.pid));
    release();
    expect(readFileSync(lockOf(env), "utf8")).toBe(String(process.pid));
  });

  test("an empty or unreadable lock is a dead holder's, not a live one", () => {
    const env = home();
    mkdirSync(join(env.GSKILLS_EVAL_HOME, "state"), { recursive: true });
    writeFileSync(lockOf(env), "");
    lockState(env)();
    expect(existsSync(lockOf(env))).toBe(false);
  });
});

describe("clean", () => {
  const setup = (rmiExit = 0) => {
    const env = { GSKILLS_EVAL_HOME: mkdtempSync(join(tmpdir(), "gskills-state-")) };
    const state = join(env.GSKILLS_EVAL_HOME, "state");
    const arms = join(state, "arms");
    mkdirSync(join(arms, "k1"), { recursive: true });
    writeFileSync(join(arms, "k1", "arm.json"), JSON.stringify({ image: "gskills-eval-arm:aaaa" }));
    mkdirSync(join(arms, "k2"), { recursive: true });
    const log = join(env.GSKILLS_EVAL_HOME, "docker.log");
    const images = ["gskills-eval-arm:aaaa", "gskills-eval-arm:aaaa-cal-0b1c", armImage(state, "k2"), "gskills-eval-arm:bbbb", "gskills-eval-arm:bbbb-cal-9f9f"];
    const docker = fakeDocker("docker", 'echo "$@" >> ' + log + '\ncase "$1" in images) case "$*" in *host*) echo gskills-eval-host:h ;; *) printf "' + images.join("\\n") + '\\n" ;; esac ;; rmi) exit ' + rmiExit + ' ;; esac');
    return { env, arms, docker, removed: () => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("rmi")).join(" ") };
  };

  test("it deletes only the images its own state folder built, including one no arm.json names", () => {
    const { env, docker, removed } = setup();
    expect(clean(true, env, docker)).toBe(0);
    expect(removed()).toContain("gskills-eval-arm:aaaa");
    expect(removed()).toContain("gskills-eval-arm:aaaa-cal-0b1c");
    expect(removed()).toContain(armImage(join(env.GSKILLS_EVAL_HOME, "state"), "k2"));
    expect(removed()).not.toContain("bbbb");
  });

  test("a failed image removal keeps the arm homes so clean can try again", () => {
    const { env, arms, docker } = setup(1);
    expect(clean(true, env, docker)).toBe(1);
    expect(existsSync(join(arms, "k1", "arm.json"))).toBe(true);
  });
});

test("one call at a time holds the state folder; a dead holder's lock is taken over", () => {
  const env = { GSKILLS_EVAL_HOME: mkdtempSync(join(tmpdir(), "gskills-state-")) };
  const lock = join(env.GSKILLS_EVAL_HOME, "state", "lock");
  const release = lockState(env);
  expect(() => lockState(env)).toThrow(/E_BUSY/);
  release();
  expect(existsSync(lock)).toBe(false);
  writeFileSync(lock, "999999999");
  lockState(env)();
  expect(existsSync(lock)).toBe(false);
});
