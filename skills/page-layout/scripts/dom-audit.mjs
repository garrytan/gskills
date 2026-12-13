#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { auditSources } from "../../../lib/css-audit.mjs";
import { EXIT_CODES, SkillError } from "../../../lib/skill-cli.mjs";
import { findChrome, launch, NO_CHROME } from "./cdp.mjs";
import { cssCheck } from "../../../lib/css-check.mjs";

function measure(checkOverflow) {
  const root = checkOverflow ? document.scrollingElement : null;
  const fonts = [];
  for (const el of document.querySelectorAll("p,li,label,button,input,textarea,select")) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility !== "visible") continue;
    fonts.push({ tag: el.localName, px: parseFloat(getComputedStyle(el).fontSize) });
    if (fonts.length === 30) break;
  }
  const active = document.activeElement;
  const focus = active && active !== document.body && active !== document.documentElement
    ? { tag: active.localName, outline: getComputedStyle(active).outline, shadow: getComputedStyle(active).boxShadow } : null;
  const overflow = root?.clientWidth ? {
    scroll_width: root.scrollWidth, client_width: root.clientWidth,
    clipped: [document.documentElement, document.body].some(el => ["hidden", "clip"].includes(getComputedStyle(el).overflowX)),
  } : {};
  const incomplete = [...document.fonts].some(font => font.status === "error")
    || [...document.querySelectorAll('link[rel~="stylesheet"]:not([disabled])')].some(el => !el.sheet)
    || [...document.images].some(el => !el.complete || !el.naturalWidth);
  return { url: location.href, ready: document.readyState, viewport: innerWidth, ...overflow, fonts, focus, incomplete };
}

async function render(path, flags, result) {
  if (!findChrome()) throw new SkillError("GSKILLS_DOM_BROWSER_MISSING", NO_CHROME, {
    skill: "page-layout", exitCode: EXIT_CODES.UNAVAILABLE, fix: "Install Chrome or omit --render for static checks.",
  });
  const file = realpathSync(path);
  const browser = await launch({ noSandbox: flags["no-sandbox"], allowedRoots: [dirname(file)], deadline: 10000 });
  try {
    const url = pathToFileURL(file).href;
    const enabled = id => result.render_checks.some(c => c.rule_id === id);
    await browser.page("Emulation.setDeviceMetricsOverride", { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
    await browser.page("Emulation.setScriptExecutionDisabled", { value: true });
    await browser.goto(url);
    await browser.evaluate("document.fonts.ready.then(() => true)", { isolated: true });
    if (enabled("render/focus-indicator")) {
      for (const type of ["keyDown", "keyUp"]) await browser.page("Input.dispatchKeyEvent", { type, key: "Tab", windowsVirtualKeyCode: 9 });
    }
    const checkOverflow = enabled("render/overflow-375");
    const { url: actual, ready, ...data } = await browser.evaluate(`(${measure})(${checkOverflow})`, { isolated: true });
    if (actual !== url || ready !== "complete" || data.viewport !== 375 || data.incomplete || browser.blocked.length) {
      throw new SkillError("GSKILLS_DOM_INCOMPLETE", "The page or its resources did not load completely.", {
        skill: "page-layout", exitCode: EXIT_CODES.UNAVAILABLE, fix: "Use a self-contained local HTML file without redirects or external assets.",
      });
    }
    const measurements = [];
    data.chrome_major = browser.chromeMajor;
    data.scripts = false;
    const lines = [`Chrome ${browser.chromeMajor}, 375 × 812 CSS px, scripts off. Only this viewport was sampled.`];
    if (checkOverflow && !data.client_width) {
      lines.push("render/overflow-375: needs_render (no measurable scroll root)");
    } else if (checkOverflow) {
      const status = data.scroll_width > data.client_width ? "fail" : data.clipped ? "needs_render" : "pass";
      measurements.push({ rule_id: "render/overflow-375", status, evidence: { scroll: data.scroll_width, client: data.client_width } });
      lines.push(`render/overflow-375: ${status} (scroll ${data.scroll_width}px, client ${data.client_width}px)`);
      if (data.clipped) lines.push("Horizontal clipping enabled. Inspect hidden content manually.");
    }
    if (enabled("render/computed-font-size")) {
      const min = result.effective_config.minFontPx;
      const small = data.fonts.filter(f => f.px < min);
      if (small.length) measurements.push({ rule_id: "render/computed-font-size", status: "fail", evidence: small });
      lines.push(`Font sample: ${data.fonts.map(f => `${f.tag} ${f.px}px`).join(", ") || "none"}${small.length ? `; fail: below ${min}px` : ""}`);
    } else delete data.fonts;
    if (enabled("render/focus-indicator")) {
      const f = data.focus;
      lines.push(`First Tab: ${f ? `${f.tag}, outline ${f.outline}, shadow ${f.shadow}` : "no control focused"}. Check visibility manually.`);
    } else delete data.focus;
    return { measurements, data, text: lines.join("\n") };
  } finally {
    await browser.close();
  }
}

const code = await cssCheck("page-layout", "dom-audit.mjs", auditSources, render);
await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write("", resolve))));
process.exit(code);
