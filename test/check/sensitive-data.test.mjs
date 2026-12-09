import { test, expect } from "bun:test";
import { run, seed } from "./_import.mjs";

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
