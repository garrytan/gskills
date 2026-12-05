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
