import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseEntity, log, pending, done, rotate, check, setEnabled, main } from "../../../skills/brain-enrichment-pipeline/scripts/backlog.mjs";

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

test("main rejects unknown flags, missing flag values, and invalid --days", () => {
  const path = fresh();
  const o = console.log, e = console.error; console.log = () => {}; console.error = () => {};
  try {
    expect(main(["done", "--log", path, "abc", "--page", "companies/acme.md"])).toBe(2);
    expect(main(["log", "--log", path, "--source", "s", "--summary", "z", "--bogus", "1"])).toBe(2);
    expect(main(["rotate", "--log", path, "--days", "nope"])).toBe(2);
    expect(main(["rotate", "--log", path, "--days", "-5"])).toBe(2);
    expect(main(["done", "--log", path])).toBe(2);
  } finally { console.log = o; console.error = e; }
});

test("log stores --ref provenance and done --entity tracks per-entity completion", () => {
  const path = fresh();
  const t = new Date("2026-01-10T10:00:00Z");
  const id = log(path, { source: "web search", ref: "https://example.com/acme", summary: "Jordan joined Acme", entities: [parseEntity("company:Acme"), parseEntity("person:Jordan Lee")], now: t }).logged;
  const p1 = pending(path);
  expect(p1.length).toBe(2);
  expect(p1[0].summaries[0]).toContain("https://example.com/acme");
  expect(done(path, [id], { entity: "company:Acme", pages: ["companies/acme.md"], now: t })).toEqual({ marked: 0, partial: 1 });
  expect(() => done(path, [id], { entity: "company:Other", now: t })).toThrow(/not found/);
  const p2 = pending(path);
  expect(p2.length).toBe(1);
  expect(p2[0].slug).toBe("jordan-lee");
  expect(done(path, [id], { entity: "person:jordan-lee", pages: ["people/jordan-lee.md"], now: t })).toEqual({ marked: 1 });
  expect(pending(path)).toEqual([]);
});

test("passive log enforces enabled marker, secrets are rejected, and --skip-reason persists", () => {
  const path = fresh();
  expect(log(path, { source: "web", summary: "x", passive: true }).skipped).toBeTruthy();
  setEnabled(path, true);
  const id = log(path, { source: "web", summary: "x", passive: true }).logged;
  expect(id).toBeTruthy();
  setEnabled(path, false);
  expect(log(path, { source: "web", summary: "y", passive: true }).skipped).toBeTruthy();
  const fakeTok = ["gh", "p_", "a1b2c3d4e5".repeat(4)].join("");
  expect(() => log(path, { source: "web", summary: "token " + fakeTok })).toThrow(/refusing to log/);
  expect(done(path, [id], { skipReason: "duplicate fact" })).toEqual({ marked: 1 });
  const saved = JSON.parse(readFileSync(path, "utf8").trim());
  expect(saved.skip_reason).toBe("duplicate fact");
});
