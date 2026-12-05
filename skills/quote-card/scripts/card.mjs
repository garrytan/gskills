#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderedHtml, screenshot } from "../../../lib/browser.mjs";

const SIZES = { wide: [1200, 675], square: [1080, 1080] };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const LIMITS = { quote: 420, lead: 160, attribution: 120, source: 160 };

export function validate(spec) {
  if (!spec || typeof spec !== "object") return ["the card spec must be a JSON object"];
  const problems = [];
  for (const k of ["quote", "attribution", "lead", "source", "url"]) if (spec[k] !== undefined && typeof spec[k] !== "string") problems.push(k + " must be text");
  if (problems.length) return problems;
  if (!spec.quote || !spec.quote.trim()) problems.push("quote is required");
  if (!spec.attribution || !spec.attribution.trim()) problems.push("attribution is required: who said or wrote it");
  for (const [k, max] of Object.entries(LIMITS)) if ((spec[k] || "").length > max) problems.push(k + " is longer than " + max + " characters; shorten it (mark cuts in a quote with …)");
  if (spec.size !== undefined && !Object.hasOwn(SIZES, spec.size)) problems.push("size is wide or square");
  if (spec.url && !/^https?:\/\//.test(spec.url)) problems.push("url must start with http:// or https://");
  if (spec.highlight !== undefined && !Array.isArray(spec.highlight)) problems.push("highlight must be a list of exact pieces of the quote");
  for (const h of Array.isArray(spec.highlight) ? spec.highlight : []) {
    if (typeof h !== "string" || !h.trim()) problems.push("highlight pieces must be non-empty text");
    else if (!(spec.quote || "").includes(h)) problems.push("highlight is not in the quote: " + h);
  }
  return problems;
}

export function marked(quote, highlights = []) {
  const spans = [];
  for (const h of highlights) { if (!h) continue; let i = quote.indexOf(h); while (i >= 0) { spans.push([i, i + h.length]); i = quote.indexOf(h, i + h.length); } }
  spans.sort((a, b) => a[0] - b[0]);
  let out = "", at = 0;
  for (const [s, e] of spans) { if (s < at) continue; out += esc(quote.slice(at, s)) + '<span class="hl">' + esc(quote.slice(s, e)) + "</span>"; at = e; }
  return out + esc(quote.slice(at));
}

export function fontSize(quote, size = "wide") {
  const [w, h] = SIZES[size];
  const area = (w - 160) * (h - 260);
  return Math.max(22, Math.min(56, Math.floor(Math.sqrt(area / (quote.length * 0.55 * 1.45)))));
}

export function cardHtml(spec) {
  const size = spec.size || "wide";
  const [w, h] = SIZES[size];
  const fs = fontSize(spec.quote, size);
  let host = "";
  try { host = spec.url ? new URL(spec.url).hostname.replace(/^www\./, "") : ""; } catch { host = ""; }
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:${w}px;height:${h}px;background:#f7f3ea}
.card{box-sizing:border-box;width:${w}px;height:${h}px;padding:64px 80px;display:flex;flex-direction:column;justify-content:center;font-family:Georgia,"Times New Roman",serif;color:#1f1d1a}
.lead{font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;font-size:22px;color:#6b6358;margin-bottom:20px}
.quote{font-size:${fs}px;line-height:1.38}
.quote::before{content:"\\201C"}.quote::after{content:"\\201D"}
.hl{background:#ffe48f;font-weight:600;padding:2px 2px;-webkit-box-decoration-break:clone;box-decoration-break:clone;border-radius:2px}
.by{margin-top:28px;font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;font-size:22px;color:#3b362f}
.src{font-size:18px;color:#7a7266;margin-top:6px}
.card{overflow:hidden;overflow-wrap:anywhere}
</style></head><body><div class="card" id="card">${spec.lead ? '<div class="lead">' + esc(spec.lead) + "</div>" : ""}<div class="quote">${marked(spec.quote, spec.highlight)}</div><div class="by">— ${esc(spec.attribution)}</div>${spec.source || host ? '<div class="src">' + esc([spec.source, host].filter(Boolean).join(" · ")) + "</div>" : ""}</div><script>var c=document.getElementById("card");document.documentElement.setAttribute("data-fit",c.scrollHeight>c.clientHeight+1||c.scrollWidth>c.clientWidth+1?"overflow":"ok");</script></body></html>`;
}

export async function render(spec, outPng, { shoot = screenshot, measure = renderedHtml } = {}) {
  const problems = validate(spec);
  if (problems.length) return { ok: false, problems };
  const html = outPng.replace(/\.png$/i, "") + ".html";
  if (existsSync(html) && !readFileSync(html, "utf8").includes('<div class="card" id="card">')) return { ok: false, error: html + " already exists and is not a card page this skill wrote; pick another output name" };
  const stem = join(dirname(outPng), "." + basename(outPng, ".png") + "-" + process.pid + "-" + Date.now());
  const stagedHtml = stem + ".html";
  const tmp = stem + ".png";
  const oldPng = stem + ".old.png";
  let png = tmp;
  try {
    writeFileSync(stagedHtml, cardHtml(spec));
    const [width, height] = SIZES[spec.size || "wide"];
    const fit = await measure(stagedHtml, { width, height });
    if (!fit.ok) return { ok: false, error: fit.error };
    if (!/data-fit="ok"/.test(fit.html)) return { ok: false, error: "the text does not fit on the card; shorten the quote or the lead, or use the square size" };
    const r = await shoot(stagedHtml, tmp, { width, height });
    png = r.path || tmp;
    if (!r.ok || !existsSync(png) || statSync(png).size === 0) return { ok: false, error: r.ok ? "the browser finished but wrote no image" : r.error };
    const hadPng = existsSync(outPng);
    if (hadPng) renameSync(outPng, oldPng);
    try {
      renameSync(png, outPng);
      renameSync(stagedHtml, html);
    } catch (e) {
      rmSync(outPng, { force: true });
      if (hadPng) renameSync(oldPng, outPng);
      return { ok: false, error: "could not replace the saved card, so the earlier one is kept: " + e.message };
    }
    return { ok: true, png: outPng, html };
  } finally {
    for (const f of [stagedHtml, png, tmp, oldPng]) rmSync(f, { force: true });
  }
}

async function main() {
  const [specPath, outPng] = process.argv.slice(2);
  if (!specPath || !outPng) { console.error("usage: card.mjs <card.json> <out.png>"); process.exit(2); }
  const r = await render(JSON.parse(readFileSync(specPath, "utf8")), outPng);
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
