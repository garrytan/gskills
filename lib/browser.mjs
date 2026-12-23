import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { delimiter, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { readEnv } from "./env.mjs";
import { checkTarget, pinnedLookup } from "./fetch-page.mjs";

const NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome", "microsoft-edge"];
const MAC_APPS = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];

export function findBrowser({ env = process.env } = {}) {
  const chosen = readEnv("GSKILLS_BROWSER", { env });
  if (chosen) return existsSync(chosen) ? chosen : null;
  for (const dir of (env.PATH || "").split(delimiter).filter(Boolean)) for (const name of NAMES) if (existsSync(join(dir, name))) return join(dir, name);
  return MAC_APPS.find((p) => existsSync(p)) || null;
}

function target(urlOrPath) {
  if (/^https?:\/\//i.test(urlOrPath)) return urlOrPath;
  if (/^[a-z][a-z0-9+.-]*:/i.test(urlOrPath)) throw new Error("only http, https and local files can be opened");
  return pathToFileURL(resolve(urlOrPath)).href;
}

// On Linux, Chrome places letters by the computer's fontconfig settings. When those ask for full hinting, or don't say,
// it snaps every letter to a whole pixel, which opens gaps inside words and closes the spaces after commas. This gives
// one Chrome its own settings file, written in dir: it loads the computer's settings, then asks for light hinting. The
// computer's own settings and fonts stay as they are.
export function fontSettings(dir, { env = process.env, platform = process.platform } = {}) {
  if (platform !== "linux") return {};
  const folders = [...(env.FONTCONFIG_PATH || "").split(":").filter(Boolean), "/etc/fonts"];
  const own = [env.FONTCONFIG_FILE, "fonts.conf"].filter(Boolean).flatMap((name) => name.startsWith("/") ? [name] : folders.map((d) => join(d, name))).find((f) => existsSync(f));
  if (!own) return {};
  const file = join(dir, "gskills-fonts.conf");
  writeFileSync(file, '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n<include>'
    + own.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    + '</include>\n<match target="font"><edit name="hintstyle" mode="assign"><const>hintslight</const></edit></match>\n</fontconfig>\n');
  return { FONTCONFIG_FILE: file };
}

// Chrome starts helper processes that share its output pipes, so the whole
// process group is killed when the browser exits or runs out of time; otherwise
// a leftover helper keeps the pipes open and the call hangs past its limit. The
// group doesn't get the caller's Ctrl-C, so while the browser runs, an exit hook
// and SIGINT/SIGTERM handlers kill it, then hand the signal back to the caller.
function defaultRun(file, args, { timeoutMs, env }) {
  return new Promise((done) => {
    const group = process.platform !== "win32";
    const child = spawn(file, args, { detached: group, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    const out = { stdout: [], stderr: [] };
    let code = 1, timedOut = false, size = 0, settled = false, grace;
    const killAll = () => { try { if (group) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch {} };
    const unhook = () => { process.off("exit", killAll); for (const name of STOP_SIGNALS) process.off(name, onSignal); };
    const onSignal = (name) => { killAll(); unhook(); process.kill(process.pid, name); };
    process.on("exit", killAll);
    for (const name of STOP_SIGNALS) process.on(name, onSignal);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      unhook();
      killAll();
      child.stdout.destroy();
      child.stderr.destroy();
      done({ code, stdout: Buffer.concat(out.stdout).toString(), stderr: Buffer.concat(out.stderr).toString(), timedOut });
    };
    for (const name of ["stdout", "stderr"]) child[name].on("data", (d) => { size += d.length; if (size > MAX_OUTPUT_BYTES) { code = 1; finish(); } else out[name].push(d); });
    const timer = setTimeout(() => { timedOut = true; finish(); }, timeoutMs);
    child.on("error", (err) => { code = err.code ?? 1; finish(); });
    child.on("exit", (c) => { if (settled) return; code = c ?? 1; clearTimeout(timer); killAll(); grace = setTimeout(finish, 2000); });
    child.on("close", finish);
  });
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM"];
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const LOOKUP_TIMEOUT_MS = 20000;
const HOP_HEADERS = ["connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "upgrade"];

// A proxy on the loopback address that every request the page makes goes
// through. It looks each host up once, refuses addresses inside the user's own
// machine or network (unless allowInternal), and connects to the address it
// checked, so a page can't reach the private network or a cloud metadata service.
export async function startGuard({ lookup, allowInternal = false, denyAll = false } = {}) {
  const refused = [];
  const unresolved = [];
  const resolved = new Set();
  const sockets = new Set();
  let closing = false;
  const track = (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); };
  const check = async (url, shown = url.host) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (denyAll) {
      refused.push({ host, shown, kind: "network-disabled", address: "" });
      return { addresses: null, kind: "network-disabled", address: "" };
    }
    const r = await checkTarget(url, lookup, AbortSignal.timeout(LOOKUP_TIMEOUT_MS), { allowInternal });
    if (r.kind) refused.push({ host, shown, kind: r.kind, address: r.address });
    if (r.error) unresolved.push({ host, error: r.error });
    else resolved.add(host);
    return r;
  };
  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url); } catch { return res.writeHead(400).end(); }
    if (url.protocol !== "http:") return res.writeHead(400).end();
    const { addresses, error } = await check(url);
    if (closing || req.socket.destroyed) return res.destroy();
    if (error) return res.writeHead(502, { "content-type": "text/plain" }).end(error);
    if (!addresses) return res.writeHead(403, { "content-type": "text/plain" }).end("not fetched: the address is inside your own machine or network");
    const headers = { ...req.headers };
    for (const name of HOP_HEADERS) delete headers[name];
    headers.host = url.host;
    const upstream = http.request(url, { method: req.method, headers, lookup: pinnedLookup(addresses), agent: false }, (r) => {
      const back = { ...r.headers };
      for (const name of HOP_HEADERS) delete back[name];
      res.writeHead(r.statusCode, back);
      r.pipe(res);
    });
    upstream.on("socket", track);
    upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("connect", async (req, socket, head) => {
    socket.on("error", () => {});
    let url;
    const port = Number(String(req.url).match(/:(\d+)$/)?.[1]);
    try { url = new URL("http://" + req.url); } catch { return socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); }
    if (!port) return socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    const { addresses, error } = await check(url, req.url);
    if (closing || socket.destroyed) return socket.destroy();
    if (error) return socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    if (!addresses) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const upstream = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port, lookup: pinnedLookup(addresses) }, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    track(upstream);
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });
  server.on("connection", track);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    args: [
      "--proxy-server=http://127.0.0.1:" + server.address().port,
      "--proxy-bypass-list=<-loopback>",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ...(denyAll ? [
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--no-pings",
      ] : []),
    ],
    refused,
    unresolved,
    resolved,
    close: () => {
      closing = true;
      const closed = new Promise((done) => server.close(() => done()));
      for (const socket of sockets) socket.destroy();
      return closed;
    },
  };
}

// Opens a page in a headless browser behind the guard proxy. A page whose own
// address is internal comes back blocked. If the page instead redirects at the
// top level to a refused host, the result is still ok: true and the refusal shows
// only in blockedRequests, so check blockedRequests before trusting the content.
async function runBrowser(urlOrPath, actionArgs, { env = process.env, timeoutMs = 60000, noSandbox = false, allowInternal = false, denyAll = false, lookup, run = defaultRun } = {}) {
  const browser = findBrowser({ env });
  if (!browser) return { ok: false, missing: "browser", error: "no Chrome, Chromium or Edge found; install one or set GSKILLS_BROWSER to its path" };
  const page = target(urlOrPath);
  const profile = mkdtempSync(join(tmpdir(), "gskills-browser-"));
  let guard;
  try {
    guard = await startGuard({ lookup, allowInternal, denyAll });
    // Without --font-render-hinting=none, chrome-headless-shell on Linux snaps every letter of a page's own web fonts
    // to a whole pixel, which opens gaps inside words and closes the spaces after commas.
    const args = ["--headless=new", "--disable-gpu", "--font-render-hinting=none", "--no-first-run", "--no-default-browser-check", "--user-data-dir=" + profile, ...guard.args, ...(noSandbox ? ["--no-sandbox"] : []), ...actionArgs, page];
    const r = await run(browser, args, { timeoutMs, env: fontSettings(profile, { env }) });
    const host = /^https?:/i.test(page) ? new URL(page).hostname.replace(/^\[|\]$/g, "") : null;
    const lost = !guard.resolved.has(host) && guard.unresolved.find((x) => x.host === host);
    if (lost) return { ok: false, error: lost.error };
    const itself = guard.refused.find((x) => x.host === host);
    if (itself) return { ok: false, blocked: true, reason: "internal-address", error: host + " points to a " + itself.kind + " address (" + itself.address + ") inside your own machine or network, so it was not opened; pass allowInternal: true if you mean to open it" };
    const blockedRequests = guard.refused.length ? { blockedRequests: [...new Set(guard.refused.map((x) => x.shown + " (" + x.kind + ")"))] } : {};
    if (r.timedOut) return { ok: false, error: "the browser did not finish within " + timeoutMs + " ms", ...blockedRequests };
    if (r.code !== 0) return { ok: false, error: "the browser exited with code " + r.code + (r.stderr ? ": " + String(r.stderr).trim().split("\n").slice(-3).join(" ") : ""), ...blockedRequests };
    return { ok: true, stdout: r.stdout, ...blockedRequests };
  } finally {
    await guard?.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

export async function renderedHtml(urlOrPath, options = {}) {
  const r = await runBrowser(urlOrPath, ["--dump-dom"], options);
  if (!r.ok) return r;
  const { stdout, ok, ...rest } = r;
  return { ok, html: String(stdout), ...rest };
}

export async function screenshot(urlOrPath, outPath, { width = 1280, height = 800, ...options } = {}) {
  const r = await runBrowser(urlOrPath, ["--screenshot=" + resolve(outPath), "--window-size=" + width + "," + height, "--hide-scrollbars"], options);
  if (!r.ok) return r;
  const { stdout, ok, ...rest } = r;
  return { ok, path: resolve(outPath), ...rest };
}

export async function printPdf(urlOrPath, outPath, options = {}) {
  const r = await runBrowser(urlOrPath, ["--print-to-pdf=" + resolve(outPath), "--no-pdf-header-footer"], options);
  if (!r.ok) return r;
  const { stdout, ok, ...rest } = r;
  return { ok, path: resolve(outPath), ...rest };
}
