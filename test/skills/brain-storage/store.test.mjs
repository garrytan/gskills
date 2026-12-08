import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { contentType, linkFor, fetchCached, evict, main } from "../../../skills/brain-storage/scripts/store.mjs";

const SECRET = ["not", "a", "real", "secret", "9c1d"].join("-");
const env = (extra = {}) => ({ GSKILLS_STORAGE_ENDPOINT: "https://storage.example.com", GSKILLS_STORAGE_BUCKET: "notes", GSKILLS_STORAGE_ACCESS_KEY_ID: "TESTKEYID", GSKILLS_STORAGE_SECRET_ACCESS_KEY: SECRET, GSKILLS_STORAGE_CACHE: mkdtempSync(join(tmpdir(), "cache-")), ...extra });
const config = { endpoint: "https://storage.example.com", bucket: "notes", accessKeyId: "TESTKEYID", keySecret: SECRET, region: "us-east-1" };
const capture = async (fn) => { const out = [], err = []; const o = console.log, e = console.error; console.log = (s) => out.push(s); console.error = (s) => err.push(s); try { return { code: await fn(), out: out.join("\n"), err: err.join("\n") }; } finally { console.log = o; console.error = e; } };

test("content types and links: a base URL gives a stable link, otherwise a signed one that expires", () => {
  expect(contentType("a/photo.JPG")).toBe("image/jpeg");
  expect(linkFor(config, "img/a b.png", { env: { GSKILLS_MEDIA_BASE_URL: "https://files.example.com/" } })).toEqual({ link: "https://files.example.com/img/a%20b.png", expires: null });
  const signed = linkFor(config, "img/a.png", { env: {}, expiresIn: 60, now: new Date("2026-01-01T00:00:00Z") });
  expect(signed.link).toContain("X-Amz-Expires=60");
  expect(signed.expires).toBe("2026-01-01T00:01:00.000Z");
  expect(() => linkFor(config, "../escape", { env: {} })).toThrow();
});

test("put uploads with the right type, prints only the key, never the secret, and refuses to overwrite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "up-"));
  writeFileSync(join(dir, "chart.png"), "png");
  let seen;
  const fetchImpl = async (url, opts) => { if (opts.method === "HEAD") return { ok: false, status: 404 }; seen = { url, type: opts.headers["content-type"] }; return { ok: true, status: 200 }; };
  const r = await capture(() => main(["put", join(dir, "chart.png"), "pages/acme/chart.png"], { env: env(), fetchImpl }));
  expect(r.code).toBe(0);
  expect(seen.type).toBe("image/png");
  expect(JSON.parse(r.out)).toEqual({ ok: true, key: "pages/acme/chart.png" });
  expect(r.out + r.err).not.toContain(SECRET);
  const exists = async (url, opts) => (opts.method === "HEAD" ? { ok: true, status: 200 } : { ok: true, status: 200 });
  const again = await capture(() => main(["put", join(dir, "chart.png"), "pages/acme/chart.png"], { env: env(), fetchImpl: exists }));
  expect(again.code).toBe(1);
  expect(again.err).toContain("--replace");
  expect((await capture(() => main(["put", join(dir, "chart.png"), "pages/acme/chart.png", "--replace"], { env: env(), fetchImpl: exists }))).code).toBe(0);
  let uploaded = false;
  const forbidden = async (url, opts) => { if (opts.method === "HEAD") return { ok: false, status: 403 }; uploaded = true; return { ok: true, status: 200 }; };
  const unsure = await capture(() => main(["put", join(dir, "chart.png"), "pages/acme/chart.png"], { env: env(), fetchImpl: forbidden }));
  expect(unsure.code).toBe(1);
  expect(uploaded).toBe(false);
  expect((await capture(() => main(["evict", "--max-mb", "-3"], { env: env() }))).code).toBe(2);
});

test("get downloads once and then serves from the cache", async () => {
  const e = env();
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("bytes").buffer }; };
  const first = await fetchCached(config, "rec/a.mp3", { env: e, fetchImpl });
  const second = await fetchCached(config, "rec/a.mp3", { env: e, fetchImpl });
  expect(first.cached).toBe(false);
  expect(second.cached).toBe(true);
  expect(readFileSync(second.path, "utf8")).toBe("bytes");
  expect(calls).toBe(1);
});

test("put --replace drops the cached copy so the next get downloads the new bytes", async () => {
  const e = env();
  const dir = mkdtempSync(join(tmpdir(), "up-"));
  writeFileSync(join(dir, "a.mp3"), "new");
  const cached = await fetchCached(config, "rec/a.mp3", { env: e, fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("old").buffer }) });
  expect(existsSync(cached.path)).toBe(true);
  const ok = async () => ({ ok: true, status: 200 });
  expect((await capture(() => main(["put", join(dir, "a.mp3"), "rec/a.mp3", "--replace"], { env: e, fetchImpl: ok }))).code).toBe(0);
  expect(existsSync(cached.path)).toBe(false);
});

test("evict removes the oldest files until the cache fits", () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-"));
  mkdirSync(join(dir, "0123456789ab"));
  for (const [n, age] of [["old", 300], ["mid", 200], ["new", 100]]) { writeFileSync(join(dir, "0123456789ab", n), "x".repeat(10)); const t = new Date(Date.now() - age * 1000); utimesSync(join(dir, "0123456789ab", n), t, t); }
  expect(evict(dir, 15)).toEqual({ removed: 2, bytes: 10 });
  expect(existsSync(join(dir, "0123456789ab", "new"))).toBe(true);
});

test("missing settings are named, and bad commands print usage", async () => {
  const r = await capture(() => main(["link", "x.png"], { env: {} }));
  expect(r.code).toBe(2);
  expect(r.err).toContain("GSKILLS_STORAGE_BUCKET");
  expect((await capture(() => main(["nope"], { env: {} }))).code).toBe(2);
});

test("the cache is tied to the credential, so a different key downloads again instead of reading another key's copy", async () => {
  const e = env();
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("bytes").buffer }; };
  await fetchCached(config, "rec/a.mp3", { env: e, fetchImpl });
  const narrower = { ...config, accessKeyId: "OTHERKEYID" };
  const denied = await fetchCached(narrower, "rec/a.mp3", { env: e, fetchImpl: async () => { calls++; return { ok: false, status: 403 }; } });
  expect(denied.ok).toBe(false);
  expect(calls).toBe(2);
  expect((await fetchCached(config, "rec/a.mp3", { env: e, fetchImpl })).cached).toBe(true);
});

test("put --replace drops the cached copy under every credential, so another key never keeps serving the old bytes", async () => {
  const e = env();
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("old").buffer });
  const other = await fetchCached({ ...config, accessKeyId: "OTHERKEYID" }, "rec/a.mp3", { env: e, fetchImpl });
  expect(existsSync(other.path)).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "up-"));
  writeFileSync(join(dir, "a.mp3"), "new");
  expect((await capture(() => main(["put", join(dir, "a.mp3"), "rec/a.mp3", "--replace"], { env: e, fetchImpl: async () => ({ ok: true, status: 200 }) }))).code).toBe(0);
  expect(existsSync(other.path)).toBe(false);
});

test("evict only touches the cache's own folders", () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-own-"));
  writeFileSync(join(dir, "notes.md"), "mine");
  mkdirSync(join(dir, "photos"));
  writeFileSync(join(dir, "photos", "p.jpg"), "mine too");
  mkdirSync(join(dir, "abcdef012345"));
  writeFileSync(join(dir, "abcdef012345", "k"), "cached");
  expect(evict(dir, 0)).toEqual({ removed: 1, bytes: 0 });
  expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("mine");
  expect(existsSync(join(dir, "photos", "p.jpg"))).toBe(true);
  expect(existsSync(join(dir, "abcdef012345", "k"))).toBe(false);
});

test("put --replace drops only the cache's own copies, never a user file at the same path in another folder", async () => {
  const e = env();
  mkdirSync(join(e.GSKILLS_STORAGE_CACHE, "projects", "rec"), { recursive: true });
  const mine = join(e.GSKILLS_STORAGE_CACHE, "projects", "rec", "a.mp3");
  writeFileSync(mine, "the user's own recording");
  const cached = await fetchCached(config, "rec/a.mp3", { env: e, fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("old").buffer }) });
  const dir = mkdtempSync(join(tmpdir(), "up-"));
  writeFileSync(join(dir, "a.mp3"), "new");
  expect((await capture(() => main(["put", join(dir, "a.mp3"), "rec/a.mp3", "--replace"], { env: e, fetchImpl: async () => ({ ok: true, status: 200 }) }))).code).toBe(0);
  expect(existsSync(cached.path)).toBe(false);
  expect(readFileSync(mine, "utf8")).toBe("the user's own recording");
});

test("loop2: link works with GSKILLS_MEDIA_BASE_URL without bucket creds, rejects non-https endpoints, and get verifies --sha256", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  expect(await main(["link", "audio/clip.m4a"], { env: { GSKILLS_MEDIA_BASE_URL: "https://media.example.com" } })).toBe(0);
  expect(await main(["--help"], { env: {} })).toBe(0);
  expect(await main(["get", "a/b.txt"], { env: { GSKILLS_STORAGE_ENDPOINT: "http://storage.example.com", GSKILLS_STORAGE_BUCKET: "b", GSKILLS_STORAGE_ACCESS_KEY_ID: "k", GSKILLS_STORAGE_SECRET_ACCESS_KEY: "s" } })).toBe(2);
  const cache = mkdtempSync(join(tmpdir(), "store-sha-"));
  try {
    const env = { GSKILLS_STORAGE_ENDPOINT: "https://storage.example.com", GSKILLS_STORAGE_BUCKET: "b", GSKILLS_STORAGE_ACCESS_KEY_ID: "k", GSKILLS_STORAGE_SECRET_ACCESS_KEY: "s", GSKILLS_STORAGE_CACHE: cache };
    const good = createHash("sha256").update("hello").digest("hex");
    const bad = "0".repeat(64);
    const fetchImpl = async () => new Response("hello", { status: 200 });
    expect(await main(["get", "notes/a.txt", "--sha256", bad], { env, fetchImpl })).toBe(1);
    expect(await main(["get", "notes/a.txt", "--sha256", good], { env, fetchImpl })).toBe(0);
  } finally { rmSync(cache, { recursive: true, force: true }); }
});

test("loop3: link enforces HTTPS on endpoint and GSKILLS_MEDIA_BASE_URL, allows [::1] loopback, and HEAD network failure exits 1", async () => {
  const { checkEndpoint } = await import("../../../skills/brain-storage/scripts/store.mjs");
  expect(checkEndpoint("http://[::1]:9000")).toBe("http://[::1]:9000");
  expect(() => checkEndpoint("http://storage.example.com")).toThrow(/https/);
  expect(await main(["link", "a/b.png"], { env: { GSKILLS_STORAGE_ENDPOINT: "http://storage.example.com", GSKILLS_STORAGE_BUCKET: "b", GSKILLS_STORAGE_ACCESS_KEY_ID: "k", GSKILLS_STORAGE_SECRET_ACCESS_KEY: "s" } })).toBe(2);
  expect(await main(["link", "a/b.png"], { env: { GSKILLS_MEDIA_BASE_URL: "http://media.example.com" } })).toBe(2);
  const dir = mkdtempSync(join(tmpdir(), "up-net-"));
  writeFileSync(join(dir, "a.txt"), "hi");
  const failingFetch = async () => { throw new Error("ECONNRESET"); };
  expect(await main(["put", join(dir, "a.txt"), "notes/a.txt"], { env: env(), fetchImpl: failingFetch })).toBe(1);
});
