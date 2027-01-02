import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GBRAIN, REPO, WITHOUT_GBRAIN, discover, filesFor } from "../../tools/ci/install-files.mjs";

setDefaultTimeout(120_000);

const SCRIPT = path.join(REPO, "tools", "ci", "install-files.mjs");
const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO, encoding: "utf8" });
const onDisk = () => fs.readdirSync(path.join(REPO, "test", "install"), { recursive: true }).filter((f) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(f)).map((f) => "test/install/" + f).sort();

describe("which install test files run where", () => {
  test("discovery finds every test file under test/install and nothing else", () => {
    expect(discover()).toEqual(onDisk());
    expect(discover()).toContain("test/install/openclaw.test.mjs");
    expect(discover()).not.toContain("test/install/helpers.mjs");
  });

  test("the command line prints every file once across stable and none, and the files that use GBrain for the other versions", () => {
    const print = (gbrain) => {
      const r = cli(gbrain);
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim().split("\n");
    };
    expect([...print("stable"), ...print("none")].sort()).toEqual(onDisk());
    expect(print("none")).toEqual(onDisk().filter((f) => WITHOUT_GBRAIN.includes(f)));
    for (const gbrain of ["floor", "floor-small", "newest"]) expect(print(gbrain)).toEqual(print("stable"));
    expect(cli("old").status).not.toBe(0);
    expect(cli().status).not.toBe(0);
  });

  test("the list of files that run without GBrain names real files, and a new file isn't on it", () => {
    expect(WITHOUT_GBRAIN.filter((f) => !onDisk().includes(f))).toEqual([]);
    for (const gbrain of GBRAIN) expect(filesFor(gbrain, ["test/install/brand-new.test.mjs"])).toEqual(gbrain === "none" ? [] : ["test/install/brand-new.test.mjs"]);
  });

  test("a new test file is found under any name bun runs and in any subfolder", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-files-"));
    try {
      for (const dir of ["fixtures", "node_modules"]) fs.mkdirSync(path.join(root, "test", "install", dir), { recursive: true });
      const added = ["test/install/brand-new.test.mjs", "test/install/fixtures/nested.test.mjs", "test/install/other.spec.js", "test/install/typed_test.ts"];
      for (const f of [...added, "test/install/helpers.mjs", "test/install/fixtures/SKILL.md", "test/install/node_modules/dep.test.mjs", "test/install/test.mjs"]) fs.writeFileSync(path.join(root, f), "");
      expect(discover(root)).toEqual(added);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
