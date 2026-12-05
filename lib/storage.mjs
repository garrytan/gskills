import { createHash, createHmac } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { readEnv, MissingEnvError } from "./env.mjs";

export function storageConfig({ env = process.env } = {}) {
  const config = {
    endpoint: readEnv("GSKILLS_STORAGE_ENDPOINT", { env }),
    bucket: readEnv("GSKILLS_STORAGE_BUCKET", { env }),
    accessKeyId: readEnv("GSKILLS_STORAGE_ACCESS_KEY_ID", { env }),
    keySecret: readEnv("GSKILLS_STORAGE_SECRET_ACCESS_KEY", { env }),
    region: readEnv("GSKILLS_STORAGE_REGION", { env }) || "us-east-1",
    tempToken: readEnv("GSKILLS_STORAGE_SESSION_TOKEN", { env }),
    virtualHost: readEnv("GSKILLS_STORAGE_VIRTUAL_HOST", { env }) === "1",
  };
  const names = { endpoint: "GSKILLS_STORAGE_ENDPOINT", bucket: "GSKILLS_STORAGE_BUCKET", accessKeyId: "GSKILLS_STORAGE_ACCESS_KEY_ID", keySecret: "GSKILLS_STORAGE_SECRET_ACCESS_KEY" };
  const missing = Object.entries(names).filter(([k]) => !config[k]).map(([, n]) => n);
  if (missing.length) throw new MissingEnvError(missing);
  return config;
}

const encode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (key, s) => createHmac("sha256", key).update(s).digest();

export function checkKey(key) {
  if (typeof key !== "string" || !key || key.startsWith("/") || key.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("storage key must be a relative path like notes/2026/file.pdf, with no empty, . or .. parts");
  return key;
}

export function presignUrl(config, { method = "GET", key, expiresIn = 3600, now = new Date() }) {
  checkKey(key);
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 604800) throw new Error("expiresIn must be whole seconds from 1 to 604800");
  const base = new URL(config.endpoint);
  const host = config.virtualHost ? config.bucket + "." + base.host : base.host;
  const prefix = base.pathname.replace(/\/+$/, "");
  const path = prefix + (config.virtualHost ? "" : "/" + encode(config.bucket)) + "/" + key.split("/").map(encode).join("/");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = stamp.slice(0, 8);
  const scope = day + "/" + config.region + "/s3/aws4_request";
  const signer = config.accessKeyId + "/" + scope;
  const query = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": signer,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(expiresIn),
    "X-Amz-SignedHeaders": "host",
  };
  if (config.tempToken) query["X-Amz-Security-Token"] = config.tempToken;
  const canonicalQuery = Object.keys(query).sort().map((k) => encode(k) + "=" + encode(query[k])).join("&");
  const canonicalRequest = [method, path, canonicalQuery, "host:" + host, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac("AWS4" + config.keySecret, day), config.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
  return base.protocol + "//" + host + path + "?" + canonicalQuery + "&X-Amz-Signature=" + signature;
}

const failed = (key, res) => ({ ok: false, key, status: res.status, error: "upload failed with HTTP " + res.status });
const exists = (key, status) => ({ ok: false, key, status, exists: true, error: "an object already exists at " + key });

async function conditionUnsupported(res) {
  if (res.status === 501) return true;
  if (res.status !== 400) return false;
  return /NotImplemented|If-None-Match/i.test(await res.text().catch(() => ""));
}

export async function uploadFile(config, localPath, key, { contentType = "application/octet-stream", overwrite = true, fetchImpl = fetch } = {}) {
  const body = readFileSync(localPath);
  const put = (headers = {}) => fetchImpl(presignUrl(config, { method: "PUT", key, expiresIn: 900 }), { method: "PUT", headers: { "content-type": contentType, ...headers }, body });
  if (overwrite) {
    const res = await put();
    return res.ok ? { ok: true, key } : failed(key, res);
  }
  let res = await put({ "if-none-match": "*" });
  if (res.status === 409) res = await put({ "if-none-match": "*" });
  if (res.ok) return { ok: true, key, conditional: true };
  if (res.status === 412) return exists(key, 412);
  if (res.status === 409) return { ok: false, key, status: 409, error: "another upload to " + key + " was in progress; check whether it finished before trying again" };
  if (!(await conditionUnsupported(res))) return failed(key, res);
  const head = await fetchImpl(presignUrl(config, { method: "HEAD", key, expiresIn: 900 }), { method: "HEAD" });
  if (head.ok) return exists(key, head.status);
  if (head.status !== 404) return { ok: false, key, status: head.status, error: "could not check whether " + key + " already exists (HTTP " + head.status + ")" };
  res = await put();
  return res.ok ? { ok: true, key, conditional: false } : failed(key, res);
}

export async function downloadFile(config, key, localPath, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(presignUrl(config, { method: "GET", key, expiresIn: 900 }));
  if (!res.ok) return { ok: false, key, status: res.status, error: "download failed with HTTP " + res.status };
  mkdirSync(dirname(localPath), { recursive: true });
  const partial = localPath + ".part-" + process.pid;
  try {
    writeFileSync(partial, Buffer.from(await res.arrayBuffer()));
    renameSync(partial, localPath);
  } catch (err) {
    rmSync(partial, { force: true });
    return { ok: false, key, error: "download did not finish; " + localPath + " was left as it was" };
  }
  return { ok: true, key, path: localPath };
}
