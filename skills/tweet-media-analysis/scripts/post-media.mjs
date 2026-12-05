#!/usr/bin/env node
import { mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPost } from "../../../lib/x-read.mjs";

const MEDIA_HOSTS = new Set(["pbs.twimg.com"]);

export function postId(input) {
  const s = String(input).trim();
  if (/^\d{1,20}$/.test(s)) return s;
  const m = s.match(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status(?:es)?\/(\d{1,20})/i);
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

async function download(url, path, fetchImpl) {
  const u = new URL(url);
  if (u.protocol !== "https:" || !MEDIA_HOSTS.has(u.hostname)) return "not downloaded: unexpected host " + u.hostname;
  if (u.pathname.startsWith("/media/")) u.searchParams.set("name", "large");
  const r = await fetchImpl(u.href, { redirect: "manual", signal: AbortSignal.timeout(30000) });
  if (r.status >= 300 && r.status < 400) return "not downloaded: the image host redirected elsewhere";
  if (!r.ok) return "download failed with HTTP " + r.status;
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 20 * 1024 * 1024) return "not saved: over 20 MB";
  writeFileSync(path + ".part", buf);
  renameSync(path + ".part", path);
  return null;
}

export async function fetchPostMedia(input, outDir, { env = process.env, fetchImpl = fetch } = {}) {
  const id = postId(input);
  const res = await getPost(id, { env, fetchImpl });
  if (!res.ok) return { ok: false, id, error: "could not read the post: " + res.error };
  const media = mediaList(res);
  const out = resolve(outDir);
  if (media.length) mkdirSync(out, { recursive: true });
  for (const m of media) {
    if (!m.image_url) { m.error = "the API gave no image for this item"; continue; }
    const ext = (new URL(m.image_url).pathname.match(/\.(jpg|jpeg|png|webp|gif)$/i)?.[1] || "jpg").toLowerCase();
    const path = join(out, id + "-" + m.n + "." + ext);
    const err = await download(m.image_url, path, fetchImpl);
    if (err) m.error = err; else m.file = path;
  }
  const author = (res.includes?.users || []).find((u) => u.id === res.data.author_id);
  return { ok: true, id, author: author ? "@" + author.username : null, created_at: res.data.created_at || null, text: res.data.text, media, media_count: media.length, quoted: (res.data.referenced_tweets || []).filter((r) => r.type === "quoted").map((r) => r.id) };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2) { console.error("usage: post-media.mjs <post link or id> [output folder]"); process.exit(2); }
  const r = await fetchPostMedia(args[0], args[1] || "post-media");
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? (r.media.some((m) => m.error) ? 3 : 0) : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
