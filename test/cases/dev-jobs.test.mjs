import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const CASES = join(import.meta.dir, "..", "..", "cases");
const HEADING = "## Public practice jobs per skill";
const skills = readdirSync(CASES).filter((s) => statSync(join(CASES, s)).isDirectory() && readdirSync(join(CASES, s)).includes("dev"));

test("every public job parses and names itself, its skill and its task consistently", () => {
  for (const skill of skills) {
    for (const file of readdirSync(join(CASES, skill, "dev"))) {
      const job = JSON.parse(readFileSync(join(CASES, skill, "dev", file), "utf8"));
      expect(file).toBe(job.id + ".json");
      expect(job.skill).toBe(skill);
      expect(job.task.id).toBe(job.id);
      for (const value of Object.values(job.fixtures)) expect(Buffer.from(value, "base64").toString("base64")).toBe(value);
    }
  }
});

test("the README's count for each skill is the number of files in its dev folder", () => {
  const section = readFileSync(join(CASES, "README.md"), "utf8").split(HEADING)[1];
  expect(section).toBeDefined();
  const table = Object.fromEntries([...section.matchAll(/^\| ([a-z0-9-]+) \| (\d+) \|$/gm)].map((m) => [m[1], Number(m[2])]));
  expect(Object.keys(table).sort()).toEqual([...skills].sort());
  for (const skill of skills) expect(table[skill]).toBe(readdirSync(join(CASES, skill, "dev")).length);
});
