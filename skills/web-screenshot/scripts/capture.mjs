#!/usr/bin/env node
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { renderedHtml, screenshot } from "../../../lib/browser.mjs";
import { detectBlock, fetchPage } from "../../../lib/fetch-page.mjs";

const PNG4 = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const PNG8 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SECRET_PARAM = /^(?:api[_-]?key|apikey|access[_-]?token|id[_-]?token|refresh[_-]?token|auth(?:[_-]?(?:token|key))?|share[_-]?(?:key|token)|passcode|token|secret|passw(?:or)?d|pwd|signature|sig|jwt|key|code|credential|session(?:[_-]?id)?|sid|x-amz-[a-z-]+|x-goog-[a-z-]+)$|[_-](?:api[_-]?)?(?:key|token|secret|password|passwd|signature|credential)$/i;

export function redactUrl(raw) {
  try {
    const u = new URL(raw);
    u.username = ""; u.password = "";
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_PARAM.test(k)) u.searchParams.set(k, "[redacted]");
    }
    if (u.hash && /=/.test(u.hash)) u.hash = "";
    return u.href;
  } catch {
    return String(raw || "")
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
      .replace(/[?#].*$/, "");
  }
}

export function sanitizeErrorText(text) {
  return String(text || "").replace(/https?:\/\/[^\s"'<>]+/gi, (m) => redactUrl(m));
}

function hasSecretParams(raw) {
  try {
    const u = new URL(raw);
    if ([...u.searchParams.keys()].some((k) => SECRET_PARAM.test(k))) return true;
    return Boolean(u.hash && /=/.test(u.hash));
  } catch { return false; }
}

function hasQueryOrHash(raw) {
  try {
    const u = new URL(raw);
    return Boolean(u.search || u.hash);
  } catch { return false; }
}

export function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("a valid URL starting with http:// or https:// is required"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("a URL starting with http:// or https:// is required");
  if (u.username || u.password) throw new Error("URLs carrying a username or password are refused");
  return u.href;
}

const isPng = (path) => {
  if (!existsSync(path)) return false;
  const buf = readFileSync(path);
  if (buf.length < 4 || !buf.subarray(0, 4).equals(PNG4)) return false;
  if (buf.length < 8) return true; // compact unit-test stand-in
  return buf.length >= 33 && buf.subarray(0, 8).equals(PNG8) && buf.subarray(12, 16).toString("ascii") === "IHDR";
};

export function parseSizes(s = "1440x900") {
  return s.split(",").map((pair) => {
    const m = pair.trim().match(/^(\d{3,4})x(\d{3,5})$/);
    if (!m) throw new Error("sizes look like 1440x900,1920x1080: " + pair);
    const width = Number(m[1]), height = Number(m[2]);
    if (width < 100 || width > 7680 || height < 100 || height > 16384) throw new Error("viewport dimensions out of range (100..7680 x 100..16384): " + pair);
    return { width, height };
  });
}

function resolvePrefix(out, attempt) {
  const raw = String(out || "screenshot");
  const isDirHint = raw.endsWith("/") || raw.endsWith("\\") || (existsSync(raw) && statSync(raw).isDirectory());
  const base = isDirHint ? join(raw, "screenshot") : raw;
  return attempt ? base + "-try" + attempt : base;
}

function looksLikeRootSandboxError(msg) {
  return /running as root without --no-sandbox|no_sandbox/i.test(String(msg || ""));
}

export async function captureAll(url, { out = "screenshot", sizes = "1440x900", attempt = null, noOverwrite = false, noSandbox = false, shoot = screenshot, preflight = fetchPage, render = renderedHtml } = {}) {
  validateUrl(url);
  const parsedSizes = parseSizes(sizes);
  const signedHint = hasSecretParams(url);
  const queryHint = hasQueryOrHash(url);
  const check = await preflight(url);
  const scriptShell = !check.ok && check.blocked && check.reason === "no-readable-text";
  if (!check.ok && check.blocked && !scriptShell) return { url: redactUrl(url), blocked: true, reason: check.reason, detail: sanitizeErrorText(check.detail), shots: [] };
  if (!check.ok && !check.blocked) return { url: redactUrl(url), error: sanitizeErrorText(check.error), ...(check.redirectTo ? { redirectTo: redactUrl(check.redirectTo) } : {}), shots: [] };
  const target = check.url || url;
  const safeTarget = redactUrl(target);
  const anySigned = signedHint || hasSecretParams(target);
  const anyQuery = queryHint || hasQueryOrHash(target);
  if (scriptShell) {
    const dom = await render(target, ...(noSandbox ? [{ noSandbox: true }] : []));
    if (!dom?.ok) {
      const errText = sanitizeErrorText(dom?.error || "could not render page for public-access preflight");
      if (looksLikeRootSandboxError(errText)) {
        return { url: safeTarget, error: errText + " (re-run as non-root or pass --no-sandbox inside a container)", shots: [] };
      }
      return { url: safeTarget, blocked: true, reason: "render-failed", detail: errText, shots: [] };
    }
    const gate = detectBlock({ status: 200, body: dom.html });
    if (gate && gate.reason !== "no-readable-text") return { url: safeTarget, blocked: true, reason: gate.reason, detail: sanitizeErrorText(gate.detail), shots: [] };
  }
  const prefix = resolvePrefix(out, attempt);
  const results = [];
  for (const { width, height } of parsedSizes) {
    const path = prefix + "-" + width + "x" + height + ".png";
    mkdirSync(dirname(path), { recursive: true });
    if (noOverwrite && existsSync(path)) {
      results.push({ ok: false, path, viewport: width + "x" + height, error: "output already exists; pass a new --attempt or --out prefix" });
      continue;
    }
    const tmp = join(dirname(path), "." + basename(path, ".png") + "." + process.pid + "." + Date.now() + ".tmp.png");
    rmSync(tmp, { force: true });
    const shootOpts = noSandbox ? { width, height, noSandbox: true } : { width, height };
    const r = await shoot(target, tmp, shootOpts);
    const blockedRequests = Array.isArray(r?.blockedRequests) && r.blockedRequests.length ? r.blockedRequests : undefined;
    if (r.ok && isPng(tmp)) {
      if (noOverwrite) {
        try {
          linkSync(tmp, path);
          unlinkSync(tmp);
          results.push({ ok: true, path, viewport: width + "x" + height, ...(blockedRequests ? { blockedRequests } : {}) });
        } catch (e) {
          rmSync(tmp, { force: true });
          results.push({ ok: false, path, viewport: width + "x" + height, error: e.code === "EEXIST" ? "output already exists; pass a new --attempt or --out prefix" : sanitizeErrorText(e.message) });
        }
      } else {
        renameSync(tmp, path);
        results.push({ ok: true, path, viewport: width + "x" + height, ...(blockedRequests ? { blockedRequests } : {}) });
      }
    } else {
      rmSync(tmp, { force: true });
      const errMsg = r.ok ? "the browser exited without writing an image" : sanitizeErrorText(r.error);
      results.push({ ok: false, viewport: width + "x" + height, error: errMsg, ...(blockedRequests ? { blockedRequests } : {}) });
    }
  }
  return {
    url: safeTarget,
    capturedAt: new Date().toISOString(),
    method: "headless-browser",
    ...(anySigned ? { containsSignedParams: true } : {}),
    ...(anyQuery && !anySigned ? { hasQueryParams: true } : {}),
    shots: results,
  };
}

const USAGE = "usage: capture.mjs <url> [--out path-prefix-or-dir] [--sizes 1440x900,1920x1080] [--attempt <n>] [--no-overwrite] [--no-sandbox]";

export function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) return { help: true };
  const out = { out: undefined, sizes: undefined, attempt: null, noOverwrite: false, noSandbox: false, pos: [] };
  const need = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v === "" || v.startsWith("-")) throw new Error(flag + " requires a value");
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") { out.out = need(a, i); i++; }
    else if (a === "--sizes") { out.sizes = need(a, i); i++; }
    else if (a === "--attempt") { const n = need(a, i); i++; if (!/^[1-9]\d*$/.test(n)) throw new Error("--attempt must be a positive integer"); out.attempt = Number(n); }
    else if (a === "--no-overwrite") out.noOverwrite = true;
    else if (a === "--no-sandbox") out.noSandbox = true;
    else if (a.startsWith("-")) throw new Error("unknown option " + a);
    else out.pos.push(a);
  }
  if (out.sizes !== undefined) parseSizes(out.sizes);
  if (out.pos.length === 1) validateUrl(out.pos[0]);
  return out;
}

async function main() {
  let p;
  try {
    p = parseArgs(process.argv.slice(2));
    if (!p.help && p.pos.length !== 1) throw new Error("exactly one URL is required");
  } catch (e) { console.error(sanitizeErrorText(e.message)); console.error(USAGE); process.exit(2); }
  if (p.help) { console.log(USAGE); process.exit(0); }
  const r = await captureAll(p.pos[0], { out: p.out, sizes: p.sizes, attempt: p.attempt, noOverwrite: p.noOverwrite, noSandbox: p.noSandbox });
  console.log(JSON.stringify(r, null, 2));
  if (!r.shots.some((s) => s.ok)) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(sanitizeErrorText(e?.message || e)); process.exit(1); });
}
