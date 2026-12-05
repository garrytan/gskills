#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screenshot } from "../../../lib/browser.mjs";
import { fetchPage } from "../../../lib/fetch-page.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const isPng = (path) => existsSync(path) && readFileSync(path).subarray(0, 4).equals(PNG);

export function parseSizes(s = "1440x900") {
  return s.split(",").map((pair) => {
    const m = pair.trim().match(/^(\d{3,4})x(\d{3,5})$/);
    if (!m) throw new Error("sizes look like 1440x900,1920x1080: " + pair);
    return { width: Number(m[1]), height: Number(m[2]) };
  });
}

export async function captureAll(url, { out = "screenshot", sizes = "1440x900", shoot = screenshot, preflight = fetchPage } = {}) {
  if (!/^https?:\/\//i.test(url)) throw new Error("a URL starting with http:// or https:// is required");
  const check = await preflight(url);
  if (!check.ok && check.blocked && check.reason !== "no-readable-text") return { url, blocked: true, reason: check.reason, detail: check.detail, shots: [] };
  if (!check.ok && !check.blocked) return { url, error: check.error, shots: [] };
  const target = check.url || url;
  mkdirSync(dirname(out), { recursive: true });
  const results = [];
  for (const { width, height } of parseSizes(sizes)) {
    const path = out + "-" + width + "x" + height + ".png";
    const tmp = join(dirname(path), "." + basename(path, ".png") + "." + process.pid + ".tmp.png");
    rmSync(tmp, { force: true });
    const r = await shoot(target, tmp, { width, height });
    if (r.ok && isPng(tmp)) {
      renameSync(tmp, path);
      results.push({ ok: true, path, viewport: width + "x" + height });
    } else {
      rmSync(tmp, { force: true });
      results.push({ ok: false, viewport: width + "x" + height, error: r.ok ? "the browser exited without writing an image" : r.error });
    }
  }
  return { url: target, capturedAt: new Date().toISOString(), method: "headless-browser", shots: results };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const out = opt("--out");
  const sizes = opt("--sizes");
  const url = args[0];
  if (!url) { console.error("usage: capture.mjs <url> [--out path-prefix] [--sizes 1440x900,1920x1080]"); process.exit(2); }
  const r = await captureAll(url, { out, sizes });
  console.log(JSON.stringify(r, null, 2));
  if (!r.shots.some((s) => s.ok)) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
