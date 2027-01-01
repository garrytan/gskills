import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

setDefaultTimeout(60_000);

const TOOL = path.resolve(import.meta.dir, "..", "..", "tools", "ci", "side-by-side.mjs");
const run = (...commands) => spawnSync("node", [TOOL, ...commands], { encoding: "utf8", timeout: 30_000 });

test("commands that all pass pass, and each shows what it printed", () => {
  const r = run("echo one", "echo two >&2; echo $((1 + 2))");
  expect(r.status).toBe(0);
  for (const line of ["one", "two", "3"]) expect(r.stdout.split("\n")).toContain(line);
});

test("one failure fails the run, is named, and the others still end", () => {
  const r = run("false | cat; echo not reached", "sleep 0.5; echo ended", "kill -9 $$");
  expect(r.status).toBe(1);
  expect(r.stdout).toContain("::error::false | cat; echo not reached failed (exit 1)");
  expect(r.stdout).toContain("::error::kill -9 $$ failed (SIGKILL)");
  expect(r.stdout.split("\n")).toContain("ended");
  expect(r.stdout.split("\n")).not.toContain("not reached");
  expect(run().status).toBe(2);
});
