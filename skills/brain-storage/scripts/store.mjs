#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";
import { storageConfig, checkKey, presignUrl, uploadFile, downloadFile } from "../../../lib/storage.mjs";

const TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".pdf": "application/pdf", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".mp4": "video/mp4", ".mov": "video/quicktime", ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".zip": "application/zip" };
export const contentType = (path) => TYPES[extname(path).toLowerCase()] || "application/octet-stream";

export function linkFor(config, key, { env = process.env, expiresIn = 604800, now = new Date() } = {}) {
  checkKey(key);
  const base = readEnv("GSKILLS_MEDIA_BASE_URL", { env });
  if (base) return { link: base.replace(/\/+$/, "") + "/" + key.split("/").map(encodeURIComponent).join("/"), expires: null };
  return { link: presignUrl(config, { key, expiresIn, now }), expires: new Date(now.getTime() + expiresIn * 1000).toISOString() };
}

const cacheRoot = (env) => readEnv("GSKILLS_STORAGE_CACHE", { env }) || join(homedir(), ".cache", "gskills", "storage");
const cacheDir = (env, config) => join(cacheRoot(env), createHash("sha256").update(config.endpoint + "\0" + config.bucket + "\0" + config.region + "\0" + config.accessKeyId).digest("hex").slice(0, 12));

export async function fetchCached(config, key, { env = process.env, fetchImpl = fetch } = {}) {
  checkKey(key);
  const local = join(cacheDir(env, config), key);
  if (existsSync(local)) { const t = new Date(); utimesSync(local, t, t); return { ok: true, key, path: local, cached: true }; }
  const r = await downloadFile(config, key, local, { fetchImpl });
  return r.ok ? { ok: true, key, path: local, cached: false } : r;
}

export function evict(dir, maxBytes) {
  const files = [];
  const walk = (d) => { if (!existsSync(d)) return; for (const e of readdirSync(d, { withFileTypes: true })) { const f = join(d, e.name); if (e.isDirectory()) walk(f); else if (e.isFile()) { const s = statSync(f); files.push({ f, size: s.size, t: s.mtimeMs }); } } };
  if (existsSync(dir)) for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && /^[0-9a-f]{12}$/.test(e.name)) walk(join(dir, e.name));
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

const USAGE = "usage: store.mjs put <file> <key> [--replace] | get <key> | link <key> [--expires <seconds>] | evict [--max-mb 5000]";

export async function main(argv = process.argv.slice(2), { env = process.env, fetchImpl = fetch, now = new Date() } = {}) {
  const [cmd, ...rest] = argv;
  const flag = (name, d) => { const i = rest.indexOf(name); return i === -1 ? d : rest.splice(i, 2)[1]; };
  if (cmd === "evict") {
    const mb = Number(flag("--max-mb", 5000));
    if (!Number.isFinite(mb) || mb < 0) { console.error("--max-mb must be a number of megabytes, 0 or more"); return 2; }
    console.log(JSON.stringify(evict(cacheRoot(env), mb * 1024 * 1024)));
    return 0;
  }
  if (!["put", "get", "link"].includes(cmd)) { console.error(USAGE); return 2; }
  let config;
  try { config = storageConfig({ env }); } catch (e) { console.error(e.message); return 2; }
  try {
    if (cmd === "put") {
      const replace = rest.includes("--replace");
      const [file, key] = rest.filter((x) => x !== "--replace");
      if (!file || !key || !existsSync(file)) { console.error(USAGE); return 2; }
      if (!replace) {
        const head = await fetchImpl(presignUrl(config, { method: "HEAD", key: checkKey(key), expiresIn: 300 }), { method: "HEAD" });
        if (head.status === 200) { console.error("an object already exists at " + key + "; pass --replace to overwrite it"); return 1; }
        if (head.status !== 404) { console.error("could not check whether " + key + " already exists (HTTP " + head.status + "); pass --replace to upload anyway"); return 1; }
      }
      const r = await uploadFile(config, file, checkKey(key), { contentType: contentType(file), fetchImpl });
      if (!r.ok) { console.error(r.error); return 1; }
      const root = cacheRoot(env);
      if (existsSync(root)) for (const d of readdirSync(root, { withFileTypes: true })) if (d.isDirectory() && /^[0-9a-f]{12}$/.test(d.name)) rmSync(join(root, d.name, key), { force: true });
      console.log(JSON.stringify({ ok: true, key }));
      return 0;
    }
    if (cmd === "get") {
      const r = await fetchCached(config, rest[0], { env, fetchImpl });
      if (!r.ok) { console.error(r.error); return 1; }
      console.log(JSON.stringify(r));
      return 0;
    }
    const expiresIn = Number(flag("--expires", 3600));
    console.log(JSON.stringify({ key: rest[0], ...linkFor(config, rest[0], { env, expiresIn, now }) }));
    return 0;
  } catch (e) { console.error(e.message); return 2; }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = await main();
