import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const readme = readFileSync(join(ROOT, "runner", "README.md"), "utf8");

test("the README's example spend cap funds one arm-balanced round of the call it shows", () => {
  const opus = Number(readme.match(/\$(\d+\.\d+) for a Claude Opus 5\.5 session/)![1]);
  const example = readme.match(/--tasks (\S+tasks\.json) --model claude-opus-5-5 .*--spend-cap (\d+(?:\.\d+)?)/)!;
  const tasks = JSON.parse(readFileSync(join(ROOT, example[1]!), "utf8")).length;
  const arms = readme.match(/`--arms` defaults to `([^`]+)`/)![1]!.split(",").length;
  expect(Number(example[2])).toBeGreaterThanOrEqual(tasks * arms * opus);
});

test("the README's worked cost example adds up", () => {
  const m = readme.match(/a call with (\d+) tasks and (\d+) arms needs a spend\s+cap and a ledger line item of at least \$(\d+(?:\.\d+)?)/)!;
  const opus = Number(readme.match(/\$(\d+\.\d+) for a Claude Opus 5\.5 session/)![1]);
  expect(Number(m[3])).toBeGreaterThanOrEqual(Number(m[1]) * Number(m[2]) * opus);
});
