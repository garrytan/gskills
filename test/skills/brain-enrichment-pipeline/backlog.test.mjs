import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseEntity, log, pending, done, rotate, check, main } from "../../../skills/brain-enrichment-pipeline/scripts/backlog.mjs";

const fresh = () => join(mkdtempSync(join(tmpdir(), "backlog-")), "backlog.jsonl");

test("parseEntity accepts known types and makes a slug", () => {
  expect(parseEntity("person:Jordan Lee")).toEqual({ type: "person", name: "Jordan Lee", slug: "jordan-lee" });
  expect(() => parseEntity("vendor:Acme")).toThrow();
  expect(parseEntity("concept:Web3: the future")).toEqual({ type: "concept", name: "Web3: the future", slug: "web3-the-future" });
  expect(parseEntity("person:Jordan Lee:jlee").slug).toBe("jlee");
  expect(parseEntity("concept:Notes:../../escape").slug).toBe("notes-escape");
  expect(() => parseEntity("person:张伟")).toThrow();
  expect(parseEntity("person:张伟:zhang-wei").slug).toBe("zhang-wei");
});

test("log appends, skips the same data within a day, and pending groups by entity", () => {
  const path = fresh();
  const t = new Date("2026-01-10T10:00:00Z");
  log(path, { source: "web search", summary: "Acme opened a second office", entities: [parseEntity("company:Acme")], dataHash: "h1", now: t });
  expect(log(path, { source: "web search", summary: "again", dataHash: "h1", now: new Date("2026-01-10T12:00:00Z") }).skipped).toBeTruthy();
  log(path, { source: "notes", summary: "Jordan Lee joined Acme", entities: [parseEntity("company:Acme"), parseEntity("person:Jordan Lee")], now: new Date("2026-01-10T13:00:00Z") });
  const brain = mkdtempSync(join(tmpdir(), "notes-"));
  mkdirSync(join(brain, "companies"));
  writeFileSync(join(brain, "companies", "acme.md"), "# Acme");
  const p = pending(path, brain);
  expect(p[0]).toMatchObject({ slug: "acme", page: "companies/acme.md", exists: true });
  expect(p[0].ids.length).toBe(2);
  expect(p[1]).toMatchObject({ slug: "jordan-lee", exists: false });
});

test("done marks entries, rotate archives old processed ones, check counts corrupt lines", () => {
  const path = fresh();
  const id = log(path, { source: "s", summary: "x", now: new Date("2026-01-01T00:00:00Z") }).logged;
  log(path, { source: "s", summary: "y", now: new Date("2026-03-01T00:00:00Z") });
  expect(done(path, [id], { pages: ["companies/acme.md"], now: new Date("2026-01-02T00:00:00Z") })).toEqual({ marked: 1 });
  expect(rotate(path, { days: 30, now: new Date("2026-03-02T00:00:00Z") })).toEqual({ archived: 1, kept: 1 });
  expect(readdirSync(join(path, "..")).some((f) => f.includes("archive-2026-03"))).toBe(true);
  appendFileSync(path, "{broken\n");
  expect(check(path, { now: new Date("2026-03-02T00:00:00Z") })).toMatchObject({ unprocessed: 1, corruptLines: [2], oldestUnprocessedHours: 24 });
  rotate(path, { days: 30, now: new Date("2026-03-02T00:00:00Z") });
  expect(check(path, { now: new Date("2026-03-02T00:00:00Z") }).corruptLines.length).toBe(1);
});

test("without --log the backlog goes under GSKILLS_HOME", () => {
  const home = mkdtempSync(join(tmpdir(), "gskills-home-"));
  const o = console.log; console.log = () => {};
  try {
    expect(main(["log", "--source", "s", "--summary", "z", "--entity", "person:Sam Park"], { env: { GSKILLS_HOME: home } })).toBe(0);
  } finally { console.log = o; }
  expect(existsSync(join(home, "enrichment", "backlog.jsonl"))).toBe(true);
});

test("main runs the commands and refuses bad input", () => {
  const path = fresh();
  const o = console.log, e = console.error; console.log = () => {}; console.error = () => {};
  try {
    expect(main(["log", "--log", path, "--source", "s", "--summary", "z", "--entity", "person:Sam Park"])).toBe(0);
    expect(main(["pending", "--log", path], { env: {} })).toBe(0);
    expect(main(["log", "--log", path, "--source", "s"])).toBe(2);
    expect(main(["nope"])).toBe(2);
  } finally { console.log = o; console.error = e; }
  expect(existsSync(path)).toBe(true);
});

test("an entry logged after a cut-off line stays readable", () => {
  const path = join(mkdtempSync(join(tmpdir(), "backlog-")), "backlog.jsonl");
  log(path, { source: "chat", summary: "first", entities: [] });
  appendFileSync(path, '{"id":"half","ts":"2026');
  log(path, { source: "chat", summary: "after the cut", entities: [] });
  expect(check(path)).toMatchObject({ entries: 2, corruptLines: [2] });
  const lines = readFileSync(path, "utf8").trim().split("\n");
  expect(lines.length).toBe(3);
  expect(JSON.parse(lines[2]).summary).toBe("after the cut");
  expect(lines[1]).toBe('{"id":"half","ts":"2026');
});
