import { describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_SECONDS, REPO, SECONDS, WITHOUT_GBRAIN, discover, filesFor, partition, verify } from "../../tools/ci/install-shards.mjs";

setDefaultTimeout(120_000);

const SCRIPT = path.join(REPO, "tools", "ci", "install-shards.mjs");
const cli = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO, encoding: "utf8" });
const onDisk = () => fs.readdirSync(path.join(REPO, "test", "install"), { recursive: true }).filter((f) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(f)).map((f) => "test/install/" + f).sort();

describe("install test shards", () => {
  test("discovery finds every test file under test/install and nothing else", () => {
    expect(discover()).toEqual(onDisk());
    expect(discover()).toContain("test/install/openclaw.test.mjs");
    expect(discover()).not.toContain("test/install/helpers.mjs");
  });

  for (const count of [1, 2, 3, 4, 5, 6, 8]) {
    test("with " + count + " shards every file runs exactly once", () => {
      const files = discover();
      const shards = partition(files, count);
      expect(shards.length).toBe(count);
      expect(verify(files, shards)).toEqual([]);
      expect(shards.flatMap((s) => s.files).sort()).toEqual(files);
    });
  }

  test("the command line prints every file exactly once for stable, and only the files that use GBrain for the other versions", () => {
    const print = (count, ...args) => {
      const printed = [];
      for (let k = 1; k <= count; k++) {
        const r = cli(["--of", String(count), "--shard", String(k), ...args]);
        expect(r.status).toBe(0);
        const lines = r.stdout.split("\n").filter(Boolean);
        if (!args.includes("--without-gbrain")) expect(lines.length).toBeGreaterThan(0);
        printed.push(...lines.map((l) => l.replace(/^\.\//, "")));
      }
      expect(new Set(printed).size).toBe(printed.length);
      return printed.sort();
    };
    const uses = onDisk().filter((f) => !WITHOUT_GBRAIN.includes(f));
    for (const count of [1, 3, 4, 6, 8]) {
      expect([...print(count, "--gbrain", "stable"), ...print(count, "--gbrain", "stable", "--without-gbrain")].sort()).toEqual(onDisk());
      for (const gbrain of ["floor", "newest"]) {
        expect(print(count, "--gbrain", gbrain)).toEqual(uses);
        expect(print(count, "--gbrain", gbrain, "--without-gbrain")).toEqual([]);
      }
    }
  });

  test("the list of files that run without GBrain names real files, and a new file isn't on it", () => {
    expect(WITHOUT_GBRAIN.filter((f) => !onDisk().includes(f))).toEqual([]);
    expect(filesFor("floor", ["test/install/brand-new.test.mjs"])).toEqual(["test/install/brand-new.test.mjs"]);
  });

  test("a new test file with no measured time, in any name bun runs or any subfolder, still lands in a shard", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-shards-"));
    try {
      fs.mkdirSync(path.join(root, "test", "install", "fixtures"), { recursive: true });
      fs.mkdirSync(path.join(root, "test", "install", "node_modules"), { recursive: true });
      const added = ["test/install/brand-new.test.mjs", "test/install/fixtures/nested.test.mjs", "test/install/typed_test.ts", "test/install/other.spec.js"];
      for (const f of [...Object.keys(SECONDS), ...added]) fs.writeFileSync(path.join(root, f), "");
      for (const f of ["test/install/helpers.mjs", "test/install/fixtures/SKILL.md", "test/install/node_modules/dep.test.mjs", "test/install/test.mjs"]) fs.writeFileSync(path.join(root, f), "");
      const files = discover(root);
      expect(files).toEqual([...Object.keys(SECONDS), ...added].sort());
      const shards = partition(files, 4);
      expect(verify(files, shards)).toEqual([]);
      const holder = shards.find((s) => s.files.includes("test/install/brand-new.test.mjs"));
      expect(holder.seconds).toBeGreaterThanOrEqual(DEFAULT_SECONDS);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the split is the same every time, and no two shards differ by more than the largest file", () => {
    const files = discover();
    const biggest = Math.max(...files.map((f) => SECONDS[f] ?? DEFAULT_SECONDS));
    for (const count of [4, 6, 8]) {
      const a = partition(files, count);
      const b = partition([...files].reverse(), count);
      expect(a).toEqual(b);
      const loads = a.map((s) => s.seconds);
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(biggest);
    }
  });

  test("verify reports drops, duplicates, strays and empty shards", () => {
    const files = ["test/install/a.test.mjs", "test/install/b.test.mjs", "test/install/c.test.mjs"];
    expect(verify(files, [{ files: ["test/install/a.test.mjs", "test/install/b.test.mjs"] }, { files: [] }])).toEqual([
      "shard 2 has no files",
      "test/install/c.test.mjs is in no shard",
    ]);
    expect(verify(files, [{ files: ["test/install/a.test.mjs", "test/install/b.test.mjs"] }, { files: ["test/install/b.test.mjs", "test/install/c.test.mjs", "test/install/z.test.mjs"] }])).toEqual([
      "test/install/b.test.mjs is in shards 1 and 2",
      "test/install/z.test.mjs is in a shard but not on disk",
    ]);
  });

  test("bad shard counts and shard numbers are refused", () => {
    expect(() => partition(["test/install/a.test.mjs"], 2)).toThrow("every shard needs at least one");
    expect(() => partition(["test/install/a.test.mjs"], 0)).toThrow("at least 1");
    expect(cli(["--of", "4", "--shard", "5"]).status).not.toBe(0);
    expect(cli(["--of", "4", "--shard", "0"]).status).not.toBe(0);
    expect(cli(["--of", "x"]).status).not.toBe(0);
    expect(cli(["--of", "4", "--shard", "1", "--gbrain", "old"]).status).not.toBe(0);
  });
});
