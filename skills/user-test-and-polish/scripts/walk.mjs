#!/usr/bin/env node
// Open every screen of a test copy on every screen shape: pictures from top to bottom, plus the checks a script can measure. Usage is in ../SKILL.md.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openBrowser, plainUrl, toUrl } from "../../../lib/page-drive.mjs";

const touch = (width, height) => ({ width, height, scale: 2, mobile: true }), mouse = (width, height) => ({ width, height, scale: 1, mobile: false });
// Sizes in points, as the browser sees them. What each stands for is in ../references/devices.md.
export const SHAPES = {
  phone: touch(393, 852), small: touch(320, 568), land: touch(852, 393), duoshut: touch(375, 740), duoopen: touch(744, 1040), duowide: touch(1040, 744),
  padsplit: touch(507, 1194), pad: touch(834, 1194), padland: touch(1194, 834), pad13: touch(1376, 1032), desk: mouse(1440, 900), wide: mouse(1920, 1080),
};

// A named shape, or a size for the edge of a layout: "758x1000" with touch, "1000x800-mouse" with a mouse.
export function shapeOf(name) {
  const size = /^(\d{3,4})x(\d{3,4})(-mouse)?$/.exec(name);
  if (!SHAPES[name] && !size) throw new Error("unknown shape " + name + "; use " + Object.keys(SHAPES).join(", ") + ", or a size such as 758x1000 or 1000x800-mouse");
  return SHAPES[name] || (size[3] ? mouse : touch)(+size[1], +size[2]);
}

// These three names are the same computer.
const sameHost = (h) => /^(localhost|\[::1\])$/i.test(h) ? "127.0.0.1" : h;

// The server a "never" entry names, so "https://app.example.com/login" and "app.example.com" both stop every page of it and
// of the servers under it. A bare name covers every port; a port such as ":8080" or a file or folder path is compared as text only.
const liveHost = (entry) => {
  if (/^(\.{1,2}|~)[/\\]/.test(entry)) return { text: pathToFileURL(path.resolve(entry.replace(/^~/, os.homedir()))).href };
  if (/^(file:|[/\\.~:])/i.test(entry)) return {};
  const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(entry);
  let u;
  try { u = new URL((whole ? "" : "http://") + entry); } catch { throw new Error('"never" has an entry that is not an address: ' + entry); }
  return { host: u.host, name: sameHost(u.hostname), port: whole || u.port ? u.port : null };
};

// Checks the addresses before anything opens. "never" has to be written down, even as an empty list, so the live address gets a thought.
export function readPlan({ start, never, allowOrigins = [], ...rest }) {
  if (typeof start !== "string" || !start) throw new Error('"start" is missing: the address or file of your test copy');
  if (!Array.isArray(never) || never.some((n) => typeof n !== "string" || !n)) throw new Error('"never" is missing: list the live addresses this must not touch, or [] if nothing is live yet');
  const url = new URL(toUrl(start));
  const live = never.map((n) => ({ n, ...liveHost(n) }));
  const safe = (address, what) => {
    const u = new URL(address);
    for (const { n, text = n, host, name, port } of live) if (address.toLowerCase().includes(text.toLowerCase()) || host && (sameHost(u.hostname) === name || u.hostname.endsWith("." + name)) && (port === null || u.port === port)) throw new Error(what + " is on the never list: " + n);
    return address;
  };
  safe(url.href, "start");
  for (const o of allowOrigins) safe(new URL(o).origin, "allowOrigins");
  const origins = [...new Set([...(url.protocol === "file:" ? [] : [url.origin]), ...allowOrigins.map((o) => new URL(o).origin)])];
  const to = (place) => {
    const next = new URL(place, url);
    if (next.protocol !== "file:" && !origins.includes(next.origin)) throw new Error(plainUrl(next.href) + " is not on the test copy; add its server to allowOrigins if you mean it");
    return safe(next.href, "screen " + place);
  };
  return { ...rest, start: url.href, origins, to };
}

// Runs inside the page. Returns what is measurably wrong with what is on it now.
const measure = () => {
  const out = [], seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && e.checkVisibility({ visibilityProperty: true }); };
  const name = (e) => String(e.getAttribute("aria-label") || (e.getAttribute("aria-labelledby") || "").split(/\s+/).map((i) => document.getElementById(i)?.innerText || "").join(" ").trim() || e.innerText || [...(e.labels || [])].map((l) => l.innerText).join(" ") || e.querySelector("img[alt]")?.alt || e.querySelector("svg title")?.textContent || e.title || e.alt || (/^(submit|button|reset)$/.test(e.type) ? e.value : "") || "").replace(/\s+/g, " ").trim().slice(0, 40);
  const page = document.documentElement, over = page.scrollWidth - page.clientWidth;
  if (over > 1) out.push("page wider than the screen by " + over);
  let small = 0, cut = 0;
  for (const e of document.querySelectorAll("a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=tab],[role=switch],[role=checkbox]")) {
    if (!seen(e)) continue;
    const r = e.getBoundingClientRect(), l = (e.closest("label") || e).getBoundingClientRect(), w = Math.max(r.width, l.width), h = Math.max(r.height, l.height);
    if (Math.min(w, h) < 32 && getComputedStyle(e).display !== "inline" && small++ < 6) out.push("small tap area " + Math.round(w) + "x" + Math.round(h) + ": " + name(e));
    if (!name(e)) out.push("no name for a screen reader: " + e.outerHTML.replace(/\s+/g, " ").slice(0, 80));
  }
  for (const e of document.querySelectorAll("b,strong,span,h1,h2,h3,h4,p,li,td,th,button,a")) if (seen(e) && e.clientWidth && getComputedStyle(e).overflowX !== "visible" && e.scrollWidth > e.clientWidth + 2 && name(e) && cut++ < 4) out.push("text cut off: " + name(e));
  for (const e of document.querySelectorAll("body *")) {
    if (e.children.length || !e.innerText?.trim() || !seen(e)) continue;
    const size = parseFloat(getComputedStyle(e).fontSize);
    if (size < 11) { out.push("text under 11px: " + size + " " + name(e)); break; }
  }
  for (const e of document.images) if (seen(e) && e.complete && !e.naturalWidth) out.push("broken picture: " + (e.alt || e.src.split("?")[0]).slice(0, 80));
  return out;
};

const LOWER = 5; // pictures below the first one, each almost a screen further down

export async function walk(config, out, { shapes = Object.keys(SHAPES), noSandbox = false } = {}) {
  const c = readPlan(config), rest = c.wait ?? 1000, notes = {}, ignore = c.ignore || [];
  for (const s of shapes) shapeOf(s);
  const screens = Object.entries(c.screens || {}).map(([name, place]) => { if (!/^[\w-]+$/.test(name)) throw new Error("screen names become file names, so use letters, digits and dashes: " + name); return [name, place, c.to(place)]; });
  fs.mkdirSync(out, { recursive: true });
  const browser = await openBrowser({ allowOrigins: c.origins, noSandbox });
  let pictures = 0;
  try {
    for (const shape of shapes) {
      const page = await browser.newPage({ size: shapeOf(shape), geo: c.geo }), faces = new Map();
      const note = (screen, text) => { if (!/^(STOPPED|STILL COVERING|SAME PICTURE)/.test(text) && ignore.some((i) => text.includes(i))) return; const list = notes[screen + ": " + text] ||= []; if (!list.includes(shape)) list.push(shape); };
      const collect = (screen) => { for (const [list, words] of [["errors", ""], ["blocked", "did not load, because its server is not in allowOrigins: "], ["statuses", "did not load: "]]) { for (const x of page[list]) note(screen, words + x); page[list].length = 0; } }; // emptied, so a fault that comes back on the next screen is noted there too
      const shoot = async (screen, file, compare = true) => {
        const at = path.join(out, shape + "-" + file + ".png");
        await page.screenshot(at);
        pictures++;
        const face = crypto.createHash("sha256").update(fs.readFileSync(at)).digest("hex");
        if (compare && faces.has(face)) note(screen, "SAME PICTURE AS " + faces.get(face) + "; is something covering it?");
        if (compare) faces.set(face, screen);
      };
      const scroll = (part) => page.evaluate(([pane, part]) => { const e = pane && document.querySelector(pane); if (e && e.scrollHeight > e.clientHeight + 4) e.scrollTop = e.clientHeight * part; else window.scrollTo({ top: innerHeight * part, behavior: "instant" }); }, [c.scroll || "", part]);
      const below = () => page.evaluate((pane) => { let e = pane && document.querySelector(pane); if (!e || e.scrollHeight <= e.clientHeight + 4) { e = document.scrollingElement; return e.scrollHeight - Math.max(e.clientHeight, innerHeight) - e.scrollTop; } return e.scrollHeight - e.clientHeight - e.scrollTop; }, c.scroll || "");
      const there = async (selector) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && e.checkVisibility({ visibilityProperty: true }); }, selector);
      const ready = async (screen) => { if (c.ready) await page.waitFor(c.ready).catch(() => note(screen, "never became ready: " + c.ready)); await page.wait(rest); };
      await page.goto(c.start);
      await ready("open");
      await shoot("open", "00-open", false); // the first screen is often opened again by name
      for (const selector of c.tap || []) {
        for (let k = 0; k < 15 && await there(selector); k++) { await page.tap(selector).catch(() => {}); await page.wait(Math.min(rest, 400)); }
        if (await there(selector)) note("open", "STILL COVERING THE SCREEN: " + selector);
      }
      collect("open");
      if (!screens.length) for (const x of await page.evaluate(measure)) note("open", x);
      for (const [i, [screen, place, url]] of screens.entries()) {
        const file = String(i + 1).padStart(2, "0") + "-" + screen;
        try {
          await page.goto(url);
          await ready(screen);
          await shoot(screen, file);
          for (const x of await page.evaluate(measure)) note(screen, x);
          for (let k = 1; k <= LOWER; k++) {
            await scroll(0.9 * k);
            await page.wait(Math.min(rest, 500));
            await shoot(screen, file + "-lower" + (k > 1 ? k : ""), false);
            const left = await below();
            if (left <= 4) break;
            if (k === LOWER) note(screen, "NOT PICTURED: the page goes on below the last picture");
          }
          await scroll(0);
        } catch (e) { note(screen, "STOPPED: " + e.message.split("\n")[0]); }
        collect(screen);
      }
      await page.close();
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(notes, null, 1) + "\n");
  return { pictures, notes };
}

async function main(argv) {
  const args = argv.filter((a) => a !== "--no-sandbox"), [config, out, only] = args;
  if (!config || !out || args.length > 3) throw new Error("usage: walk.mjs CONFIG.json OUT_DIR [shape,shape] [--no-sandbox]");
  const { pictures, notes } = await walk(JSON.parse(fs.readFileSync(config, "utf8")), out, { ...(only ? { shapes: only.split(",") } : {}), noSandbox: args.length < argv.length });
  for (const [text, shapes] of Object.entries(notes)) console.log(text + " | " + shapes.join(", "));
  console.log(pictures + " pictures in " + path.resolve(out) + ", " + Object.keys(notes).length + " notes. Now look at every picture.");
  if (Object.keys(notes).some((n) => n.includes(": STOPPED: "))) process.exitCode = 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
