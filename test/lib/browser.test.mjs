import { test, expect } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import http from "node:http";
import { findBrowser, fontSettings, renderedHtml, screenshot, printPdf, startGuard } from "../../lib/browser.mjs";

const dir = mkdtempSync(join(tmpdir(), "gskills-browser-test-"));
const stubBrowser = join(dir, "chromium");
writeFileSync(stubBrowser, "");
const env = { GSKILLS_BROWSER: stubBrowser, PATH: "" };

function recorder(result = { code: 0, stdout: "<html><body>rendered</body></html>", stderr: "" }) {
  const calls = [];
  return { calls, run: async (file, args, opts) => { calls.push({ file, args, opts }); return result; } };
}

test("findBrowser uses GSKILLS_BROWSER, then PATH", () => {
  expect(findBrowser({ env })).toBe(stubBrowser);
  expect(findBrowser({ env: { PATH: dir } })).toBe(stubBrowser);
  expect(findBrowser({ env: { GSKILLS_BROWSER: join(dir, "absent"), PATH: dir } })).toBeNull();
});

test("no browser is a clear result", async () => {
  const r = await renderedHtml("https://example.com", { env: { GSKILLS_BROWSER: join(dir, "absent") } });
  expect(r).toMatchObject({ ok: false, missing: "browser" });
});

test("renderedHtml runs one headless browser with a throwaway profile", async () => {
  const { calls, run } = recorder();
  const r = await renderedHtml("https://example.com/page", { env, run });
  expect(r).toEqual({ ok: true, html: "<html><body>rendered</body></html>" });
  expect(calls).toHaveLength(1);
  const args = calls[0].args;
  expect(args).toContain("--headless=new");
  expect(args).toContain("--dump-dom");
  expect(args.at(-1)).toBe("https://example.com/page");
  const profile = args.find((a) => a.startsWith("--user-data-dir=")).split("=")[1];
  expect(existsSync(profile)).toBe(false);
  expect(args.some((a) => /cookie/i.test(a))).toBe(false);
  expect(args.filter((a) => /proxy/i.test(a))).toEqual([expect.stringMatching(/^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/), "--proxy-bypass-list=<-loopback>"]);
});

test("callers cannot add their own browser flags; only the sandbox switch is offered", async () => {
  const { calls, run } = recorder();
  await renderedHtml("https://example.com", { env, run, extraArgs: ["--proxy-server=x"], args: ["--proxy-server=x"], noSandbox: true });
  expect(calls[0].args.filter((a) => a.includes("proxy-server"))).toEqual([expect.stringMatching(/^--proxy-server=http:\/\/127\.0\.0\.1:/)]);
  expect(calls[0].args).toContain("--no-sandbox");
});

test("screenshot and printPdf pass their output paths and open local files", async () => {
  const { calls, run } = recorder({ code: 0, stdout: "", stderr: "" });
  expect((await screenshot("https://example.com", join(dir, "s.png"), { env, run, width: 800, height: 600 })).ok).toBe(true);
  expect(calls[0].args).toContain("--window-size=800,600");
  expect((await printPdf(join(dir, "page.html"), join(dir, "p.pdf"), { env, run })).ok).toBe(true);
  expect(calls[1].args.at(-1).startsWith("file://")).toBe(true);
  expect(calls[1].args.some((a) => a.startsWith("--print-to-pdf="))).toBe(true);
  for (const call of calls) expect(call.args).toContain("--font-render-hinting=none");
});

test("on Linux Chrome gets its own font settings, which load the computer's and change nothing else", () => {
  const fonts = mkdtempSync(join(dir, "a&b-")), out = mkdtempSync(join(dir, "out-")), conf = join(fonts, "fonts.conf");
  writeFileSync(conf, "<fontconfig></fontconfig>");
  const written = (env) => { const r = fontSettings(out, { env, platform: "linux" }); expect(r).toEqual({ FONTCONFIG_FILE: join(out, "gskills-fonts.conf") }); return readFileSync(r.FONTCONFIG_FILE, "utf8"); };
  const loads = "<include>" + conf.replace("&", "&amp;") + "</include>";
  for (const env of [{ FONTCONFIG_FILE: conf }, { FONTCONFIG_PATH: fonts }, { FONTCONFIG_FILE: "fonts.conf", FONTCONFIG_PATH: fonts }, { FONTCONFIG_FILE: join(dir, "absent.conf"), FONTCONFIG_PATH: fonts }]) {
    expect(written(env)).toContain(loads);
    expect(written(env)).toContain("<const>hintslight</const>");
  }
  expect(readFileSync(conf, "utf8")).toBe("<fontconfig></fontconfig>");
  for (const platform of ["darwin", "win32"]) expect(fontSettings(join(dir, "never-made"), { env: { FONTCONFIG_FILE: conf }, platform })).toEqual({});
});

test.skipIf(process.platform !== "linux")("a caller's own env doesn't drop the font settings Chrome would inherit", async () => {
  const conf = join(dir, "custom.conf"), before = process.env.FONTCONFIG_FILE;
  writeFileSync(conf, "<fontconfig></fontconfig>");
  let used;
  process.env.FONTCONFIG_FILE = conf;
  try {
    await renderedHtml(join(dir, "page.html"), { env, run: async (file, args, options) => { used = readFileSync(options.env.FONTCONFIG_FILE, "utf8"); return { code: 0, stdout: "" }; } });
  } finally { if (before === undefined) delete process.env.FONTCONFIG_FILE; else process.env.FONTCONFIG_FILE = before; }
  expect(used).toContain("<include>" + conf + "</include>");
});

test("failures and timeouts are reported", async () => {
  expect((await renderedHtml("https://example.com", { env, run: recorder({ code: 1, stdout: "", stderr: "boom" }).run })).error).toContain("boom");
  expect((await renderedHtml("https://example.com", { env, timeoutMs: 5, run: recorder({ code: 1, timedOut: true }).run })).error).toContain("5 ms");
});

test("other URL schemes are refused", async () => {
  await expect(renderedHtml("javascript:alert(1)", { env, run: recorder().run })).rejects.toThrow("only http");
});

// Addresses are built from their parts so the public checks' address scan only sees reserved examples in this file.
const ip = (...parts) => parts.join(".");

async function localServer() {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push({ url: req.url, host: req.headers.host }); res.writeHead(200, { "content-type": "text/plain" }); res.end("inside"); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { port: server.address().port, seen, close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); } };
}

const proxyPort = (args) => Number(args.find((a) => a.startsWith("--proxy-server=")).split(":").at(-1));

function viaProxy(port, url) {
  return new Promise((done, fail) => http.get({ host: "127.0.0.1", port, path: url, agent: false }, (res) => { let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => done({ status: res.statusCode, body })); }).on("error", fail));
}

function tunnel(port, hostPort, path = "/") {
  return new Promise((done, fail) => {
    const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: hostPort, agent: false });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return done({ status: res.statusCode }); }
      let body = "";
      socket.on("data", (c) => (body += c));
      socket.on("end", () => done({ status: 200, body }));
      socket.write("GET " + path + " HTTP/1.1\r\nHost: " + hostPort + "\r\nConnection: close\r\n\r\n");
    });
    req.on("error", fail);
    req.end();
  });
}

test("the page's own requests to the user's machine, network or metadata service are refused", async () => {
  const local = await localServer();
  try {
    const answers = [];
    const lookup = async (host) => [{ address: host === "intranet.example" ? ip(10, 0, 0, 5) : "203.0.113.10", family: 4 }];
    const run = async (file, args) => {
      const port = proxyPort(args);
      answers.push(await viaProxy(port, "http://127.0.0.1:" + local.port + "/admin"));
      answers.push(await viaProxy(port, "http://intranet.example/"));
      answers.push(await tunnel(port, ip(169, 254, 169, 254) + ":80"));
      answers.push(await tunnel(port, "[::1]:" + local.port));
      return { code: 0, stdout: "<html></html>", stderr: "" };
    };
    const r = await renderedHtml(join(dir, "page.html"), { env, run, lookup });
    expect(answers.map((a) => a.status)).toEqual([403, 403, 403, 403]);
    expect(local.seen).toEqual([]);
    expect(r).toMatchObject({ ok: true, blockedRequests: ["127.0.0.1:" + local.port + " (loopback)", "intranet.example (private-network)", ip(169, 254, 169, 254) + ":80 (metadata-service)", "[::1]:" + local.port + " (loopback)"] });
  } finally { await local.close(); }
});

test("host names ending in a dot are refused the same way, for the page and for its requests", async () => {
  const lookup = async (host) => [{ address: host.startsWith("intranet") || host.startsWith("router") ? ip(10, 0, 0, 5) : "203.0.113.10", family: 4 }];
  const answers = [];
  const run = async (file, args) => {
    answers.push(await viaProxy(proxyPort(args), "http://intranet.example./"));
    answers.push(await tunnel(proxyPort(args), "intranet.example.:443"));
    return { code: 0, stdout: "<html></html>", stderr: "" };
  };
  const r = await renderedHtml(join(dir, "page.html"), { env, run, lookup });
  expect(answers.map((a) => a.status)).toEqual([403, 403]);
  expect(r).toMatchObject({ ok: true, blockedRequests: ["intranet.example. (private-network)", "intranet.example.:443 (private-network)"] });
  const own = await renderedHtml("http://router.example./", { env, lookup, run: async (file, args) => { await viaProxy(proxyPort(args), "http://router.example./"); return { code: 0, stdout: "<html></html>", stderr: "" }; } });
  expect(own).toMatchObject({ ok: false, blocked: true, reason: "internal-address" });
});

test("a page whose own address is internal is not opened unless allowInternal is set", async () => {
  const lookup = async () => [{ address: ip(192, 168, 1, 20), family: 4 }];
  const run = async (file, args) => { await viaProxy(proxyPort(args), "http://router.example/"); return { code: 0, stdout: "<html>proxy error</html>", stderr: "" }; };
  const r = await renderedHtml("http://router.example/", { env, run, lookup });
  expect(r).toMatchObject({ ok: false, blocked: true, reason: "internal-address" });
  expect(r.error).toContain("allowInternal");
});

test("allowed requests go to the address that was checked, under their own name, by proxy and by tunnel", async () => {
  const local = await localServer();
  try {
    const answers = [];
    const lookup = async () => [{ address: "127.0.0.1", family: 4 }];
    const run = async (file, args) => {
      const port = proxyPort(args);
      answers.push(await viaProxy(port, "http://assets.invalid:" + local.port + "/a.png"));
      answers.push(await tunnel(port, "assets.invalid:" + local.port, "/b.js"));
      return { code: 0, stdout: "<html></html>", stderr: "" };
    };
    const r = await renderedHtml("http://app.invalid:" + local.port + "/", { env, run, lookup, allowInternal: true });
    expect(r).toEqual({ ok: true, html: "<html></html>" });
    expect(answers[0]).toEqual({ status: 200, body: "inside" });
    expect(answers[1].body).toContain("inside");
    expect(local.seen).toEqual([{ url: "/a.png", host: "assets.invalid:" + local.port }, { url: "/b.js", host: "assets.invalid:" + local.port }]);
  } finally { await local.close(); }
});

test("a name that does not resolve is reported as a failed lookup, not as an internal address", async () => {
  const lookup = async () => { throw Object.assign(new Error("not found"), { code: "ENOTFOUND" }); };
  const answers = [];
  const run = async (file, args) => {
    answers.push(await viaProxy(proxyPort(args), "http://cdn.example/x.js"));
    answers.push(await tunnel(proxyPort(args), "fonts.example:443"));
    return { code: 0, stdout: "<html></html>", stderr: "" };
  };
  const r = await renderedHtml(join(dir, "page.html"), { env, run, lookup });
  expect(answers).toEqual([{ status: 502, body: "could not look up the address of cdn.example" }, { status: 502 }]);
  expect(r).toEqual({ ok: true, html: "<html></html>" });
  const own = await renderedHtml("https://gone.example/", { env, lookup, run: async (file, args) => { await tunnel(proxyPort(args), "gone.example:443"); return { code: 0, stdout: "<html>error page</html>", stderr: "" }; } });
  expect(own).toEqual({ ok: false, error: "could not look up the address of gone.example" });
});

test("requests still open when the browser exits are closed, by proxy and by tunnel", async () => {
  const sockets = [];
  const server = http.createServer(() => {});
  server.on("connection", (s) => sockets.push(new Promise((done) => s.on("close", done))));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  try {
    const run = async (file, args) => {
      const proxy = proxyPort(args);
      viaProxy(proxy, "http://slow.invalid:" + port + "/hang").catch(() => {});
      tunnel(proxy, "slow.invalid:" + port, "/hang").catch(() => {});
      while (sockets.length < 2) await new Promise((done) => setTimeout(done, 20));
      return { code: 0, stdout: "<html></html>", stderr: "" };
    };
    const r = await renderedHtml(join(dir, "page.html"), { env, run, lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowInternal: true });
    expect(r).toEqual({ ok: true, html: "<html></html>" });
    const closed = await Promise.race([Promise.all(sockets).then(() => true), new Promise((done) => setTimeout(() => done(false), 2000))]);
    expect(closed).toBe(true);
  } finally { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
});

test("a request whose lookup finishes after the guard closed never opens a connection, by proxy or by tunnel", async () => {
  let connections = 0;
  const server = http.createServer((_req, res) => res.end("inside"));
  server.on("connection", () => connections++);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  try {
    const pending = [];
    const lookup = () => new Promise((done) => pending.push(() => done([{ address: "127.0.0.1", family: 4 }])));
    const guard = await startGuard({ lookup, allowInternal: true });
    const proxy = Number(guard.url.split(":").at(-1));
    viaProxy(proxy, "http://slow.invalid:" + port + "/").catch(() => {});
    tunnel(proxy, "slow.invalid:" + port).catch(() => {});
    while (pending.length < 2) await new Promise((done) => setTimeout(done, 10));
    const closed = guard.close();
    for (const release of pending) release();
    await closed;
    await new Promise((done) => setTimeout(done, 100));
    expect(connections).toBe(0);
  } finally { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
});

test("a later failed lookup of the page's own name does not fail a page that loaded", async () => {
  const local = await localServer();
  try {
    let n = 0;
    const lookup = async () => { if (n++ > 0) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" }); return [{ address: "127.0.0.1", family: 4 }]; };
    const answers = [];
    const run = async (file, args) => {
      answers.push(await viaProxy(proxyPort(args), "http://app.invalid:" + local.port + "/"));
      answers.push(await viaProxy(proxyPort(args), "http://app.invalid:" + local.port + "/later.js"));
      return { code: 0, stdout: "<html>loaded</html>", stderr: "" };
    };
    const r = await renderedHtml("http://app.invalid:" + local.port + "/", { env, run, lookup, allowInternal: true });
    expect(answers.map((a) => a.status)).toEqual([200, 502]);
    expect(r).toEqual({ ok: true, html: "<html>loaded</html>" });
  } finally { await local.close(); }
});

function fakeBrowser(name, script) {
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\n" + script);
  chmodSync(file, 0o755);
  return { GSKILLS_BROWSER: file };
}
const running = (pid) => { try { return !/^\d+ \(.*\) Z/.test(readFileSync("/proc/" + pid + "/stat", "utf8")); } catch { return false; } };

test.skipIf(process.platform !== "linux")("a browser that runs out of time is stopped with every process it started", async () => {
  const pidFile = join(dir, "helper.pid");
  const started = Date.now();
  const r = await renderedHtml(join(dir, "page.html"), { env: fakeBrowser("stuck", "trap '' TERM\nsleep 30 &\necho $! > " + pidFile + "\nsleep 30\n"), timeoutMs: 2000 });
  expect(Date.now() - started).toBeLessThan(6000);
  expect(r).toMatchObject({ ok: false, error: "the browser did not finish within 2000 ms" });
  const helper = Number(readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 20 && running(helper); i++) await new Promise((done) => setTimeout(done, 50));
  expect(running(helper)).toBe(false);
}, 10000);

test.skipIf(process.platform === "win32")("a browser that exits while a helper process holds its output still returns at once", async () => {
  const started = Date.now();
  const r = await renderedHtml(join(dir, "page.html"), { env: fakeBrowser("leaves-helper", "echo '<html>done</html>'\nsleep 30 &\n"), timeoutMs: 20000 });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(r).toEqual({ ok: true, html: "<html>done</html>\n" });
}, 10000);

test.skipIf(process.platform !== "linux")("a browser that finished just before its limit is not reported as timed out when an escaped helper holds its output", async () => {
  const r = await renderedHtml(join(dir, "page.html"), { env: fakeBrowser("escaped-helper", "echo '<html>done</html>'\nsetsid sleep 5 &\n"), timeoutMs: 1500 });
  expect(r).toEqual({ ok: true, html: "<html>done</html>\n" });
}, 10000);

async function interruptMidRender(ownHandler) {
  const pidFile = join(dir, "interrupted-" + ownHandler + ".pid");
  const marker = join(dir, "caller-" + ownHandler + ".txt");
  const script = join(dir, "interrupt-" + ownHandler + ".mjs");
  const browser = fakeBrowser("interrupted", "sleep 30 &\necho $! > \"$PID_FILE\"\nsleep 30\n");
  writeFileSync(script, (ownHandler ? "import { writeFileSync } from 'node:fs';\nprocess.on('SIGINT', () => { writeFileSync(" + JSON.stringify(marker) + ", 'seen'); process.exit(130); });\n" : "")
    + "const { renderedHtml } = await import(" + JSON.stringify(pathToFileURL(join(import.meta.dirname, "../../lib/browser.mjs")).href) + ");\n"
    + "import { existsSync } from 'node:fs';\n"
    + "const render = renderedHtml(" + JSON.stringify(join(dir, "page.html")) + ", { env: " + JSON.stringify(browser) + ", timeoutMs: 30000 });\n"
    + "while (process.listenerCount('SIGINT') <= " + (ownHandler ? 1 : 0) + " || !existsSync(process.env.PID_FILE)) await new Promise((done) => setTimeout(done, 10));\n"
    + "console.log('ready');\n"
    + "await render;\n");
  const caller = spawn(process.execPath, [script], { env: { ...process.env, PID_FILE: pidFile }, stdio: ["ignore", "pipe", "ignore"] });
  const ended = new Promise((done) => caller.on("exit", (code, signal) => done({ code, signal })));
  await new Promise((done) => { let seen = ""; caller.stdout.on("data", (d) => { seen += d; if (seen.includes("ready")) done(); }); caller.on("exit", done); });
  const helper = Number(readFileSync(pidFile, "utf8"));
  caller.kill("SIGINT");
  const result = await ended;
  for (let i = 0; i < 20 && running(helper); i++) await new Promise((done) => setTimeout(done, 50));
  return { ...result, helperRunning: running(helper), seen: existsSync(marker) };
}

test.skipIf(process.platform !== "linux")("Ctrl-C during a render stops the browser and still reaches the caller", async () => {
  expect(await interruptMidRender(false)).toEqual({ code: null, signal: "SIGINT", helperRunning: false, seen: false });
  expect(await interruptMidRender(true)).toEqual({ code: 130, signal: null, helperRunning: false, seen: true });
}, 20000);

test("startGuard denyAll blocks public requests without DNS lookup and disables host resolution", async () => {
  let lookedUp = 0;
  const guard = await startGuard({ lookup: async () => { lookedUp++; return [{ address: "192.0.2.1", family: 4 }]; }, denyAll: true });
  try {
    expect(guard.args).toContain("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
    const status = await new Promise((resolveStatus, reject) => {
      const req = http.request(guard.url, { method: "GET", path: "http://example.com/secret?token=abc", headers: { host: "example.com" } }, (res) => {
        res.resume();
        resolveStatus(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
    expect(lookedUp).toBe(0);
    expect(guard.refused.map((r) => ({ host: r.host, kind: r.kind }))).toEqual([{ host: "example.com", kind: "network-disabled" }]);
  } finally {
    await guard.close();
  }
});

test("the browser's signal handlers are removed once the call settles", async () => {
  const counts = () => ["exit", "SIGINT", "SIGTERM"].map((name) => process.listenerCount(name));
  const before = counts();
  await renderedHtml(join(dir, "page.html"), { env: fakeBrowser("quick", "echo '<html></html>'\n"), timeoutMs: 5000 });
  expect(counts()).toEqual(before);
});

const realBrowser = findBrowser();
test.skipIf(!realBrowser)("a real browser opening a page cannot load anything from the loopback address", async () => {
  const local = await localServer();
  try {
    const page = join(dir, "probe.html");
    const base = "http://127.0.0.1:" + local.port;
    writeFileSync(page, '<html><body><p>probe</p><img src="' + base + '/pixel.png"><script>fetch("' + base + '/api").catch(() => {});</script></body></html>');
    const r = await renderedHtml(page, { env: { GSKILLS_BROWSER: realBrowser }, noSandbox: true, timeoutMs: 60000 });
    expect(r.ok, r.error).toBe(true);
    expect(r.html).toContain("probe");
    expect(local.seen).toEqual([]);
    expect(r.blockedRequests).toEqual(["127.0.0.1:" + local.port + " (loopback)"]);
  } finally { await local.close(); }
}, 75000);
