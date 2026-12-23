// cdp.mjs: drive a headless Chrome over the DevTools protocol, with no packages. It talks to Chrome through a pipe
// rather than a network port, starts it with a fresh empty profile, and refuses every web request a page makes, so
// the tools open only local files and nothing on the web or on your own network. A page's own scripts cannot read
// local files either: the tools read the files a page names (data-include, data-grid) themselves, and only from the
// page's own folder. Needs Node 20 or newer and a Chrome or Chromium already on the machine; it never downloads one.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, fontSettings } from "../../../lib/browser.mjs";
import { readEnv } from "../../../lib/env.mjs";

export const NO_CHROME = "No Chrome or Chromium found. Install one (the skill's Setup section gives the command for each system) or set GSKILLS_BROWSER to the path of the one you have.";

export const scratchDir = (name, env = process.env) => join(readEnv("PAGE_LAYOUT_SCRATCH", { env }) || join(tmpdir(), "page-layout"), name);

// The default output folder, with the shared page-layout folder in the system temp folder kept to its owner.
export function ownScratch(name, env = process.env) {
  if (readEnv("PAGE_LAYOUT_SCRATCH", { env })) return scratchDir(name, env);
  const root = join(tmpdir(), "page-layout");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw new Error(root + " is not a folder of yours, so page-layout will not write there; pass --out DIR or set PAGE_LAYOUT_SCRATCH");
  if (process.platform !== "win32") chmodSync(root, 0o700);
  return join(root, name);
}

const listDirs = (root) => { try { return readdirSync(root).sort().reverse(); } catch { return []; } };

// A path in GSKILLS_BROWSER wins. Then Chrome for Testing installed with @puppeteer/browsers or Playwright, then a
// Chrome or Chromium on the PATH or in /Applications.
export function findChrome({ env = process.env, home = homedir() } = {}) {
  if (readEnv("GSKILLS_BROWSER", { env })) return findBrowser({ env });
  const found = [];
  for (const root of [join(home, "cft", "chrome"), join(home, ".cache", "puppeteer", "chrome")]) {
    const app = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    for (const d of listDirs(root)) found.push(join(root, d, "chrome-linux64", "chrome"), join(root, d, "chrome-mac-arm64", app), join(root, d, "chrome-mac-x64", app));
  }
  for (const root of [readEnv("PLAYWRIGHT_BROWSERS_PATH", { env }), join(home, ".cache", "ms-playwright")]) {
    if (!root) continue;
    for (const d of listDirs(root).filter((d) => d.startsWith("chromium-"))) found.push(join(root, d, "chrome-linux64", "chrome"), join(root, d, "chrome-linux", "chrome"), join(root, d, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"));
  }
  return found.find((p) => existsSync(p)) || findBrowser({ env });
}

// Shown instead of a URL: the scheme, host and path, never a login or a query string that may carry a key.
export function safeUrl(url) {
  try { const u = new URL(url); return u.protocol + "//" + u.host + u.pathname; } catch { return String(url).replace(/[?#].*$/, "").replace(/\/\/[^/@]*@/, "//"); }
}

// Reads a file a page names, resolved to the address url, only when its real path is in the page's own folder or
// below it, so neither a <base> nor a symlink can reach past it, and only a plain file of 20 MB or less. Returns { text } or { error, shown }, where shown is
// safe to print: a web address loses its login and query, and any other address that is not a file shows its scheme.
export function readBeside(page, url) {
  const u = new URL(url);
  if (u.protocol !== "file:") return { error: /^(https?|ftp|wss?):$/.test(u.protocol) ? "remote" : "unread", shown: /^(https?|ftp|wss?):$/.test(u.protocol) ? safeUrl(url) : u.protocol + " address" };
  try {
    const home = realpathSync(dirname(page)), file = realpathSync(fileURLToPath(u));
    if (!file.startsWith(home.endsWith(sep) ? home : home + sep)) return { error: "unread" };
    const st = statSync(file);
    if (!st.isFile() || st.size > 20 * 1024 * 1024) return { error: "unread" };
    return { text: readFileSync(file, "utf8") };
  } catch { return { error: "unread" }; }
}

// Fail-closed CSS guard for inlined SVG/HTML <style> blocks and style attributes.
// Keeps safe same-document fragment URLs, child combinators (>), stripped CSS comments, and non-external @keyframes.
export function sanitizeSvgCss(cssText, { allowKeyframes = false } = {}) {
  const raw = String(cssText || '');
  if (/[\x00]|<\s*\/\s*style/i.test(raw)) return { css: '', dropped: true };
  let stripped = '', quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' || ch === '\n' || ch === '\r') return { css: '', dropped: true };
      stripped += ch;
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      stripped += ch;
    } else if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      if (end < 0) return { css: '', dropped: true };
      stripped += ' ';
      i = end + 1;
    } else {
      stripped += ch;
    }
  }
  if (quote) return { css: '', dropped: true };
  if (!stripped.trim()) return { css: '', dropped: false };
  let check = stripped.replace(/(^|[^A-Za-z0-9_-])url\(\s*(?:#[A-Za-z0-9_.-]+|"#[A-Za-z0-9_.-]+"|'#[A-Za-z0-9_.-]+')\s*\)/gi, '$1 ');
  if (allowKeyframes) check = check.replace(/@(?:-webkit-)?keyframes(?=\s+[A-Za-z_-][A-Za-z0-9_-]*\s*\{)/gi, ' ');
  if (/[\\]|\/\*|\*\/|[@<]|url\s*\(|(?:^|[^A-Za-z0-9_-])(?:image|src)\s*\(|(?:^|[^A-Za-z0-9_.\-#])(?:javascript|vbscript|data)\s*:|image-set|expression|behavior|-moz-binding/i.test(check)) {
    return { css: '', dropped: true };
  }
  return { css: stripped, dropped: false };
}

// data-include="chart.svg": inline the file so its text uses the page's fonts (an <img> of an SVG cannot). Returns the
// includes it could not read as { ref, remote, shown }; each is left on the page as MISSING and its address.
export async function inlineIncludes(b, page, { onWarning } = {}) {
  const asked = await b.evaluate("[...document.querySelectorAll('[data-include]')].map(el => { try { return new URL(el.dataset.include, document.baseURI).href; } catch { return 'invalid:'; } })", { isolated: true });
  const got = asked.map((url) => readBeside(page, url));
  const results = await b.evaluate(`(got => {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const HTML_NS = 'http://www.w3.org/1999/xhtml';
    const BLOCKED_TAGS = new Set([
      'script', 'iframe', 'object', 'embed', 'base', 'meta', 'template',
      'animate', 'set', 'animatetransform', 'animatemotion',
      'noscript', 'noembed', 'noframes', 'xmp', 'plaintext', 'textarea',
      'title', 'desc', 'link', 'math', 'form', 'input', 'button', 'select',
      'option', 'applet', 'frame', 'frameset', 'portal', 'fencedframe',
    ]);
    const URL_ATTRS = new Set(['href', 'src', 'data', 'action', 'formaction', 'poster']);
    const SAFE_DATA = ['data:image/png;', 'data:image/png,', 'data:image/jpeg;', 'data:image/jpeg,', 'data:image/jpg;', 'data:image/jpg,', 'data:image/webp;', 'data:image/webp,', 'data:image/gif;', 'data:image/gif,', 'data:image/avif;', 'data:image/avif,'];
    const sanitizeSvgCss = ${sanitizeSvgCss.toString()};
    const isBadUrl = (val) => {
      const compact = [...String(val || '')].filter(ch => ch.charCodeAt(0) > 32).join('').toLowerCase();
      if (compact.startsWith('javascript:') || compact.startsWith('vbscript:')) return true;
      if (compact.startsWith('data:')) return !SAFE_DATA.some(p => compact.startsWith(p));
      return false;
    };
    const normalizeNonElements = (root) => {
      const owner = root.nodeType === 9 ? root : (root.ownerDocument || document);
      const w = owner.createTreeWalker(root, 128 | 64 | 8);
      const nodes = [];
      let n;
      while ((n = w.nextNode())) nodes.push(n);
      for (const node of nodes) {
        if (node.nodeType === 4) node.replaceWith(owner.createTextNode(node.data));
        else node.remove();
      }
    };
    const sanitize = (root, xmlSvg, counts) => {
      normalizeNonElements(root);
      const walk = (el, inForeign) => {
        for (const child of [...el.children]) {
          const tag = (child.localName || child.nodeName || '').toLowerCase();
          const ns = child.namespaceURI || '';
          if (BLOCKED_TAGS.has(tag)) { child.remove(); continue; }
          if (xmlSvg) {
            if (ns !== SVG_NS && !(inForeign && ns === HTML_NS)) { child.remove(); continue; }
          } else {
            if (ns && ns !== HTML_NS && ns !== SVG_NS) { child.remove(); continue; }
          }
          for (const attr of [...child.attributes]) {
            const n = attr.name.toLowerCase();
            const ln = (attr.localName || attr.name).toLowerCase();
            const base = ln.includes(':') ? ln.slice(ln.lastIndexOf(':') + 1) : ln;
            if (n.startsWith('on') || ln.startsWith('on') || base.startsWith('on') || base === 'srcdoc' || base === 'srcset' || base === 'data-plf' || base === 'data-plprobe') {
              child.removeAttributeNode(attr);
              continue;
            }
            if (base === 'style') {
              const res = sanitizeSvgCss(attr.value, { allowKeyframes: false });
              if (res.css) attr.value = res.css;
              else {
                child.removeAttributeNode(attr);
                if (res.dropped) counts.strippedAttrs++;
              }
              continue;
            }
            if (URL_ATTRS.has(base) && isBadUrl(attr.value)) child.removeAttributeNode(attr);
          }
          if (tag === 'style') {
            const res = sanitizeSvgCss(child.textContent, { allowKeyframes: true });
            if (res.css) child.textContent = res.css;
            else {
              child.remove();
              if (res.dropped) counts.strippedStyles++;
            }
            continue;
          }
          walk(child, inForeign || (ns === SVG_NS && tag === 'foreignobject'));
        }
      };
      walk(root, false);
    };
    const parseSafe = (text, counts) => {
      const xml = new DOMParser().parseFromString(text, 'image/svg+xml');
      if (xml.documentElement && xml.documentElement.localName === 'svg' && xml.documentElement.namespaceURI === SVG_NS && !xml.querySelector('parsererror')) {
        sanitize(xml, true, counts);
        return [document.importNode(xml.documentElement, true)];
      }
      const doc = document.implementation.createHTMLDocument('');
      doc.body.innerHTML = text;
      sanitize(doc.body, false, counts);
      return [...doc.body.childNodes].map(n => document.importNode(n, true));
    };
    return [...document.querySelectorAll('[data-include]')].map((el, i) => {
      const ref = el.dataset.include, g = got[i];
      const counts = { strippedStyles: 0, strippedAttrs: 0 };
      if (!g) return { ref, ...counts };
      if (g.text !== undefined) el.replaceChildren(...parseSafe(g.text, counts));
      else el.textContent = 'MISSING ' + (g.shown || ref);
      return { ref, ...counts };
    });
  })(${JSON.stringify(got)})`, { isolated: true });
  for (const item of results) {
    if (item.strippedStyles || item.strippedAttrs) {
      const parts = [];
      if (item.strippedStyles) parts.push(item.strippedStyles + ' <style> block' + (item.strippedStyles === 1 ? '' : 's'));
      if (item.strippedAttrs) parts.push(item.strippedAttrs + ' style attribute' + (item.strippedAttrs === 1 ? '' : 's'));
      const msg = 'stripped unsafe CSS from data-include "' + item.ref + '" (' + parts.join(' and ') + ')';
      if (typeof onWarning === 'function') onWarning({ ref: item.ref, strippedStyles: item.strippedStyles, strippedAttrs: item.strippedAttrs, msg });
      else console.error('warn  inlineIncludes: ' + msg);
    }
  }
  return got.flatMap((g, i) => {
    if (g.text !== undefined) return [];
    const ref = results[i]?.ref ?? '';
    return [{ ref, remote: g.error === "remote", shown: g.shown || ref }];
  });
}

// deadline: a DevTools call fails after that many ms instead of waiting forever on a page that stalls Chrome. The tools
// that open a page someone wrote set one; page(method, params, ms) gives a long call its own. None by default.
export async function launch({ noSandbox = false, env = process.env, deadline = Infinity, allowedRoots = null } = {}) {
  const chrome = findChrome({ env });
  if (!chrome) throw new Error(NO_CHROME);
  const profile = mkdtempSync(join(tmpdir(), "page-layout-chrome-"));
  const args = ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars", "--font-render-hinting=none",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND",
    "--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--remote-debugging-pipe", "--user-data-dir=" + profile, ...(noSandbox ? ["--no-sandbox"] : []), "about:blank"];
  const group = process.platform !== "win32";
  const proc = spawn(chrome, args, { detached: group, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env: { ...process.env, ...fontSettings(profile, { env }) } });
  const killAll = () => { try { if (group) process.kill(-proc.pid, "SIGKILL"); else proc.kill("SIGKILL"); } catch {} };
  const removeProfile = () => { try { rmSync(profile, { recursive: true, force: true }); } catch {} };
  const onSignal = (sig) => { killAll(); removeProfile(); unhook(); process.kill(process.pid, sig); };
  const unhook = () => { process.off("exit", killAll); process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); };
  process.on("exit", killAll); process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal);
  let stderr = "", exited = null, id = 0, buf = "";
  const pending = new Map(), listeners = [];
  proc.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
  const failAll = (err) => { for (const p of pending.values()) p.rej(err); pending.clear(); };
  proc.on("exit", (code) => { exited = code ?? 1; failAll(startError(code)); });
  proc.on("error", (err) => { exited = 1; failAll(err); });
  proc.stdio[4].on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\0")) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(p.method + ": " + m.error.message)) : p.res(m.result); }
      else if (m.method) for (const l of [...listeners]) l(m);
    }
  });
  proc.stdio[3].on("error", () => {});
  function startError(code) {
    const sandbox = /sandbox/i.test(stderr) ? " Chrome's sandbox could not start here, which happens in some containers and when running as root; run the command again with --no-sandbox if you trust the page." : "";
    return new Error("Chrome stopped (exit " + code + ")." + sandbox + (stderr.trim() ? " Its last output: " + stderr.trim().split("\n").slice(-3).join(" | ") : ""));
  }
  const send = (method, params = {}, sessionId, ms = deadline) => new Promise((res, rej) => {
    if (exited !== null) return rej(startError(exited));
    const i = ++id;
    const t = Number.isFinite(ms) ? setTimeout(() => { pending.delete(i); rej(new Error(method + ": Chrome did not answer within " + ms / 1000 + " s; a script on the page may be stuck, or the page is too big to render")); }, ms) : null;
    pending.set(i, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); }, method });
    proc.stdio[3].write(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
  });
  const close = async () => {
    await Promise.race([send("Browser.close").catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    killAll(); unhook(); removeProfile();
  };
  let chromeMajor = null;
  try {
    const ver = await Promise.race([send("Browser.getVersion", {}, undefined, Infinity), new Promise((_, rej) => setTimeout(() => rej(new Error("Chrome did not answer within 20 s." + (stderr.trim() ? " Its last output: " + stderr.trim().split("\n").slice(-3).join(" | ") : ""))), 20000))]);
    const vm = String(ver?.product || "").match(/\/(\d+)\./);
    if (vm) chromeMajor = Number(vm[1]);
  } catch (err) { await close(); throw err; }
  const { targetId } = await send("Target.createTarget", { url: "about:blank" }, undefined, Infinity);
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }, undefined, Infinity);
  const page = (method, params, ms) => send(method, params, sessionId, ms);
  const blocked = [];
  const normRoots = Array.isArray(allowedRoots) ? allowedRoots.map((r) => { try { return realpathSync(r); } catch { return r; } }) : null;
  const isAllowedFile = (rawUrl) => {
    if (!normRoots) return true;
    try {
      const p = fileURLToPath(rawUrl);
      const real = existsSync(p) ? realpathSync(p) : p;
      return normRoots.some((root) => real === root || real.startsWith(root + sep));
    } catch { return false; }
  };
  listeners.push((m) => {
    if (m.method !== "Fetch.requestPaused" || m.sessionId !== sessionId) return;
    const raw = m.params.request.url;
    if (/^file:/i.test(raw) && isAllowedFile(raw)) {
      page("Fetch.continueRequest", { requestId: m.params.requestId }).catch(() => {});
      return;
    }
    const url = safeUrl(raw);
    if (!blocked.includes(url)) blocked.push(url);
    page("Fetch.failRequest", { requestId: m.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
  });
  await page("Fetch.enable", { patterns: normRoots ? [{ urlPattern: "http*" }, { urlPattern: "file:*" }] : [{ urlPattern: "http*" }] }, Infinity);
  // The text of the page's own style sheets (not its frames'), read through DevTools: with no file-to-file access a page cannot read the
  // rules of a sheet it links, and the tools need its @page rules.
  const sheets = new Map();
  listeners.push((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === "CSS.styleSheetAdded") sheets.set(m.params.header.styleSheetId, m.params.header);
    else if (m.method === "CSS.styleSheetRemoved") sheets.delete(m.params.styleSheetId);
  });
  const styleSheets = async () => {
    await page("DOM.enable"); await page("CSS.enable");
    return Promise.all([...sheets.values()].filter((h) => h.origin === "regular" && !h.disabled && h.frameId === targetId).map(async (h) => (await page("CSS.getStyleSheetText", { styleSheetId: h.styleSheetId })).text));
  };
  const once = (method, ms = 30000) => new Promise((res, rej) => {
    const l = (m) => { if (m.method === method && m.sessionId === sessionId) { clearTimeout(t); listeners.splice(listeners.indexOf(l), 1); res(m.params); } };
    const t = setTimeout(() => { listeners.splice(listeners.indexOf(l), 1); rej(new Error("timeout waiting for " + method)); }, ms);
    listeners.push(l);
  });
  // isolated: run in a world of the tools' own, sharing the page's DOM but none of its scripts' globals, so a page
  // script cannot watch or change what the expression does.
  let isolatedCtx = null;
  const evaluate = async (expression, { isolated = false } = {}) => {
    let contextId;
    if (isolated) {
      if (!isolatedCtx) isolatedCtx = (await page("Page.createIsolatedWorld", { frameId: targetId, worldName: "page-layout" })).executionContextId;
      contextId = isolatedCtx;
    }
    const r = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) });
    if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  await page("Page.enable", {}, Infinity); await page("Runtime.enable", {}, Infinity);
  const goto = async (url) => { isolatedCtx = null; const loaded = once("Page.loadEventFired", 60000); await page("Page.navigate", { url }); await loaded; };
  return { page, evaluate, goto, close, blocked, styleSheets, chromeMajor };
}

