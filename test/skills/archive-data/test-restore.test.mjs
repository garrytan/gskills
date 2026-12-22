import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { archive } from "../../../skills/archive-data/scripts/archive.mjs";
import { sweep } from "../../../skills/archive-data/scripts/test-restore.mjs";
import { fakeRestic } from "./fake-restic.mjs";

setDefaultTimeout(30_000);
const SCRIPT = join(import.meta.dir, "../../../skills/archive-data/scripts/archive.mjs");
const OLD_ID = "0dd0".repeat(16), NEW_ID = "beef".repeat(16);

// A restic that never finishes a restore while SLOW is set: it keeps writing files until something stops it.
const RESTIC = `#!/bin/bash
echo "$*" >> "$STATE/calls"
case "$1" in
  backup)
    for p in "\${@: -2}"; do echo "$p"; done > "$STATE/paths"
    echo '{"message_type":"summary","snapshot_id":"${NEW_ID}"}' ;;
  snapshots) echo '[{"id":"${NEW_ID}","paths":["'"$(head -1 "$STATE/paths")"'"]}]' ;;
  restore)
    [ "$2" = ${NEW_ID} ] || { echo "Fatal: no matching ID found" >&2; exit 1; }
    [ -n "$FAIL" ] && { echo x > "$4/partial"; echo "Fatal: network timeout" >&2; exit 1; }
    while read -r p; do mkdir -p "$4$(dirname "$p")"; cp -pR "$p" "$4$p"; done < "$STATE/paths"
    [ -z "$SLOW" ] && exit 0
    [ "$SLOW" = stubborn ] && trap '' INT TERM
    if [ "$SLOW" = helper ]; then
      (trap '' INT TERM; echo $BASHPID > "$STATE/restic.pid"; i=0; while :; do echo secret > "$4/partial-$i"; i=$((i+1)); sleep 0.02; done) &
      trap 'exit 1' INT; while :; do sleep 0.02; done
    fi
    mkdir "$4/locked"; echo secret > "$4/locked/file"; chmod 500 "$4/locked"
    echo $$ > "$STATE/restic.pid"
    i=0; while :; do echo secret > "$4/partial-$i"; i=$((i+1)); sleep 0.02; done ;;
esac
`;

let root, shed, stages, records, state, started;
const KEYS = ["GSKILLS_HOME", "GSKILLS_ARCHIVE_MANIFEST", "GSKILLS_ARCHIVE_STAGE_DIR", "RESTIC_REPOSITORY", "RESTIC_PASSWORD_FILE"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "test-restore-")));
  for (const k of KEYS) delete process.env[k];
  process.env.GSKILLS_HOME = join(root, "gs");
  process.env.RESTIC_REPOSITORY = join(root, "repo");
  process.env.RESTIC_PASSWORD_FILE = join(root, "pw");
  shed = join(root, "data", "shed");
  stages = join(root, "stages");
  records = join(root, "gs", "archive", "test-restores");
  state = join(root, "state");
  for (const d of [shed, stages, state, join(root, "bin")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(shed, "a.txt"), "hello");
  writeFileSync(join(root, "bin", "restic"), RESTIC, { mode: 0o755 });
  started = [];
});
afterEach(() => {
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  for (const pid of started) try { process.kill(pid, "SIGKILL"); } catch {}
  spawnSync("chmod", ["-R", "u+rwx", root]);
  rmSync(root, { recursive: true, force: true });
});

const env = (extra) => ({ ...process.env, STATE: state, SLOW: "", FAIL: "", PATH: join(root, "bin") + ":" + process.env.PATH, ...extra });
const RUN = () => ["--path", shed, "--id", "shed", "--stage-dir", stages, "--run"];
const cli = (args, extra) => { const r = spawnSync("node", [SCRIPT, ...args], { encoding: "utf8", env: env(extra), timeout: 30_000 }); return { code: r.status, out: JSON.parse(r.stdout) }; };
const calls = () => readFileSync(join(state, "calls"), "utf8").trim().split("\n");
const restores = () => calls().filter((c) => c.startsWith("restore")).map((c) => c.split(" ")[1]);
const stageNames = () => readdirSync(stages).filter((n) => n.startsWith("verify-"));
const recordFiles = () => (existsSync(records) ? readdirSync(records) : []);
const manifest = () => readFileSync(join(root, "gs", "archive", "manifest.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const alive = (pid) => { try { process.kill(pid, 0); return !/^\d+ \(.*\) Z/s.test(existsSync("/proc/" + pid + "/stat") ? readFileSync("/proc/" + pid + "/stat", "utf8") : ""); } catch { return false; } };
async function until(what, ok, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) if (ok()) return;
  throw new Error("timed out waiting until " + what);
}

// Starts archive.mjs and returns once restic is in the middle of writing the test restore.
async function midRestore(args = RUN(), slow = "1", extra = {}) {
  const child = spawn("node", [SCRIPT, ...args], { env: env({ ...extra, SLOW: slow }), stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const ended = new Promise((r) => child.once("close", (code, signal) => r({ code, signal, out, err, stages: stageNames() })));
  const pidFile = join(state, "restic.pid");
  await until("restic is writing files", () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim());
  const restic = Number(readFileSync(pidFile, "utf8"));
  const file = recordFiles().find((n) => n.endsWith(".json"));
  const rec = JSON.parse(readFileSync(join(records, file), "utf8"));
  started.push(child.pid, restic, rec.watcher.pid);
  await until("part of the restore is on disk", () => existsSync(join(rec.stage, "data", "partial-3")));
  return { child, ended, restic, watcher: rec.watcher.pid, stage: rec.stage };
}

function bystander() {
  const dir = join(stages, "verify-Abc123");
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "mine.txt"), "keep me");
  return () => expect(readFileSync(join(dir, "data", "mine.txt"), "utf8")).toBe("keep me");
}

describe("the test restore uses only the snapshot this run made", () => {
  const withOlder = async (summary) => {
    const fake = fakeRestic();
    expect((await archive({ path: shed, id: "older", run: true }, { run: fake.run })).ok).toBe(true);
    const older = fake.calls.length;
    const run = (cmd, args) => { const r = fake.run(cmd, args); return args[0] === "backup" ? { ...r, stdout: summary } : r; };
    const r = await archive({ path: shed, id: "shed", run: true }, { run });
    return { r, restored: fake.calls.slice(older).filter((c) => c[1] === "restore").map((c) => c[2]) };
  };

  for (const [what, id] of Object.entries({ missing: undefined, null: null, empty: "", "the word latest": "latest", "a path in latest": "latest:/etc", "an option": "--target", "a path": "../../repo", "too short": "c0ffee", "not hex": "zzzzzzzz", "a number": 12345678, "several ids": "c0ffee01 c0ffee02" })) {
    test("fails without restoring anything when the id is " + what, async () => {
      const { r, restored } = await withOlder(JSON.stringify({ message_type: "summary", snapshot_id: id }));
      expect(r.ok).toBe(false);
      expect(r.error).toContain("usable snapshot id");
      expect(restored).toEqual([]);
      expect(manifest().map((m) => m.id)).toEqual(["older"]);
    });
  }

  test("fails without restoring anything when restic prints no summary", async () => {
    const { r, restored } = await withOlder("not json\n");
    expect(r.error).toContain("usable snapshot id");
    expect(restored).toEqual([]);
  });

  test("an id the repository doesn't have is tried once and never replaced by the older snapshot", async () => {
    const { r, restored } = await withOlder(JSON.stringify({ message_type: "summary", snapshot_id: OLD_ID }));
    expect(r).toMatchObject({ ok: false, verified: false, snapshot: OLD_ID });
    expect(r.error).toContain("test restore failed");
    expect(restored).toEqual([OLD_ID]);
  });
});

describe("the test restore is deleted", () => {
  test("after a good check, which runs nothing it restored", () => {
    const canary = join(root, "canary");
    mkdirSync(join(shed, ".git", "hooks"), { recursive: true });
    for (const f of ["run.sh", ".git/hooks/post-checkout"]) writeFileSync(join(shed, f), "#!/bin/sh\ntouch " + canary + "\n", { mode: 0o755 });
    const { code, out } = cli(RUN());
    expect([code, out.verified, out.snapshot]).toEqual([0, true, NEW_ID]);
    expect(restores()).toEqual([NEW_ID]);
    expect([stageNames(), recordFiles(), existsSync(canary)]).toEqual([[], [], false]);
  });

  test("after restic fails partway", () => {
    const { code, out } = cli(RUN(), { FAIL: "1" });
    expect([code, out.verified]).toEqual([1, false]);
    expect(out.error).toContain("test restore failed (network)");
    expect([restores(), stageNames(), recordFiles()]).toEqual([[NEW_ID], [], []]);
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    test("before the script exits on " + signal, async () => {
      const safe = bystander();
      const r = await midRestore();
      expect(lstatSync(r.stage).mode & 0o777).toBe(0o700);
      r.child.kill(signal);
      const end = await r.ended;
      expect(end.signal).toBe(signal);
      expect(end.err).toContain("the test restore was deleted");
      expect(end.stages).toEqual(["verify-Abc123"]);
      expect([recordFiles(), alive(r.restic)]).toEqual([[], false]);
      safe();
    });
  }

  for (const [slow, also] of [["1", ""], ["stubborn", ", even if restic ignores being asked to stop"], ["helper", ", even if restic stops but a program it started keeps writing"]]) {
    test("after a hard kill in the middle of a restore" + also, async () => {
      const safe = bystander();
      const r = await midRestore(RUN(), slow);
      r.child.kill("SIGKILL");
      expect((await r.ended).signal).toBe("SIGKILL");
      await until("the watcher has cleaned up", () => !existsSync(r.stage) && !recordFiles().length && !alive(r.watcher));
      expect(alive(r.restic)).toBe(false);
      await Bun.sleep(100);
      expect(stageNames()).toEqual(["verify-Abc123"]);
      expect(readFileSync(join(shed, "a.txt"), "utf8")).toBe("hello");
      safe();
    });
  }

  test("when only the watcher is hard-killed, and the check fails", async () => {
    const r = await midRestore();
    process.kill(r.watcher, "SIGKILL");
    const end = await r.ended;
    expect(end.code).toBe(1);
    expect(JSON.parse(end.out)).toMatchObject({ ok: false, verified: false });
    expect([end.stages, recordFiles(), alive(r.restic)]).toEqual([[], [], false]);
  });

  test("at the next --run when everything was hard-killed at once, and not while restic is still writing", async () => {
    const safe = bystander();
    const r = await midRestore();
    process.kill(r.child.pid, "SIGSTOP");
    process.kill(r.watcher, "SIGKILL");
    process.kill(r.child.pid, "SIGKILL");
    await r.ended;
    expect(existsSync(r.stage)).toBe(true);
    expect(cli(RUN()).out.leftovers_removed).toBeUndefined();
    expect(existsSync(r.stage)).toBe(true);
    process.kill(r.restic, "SIGKILL");
    await until("restic is gone", () => !alive(r.restic));
    const { code, out } = cli(["--path", shed, "--id", "shed-2", "--stage-dir", join(root, "elsewhere"), "--run"]);
    expect([code, out.leftovers_removed]).toEqual([0, [r.stage]]);
    expect([stageNames(), recordFiles()]).toEqual([["verify-Abc123"], []]);
    safe();
  });
});

const treeOf = (dir) => spawnSync("sh", ["-c", 'cd "$1" && find . -exec ls -ld {} + && find . -type f -exec cksum {} +', "sh", dir], { encoding: "utf8" }).stdout;

describe("what an interrupted check leaves behind", () => {
  async function interrupted() {
    const umask = process.umask(0);
    try {
      chmodSync(join(shed, "a.txt"), 0o666);
      const r = await midRestore();
      process.kill(r.child.pid, "SIGSTOP");
      for (const pid of [r.watcher, r.child.pid, r.restic]) process.kill(pid, "SIGKILL");
      await r.ended;
      await until("restic is gone", () => !alive(r.restic));
      return r.stage;
    } finally { process.umask(umask); }
  }

  test("only the owner can read the leftover files", async () => {
    const stage = await interrupted();
    const modes = [stage, join(stage, "data"), join(stage, ".gskills-test-restore"), records, ...recordFiles().map((n) => join(records, n))].map((p) => (lstatSync(p).mode & 0o777).toString(8));
    expect(modes).toEqual(["700", "700", "600", "700", "600"]);
    if (process.getuid() !== 0 && spawnSync("sudo", ["-n", "-u", "nobody", "true"]).status === 0) {
      spawnSync("chmod", ["755", root, stages]);
      expect(spawnSync("sudo", ["-n", "-u", "nobody", "ls", stages]).status).toBe(0);
      expect(spawnSync("sudo", ["-n", "-u", "nobody", "ls", join(stage, "data")]).status).not.toBe(0);
      expect(spawnSync("sudo", ["-n", "-u", "nobody", "cat", join(stage, "data", shed, "a.txt")]).status).not.toBe(0);
    }
  });

  test("the next --run names every leftover folder by its path, whether it deletes it or not", async () => {
    const deleted = await interrupted();
    const lost = join(stages, "verify-Lost01"), damaged = join(stages, "verify-Harm01");
    for (const [d, token] of [[lost, "cd"], [damaged, "ef"]]) { mkdirSync(join(d, "data"), { recursive: true }); writeFileSync(join(d, ".gskills-test-restore"), token.repeat(16)); }
    const badRecord = join(records, "ef".repeat(16) + ".json");
    writeFileSync(badRecord, "{");
    const { out } = cli(RUN());
    expect(out.leftovers_removed).toEqual([deleted]);
    expect(out.leftovers_kept.map((k) => k.path).sort()).toEqual([badRecord, damaged, lost].sort());
    expect([existsSync(deleted), existsSync(lost), existsSync(damaged)]).toEqual([false, true, true]);
  });

  test("cleaning up never touches another backup", async () => {
    const repo = join(root, "repo"), other = join(root, "other-repo"), copy = join(stages, "verify-Copy01");
    for (const d of [repo, other, copy]) { mkdirSync(join(d, "snapshots"), { recursive: true }); writeFileSync(join(d, "snapshots", OLD_ID), "an older backup"); }
    const stage = await interrupted();
    symlinkSync(other, join(stage, "data", "other-repo"));
    writeFileSync(join(root, "gs", "archive", "manifest.jsonl"), JSON.stringify({ id: "older", snapshot: OLD_ID, verified: true }) + "\n");
    const before = [repo, other, copy].map(treeOf), record = manifest()[0];
    writeFileSync(join(state, "calls"), "");
    const { out } = cli(RUN());
    expect([out.ok, out.leftovers_removed]).toEqual([true, [stage]]);
    expect([repo, other, copy].map(treeOf)).toEqual(before);
    expect(manifest()[0]).toEqual(record);
    expect(calls().map((c) => c.split(" ")[0])).toEqual(["backup", "check", "restore"]);
    expect(restores()).toEqual([NEW_ID]);
  });
});

const PID1 = ["--user", "--map-root-user", "--pid", "--fork", "--kill-child", "--mount-proc"];
const container = process.platform === "linux" && spawnSync("unshare", [...PID1, "true"]).status === 0;
describe.skipIf(!container)("as the first process in a container", () => {
  test("a good check passes and leaves nothing", () => {
    const r = spawnSync("unshare", [...PID1, "node", SCRIPT, ...RUN()], { encoding: "utf8", env: env(), timeout: 30_000 });
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, verified: true });
    expect([r.status, stageNames(), recordFiles()]).toEqual([0, [], []]);
  });

  test("a terminate signal still cleans up and exits as a failure", async () => {
    const child = spawn("unshare", [...PID1, "node", SCRIPT, ...RUN()], { env: env({ SLOW: "1" }), stdio: "ignore" });
    started.push(child.pid);
    const ended = new Promise((r) => child.once("close", (code) => r(code)));
    await until("restic is writing files", () => existsSync(join(state, "restic.pid")));
    const [inner] = readFileSync("/proc/" + child.pid + "/task/" + child.pid + "/children", "utf8").trim().split(" ").map(Number);
    process.kill(inner, "SIGTERM");
    expect(await ended).toBe(143);
    expect([stageNames(), recordFiles()]).toEqual([[], []]);
  });

  test("files left by a killed container are listed, not deleted", async () => {
    const child = spawn("unshare", [...PID1, "node", SCRIPT, ...RUN()], { env: env({ SLOW: "1" }), stdio: "ignore" });
    started.push(child.pid);
    const ended = new Promise((r) => child.once("close", r));
    await until("restic is writing files", () => existsSync(join(state, "restic.pid")));
    child.kill("SIGKILL");
    await ended;
    const [name] = stageNames();
    const { code, out } = cli(RUN());
    expect([code, out.leftovers_kept]).toEqual([0, [{ path: join(stages, name), why: expect.stringContaining("another container") }]]);
    expect(stageNames()).toEqual([name]);
  });
});

// Runs the script's macOS branch here: it asks sysctl and never reads /proc.
describe("the process checks used on macOS", () => {
  const mac = { NODE_OPTIONS: "--import=data:text/javascript,Object.defineProperty(process,'platform',{value:'darwin'})" };
  const stub = (name, body) => writeFileSync(join(root, "bin", name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  beforeEach(() => stub("sysctl", "echo 11111111-2222-3333-4444-555555555555"));

  test("a good check passes and leaves nothing", () => {
    const { code, out } = cli(RUN(), mac);
    expect([code, out.verified, stageNames(), recordFiles()]).toEqual([0, true, [], []]);
  });

  for (const signal of ["SIGINT", "SIGKILL"]) {
    test("the folder is deleted after " + signal, async () => {
      const r = await midRestore(RUN(), "1", mac);
      expect(JSON.parse(readFileSync(join(records, recordFiles()[0]), "utf8"))).toMatchObject({ boot: "11111111-2222-3333-4444-555555555555", pids: null, owner: { start: null } });
      r.child.kill(signal);
      await r.ended;
      await until("the folder is gone", () => !existsSync(r.stage) && !recordFiles().length);
      expect(alive(r.restic)).toBe(false);
    });
  }

  test("the folder is deleted only after a program restic started has stopped", async () => {
    const r = await midRestore(RUN(), "helper", mac);
    r.child.kill("SIGKILL");
    await until("the folder is gone", () => !existsSync(r.stage));
    expect(alive(r.restic)).toBe(false);
  });

  test("a sweep keeps the folder when sysctl fails or prints an error", async () => {
    stub("sysctl", "echo sysctl: unknown oid; exit 1");
    const r = await midRestore(RUN(), "1", mac);
    for (const pid of [r.child.pid, r.watcher, r.restic]) process.kill(pid, "SIGSTOP");
    for (const pid of [r.restic, r.watcher, r.child.pid]) process.kill(pid, "SIGKILL");
    await r.ended;
    expect(cli(RUN(), mac).out.leftovers_kept).toEqual([{ path: r.stage, why: expect.stringContaining("won't say whether it restarted") }]);
    expect(existsSync(r.stage)).toBe(true);
  });

  test("a sweep keeps the folder while restic runs, even if sysctl says the machine restarted", async () => {
    const r = await midRestore(RUN(), "1", mac);
    process.kill(r.child.pid, "SIGSTOP");
    process.kill(r.watcher, "SIGKILL");
    process.kill(r.child.pid, "SIGKILL");
    await r.ended;
    stub("sysctl", "echo 99999999-2222-3333-4444-555555555555");
    cli(RUN(), mac);
    expect(existsSync(r.stage)).toBe(true);
    process.kill(r.restic, "SIGKILL");
    await until("restic is gone", () => !alive(r.restic));
    expect(cli(["--path", shed, "--id", "shed-2", "--stage-dir", stages, "--run"], mac).out.leftovers_removed).toEqual([r.stage]);
  });
});

describe("--remove", () => {
  const REMOVE = () => ["--remove", "shed", "--stage-dir", stages];

  test("still deletes only after its own test restore of the recorded snapshot", () => {
    cli(RUN());
    expect(cli(REMOVE(), { FAIL: "1" }).out).toMatchObject({ ok: false, error: expect.stringContaining("the local copy stays") });
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
    expect(cli(REMOVE()).out).toMatchObject({ ok: true, removed: true });
    expect([existsSync(shed), stageNames(), restores()]).toEqual([false, [], [NEW_ID, NEW_ID, NEW_ID]]);
  });

  test("keeps the local copy when it's stopped or hard-killed during the test restore", async () => {
    cli(RUN());
    for (const signal of ["SIGINT", "SIGKILL"]) {
      rmSync(join(state, "restic.pid"), { force: true });
      const r = await midRestore(REMOVE());
      r.child.kill(signal);
      await r.ended;
      await until("the test restore is gone", () => !existsSync(r.stage));
      expect(readFileSync(join(shed, "a.txt"), "utf8")).toBe("hello");
      expect(manifest().some((m) => m.removed)).toBe(false);
    }
  });
});

describe("the sweep deletes only folders this tool made and nothing uses", () => {
  const token = "ab".repeat(16);
  const gone = () => ({ pid: spawnSync("true").pid, start: "1" });
  // A leftover from a dead run, as the script records it. `change` edits the record.
  function leftover(change = {}) {
    const stage = join(stages, "verify-Left01");
    mkdirSync(join(stage, "data"), { recursive: true });
    writeFileSync(join(stage, "data", "secret"), "x");
    writeFileSync(join(stage, ".gskills-test-restore"), token + "\n");
    mkdirSync(records, { recursive: true });
    const linux = process.platform === "linux";
    const rec = { tool: "gskills archive-data test restore", token, stage, ino: String(lstatSync(stage, { bigint: true }).ino), host: hostname(), boot: linux ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : spawnSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).stdout.trim(), pids: linux ? spawnSync("readlink", ["/proc/self/ns/pid"], { encoding: "utf8" }).stdout.trim() : null, owner: gone(), watcher: gone(), restic: gone(), ...change };
    writeFileSync(join(records, token + ".json"), JSON.stringify(rec));
    return stage;
  }
  const keeps = (stage, why) => {
    const r = sweep(records);
    expect(r.removed).toEqual([]);
    expect(r.kept).toEqual(why ? [{ path: stage, why: expect.stringContaining(why) }] : []);
    expect(readFileSync(join(stage, "data", "secret"), "utf8")).toBe("x");
  };

  test("a dead run's folder goes, and what its links point to stays", () => {
    const outside = join(root, "outside");
    mkdirSync(outside, { mode: 0o500 });
    const stage = leftover();
    symlinkSync(outside, join(stage, "data", "link"));
    symlinkSync(join(shed, "a.txt"), join(stage, "data", "file-link"));
    expect(sweep(records)).toEqual({ removed: [stage], kept: [] });
    expect([existsSync(stage), recordFiles(), lstatSync(outside).mode & 0o777, readFileSync(join(shed, "a.txt"), "utf8")]).toEqual([false, [], 0o500, "hello"]);
  });

  test("after a restart, a new process with the old id doesn't protect it", () => {
    const stage = leftover({ boot: "an earlier start", owner: { pid: process.pid, start: null } });
    expect(sweep(records).removed).toEqual([stage]);
  });

  test("a process with a reused id doesn't protect it, but the process that made it does", () => {
    keeps(leftover({ owner: { pid: process.pid, start: null } }));
    leftover({ owner: { pid: process.pid, start: "not this process" } });
    expect(sweep(records).removed).toHaveLength(1);
  });

  test("a folder made by process 1 of a stopped machine goes", () => {
    const stage = leftover({ boot: "an earlier start", owner: { pid: 1, start: "1" } });
    expect(sweep(records).removed).toEqual([stage]);
  });

  test("a folder with no record stays, whatever it's called", () => {
    const stage = leftover();
    rmSync(join(records, token + ".json"));
    keeps(stage);
  });

  test("a folder another machine or container made stays", () => {
    keeps(leftover({ boot: "elsewhere", host: "another-host" }), "another machine");
    if (process.platform !== "linux") return;
    keeps(leftover({ pids: "pid:[1]" }), "another container");
    keeps(leftover({ pids: "pid:[1]", boot: null }), "won't say whether it restarted");
  });

  test("a folder that lost its marker, or holds other files, stays", () => {
    const stage = leftover();
    writeFileSync(join(stage, "notes.txt"), "mine");
    keeps(stage, "didn't put there");
    rmSync(join(stage, "notes.txt"));
    writeFileSync(join(stage, ".gskills-test-restore"), "cd".repeat(16));
    keeps(stage, "marker");
  });

  test("a different folder or a link at the recorded path stays", () => {
    const stage = leftover();
    renameSync(stage, stage + ".moved");
    symlinkSync(stage + ".moved", stage);
    keeps(stage, "something else");
    rmSync(stage);
    spawnSync("cp", ["-R", stage + ".moved", stage]);
    keeps(stage, "something else");
  });

  test("a record that can't be read or names some other folder deletes nothing", () => {
    const stage = leftover();
    const file = join(records, token + ".json");
    for (const bad of ["", "{", JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), stage: shed })]) {
      writeFileSync(file, bad);
      expect(sweep(records)).toEqual({ removed: [], kept: [{ path: file, why: expect.stringContaining("can't be read") }] });
    }
    expect([existsSync(join(stage, "data", "secret")), existsSync(join(shed, "a.txt"))]).toEqual([true, true]);
  });
});
