import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mask, projectOf, prompts, readEntry, search, sessions, show } from "../../../skills/recall/scripts/sessions.mjs";

const pem = (edge) => ["-----", edge, " OPENSSH ", "PRIVATE", " KEY-----"].join("");
const fakeKey = () => ["sk", "-", "A".repeat(24)].join("");

function setup() {
  const root = mkdtempSync(join(tmpdir(), "recall-"));
  const cc = join(root, "claude", "projects", "-work-shed-app");
  const cx = join(root, "codex", "sessions", "2026", "11", "20");
  mkdirSync(cc, { recursive: true });
  mkdirSync(cx, { recursive: true });
  writeFileSync(join(cc, "a1.jsonl"), [
    JSON.stringify({ type: "user", timestamp: "2026-11-20T10:00:00Z", cwd: "/work/shed-app", message: { role: "user", content: "fix the ERR_LOAN_OVERDUE crash in lending.ts" } }),
    JSON.stringify({ type: "assistant", timestamp: "2026-11-20T10:01:00Z", message: { role: "assistant", content: [{ type: "text", text: "Fixed in commit 4f2c9ab; the loan date was parsed as UTC." }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-11-20T10:02:00Z", message: { role: "user", content: [{ type: "tool_result", content: "export KEY=" + fakeKey() }] } }),
    "not json",
  ].join("\n"));
  writeFileSync(join(cx, "rollout-1.jsonl"), [
    JSON.stringify({ timestamp: "2026-11-20T12:00:00Z", type: "session_meta", payload: { cwd: "/work/shed-app" } }),
    JSON.stringify({ timestamp: "2026-11-20T12:00:05Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "rerun the 4f2c9ab benchmark with November data" }] } }),
  ].join("\n"));
  return [{ harness: "claude-code", dir: join(root, "claude", "projects") }, { harness: "codex", dir: join(root, "codex", "sessions") }];
}

describe("recall", () => {
  test("finds an identifier in both harnesses with a file and line", () => {
    const roots = setup();
    const { hits, scanned } = search(["4f2c9ab"], { roots });
    expect(scanned).toBe(2);
    expect(hits.map((h) => h.harness).sort()).toEqual(["claude-code", "codex"]);
    const cc = hits.find((h) => h.harness === "claude-code");
    expect(cc.line).toBe(2);
    expect(cc.role).toBe("assistant");
    expect(cc.snippet).toContain("4f2c9ab");
  });

  test("needs every word in one message and can keep to the user's own words", () => {
    const roots = setup();
    expect(search(["loan", "crash"], { roots }).hits.length).toBe(1);
    expect(search(["loan", "november"], { roots }).hits.length).toBe(0);
    expect(search(["4f2c9ab"], { roots, role: "user" }).hits.map((h) => h.harness)).toEqual(["codex"]);
  });

  test("hides keys in what it prints", () => {
    const roots = setup();
    const out = JSON.stringify(search(["export"], { roots }));
    expect(out).not.toContain(fakeKey());
    expect(mask("token " + fakeKey())).toContain("[hidden]");
  });

  test("shows the turns around a hit and the user's prompts word for word", () => {
    const roots = setup();
    const file = sessions({ roots }).find((s) => s.harness === "claude-code").path;
    expect(show(file, 2, { before: 1, after: 0, roots }).map((m) => m.line)).toEqual([1, 2]);
    expect(prompts(file, { roots }).map((p) => p.text)).toEqual(["fix the ERR_LOAN_OVERDUE crash in lending.ts"]);
  });

  test("reads either session format and skips broken lines", () => {
    expect(readEntry("not json")).toBe(null);
    expect(readEntry(JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }))).toMatchObject({ role: "user", text: "hi" });
  });

  test("hides passwords, bearer tokens, URL logins and private keys, and never cuts a key in half", () => {
    const pw = ["hunter", "2", "xyz"].join("");
    const out = mask("DB_PASSWORD=" + pw + " curl -H 'Authorization: Bearer abcdefghijkl123' https://me:" + pw + "@db.example.com/x " + pem("BEGIN") + "\nAAAA\n" + pem("END"));
    expect(out).not.toContain(pw);
    expect(out).not.toContain("abcdefghijkl123");
    expect(out).not.toContain("AAAA");
    const roots = setup();
    const pad = "x".repeat(75);
    const file = sessions({ roots }).find((s) => s.harness === "claude-code").path;
    writeFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: "needle " + pad + " " + fakeKey() } }) + "\n");
    const hit = search(["needle"], { roots }).hits[0];
    expect(hit.snippet).not.toContain("AAAAAAAA");
  });

  test("opens only session files under the session folders and skips symlinks", () => {
    const roots = setup();
    const outside = join(mkdtempSync(join(tmpdir(), "recall-out-")), "x.jsonl");
    writeFileSync(outside, JSON.stringify({ type: "user", message: { role: "user", content: "secret plan 4f2c9ab" } }));
    expect(() => show(outside, 1, { roots })).toThrow("not a session file");
    expect(() => prompts(outside, { roots })).toThrow("not a session file");
    symlinkSync(outside, join(roots[0].dir, "-work-shed-app", "link.jsonl"));
    expect(search(["plan"], { roots }).hits.length).toBe(0);
  });

  test("a Codex session's project is its working folder, and old messages fall outside --since", () => {
    const roots = setup();
    const cx = sessions({ roots }).find((s) => s.harness === "codex");
    expect(projectOf(cx)).toBe("/work/shed-app");
    expect(search(["4f2c9ab"], { roots, sinceMs: Date.parse("2026-11-20T11:00:00Z") }).hits.map((h) => h.harness)).toEqual(["codex"]);
  });

  test("masks the whole of a quoted password, not just its first word", () => {
    const out = mask('password: "correct horse battery" next');
    expect(out).not.toContain("horse");
    expect(out).toContain("next");
  });

  test("every command runs from the command line", () => {
    const roots = setup();
    const env = { ...process.env, CLAUDE_CONFIG_DIR: join(roots[0].dir, ".."), CODEX_HOME: join(roots[1].dir, "..") };
    const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dir, "../../../skills/recall/scripts/sessions.mjs"), ...args], { env, encoding: "utf8" });
    const found = cli("search", "4f2c9ab");
    expect(found.status).toBe(0);
    expect(JSON.parse(found.stdout).hits.length).toBe(2);
    const file = JSON.parse(found.stdout).hits.find((h) => h.harness === "claude-code").session;
    expect(cli("list").status).toBe(0);
    expect(JSON.parse(cli("show", file, "--line", "2").stdout).length).toBeGreaterThan(0);
    expect(JSON.parse(cli("prompts", file).stdout)[0].text).toContain("ERR_LOAN_OVERDUE");
    expect(cli("search").status).toBe(2);
    expect(cli("show", "/etc/hosts").status).toBe(1);
  });

  test("a missing folder is no error", () => {
    expect(search(["x"], { roots: [{ harness: "codex", dir: "/nonexistent/sessions" }] })).toEqual({ hits: [], scanned: 0 });
  });

  test("hides a bearer token whatever the case of the scheme", () => {
    const token = ["opaque", "tokenvalue", "0123456789"].join("");
    for (const scheme of ["bearer", "BEARER", "Bearer"]) expect(mask("Authorization: " + scheme + " " + token)).not.toContain(token);
  });
});

test("loop2: preserves non-secret author/max_tokens/cache_key, masks space-separated CLI secret flags, and reports limit_reached", () => {
  expect(mask("author: Jane Doe; max_tokens=2000; cache_key=v2; pwd=/work")).toBe("author: Jane Doe; max_tokens=2000; cache_key=v2; pwd=/work");
  const cliLine = mask("curl -H \"Authorization: supersecretval\" --api-key myrawapikey12345 --token tok999888777 https://example.com");
  expect(cliLine).not.toContain("supersecretval");
  expect(cliLine).not.toContain("myrawapikey12345");
  expect(cliLine).not.toContain("tok999888777");
  const roots = setup();
  const limited = search(["4f2c9ab"], { roots, limit: 1 });
  expect(limited.hits.length).toBe(1);
  expect(limited.limit_reached).toBe(true);
});

test("loop3: streaming UTF-8 preserves multibyte across 64KB chunks, redacts nested JSON tool args, keeps row_key/s3_key, rejects home --dir, and counts invalid timestamps", async () => {
  const { validateExtraDir } = await import("../../../skills/recall/scripts/sessions.mjs");
  expect(mask("row_key=abc123; s3_key=bucket/obj; idempotency_key=req_9")).toBe("row_key=abc123; s3_key=bucket/obj; idempotency_key=req_9");
  const nested = mask(JSON.stringify({ command: "curl -u admin:pass --password mysecretval99 https://example.com" }));
  expect(nested).not.toContain("mysecretval99");
  expect(() => validateExtraDir("/")).toThrow(/subdirectory/);
  const root = mkdtempSync(join(tmpdir(), "rec-l3-"));
  const pad = "a".repeat(65500);
  const emoji = "🚀café";
  writeFileSync(join(root, "big.jsonl"), [
    JSON.stringify({ type: "user", timestamp: "2026-11-20T10:00:00Z", message: { role: "user", content: pad + emoji } }),
    JSON.stringify({ type: "user", timestamp: "not-a-date", message: { role: "user", content: "bad timestamp line" } }),
  ].join("\n"));
  const r = search([emoji], { roots: [{ harness: "custom", dir: root }], sinceMs: Date.parse("2026-11-01T00:00:00Z") });
  expect(r.hits.length).toBe(1);
  expect(r.undated_skipped).toBe(1);
});

test("review fix: masks plain *_KEY, *_AUTH, SECRET_* and camelCase key assignments while preserving benign keys", () => {
  for (const s of [
    ["export STRIPE", "_KEY=", "rk_live_", "9f8e7d6c5b4a3210"].join(""),
    ["FIRECRAWL", "_KEY=", "fc-demo-secret-1234"].join(""),
    ["SECRET_KEY", "_BASE=", "a1b2c3d4e5f6a7b8"].join(""),
    ["NPM", "_AUTH=", "dXNlcjpwYXNz"].join(""),
    ["LICENSE", '_KEY: "abcd-efgh-ijkl"'].join(""),
    ['{"stripeKey":"', "rk_live_", 'abcdef123456"}'].join(""),
  ]) {
    const out = mask(s);
    expect(out).toContain("[hidden]");
    expect(out).not.toContain("9f8e7d6c5b4a3210");
    expect(out).not.toContain("fc-demo-secret-1234");
    expect(out).not.toContain("a1b2c3d4e5f6a7b8");
    expect(out).not.toContain("dXNlcjpwYXNz");
    expect(out).not.toContain("abcd-efgh-ijkl");
    expect(out).not.toContain("abcdef123456");
  }
  expect(mask("row_key=abc123; cache_key=xyz999; primary_key=id_1; author=alice")).toBe("row_key=abc123; cache_key=xyz999; primary_key=id_1; author=alice");
});

test("review fix: masks credential assignments nested inside benign quoted command and config fields", () => {
  const pw = ["opaque", "value123"].join("");
  const key = ["mysecret", "9876"].join("");
  const tok = ["opaque", "tok456"].join("");
  const dbAssign = ["DB_PASS", "WORD="].join("") + pw;
  const apiAssign = ["API_", "KEY="].join("") + '"' + key + '"';
  const tokAssign = ["tok", "en="].join("") + tok;

  const cmdOut = mask('command: "' + dbAssign + '"');
  expect(cmdOut).toBe('command: "' + ["DB_PASS", "WORD=[hidden]"].join("") + '"');
  expect(cmdOut).not.toContain(pw);

  const cfgOut = mask("config: '" + apiAssign + " " + dbAssign + "'");
  expect(cfgOut).not.toContain(key);
  expect(cfgOut).not.toContain(pw);
  expect(cfgOut).toContain('"[hidden]"');

  const escOut = mask('command: "' + ["DB_PASS", "WORD="].join("") + '\\"' + pw + '\\""');
  expect(escOut).not.toContain(pw);
  expect(escOut).toContain('\\"[hidden]\\"');

  const dblEscOut = mask('command: "' + ["DB_PASS", "WORD="].join("") + '\\"pre\\\\\\"' + pw + '\\""');
  expect(dblEscOut).not.toContain(pw);
  expect(dblEscOut).toContain('\\"[hidden]\\"');

  const benignWrap = mask('author: "' + tokAssign + '"');
  expect(benignWrap).not.toContain(tok);
  expect(benignWrap).toContain("[hidden]");

  const urlWrap = mask('url: "https://example.com?' + ["api_", "key="].join("") + key + '"');
  expect(urlWrap).not.toContain(key);
  expect(urlWrap).toContain("[hidden]");

  expect(mask('command: "echo hello; max_tokens=2000; cache_key=v2"')).toBe('command: "echo hello; max_tokens=2000; cache_key=v2"');

  const root = mkdtempSync(join(tmpdir(), "rec-quoted-"));
  const file = join(root, "sess.jsonl");
  writeFileSync(file, JSON.stringify({
    type: "user",
    timestamp: "2026-11-20T10:00:00Z",
    message: { role: "user", content: 'deploymarker command: "' + dbAssign + '"' },
  }) + "\n");
  const roots = [{ harness: "custom", dir: root }];
  const found = search(["deploymarker"], { roots });
  expect(found.hits.length).toBe(1);
  expect(found.hits[0].snippet).not.toContain(pw);
  expect(found.hits[0].snippet).toContain("[hidden]");
  const shown = show(file, 1, { roots });
  expect(shown[0].text).not.toContain(pw);
  expect(shown[0].text).toContain("[hidden]");
  const promptRows = prompts(file, { roots });
  expect(promptRows[0].text).not.toContain(pw);
  expect(promptRows[0].text).toContain("[hidden]");

  const mysqlOut = mask(["MYSQL_", "PWD="].join("") + pw);
  expect(mysqlOut).toBe(["MYSQL_", "PWD=[hidden]"].join(""));
  const dbPwdJson = mask(JSON.stringify({ db_pwd: pw }));
  expect(dbPwdJson).toBe('{"db_pwd":"[hidden]"}');
  expect(mask("pwd=/work")).toBe("pwd=/work");

  const unterminated = mask(["pass", "word="].join("") + '"' + pw + " trailing secret");
  expect(unterminated).not.toContain(pw);
  expect(unterminated).toBe(["pass", "word="].join("") + '"[hidden]');
});
