import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkText, parseCliArgs } from "../../../skills/govuk-style/scripts/plain-check.mjs";

const script = fileURLToPath(new URL("../../../skills/govuk-style/scripts/plain-check.mjs", import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), "plain-check-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const original = '> We leverage a game changer!\n\n“We leverage a game changer.”\nIt was sent.\n';
writeFileSync(join(cwd, "input.md"), original);
const run = (...args) => {
  const { status, stdout, stderr } = spawnSync("node", [script, ...args], { cwd, encoding: "utf8" });
  return { status, stdout, stderr };
};

test("legacy output is byte-for-byte stable, including inline quotation diagnostics", () => {
  expect(run("input.md")).toEqual({ status: 0, stderr: "", stdout: `input.md:3  plain-words  "leverage": use
input.md:3  passive  maybe passive: "was sent"; name who did it
2 flag(s); each is a candidate, not a verdict
` });
  expect(run("input.md", "--max-words", "5", "--json")).toEqual({ status: 0, stderr: "", stdout: `{
  "file": "input.md",
  "flags": [
    {
      "line": 3,
      "kind": "plain-words",
      "detail": "\\"leverage\\": use"
    },
    {
      "line": 3,
      "kind": "long-sentence",
      "detail": "8 words: “We leverage a game changer.” It was sent."
    },
    {
      "line": 3,
      "kind": "passive",
      "detail": "maybe passive: \\"was sent\\"; name who did it"
    }
  ],
  "counts": {
    "plain-words": 1,
    "long-sentence": 1,
    "passive": 1
  }
}
` });
  const usage = "usage: plain-check.mjs <file.md> [--json] [--max-words N]\n";
  for (const flag of ["-h", "--help"]) expect(run(flag)).toEqual({ status: 0, stderr: "", stdout: usage });
  expect(run("--unknown")).toEqual({ status: 2, stdout: "", stderr: "unknown option: --unknown\n" + usage });
});

test("strict matches all and reports quotation candidates without editing", () => {
  const strict = run("input.md", "--strict", "--json");
  expect(strict).toEqual(run("--checks=all", "--json", "input.md"));
  expect(strict.status).toBe(0);
  const { counts, flags, effective_config } = JSON.parse(strict.stdout);
  expect(counts).toEqual({ "plain-words": 1, passive: 1, cliche: 1 });
  expect(flags.every((f) => f.line === 3)).toBe(true);
  expect(effective_config.checks).toEqual(["cliche", "filler", "hedge", "cadence"]);
  expect(readFileSync(join(cwd, "input.md"), "utf8")).toBe(original);
});

const lint = (text, ...args) => checkText(text, parseCliArgs(["file", ...args]).opts).map(({ kind, line }) => [kind, line]);

test("checks separately select sentence openers, stacked hedges and whole stock phrases", () => {
  const text = "Needless to say, the new desk\nmight possibly be a world-class\ngame changer. We move the needle.";
  expect(lint(text, "--checks=filler,hedge")).toEqual([["filler", 1], ["hedge", 2]]);
  expect(lint(text, "--checks=cliche")).toEqual([["cliche", 2], ["cliche", 3], ["cliche", 3]]);
  expect(lint("We might open in May. Is it needless to say? A game changeroom.", "--strict")).toEqual([]);
  expect(lint("---\ntitle: World class\n---\n> Game changer\n`Move the needle`\n\n| World class |\n~~~\nNeedless to say, we might possibly win.\n~~~", "--strict")).toEqual([]);
});

test("cadence checks windows in a paragraph, not across paragraphs or list items", () => {
  const text = "First we counted the bags. We took one. We took two. We took three more.";
  expect(lint(text, "--checks=cadence")).toEqual([["cadence", 1]]);
  expect(lint(text, "--strict", "--config", '{"cadenceSpread":0}')).toEqual([]);
  expect(lint("We go.\nWe run.\nWe sit.", "--strict")).toEqual([["cadence", 3]]);
  expect(lint("We go.\nWe run.\nWe sit.\nWe eat.", "--checks=cadence", "--config", '{"cadenceWindow":4}')).toEqual([["cadence", 4]]);
  expect(lint("We go.\n\nWe run.\n- We sit.\n- We eat.", "--strict")).toEqual([]);
});

test("file and inline config expose active settings, CLI selection replaces checks and disables win", () => {
  const config = '{"checks":["hedge"],"disable":["passive"],"cadenceWindow":4,"cadenceSpread":0}';
  writeFileSync(join(cwd, "rules.json"), config);
  const cli = (value) => run("--json", "input.md", "--checks=cliche,cadence", "--disable", "cliche", "--disable", "plain-words", "--config", value);
  expect(cli(config)).toEqual(cli("rules.json"));
  const result = JSON.parse(cli(config).stdout);
  expect(result.flags).toEqual([]);
  expect(result.effective_config).toEqual({
    checks: ["cadence"], disable: ["passive", "cliche", "plain-words"], maxWords: 25, cadenceWindow: 4, cadenceSpread: 0,
  });
  expect(lint("We might possibly go.", "--config", config)).toEqual([["hedge", 1]]);
});

test("invalid selections, rule IDs and configuration fail closed", () => {
  for (const args of [["--strict", "--checks=all"], ["--checks="], ["--checks=cliches"], ["--checks=all,filler"],
    ["--disable"], ["--disable", "typo"], ["--config"], ["--config", "missing.json"], ["--config", "{"],
    ...[{ checks: "all" }, { disable: [42] }, { cadenceWindow: 1 }, { cadenceWindow: 101 }, { cadenceSpread: -1 },
      { cadenceSpread: 0.5 }, { typo: true }].map((o) => ["--config", JSON.stringify(o)])]) {
    expect(parseCliArgs(["input.md", ...args]).error).toBeTruthy();
  }
  expect(run("input.md", "--json", "--checks=bogus")).toMatchObject({ status: 2, stdout: "" });
});
