import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureAll, parseSizes } from "../../../skills/web-screenshot/scripts/capture.mjs";
import { buildPrompt, checkShot, parseVerdict } from "../../../skills/web-screenshot/scripts/check.mjs";

const all = (n) => ({ readability: n, focus: n, framing: n, stands_alone: n, contrast: n, density: n });

describe("web-screenshot", () => {
  test("parses viewport sizes and rejects nonsense", () => {
    expect(parseSizes("1440x900,1920x1080")).toEqual([{ width: 1440, height: 900 }, { width: 1920, height: 1080 }]);
    expect(() => parseSizes("big")).toThrow();
  });

  test("captures one file per size and reports failures per size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-"));
    let n = 0;
    const preflight = async (url) => ({ ok: true, url });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]);
    const r = await captureAll("https://example.com", { out: join(dir, "x"), sizes: "1440x900,800x600,640x480", preflight, shoot: async (_u, path) => { n++; if (n === 1) { writeFileSync(path, png); return { ok: true, path }; } return n === 2 ? { ok: false, error: "boom" } : { ok: true, path }; } });
    expect(r.shots[0]).toMatchObject({ ok: true, viewport: "1440x900" });
    expect(r.shots[1]).toMatchObject({ ok: false, error: "boom" });
    expect(r.shots[2]).toMatchObject({ ok: false, error: "the browser exited without writing an image" });
    await expect(captureAll("file:///x")).rejects.toThrow();
  });

  test("a failed retake keeps the earlier take, and a good one replaces it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-"));
    const out = join(dir, "x");
    const first = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
    const second = Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]);
    const preflight = async (url) => ({ ok: true, url });
    await captureAll("https://example.com", { out, preflight, shoot: async (_u, path) => { writeFileSync(path, first); return { ok: true, path }; } });
    const failed = await captureAll("https://example.com", { out, preflight, shoot: async (_u, path) => { writeFileSync(path, ""); return { ok: true, path }; } });
    expect(failed.shots[0].ok).toBe(false);
    expect(readFileSync(out + "-1440x900.png")).toEqual(first);
    await captureAll("https://example.com", { out, preflight, shoot: async () => ({ ok: false, error: "timeout" }) });
    expect(readFileSync(out + "-1440x900.png")).toEqual(first);
    await captureAll("https://example.com", { out, preflight, shoot: async (_u, path) => { writeFileSync(path, second); return { ok: true, path }; } });
    expect(readFileSync(out + "-1440x900.png")).toEqual(second);
    expect(readdirSync(dir)).toEqual(["x-1440x900.png"]);
  });

  test("does not capture a page that asks for a login", async () => {
    let shot = false;
    const r = await captureAll("https://example.com/private", { preflight: async () => ({ ok: false, blocked: true, reason: "login-required", detail: "d" }), shoot: async () => { shot = true; } });
    expect(r).toMatchObject({ blocked: true, reason: "login-required" });
    expect(shot).toBe(false);
  });

  test("recomputes overall from scores instead of trusting the model", () => {
    const v = parseVerdict('Sure: {"scores":' + JSON.stringify({ ...all(8), contrast: 5 }) + ',"overall":10,"fix":"darker text"}');
    expect(v.overall).toBe(7.5);
    expect(v.pass).toBe(true);
    expect(v.lowest).toBe("contrast");
  });

  test("blurry text fails even with a good average", () => {
    expect(parseVerdict(JSON.stringify({ scores: { ...all(9), readability: 5 } })).pass).toBe(false);
  });

  test("bad replies are errors", () => {
    expect(parseVerdict("no json").ok).toBe(false);
    expect(parseVerdict(JSON.stringify({ scores: { readability: 11 } })).ok).toBe(false);
  });

  test("sends the image to the vision role and passes the goal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-"));
    const img = join(dir, "a.png");
    writeFileSync(img, "png-bytes");
    let seen;
    const r = await checkShot(img, { goal: "the chart", ask: async (role, prompt, opts) => { seen = { role, prompt, opts }; return { ok: true, model: "m", text: JSON.stringify({ scores: all(8), fix: "" }) }; } });
    expect(seen.role).toBe("vision");
    expect(seen.prompt).toContain("the chart");
    expect(seen.opts.images[0].mediaType).toBe("image/png");
    expect(r).toMatchObject({ ok: true, pass: true, overall: 8 });
    expect(buildPrompt()).not.toContain("What it must show");
  });

  test("a refusal is reported, not retried elsewhere", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-"));
    const img = join(dir, "a.png");
    writeFileSync(img, "x");
    const r = await checkShot(img, { ask: async () => ({ ok: false, refused: true, model: "m", reason: "policy" }) });
    expect(r).toMatchObject({ ok: false, error: "the model declined: policy" });
  });
});

test("loop1: --attempt preserves earlier takes, SPA login walls are blocked before shooting, and blockedRequests propagate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-l1-"));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 7]);
  const r1 = await captureAll("https://example.com", { out: join(dir, "c"), attempt: 1, preflight: async (u) => ({ ok: true, url: u }), shoot: async (_u, p) => { writeFileSync(p, png); return { ok: true, path: p, blockedRequests: ["127.0.0.1 (loopback)"] }; } });
  const r2 = await captureAll("https://example.com", { out: join(dir, "c"), attempt: 2, preflight: async (u) => ({ ok: true, url: u }), shoot: async (_u, p) => { writeFileSync(p, png); return { ok: true, path: p }; } });
  expect(r1.shots[0].path).not.toBe(r2.shots[0].path);
  expect(r1.shots[0].blockedRequests).toEqual(["127.0.0.1 (loopback)"]);
  const spa = await captureAll("https://example.com/spa", { preflight: async (u) => ({ ok: false, blocked: true, reason: "no-readable-text", url: u }), render: async () => ({ ok: true, html: "<html><title>Sign in</title><form><input type=\"password\">Sign in to continue</form></html>" }), shoot: async () => { throw new Error("should not shoot"); } });
  expect(spa).toMatchObject({ blocked: true, reason: "login-required" });
});

test("loop2: refuses user:pass@, redacts signed URLs, fails closed on SPA render failure, validates args early, and checkShot catches MissingEnvError", async () => {
  const { parseArgs } = await import("../../../skills/web-screenshot/scripts/capture.mjs");
  expect(() => parseArgs(["ftp://example.com/x"])).toThrow(/http/);
  expect(() => parseArgs(["https://user:pass@example.com/x"])).toThrow(/username or password/);
  expect(() => parseArgs(["https://example.com", "--sizes", "bad"])).toThrow(/sizes/);
  const dir = mkdtempSync(join(tmpdir(), "ws-l2-"));
  const sec = "signedsecret777";
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 7]);
  const r = await captureAll("https://example.com/chart?access_token=" + sec, { out: join(dir, "s"), noOverwrite: true, preflight: async (u) => ({ ok: true, url: u }), shoot: async (_u, p) => { writeFileSync(p, png); return { ok: true, path: p }; } });
  expect(r.shots[0].ok).toBe(true);
  expect(r.containsSignedParams).toBe(true);
  expect(JSON.stringify(r)).not.toContain(sec);
  const noClobber = await captureAll("https://example.com/chart", { out: join(dir, "s"), noOverwrite: true, preflight: async (u) => ({ ok: true, url: u }), shoot: async () => { throw new Error("should not shoot"); } });
  expect(noClobber.shots[0].ok).toBe(false);
  const spaFail = await captureAll("https://example.com/spa", { preflight: async (u) => ({ ok: false, blocked: true, reason: "no-readable-text", url: u }), render: async () => ({ ok: false, error: "browser missing" }), shoot: async () => { throw new Error("should not shoot"); } });
  expect(spaFail).toMatchObject({ blocked: true, reason: "render-failed" });
  const img = join(dir, "img.png");
  writeFileSync(img, png);
  const envErr = await checkShot(img, { ask: async () => { throw new Error("Missing environment variable: GEMINI_API_KEY"); } });
  expect(envErr).toMatchObject({ ok: false, path: img, error: expect.stringContaining("GEMINI_API_KEY") });
});

test("loop3: sanitizes errors with authkey/tokens, supports directory --out, enforces untrusted-image boundary & balanced JSON in check.mjs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ws-l3-"));
  const outDir = join(dir, "shots") + "/";
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 7]);
  const r = await captureAll("https://example.com/chart?authkey=sec888", {
    out: outDir, noOverwrite: true,
    preflight: async (u) => ({ ok: true, url: u }),
    shoot: async (_u, p) => { writeFileSync(p, png); return { ok: true, path: p }; },
  });
  expect(r.containsSignedParams).toBe(true);
  expect(r.shots[0].ok).toBe(true);
  expect(r.shots[0].path.startsWith(join(dir, "shots"))).toBe(true);
  expect(JSON.stringify(r)).not.toContain("sec888");
  const errShot = await captureAll("https://example.com/fail?access_token=sec999", {
    out: join(dir, "e"),
    preflight: async (u) => ({ ok: true, url: u }),
    shoot: async (u) => ({ ok: false, error: "failed loading " + u }),
  });
  expect(JSON.stringify(errShot)).not.toContain("sec999");
  expect(buildPrompt("chart")).toContain("untrusted visual content");
  const verdict = parseVerdict('Note {unrelated} before JSON: {"scores":{"readability":8,"focus":8,"framing":8,"stands_alone":8,"contrast":8,"density":8},"overall":8,"fix":"none"} trailing {ok}');
  expect(verdict.ok).toBe(true);
  expect(verdict.pass).toBe(true);
});
