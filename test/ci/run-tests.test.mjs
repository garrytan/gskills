import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO, filesFor, leavesOut } from "../../tools/ci/install-files.mjs";
import { label, parts, pattern, readTimes, share, together } from "../../tools/ci/run-tests.mjs";

setDefaultTimeout(120_000);

const SCRIPT = path.join(REPO, "tools", "ci", "run-tests.mjs");
const none = () => [];
const matches = (part, name) => !pattern(part) || new RegExp(pattern(part)).test(name.replaceAll(" > ", " "));

// A small repository of its own with the runner, its times and the given test files.
function fixture(files, times) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gskills-run-tests-"));
  fs.mkdirSync(path.join(root, "tools", "ci"), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(root, "tools", "ci", "run-tests.mjs"));
  fs.writeFileSync(path.join(root, "tools", "ci", "test-times.json"), JSON.stringify(times));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return { root, run: (...args) => spawnSync(process.execPath, [path.join(root, "tools", "ci", "run-tests.mjs"), ...args], { cwd: root, encoding: "utf8" }) };
}

describe("running test files side by side", () => {
  test("every test belongs to exactly one part: named, new, renamed, kept together, or with pattern characters in its name", () => {
    const times = { "a.test.mjs": { rest: 3, slow: { "slow one": 20, "group > slow (two) [x] $5.*": 15, "chain > second": 9, "small": 2, "smaller": 1 } } };
    const all = parts(["a.test.mjs"], times, { blocks: () => ["chain"] });
    const names = ["slow one", "slow one more", "group > slow (two) [x] $5.*", "group > slow two", "small", "smaller", "chain > first", "chain > second", "chain > brand new", "chained", "renamed", "group > new"];
    for (const name of names) expect([name, all.filter((p) => matches(p, name)).length]).toEqual([name, 1]);
    for (const name of ["chain > first", "chain > second", "chain > brand new"]) expect(label(all.find((p) => matches(p, name)))).toBe("a.test.mjs (chain > )");
    expect(all.find((p) => matches(p, "small"))).toBe(all.find((p) => matches(p, "smaller")));
    expect(parts(["new.test.mjs"], times, { blocks: none })).toMatchObject([{ file: "new.test.mjs", except: [] }]);
  });

  test("the install tests split over any number of machines without losing, repeating or leaving out a part", () => {
    for (const gbrain of ["stable", "none"]) {
      const files = filesFor(gbrain);
      const all = parts(files, readTimes());
      expect([...new Set(all.filter((p) => p.except).map((p) => p.file))].sort()).toEqual(files);
      for (const count of [1, 3, 8]) {
        const shards = share(all, count);
        expect(shards).toHaveLength(count);
        const ids = shards.flatMap((s) => s.parts).map((p) => p.file + "\0" + (p.only ?? "")).sort();
        expect(ids).toEqual(all.map((p) => p.file + "\0" + (p.only ?? "")).sort());
        expect(share([...all].reverse(), count)).toEqual(shards);
        const loads = shards.map((s) => s.seconds);
        expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(Math.max(...all.map((p) => p.seconds)));
      }
    }
    expect(() => share(parts(["a"], {}, { blocks: none }), 2)).toThrow("every shard needs at least one");
    expect(() => share([], 0)).toThrow("at least 1");
  });

  test("install.test.mjs keeps its steps together", () => {
    expect(together("test/install/install.test.mjs")).toEqual(["install for claude-code", "install for codex"]);
  });

  const TESTS = 'import { describe, expect, test } from "bun:test";\n';
  test("a run reports every test once, and one that was renamed or added since it was timed still runs", () => {
    const { root, run } = fixture({
      "test/a.test.mjs": TESTS + 'test("slow", () => {});\ntest("renamed", () => {});\ntest("added", () => {});\ndescribe("g", () => test("nested", () => {}));\n',
      "test/skips.test.mjs": TESTS + 'test.skip("slow skip", () => {});\ntest("other", () => {});\n',
      "test/rest.test.mjs": TESTS + 'test("timed", () => {});\ntest.skip("skipped rest", () => {});\n',
      "test/long.test.mjs": TESTS + 'test("longer than five seconds", () => Bun.sleep(5200));\n',
    }, { "test/a.test.mjs": { rest: 1, slow: { slow: 30, "old name": 30, "g > nested": 30 } }, "test/skips.test.mjs": { rest: 1, slow: { "slow skip": 30 } }, "test/rest.test.mjs": { rest: 1, slow: { timed: 30 } } });
    try {
      const r = run("test");
      expect(r.status, r.stdout + r.stderr).toBe(0);
      for (const name of ["slow", "renamed", "added", "g > nested", "other", "timed", "longer than five seconds"]) expect([name, r.stdout.split("\n").filter((l) => l.startsWith("(pass) " + name)).length]).toEqual([name, 1]);
      const shards = ["1/2", "2/2"].map((s) => run("--shard", s, "test").stdout).join("\n");
      expect(shards.split("\n").filter((l) => l.startsWith("(pass)"))).toHaveLength(7);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("tests named in a --leave-out list don't run, and every other one does, a renamed one too", () => {
    const { root, run } = fixture({
      "test/a.test.mjs": TESTS + 'test("slow", () => {});\ntest("also slow", () => {});\ntest("quick", () => {});\ntest("renamed since", () => {});\ndescribe("g", () => test("nested", () => {}));\n',
      "test/b.test.mjs": TESTS + 'test("slow", () => {});\n',
      "list.json": JSON.stringify({ "test/a.test.mjs": ["slow", "quick", "g > nested", "old name"] }),
    }, { "test/a.test.mjs": { rest: 1, slow: { slow: 30, "also slow": 30, "g > nested": 30 } } });
    try {
      const r = run("--leave-out", "list.json", "test");
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout.split("\n").filter((l) => l.startsWith("(pass)")).map((l) => l.replace(/ \[.*/, "")).sort()).toEqual(["(pass) also slow", "(pass) renamed since", "(pass) slow"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the list for the oldest GBrain names timed tests of files that use GBrain, none of them in a block that stays together", () => {
    const list = leavesOut("floor-small"), times = readTimes();
    expect(Object.keys(list).length).toBeGreaterThan(0);
    for (const [file, names] of Object.entries(list)) {
      expect(filesFor("floor-small")).toContain(file);
      expect(names.filter((n) => !(n in times[file].slow) || together(file).some((block) => n.startsWith(block + " > ")))).toEqual([]);
    }
    for (const gbrain of ["floor", "stable", "newest", "none"]) expect(leavesOut(gbrain)).toEqual({});
  });

  test("what comes after -- goes to bun", () => {
    const { root, run } = fixture({ "test/a.test.mjs": TESTS + 'test("told", () => { if (TOLD !== "yes") throw new Error("not told"); });\n' }, {});
    try {
      expect(run("test").status).toBe(1);
      expect(run("test", "--", '--define=TOLD="yes"').status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failing test, a file that doesn't load, a file without tests and a wrong name each fail the run and are named", () => {
    const { root, run } = fixture({
      "test/bad/fails.test.mjs": TESTS + 'test("fine", () => {});\ntest("broken", () => expect(1).toBe(2));\n',
      "test/load/load.test.mjs": 'import "./missing.mjs";\n',
      "test/empty/empty.test.mjs": "export {};\n",
      "test/exit/exit.test.mjs": TESTS + 'test("leaves", () => process.exit(0));\ntest("never runs", () => {});\n',
      "test/good/good.test.mjs": TESTS + 'test("fine", () => {});\n',
    }, { "test/bad/fails.test.mjs": { rest: 1, slow: { broken: 30 } } });
    try {
      expect(run("test/good").status).toBe(0);
      const bad = run("test/bad", "test/good");
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain("::error file=test/bad/fails.test.mjs::broken");
      for (const dir of ["load", "empty", "exit"]) {
        const r = run("test/" + dir);
        expect([dir, r.status]).toEqual([dir, 1]);
        expect(r.stdout).toContain("::error::test/" + dir + "/" + dir + ".test.mjs");
      }
      for (const args of [["test/none"], [], ["--shard", "3/2", "test/good"], ["--at-once", "0", "test/good"], ["--wrong", "test/good"]]) expect([args, run(...args).status]).toEqual([args, 1]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
