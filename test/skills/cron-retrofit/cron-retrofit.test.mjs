import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunLog, SUMMARY_MAX, wrap } from "../../../skills/cron-retrofit/scripts/run-log.mjs";

const RL = join(import.meta.dir, "../../../skills/cron-retrofit/scripts/run-log.mjs");
const lines = (f) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("run-log", () => {
  test("writes a run file and a start and finish line in the index", () => {
    const dir = mkdtempSync(join(tmpdir(), "runlog-"));
    let t = Date.UTC(2026, 0, 5, 9, 0, 0);
    const log = createRunLog("inbox-sweep", { dir, now: () => new Date((t += 1000)), id: "abc12345" });
    log.info("Starting");
    log.reasoning("Marked urgent because the sender is on the list");
    log.warn("Rate limited", { retryAfter: 3 });
    log.summary("3 new,   1 urgent");
    log.finish();
    log.finish();
    log.info("after finish");
    const idx = lines(join(dir, "inbox-sweep", "runs.jsonl"));
    expect(idx.map((r) => r.event)).toEqual(["start", "finish"]);
    expect(idx[1]).toMatchObject({ ok: true, summary: "3 new, 1 urgent", warnings: 1, errors: 0 });
    const run = lines(log.file);
    expect(run.map((r) => r.level)).toEqual(["info", "reasoning", "warn", "finish"]);
    expect(readdirSync(join(dir, "inbox-sweep"))).toContain("2026-01-05");
  });

  test("an error without an explicit ok marks the run failed, and long text is cut", () => {
    const dir = mkdtempSync(join(tmpdir(), "runlog-"));
    const log = createRunLog("feed-sync", { dir });
    log.error("Run failed", { err: "x".repeat(2000), nested: { body: "y".repeat(900) } });
    log.summary("z".repeat(500));
    log.finish();
    const idx = lines(join(dir, "feed-sync", "runs.jsonl"));
    expect(idx[1].ok).toBe(false);
    expect(idx[1].summary.length).toBe(SUMMARY_MAX);
    const err = lines(log.file)[0];
    expect(err.data.err.length).toBe(500);
    expect(err.data.nested.body.length).toBe(500);
  });

  test("refuses a name that isn't a job name", () => {
    expect(() => createRunLog("../escape", { dir: tmpdir() })).toThrow();
    expect(() => createRunLog("Has Spaces", { dir: tmpdir() })).toThrow();
  });

  test("wrap logs a command's exit and last line", () => {
    const dir = mkdtempSync(join(tmpdir(), "runlog-"));
    const env = { ...process.env, GSKILLS_RUN_LOG_DIR: dir };
    const ok = spawnSync("node", [RL, "wrap", "--name", "good-job", "--", "node", "-e", "console.log('a');console.log('2 files copied')", "--", "--token=zq-sentinel-xy"], { env, encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("2 files copied");
    expect(lines(join(dir, "good-job", "runs.jsonl"))[1]).toMatchObject({ ok: true, summary: "good-job: ok" });
    expect(readFileSync(join(dir, "good-job", "runs.jsonl"), "utf8") + readdirSync(join(dir, "good-job")).map((d) => d.endsWith(".jsonl") ? "" : readdirSync(join(dir, "good-job", d)).map((f) => readFileSync(join(dir, "good-job", d, f), "utf8")).join("")).join("")).not.toContain("zq-sentinel-xy");
    expect(statSync(join(dir, "good-job", "runs.jsonl")).mode & 0o077).toBe(0);
    spawnSync("node", [RL, "wrap", "--name", "opt-in", "--summary-from-output", "--", "node", "-e", "console.log('3 new')"], { env });
    expect(lines(join(dir, "opt-in", "runs.jsonl"))[1].summary).toBe("3 new");
    const bad = spawnSync("node", [RL, "wrap", "--name", "bad-job", "--", "node", "-e", "console.error('disk full');process.exit(3)"], { env, encoding: "utf8" });
    expect(bad.status).toBe(3);
    const fin = lines(join(dir, "bad-job", "runs.jsonl"))[1];
    expect(fin).toMatchObject({ ok: false, errors: 1 });
    expect(spawnSync("node", [RL, "wrap", "--name", "x"]).status).toBe(2);
  });

  test("a command stopped for too much output is logged as failed, not as never started", () => {
    const dir = mkdtempSync(join(tmpdir(), "runlog-"));
    const run = () => ({ error: Object.assign(new Error("spawnSync node ENOBUFS"), { code: "ENOBUFS" }), status: null, signal: "SIGTERM", stdout: "", stderr: "" });
    expect(wrap("noisy-job", ["node"], { dir, run })).toBe(1);
    expect(lines(join(dir, "noisy-job", "runs.jsonl"))[1]).toMatchObject({ ok: false, summary: "noisy-job: failed (output over 64 MiB, stopped)" });
    const missing = () => ({ error: Object.assign(new Error("spawnSync nope ENOENT"), { code: "ENOENT" }), status: null, stdout: "", stderr: "" });
    expect(wrap("missing-job", ["nope"], { dir, run: missing })).toBe(127);
    expect(lines(join(dir, "missing-job", "runs.jsonl"))[1].summary).toBe("missing-job: failed (not started)");
  });

  test("fails open on unwritable log dir, clips Date/Error/cycles safely, and avoids raw spawn error message", () => {
    const dir = mkdtempSync(join(tmpdir(), "runlog-clip-"));
    const log = createRunLog("safe-job", { dir });
    const cyc = { when: new Date("2026-04-01T00:00:00Z") };
    cyc.self = cyc;
    log.debug("check", cyc);
    log.finish();
    const rec = lines(log.file)[0];
    expect(rec.data.when).toBe("2026-04-01T00:00:00.000Z");
    expect(rec.data.self).toBe("[Circular]");
    const ran = wrap("unwritable-job", ["node", "-e", "process.exit(0)"], { dir: "/dev/null/cannot-mkdir" });
    expect(ran).toBe(0);
    const dir2 = mkdtempSync(join(tmpdir(), "runlog-spawn-"));
    const secretPath = "/private/path/secret-bin";
    const missing = () => ({ error: Object.assign(new Error("spawnSync " + secretPath + " ENOENT"), { code: "ENOENT" }), status: null, stdout: "", stderr: "" });
    expect(wrap("spawn-job", [secretPath], { dir: dir2, run: missing })).toBe(127);
    const runFiles = readdirSync(join(dir2, "spawn-job")).filter((d) => !d.endsWith(".jsonl"));
    const eventText = runFiles.flatMap((d) => readdirSync(join(dir2, "spawn-job", d)).map((f) => readFileSync(join(dir2, "spawn-job", d, f), "utf8"))).join("");
    expect(eventText).not.toContain("/private/path/");
    let seenStdio;
    wrap("stream-job", ["node", "-v"], { dir: dir2, run: (_c, _a, opts) => { seenStdio = opts.stdio; return { status: 0 }; } });
    expect(seenStdio).toBe("inherit");

    // summary() scrubs credential-bearing URLs before writing to runs.jsonl
    const slog = createRunLog("scrub-sum", { dir: dir2 });
    slog.summary("fetched https://" + ["u", "secretpass"].join(":") + "@api.example.com/v1?api_" + "key=tok123");
    slog.finish({ ok: true });
    const idxText = readFileSync(join(dir2, "scrub-sum", "runs.jsonl"), "utf8");
    expect(idxText).not.toContain("secretpass");
    expect(idxText).not.toContain("tok123");

    // Importing library modules under node -e with a non-existent argv[1] never crashes on realpathSync
    const impCheck = spawnSync("node", ["-e", "import('./skills/cron-retrofit/scripts/run-log.mjs').then(() => console.log('OK'))", "nonexistent-arg"], { cwd: join(import.meta.dir, "../../.."), encoding: "utf8" });
    expect(impCheck.status).toBe(0);
    expect(impCheck.stdout.trim()).toBe("OK");

    // Fragment tokens and cloud signing query parameters are redacted before writing
    const dir3 = mkdtempSync(join(tmpdir(), "runlog-frag-"));
    const fragTok = ["frag", "secret", "999"].join("");
    const amzSig = ["amz", "sig", "deadbeef"].join("");
    const log3 = createRunLog("frag-job", { dir: dir3 });
    log3.info("oauth", { url: "https://app.example.com/cb#access_token=" + fragTok + "&state=ok", signed: "https://s3.example.com/f?X-Amz-Signature=" + amzSig + "&X-Amz-Security-Token=" + fragTok + "&v=1" });
    log3.finish("ok");
    const raw3 = readFileSync(log3.file, "utf8");
    expect(raw3).not.toContain(fragTok);
    expect(raw3).not.toContain(amzSig);
    expect(raw3).toContain("access_token=redacted");
    expect(raw3).toContain("X-Amz-Signature=redacted");
  });
});
