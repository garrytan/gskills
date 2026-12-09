import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, distance, guard, namesFromDir, soundKey } from "../../../skills/phonetic-name-guard/scripts/name-guard.mjs";

describe("phonetic-name-guard", () => {
  test("misheard surnames share a sound-alike key", () => {
    expect(soundKey("Example")).toBe(soundKey("Eksample"));
    expect(soundKey("Sample")).toBe(soundKey("Sampull"));
    expect(soundKey("Phillips")).toBe(soundKey("Filips"));
    expect(soundKey("Nakamura")).not.toBe(soundKey("Okafor"));
  });

  test("counts swapped letters as one edit", () => {
    expect(distance("exampel", "example")).toBe(1);
    expect(distance("brian", "brain")).toBe(1);
  });

  test("flags a misheard name and explains why", () => {
    const m = guard("Ann Eksample", ["Ann Example", "Ben Okafor", "Maria Nakamura"]);
    expect(m.map((x) => x.name)).toEqual(["Ann Example"]);
    expect(m[0].reasons).toContain("surname-sound-alike");
    expect(m[0].reasons).toContain("same-first-name");
  });

  test("first names must agree, allowing short forms and sound-alikes", () => {
    expect(compare("Rob Sample", "Robert Sampull")?.reasons).toContain("first-name-short-form");
    expect(compare("Jordyn Okafor", "Jordan Okafor")?.reasons).toEqual(["same-surname", "first-name-close-spelling"]);
    expect(compare("Shawn Okafor", "Sean Okafor")?.reasons).toEqual(["same-surname", "first-name-sound-alike"]);
    expect(compare("Lena Sample", "Marcus Sampull")).toBeNull();
    expect(compare("Sampull", "Dana Sample")?.reasons).toContain("first-name-missing");
  });

  test("an exact existing name is reported, unrelated names are not", () => {
    expect(guard("Maria Nakamura", ["maria nakamura"])[0].reasons).toEqual(["exact-name"]);
    expect(guard("Priya Raman", ["Ben Okafor", "Maria Nakamura"])).toEqual([]);
  });

  test("flags the same person written with a middle name, a title or a suffix", () => {
    expect(guard("John Smith", ["John Q. Smith"]).length).toBe(1);
    expect(guard("Dr. Jane Doe", ["Jane Doe"]).length).toBe(1);
    expect(guard("Jane Doe", ["Jane Doe Jr"]).length).toBe(1);
    expect(guard("Mary Ann Lee", ["Mary Lee"])[0].reasons).toEqual(["same-surname", "same-first-name"]);
  });

  test("reads names from a folder of person pages", () => {
    const dir = mkdtempSync(join(tmpdir(), "png-"));
    mkdirSync(join(dir, "people"));
    writeFileSync(join(dir, "people", "a.md"), "---\ntitle: \"Ann Example\"\n---\nnotes\n");
    writeFileSync(join(dir, "people", "b.md"), "# Ben Okafor\n");
    writeFileSync(join(dir, "people", "dana-sample.md"), "no heading\n");
    expect(namesFromDir(join(dir, "people")).sort()).toEqual(["Ann Example", "Ben Okafor", "dana sample"]);
  });

  test("handles short surnames, Last/First comma form, hyphenated surnames and exact non-Latin names", () => {
    expect(compare("John Li", "John Xu")).toBeNull();
    expect(compare("John Li", "John Ma")).toBeNull();
    expect(compare("Example, Ann", "Ann Eksample")).not.toBeNull();
    expect(compare("Alex Smith-Jones", "Alex Smith Jones")).not.toBeNull();
    expect(guard("田中 太郎", ["田中 太郎"]).map((m) => m.reasons)).toEqual([["exact-name"]]);
  });

  test("parses people/ slugs, preserves mixed-script names, handles post-comma credentials and reads aliases/subfolders", () => {
    expect(guard("Ann Eksample", ["people/ann-example"]).length).toBe(1);
    expect(guard("Ann Eksample", ["people/ann-example\tperson\t2026-01-01\tAnn Example"]).length).toBe(1);
    expect(guard("Alex 田中", ["Alex 佐藤", "Alex 田中"]).map((m) => m.name)).toEqual(["Alex 田中"]);
    expect(compare("Jane Doe", "Jane Doe, PhD")).not.toBeNull();
    expect(compare("Alex Smith Jones", "Alex Smith-Jones Jr.")).not.toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "png-l2-"));
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "rob.md"), "---\ntitle: Robert Example\naliases:\n  - Bob Example\n---\n");
    expect(namesFromDir(dir)).toContain("Bob Example");
  });
});
