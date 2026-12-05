#!/usr/bin/env node
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { renderedHtml } from "../../../lib/browser.mjs";

const PROBE = String.raw`<script>(() => {
  const out = [];
  const name = (el) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
  for (const el of document.body.querySelectorAll("*")) {
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || out.length >= 400) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const s = getComputedStyle(el);
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ").replace(/\s+/g, " ").trim();
    out.push({ el: name(el), text: own.slice(0, 40), x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
      font: s.fontWeight + " " + s.fontSize + "/" + s.lineHeight + " " + s.fontFamily, color: s.color, background: s.backgroundColor, padding: s.padding, margin: s.margin, border: s.borderWidth + " " + s.borderStyle + " " + s.borderColor, radius: s.borderRadius });
  }
  const tag = document.createElement("script");
  tag.type = "application/json";
  tag.id = "__pixel_match_boxes";
  tag.textContent = JSON.stringify({ viewport: [innerWidth, innerHeight], boxes: out }).replace(/</g, "\\u003c");
  document.body.appendChild(tag);
})();</script>`;

export function withProbe(html) {
  return /<\/body>/i.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/i, PROBE + "</body>") : html + PROBE;
}

export function readBoxes(dumped) {
  const m = String(dumped).match(/<script type="application\/json" id="__pixel_match_boxes">([\s\S]*?)<\/script>/);
  if (!m) throw new Error("the page did not report its boxes; does it run scripts, or does it fail to load?");
  return JSON.parse(m[1]);
}

export async function measure(page, { render = renderedHtml } = {}) {
  const file = resolve(page);
  const probe = join(dirname(file), ".pixel-match-" + randomBytes(4).toString("hex") + ".html");
  writeFileSync(probe, withProbe(readFileSync(file, "utf8")));
  try {
    const r = await render(probe);
    if (!r.ok) throw new Error(r.error);
    return readBoxes(r.html);
  } finally {
    rmSync(probe, { force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [page, ...extra] = process.argv.slice(2);
  if (!page || extra.length || /^[a-z][a-z0-9+.-]*:/i.test(page)) { console.error("usage: measure.mjs <your-page.html>   (a local HTML file)"); process.exit(2); }
  measure(page).then((r) => process.stdout.write(JSON.stringify(r, null, 2) + "\n"), (e) => { console.error(e.message); process.exit(1); });
}
