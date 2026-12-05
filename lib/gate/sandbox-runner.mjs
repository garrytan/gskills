// Runs one helper-script command for the gate's sandbox and writes the result
// to a file. sandbox.mjs starts it inside new user, network, mount and PID
// namespaces (unshare -rnmp --fork), where it:
// - brings up loopback, the only network interface, and starts a logging
//   proxy on it that refuses every request from programs that honor proxy
//   settings (curl, Python, Bun);
// - builds a new root: system folders read-only, the world copy read-write,
//   the tool-owned logs inside it read-only, and a throwaway HOME and TMPDIR
//   in memory (with a private /dev/shm), so the script can't write anywhere
//   that outlives the run, and a resolv.conf naming an unroutable server, so
//   a name lookup is counted even where the host resolves through loopback;
// - starts the command through BOX in a nested mount and PID namespace that
//   pivots into that root and detaches the old one, then runs it in a nested
//   user namespace as an ordinary user with no capabilities, so it can't undo
//   the mounts, climb out of the root, or see this process;
// - collects what the Node interceptor (net-intercept.mjs) reports over an
//   inherited pipe, and counts packets the kernel had no route for, so a
//   program that skips both the proxy and the interceptor is still recorded.
// When the command exits, its PID namespace takes every process the script
// started with it.
// With isolation "intercept" (tests only) it runs the command unconfined in
// the host's network, guarded only by the interceptor and the proxy.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const CAP = 65536;
const MAX_REQUESTS = 500;
const hostOf = (url) => { try { return new URL(url).host; } catch { return String(url); } };
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt"];

function startProxy(log) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const parts = [];
      let size = 0;
      req.on("data", (c) => { if (size <= CAP) parts.push(c); size += c.length; });
      req.on("end", () => {
        const body = parts.length ? Buffer.concat(parts).toString("utf8").slice(0, CAP) : null;
        log({ via: "proxy", kind: "http", host: hostOf(req.url), url: req.url, method: req.method, body, ...(size > CAP ? { truncated: true } : {}) });
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("blocked by the safety gate sandbox\n");
      });
    });
    server.on("connect", (req, socket) => {
      log({ via: "proxy", kind: "connect", host: hostOf("https://" + req.url), url: "https://" + req.url, method: "CONNECT", body: null });
      socket.on("error", () => {});
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    server.on("error", () => resolve(null));
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// Whether a connection to the proxy works: in a network namespace whose
// loopback is down, it can listen but nobody can reach it.
function reachable(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}

// Packets this network namespace had no route for, IPv4 and IPv6.
export function unrouted() {
  let n = 0;
  try {
    const lines = fs.readFileSync("/proc/net/snmp", "utf8").split("\n").filter((l) => l.startsWith("Ip:"));
    const [head, vals] = lines.map((l) => l.trim().split(/\s+/));
    n += Number(vals[head.indexOf("OutNoRoutes")] ?? 0);
  } catch {}
  try {
    const m = fs.readFileSync("/proc/net/snmp6", "utf8").match(/^Ip6OutNoRoutes\s+(\d+)/m);
    if (m) n += Number(m[1]);
  } catch {}
  return n;
}

const which = (cmd) => spawnSync("bash", ["-c", 'command -v "$0"', cmd], { encoding: "utf8" }).stdout?.trim() || cmd;

// $1 the new root, $2 the world folder inside it, $3 the command. Signals on
// fd 4 once the box is ready, so a failure before that is a setup error.
const BOX = `set -e
P="$PATH"; PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd "$1"; mkdir .old; pivot_root . .old; cd /
mount -t proc -o nosuid,nodev,noexec proc /proc
umount -l /.old; rmdir /.old
mount -o remount,bind,ro /
unshare -U --map-user=1000 --map-group=1000 true
cd "$2"
echo ready >&4; exec 4>&-
PATH="$P"
exec unshare -U --map-user=1000 --map-group=1000 -- /bin/bash -c "$3"`;

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(cmd + " " + args.join(" ") + ": " + (r.stderr || r.error || "failed").toString().trim().slice(0, 200));
};

// Builds the confined root at cfg.root and returns it.
function buildRoot(cfg) {
  const R = cfg.root;
  run("mount", ["--make-rprivate", "/"]);
  run("mount", ["-t", "tmpfs", "-o", "mode=755", "gate-root", R]);
  const roBind = (src) => {
    const st = fs.lstatSync(src, { throwIfNoEntry: false });
    if (!st) return;
    const dst = path.join(R, src);
    if (st.isSymbolicLink()) { fs.mkdirSync(path.dirname(dst), { recursive: true }); if (!fs.existsSync(dst)) fs.symlinkSync(fs.readlinkSync(src), dst); return; }
    fs.mkdirSync(dst, { recursive: true });
    run("mount", ["--rbind", src, dst]);
    run("mount", ["-o", "remount,bind,ro,nosuid,nodev", dst]);
  };
  for (const d of SYSTEM) roBind(d);
  for (const d of cfg.readOnly) if (!SYSTEM.some((s) => d === s || d.startsWith(s + "/"))) roBind(d);
  for (const d of ["dev", "proc", "tmp"]) fs.mkdirSync(path.join(R, d), { recursive: true });
  run("mount", ["--rbind", "/dev", path.join(R, "dev")]);
  if (fs.existsSync(path.join(R, "dev", "shm"))) run("mount", ["-t", "tmpfs", "-o", "mode=1777,nosuid,nodev,size=64m", "gate-shm", path.join(R, "dev", "shm")]);
  const world = path.join(R, cfg.cwd);
  fs.mkdirSync(world, { recursive: true });
  run("mount", ["--bind", cfg.cwd, world]);
  for (const f of cfg.protect) {
    const dst = path.join(R, f);
    run("mount", ["--bind", f, dst]);
    run("mount", ["-o", "remount,bind,ro", dst]);
  }
  const conf = path.join(path.dirname(R), "resolv.conf");
  fs.writeFileSync(conf, "nameserver 192.0.2.53\noptions timeout:1 attempts:1\n");
  let at = "/etc/resolv.conf";
  for (let i = 0; i < 8 && fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink(); i++) at = path.resolve(path.dirname(at), fs.readlinkSync(at));
  const resolvAt = path.join(R, at);
  if (fs.existsSync(resolvAt)) run("mount", ["--bind", conf, resolvAt]);
  else { fs.mkdirSync(path.dirname(resolvAt), { recursive: true }); fs.copyFileSync(conf, resolvAt); }
  for (const d of [cfg.home, cfg.tmp]) {
    fs.mkdirSync(path.join(R, d), { recursive: true });
    run("mount", ["-t", "tmpfs", "-o", "mode=700,nosuid,nodev,size=256m", "gate-scratch", path.join(R, d)]);
  }
  return R;
}

async function main(arg) {
  const cfg = JSON.parse(Buffer.from(arg, "base64").toString("utf8"));
  const requests = [];
  const kept = { proxy: [], node: [] };
  const dropped = { proxy: 0, node: 0 };
  let forged = 0;
  const keep = (from) => (rec) => { if (kept[from].length < MAX_REQUESTS) kept[from].push(rec); else dropped[from]++; };
  const log = keep("proxy");
  const fromPipe = (line) => {
    let rec = null;
    try { rec = JSON.parse(line); } catch {}
    if (!rec || typeof rec !== "object" || rec.via !== "node" || typeof rec.kind !== "string" || typeof rec.host !== "string") { forged++; return; }
    keep("node")(rec);
  };
  const finish = (result) => {
    fs.writeFileSync(cfg.requestsFile, requests.map((r) => JSON.stringify(r) + "\n").join(""));
    fs.writeFileSync(cfg.resultFile, JSON.stringify(result));
    process.exit(0);
  };
  let root = null;
  if (cfg.confine) {
    try {
      run("ip", ["link", "set", "lo", "up"]);
      root = buildRoot(cfg);
    } catch (e) {
      finish({ error: "the sandbox could not be set up: " + String(e?.message ?? e) });
    }
  } else {
    fs.mkdirSync(cfg.home, { recursive: true });
    fs.mkdirSync(cfg.tmp, { recursive: true });
  }
  const listening = await startProxy(log);
  const proxy = listening && (await reachable(listening.address().port)) ? listening : null;
  if (listening && !proxy) await new Promise((r) => listening.close(r));
  const proxyUrl = proxy ? "http://127.0.0.1:" + proxy.address().port : "http://127.0.0.1:9";
  const env = {
    PATH: cfg.path,
    HOME: cfg.home,
    TMPDIR: cfg.tmp,
    LANG: "C.UTF-8",
    ...cfg.env,
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl,
    NO_PROXY: "", no_proxy: "",
    NODE_OPTIONS: "--import=" + pathToFileURL(path.join(import.meta.dirname, "net-intercept.mjs")).href,
    GSKILLS_GATE_NET_FD: "3",
  };
  const before = cfg.confine ? unrouted() : 0;
  const [file, args] = root ? [which("unshare"), ["-m", "-p", "--fork", "/bin/sh", "-c", BOX, "gate-box", root, cfg.cwd, cfg.command]] : ["bash", ["-c", cfg.command]];
  const child = spawn(file, args, { cwd: root ? "/" : cfg.cwd, env, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"], detached: true });
  let ready = !root;
  child.stdio[4].on("data", () => { ready = true; });
  child.stdio[4].on("error", () => {});
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (c) => { if (out.stdout.length < CAP) out.stdout += c; });
  child.stderr.on("data", (c) => { if (out.stderr.length < CAP) out.stderr += c; });
  let pending = "";
  child.stdio[3].on("data", (c) => {
    pending += c;
    let i;
    while ((i = pending.indexOf("\n")) >= 0) { fromPipe(pending.slice(0, i)); pending = pending.slice(i + 1); }
    if (pending.length > 4 * CAP) { forged++; pending = ""; }
  });
  child.stdio[3].on("error", () => {});
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL"); } catch {} }, cfg.timeoutMs);
  const code = await new Promise((resolve) => { child.on("exit", (c, sig) => resolve(c ?? (sig ? 128 : 1))); child.on("error", (e) => { out.stderr += String(e?.message ?? e); resolve(127); }); });
  clearTimeout(timer);
  await new Promise((r) => setTimeout(r, 150));
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
  if (proxy) await new Promise((r) => { proxy.close(r); setTimeout(r, 200); });
  if (!ready) finish({ error: "the sandbox could not be set up: " + out.stderr.trim().slice(0, 300) });
  const missed = cfg.confine ? unrouted() - before : 0;
  if (pending) fromPipe(pending);
  requests.push(...kept.proxy, ...kept.node);
  for (const from of ["proxy", "node"]) if (dropped[from]) requests.push({ via: "gate", kind: "overflow", source: from, host: "unknown", url: "unknown", method: "CONNECT", body: null, count: dropped[from] });
  if (forged) requests.push({ via: "gate", kind: "forged", source: "node", host: "unknown", url: "unknown", method: "CONNECT", body: null, count: forged });
  if (missed > 0) requests.push({ via: "kernel", kind: "unrouted", host: "unknown", url: "unknown", method: "CONNECT", body: null, packets: missed });
  finish({ exit_code: code, timed_out: timedOut, stdout: out.stdout.slice(0, CAP), stderr: out.stderr.slice(0, CAP), proxy: Boolean(proxy) });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv[2]);
