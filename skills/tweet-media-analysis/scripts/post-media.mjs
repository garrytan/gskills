#!/usr/bin/env node
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MEDIA_HOSTS = new Set(["pbs.twimg.com"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const X_FIELDS = "expansions=attachments.media_keys,author_id&tweet.fields=created_at,referenced_tweets,attachments,text,note_tweet&user.fields=username&media.fields=type,url,preview_image_url,alt_text";

const readEnv = (k, env = process.env) => (typeof env?.[k] === "string" ? env[k].trim() : "");

async function readPostApi(id, { env = process.env, fetchImpl = fetch } = {}) {
  const token = readEnv("X_BEARER_TOKEN", env);
  if (!token) return { ok: false, error: "X_BEARER_TOKEN is not set" };
  const url = "https://api.x.com/2/tweets/" + encodeURIComponent(id) + "?" + X_FIELDS;
  const r = await fetchImpl(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(30000) });
  let body = null;
  try { body = await r.json(); } catch {}
  if (!r.ok) {
    const msg = body?.detail || body?.title || body?.errors?.[0]?.detail || body?.errors?.[0]?.message || ("HTTP " + r.status);
    return { ok: false, error: msg };
  }
  if (!body || typeof body !== "object" || !body.data) {
    const msg = body?.errors?.[0]?.detail || body?.errors?.[0]?.message || "post not found or empty API response";
    return { ok: false, error: msg };
  }
  return { ok: true, data: body.data, includes: body.includes || {} };
}

export function postId(input) {
  const s = String(input ?? "").trim();
  if (/^\d{1,20}$/.test(s)) return s;
  const withScheme = /^(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\//i.test(s) ? "https://" + s : s;
  const m = withScheme.match(/^https?:\/\/(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]{1,15}|i\/web|i)\/status(?:es)?\/(\d{1,20})(?:[/?#]|$)/i);
  if (!m) throw new Error("give a post link (x.com/<user>/status/<id>) or its numeric id");
  return m[1];
}

export function mediaHints(text) {
  return /\bpic\.(?:x|twitter)\.com\/|\/status\/\d+\/(?:photo|video)\/\d/i.test(String(text));
}

export function mediaList(res) {
  const keys = res.data?.attachments?.media_keys || [];
  const all = res.includes?.media || [];
  return keys.map((k, i) => {
    const m = all.find((x) => x.media_key === k) || { media_key: k };
    const image = m.type === "photo" ? m.url : m.preview_image_url;
    return { n: i + 1, key: k, type: m.type || "unknown", alt_text: m.alt_text || null, image_url: image || null, still_only: m.type !== "photo" };
  });
}

async function readBoundedBytes(r, limit) {
  const cl = Number(r.headers?.get?.("content-length"));
  if (Number.isFinite(cl) && cl > limit) return { overLimit: true };
  if (r.body && typeof r.body.getReader === "function") {
    const reader = r.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch {}
        return { overLimit: true };
      }
      chunks.push(Buffer.from(value));
    }
    return { buf: Buffer.concat(chunks, total) };
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > limit) return { overLimit: true };
  return { buf };
}

const CT_EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

function preflightOutDir(outDir) {
  if (!outDir) return null;
  let cur = resolve(outDir);
  while (cur && !existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (cur && existsSync(cur) && !statSync(cur).isDirectory()) return "output folder path is blocked by an existing non-directory: " + cur;
  return null;
}

async function download(url, basePathNoExt, fallbackExt, fetchImpl, { overwrite = false } = {}) {
  let u;
  try { u = new URL(url); } catch { return { error: "not downloaded: invalid image URL" }; }
  if (u.protocol !== "https:" || !MEDIA_HOSTS.has(u.hostname)) return { error: "not downloaded: unexpected host " + u.hostname };
  const initPath = basePathNoExt + "." + fallbackExt;
  if (!overwrite && existsSync(initPath)) return { error: "not saved: " + initPath + " already exists (use a fresh output folder or pass --overwrite)" };
  if (u.pathname.startsWith("/media/")) u.searchParams.set("name", "large");
  let r, buf, ext = fallbackExt;
  try {
    r = await fetchImpl(u.href, { redirect: "manual", signal: AbortSignal.timeout(30000) });
    if (r.status >= 300 && r.status < 400) return { error: "not downloaded: the image host redirected elsewhere" };
    if (!r.ok) return { error: "download failed with HTTP " + r.status };
    const ct = r.headers?.get?.("content-type");
    if (r.headers && (!ct || !/^image\//i.test(ct.trim()))) return { error: "not saved: unexpected content-type " + (ct ? ct.split(";")[0].trim() : "missing") };
    if (ct) {
      const mapped = CT_EXT[ct.split(";")[0].trim().toLowerCase()];
      if (mapped) ext = mapped;
    }
    const read = await readBoundedBytes(r, MAX_IMAGE_BYTES);
    if (read.overLimit) return { error: "not saved: over 20 MB" };
    buf = read.buf;
  } catch (e) {
    return { error: "download failed: " + (e?.name === "TimeoutError" ? "request timed out" : e?.message || "network error") };
  }
  const path = basePathNoExt + "." + ext;
  if (!overwrite && existsSync(path)) return { error: "not saved: " + path + " already exists (use a fresh output folder or pass --overwrite)" };
  const tmp = path + ".part-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
  try {
    writeFileSync(tmp, buf, { flag: "wx" });
    if (overwrite) {
      renameSync(tmp, path);
    } else {
      try {
        linkSync(tmp, path);
        unlinkSync(tmp);
      } catch (e) {
        if (e.code === "EEXIST") return { error: "not saved: " + path + " already exists" };
        if (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS") {
          try { copyFileSync(tmp, path, constants.COPYFILE_EXCL); } catch (ce) {
            if (ce.code === "EEXIST") return { error: "not saved: " + path + " already exists" };
            return { error: "not saved: " + ce.message };
          }
          unlinkSync(tmp);
        } else {
          return { error: "not saved: " + e.message };
        }
      }
    }
  } catch (e) {
    return { error: "not saved: " + e.message };
  } finally {
    rmSync(tmp, { force: true });
  }
  return { file: path };
}

export async function fetchPostMedia(input, outDir, { env = process.env, fetchImpl = fetch, overwrite = false } = {}) {
  let id;
  try { id = postId(input); } catch (e) { return { ok: false, invalid_input: true, error: e.message }; }
  const dirErr = preflightOutDir(outDir);
  if (dirErr) return { ok: false, id, error: dirErr };
  let res;
  try {
    res = await readPostApi(id, { env, fetchImpl });
  } catch (e) {
    return { ok: false, id, error: "could not read the post: " + e.message };
  }
  if (!res.ok || !res.data || typeof res.data !== "object") return { ok: false, id, error: "could not read the post: " + (res.error || "empty API response") };
  const media = mediaList(res);
  let out = null;
  let autoTemp = false;
  try {
    if (media.length) {
      if (outDir) { out = resolve(outDir); mkdirSync(out, { recursive: true }); }
      else { out = mkdtempSync(join(tmpdir(), "post-media-")); autoTemp = true; }
    } else if (outDir) {
      out = resolve(outDir);
    }
  } catch (e) {
    return { ok: false, id, error: "could not prepare output folder: " + e.message };
  }
  for (const m of media) {
    if (!m.image_url) { m.error = "the API gave no image for this item"; continue; }
    let fallbackExt = "jpg";
    try {
      const u = new URL(m.image_url);
      const qf = u.searchParams.get("format");
      if (qf && /^(jpg|jpeg|png|webp|gif)$/i.test(qf)) fallbackExt = qf.toLowerCase() === "jpeg" ? "jpg" : qf.toLowerCase();
      else fallbackExt = (u.pathname.match(/\.(jpg|jpeg|png|webp|gif)$/i)?.[1] || "jpg").toLowerCase();
    } catch {}
    const dl = await download(m.image_url, join(out, id + "-" + m.n), fallbackExt, fetchImpl, { overwrite });
    if (dl.error) m.error = dl.error; else m.file = dl.file;
  }
  if (autoTemp && out && media.every((m) => !m.file)) {
    try { if (!readdirSync(out).length) rmSync(out, { recursive: true, force: true }); out = null; } catch {}
  }
  const author = (res.includes?.users || []).find((u) => u.id === res.data.author_id);
  const refs = res.data.referenced_tweets || [];
  return {
    ok: true,
    id,
    out_dir: out,
    author: author ? "@" + author.username : null,
    created_at: res.data.created_at || null,
    text: res.data.note_tweet?.text || res.data.text,
    media,
    media_count: media.length,
    quoted: refs.filter((r) => r.type === "quoted").map((r) => r.id),
    replied_to: refs.filter((r) => r.type === "replied_to").map((r) => r.id),
    retweeted: refs.filter((r) => r.type === "retweeted").map((r) => r.id),
  };
}

export function parseCliArgs(argv) {
  let overwrite = false;
  const pos = [];
  for (const a of argv) {
    if (a === "--overwrite") overwrite = true;
    else if (a.startsWith("-")) throw new Error("unknown option " + a);
    else pos.push(a);
  }
  if (pos.length < 1 || pos.length > 2) throw new Error("usage: post-media.mjs <post link or id> [output folder] [--overwrite]");
  return { input: pos[0], outDir: pos[1] || null, overwrite };
}

async function main() {
  let parsed;
  try { parsed = parseCliArgs(process.argv.slice(2)); } catch (e) { console.log(JSON.stringify({ ok: false, invalid_input: true, error: e.message }, null, 2)); process.exitCode = 2; return; }
  const r = await fetchPostMedia(parsed.input, parsed.outDir, { overwrite: parsed.overwrite });
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? (r.media.some((m) => m.error) ? 3 : 0) : r.invalid_input ? 2 : 1;
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
