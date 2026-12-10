import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  EXIT_CODES,
  EXIT_REGISTRY,
  SKILL_PREFIXES,
  SkillError,
  emitError,
  emitJson,
  errorDocsLink,
  hasJsonFlag,
  makeErrorCode,
  normalizeError,
  parseFlags,
  runCli,
  runSelftest,
  runSubprocess,
  sanitizeUrlForReport,
  schemaError,
  scrubObject,
  scrubSecrets,
  skillPrefix,
  subprocessError,
  withTempDir,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../lib/skill-cli.mjs";

const REPO = resolve(import.meta.dirname, "..", "..");

function makeBufferStream() {
  let buf = "";
  return {
    write(chunk) { buf += String(chunk); return true; },
    text() { return buf; },
  };
}

describe("lib/skill-cli.mjs", () => {
  let root;
  beforeAll(() => {
    root = join(tmpdir(), "gskills-skill-cli-test-" + process.pid + "-" + Date.now());
    mkdirSync(root, { recursive: true });
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("exit codes match the uniform registry documented in lib/install/ERRORS.md", () => {
    expect(EXIT_CODES).toEqual({
      OK: 0,
      RUNTIME: 1,
      USAGE: 2,
      WARNINGS: 3,
      UNAVAILABLE: 4,
      FINDINGS: 5,
    });
    expect(EXIT_REGISTRY.map((e) => e.code)).toEqual([0, 1, 2, 3, 4, 5]);
    const doc = readFileSync(join(REPO, "lib", "install", "ERRORS.md"), "utf8");
    expect(doc).toContain("## Exit codes for skill scripts");
    for (const entry of EXIT_REGISTRY) {
      expect(doc).toContain("| " + entry.code + " | " + entry.name + " |");
    }
    expect(doc).toContain("GSKILLS_GUARD_PARTIAL");
    expect(doc).toContain("browser-use/scripts/run-task.mjs");
  });

  test("skillPrefix, makeErrorCode, and errorDocsLink normalize skill codes", () => {
    expect(SKILL_PREFIXES["spreadsheet-author"]).toBe("XLSX");
    expect(SKILL_PREFIXES["slide-deck"]).toBe("DECK");
    expect(skillPrefix("spreadsheet-author")).toBe("XLSX");
    expect(skillPrefix("custom-tool")).toBe("CUSTOM_TOOL");
    expect(makeErrorCode("spreadsheet-author", "dest exists")).toBe("GSKILLS_XLSX_DEST_EXISTS");
    expect(errorDocsLink("spreadsheet-author", "GSKILLS_XLSX_DEST_EXISTS")).toBe(
      "skills/spreadsheet-author/ERRORS.md#gskills_xlsx_dest_exists"
    );
    expect(errorDocsLink(null, "GSKILLS_SKILL_USAGE")).toBe("lib/install/ERRORS.md#gskills_skill_usage");
  });

  test("SkillError enforces contract invariants and defaults retries_safe to 0", () => {
    expect(() => new SkillError("BAD_CODE", "msg", { fix: "do x" })).toThrow(TypeError);
    expect(() => new SkillError("GSKILLS_XLSX_FAIL", "", { fix: "do x" })).toThrow(TypeError);
    expect(() => new SkillError("GSKILLS_XLSX_FAIL", "msg", { fix: "   " })).toThrow(TypeError);
    expect(() => new SkillError("GSKILLS_XLSX_FAIL", "msg", { fix: "do x", side_effects: "weird" })).toThrow(TypeError);
    expect(() => new SkillError("GSKILLS_XLSX_FAIL", "msg", { fix: "do x", retries_safe: -1 })).toThrow(TypeError);

    const err = new SkillError("GSKILLS_XLSX_BAD_INPUT", "Sheet missing.", {
      skill: "spreadsheet-author",
      fix: "Add at least one sheet under /sheets and rerun.",
      exitCode: EXIT_CODES.USAGE,
    });
    expect(err.side_effects).toBe("none");
    expect(err.retries_safe).toBe(0);
    expect(err.recovery.length).toBeGreaterThan(10);
    expect(err.docs).toBe("skills/spreadsheet-author/ERRORS.md#gskills_xlsx_bad_input");
  });

  test("schemaError reports JSON pointer and types without echoing raw values", () => {
    const err = schemaError({
      skill: "spreadsheet-author",
      pointer: "/sheets/0/rows/3/formula",
      expected: "string starting with '='",
      received: "number",
      example: '{"formula": "=SUM(B2:B4)"}',
    });
    expect(err.code).toBe("GSKILLS_XLSX_SCHEMA_INVALID");
    expect(err.exitCode).toBe(EXIT_CODES.USAGE);
    expect(err.side_effects).toBe("none");
    expect(err.retries_safe).toBe(0);
    expect(err.message).toContain("/sheets/0/rows/3/formula");
    expect(err.fix).toContain("=SUM(B2:B4)");
    expect(err.context).toEqual({
      pointer: "/sheets/0/rows/3/formula",
      expected: "string starting with '='",
      received: "number",
    });
  });

  test("scrubSecrets and scrubObject redact runtime-constructed secrets, URL params, headers, and key shapes", () => {
    const synthEnvSecret = ["demo", "secret", "val", "998877665544"].join("_");
    const synthApiKey = ["sk", "ant", "canary01", "AaBbCcDdEeFfGgHhIiJjKkLlMm"].join("-");
    const raw =
      "failed url=https://api.example.com/v1?api_key=query_secret_value_123&token=" +
      encodeURIComponent(synthEnvSecret) +
      " Authorization: Bearer header_token_abc123 " +
      "raw=" + synthEnvSecret + " key=" + synthApiKey;

    const scrubbed = scrubSecrets(raw, [synthEnvSecret]);
    expect(scrubbed).not.toContain(synthEnvSecret);
    expect(scrubbed).not.toContain(encodeURIComponent(synthEnvSecret));
    expect(scrubbed).not.toContain("query_secret_value_123");
    expect(scrubbed).not.toContain("header_token_abc123");
    expect(scrubbed).not.toContain(synthApiKey);
    expect(scrubbed).toContain("[REDACTED]");

    const cyc = { nested: { secret: synthEnvSecret, err: new Error("boom " + synthApiKey) } };
    cyc.self = cyc;
    const obj = scrubObject(cyc, [synthEnvSecret]);
    expect(obj.nested.secret).toBe("[REDACTED]");
    expect(obj.nested.err).not.toContain(synthApiKey);
    expect(obj.self).toBe("[CIRCULAR]");
  });

  test("emitError and runCli emit structured JSON strictly on stderr with zero stdout", async () => {
    const out = makeBufferStream();
    const err = makeBufferStream();
    const code = await runCli({
      skill: "spreadsheet-author",
      argv: ["--bogus", "--json"],
      usage: "xlsx-tool.mjs <spec.json> <out.xlsx>",
      main: () => EXIT_CODES.OK,
      stdout: out,
      stderr: err,
    });
    expect(code).toBe(EXIT_CODES.USAGE);
    expect(out.text()).toBe("");
    const lines = err.text().trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.error.code).toBe("GSKILLS_XLSX_USAGE");
    expect(parsed.error.side_effects).toBe("none");
    expect(parsed.error.retries_safe).toBe(0);
    expect(parsed.error.fix).toContain("xlsx-tool.mjs");
    expect(parsed.error.trace).toBeUndefined();
  });

  test("unexpected exceptions map to INTERNAL, write a scrubbed trace file, and never leak secret canaries", async () => {
    const traceDir = join(root, "traces");
    const canary = ["sk", "ant", "trace99", "ZyXwVuTsRqPoNmLkJiHgFeDcBa"].join("-");
    const envCanary = ["env", "canary", "token", "77665544332211"].join("_");
    const out = makeBufferStream();
    const err = makeBufferStream();

    const exitCode = await runCli({
      skill: "slide-deck",
      argv: ["--json"],
      traceDir,
      secretValues: [envCanary],
      main: async () => {
        throw new Error("rename failed with " + canary + " and " + envCanary);
      },
      stdout: out,
      stderr: err,
    });

    expect(exitCode).toBe(EXIT_CODES.RUNTIME);
    expect(out.text()).toBe("");
    expect(err.text()).not.toContain(canary);
    expect(err.text()).not.toContain(envCanary);
    const parsed = JSON.parse(err.text().trim());
    expect(parsed.error.code).toBe("GSKILLS_DECK_INTERNAL");
    expect(parsed.error.side_effects).toBe("unknown");
    expect(parsed.error.retries_safe).toBe(0);
    expect(typeof parsed.error.trace).toBe("string");
    expect(parsed.error.trace.startsWith(traceDir)).toBe(true);
    expect(existsSync(parsed.error.trace)).toBe(true);
    const traceBody = readFileSync(parsed.error.trace, "utf8");
    expect(traceBody).toContain("rename failed");
    expect(traceBody).not.toContain(canary);
    expect(traceBody).not.toContain(envCanary);
    expect(traceBody).toContain("[REDACTED]");
  });

  test("human error format includes code, fix, recovery, changes made, and docs on stderr", () => {
    const errStream = makeBufferStream();
    const se = new SkillError("GSKILLS_PULSE_NO_COVERAGE", "Only 0 of 2 sources answered.", {
      skill: "last30days-pulse",
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: "Lower --min-sources or configure an optional API key and rerun.",
      context: { ok_sources: 0, min_sources: 2 },
    });
    const code = emitError(se, { json: false, stderr: errStream });
    expect(code).toBe(EXIT_CODES.UNAVAILABLE);
    const text = errStream.text();
    expect(text).toContain("gskills: error GSKILLS_PULSE_NO_COVERAGE");
    expect(text).toContain("Fix:");
    expect(text).toContain("Recovery:");
    expect(text).toContain("Changes made:  none");
    expect(text).toContain("ok_sources=0");
    expect(text).toContain("skills/last30days-pulse/ERRORS.md#gskills_pulse_no_coverage");
  });

  test("writeFileAtomic writes atomically, refuses existing destinations without --force, and honors --force", () => {
    const dest = join(root, "out", "report.txt");
    const r1 = writeFileAtomic(dest, "first-version", { skill: "spreadsheet-author" });
    expect(r1).toEqual({ path: dest, bytes: 13, overwritten: false });
    expect(readFileSync(dest, "utf8")).toBe("first-version");

    // No-clobber default: throws GSKILLS_XLSX_DEST_EXISTS (exit 2) and keeps original file untouched.
    let caught;
    try {
      writeFileAtomic(dest, "second-version", { skill: "spreadsheet-author" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SkillError);
    expect(caught.code).toBe("GSKILLS_XLSX_DEST_EXISTS");
    expect(caught.exitCode).toBe(EXIT_CODES.USAGE);
    expect(caught.side_effects).toBe("none");
    expect(caught.retries_safe).toBe(0);
    expect(caught.fix).toContain("--force");
    expect(readFileSync(dest, "utf8")).toBe("first-version");

    // With force: true, overwrites atomically.
    const r2 = writeFileAtomic(dest, "second-version", { skill: "spreadsheet-author", force: true });
    expect(r2).toEqual({ path: dest, bytes: 14, overwritten: true });
    expect(readFileSync(dest, "utf8")).toBe("second-version");

    // Existing dangling symlink is refused without --force and never followed.
    const danglingTarget = join(root, "out", "never-created.txt");
    const symlinkDest = join(root, "out", "link.txt");
    symlinkSync(danglingTarget, symlinkDest);
    expect(() => writeFileAtomic(symlinkDest, "nope", { skill: "slide-deck" })).toThrow(SkillError);
    expect(existsSync(danglingTarget)).toBe(false);
    writeFileAtomic(symlinkDest, "replaced", { skill: "slide-deck", force: true });
    expect(lstatSync(symlinkDest).isSymbolicLink()).toBe(false);
    expect(existsSync(danglingTarget)).toBe(false);

    // Existing directory is refused cleanly.
    const dirDest = join(root, "out", "adir");
    mkdirSync(dirDest, { recursive: true });
    expect(() => writeFileAtomic(dirDest, "data", { skill: "slide-deck", force: true })).toThrow(SkillError);

    // writeJsonAtomic convenience works.
    const jDest = join(root, "out", "data.json");
    writeJsonAtomic(jDest, { ok: true }, { skill: "diagram-design" });
    expect(JSON.parse(readFileSync(jDest, "utf8"))).toEqual({ ok: true });
  });

  test("runSubprocess captures clean output and kills process group on timeout with retries_safe: 0 default", async () => {
    const ok = await runSubprocess(process.execPath, ["-e", "process.stdout.write('hello')"], { timeoutMs: 5000 });
    expect(ok.ok).toBe(true);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe("hello");
    expect(ok.timedOut).toBe(false);
    expect(ok.overflow).toBe(false);

    // Spawn child that forks a detached-less grandchild and writes partial output, then sleeps.
    const pidFile = join(root, "grandchild.pid");
    let cleaned = false;
    const childCode =
      "const { spawn } = require('node:child_process'); " +
      "const fs = require('node:fs'); " +
      "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' }); " +
      "fs.writeFileSync(" + JSON.stringify(pidFile) + ", String(g.pid)); " +
      "process.stdout.write('page-1-written'); " +
      "setInterval(() => {}, 10000);";

    const timed = await runSubprocess(process.execPath, ["-e", childCode], {
      timeoutMs: 350,
      cleanup: () => { cleaned = true; },
    });
    expect(timed.ok).toBe(false);
    expect(timed.timedOut).toBe(true);
    expect(timed.overflow).toBe(false);
    expect(cleaned).toBe(true);

    // Verify grandchild in the process group was terminated too.
    if (existsSync(pidFile)) {
      const gpid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(gpid) && gpid > 1) {
        await new Promise((r) => setTimeout(r, 80));
        let alive = true;
        try { process.kill(gpid, 0); } catch { alive = false; }
        expect(alive).toBe(false);
      }
    }

    const err = subprocessError(timed, { skill: "slide-deck", cmd: "render", timeoutMs: 350 });
    expect(err.code).toBe("GSKILLS_DECK_TIMEOUT");
    expect(err.exitCode).toBe(EXIT_CODES.RUNTIME);
    expect(err.side_effects).toBe("unknown");
    expect(err.retries_safe).toBe(0);
    expect(err.context.timeout_ms).toBe(350);
  });

  test("runSubprocess caps stdout/stderr bytes, kills process group on overflow, and discards partial output", async () => {
    const res = await runSubprocess(
      process.execPath,
      ["-e", "const chunk = 'A'.repeat(16384); for (let i = 0; i < 64; i++) process.stdout.write(chunk);"],
      { timeoutMs: 5000, maxOutputBytes: 4096 }
    );
    expect(res.ok).toBe(false);
    expect(res.overflow).toBe(true);
    expect(res.timedOut).toBe(false);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(res.bytesRead).toBeGreaterThan(4096);

    const err = subprocessError(res, { skill: "duckdb-sql", cmd: "duckdb" });
    expect(err.code).toBe("GSKILLS_DUCKDB_OUTPUT_OVERFLOW");
    expect(err.exitCode).toBe(EXIT_CODES.RUNTIME);
    expect(err.retries_safe).toBe(0);
    expect(err.context.max_output_bytes).toBe(4096);
  });

  test("runSubprocess + subprocessError map missing host binary to exit 4 UNAVAILABLE", async () => {
    const res = await runSubprocess("gskills-nonexistent-binary-999999", [], { timeoutMs: 2000 });
    expect(res.ok).toBe(false);
    expect(res.spawnError).toBe("ENOENT");
    const err = subprocessError(res, { skill: "duckdb-sql", cmd: "gskills-nonexistent-binary-999999" });
    expect(err.code).toBe("GSKILLS_DUCKDB_BINARY_MISSING");
    expect(err.exitCode).toBe(EXIT_CODES.UNAVAILABLE);
    expect(err.side_effects).toBe("none");
    expect(err.retries_safe).toBe(0);
  });

  test("parseFlags handles built-ins, custom types, choices, --, and rejects bad flags", () => {
    const { flags, positionals } = parseFlags(
      ["--json", "--force", "--disable", "a,b", "--disable=c", "--limit", "42", "--mode=strict", "--", "--not-a-flag"],
      {
        limit: { type: "number", default: 10 },
        mode: { type: "string", choices: ["basic", "strict"], default: "basic" },
      },
      { skill: "govuk-style" }
    );
    expect(flags.json).toBe(true);
    expect(flags.force).toBe(true);
    expect(flags.disable).toEqual(["a", "b", "c"]);
    expect(flags.limit).toBe(42);
    expect(flags.mode).toBe("strict");
    expect(positionals).toEqual(["--not-a-flag"]);

    expect(() => parseFlags(["--mode", "invalid"], { mode: { type: "string", choices: ["basic", "strict"] } }, { skill: "govuk-style" })).toThrow(SkillError);
    expect(() => parseFlags(["--limit", "nan"], { limit: { type: "number" } }, { skill: "govuk-style" })).toThrow(SkillError);
  });

  test("runSelftest runs cases in isolated temp dir and supports host_binary_missing skips", async () => {
    const out = makeBufferStream();
    let seenTempDir = null;
    const code = await runSelftest({
      skill: "duckdb-sql",
      json: true,
      stdout: out,
      cases: [
        {
          name: "temp-dir-write",
          run: ({ tempDir }) => {
            seenTempDir = tempDir;
            writeFileSync(join(tempDir, "probe.txt"), "ok");
            return { ok: true, detail: "wrote probe" };
          },
        },
        {
          name: "host-duckdb",
          run: () => ({ skipped: "host_binary_missing", reason: "duckdb not installed" }),
        },
      ],
    });
    expect(code).toBe(EXIT_CODES.OK);
    expect(seenTempDir).toBeTruthy();
    expect(existsSync(seenTempDir)).toBe(false);
    const report = JSON.parse(out.text());
    expect(report).toMatchObject({ ok: true, skill: "duckdb-sql", passed: 1, failed: 0, skipped: 1 });
    expect(report.checks[1]).toMatchObject({ name: "host-duckdb", status: "skip", skipped: "host_binary_missing" });
  });

  test("withTempDir cleans up even when callback throws", async () => {
    let dirRef;
    await expect(
      withTempDir((dir) => {
        dirRef = dir;
        writeFileSync(join(dir, "x"), "1");
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(existsSync(dirRef)).toBe(false);
  });

  test("emitJson scrubs secrets and normalizeError preserves explicit SkillError context", () => {
    const out = makeBufferStream();
    const secret = ["emit", "secret", "value", "123456"].join("_");
    emitJson({ ok: true, msg: "token=" + secret }, { stdout: out, secretValues: [secret] });
    expect(out.text()).not.toContain(secret);
    expect(out.text()).toContain("[REDACTED]");

    const se = new SkillError("GSKILLS_AUDIT_STALE", "Baseline is stale.", {
      skill: "skill-security-audit",
      exitCode: EXIT_CODES.WARNINGS,
      fix: "Run --rebase-baseline old.json --write-baseline new.json.",
      context: { from: "0.9.0", to: "1.0.0" },
    });
    const { envelope, exitCode } = normalizeError(se);
    expect(exitCode).toBe(EXIT_CODES.WARNINGS);
    expect(envelope.context).toEqual({ from: "0.9.0", to: "1.0.0" });
    expect(envelope.trace).toBeUndefined();
  });

  test("runSubprocess resolves timedOut cleanly on pre-aborted and mid-run AbortSignal without leaking listeners", async () => {
    const beforeExit = process.listenerCount("exit");
    const beforeTerm = process.listenerCount("SIGTERM");
    let cleaned = 0;
    const pre = await runSubprocess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      signal: AbortSignal.abort(),
      cleanup: () => { cleaned++; },
    });
    expect(pre.ok).toBe(false);
    expect(pre.timedOut).toBe(true);
    expect(cleaned).toBe(1);
    expect(process.listenerCount("exit")).toBe(beforeExit);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);

    const ac = new AbortController();
    const p = runSubprocess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      signal: ac.signal,
      cleanup: () => { cleaned++; },
    });
    setTimeout(() => ac.abort(), 30);
    const mid = await p;
    expect(mid.ok).toBe(false);
    expect(mid.timedOut).toBe(true);
    expect(cleaned).toBe(2);
    expect(process.listenerCount("exit")).toBe(beforeExit);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
  });

  test("runSubprocess normalizes Infinity, NaN, and >2^31-1 timeoutMs without TimeoutOverflowWarning or premature kill", async () => {
    const inf = await runSubprocess(process.execPath, ["-e", "process.stdout.write('ok')"], { timeoutMs: Infinity });
    expect(inf.ok).toBe(true);
    expect(inf.timedOut).toBe(false);
    expect(inf.stdout).toBe("ok");

    const huge = await runSubprocess(process.execPath, ["-e", "process.stdout.write('ok')"], { timeoutMs: 3e9 });
    expect(huge.ok).toBe(true);
    expect(huge.timedOut).toBe(false);
    expect(huge.stdout).toBe("ok");

    const nan = await runSubprocess(process.execPath, ["-e", "process.stdout.write('ok')"], { timeoutMs: Number.NaN });
    expect(nan.ok).toBe(true);
    expect(nan.timedOut).toBe(false);
  });

  test("writeFileAtomic with force:true preserves existing restrictive mode when mode is omitted", () => {
    const dest = join(root, "secret-mode.txt");
    writeFileAtomic(dest, "v1\n", { mode: 0o600 });
    expect(lstatSync(dest).mode & 0o777).toBe(0o600);

    writeFileAtomic(dest, "v2\n", { force: true });
    expect(readFileSync(dest, "utf8")).toBe("v2\n");
    expect(lstatSync(dest).mode & 0o777).toBe(0o600);
  });

  test("hasJsonFlag and runCli agree on --json=1, --json=0, and --no-json", async () => {
    expect(hasJsonFlag(["--json=1"])).toBe(true);
    expect(hasJsonFlag(["--json=1", "--json=0"])).toBe(false);
    expect(hasJsonFlag(["--json", "--no-json"])).toBe(false);
    expect(parseFlags(["--json", "--no-json"]).flags.json).toBe(false);
    expect(parseFlags(["--no-json", "--json=1"]).flags.json).toBe(true);
    expect(hasJsonFlag(["--", "--json=1"])).toBe(false);

    const out = makeBufferStream();
    const err = makeBufferStream();
    const code = await runCli({
      skill: "skill-security-audit",
      argv: ["--json=1"],
      stdout: out,
      stderr: err,
      traceDir: join(root, "traces-json1"),
      main: () => {
        throw new SkillError("GSKILLS_AUDIT_FAIL", "Structured failure on --json=1.", {
          skill: "skill-security-audit",
          exitCode: EXIT_CODES.USAGE,
          fix: "Adjust input flags.",
        });
      },
    });
    expect(code).toBe(EXIT_CODES.USAGE);
    expect(out.text()).toBe("");
    const parsed = JSON.parse(err.text());
    expect(parsed.error.code).toBe("GSKILLS_AUDIT_FAIL");
    expect(parsed.error.retries_safe).toBe(0);
  });

  test("diagnostics scrub whole key blocks, truncated blocks and sensitive context fields", () => {
    const label = ["PRIVATE", "KEY"].join(" ");
    const begin = ["-----BEGIN", label + "-----"].join(" ");
    const end = ["-----END", label + "-----"].join(" ");
    const marker = "fixture-body-not-a-key";
    for (const text of [begin + "\n" + marker, [begin, marker, end].join("\n")]) {
      expect(scrubSecrets(text)).toBe("[REDACTED]");
    }
    const ctx = Object.fromEntries(["Authorization", "Set-Cookie", "X-API-Key", "sessionToken", "client_secret", "password"]
      .map((k) => [k, marker]));
    expect(Object.values(scrubObject({ ctx }).ctx)).toEqual(Object.keys(ctx).map(() => "[REDACTED]"));
    expect(scrubObject({ ordinary: marker }).ordinary).toBe(marker);
  });

  test("successful JSON follows normal serialization and redacts only selected string values", async () => {
    const marker = "private-test-value";
    const shared = { url: "https://example.com/?key=chapter", text: marker };
    const date = new Date(0);
    const payload = { a: shared, b: shared, date, input_tokens: 7, password_protected: true };
    const expected = { ...payload, date: date.toJSON(), a: { ...shared, text: "[REDACTED]" }, b: { ...shared, text: "[REDACTED]" } };
    const out = makeBufferStream();
    expect(await runCli({ skill: "demo", argv: ["--json"], stdout: out,
      secretValues: new Set([marker]), main: () => ({ data: payload }) })).toBe(0);
    expect(JSON.parse(out.text())).toEqual(expected);
    expect(payload.a.text).toBe(marker);
    const plain = makeBufferStream();
    emitJson(payload, { stdout: plain, secretValues: new Set() });
    expect(JSON.parse(plain.text())).toEqual(JSON.parse(JSON.stringify(payload)));
  });

  test("human selftest output scrubs configured values from skip reasons", async () => {
    const marker = "private-test-marker";
    const out = makeBufferStream();
    await runSelftest({ skill: "sample", stdout: out, secretValues: [marker],
      cases: [{ name: "optional", run: () => ({ skipped: "missing", reason: marker }) }] });
    expect(out.text()).toContain("SKIP");
    expect(out.text()).toContain("[REDACTED]");
    expect(out.text()).not.toContain(marker);
  });

  test("a publication collision on a filesystem without links leaves the winning file alone", async () => {
    const dest = join(root, "exclusive.txt");
    const result = await runSubprocess("node", ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const dest = process.argv[1];
      fs.linkSync = () => {
        fs.writeFileSync(dest, "winner", {flag:"wx"});
        throw Object.assign(new Error(), {code:"ENOTSUP"});
      };
      syncBuiltinESMExports();
      const { writeFileAtomic } = await import("./lib/skill-cli.mjs");
      try { writeFileAtomic(dest, "second"); } catch (err) { console.log(err.code); }
    `, dest], { cwd: REPO });
    expect(result.ok).toBe(true);
    expect(result.stdout.trim()).toBe("GSKILLS_SKILL_DEST_EXISTS");
    expect(readFileSync(dest, "utf8")).toBe("winner");
  });

  test("sanitizeUrlForReport redacts full semicolon/question values and mixed-encoded hash routes", () => {
    const semi = sanitizeUrlForReport("https://example.org/?session=demo;retained&ok=1");
    expect(semi).not.toContain("demo");
    expect(semi).not.toContain("retained");
    expect(semi).toContain("ok=1");

    const qVal = sanitizeUrlForReport("https://example.org/?session=demo?tail_part&ok=1");
    expect(qVal).not.toContain("demo");
    expect(qVal).not.toContain("tail_part");
    expect(qVal).toContain("ok=1");

    const mixedHash = sanitizeUrlForReport("https://example.org/#/route%3Fsession=demo&step=2");
    expect(mixedHash).not.toContain("demo");
    expect(mixedHash).toContain("step=2");

    const dblHash = sanitizeUrlForReport("https://example.org/#/route%253Ftoken=secret_dbl");
    expect(dblHash).not.toContain("secret_dbl");

    const semiAfterPlain = sanitizeUrlForReport("https://example.org/?a=1;session=semi_secret&ok=1");
    expect(semiAfterPlain).not.toContain("semi_secret");
    expect(semiAfterPlain).toContain("a=1");
    expect(semiAfterPlain).toContain("ok=1");

    const encSemiVal = sanitizeUrlForReport("https://example.org/?next=/cb%3Fsession=part1%3Bpart2&ok=1");
    expect(encSemiVal).not.toContain("part1");
    expect(encSemiVal).not.toContain("part2");
    expect(encSemiVal).toContain("ok=1");
  });
});
