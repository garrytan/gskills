// Runs uploadFile and downloadFile against a real MinIO server in Docker, so
// the no-overwrite upload is checked against a real S3-compatible store, not
// only a stand-in. Skipped when Docker is not available or the image can't be
// pulled. MinIO no longer publishes images on Docker Hub; the default is
// Chainguard's build of MinIO, pinned by digest, and GSKILLS_TEST_MINIO_IMAGE
// picks another.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadFile, presignUrl, uploadFile } from "../../lib/storage.mjs";

const IMAGE = process.env.GSKILLS_TEST_MINIO_IMAGE || "cgr.dev/chainguard/minio@sha256:548147b5fc95a67e3e45285dff7e0e50326c3eb1977c6218039461771156c5e7";
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8", timeout: 300000 });
const hasImage = docker("info", "--format", "{{.ServerVersion}}").status === 0 && (docker("image", "inspect", IMAGE).status === 0 || docker("pull", IMAGE).status === 0);

// A signed request to the bucket itself (the library only signs object keys).
function bucketRequest(config, method) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const scope = stamp.slice(0, 8) + "/" + config.region + "/s3/aws4_request";
  const host = new URL(config.endpoint).host;
  const payload = createHash("sha256").update("").digest("hex");
  const canonical = [method, "/" + config.bucket, "", "host:" + host, "x-amz-content-sha256:" + payload, "x-amz-date:" + stamp, "", "host;x-amz-content-sha256;x-amz-date", payload].join("\n");
  const hmac = (key, s) => createHmac("sha256", key).update(s).digest();
  const key = hmac(hmac(hmac(hmac("AWS4" + config.keySecret, stamp.slice(0, 8)), config.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", stamp, scope, createHash("sha256").update(canonical).digest("hex")].join("\n")).digest("hex");
  return fetch(config.endpoint + "/" + config.bucket, { method, headers: { "x-amz-date": stamp, "x-amz-content-sha256": payload, authorization: "AWS4-HMAC-SHA256 Credential=" + config.accessKeyId + "/" + scope + ", SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=" + signature } });
}

describe.skipIf(!hasImage)("uploads and downloads against a real MinIO server", () => {
  let container, config, dir;

  beforeAll(async () => {
    const password = randomBytes(18).toString("hex");
    const started = docker("run", "-d", "--rm", "--tmpfs", "/data:uid=65532,gid=65532", "-p", "127.0.0.1::9000", "-e", "MINIO_ROOT_USER=gskills-test", "-e", "MINIO_ROOT_PASSWORD=" + password, IMAGE, "server", "/data");
    if (started.status !== 0) throw new Error("could not start " + IMAGE + ": " + started.stderr);
    container = started.stdout.trim();
    const port = docker("port", container, "9000").stdout.trim().split("\n")[0].split(":").at(-1);
    config = { endpoint: "http://127.0.0.1:" + port, bucket: "gskills-test", region: "us-east-1", accessKeyId: "gskills-test", keySecret: password, virtualHost: false };
    for (let i = 0; ; i++) {
      const ready = await fetch(config.endpoint + "/minio/health/ready").then((r) => r.ok, () => false);
      if (ready) break;
      if (i > 120) throw new Error("MinIO did not start: " + docker("logs", container).stderr.slice(-500));
      await Bun.sleep(500);
    }
    const made = await bucketRequest(config, "PUT");
    if (!made.ok) throw new Error("could not create the bucket: HTTP " + made.status + " " + (await made.text()));
    dir = mkdtempSync(join(tmpdir(), "gskills-minio-"));
  }, 300000);

  afterAll(() => {
    if (container) docker("rm", "-f", container);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const file = (name, text) => { const p = join(dir, name); writeFileSync(p, text); return p; };
  const read = async (key) => { const out = join(dir, "down-" + randomBytes(4).toString("hex")); const r = await downloadFile(config, key, out); return r.ok ? readFileSync(out, "utf8") : r; };

  test("a no-overwrite upload writes a new key, refuses an existing one and leaves it as it was", async () => {
    expect(await uploadFile(config, file("a.txt", "first"), "notes/a.txt", { overwrite: false })).toEqual({ ok: true, key: "notes/a.txt", conditional: true });
    expect(await uploadFile(config, file("b.txt", "second"), "notes/a.txt", { overwrite: false })).toMatchObject({ ok: false, exists: true, status: 412 });
    expect(await read("notes/a.txt")).toBe("first");
    expect(await uploadFile(config, file("c.txt", "third"), "notes/a.txt")).toEqual({ ok: true, key: "notes/a.txt" });
    expect(await read("notes/a.txt")).toBe("third");
  });

  test("of two no-overwrite uploads racing to one key, exactly one lands", async () => {
    const results = await Promise.all(["one", "two", "three", "four"].map((n) => uploadFile(config, file(n + ".txt", n), "race/key.txt", { overwrite: false })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.exists || r.status === 409)).toBe(true);
    expect(["one", "two", "three", "four"]).toContain(await read("race/key.txt"));
  });

  test("keys with spaces, brackets and non-ASCII letters round-trip", async () => {
    const key = "notes/2026 plans (draft) ü.md";
    expect((await uploadFile(config, file("u.md", "unicode"), key, { contentType: "text/markdown" })).ok).toBe(true);
    expect(await read(key)).toBe("unicode");
  });

  test("a missing key is a clear result, and a wrong secret is refused", async () => {
    expect(await read("nothing/here.txt")).toMatchObject({ ok: false, status: 404 });
    const wrong = await uploadFile({ ...config, keySecret: "not-the-secret" }, file("w.txt", "x"), "notes/w.txt", { overwrite: false });
    expect(wrong).toMatchObject({ ok: false, status: 403 });
    expect(await read("notes/w.txt")).toMatchObject({ ok: false, status: 404 });
  });

  test("a presigned GET works from a plain fetch", async () => {
    await uploadFile(config, file("p.txt", "presigned"), "share/p.txt");
    expect(await (await fetch(presignUrl(config, { key: "share/p.txt", expiresIn: 60 }))).text()).toBe("presigned");
  });
});
