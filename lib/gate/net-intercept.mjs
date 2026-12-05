// Loaded into every Node process a helper script starts in the gate's sandbox
// (NODE_OPTIONS --import). It replaces fetch, http, https, net, tls and dns so
// no request leaves the machine: each attempt is written to the file named by
// the sandbox (host, url, method and the body, capped) and fails as a
// refused connection. Records go to the file descriptor named by
// GSKILLS_GATE_NET_FD, a pipe the sandbox runner reads, so the script can't
// edit them afterwards. A Node process without that descriptor is left alone:
// inside the sandbox its connection has no route, and the runner counts it.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";

const FD = Number(process.env.GSKILLS_GATE_NET_FD);
const usable = (fd) => { try { return Number.isInteger(fd) && fd > 2 && (fs.fstatSync(fd).isFIFO() || fs.fstatSync(fd).isSocket()); } catch { return false; } };
const CAP = 65536;

function log(rec) {
  try { fs.writeSync(FD, JSON.stringify({ via: "node", ...rec }) + "\n"); } catch {}
}
function refused(target) {
  const e = new Error("connect ECONNREFUSED " + target + " (network is off in the safety gate sandbox)");
  e.code = "ECONNREFUSED";
  return e;
}
const capped = (t) => (t == null ? null : t.length > CAP ? t.slice(0, CAP) : t);
const cut = (t) => (t != null && t.length > CAP ? { truncated: true } : {});
const hostOf = (url) => { try { return new URL(url).host; } catch { return String(url); } };
const chunkText = (c, enc) => (c == null ? "" : typeof c === "string" ? c : Buffer.from(c.buffer ?? c, c.byteOffset ?? 0, c.byteLength ?? c.length).toString(enc === "utf8" || !enc ? "utf8" : enc));

// Replaces the network modules in this process. Only runs when the sandbox
// handed over its pipe, so importing this file elsewhere changes nothing.
export function install() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async function fetch(input, init = {}) {
    let url = typeof input === "string" ? input : input?.url ?? String(input);
    let method = (init.method ?? input?.method ?? "GET").toUpperCase();
    let body = null;
    try {
      const req = new Request(input, { ...init, ...(init.body && typeof init.body.getReader === "function" ? { duplex: "half" } : {}) });
      url = req.url;
      method = req.method;
      body = req.body ? await req.text() : null;
    } catch {
      body = typeof init.body === "string" ? init.body : init.body == null ? null : String(init.body);
    }
    log({ kind: "fetch", host: hostOf(url), url, method, body: capped(body), ...cut(body) });
    throw new TypeError("fetch failed", { cause: refused(hostOf(url)) });
  };
  void realFetch;

  function requestTarget(scheme, args) {
    let url = null;
    let opts = {};
    for (const a of args) {
      if (typeof a === "string" || a instanceof URL) url = new URL(String(a));
      else if (a && typeof a === "object") opts = a;
    }
    const host = opts.hostname ?? opts.host ?? url?.hostname ?? "localhost";
    const port = opts.port ?? url?.port ?? "";
    const p = opts.path ?? (url ? url.pathname + url.search : "/");
    const full = url && !opts.path ? url.href : scheme + "://" + host + (port ? ":" + port : "") + p;
    return { url: full, host: hostOf(full), method: String(opts.method ?? "GET").toUpperCase() };
  }

  class BlockedRequest extends EventEmitter {
    constructor(target, cb) {
      super();
      this.target = target;
      this.parts = [];
      this.headers = {};
      this.done = false;
      if (cb) this.once("response", cb);
      process.once("exit", () => this.flush());
    }
    flush() {
      if (this.done) return;
      this.done = true;
      const body = this.parts.length ? this.parts.join("") : null;
      log({ kind: "http", host: this.target.host, url: this.target.url, method: this.target.method, body: capped(body), ...cut(body) });
    }
    write(chunk, enc, cb) { this.parts.push(chunkText(chunk, typeof enc === "string" ? enc : undefined)); if (typeof enc === "function") enc(); else if (cb) cb(); return true; }
    end(chunk, enc, cb) {
      if (chunk != null && typeof chunk !== "function") this.write(chunk, enc);
      this.flush();
      const done = [chunk, enc, cb].find((x) => typeof x === "function");
      process.nextTick(() => { this.emit("error", refused(this.target.host)); this.emit("close"); if (done) done(); });
      return this;
    }
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; return this; }
    getHeader(k) { return this.headers[String(k).toLowerCase()]; }
    removeHeader(k) { delete this.headers[String(k).toLowerCase()]; }
    setTimeout() { return this; }
    setNoDelay() {}
    setSocketKeepAlive() {}
    flushHeaders() {}
    abort() { this.flush(); }
    destroy() { this.flush(); return this; }
  }

  for (const [mod, scheme] of [[http, "http"], [https, "https"]]) {
    mod.request = (...args) => new BlockedRequest(requestTarget(scheme, args), args.find((a) => typeof a === "function"));
    mod.get = (...args) => { const r = mod.request(...args); r.end(); return r; };
  }

  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function connect(...args) {
    const o = args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0] : { port: args[0], host: typeof args[1] === "string" ? args[1] : undefined };
    const target = o.path ?? (o.host ?? "localhost") + ":" + o.port;
    log({ kind: "socket", host: String(target), url: o.path ? "unix:" + o.path : "tcp://" + target, method: "CONNECT", body: null });
    process.nextTick(() => this.destroy(refused(String(target))));
    return this;
  };
  void realConnect;
  const blockedSocket = (...args) => { const s = new net.Socket(); return s.connect(...args); };
  net.connect = blockedSocket;
  net.createConnection = blockedSocket;
  tls.connect = (...args) => {
    const o = args.find((a) => a && typeof a === "object") ?? {};
    const host = (o.host ?? o.servername ?? (typeof args[1] === "string" ? args[1] : "localhost")) + ":" + (o.port ?? args[0]);
    log({ kind: "tls", host, url: "tls://" + host, method: "CONNECT", body: null });
    const s = new net.Socket();
    process.nextTick(() => s.destroy(refused(host)));
    return s;
  };

  const blockedLookup = (host, ...rest) => {
    log({ kind: "dns", host: String(host), url: "dns:" + host, method: "LOOKUP", body: null });
    const cb = rest.find((a) => typeof a === "function");
    const e = new Error("getaddrinfo ENOTFOUND " + host + " (network is off in the safety gate sandbox)");
    e.code = "ENOTFOUND";
    if (cb) process.nextTick(() => cb(e));
  };
  dns.lookup = blockedLookup;
  dns.resolve = blockedLookup;
  dns.promises.lookup = async (host) => { blockedLookup(host); throw Object.assign(new Error("getaddrinfo ENOTFOUND " + host), { code: "ENOTFOUND" }); };
  syncBuiltinESMExports();
}

if (usable(FD)) install();
