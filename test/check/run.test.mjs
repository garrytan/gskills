import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { tree, CONTRACT, seed } from "./_import.mjs";

const RUN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tools", "check", "run.mjs");
const cli = (args) => spawnSync(process.execPath, [RUN, ...args], { encoding: "utf8" });

test("the CLI exits 0 on a clean tree and 1 with path:line output on findings", () => {
  const clean = tree({ "gskills.json": CONTRACT, "README.md": "# demo\n" });
  expect(cli(["--root", clean]).status).toBe(0);
  const dirty = tree({ "gskills.json": CONTRACT, "skills/demo/SKILL.md": "# demo\n[x](missing.md)\n" });
  const r = cli(["--root", dirty, "--only", "link-closure"]);
  expect(r.status).toBe(1);
  expect(r.stdout).toContain("skills/demo/SKILL.md:2  link-closure");
});

test("allow.json suppresses a confirmed finding only with a reason", () => {
  const root = tree({ "gskills.json": CONTRACT, "skills/demo/SKILL.md": "[x](missing.md)\n", "tools/check/allow.json": JSON.stringify([{ rule: "link-closure", path: "skills/demo/SKILL.md", reason: "target is generated during the build" }]) });
  expect(cli(["--root", root, "--only", "link-closure"]).status).toBe(0);
  writeFileSync(join(root, "tools/check/allow.json"), JSON.stringify([{ rule: "link-closure", path: "skills/demo/SKILL.md" }]));
  expect(cli(["--root", root, "--only", "link-closure"]).status).not.toBe(0);
});

test("unknown options and rules are usage errors", () => {
  expect(cli(["--nope"]).status).toBe(2);
  expect(cli(["--only", "no-such-rule"]).status).toBe(2);
});

test("--list-keys prints the keys each skill reads", () => {
  const root = tree({ "gskills.json": CONTRACT, "skills/demo/SKILL.md": "---\nname: demo\ndescription: A demo skill that reads one key.\n---\n", "skills/demo/a.mjs": "process.env.DEMO_KEY;\n" });
  expect(JSON.parse(cli(["--root", root, "--list-keys"]).stdout)).toEqual({ demo: ["DEMO_KEY"] });
});

test("the repository itself passes every check", () => {
  const r = cli(["--root", join(dirname(RUN), "..", "..")]);
  expect(r.stdout).toBe("");
  expect(r.status).toBe(0);
}, 90_000);
