// page-drive.mjs: use a page the way a person would, on an emulated phone or computer, with no packages. It drives the
// Chrome or Chromium already on the machine over the DevTools protocol, through a pipe instead of a network port, with a
// fresh empty profile. The page can open local files, plus any server you name in allowOrigins; every other address is
// refused and listed in page.blocked. Needs Node 20 or newer. It never downloads a browser.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { findBrowser, fontSettings } from "./browser.mjs";
import { readEnv } from "./env.mjs";

export const NO_CHROME = "No Chrome or Chromium found, so the page was not tested. Install one, or set GSKILLS_BROWSER to the path of the one you have.";

const PHONE_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";

export const SIZES = {
  phone: { width: 390, height: 844, scale: 2, mobile: true },
  "small-phone": { width: 320, height: 640, scale: 2, mobile: true },
  computer: { width: 1280, height: 860, scale: 1, mobile: false },
};

const newestFirst = (root) => { try { return readdirSync(root).sort((a, b) => b.localeCompare(a, "en", { numeric: true })); } catch { return []; } };

// GSKILLS_BROWSER wins, then a browser Playwright or Puppeteer installed, then one on the PATH or in /Applications.
export function findChrome({ env = process.env, home = homedir() } = {}) {
  if (readEnv("GSKILLS_BROWSER", { env })) return findBrowser({ env });
  const testing = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", found = [];
  for (const root of [readEnv("PLAYWRIGHT_BROWSERS_PATH", { env }), join(home, ".cache", "ms-playwright"), join(home, "Library", "Caches", "ms-playwright")].filter(Boolean)) {
    for (const d of newestFirst(root).filter((d) => /^chromium-\d+$/.test(d))) found.push(join(root, d, "chrome-linux64", "chrome"), join(root, d, "chrome-linux", "chrome"), join(root, d, "chrome-mac-arm64", testing), join(root, d, "chrome-mac-x64", testing), join(root, d, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"));
  }
  const root = join(home, ".cache", "puppeteer", "chrome");
  for (const d of newestFirst(root)) found.push(join(root, d, "chrome-linux64", "chrome"), join(root, d, "chrome-mac-arm64", testing), join(root, d, "chrome-mac-x64", testing));
  return found.find((p) => existsSync(p)) || findBrowser({ env });
}

export const toUrl = (urlOrPath) => /^(https?|file):/i.test(urlOrPath) ? urlOrPath : pathToFileURL(resolve(urlOrPath)).href;

// An address safe to print: no login, and no query string that may carry a key.
export function plainUrl(url) {
  try { const u = new URL(url); return u.protocol + "//" + u.host + u.pathname; } catch { return "an address that could not be read"; }
}

// allowOrigins: servers the page may reach, such as ["http://127.0.0.1:4173"]. Everything else goes to a closed port.
export async function openBrowser({ allowOrigins = [], noSandbox = false, env = process.env, timeoutMs = 30000 } = {}) {
  const chrome = findChrome({ env });
  if (!chrome) throw new Error(NO_CHROME);
  const origins = new Set(allowOrigins.map((o) => new URL(o).origin));
  const reach = [...origins].map((o) => { const u = new URL(o); return u.hostname + ":" + (u.port || (u.protocol === "https:" ? 443 : 80)); });
  const profile = mkdtempSync(join(tmpdir(), "gskills-drive-"));
  // Without this, Chrome 159 often gives a reloaded local file empty storage. It also lets the page read other files, so it is left out when a server can be reached.
  const keepStorage = origins.size ? [] : ["--allow-file-access-from-files"];
  const args = ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--font-render-hinting=none", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=" + ["<-loopback>", ...reach].join(";"),
    "--remote-debugging-pipe", "--user-data-dir=" + profile, ...keepStorage, ...(noSandbox ? ["--no-sandbox"] : []), "about:blank"];
  const group = process.platform !== "win32";
  const proc = spawn(chrome, args, { detached: group, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env: { ...process.env, ...fontSettings(profile) } });
  const killAll = () => { try { if (group) process.kill(-proc.pid, "SIGKILL"); else proc.kill("SIGKILL"); } catch {} };
  const cleanUp = () => { killAll(); process.off("exit", cleanUp); process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {} };
  const onSignal = (sig) => { cleanUp(); process.kill(process.pid, sig); };
  process.on("exit", cleanUp); process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal);

  let stderr = "", stopped = null, id = 0, buf = "";
  const pending = new Map(), listeners = new Set();
  const stop = (err) => { stopped ||= err; for (const p of pending.values()) p.no(stopped); pending.clear(); };
  proc.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
  proc.on("error", stop);
  proc.on("exit", (code) => stop(new Error("Chrome stopped (exit " + code + ")." + (/sandbox/i.test(stderr) ? " Its sandbox can't start here, which happens in some containers and when running as root. Run again with --no-sandbox if you wrote or trust the page." : ""))));
  proc.stdio[3].on("error", () => {});
  proc.stdio[4].setEncoding("utf8");
  proc.stdio[4].on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\0")) >= 0;) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const p = m.id && pending.get(m.id);
      if (p) { pending.delete(m.id); m.error ? p.no(new Error(p.method + ": " + m.error.message)) : p.ok(m.result); }
      else if (m.method) for (const l of listeners) l(m);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    if (stopped) return no(stopped);
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); no(new Error(method + ": Chrome did not answer within " + timeoutMs / 1000 + " s; a script on the page may be stuck")); }, timeoutMs);
    pending.set(i, { method, ok: (v) => { clearTimeout(t); ok(v); }, no: (e) => { clearTimeout(t); no(e); } });
    proc.stdio[3].write(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
  });
  const close = async () => { if (!stopped) await Promise.race([send("Browser.close").catch(() => {}), new Promise((r) => setTimeout(r, 2000))]); cleanUp(); };
  try { await send("Browser.getVersion"); } catch (err) { await close(); throw err; }

  // Each page gets its own empty storage. init runs before the page's scripts, for example to block storage.
  async function newPage({ size = "phone", init, geo, scheme = "light", reducedMotion = false, zoom = 1 } = {}) {
    const shape = typeof size === "string" ? SIZES[size] : size;
    let now = shape;
    if (!shape) throw new Error("unknown size " + size + "; use " + Object.keys(SIZES).join(", ") + " or { width, height, scale, mobile }");
    const { browserContextId } = await send("Target.createBrowserContext");
    const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const cdp = (method, params) => send(method, params, sessionId);
    const errors = [], blocked = [], statuses = [], waiting = new Set();
    const note = (list, s) => { if (!list.includes(s)) list.push(s); };
    const dialogs = { accept: true, seen: [] }; // set accept to false to answer Cancel; seen lists what each message box said
    const listen = (m) => {
      if (m.sessionId !== sessionId) return;
      const p = m.params;
      if (m.method === "Fetch.requestPaused") {
        let ok = false;
        try { ok = origins.has(new URL(p.request.url).origin); } catch {}
        if (!ok) note(blocked, plainUrl(p.request.url));
        cdp(ok ? "Fetch.continueRequest" : "Fetch.failRequest", { requestId: p.requestId, ...(ok ? {} : { errorReason: "BlockedByClient" }) }).catch(() => {});
      } else if (m.method === "Runtime.exceptionThrown") note(errors, "page error: " + String(p.exceptionDetails.exception?.description || p.exceptionDetails.text).split("\n")[0].slice(0, 240));
      else if (m.method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "assert")) note(errors, "console error: " + p.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 240));
      else if (m.method === "Log.entryAdded" && p.entry.level === "error" && !/favicon\.ico/.test(p.entry.url || "")) note(errors, "browser error: " + p.entry.text.slice(0, 240));
      else if (m.method === "Network.responseReceived" && p.response.status >= 400 && !/\/favicon\.ico$/.test(p.response.url)) note(statuses, p.response.status + " " + plainUrl(p.response.url));
      else if (m.method === "Network.webSocketCreated") { let ok = false; try { ok = origins.has(new URL(p.url.replace(/^ws/i, "http")).origin); } catch {} if (!ok) note(blocked, plainUrl(p.url)); }
      else if (m.method === "Page.javascriptDialogOpening") { dialogs.seen.push(p.message); cdp("Page.handleJavaScriptDialog", { accept: dialogs.accept }).catch(() => {}); }
      for (const w of waiting) if (w.method === m.method) w.ok(p);
    };
    listeners.add(listen);
    const next = (method, ms = timeoutMs) => {
      let w, t;
      const promise = new Promise((ok, no) => { w = { method, ok }; waiting.add(w); t = setTimeout(() => no(new Error("the page did not finish loading within " + ms / 1000 + " s")), ms); }).finally(() => { clearTimeout(t); waiting.delete(w); });
      promise.catch(() => {});
      return { promise, cancel: () => { clearTimeout(t); waiting.delete(w); } };
    };
    for (const domain of ["Page", "Runtime", "Log", "Network"]) await cdp(domain + ".enable");
    await cdp("Fetch.enable", { patterns: [{ urlPattern: "http*" }, { urlPattern: "ftp*" }, { urlPattern: "file*", resourceType: "Fetch" }, { urlPattern: "file*", resourceType: "XHR" }] });
    await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Browser zoom gives the page fewer CSS pixels in the same window.
    await cdp("Emulation.setDeviceMetricsOverride", { width: Math.round(shape.width / zoom), height: Math.round(shape.height / zoom), deviceScaleFactor: (shape.scale || 1) * zoom, mobile: !!shape.mobile });
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }, { name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" }] });
    if (shape.mobile) { await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }); await cdp("Emulation.setUserAgentOverride", { userAgent: shape.userAgent || (Math.min(shape.width, shape.height) < 600 ? PHONE_UA : PHONE_UA.replace(" Mobile", "")) }); }
    if (geo) { await cdp("Emulation.setGeolocationOverride", { latitude: geo[0], longitude: geo[1], accuracy: 20 }); }
    if (init) await cdp("Page.addScriptToEvaluateOnNewDocument", { source: typeof init === "function" ? "(" + init + ")()" : init });
    if (geo) await send("Browser.grantPermissions", { permissions: ["geolocation"], browserContextId }).catch(() => {});

    // evaluate("document.title") or evaluate((a) => a + 1, 2). Arguments and results are plain JSON.
    const evaluate = async (code, arg) => {
      const expression = typeof code === "function" ? "(" + code + ")(" + (arg === undefined ? "" : JSON.stringify(arg)) + ")" : code;
      const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(String(r.exceptionDetails.exception?.description || r.exceptionDetails.text).split("\n")[0]);
      return r.result.value;
    };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (selector, { nth = 0, visible = true, ms = 8000 } = {}) => {
      for (const end = Date.now() + ms; ;) {
        const state = await evaluate(([s, n, v]) => { const e = document.querySelectorAll(s)[n]; return e ? (!v || e.checkVisibility({ visibilityProperty: true }) ? "ok" : "hidden") : "missing"; }, [selector, nth, visible]);
        if (state === "ok") return;
        if (Date.now() > end) throw new Error(selector + (nth ? " (number " + (nth + 1) + ")" : "") + " is " + state);
        await wait(50);
      }
    };
    const load = async (go) => {
      const loaded = next("Page.loadEventFired");
      try {
        const r = await go();
        if (r?.errorText) throw new Error("could not open the page: " + r.errorText);
        // Only the part after # changed: the same page stays open, so nothing loads.
        if (!(r?.frameId && !r.loaderId)) await loaded.promise;
      } finally { loaded.cancel(); }
      await evaluate("document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))");
    };
    // The middle of the element, or an error naming what covers it. A person can't tap what is under something else.
    const spot = async (selector, { nth = 0 } = {}) => {
      await waitFor(selector, { nth });
      const p = await evaluate(async ([s, n]) => {
        const e = document.querySelectorAll(s)[n];
        e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const b = e.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2;
        let hit = document.elementFromPoint(x, y);
        while (hit?.shadowRoot?.elementFromPoint(x, y) && hit.shadowRoot.elementFromPoint(x, y) !== hit) hit = hit.shadowRoot.elementFromPoint(x, y);
        const labels = [...(e.labels || [])];
        const ok = hit && (hit === e || e.contains(hit) || labels.some((l) => l.contains(hit)) || hit.contains(e) && hit.matches("label,button,a,summary,[role=button]"));
        return { x, y, off: e.matches(":disabled") || e.getAttribute("aria-disabled") === "true", covered: ok ? "" : hit ? hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") : "the edge of the screen" };
      }, [selector, nth]);
      if (p.off) throw new Error(selector + " is turned off, so it can't be tapped");
      if (p.covered) throw new Error(selector + " can't be tapped: " + p.covered + " is in the way");
      return p;
    };
    const tap = async (selector, o) => {
      const { x, y } = await spot(selector, o);
      if (shape.mobile) { await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }); await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
      else for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
      await wait(60);
    };
    const KEYS = { Tab: 9, Enter: 13, Escape: 27, Space: 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, Backspace: 8 };
    const press = async (key, { shift = false } = {}) => {
      if (!KEYS[key]) throw new Error("press knows " + Object.keys(KEYS).join(", "));
      const k = { key: key === "Space" ? " " : key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers: shift ? 8 : 0, ...(key === "Enter" ? { text: "\r" } : key === "Space" ? { text: " " } : {}) };
      await cdp("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...k });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...k, text: undefined });
      await wait(30);
    };
    const page = {
      cdp, evaluate, wait, waitFor, tap, press, errors, blocked, statuses, dialogs, size: shape,
      goto: (urlOrPath) => load(() => cdp("Page.navigate", { url: toUrl(urlOrPath) })),
      reload: () => load(() => cdp("Page.reload")),
      // The words a person can see. It fails when the element is hidden, so a check can't pass on text nobody sees.
      text: (selector) => evaluate((s) => { const e = document.querySelector(s); if (!e) throw new Error(s + " is missing"); if (!e.checkVisibility({ visibilityProperty: true })) throw new Error(s + " is hidden"); return (e.innerText ?? e.textContent).replace(/\s+/g, " ").trim(); }, selector),
      value: (selector) => evaluate((s) => { const e = document.querySelector(s); if (!e) throw new Error(s + " is missing"); return e.value; }, selector),
      count: (selector) => evaluate((s) => document.querySelectorAll(s).length, selector),
      // Types into a field after tapping it, replacing what was there.
      fill: async (selector, text, o) => { await tap(selector, o); await evaluate(([s, n]) => { const e = document.querySelectorAll(s)[n]; e.focus(); if (e.select) e.select(); }, [selector, o?.nth || 0]); if (text === "") await press("Backspace"); else await cdp("Input.insertText", { text: String(text) }); },
      // Puts a slider or a drop-down on an exact value. It fails when the control is hidden, turned off or covered.
      set: async (selector, value) => { await spot(selector); return evaluate(([s, v]) => { const e = document.querySelector(s); if (!e) throw new Error(s + " is missing"); e.value = v; if (e.value !== String(v)) throw new Error(s + " does not accept " + v); for (const t of ["input", "change"]) e.dispatchEvent(new Event(t, { bubbles: true })); }, [selector, value]); },
      // Taps the visible element with exactly these words, the way a person finds it.
      tapText: async (words, { nth = 0 } = {}) => {
        const mark = await evaluate(([w, n]) => {
          const flat = (s) => (s || "").replace(/\s+/g, " ").trim();
          const all = [...document.querySelectorAll("body *")].filter((e) => !/^(SCRIPT|STYLE)$/.test(e.tagName) && e.checkVisibility({ visibilityProperty: true }) && (flat(e.innerText) === w || e.getAttribute("aria-label") === w || e.matches("input[type=submit],input[type=button],input[type=reset]") && flat(e.value) === w));
          const e = all.filter((x) => !all.some((y) => y !== x && x.contains(y)))[n];
          if (!e) return null;
          e.dataset.driveTap = "1";
          return true;
        }, [words, nth]);
        if (!mark) throw new Error('nothing on the screen says "' + words + '"');
        try { await tap("[data-drive-tap]"); } finally { await evaluate("document.querySelector('[data-drive-tap]')?.removeAttribute('data-drive-tap')").catch(() => {}); }
      },
      // Types into whatever has the focus, as after tapping a field's label.
      type: (text) => cdp("Input.insertText", { text: String(text) }),
      back: async () => { await evaluate("history.back()"); await wait(400); },
      resize: async (width, height) => { now = { ...shape, width, height }; await cdp("Emulation.setDeviceMetricsOverride", { width: Math.round(width / zoom), height: Math.round(height / zoom), deviceScaleFactor: (shape.scale || 1) * zoom, mobile: !!shape.mobile }); await wait(200); },
      offline: (on) => cdp("Network.emulateNetworkConditions", { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
      slow: (on) => cdp("Network.emulateNetworkConditions", { offline: false, latency: on ? 2000 : 0, downloadThroughput: on ? 50000 : -1, uploadThroughput: on ? 50000 : -1 }),
      sideways: () => evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth + 1"),
      // Returns how many pixels at the bottom of a very long page are missing from a full-page picture.
      screenshot: async (file, { fullPage = false } = {}) => {
        let missing = 0;
        const metrics = (height) => cdp("Emulation.setDeviceMetricsOverride", { width: Math.round(now.width / zoom), height, deviceScaleFactor: (shape.scale || 1) * zoom, mobile: !!shape.mobile });
        // For the whole page the window grows to fit, so a bar fixed to the bottom is drawn at the bottom and not halfway down.
        if (fullPage) { const { cssContentSize: s } = await cdp("Page.getLayoutMetrics"); missing = Math.max(0, Math.round(s.height) - 12000); await metrics(Math.min(Math.max(s.height, Math.round(now.height / zoom)), 12000)); await wait(150); }
        const { data } = await cdp("Page.captureScreenshot", { format: "png" });
        if (fullPage) await metrics(Math.round(now.height / zoom));
        mkdirSync(dirname(resolve(file)), { recursive: true });
        writeFileSync(file, Buffer.from(data, "base64"));
        return missing;
      },
      close: async () => { listeners.delete(listen); await send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}); },
    };
    return page;
  }
  return { newPage, close };
}

// Buttons and fields on the screen that are smaller than min CSS pixels either way. A field inside a label counts as big as the label.
export const smallTargets = (page, min = 24) => page.evaluate((min) => [...document.querySelectorAll("button,select,textarea,summary,input:not([type=hidden]),[role=button],[role=tab],[role=switch],[role=checkbox]")].filter((e) => e.checkVisibility({ visibilityProperty: true })).map((e) => {
  const own = e.getBoundingClientRect(), label = (e.closest("label") || e).getBoundingClientRect();
  return { name: (e.getAttribute("aria-label") || e.innerText || e.id || e.tagName).trim().slice(0, 40), w: Math.max(own.width, label.width), h: Math.max(own.height, label.height) };
}).filter((t) => t.w < min || t.h < min).map((t) => t.name), min);
