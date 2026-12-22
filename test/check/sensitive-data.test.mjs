import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadAllow } from "../../tools/check/run.mjs";
import { CONTRACT, run, seed, tree } from "./_import.mjs";

const REPO = join(import.meta.dir, "..", "..");
const ALLOW = "tools/check/allow.json";
const PLACEHOLDER_FILE = "skills/webhook-transforms/hardening.md";
const PLACEHOLDER = ["test", "only", "local", "secret"].join("-");
const VERSION_FILE = ".gstack/ship-policy.json";
const read = (rel) => readFileSync(join(REPO, rel), "utf8");
const madeUp = (label) => createHash("sha256").update(label).digest("hex").slice(0, 36);
const checkWithRepoAllow = (rel, body) => run({ [ALLOW]: read(ALLOW), [rel]: body }, "sensitive-data").map((f) => f.path + " " + f.rule);

test("reserved example values pass", () => {
  const good = [
    "Write to " + seed("someone", "@", "example.com") + " or " + seed("bot", "@", "service.test") + ".",
    "Call " + seed("(415) 555", "-0142") + " for the demo.",
    "Listen on " + seed("127.0.0", ".1:3000") + " or " + seed("192.0.2", ".10") + "; needs version " + seed("v1.2", ".3.4") + ".",
    "Install into " + seed("/home/", "user/.gskills") + " or " + seed("/Users/", "you/project") + ", or a container's " + seed("/home/", "agent/.bun") + ".",
    "const key = process.env.DEMO_API_KEY;",
    "token: \"" + seed("xxxxxxxx", "xxxxxxxxxxxxxxxx") + "\"",
  ].join("\n") + "\n";
  expect(run({ "docs/example.md": good }, "sensitive-data")).toEqual([]);
});

test("each shape fires on a seeded synthetic value", () => {
  const bad = [
    "owner: " + seed("jordan.lee", "@", "acme-widgets", ".zz"),
    "call " + seed("(555) 448", "-9021"),
    "server " + seed("10.20", ".30.40"),
    "notes in " + seed("/Users/", "jordanlee/notes"),
    "const t = \"" + seed("gh", "p_", "Q7mZ2kR9vT4wL1pX8nB3cH6jD5fG0sYaUeIo") + "\";",
    seed("-----BEGIN RSA ", "PRIVATE KEY-----"),
    "api_key = \"" + seed("q8Vn2Lr7", "Tz4Wm1Xp9Ks3") + "\"",
  ].join("\n") + "\n";
  const f = run({ "skills/demo/notes.md": bad }, "sensitive-data");
  expect(f.map((x) => x.line + " " + x.rule)).toEqual([
    "1 sensitive-data/email",
    "2 sensitive-data/phone",
    "3 sensitive-data/ip-address",
    "4 sensitive-data/home-path",
    "5 sensitive-data/secret",
    "6 sensitive-data/secret",
    "7 sensitive-data/secret",
  ]);
  for (const x of f) expect(x.message).not.toContain("jordan");
});

test("narrow Grok Bot workflows path passes while other box home paths still fail", () => {
  const allowed = "Default path: " + seed("/home/", "box/agent-data/workflows") + "\n";
  expect(run({ "docs/grok-bot.md": allowed }, "sensitive-data")).toEqual([]);

  const blocked = "Private file: " + seed("/home/", "box/private-file") + "\n";
  const f = run({ "docs/grok-bot.md": blocked }, "sensitive-data");
  expect(f.map((x) => x.line + " " + x.rule)).toEqual(["1 sensitive-data/home-path"]);
});

test("a token in a file too large or too binary to read as text still fires", () => {
  const token = seed("gh", "p_", "Q7mZ2kR9vT4wL1pX8nB3cH6jD5fG0sYaUeIo");
  const big = "a".repeat(2 * 1024 * 1024 + 1) + "\ntoken " + token + "\n";
  const binary = "\0\0header\ntoken " + token + "\n";
  const f = run({ "data/big.jsonl": big, "data/blob.bin": binary }, "sensitive-data");
  expect(f.map((x) => x.path + " " + x.rule)).toEqual(["data/big.jsonl sensitive-data/secret", "data/blob.bin sensitive-data/secret"]);
});

test("the known placeholder in the webhook guide passes", () => {
  const guide = read(PLACEHOLDER_FILE);
  expect(guide.split(PLACEHOLDER).length).toBe(2);
  expect(run({ [PLACEHOLDER_FILE]: guide }, "sensitive-data").map((f) => f.rule)).toEqual(["sensitive-data/secret"]);
  expect(checkWithRepoAllow(PLACEHOLDER_FILE, guide)).toEqual([]);
  expect(checkWithRepoAllow(PLACEHOLDER_FILE, "one more line\n" + guide.replaceAll("\n", "\r\n"))).toEqual([]);
});

test("a second secret in the webhook guide is caught", () => {
  const guide = read(PLACEHOLDER_FILE);
  const hit = [PLACEHOLDER_FILE + " sensitive-data/secret"];
  const assigned = "api_key = \"" + madeUp("assigned") + "\"";
  const token = ["gh", "p_"].join("") + madeUp("token");
  for (const extra of [assigned, token]) {
    expect(checkWithRepoAllow(PLACEHOLDER_FILE, guide + "\n" + extra + "\n")).toEqual(hit);
  }
  const sameLine = guide.split("\n").map((l) => (l.includes(PLACEHOLDER) ? l + " " + assigned : l)).join("\n");
  expect(checkWithRepoAllow(PLACEHOLDER_FILE, sameLine)).toEqual(hit);
});

test("a changed placeholder in the webhook guide is caught", () => {
  const guide = read(PLACEHOLDER_FILE);
  for (const changed of [PLACEHOLDER + "-2", madeUp("changed")]) {
    expect(checkWithRepoAllow(PLACEHOLDER_FILE, guide.replace(PLACEHOLDER, changed))).toEqual([PLACEHOLDER_FILE + " sensitive-data/secret"]);
  }
});

test("only the known version line passes in the ship policy", () => {
  const policy = read(VERSION_FILE);
  expect(checkWithRepoAllow(VERSION_FILE, policy)).toEqual([]);
  const address = [10, 20, 30, 40].join(".");
  const hit = [VERSION_FILE + " sensitive-data/ip-address"];
  expect(checkWithRepoAllow(VERSION_FILE, policy + address + "\n")).toEqual(hit);
  expect(checkWithRepoAllow(VERSION_FILE, policy.replace(/\d+(?:\.\d+){3}/, address))).toEqual(hit);
});

test("a sensitive-data exception must name one kind, one file and one exact line", () => {
  const good = { rule: "sensitive-data/secret", path: "docs/a.md", line_sha256: "0".repeat(64), reason: "a made-up value in an example" };
  const load = (entry) => loadAllow(tree({ "gskills.json": CONTRACT, [ALLOW]: JSON.stringify([entry]) }));
  expect(load(good)).toEqual([good]);
  for (const bad of [
    { ...good, line_sha256: undefined },
    { ...good, line_sha256: "0".repeat(63) },
    { ...good, line_sha256: ["0".repeat(64)] },
    { ...good, rule: "sensitive-data" },
    { ...good, rule: "sensitive-data/" },
    { ...good, path: "docs/" },
  ]) expect(() => load(bad)).toThrow(/sensitive-data entries must specify/);
});

test("secrets with a prefixed name or no quotes are caught", () => {
  const value = madeUp("missed form");
  for (const line of [
    "WEBHOOK_SECRET=\"" + value + "\"",
    "DB_PASSWORD='" + value + "'",
    "SECRET=" + value,
    "export WEBHOOK_SECRET=" + value + " # local",
    "{\"db_password\": \"" + value + "\"}",
    "const first = { WEBHOOK_SECRET:\"" + value + "\"[0] };",
    "DB_PASSWORD=\"" + value + "\"(note)",
  ]) expect(run({ "docs/a.md": line + "\n" }, "sensitive-data").map((f) => f.rule)).toEqual(["sensitive-data/secret"]);
});

test("placeholders, plain words and code with those names still pass", () => {
  const good = [
    "WEBHOOK_SECRET=\"your-webhook-secret-goes-here-1\"",
    "DB_PASSWORD=example-password-number-12345",
    "SECRET=" + "x".repeat(24) + "1",
    "WEBHOOK_SECRET=\"${WEBHOOK_SECRET_FROM_VAULT_1}\"",
    "LANE_TOKEN = \"plain-words-joined-by-hyphens\"",
    "const token=readTokenFromVault2024Entry(name);",
    "DB_PASSWORD=$(read-password --entry database1)",
    "tokenizer=\"" + madeUp("other name") + "\"",
  ].join("\n") + "\n";
  expect(run({ "docs/a.md": good }, "sensitive-data")).toEqual([]);
});

test("a UTF-16 text file is read like any other text file", () => {
  const text = "Notes \u00e9\nWEBHOOK_SECRET=\"" + madeUp("utf-16") + "\"\nWrite to " + seed("jordan.lee", "@", "acme-widgets", ".zz") + "\n";
  const little = Buffer.from(text, "utf16le");
  const big = Buffer.from(text, "utf16le").swap16();
  for (const body of [Buffer.concat([Buffer.from([0xff, 0xfe]), little]), Buffer.concat([Buffer.from([0xfe, 0xff]), big]), little, big]) {
    expect(run({ "docs/a.txt": body }, "sensitive-data").map((f) => f.line + " " + f.rule)).toEqual(["2 sensitive-data/secret", "3 sensitive-data/email"]);
  }
});

test("a long line of near misses is checked quickly", () => {
  const start = performance.now();
  expect(run({ "docs/a.md": "token=".repeat(200_000) + "\n" + "secret=" + "a".repeat(1_000_000) + "\n" }, "sensitive-data")).toEqual([]);
  expect(performance.now() - start).toBeLessThan(5000);
});
