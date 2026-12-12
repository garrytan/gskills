import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { buildArms, custodyRequested, main } from "../../runner/src/cli.ts";
import { ambiguousTaskIds, codeOf, custodyRefusal, dockerCleanup, dockerCli, dockerSnapshot, journalLines, KNOWN_CODES, linksOutside, lockDocker, lockOwner, preflightJournalSummary, unlockDocker, outsideRoot, plannedSends, quietLine, readCustody, replaceFile, runnerBusy, sentSessions, STATE_SKIP, stopOf, writeStatus } from "../../runner/src/custody.ts";
import { runFiles, saveTasks, sessionCosts, snapshotTasks } from "../../runner/src/record.ts";
import { networkInternal } from "../../runner/src/rig.ts";
import { pinProblems, runnerDir } from "../../runner/src/runner.ts";

setDefaultTimeout(30_000);

const pinnedRunnerDir = runnerDir();
const ready = pinProblems(pinnedRunnerDir).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") {
  throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(pinnedRunnerDir).join("; "));
}
const dir = () => mkdtempSync(join(tmpdir(), "gskills-custody-"));
/** A fake Docker client: listings from files in d, one lock network whose label token sits in d/lock/token, every other command logged to d/log and failing when it contains fail. */
const lockingDocker = (d: string, fail = "never-fails") => {
  for (const k of ["containers", "networks", "images"]) if (!existsSync(join(d, k))) writeFileSync(join(d, k), "");
  const bin = join(d, "docker");
  writeFileSync(bin, [
    "#!/bin/sh",
    "D=" + d,
    'case "$1 $2" in',
    "  'ps -a') cat $D/containers;;",
    "  'network ls') cat $D/networks;;",
    "  'images --no-trunc') cat $D/images;;",
    "  'info --format') echo daemon-1;;",
    "  'network inspect') case \"$*\" in *gskills-plain-*) cat $D/plain 2>/dev/null || exit 1;; *) [ -d $D/lock ] || exit 1; cat $D/lock/token 2>/dev/null; true;; esac;;",
    "  'network create') case \"$*\" in *gskills-plain-*) echo \"$@\" >> $D/log; exit 0;; esac; [ -d $D/lock ] && exit 1; mkdir $D/lock; for a in \"$@\"; do case \"$a\" in gskills.custody.token=*) echo \"$" + "{a#gskills.custody.token=}\" > $D/lock/token;; esac; done;;",
    "  *) echo \"$@\" >> $D/log; case \"$*\" in *'" + fail + "'*) exit 1;; esac; [ \"$*\" = 'network rm gskills-custody-lock' ] && rm -r $D/lock; true;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(bin, 0o755);
  return bin;
};
const holdLock = (d: string, token: string) => (mkdirSync(join(d, "lock"), { recursive: true }), writeFileSync(join(d, "lock", "token"), token + "\n"));
const logOf = (d: string) => (existsSync(join(d, "log")) ? readFileSync(join(d, "log"), "utf8").trim().split("\n") : []);

const limits = (o: object) => {
  const file = join(dir(), "max-sends.json");
  writeFileSync(file, JSON.stringify(o));
  return file;
};

describe("custody: every state path under one folder", () => {
  test("custody needs a root that exists, a sends file mapping models to tasks, and a positive budget", () => {
    const root = dir();
    expect(readCustody(undefined, undefined, undefined)).toBeNull();
    expect(readCustody(undefined, limits({}), "5")).toContain("go with --custody");
    expect(readCustody(root, undefined, "5")).toContain("--max-sends");
    expect(readCustody(join(root, "nope"), limits({}), "5")).toContain("does not exist");
    expect(readCustody(root, limits({}), "0")).toContain("--budget");
    expect(readCustody(root, limits({ m: { t: -1 } }), "5")).toContain("--max-sends must map");
    expect(readCustody(root, limits({ m: [1] }), "5")).toContain("--max-sends must map");
    expect(readCustody(root, limits({ m: { t: 2 } }), "5")).toMatchObject({ maxSends: { m: { t: 2 } }, budgetUsd: 5 });
  });

  test("a path counts as under the root only when it resolves there, through symlinks and for folders not made yet", () => {
    const root = dir();
    mkdirSync(join(root, "state"));
    symlinkSync(tmpdir(), join(root, "escape"));
    expect(outsideRoot(root, { a: join(root, "state"), b: join(root, "out", "not-yet"), c: root })).toEqual([]);
    expect(outsideRoot(root, { tmp: tmpdir(), sibling: root + "-other", up: join(root, ".."), link: join(root, "escape", "x") })).toEqual(["tmp", "sibling", "up", "link"]);
  });

  test("a symlink anywhere under the out folder that leads out of the root is found before the run writes through it", () => {
    const root = dir();
    mkdirSync(join(root, "out", "runs"), { recursive: true });
    symlinkSync(join(root, "out", "runs"), join(root, "out", "inside"));
    expect(linksOutside(root, join(root, "out"))).toEqual([]);
    symlinkSync(dir(), join(root, "out", "runs", "gskills-tasks"));
    const found = linksOutside(root, join(root, "out"));
    expect(found).toHaveLength(1);
    expect(found[0]).toEndWith("gskills-tasks");
  });

  test("a linked folder inside the root is searched too, so a link nested in it is found", () => {
    const root = dir();
    mkdirSync(join(root, "elsewhere"));
    mkdirSync(join(root, "out"));
    symlinkSync(join(root, "elsewhere"), join(root, "out", "proxy"));
    symlinkSync(dir(), join(root, "elsewhere", "leak"));
    expect(linksOutside(root, join(root, "out"))).toEqual([join(root, "out", "proxy", "leak")]);
  });

  test("a link whose target does not exist yet is judged by where it points, so a write cannot create a file outside", () => {
    const root = dir();
    mkdirSync(join(root, "out"));
    symlinkSync(join(dir(), "not-made-yet", "record.json"), join(root, "out", "record.json"));
    symlinkSync(join(root, "out", "later"), join(root, "out", "inside-later"));
    expect(linksOutside(root, join(root, "out"))).toEqual([join(root, "out", "record.json")]);
  });

  test("a file with a second hard link is found, since a write through it lands in a file outside too", () => {
    const root = dir();
    mkdirSync(join(root, "out"));
    const outside = join(dir(), "tasks.json");
    writeFileSync(outside, "{}");
    linkSync(outside, join(root, "out", "tasks.json"));
    writeFileSync(join(root, "out", "plain.json"), "{}");
    expect(linksOutside(root, join(root, "out"))).toEqual([join(root, "out", "tasks.json")]);
  });

  test("in the state folder, links inside arm homes are left out, but a link in the folders the build writes through is found", () => {
    const root = dir();
    const state = join(root, "home", "state");
    mkdirSync(join(state, "arms", "k1", "home", ".bun"), { recursive: true });
    symlinkSync("/usr/local/bin/gbrain", join(state, "arms", "k1", "home", ".bun", "gbrain"));
    for (const left of ["home.ctx", "src"]) {
      mkdirSync(join(state, "arms", "k1", left), { recursive: true });
      symlinkSync("/usr/local/bin/gbrain", join(state, "arms", "k1", left, "gbrain"));
    }
    expect(linksOutside(root, state, STATE_SKIP)).toEqual([]);
    symlinkSync(dir(), join(state, "arms", "k2"));
    expect(linksOutside(root, state, STATE_SKIP)).toEqual([join(state, "arms", "k2")]);
  });

  test("the work folders of runs are left out, since sessions make links there that the run never writes through", () => {
    const root = dir();
    mkdirSync(join(root, "out", "runs", "r1", "work"), { recursive: true });
    symlinkSync(dir(), join(root, "out", "runs", "r1", "work", "node_modules"));
    expect(linksOutside(root, join(root, "out"))).toEqual([]);
  });
});

describe.skipIf(!ready)("custody: the call is refused before any work when a path is outside the root", () => {
  const call = (root: string, env: Record<string, string>, out: string, extra: string[] = [], ledger = true) => {
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (t: string) => lines.push(String(t));
    const named = ledger ? ["--ledger", join(root, "ledger.sqlite"), "--ledger-record", join(root, "record")] : [];
    return main(["skill-eval", "--skill", "tidy-notes", "--host", "claude", "--custody", root, "--max-sends", limits({}), "--budget", "5", "--out", out, ...named, ...extra, "--tasks", "/nonexistent/sealed-task-name/tasks.json"], { ...process.env, GSKILLS_EVAL_RUNNER: runnerDir(), GSTACK_EVALS_LEDGER: "", GSTACK_EVALS_LEDGER_RECORD: "", ...env }).finally(() => Object.assign(console, { log, error })).then((exit) => ({ exit, lines }));
  };

  test("a call that does not name the spend ledger and its record is refused, so neither falls back to a default place", async () => {
    const root = dir();
    const out = join(root, "out");
    const env = { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root };
    const r = await call(root, env, out, [], false);
    expect(r.exit).toBe(2);
    expect(r.lines).toEqual(["E_CUSTODY_LEDGER", "SENT: 0"]);
    const half = await call(root, { ...env, GSTACK_EVALS_LEDGER: join(root, "ledger.sqlite") }, out, [], false);
    expect(half.lines).toEqual(["E_CUSTODY_LEDGER", "SENT: 0"]);
  });

  test("a link out of the root inside the state folder the build writes through is refused before the call takes any lock", async () => {
    const root = dir();
    mkdirSync(join(root, "home", "state"), { recursive: true });
    symlinkSync(dir(), join(root, "home", "state", "arms"));
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "xdg"), TMPDIR: root }, join(root, "out"));
    expect(r.lines).toEqual(["E_CUSTODY_PATH", "SENT: 0"]);
    expect(existsSync(join(root, "home", "state", "lock"))).toBe(false);
  });

  test("a custody resume of a run with a custom seed or an edited arm is refused before any build, since those images go when each call ends", async () => {
    const root = dir();
    const out = join(root, "out");
    mkdirSync(join(root, "seed"), { recursive: true });
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root }, out, ["--resume", out, "--seed", join(root, "seed")]);
    expect(r.lines).toEqual(["E_NOT_RESUMABLE", "SENT: 0"]);
    expect(existsSync(join(root, "home", "state", "lock"))).toBe(false);
  });

  test("the status file is written while the call still holds the daemon and the state folder, so a later call's run is never counted as its own", async () => {
    const root = dir();
    const d = join(root, "docker");
    mkdirSync(d);
    const bin = lockingDocker(d);
    const out = join(root, "out");
    const check = join(root, "check.sh");
    writeFileSync(check, "#!/bin/sh\nif [ \"$1 $2\" = 'network rm' ]; then [ -f " + join(out, "gskills-status.json") + " ] && echo status-written >> " + join(d, "order") + "; [ -f " + join(root, "home", "state", "lock") + " ] && echo state-held >> " + join(d, "order") + "; fi\nexec " + bin + " \"$@\"\n");
    chmodSync(check, 0o755);
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root, GSTACK_EVALS_DOCKER_BIN: check }, out);
    expect(r.lines.at(-1)).toBe("SENT: 0");
    expect(readFileSync(join(d, "order"), "utf8").trim().split("\n")).toEqual(["status-written", "state-held"]);
    expect(existsSync(join(d, "lock"))).toBe(false);
    expect(existsSync(join(out, "gskills-docker-before.json"))).toBe(false);
  });

  test("a calibration-only call's probe is read from calibration.json as the runner writes it, keyed by model, and only when this call wrote it", async () => {
    const root = dir();
    const d = join(root, "docker");
    mkdirSync(d);
    const bin = lockingDocker(d);
    const out = join(root, "out");
    mkdirSync(out);
    const env = { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root };
    const result = { skill: true, none: true, shell: true, config: null, usersim: null, egress: true };
    const probe = JSON.stringify({ exit_code: 0, calibration: { "claude-opus-5-5": result, "gpt-6.2-sol": result }, failures: [], spend: { sessions: 2 } });
    writeFileSync(join(out, "calibration.json"), probe);
    const soon = new Date(Date.now() + 3600_000);
    utimesSync(join(out, "calibration.json"), soon, soon);
    await call(root, { ...env, GSTACK_EVALS_DOCKER_BIN: bin }, out);
    expect(JSON.parse(readFileSync(join(out, "gskills-status.json"), "utf8")).egress).toEqual({ internal_network: null, probe: null });
    const writer = join(root, "writer.sh");
    const fresh = join(root, "fresh");
    writeFileSync(writer, "#!/bin/sh\n[ \"$1 $2\" = 'network create' ] && printf '%s' '" + probe + "' > " + join(fresh, "calibration.json") + "\nexec " + bin + " \"$@\"\n");
    chmodSync(writer, 0o755);
    await call(root, { ...env, GSTACK_EVALS_DOCKER_BIN: writer }, fresh);
    expect(JSON.parse(readFileSync(join(fresh, "gskills-status.json"), "utf8")).egress).toEqual({ internal_network: null, probe: true });
    for (const [other, expected] of [[{ ...result, egress: false }, false], [{ ...result, egress: null }, null]] as const) {
      const next = join(root, "out-" + String(expected));
      const mixed = JSON.stringify({ exit_code: 0, calibration: { "claude-opus-5-5": result, "gpt-6.2-sol": other }, failures: [], spend: { sessions: 2 } });
      const w = join(root, "writer-" + String(expected) + ".sh");
      writeFileSync(w, "#!/bin/sh\n[ \"$1 $2\" = 'network create' ] && printf '%s' '" + mixed + "' > " + join(next, "calibration.json") + "\nexec " + bin + " \"$@\"\n");
      chmodSync(w, 0o755);
      await call(root, { ...env, GSTACK_EVALS_DOCKER_BIN: w }, next);
      expect(JSON.parse(readFileSync(join(next, "gskills-status.json"), "utf8")).egress.probe).toBe(expected);
    }
    const both = join(root, "both");
    const partial = JSON.stringify({ exit_code: 0, calibration: { "claude-opus-5-5": result, "gpt-6.2-sol": { ...result, egress: null } }, failures: [], spend: { sessions: 2 } });
    const w = join(root, "writer-both.sh");
    writeFileSync(w, "#!/bin/sh\n[ \"$1 $2\" = 'network create' ] && printf '%s' '" + partial + "' > " + join(both, "calibration.json") + " && printf '%s' '{\"calibration\":{\"egress\":true}}' > " + join(both, "verdict.json") + "\nexec " + bin + " \"$@\"\n");
    chmodSync(w, 0o755);
    await call(root, { ...env, GSTACK_EVALS_DOCKER_BIN: w }, both);
    expect(JSON.parse(readFileSync(join(both, "gskills-status.json"), "utf8")).egress.probe).toBeNull();
  });

  test("arm builds use the Docker client the call names, so they run on the daemon custody locks and cleans", async () => {
    const d = dir();
    const bin = join(d, "docker");
    writeFileSync(bin, "#!/bin/sh\necho \"$@\" >> " + join(d, "log") + "\nexit 1\n");
    chmodSync(bin, 0o755);
    const env = { ...process.env, GSKILLS_EVAL_RUNNER: runnerDir(), GSKILLS_EVAL_HOME: join(d, "home"), XDG_STATE_HOME: join(d, "xdg"), GSTACK_EVALS_DOCKER_BIN: bin };
    const arms = { skill: "tidy-notes", host: "claude" as const, arms: ["full" as const], gbrain: "v0", gskills: "HEAD", seed: d, edited: null };
    const first = await buildArms(arms, env).catch((e: Error) => e.message);
    const pin = /\((\/\S+) is missing\)/.exec(String(first))![1]!;
    mkdirSync(join(pin, ".."), { recursive: true });
    writeFileSync(pin, JSON.stringify({ tag: "gstack-evals-trial:fake", digest: "sha256:0" }));
    await expect(buildArms(arms, env)).rejects.toThrow(/E_IMAGE_STALE/);
    expect(readFileSync(join(d, "log"), "utf8")).toContain("gstack-evals-trial:fake");
    rmSync(join(d, "log"));
    const [log, error] = [console.log, console.error];
    console.log = console.error = () => {};
    await main(["doctor"], env).finally(() => Object.assign(console, { log, error }));
    expect(readFileSync(join(d, "log"), "utf8")).toContain("gstack-evals-trial:fake");
  });

  test("a state folder that is a link out of the root is refused like any other path outside it", async () => {
    const root = dir();
    mkdirSync(join(root, "home"));
    symlinkSync(dir(), join(root, "home", "state"));
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "xdg"), TMPDIR: root }, join(root, "out"));
    expect(r.exit).toBe(2);
    expect(r.lines[0]).toBe("E_CUSTODY_PATH");
  });

  test("a call that cannot take the daemon's lock leaves no Docker listing behind, so the folder is not held for custody-clean", async () => {
    const root = dir();
    const out = join(root, "out");
    const bin = join(root, "docker");
    writeFileSync(bin, "#!/bin/sh\ncase \"$1 $2\" in\n  'network create') exit 1;;\nesac\n");
    chmodSync(bin, 0o755);
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root, GSTACK_EVALS_DOCKER_BIN: bin }, out);
    expect(r.lines).toEqual(["E_CUSTODY_DOCKER", "SENT: 0"]);
    expect(existsSync(join(out, "gskills-docker-before.json"))).toBe(false);
  });

  test("the status file's egress fields come from this call only: a network record left by an earlier call is not read", async () => {
    const root = dir();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "gskills-network.json"), JSON.stringify({ internal: true }));
    writeFileSync(join(out, "verdict.json"), JSON.stringify({ calibration: { egress: true } }));
    const old = new Date(Date.now() - 3600_000);
    for (const f of ["gskills-network.json", "verdict.json"]) utimesSync(join(out, f), old, old);
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: dir() }, out);
    expect(r.lines).toEqual(["E_CUSTODY_PATH", "SENT: 0"]);
    expect(JSON.parse(readFileSync(join(out, "gskills-status.json"), "utf8")).egress).toEqual({ internal_network: null, probe: null });
  });

  test("an out folder outside the root writes nothing there", async () => {
    const root = dir();
    const out = join(dir(), "out");
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root }, out);
    expect(r.exit).toBe(2);
    expect(r.lines).toEqual(["E_CUSTODY_PATH"]);
    expect(existsSync(out)).toBe(false);
  });

  test("a state folder outside the root gets no lock or any other file", async () => {
    const root = dir();
    const home = join(dir(), "home");
    const r = await call(root, { GSKILLS_EVAL_HOME: home, XDG_STATE_HOME: join(root, "state"), TMPDIR: root }, join(root, "out"));
    expect(r.lines[0]).toBe("E_CUSTODY_PATH");
    expect(existsSync(home)).toBe(false);
  });

  test("a temp folder outside the root stops the call before any session, and the status file says so", async () => {
    const root = dir();
    const out = join(root, "out");
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: dir() }, out);
    expect(r.exit).toBe(2);
    expect(r.lines).toEqual(["E_CUSTODY_PATH", "SENT: 0"]);
    expect(JSON.parse(readFileSync(join(out, "gskills-status.json"), "utf8"))).toEqual({ schema_version: 1, stop: "E_CUSTODY_PATH", stage: "before-session", sessions: 0, sends: {}, sessions_total: 0, planned: null, egress: { internal_network: null, probe: null } });
  });

  test("a resume refused before it holds the out folder leaves the run's status file as its last call wrote it", async () => {
    const root = dir();
    const out = join(root, "out");
    mkdirSync(out);
    const before = JSON.stringify({ schema_version: 1, stop: null, stage: "after-session", sessions: 3, sends: { m: { t: 3 } }, sessions_total: 3, planned: null, egress: { internal_network: true, probe: true } });
    writeFileSync(join(out, "gskills-status.json"), before);
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: dir() }, out, ["--resume", out]);
    expect(r.lines).toEqual(["E_CUSTODY_PATH", "SENT: 0"]);
    expect(readFileSync(join(out, "gskills-status.json"), "utf8")).toBe(before);
  });

  test("a call refused early in a folder where another custody call has saved its Docker listing writes no status file there", async () => {
    const root = dir();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "gskills-docker-before.json"), "{}");
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: dir() }, out);
    expect(r.lines).toEqual(["E_CUSTODY_PATH", "SENT: 0"]);
    expect(existsSync(join(out, "gskills-status.json"))).toBe(false);
  });

  test("a folder holding the Docker listing of a call whose cleanup did not finish is refused until custody-clean runs", async () => {
    const root = dir();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "gskills-docker-before.json"), "{}");
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root }, out);
    expect(r.lines).toEqual(["E_CUSTODY_DOCKER", "SENT: 0"]);
    expect(readFileSync(join(out, "gskills-docker-before.json"), "utf8")).toBe("{}");
    expect(existsSync(join(out, "gskills-status.json"))).toBe(false);
  });

  test("a resume naming another folder than --out leaves the run in --out as it was", async () => {
    const root = dir();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "run.json"), "{}");
    writeFileSync(join(out, "gskills-status.json"), "kept");
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root }, out, ["--resume", join(root, "other")]);
    expect(r.lines).toEqual(["E_CUSTODY_PATH", "SENT: 0"]);
    expect(readFileSync(join(out, "gskills-status.json"), "utf8")).toBe("kept");
  });

  test("a fresh call refused at a folder that holds another run leaves that run's status as it was", async () => {
    const root = dir();
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "run.json"), "{}");
    writeFileSync(join(out, "gskills-status.json"), "kept");
    const r = await call(root, { GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: dir() }, out);
    expect(r.lines).toEqual(["E_CUSTODY_PATH", "SENT: 0"]);
    expect(readFileSync(join(out, "gskills-status.json"), "utf8")).toBe("kept");
  });
});

describe("custody: sends and budget", () => {
  const parts = (task: string) => [
    { name: "sessions opus", sessions: 4 },
    { name: "rerun stage opus", sessions: 4 },
    { name: "calibration opus", sessions: 9 },
    { name: "judge astra", sessions: task === "graded" ? 8 : 0 },
    { name: "usersim haiku", sessions: 0 },
  ];
  const planned = plannedSends(parts, ["graded", "plain"], [{ name: "sessions opus", sessions: 8 }, { name: "calibration opus", sessions: 6 }]);

  test("the plan's worst case is counted per model and task, with reruns, judge and calibration sessions included", () => {
    expect(planned).toEqual({ opus: { graded: 8, plain: 8, calibration: 6 }, astra: { graded: 8 } });
  });

  test("a model and task over its limit, or with no limit, stops the call; so does a spend cap missing or over the budget", () => {
    const c = { root: "/r", budgetUsd: 20, maxSends: { opus: { graded: 8, plain: 8, calibration: 6 }, astra: { graded: 8 } } };
    expect(custodyRefusal(c, planned, 20_000_000)).toBeNull();
    expect(custodyRefusal({ ...c, maxSends: { ...c.maxSends, opus: { graded: 8, plain: 7, calibration: 6 } } }, planned, 20_000_000)).toMatch(/^E_SENDS_OVER: .*opus plain 8>7$/);
    expect(custodyRefusal({ ...c, maxSends: { opus: c.maxSends.opus } }, planned, 20_000_000)).toMatch(/^E_SENDS_OVER: .*astra graded 8>0$/);
    expect(custodyRefusal(c, planned, null)).toMatch(/^E_OVER_BUDGET/);
    expect(custodyRefusal(c, planned, 20_000_001)).toMatch(/^E_OVER_BUDGET/);
  });

  test("on a resume, sessions the run already sent count against the limits too", () => {
    const c = { root: "/r", budgetUsd: 20, maxSends: { opus: { graded: 12, plain: 8, calibration: 12 }, astra: { graded: 8 } } };
    expect(custodyRefusal(c, planned, 20_000_000, { opus: { graded: 4, calibration: 6 } })).toBeNull();
    expect(custodyRefusal(c, planned, 20_000_000, { opus: { graded: 4, calibration: 7 } })).toMatch(/^E_SENDS_OVER: .*opus calibration 13>12$/);
    expect(custodyRefusal(c, planned, 20_000_000, { haiku: { plain: 1 } })).toMatch(/haiku plain 1>0/);
  });

  test("sessions sent are counted once per meter id from the proxy journal; judge and simulator sessions count against their task", () => {
    const req = (cell: object) => JSON.stringify({ kind: "request", cell });
    const journal = [
      req({ model: "opus", task: "graded", meter_id: "a" }),
      req({ model: "opus", task: "graded", meter_id: "a" }),
      req({ model: "opus", task: "graded", meter_id: "b" }),
      req({ model: "astra", task: "graded-judge", meter_id: "c" }),
      req({ model: "haiku", task: "plain-usersim", meter_id: "d" }),
      req({ model: "opus", task: "calibration-shell", meter_id: "e" }),
      JSON.stringify({ kind: "response", cell: { model: "opus", task: "plain", meter_id: "f" } }),
      '{"kind":"request","cell":{"model":"op',
    ].join("\n");
    expect(sentSessions(journal)).toEqual({ opus: { graded: 2, calibration: 1 }, astra: { graded: 1 }, haiku: { plain: 1 } });
    expect(sentSessions(journal, 2)).toEqual({ opus: { graded: 1, calibration: 1 }, astra: { graded: 1 }, haiku: { plain: 1 } });
    expect(sentSessions(journal + "\n" + req({ model: "opus", task: "graded", meter_id: "a" }), 8)).toEqual({});
  });

  test("the first session a call sends is counted, on a fresh journal and after earlier lines", () => {
    const line = (id: string) => JSON.stringify({ kind: "request", cell: { model: "opus", task: "t1", meter_id: id } }) + "\n";
    expect(sentSessions(line("a"), journalLines(""))).toEqual({ opus: { t1: 1 } });
    expect(sentSessions(line("a") + line("b") + line("c"), journalLines(line("a")))).toEqual({ opus: { t1: 2 } });
  });

  test.skipIf(!ready)("the runner's own plan still names its parts as the count reads them", async () => {
    const { plan } = await import(join(runnerDir(), "src/skill-eval/cli/dry-run.ts"));
    const call = { policy: { policy: { models: {} } }, models: ["opus"], arms: { arms: [{ name: "before" }, { name: "after" }], base: null }, trials: 2, parallel: 1, timeoutS: 60, judgeModel: "astra", usersimModel: "haiku" };
    const one = (id: string) => plan(call, [{ id, judge: id === "graded", interactive: id === "chat", timeout_s: 60 }]).parts;
    const all = plan(call, ["graded", "chat"].map((id) => ({ id, judge: id === "graded", interactive: id === "chat", timeout_s: 60 }))).parts;
    expect(plannedSends(one, ["graded", "chat"], all)).toEqual({ opus: { graded: 8, chat: 8, calibration: 6 }, astra: { graded: 8 }, haiku: { chat: 8 } });
  });
});

describe("custody: quiet output", () => {
  test("every code gskills-eval throws is one quiet output prints, and only failures count as the call's stop", () => {
    const src = readdirSync(join(import.meta.dir, "..", "..", "runner", "src")).map((f) => readFileSync(join(import.meta.dir, "..", "..", "runner", "src", f), "utf8")).join("\n");
    const thrown = [...new Set([...src.matchAll(/"(E_[A-Z0-9_]+):/g)].map((m) => m[1]!))];
    expect(thrown).toContain("E_INFRA_FAILURE");
    for (const code of thrown) expect(codeOf(code + ": x")).toBe(code);
    expect([stopOf("E_BUSY: x"), stopOf("CALIBRATION_SKILL the arm"), stopOf("NOT_REACHED: x"), stopOf("RECORD: /r")]).toEqual(["E_BUSY", "CALIBRATION_SKILL", undefined, undefined]);
  });

  test("only codes are printed: no message text, and no word a task or transcript could start a line with", () => {
    expect(quietLine("E_SENDS_OVER: the plan could send more sessions than --max-sends allows: opus sealed-task 8>7")).toBe("E_SENDS_OVER");
    expect(quietLine("CALIBRATION_SKILL the full arm never opened the skill\nCALIBRATION_SKILL fix: check the arm")).toBe("CALIBRATION_SKILL\nCALIBRATION_SKILL");
    expect(quietLine("RECORD: /r/out/record.json NO_GRADED_SESSIONS")).toBe("RECORD");
    expect(quietLine("PREFLIGHT: pass (12 steps; nothing was spent)")).toBe("PREFLIGHT");
    for (const text of ["NEVER delete the notes", "ok policy: opus", "  arm before = full", "round 1: task sealed-task", "TODO: rename", "RECORD the answer"]) expect(quietLine(text)).toBeNull();
  });

  test("a later line of a message prints only when it repeats the first line's code, so a code-shaped word inside a message is never printed", () => {
    expect(quietLine("E_SENDS_OVER: over\nTODO: rename the sealed task\nSECRET_TASK_NAME: x\nE_SENDS_OVER fix: lower --trials")).toBe("E_SENDS_OVER\nE_SENDS_OVER");
    expect(quietLine("NEGATIVE_UNVALIDATED: the negative arm was never checked")).toBe("NEGATIVE_UNVALIDATED");
  });

  test("a word shaped like a code prints nothing unless gskills-eval or the runner defines that code", () => {
    for (const text of ["E_SEALED_TASK_NAME: x", "CALIBRATION_ROUND_TWO notes", "E_ROUND"]) expect(quietLine(text)).toBeNull();
  });

  test("custody is asked for only by the flag itself, never by a value another flag takes", () => {
    expect(custodyRequested(["--skill", "x", "--custody", "/r"])).toBe(true);
    expect(custodyRequested(["--custody=/r"])).toBe(true);
    expect(custodyRequested(["--seed", "--custody", "--skill", "x"])).toBe(false);
    expect(custodyRequested(["--edited=--custody"])).toBe(false);
  });

  test("a usage error under custody prints only its code, never the usage text", async () => {
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (t: string) => lines.push(...String(t).split("\n"));
    const exit = await main(["skill-eval", "--custody", dir(), "--no-such-flag", "sealed-task-name"], { ...process.env }).finally(() => Object.assign(console, { log, error }));
    expect(exit).toBe(2);
    expect(lines.filter((l) => l !== "SENT: 0")).toEqual(["E_USAGE"]);
  });
});

describe("custody: Docker objects the call made are removed", () => {
  const fake = (state: Record<string, string>, fail = "") => {
    const d = dir();
    for (const [k, v] of Object.entries(state)) writeFileSync(join(d, k), v);
    const bin = join(d, "docker");
    writeFileSync(bin, "#!/bin/sh\nD=" + d + "\ncase \"$1 $2\" in\n  'ps -a') cat $D/containers;;\n  'network ls') cat $D/networks;;\n  'images --no-trunc') cat $D/images;;\n  *) echo \"$@\" >> $D/log; case \"$*\" in *" + (fail || "never-fails") + "*) exit 1;; esac;;\nesac\n");
    chmodSync(bin, 0o755);
    return { docker: dockerCli(bin), d };
  };

  test("the runner's containers and networks and the images that appeared during the call go, then the build cache; task-free images and other objects stay", () => {
    const { docker, d } = fake({ containers: "c0 gse-agent-old exited\n", networks: "n0 bridge\n", images: "i0 base:1\n" });
    const before = dockerSnapshot(docker)!;
    writeFileSync(join(d, "containers"), "c0 gse-agent-old exited\nc1 gse-proxy-a running\nc2 gse-agent-b exited\nc3 someone-else running\n");
    writeFileSync(join(d, "networks"), "n0 bridge\nn1 gse-trial-a\nn2 other-net\n");
    writeFileSync(join(d, "images"), "i0 base:1\ni1 gskills-eval-arm:0123456789abcdef-cal-1a2b\ni2 gskills-eval-arm:0123456789abcdef\ni3 gskills-eval-host:6ea1fd575fc216e6\ni4 <none>:<none>\ni5 gstack-evals-trial:c598a082b2a9e938\n");
    expect(dockerCleanup(docker, before, ["gskills-eval-arm:0123456789abcdef"])).toEqual([]);
    expect(readFileSync(join(d, "log"), "utf8").trim().split("\n")).toEqual(["rm -f c1", "rm -f c2", "network rm n1", "rmi -f i1", "rmi -f i4", "builder prune -af"]);
  });

  test("an arm image the call made but never named as task-free goes too, so a call that dies mid-build leaves no arm built from sealed inputs", () => {
    const { docker, d } = fake({ containers: "", networks: "", images: "i0 base:1\n" });
    const before = dockerSnapshot(docker)!;
    writeFileSync(join(d, "images"), "i0 base:1\ni2 gskills-eval-arm:0123456789abcdef\ni3 gskills-eval-host:6ea1fd575fc216e6\n");
    expect(dockerCleanup(docker, before)).toEqual([]);
    expect(readFileSync(join(d, "log"), "utf8").trim().split("\n")).toEqual(["rmi -f i2", "builder prune -af"]);
  });

  test("a listing that fails gives no inventory, so nothing is removed from a partial one", () => {
    const { docker, d } = fake({ containers: "", networks: "", images: "" }, "never-fails");
    writeFileSync(join(d, "docker"), "#!/bin/sh\necho \"$@\" >> " + join(d, "log") + "\nexit 1\n");
    expect(dockerSnapshot(docker)).toBeNull();
    expect(dockerCleanup(docker, { containers: [], networks: [], images: [] })).toEqual(["the Docker listing"]);
    expect(readFileSync(join(d, "log"), "utf8").split("\n").filter((l) => /^(rm|rmi|network rm|builder) /.test(l))).toEqual([]);
  });

  test("anything that could not be removed is reported, and a running runner container shows another run on the daemon", () => {
    const { docker, d } = fake({ containers: "c9 gse-agent-x running\n", networks: "", images: "" }, "rmi");
    const before = dockerSnapshot(docker)!;
    expect(runnerBusy(before)).toBe(1);
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef-cal-1a2b\n");
    expect(dockerCleanup(docker, before)).toEqual(["images gskills-eval-arm:0123456789abcdef-cal-1a2b"]);
  });
});

describe("custody: arms built from a custom seed or an edited folder", () => {
  test("their images are removed when the call ends even when they carry a tag that is otherwise kept", () => {
    const d = dir();
    for (const k of ["containers", "networks", "images"]) writeFileSync(join(d, k), "");
    const bin = join(d, "docker");
    writeFileSync(bin, "#!/bin/sh\nD=" + d + "\ncase \"$1 $2\" in\n  'ps -a') cat $D/containers;;\n  'network ls') cat $D/networks;;\n  'images --no-trunc') cat $D/images;;\n  *) echo \"$@\" >> $D/log;;\nesac\n");
    chmodSync(bin, 0o755);
    const docker = dockerCli(bin);
    const before = dockerSnapshot(docker)!;
    writeFileSync(join(d, "images"), "i2 gskills-eval-arm:0123456789abcdef\ni6 gskills-eval-arm:fedcba9876543210\n");
    expect(dockerCleanup(docker, before, ["gskills-eval-arm:fedcba9876543210"], ["gskills-eval-arm:0123456789abcdef"])).toEqual([]);
    expect(readFileSync(join(d, "log"), "utf8").trim().split("\n")).toEqual(["rmi -f i2", "builder prune -af"]);
  });
});

describe("custody: task ids", () => {
  test("ids the journal would read as a judge, user-simulator or calibration session are found, so their sends are not miscounted", () => {
    expect(ambiguousTaskIds(["tidy-judge", "notes-usersim", "calibration", "calibration-egress", "tidy-notes", "judge-notes", "usersim"])).toEqual(["tidy-judge", "notes-usersim", "calibration", "calibration-egress"]);
  });
});

describe("custody: custody-clean", () => {
  const setup = (fail = "", saved: object = {}, lock: string | null = "t1") => {
    const d = dir();
    const bin = lockingDocker(d, fail || "never-fails");
    if (lock !== null) holdLock(d, lock);
    const out = join(d, "out");
    mkdirSync(out);
    const dead = spawnSync("true").pid;
    writeFileSync(join(out, "gskills-docker-before.json"), JSON.stringify({ pid: dead, token: "t1", daemon: "daemon-1", before: { containers: [], networks: [], images: [] }, keep: [], drop: [], ...saved }));
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef-cal-1a2b\n");
    return async () => {
      const lines: string[] = [];
      const [log, error] = [console.log, console.error];
      console.log = console.error = (t: string) => lines.push(String(t));
      const exit = await main(["custody-clean", out], { ...process.env, GSTACK_EVALS_DOCKER_BIN: bin, GSKILLS_EVAL_HOME: join(d, "home") }).finally(() => Object.assign(console, { log, error }));
      return { exit, lines, log: logOf(d), left: existsSync(join(out, "gskills-docker-before.json")), locked: existsSync(join(d, "lock")) ? readFileSync(join(d, "lock", "token"), "utf8").trim() : null };
    };
  };

  test("a call that died is cleaned from its listing, the daemon is freed and the listing goes", async () => {
    const r = await setup()();
    expect(r.exit).toBe(0);
    expect(r.log).toEqual(["rmi -f i1", "builder prune -af", "network rm gskills-custody-lock"]);
    expect([r.left, r.locked]).toEqual([false, null]);
  });

  test("a listing whose process still runs is refused and nothing is removed", async () => {
    const child = spawn("sleep", ["30"]);
    try {
      const r = await setup("", { pid: child.pid })();
      expect(r.exit).toBe(2);
      expect(r.lines.join("\n")).toContain("E_CUSTODY_DOCKER");
      expect(r.log).toEqual([]);
      expect(r.left).toBe(true);
    } finally {
      child.kill();
    }
  });

  test("a listing taken on another Docker daemon is refused and nothing is removed", async () => {
    const r = await setup("", { daemon: "daemon-2" })();
    expect(r.exit).toBe(2);
    expect(r.lines.join("\n")).toContain("E_CUSTODY_DOCKER");
    expect(r.log).toEqual([]);
    expect(r.left).toBe(true);
  });

  test("the listing is kept while the lock network could not be removed, so the next call is still held back", async () => {
    const r = await setup("network rm")();
    expect(r.exit).toBe(2);
    expect(r.lines.join("\n")).toContain("E_CUSTODY_CLEANUP");
    expect(r.left).toBe(true);
  });

  test("a call killed before it held the daemon made nothing, so only its file goes and another call's live objects and lock stay", async () => {
    const r = await setup("", { before: null }, "t2")();
    expect(r.exit).toBe(0);
    expect(r.log).toEqual([]);
    expect([r.left, r.locked]).toEqual([false, "t2"]);
  });

  test("a call killed just after taking the lock made nothing yet, so the lock goes and nothing else", async () => {
    const r = await setup("", { before: null })();
    expect(r.exit).toBe(0);
    expect(r.log).toEqual(["network rm gskills-custody-lock"]);
    expect([r.left, r.locked]).toEqual([false, null]);
  });

  test("while another custody call holds the daemon, a listing from one that held it before is refused and nothing is removed", async () => {
    const r = await setup("", {}, "t2")();
    expect(r.exit).toBe(2);
    expect(r.lines.join("\n")).toContain("E_CUSTODY_DOCKER");
    expect(r.log).toEqual([]);
    expect([r.left, r.locked]).toEqual([true, "t2"]);
  });
});

describe("custody: custody-clean, older listings and a freed daemon", () => {
  const listing = (d: string, saved: object) => {
    const out = join(d, "out");
    mkdirSync(out);
    writeFileSync(join(out, "gskills-docker-before.json"), JSON.stringify({ pid: spawnSync("true").pid, daemon: "daemon-1", before: { containers: [], networks: [], images: [] }, drop: [], ...saved }));
    return out;
  };
  const clean = async (d: string, out: string, bin: string) => {
    const [log, error] = [console.log, console.error];
    console.log = console.error = () => {};
    const exit = await main(["custody-clean", out], { ...process.env, GSTACK_EVALS_DOCKER_BIN: bin, GSKILLS_EVAL_HOME: join(d, "home") }).finally(() => Object.assign(console, { log, error }));
    return { exit, log: logOf(d), left: existsSync(join(out, "gskills-docker-before.json")), locked: existsSync(join(d, "lock")) };
  };

  test("a listing and an unlabelled lock left by an older gskills-eval are cleaned and the lock freed", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    holdLock(d, "");
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\n");
    const r = await clean(d, listing(d, {}), bin);
    expect(r.exit).toBe(0);
    expect(r.log).toEqual(["rmi -f i1", "builder prune -af", "network rm gskills-custody-lock"]);
    expect([r.left, r.locked]).toEqual([false, false]);
  });

  test("on a freed daemon, nothing is removed while a call without --custody marks it", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\n");
    writeFileSync(join(d, "networks"), "n9 gskills-plain-0123\n");
    writeFileSync(join(d, "plain"), process.pid + " " + hostname() + "\n");
    const r = await clean(d, listing(d, { token: "t1", keep: [] }), bin);
    expect(r.exit).toBe(2);
    expect(r.log).toEqual(["network rm gskills-custody-lock"]);
    expect([r.left, r.locked]).toEqual([true, false]);
  });

  test("when the lock network can't be read, the recovery file is kept and nothing is removed", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    writeFileSync(join(d, "networks"), "n1 gskills-custody-lock\n");
    const r = await clean(d, listing(d, { token: "t1", before: null }), bin);
    expect(r.exit).toBe(2);
    expect(r.log).toEqual([]);
    expect(r.left).toBe(true);
  });

  test("when Docker can't be listed and no custody call is seen holding the daemon, the recovery file is kept and nothing is removed", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    const wrap = join(d, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\n[ \"$1\" = images ] && exit 1\nexec " + bin + " \"$@\"\n");
    chmodSync(wrap, 0o755);
    const r = await clean(d, listing(d, { token: "t1", before: null }), wrap);
    expect(r.exit).toBe(2);
    expect(r.log).toEqual([]);
    expect(r.left).toBe(true);
  });

  test("once the daemon is no longer held, others may have used it, so of the new images only arm images go", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\ni2 someones/app:latest\n");
    const r = await clean(d, listing(d, { token: "t1", keep: [] }), bin);
    expect(r.exit).toBe(0);
    expect(r.log).toEqual(["rmi -f i1", "builder prune -af", "network rm gskills-custody-lock"]);
    expect([r.left, r.locked]).toEqual([false, false]);
  });

  test("on a freed daemon, custody-clean holds the lock under its own token while it removes, and frees it afterwards", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    const wrap = join(d, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\n[ \"$1\" = rmi ] && cat " + join(d, "lock", "token") + " >> " + join(d, "held") + "\nexec " + bin + " \"$@\"\n");
    chmodSync(wrap, 0o755);
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\n");
    const r = await clean(d, listing(d, { token: "t1", keep: [] }), wrap);
    expect(r.exit).toBe(0);
    const held = existsSync(join(d, "held")) ? readFileSync(join(d, "held"), "utf8").trim() : "";
    expect(held).toMatch(/^[0-9a-f]{24}$/);
    expect([r.left, r.locked]).toEqual([false, false]);
  });

  test("when a custody call takes the daemon after custody-clean found it free, custody-clean stops and removes none of its objects", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    const wrap = join(d, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\n" + bin + " \"$@\"\nrc=$?\ncase \"$*\" in 'network inspect'*gskills-custody-lock) [ -e " + join(d, "raced") + " ] || { touch " + join(d, "raced") + "; mkdir " + join(d, "lock") + "; echo t9 > " + join(d, "lock", "token") + "; };; esac\nexit $rc\n");
    chmodSync(wrap, 0o755);
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\n");
    writeFileSync(join(d, "containers"), "c1 gse-trial-9 created\n");
    const out = listing(d, { token: "t1", keep: [] });
    const r = await clean(d, out, wrap);
    expect(r.exit).toBe(2);
    expect(r.log).toEqual([]);
    expect([r.left, readFileSync(join(d, "lock", "token"), "utf8").trim()]).toEqual([true, "t9"]);
  });

  test("a call without --custody that marks the daemon just before custody-clean takes the lock is seen, and nothing is removed", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    const wrap = join(d, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\ncase \"$*\" in 'network create'*gskills-custody-lock) echo 'n9 gskills-plain-0123' >> " + join(d, "networks") + "; echo '" + process.pid + " " + hostname() + "' > " + join(d, "plain") + ";; esac\nexec " + bin + " \"$@\"\n");
    chmodSync(wrap, 0o755);
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\n");
    const r = await clean(d, listing(d, { token: "t1", keep: [] }), wrap);
    expect(r.exit).toBe(2);
    expect(r.log).toEqual(["network rm gskills-custody-lock"]);
    expect([r.left, r.locked]).toEqual([true, false]);
  });

  test("when its cleanup fails, custody-clean keeps the lock and records its token in the file", async () => {
    const d = dir();
    const bin = lockingDocker(d, "rmi");
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\n");
    const out = listing(d, { token: "t1", keep: [] });
    const r = await clean(d, out, bin);
    expect(r.exit).toBe(2);
    expect(r.locked).toBe(true);
    expect(JSON.parse(readFileSync(join(out, "gskills-docker-before.json"), "utf8")).cleaner).toBe(readFileSync(join(d, "lock", "token"), "utf8").trim());
  });

  test("while one custody-clean works on an out folder, a second one, from any state folder, stops and removes nothing", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\n");
    const out = listing(d, { token: "t1", keep: [] });
    writeFileSync(join(out, "gskills-custody-clean.lock"), process.pid + " another-custody-clean");
    const r = await clean(d, out, bin);
    expect(r.exit).toBe(2);
    expect(r.log).toEqual([]);
    expect([r.left, r.locked]).toEqual([true, false]);
    writeFileSync(join(out, "gskills-custody-clean.lock"), spawnSync("true").pid + " a-dead-custody-clean");
    const next = await clean(d, out, bin);
    expect([next.exit, next.left, next.locked, existsSync(join(out, "gskills-custody-clean.lock"))]).toEqual([0, false, false, false]);
  });

  test("a lock that a custody-clean took and could not free is known as its own by the next custody-clean, which finishes and frees it", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    holdLock(d, "c1");
    writeFileSync(join(d, "images"), "i1 gskills-eval-arm:0123456789abcdef\ni2 someones/app:latest\n");
    const r = await clean(d, listing(d, { token: "t1", keep: [], cleaner: "c1" }), bin);
    expect(r.exit).toBe(0);
    expect(r.log).toEqual(["rmi -f i1", "builder prune -af", "network rm gskills-custody-lock"]);
    expect([r.left, r.locked]).toEqual([false, false]);
  });
});

describe.skipIf(!ready)("custody: other calls on the same daemon or out folder", () => {
  const custodyCall = async (root: string, bin: string, out = join(root, "out")) => {
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (t: string) => lines.push(String(t));
    const exit = await main(["skill-eval", "--skill", "tidy-notes", "--host", "claude", "--custody", root, "--max-sends", limits({}), "--budget", "5", "--out", out, "--ledger", join(root, "ledger.sqlite"), "--ledger-record", join(root, "record"), "--tasks", "/nonexistent/sealed-task-name/tasks.json"], { ...process.env, GSKILLS_EVAL_RUNNER: runnerDir(), GSTACK_EVALS_LEDGER: "", GSTACK_EVALS_LEDGER_RECORD: "", GSKILLS_EVAL_HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), TMPDIR: root, GSTACK_EVALS_DOCKER_BIN: bin }).finally(() => Object.assign(console, { log, error }));
    return { exit, lines, left: existsSync(join(out, "gskills-docker-before.json")) };
  };

  test("a custody call stops while a call without --custody marks the daemon, and clears the mark of one that died", async () => {
    const root = dir();
    const d = join(root, "docker");
    mkdirSync(d);
    const bin = lockingDocker(d);
    writeFileSync(join(d, "networks"), "n9 gskills-plain-0123\n");
    writeFileSync(join(d, "plain"), process.pid + " " + hostname() + "\n");
    const live = await custodyCall(root, bin);
    expect([live.exit, live.lines]).toEqual([2, ["E_CUSTODY_DOCKER", "SENT: 0"]]);
    expect([live.left, existsSync(join(d, "lock"))]).toEqual([false, false]);
    writeFileSync(join(d, "plain"), spawnSync("true").pid + " " + hostname() + "\n");
    const dead = await custodyCall(root, bin, join(root, "out2"));
    expect(logOf(d)).toContain("network rm gskills-plain-0123");
    expect(dead.lines[0]).not.toBe("E_CUSTODY_DOCKER");
  });

  test("a refusal after the daemon was held keeps the listing when the lock can't be freed, so custody-clean can still free it", async () => {
    const root = dir();
    const d = join(root, "docker");
    mkdirSync(d);
    const bin = lockingDocker(d, "network rm gskills-custody-lock");
    writeFileSync(join(d, "containers"), "c1 gse-trial-1 running\n");
    const r = await custodyCall(root, bin);
    expect([r.exit, r.lines]).toEqual([2, ["E_CUSTODY_CLEANUP", "SENT: 0"]]);
    expect([r.left, existsSync(join(d, "lock"))]).toEqual([true, true]);
  });

  test("when the lock can't be freed at the end, the status file is written again after that failure", async () => {
    const root = dir();
    const d = join(root, "docker");
    mkdirSync(d);
    const bin = lockingDocker(d, "network rm gskills-custody-lock");
    const out = join(root, "out");
    const wrap = join(root, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\n[ \"$1 $2\" = 'network rm' ] && rm -f " + join(out, "gskills-status.json") + "\nexec " + bin + " \"$@\"\n");
    chmodSync(wrap, 0o755);
    const r = await custodyCall(root, wrap, out);
    expect(r.exit).toBe(2);
    expect(r.lines).toContain("E_CUSTODY_CLEANUP");
    expect(existsSync(join(out, "gskills-status.json"))).toBe(true);
    expect(r.left).toBe(true);
  });
});

describe("custody: one call per Docker daemon", () => {
  test("only one custody call at a time can hold the daemon, only its own token frees it, and it is free again once released", () => {
    const d = dir();
    const docker = dockerCli(lockingDocker(d));
    expect(lockOwner(docker)).toBeNull();
    expect(lockDocker(docker, "a")).toBe(true);
    expect(lockOwner(docker)).toBe("a");
    expect(lockDocker(docker, "b")).toBe(false);
    expect(unlockDocker(docker, "b")).toBe(false);
    expect(unlockDocker(docker, "a")).toBe(true);
    expect(lockDocker(docker, "b")).toBe(true);
  });

  test("a plain call that can't mark a reachable daemon as in use refuses to run, so a custody call can't clean up under it", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    const wrap = join(d, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\ncase \"$*\" in 'network create'*gskills-plain-*) exit 1;; esac\nexec " + bin + " \"$@\"\n");
    chmodSync(wrap, 0o755);
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (t: string) => lines.push(String(t));
    const exit = await main(["clean"], { ...process.env, GSTACK_EVALS_DOCKER_BIN: wrap, GSKILLS_EVAL_HOME: join(d, "home") }).finally(() => Object.assign(console, { log, error }));
    expect(exit).toBe(2);
    expect(lines.join("\n")).toContain("E_CUSTODY_DOCKER");
    expect(logOf(d)).toEqual([]);
  });

  test("a plain call refuses when it can't mark the daemon even though Docker gives no daemon id, since the daemon's state is then unknown", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    const wrap = join(d, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\ncase \"$*\" in 'network create'*gskills-plain-*|info*) exit 1;; esac\nexec " + bin + " \"$@\"\n");
    chmodSync(wrap, 0o755);
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (t: string) => lines.push(String(t));
    const exit = await main(["clean"], { ...process.env, GSTACK_EVALS_DOCKER_BIN: wrap, GSKILLS_EVAL_HOME: join(d, "home") }).finally(() => Object.assign(console, { log, error }));
    expect(exit).toBe(2);
    expect(lines.join("\n")).toContain("E_CUSTODY_DOCKER");
    expect(logOf(d)).toEqual([]);
  });

  test("a marked plain call refuses when the lock network can't be inspected but Docker lists it, so a failed read never counts as no custody call", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    const wrap = join(d, "wrap.sh");
    writeFileSync(wrap, "#!/bin/sh\ncase \"$*\" in 'network inspect'*gskills-custody-lock) exit 1;; esac\nexec " + bin + " \"$@\"\n");
    chmodSync(wrap, 0o755);
    writeFileSync(join(d, "networks"), "n1 gskills-custody-lock\n");
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (t: string) => lines.push(String(t));
    const exit = await main(["clean"], { ...process.env, GSTACK_EVALS_DOCKER_BIN: wrap, GSKILLS_EVAL_HOME: join(d, "home") }).finally(() => Object.assign(console, { log, error }));
    expect(exit).toBe(2);
    expect(lines.join("\n")).toContain("E_CUSTODY_DOCKER");
    expect(logOf(d).filter((l) => !l.includes("gskills-plain-"))).toEqual([]);
  });

  test("a plain call, build or clean is refused while a custody call holds the daemon, so that call's cleanup never takes its objects", async () => {
    const d = dir();
    const bin = lockingDocker(d);
    holdLock(d, "t1");
    const env = { ...process.env, GSTACK_EVALS_DOCKER_BIN: bin, GSKILLS_EVAL_HOME: join(d, "home") };
    for (const argv of [["skill-eval", "--skill", "tidy-notes", "--host", "claude", "--dry-run"], ["build", "--skill", "tidy-notes", "--host", "claude"], ["clean"]]) {
      const lines: string[] = [];
      const [log, error] = [console.log, console.error];
      console.log = console.error = (t: string) => lines.push(String(t));
      const exit = await main(argv, env).finally(() => Object.assign(console, { log, error }));
      expect(exit).toBe(2);
      expect(lines.join("\n")).toContain("E_CUSTODY_DOCKER");
    }
    const log = logOf(d);
    expect(log.length).toBe(6);
    for (let i = 0; i < log.length; i += 2) expect([log[i]!.split(" ").at(-1), log[i + 1]]).toEqual([log[i + 1]!.split(" ").at(-1), "network rm " + log[i + 1]!.split(" ").at(-1)]);
    expect(log.every((l) => /gskills-plain-[0-9a-f]{24}$/.test(l))).toBe(true);
  });
});

describe("files gskills-eval writes are replaced, never written through", () => {
  test("a symlink at the name is replaced and its target left as it was", () => {
    const out = dir();
    const outside = join(dir(), "kept.json");
    writeFileSync(outside, "kept");
    symlinkSync(outside, join(out, "gskills-network.json"));
    replaceFile(join(out, "gskills-network.json"), "{}");
    expect(readFileSync(outside, "utf8")).toBe("kept");
    expect(readFileSync(join(out, "gskills-network.json"), "utf8")).toBe("{}");
    expect(() => readlinkSync(join(out, "gskills-network.json"))).toThrow();
  });

  test("a write that fails leaves the earlier file whole and no temp file beside it", () => {
    const out = dir();
    writeFileSync(join(out, "gskills-status.json"), "earlier");
    expect(() => replaceFile(join(out, "gskills-status.json"), 1n as unknown as string)).toThrow();
    expect(readFileSync(join(out, "gskills-status.json"), "utf8")).toBe("earlier");
    expect(readdirSync(out)).toEqual(["gskills-status.json"]);
  });
});

describe("custody: files the call writes replace a hard link instead of writing through it", () => {
  test("the status file and the saved task files", () => {
    const out = dir();
    const outside = join(dir(), "kept.json");
    writeFileSync(outside, "kept");
    linkSync(outside, join(out, "gskills-status.json"));
    writeStatus(out, { stop: null, stage: "before-session", sessions: 0, sends: {}, sessions_total: 0, planned: null, egress: { internal_network: null, probe: null } });
    mkdirSync(join(out, "gskills-tasks"));
    linkSync(outside, join(out, "gskills-tasks", "tasks.json"));
    const tasks = join(dir(), "tasks.json");
    writeFileSync(tasks, JSON.stringify({ tasks: [] }));
    saveTasks(out, snapshotTasks(tasks));
    expect(readFileSync(outside, "utf8")).toBe("kept");
    expect(readFileSync(join(out, "gskills-tasks", "tasks.json"), "utf8")).toBe(JSON.stringify({ tasks: [] }));
  });
});

describe("custody: egress and status", () => {
  test("the trial network counts as internal only when Docker says so", () => {
    const bin = (body: string) => {
      const f = join(dir(), "docker");
      writeFileSync(f, "#!/bin/sh\n" + body + "\n");
      chmodSync(f, 0o755);
      return f;
    };
    expect(networkInternal(bin("echo true"), "n")).toBe(true);
    expect(networkInternal(bin("echo false"), "n")).toBe(false);
    expect(networkInternal(bin("echo true; exit 1"), "n")).toBe(false);
  });

  test("the status file holds the stop, the stage, the sessions sent and the egress checks", () => {
    const out = dir();
    writeStatus(out, { stop: "E_SENDS_OVER", stage: "before-session", sessions: 0, sends: {}, sessions_total: 3, planned: { opus: { t: 9 } }, egress: { internal_network: null, probe: null } });
    expect(JSON.parse(readFileSync(join(out, "gskills-status.json"), "utf8"))).toEqual({ schema_version: 1, stop: "E_SENDS_OVER", stage: "before-session", sessions: 0, sends: {}, sessions_total: 3, planned: { opus: { t: 9 } }, egress: { internal_network: null, probe: null } });
  });

  test("preflight_probe journal lines stay separated from task sends and sessionCosts, CAP_STOP is recognized, and preflight.json counts as a run file", () => {
    const journal = [
      JSON.stringify({ kind: "request", reservation_id: "r1", call_kind: "preflight_probe", max_micros: 25_000, cell: { model: "claude-opus-5-5", task: "preflight_probe", arm: "preflight_probe", attempt: 1, trial: 0, meter_id: "pf-anth" } }),
      JSON.stringify({ kind: "outcome", reservation_id: "r1", call_kind: "preflight_probe", outcome: { kind: "spent", spent_micros: 420 } }),
      JSON.stringify({ kind: "request", reservation_id: "r2", call_kind: "preflight_probe", max_micros: 25_000, cell: { model: "gpt-6.3-astra", task: "preflight_probe", arm: "preflight_probe", attempt: 1, trial: 0, meter_id: "pf-oai" } }),
      JSON.stringify({ kind: "outcome", reservation_id: "r2", call_kind: "preflight_probe", outcome: { kind: "spent", spent_micros: 0 } }),
      JSON.stringify({ kind: "request", reservation_id: "r3", max_micros: 100_000, cell: { model: "claude-opus-5-5", task: "t1", arm: "before", attempt: 1, trial: 0, meter_id: "trial-1" } }),
      JSON.stringify({ kind: "outcome", reservation_id: "r3", outcome: { kind: "spent", spent_micros: 1200 } }),
    ].join("\n") + "\n";

    expect(sentSessions(journal)).toEqual({ "claude-opus-5-5": { t1: 1 } });
    expect(preflightJournalSummary(journal)).toEqual({ probes: 2, spent_micros: 420, unknown_micros: 0 });
    expect(ambiguousTaskIds(["normal-task", "preflight_probe", "preflight_probe-1"])).toEqual(["preflight_probe", "preflight_probe-1"]);

    expect(KNOWN_CODES.has("CAP_STOP")).toBe(true);
    expect(KNOWN_CODES.has("E_PREFLIGHT_GATE")).toBe(true);
    expect(KNOWN_CODES.has("E_PREFLIGHT_SELFTEST")).toBe(true);
    expect(KNOWN_CODES.has("E_PROVIDER_PREFLIGHT")).toBe(true);
    expect(KNOWN_CODES.has("E_LEASE_UNSETTLED")).toBe(true);
    expect(stopOf("CAP_STOP: preflight exceeded cap")).toBe("CAP_STOP");
    expect(stopOf("E_PROVIDER_PREFLIGHT: unauthorized")).toBe("E_PROVIDER_PREFLIGHT");

    const out = dir();
    mkdirSync(join(out, "proxy"), { recursive: true });
    writeFileSync(join(out, "proxy", "journal.ndjson"), journal);
    writeFileSync(join(out, "preflight.json"), JSON.stringify({ kind: "preflight_probe" }) + "\n");
    expect(runFiles(out)).toContain("preflight.json");
    const taskNamedProbe =
      journal +
      JSON.stringify({ kind: "request", reservation_id: "r4", max_micros: 25_000, cell: { model: "gpt-6.3-astra", task: "preflight_probe", arm: "before", attempt: 1, trial: 0, meter_id: "pf-task-only" } }) + "\n" +
      JSON.stringify({ kind: "outcome", reservation_id: "r4", outcome: { kind: "spent", spent_micros: 300 } }) + "\n";
    const costs = sessionCosts(taskNamedProbe);
    expect(costs.get("claude-opus-5-5 before t1 1 0")).toBe(1200);
    expect(costs.has("claude-opus-5-5 preflight_probe preflight_probe 1 0")).toBe(false);
    expect(costs.has("gpt-6.3-astra before preflight_probe 1 0")).toBe(false);
  });
});
