#!/usr/bin/env node
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "../../../lib/env.mjs";
import { storageConfig, checkKey, presignUrl, uploadFile, downloadFile } from "../../../lib/storage.mjs";

export const MAX_SINGLE_PUT_BYTES = 256 * 1024 * 1024;
const MAX_EXPIRES = 604800;
const TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".pdf": "application/pdf", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".mp4": "video/mp4", ".mov": "video/quicktime", ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".zip": "application/zip" };
export const contentType = (path) => TYPES[extname(path).toLowerCase()] || "application/octet-stream";

function safeKey(key) {
  if (typeof key === "string" && key.includes("\\")) throw new Error("key must use forward slashes (/), not backslashes");
  return checkKey(key);
}

function checkExpires(expiresIn) {
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_EXPIRES) throw new Error("--expires must be a whole number of seconds from 1 to " + MAX_EXPIRES);
  return expiresIn;
}

export function checkEndpoint(url, name = "GSKILLS_STORAGE_ENDPOINT") {
  let u;
  try { u = new URL(url); } catch { throw new Error(name + " must be a valid https:// URL"); }
  if (u.username || u.password) throw new Error(name + " must not contain embedded credentials");
  if (u.protocol === "https:") return url;
  if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "::1")) return url;
  throw new Error(name + " must use https:// (plain http:// is refused for non-localhost endpoints)");
}

function fileSha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function linkFor(config, key, { env = process.env, expiresIn = 3600, now = new Date() } = {}) {
  safeKey(key);
  checkExpires(expiresIn);
  const base = readEnv("GSKILLS_MEDIA_BASE_URL", { env });
  if (base) {
    checkEndpoint(base, "GSKILLS_MEDIA_BASE_URL");
    return { link: base.replace(/\/+$/, "") + "/" + key.split("/").map(encodeURIComponent).join("/"), expires: null };
  }
  checkEndpoint(config.endpoint, "GSKILLS_STORAGE_ENDPOINT");
  return { link: presignUrl(config, { key, expiresIn, now }), expires: new Date(now.getTime() + expiresIn * 1000).toISOString() };
}

const cacheRoot = (env) => readEnv("GSKILLS_STORAGE_CACHE", { env }) || join(homedir(), ".cache", "gskills", "storage");
const cacheDir = (env, config) => join(cacheRoot(env), createHash("sha256").update(config.endpoint + "\0" + config.bucket + "\0" + config.region + "\0" + config.accessKeyId).digest("hex").slice(0, 12));

function assertSafeCachePath(rootDir, target) {
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const rootReal = realpathSync(rootDir);
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentReal = realpathSync(parent);
  if (parentReal !== rootReal && !parentReal.startsWith(rootReal + "/")) throw new Error("cache path escapes managed cache directory");
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error("refusing symlinked cache entry");
}

export async function fetchCached(config, key, { env = process.env, fetchImpl = fetch, expectedSha256 = null } = {}) {
  safeKey(key);
  const cDir = cacheDir(env, config);
  const local = join(cDir, key);
  assertSafeCachePath(cDir, local);
  if (existsSync(local)) {
    if (expectedSha256 && fileSha256(local) !== expectedSha256.toLowerCase()) {
      rmSync(local, { force: true });
    } else {
      const t = new Date(); utimesSync(local, t, t);
      return { ok: true, key, path: local, cached: true };
    }
  }
  mkdirSync(dirname(local), { recursive: true, mode: 0o700 });
  const r = await downloadFile(config, key, local, { fetchImpl });
  if (!r.ok) return r;
  try { chmodSync(local, 0o600); } catch {}
  if (expectedSha256) {
    const got = fileSha256(local);
    if (got !== expectedSha256.toLowerCase()) {
      rmSync(local, { force: true });
      return { ok: false, error: "SHA-256 mismatch for " + key + " (expected " + expectedSha256.toLowerCase() + ", got " + got + "); cached file removed" };
    }
  }
  return { ok: true, key, path: local, cached: false };
}

export function evict(dir, maxBytes) {
  const files = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) { const s = lstatSync(f); files.push({ f, size: s.size, t: s.mtimeMs }); }
    }
  };
  if (existsSync(dir)) for (const e of readdirSync(dir, { withFileTypes: true })) if (!e.isSymbolicLink() && e.isDirectory() && /^[0-9a-f]{12}$/.test(e.name)) walk(join(dir, e.name));
  let total = files.reduce((n, x) => n + x.size, 0);
  const removed = [];
  for (const x of files.sort((a, b) => a.t - b.t)) {
    if (total <= maxBytes) break;
    rmSync(x.f);
    total -= x.size;
    removed.push(x.f);
  }
  return { removed: removed.length, bytes: total };
}

const USAGE = "usage: store.mjs put <file> <key> [--replace] | get <key> [--sha256 <hex>] | link <key> [--expires <seconds>] | evict [--max-mb 5000]";

export async function main(argv = process.argv.slice(2), { env = process.env, fetchImpl = fetch, now = new Date() } = {}) {
  const [cmd, ...rest] = argv;
  if (cmd === "-h" || cmd === "--help") { console.log(USAGE); return 0; }
  const flag = (name, d) => {
    const i = rest.indexOf(name);
    if (i === -1) return d;
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(name + " requires a value");
    rest.splice(i, 2);
    return v;
  };
  try {
    if (cmd === "evict") {
      const rawMb = String(flag("--max-mb", "5000")).trim();
      if (!rawMb) { console.error("--max-mb must be a number of megabytes, 0 or more"); return 2; }
      const mb = Number(rawMb);
      if (rest.length) { console.error("unknown option " + rest[0]); return 2; }
      if (!Number.isFinite(mb) || mb < 0) { console.error("--max-mb must be a number of megabytes, 0 or more"); return 2; }
      console.log(JSON.stringify(evict(cacheRoot(env), mb * 1024 * 1024)));
      return 0;
    }
    if (cmd === "link") {
      const expiresIn = Number(flag("--expires", 3600));
      if (rest.length !== 1 || rest[0].startsWith("--")) { console.error(USAGE); return 2; }
      const base = readEnv("GSKILLS_MEDIA_BASE_URL", { env });
      if (base) {
        console.log(JSON.stringify({ key: rest[0], ...linkFor(null, rest[0], { env, expiresIn, now }) }));
        return 0;
      }
      let config;
      try { config = storageConfig({ env }); } catch (e) { console.error(e.message); return 2; }
      checkEndpoint(config.endpoint, "GSKILLS_STORAGE_ENDPOINT");
      console.log(JSON.stringify({ key: rest[0], ...linkFor(config, rest[0], { env, expiresIn, now }) }));
      return 0;
    }
    if (!["put", "get"].includes(cmd)) { console.error(USAGE); return 2; }
    let config;
    try { config = storageConfig({ env }); } catch (e) { console.error(e.message); return 2; }
    checkEndpoint(config.endpoint, "GSKILLS_STORAGE_ENDPOINT");
    if (cmd === "put") {
      const replace = rest.includes("--replace");
      const filtered = rest.filter((x) => x !== "--replace");
      const bad = filtered.find((x) => x.startsWith("--"));
      if (bad) { console.error("unknown option " + bad); return 2; }
      const [file, key] = filtered;
      if (!file || !key || filtered.length !== 2 || !existsSync(file)) { console.error(USAGE); return 2; }
      safeKey(key);
      const st = statSync(file);
      if (!st.isFile()) { console.error("put expects a regular file"); return 2; }
      if (st.size > MAX_SINGLE_PUT_BYTES) { console.error("file exceeds single-PUT limit (256 MiB); use multipart bucket CLI or archive-data for multi-GB media"); return 2; }
      if (!replace) {
        let head;
        try {
          head = await fetchImpl(presignUrl(config, { method: "HEAD", key, expiresIn: 300 }), { method: "HEAD" });
        } catch (e) {
          console.error("could not check whether " + key + " already exists (network error: " + String(e?.message || e) + "); aborting without upload");
          return 1;
        }
        if (head.status === 200) { console.error("an object already exists at " + key + "; ask the user before passing --replace to overwrite it"); return 1; }
        if (head.status !== 404) { console.error("could not check whether " + key + " already exists (HTTP " + head.status + "); ask the user before passing --replace to overwrite"); return 1; }
      }
      let r;
      try { r = await uploadFile(config, file, key, { contentType: contentType(file), overwrite: replace, fetchImpl }); }
      catch (e) { console.error("upload failed: " + String(e?.message || e)); return 1; }
      if (!r.ok) {
        if (r.exists) console.error("an object already exists at " + key + "; ask the user before passing --replace to overwrite it");
        else console.error(r.error);
        return 1;
      }
      const root = cacheRoot(env);
      if (existsSync(root)) {
        for (const d of readdirSync(root, { withFileTypes: true })) {
          if (!d.isSymbolicLink() && d.isDirectory() && /^[0-9a-f]{12}$/.test(d.name)) {
            const cDir = join(root, d.name);
            const target = join(cDir, key);
            try {
              const rootReal = realpathSync(cDir);
              if (existsSync(target) && !lstatSync(target).isSymbolicLink()) {
                const parentReal = realpathSync(dirname(target));
                if (parentReal === rootReal || parentReal.startsWith(rootReal + "/")) rmSync(target, { force: true });
              }
            } catch {}
          }
        }
      }
      console.log(JSON.stringify({ ok: true, key }));
      return 0;
    }
    const expectedSha256 = flag("--sha256", null);
    if (expectedSha256 && !/^[0-9a-f]{64}$/i.test(expectedSha256)) { console.error("--sha256 must be a 64-character hex digest"); return 2; }
    if (rest.length !== 1 || rest[0].startsWith("--")) { console.error(USAGE); return 2; }
    safeKey(rest[0]);
    let r;
    try { r = await fetchCached(config, rest[0], { env, fetchImpl, expectedSha256 }); }
    catch (e) { console.error("download failed: " + String(e?.message || e)); return 1; }
    if (!r.ok) { console.error(r.error); return 1; }
    console.log(JSON.stringify(r));
    return 0;
  } catch (e) { console.error(e.message); return 2; }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
