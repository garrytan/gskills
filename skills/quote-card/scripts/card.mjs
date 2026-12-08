#!/usr/bin/env node
import { createHash } from "node:crypto";
import { constants as fsConstants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderedHtml, screenshot } from "../../../lib/browser.mjs";

const SIZES = { wide: [1200, 675], square: [1080, 1080] };
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const CARD_MARKER = "<!-- gskills:quote-card -->";
const PNG_DIGEST_RE = /<!--\s*gskills:quote-card\s+png-sha256=([0-9a-f]{64})\s*-->/i;
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

const LIMITS = { quote: 420, lead: 160, attribution: 120, source: 160 };

function isOurCardHtml(content) {
  return content.includes(CARD_MARKER) || PNG_DIGEST_RE.test(content) || (content.includes('<div class="card" id="card">') && content.includes('data-fit'));
}

function pngMatchesCompanionHtml(outPng, htmlContent) {
  const m = htmlContent.match(PNG_DIGEST_RE);
  if (!m) return false;
  return sha256File(outPng) === m[1].toLowerCase();
}

function commitNoClobber(src, dst) {
  try {
    linkSync(src, dst);
  } catch (e) {
    if (e?.code === "EEXIST") throw e;
    if (["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK"].includes(e?.code)) {
      copyFileSync(src, dst, fsConstants.COPYFILE_EXCL);
      return;
    }
    throw e;
  }
}

export function validate(spec) {
  if (!spec || typeof spec !== "object") return ["the card spec must be a JSON object"];
  const problems = [];
  for (const k of ["quote", "attribution", "lead", "source", "url", "kind"]) if (spec[k] !== undefined && typeof spec[k] !== "string") problems.push(k + " must be text");
  if (problems.length) return problems;
  if (!spec.quote || !spec.quote.trim()) problems.push("quote is required");
  if (!spec.attribution || !spec.attribution.trim()) problems.push("attribution is required: who said or wrote it");
  for (const [k, max] of Object.entries(LIMITS)) if ((spec[k] || "").length > max) problems.push(k + " is longer than " + max + " characters; shorten it (mark cuts in a quote with …)");
  if (spec.kind !== undefined && spec.kind !== "quote" && spec.kind !== "lyrics") problems.push("kind must be quote or lyrics");
  if (spec.kind === "lyrics" && spec.quote) {
    const words = spec.quote.trim().split(/\s+/).filter(Boolean).length;
    if (spec.quote.length > 60 || words > 10) problems.push("lyrics fragment must be at most 10 words and 60 characters");
  }
  if (spec.size !== undefined && !Object.hasOwn(SIZES, spec.size)) problems.push("size is wide or square");
  if (spec.url) {
    if (!/^https?:\/\//.test(spec.url)) {
      problems.push("url must start with http:// or https://");
    } else {
      try {
        const u = new URL(spec.url);
        if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) problems.push("url is not a valid address");
      } catch {
        problems.push("url is not a valid address");
      }
    }
  }
  if (spec.highlight !== undefined && !Array.isArray(spec.highlight)) problems.push("highlight must be a list of exact pieces of the quote");
  for (const h of Array.isArray(spec.highlight) ? spec.highlight : []) {
    if (typeof h !== "string" || !h.trim()) problems.push("highlight pieces must be non-empty text");
    else if (!(spec.quote || "").includes(h)) problems.push("highlight is not in the quote: " + h);
  }
  return problems;
}

export function marked(quote, highlights = []) {
  const spans = [];
  for (const h of highlights) {
    if (!h) continue;
    let i = quote.indexOf(h);
    while (i >= 0) {
      spans.push([i, i + h.length]);
      i = quote.indexOf(h, i + h.length);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const [s, e] of spans) {
    if (!merged.length || s > merged[merged.length - 1][1]) merged.push([s, e]);
    else if (e > merged[merged.length - 1][1]) merged[merged.length - 1][1] = e;
  }
  let out = "", at = 0;
  for (const [s, e] of merged) {
    out += esc(quote.slice(at, s)) + '<span class="hl">' + esc(quote.slice(s, e)) + "</span>";
    at = e;
  }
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
  return `<!doctype html><html><head><meta charset="utf-8">${CARD_MARKER}<style>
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

export async function render(spec, outPng, { shoot = screenshot, measure = renderedHtml, noSandbox = false, overwrite = false } = {}) {
  if (typeof outPng !== "string" || !/\.png$/i.test(outPng)) {
    return { ok: false, error: "output path must end with .png" };
  }
  const problems = validate(spec);
  if (problems.length) return { ok: false, problems };
  const html = outPng.replace(/\.png$/i, "") + ".html";
  const htmlExistsAtStart = existsSync(html);
  const htmlContent = htmlExistsAtStart ? readFileSync(html, "utf8") : "";
  const htmlOwned = htmlExistsAtStart && isOurCardHtml(htmlContent);
  if (htmlExistsAtStart && !htmlOwned) {
    return { ok: false, error: html + " already exists and is not a card page this skill wrote; pick another output name" };
  }
  const pngExistsAtStart = existsSync(outPng);
  let startPngDigest = null;
  let startHtmlDigest = htmlExistsAtStart ? sha256File(html) : null;
  if (pngExistsAtStart) {
    const st = lstatSync(outPng);
    if (!st.isFile()) return { ok: false, error: outPng + " exists and is not a regular file; pick another output name" };
    startPngDigest = sha256File(outPng);
    if (!overwrite) {
      if (!htmlOwned) {
        return { ok: false, error: outPng + " already exists without a companion card page from this skill; pick another output name or pass --overwrite" };
      }
      if (!pngMatchesCompanionHtml(outPng, htmlContent)) {
        return { ok: false, error: outPng + " bytes do not match a verified quote-card PNG digest in " + html + "; pick another output name or pass --overwrite" };
      }
    }
  }
  mkdirSync(dirname(resolve(outPng)), { recursive: true });
  const stem = join(dirname(outPng), "." + basename(outPng, ".png") + "-" + process.pid + "-" + Date.now());
  const stagedHtml = stem + ".html";
  const tmp = stem + ".png";
  const oldPng = stem + ".old.png";
  const oldHtml = stem + ".old.html";
  let png = tmp;
  let preserveOldPng = false;
  let preserveOldHtml = false;
  try {
    writeFileSync(stagedHtml, cardHtml(spec));
    const [width, height] = SIZES[spec.size || "wide"];
    const measureOpts = noSandbox ? { noSandbox: true } : {};
    const fit = await measure(stagedHtml, measureOpts);
    if (!fit.ok) return { ok: false, error: fit.error };
    if (!/<html\b[^>]*\bdata-fit="ok"/i.test(fit.html)) return { ok: false, error: "the text does not fit on the card; shorten the quote or the lead, or use the square size" };
    const shootOpts = noSandbox ? { width, height, noSandbox: true } : { width, height };
    const r = await shoot(stagedHtml, tmp, shootOpts);
    png = r.path || tmp;
    if (!r.ok || !existsSync(png) || statSync(png).size === 0) return { ok: false, error: r.ok ? "the browser finished but wrote no image" : r.error };
    const pngDigest = sha256File(png);
    const stampedHtml = readFileSync(stagedHtml, "utf8").replace(CARD_MARKER, CARD_MARKER + "<!-- gskills:quote-card png-sha256=" + pngDigest + " -->");
    writeFileSync(stagedHtml, stampedHtml);

    if (!overwrite) {
      if (htmlExistsAtStart) {
        if (!existsSync(html) || !lstatSync(html).isFile() || sha256File(html) !== startHtmlDigest) {
          return { ok: false, error: html + " changed while rendering; refusing to overwrite without --overwrite" };
        }
      }
      if (pngExistsAtStart) {
        if (!existsSync(outPng) || !lstatSync(outPng).isFile() || sha256File(outPng) !== startPngDigest) {
          return { ok: false, error: outPng + " changed while rendering; refusing to overwrite without --overwrite" };
        }
      }
    }

    if (!pngExistsAtStart && !overwrite) {
      let linkedPng = false;
      try {
        commitNoClobber(png, outPng);
        linkedPng = true;
        if (!htmlExistsAtStart) {
          commitNoClobber(stagedHtml, html);
        } else {
          renameSync(html, oldHtml);
          if (sha256File(oldHtml) !== startHtmlDigest) {
            try { commitNoClobber(oldHtml, html); } catch { preserveOldHtml = true; }
            rmSync(outPng, { force: true });
            return { ok: false, error: html + " changed while rendering; refusing to overwrite without --overwrite" };
          }
          renameSync(stagedHtml, html);
        }
      } catch (e) {
        if (linkedPng) rmSync(outPng, { force: true });
        if (existsSync(oldHtml) && !existsSync(html)) {
          try { renameSync(oldHtml, html); } catch { preserveOldHtml = true; }
        }
        if (e?.code === "EEXIST") {
          return { ok: false, error: "destination file appeared while rendering; refusing to clobber without --overwrite" };
        }
        return { ok: false, error: "could not save the rendered card: " + e.message };
      }
      return { ok: true, png: outPng, html };
    }

    if (pngExistsAtStart || overwrite) {
      const hadPng = existsSync(outPng);
      if (hadPng) {
        renameSync(outPng, oldPng);
        if (!overwrite && sha256File(oldPng) !== startPngDigest) {
          try { commitNoClobber(oldPng, outPng); } catch { preserveOldPng = true; }
          return { ok: false, error: outPng + " changed concurrently while rendering; refusing to overwrite without --overwrite" };
        }
      }
      const hadHtml = existsSync(html);
      if (hadHtml && !overwrite && htmlExistsAtStart) {
        renameSync(html, oldHtml);
        if (sha256File(oldHtml) !== startHtmlDigest) {
          try { commitNoClobber(oldHtml, html); } catch { preserveOldHtml = true; }
          if (hadPng) { try { commitNoClobber(oldPng, outPng); } catch { preserveOldPng = true; } }
          return { ok: false, error: html + " changed concurrently while rendering; refusing to overwrite without --overwrite" };
        }
      }
      try {
        renameSync(png, outPng);
        if (!htmlExistsAtStart && !overwrite) {
          commitNoClobber(stagedHtml, html);
        } else {
          renameSync(stagedHtml, html);
        }
      } catch (e) {
        rmSync(outPng, { force: true });
        if (hadPng && existsSync(oldPng)) { try { renameSync(oldPng, outPng); } catch { preserveOldPng = true; } }
        if (hadHtml && existsSync(oldHtml) && !existsSync(html)) { try { renameSync(oldHtml, html); } catch { preserveOldHtml = true; } }
        if (e?.code === "EEXIST") {
          return { ok: false, error: html + " appeared while rendering; refusing to clobber without --overwrite" };
        }
        return { ok: false, error: "could not replace the saved card, so the earlier one is kept: " + e.message };
      }
      return { ok: true, png: outPng, html };
    }
    return { ok: true, png: outPng, html };
  } finally {
    const cleanups = [stagedHtml, png, tmp];
    if (!preserveOldPng) cleanups.push(oldPng);
    if (!preserveOldHtml) cleanups.push(oldHtml);
    for (const f of cleanups) rmSync(f, { force: true });
  }
}

export function parseCliArgs(args) {
  const USAGE = "usage: card.mjs <card.json> <out.png> [--no-sandbox] [--overwrite]";
  const pos = [];
  let noSandbox = false;
  let overwrite = false;
  for (const a of args) {
    if (a === "--help" || a === "-h") return { help: true, usage: USAGE };
    if (a === "--no-sandbox") { noSandbox = true; continue; }
    if (a === "--overwrite") { overwrite = true; continue; }
    if (a.startsWith("--")) return { error: "unknown option: " + a + "\n" + USAGE };
    pos.push(a);
  }
  if (pos.length !== 2) return { error: USAGE };
  const opts = { specPath: pos[0], outPng: pos[1], noSandbox };
  if (overwrite) opts.overwrite = true;
  return { opts };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) { console.log(parsed.usage); process.exit(0); }
  if (parsed.error) { console.error(parsed.error); process.exit(2); }
  const { specPath, outPng, noSandbox, overwrite } = parsed.opts;
  let spec;
  try {
    spec = JSON.parse(readFileSync(specPath, "utf8"));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: "could not read spec JSON " + specPath + ": " + (e?.message || String(e)) }, null, 2));
    process.exit(1);
  }
  const r = await render(spec, outPng, { noSandbox, overwrite });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.log(JSON.stringify({ ok: false, error: e.message }, null, 2)); process.exit(1); });
}
