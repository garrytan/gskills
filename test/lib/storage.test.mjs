import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { storageConfig, presignUrl, checkKey, uploadFile, downloadFile } from "../../lib/storage.mjs";
import { MissingEnvError } from "../../lib/env.mjs";

// The example request and credentials published in Amazon S3's documentation for query-string signing.
// Seeded values are split into parts so this file never holds a value a secret scanner would flag.
const ID = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
const AWS_EXAMPLE = { endpoint: "https://s3.amazonaws.com", bucket: "examplebucket", region: "us-east-1", virtualHost: true, accessKeyId: ID, keySecret: ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/") };

test("presigned URLs match Amazon's published example", () => {
  const url = presignUrl(AWS_EXAMPLE, { key: "test.txt", expiresIn: 86400, now: new Date("2013-05-24T00:00:00Z") });
  expect(url).toBe("https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=" + ID + "%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
});

test("path-style URLs put the bucket in the path and encode the key", () => {
  const url = presignUrl({ ...AWS_EXAMPLE, endpoint: "https://storage.example.com", virtualHost: false, region: "auto" }, { method: "PUT", key: "notes/a b(1).pdf" });
  expect(url.startsWith("https://storage.example.com/examplebucket/notes/a%20b%281%29.pdf?")).toBe(true);
  expect(url).toContain("auto%2Fs3%2Faws4_request");
});

test("storageConfig reads the user's settings and names every missing one", () => {
  let err;
  try { storageConfig({ env: { GSKILLS_STORAGE_BUCKET: "b" } }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(MissingEnvError);
  expect(err.missing).toEqual(["GSKILLS_STORAGE_ENDPOINT", "GSKILLS_STORAGE_ACCESS_KEY_ID", "GSKILLS_STORAGE_SECRET_ACCESS_KEY"]);
  const cfg = storageConfig({ env: { GSKILLS_STORAGE_ENDPOINT: "https://storage.example.com", GSKILLS_STORAGE_BUCKET: "b", GSKILLS_STORAGE_ACCESS_KEY_ID: "id", GSKILLS_STORAGE_SECRET_ACCESS_KEY: "s" } });
  expect(cfg).toMatchObject({ region: "us-east-1", virtualHost: false, bucket: "b" });
});

test("temporary credentials add a signed session token", () => {
  const url = presignUrl({ ...AWS_EXAMPLE, tempToken: "session/token+1" }, { key: "test.txt", now: new Date("2013-05-24T00:00:00Z") });
  expect(url).toContain("X-Amz-Security-Token=session%2Ftoken%2B1&X-Amz-SignedHeaders=host");
  expect(url).not.toContain("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
});

test("a failed download leaves an existing file untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-storage-"));
  const out = join(dir, "keep.txt");
  writeFileSync(out, "original");
  const impl = async () => ({ ok: true, status: 200, arrayBuffer: async () => { throw new Error("connection dropped"); } });
  const r = await downloadFile({ ...AWS_EXAMPLE, endpoint: "https://storage.example.com", virtualHost: false }, "k.txt", out, { fetchImpl: impl });
  expect(r.ok).toBe(false);
  expect(readFileSync(out, "utf8")).toBe("original");
});

test("keys must be plain relative paths", () => {
  for (const bad of ["", "/abs", "a/../b", "a//b", "./a"]) expect(() => checkKey(bad)).toThrow();
  expect(checkKey("a/b.pdf")).toBe("a/b.pdf");
  expect(() => presignUrl(AWS_EXAMPLE, { key: "a", expiresIn: 0 })).toThrow();
});

test("upload and download go through one presigned request each", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-storage-"));
  const src = join(dir, "in.txt");
  writeFileSync(src, "hello");
  const calls = [];
  const impl = async (url, init = {}) => { calls.push({ url, method: init.method || "GET" }); return new Response(init.method === "PUT" ? "" : "stored bytes", { status: 200 }); };
  const cfg = { ...AWS_EXAMPLE, endpoint: "https://storage.example.com", virtualHost: false };
  expect(await uploadFile(cfg, src, "x/in.txt", { fetchImpl: impl })).toEqual({ ok: true, key: "x/in.txt" });
  const out = join(dir, "sub", "out.txt");
  expect((await downloadFile(cfg, "x/in.txt", out, { fetchImpl: impl })).ok).toBe(true);
  expect(readFileSync(out, "utf8")).toBe("stored bytes");
  expect(calls.map((c) => c.method)).toEqual(["PUT", "GET"]);
  expect(calls.every((c) => c.url.startsWith("https://storage.example.com/examplebucket/x/in.txt?"))).toBe(true);
  const failing = async () => new Response("", { status: 403 });
  expect(await uploadFile(cfg, src, "x/in.txt", { fetchImpl: failing })).toMatchObject({ ok: false, status: 403 });
});

// A stand-in storage service. With conditional writes it checks and stores in one
// step, the way S3 does; without them it answers "not implemented" to the condition.
function mockService({ conditional = true } = {}) {
  const objects = new Map();
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method || "GET";
    const key = new URL(url).pathname;
    const condition = init.headers?.["if-none-match"];
    calls.push({ method, condition });
    await new Promise((r) => setTimeout(r, 1));
    if (method === "HEAD") return new Response(null, { status: objects.has(key) ? 200 : 404 });
    if (method !== "PUT") return new Response(objects.get(key) ?? "", { status: objects.has(key) ? 200 : 404 });
    if (condition !== undefined && !conditional) return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
    if (condition === "*" && objects.has(key)) return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
    objects.set(key, Buffer.from(init.body).toString());
    return new Response("", { status: 200 });
  };
  return { objects, calls, impl };
}

function twoFiles() {
  const dir = mkdtempSync(join(tmpdir(), "gskills-storage-"));
  writeFileSync(join(dir, "a.txt"), "from writer A");
  writeFileSync(join(dir, "b.txt"), "from writer B");
  return [join(dir, "a.txt"), join(dir, "b.txt")];
}

const CFG = { ...AWS_EXAMPLE, endpoint: "https://storage.example.com", virtualHost: false };

test("with overwrite false, two racing writers never overwrite: one is stored, the other learns the key exists", async () => {
  const [a, b] = twoFiles();
  const svc = mockService();
  for (let i = 0; i < 20; i++) {
    const key = "race/" + i + ".txt";
    const results = await Promise.all([uploadFile(CFG, a, key, { overwrite: false, fetchImpl: svc.impl }), uploadFile(CFG, b, key, { overwrite: false, fetchImpl: svc.impl })]);
    const won = results.filter((r) => r.ok);
    const lost = results.filter((r) => !r.ok);
    expect(won).toHaveLength(1);
    expect(won[0].conditional).toBe(true);
    expect(lost).toEqual([{ ok: false, key, status: 412, exists: true, error: "an object already exists at " + key }]);
    expect(svc.objects.get("/examplebucket/" + key)).toBe(results[0].ok ? "from writer A" : "from writer B");
  }
  expect(svc.calls.every((c) => c.method === "PUT" && c.condition === "*")).toBe(true);
  expect(await uploadFile(CFG, b, "race/0.txt", { overwrite: false, fetchImpl: svc.impl })).toMatchObject({ ok: false, exists: true });
});

test("a conflict from a concurrent conditional upload is retried once, then reported as already existing", async () => {
  const [a] = twoFiles();
  const answers = [409, 412];
  const calls = [];
  const impl = async (url, init) => { calls.push(init.headers["if-none-match"]); return new Response("", { status: answers.shift() }); };
  expect(await uploadFile(CFG, a, "k.txt", { overwrite: false, fetchImpl: impl })).toMatchObject({ ok: false, exists: true, status: 412 });
  expect(calls).toEqual(["*", "*"]);
});

test("on a service without conditional writes, overwrite false falls back to checking first", async () => {
  const [a, b] = twoFiles();
  const svc = mockService({ conditional: false });
  expect(await uploadFile(CFG, a, "x.txt", { overwrite: false, fetchImpl: svc.impl })).toEqual({ ok: true, key: "x.txt", conditional: false });
  expect(svc.calls).toEqual([{ method: "PUT", condition: "*" }, { method: "HEAD", condition: undefined }, { method: "PUT", condition: undefined }]);
  svc.calls.length = 0;
  expect(await uploadFile(CFG, b, "x.txt", { overwrite: false, fetchImpl: svc.impl })).toMatchObject({ ok: false, exists: true, status: 200 });
  expect(svc.calls.map((c) => c.method)).toEqual(["PUT", "HEAD"]);
  expect(svc.objects.get("/examplebucket/x.txt")).toBe("from writer A");

  const notImplemented = async (url, init) => (init.method === "HEAD" ? new Response(null, { status: 503 }) : new Response("<Error><Code>NotImplemented</Code></Error>", { status: 400 }));
  expect(await uploadFile(CFG, a, "y.txt", { overwrite: false, fetchImpl: notImplemented })).toMatchObject({ ok: false, status: 503 });
  const denied = async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
  expect(await uploadFile(CFG, a, "y.txt", { overwrite: false, fetchImpl: denied })).toMatchObject({ ok: false, status: 403 });
});

test("by default an upload replaces what is there and sends no condition", async () => {
  const [a, b] = twoFiles();
  const svc = mockService();
  expect((await uploadFile(CFG, a, "z.txt", { fetchImpl: svc.impl })).ok).toBe(true);
  expect(await uploadFile(CFG, b, "z.txt", { fetchImpl: svc.impl })).toEqual({ ok: true, key: "z.txt" });
  expect(svc.objects.get("/examplebucket/z.txt")).toBe("from writer B");
  expect(svc.calls.every((c) => c.condition === undefined)).toBe(true);
});

test("no storage host or bucket is built into the helper", () => {
  const text = readFileSync(new URL("../../lib/storage.mjs", import.meta.url), "utf8");
  expect(text).not.toMatch(/https?:\/\/[a-z0-9.-]+\.[a-z]{2,}/i);
});
