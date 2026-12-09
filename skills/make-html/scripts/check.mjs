#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const lineOf = (html, index) => html.slice(0, index).split("\n").length;
const NO_LOAD = new Set(["canonical", "alternate", "author", "license", "help", "me", "next", "prev", "search", "bookmark", "tag", "nofollow", "noopener", "noreferrer", "external"]);
const shown = (url) => String(url).replace(/\/\/[^\/@\s]*@/, "//[login removed]@").replace(/[?#][\s\S]*$/, "");

export function checkHtml(html) {
  const errors = [];
  const warnings = [];
  const add = (list, re, msg) => { for (const m of html.matchAll(re)) list.push({ line: lineOf(html, m.index), message: msg(m) }); };
  add(errors, /<link\b[^>]*\brel\s*=\s*["']?[^"'>]*\bstylesheet[^>]*>/gi, () => "external stylesheet; inline the CSS in one <style> block");
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = (m[0].match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i) || []).slice(1).find((v) => v !== undefined) || "";
    const tokens = rel.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.includes("stylesheet") || (tokens.length && tokens.every((t) => NO_LOAD.has(t)))) continue;
    const href = m[0].match(/\bhref\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/i);
    if (href) errors.push({ line: lineOf(html, m.index), message: "linked file " + shown(href[1]) + " in a <link>; embed it as a data: URI or remove it" });
  }
  add(errors, /<script\b[^>]*\b(?:src|(?:xlink:)?href)\s*=\s*["']?\s*([^"'\s>]+)/gi, (m) => "external script " + shown(m[1]) + "; documents need no JavaScript, and essential script must be inline");
  add(errors, /<(?:img|source|video|audio|track|embed|input)\b[^>]*\bsrc\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "linked media " + shown(m[1]) + "; embed it as a data: URI");
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\bhttp-equiv\s*=\s*["']?refresh["']?/i.test(m[0])) continue;
    const c = m[0].match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const val = c ? (c[1] ?? c[2] ?? c[3] ?? "") : "";
    const url = val.match(/\burl\s*=\s*([^"'\s;>]+)/i);
    if (url) errors.push({ line: lineOf(html, m.index), message: "meta refresh redirects to " + shown(url[1]) + "; remove automatic external navigation" });
  }
  add(errors, /<(?:img|source|video|iframe)\b[^>]*\bdata-src\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "lazy-loaded media data-src " + shown(m[1]) + "; embed it as a data: URI");
  add(errors, /<base\b[^>]*\bhref\s*=\s*["']?\s*([^"'\s>]+)/gi, (m) => "<base href=" + shown(m[1]) + "> changes relative URLs to external targets; remove it");
  add(errors, /<(?:body|table|td|th|tr)\b[^>]*\bbackground\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "legacy background attribute " + shown(m[1]) + " loads an external image; embed it as a data: URI");
  for (const m of html.matchAll(/<script\b(?![^>]*\btype\s*=\s*["']?(?:application\/json|application\/ld\+json|importmap))[^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = m[1];
    const base = m.index + m[0].indexOf(body);
    for (const net of body.matchAll(/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(|navigator\.sendBeacon\s*\(|\bimport\s*\(\s*["'`]https?:/g)) {
      errors.push({ line: lineOf(html, base + net.index), message: "inline script makes an external network request (" + net[0].trim() + "); self-contained HTML pages must stay offline" });
    }
  }
  for (const m of html.matchAll(/<(?:img|source)\b[^>]*\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const value = (m[1] ?? m[2] ?? m[3]).replace(/data:[^\s,]*,[^\s,]*/gi, "data:");
    for (const url of value.split(",").map((c) => c.trim().split(/\s+/)[0]).filter((u) => u && u !== "data:")) errors.push({ line: lineOf(html, m.index), message: "linked media in srcset " + shown(url) + "; embed it as a data: URI" });
  }
  add(errors, /<(?:video)\b[^>]*\bposter\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "linked poster image " + shown(m[1]) + "; embed it as a data: URI");
  add(errors, /<object\b[^>]*\bdata\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "linked object " + shown(m[1]) + "; embed it or remove it");
  add(errors, /<(?:image|use|feImage)\b[^>]*\b(?:xlink:)?href\s*=\s*["']?\s*(?!data:|#)([^"'\s>]+)/gi, (m) => "linked image " + shown(m[1]) + " in SVG; embed it as a data: URI");
  add(errors, /<iframe\b/gi, () => "iframe pulls in another page; remove it or link to the page");
  const cssChunks = [];
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) cssChunks.push({ text: m[1], offset: m.index + m[0].indexOf(m[1]) });
  for (const m of html.matchAll(/\s(?:style|fill|stroke|filter|mask|clip-path|marker-start|marker-mid|marker-end)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const val = m[1] ?? m[2] ?? m[3] ?? "";
    cssChunks.push({ text: val, offset: m.index + m[0].indexOf(val) });
  }
  for (const chunk of cssChunks) {
    for (const m of chunk.text.matchAll(/@import\b/gi)) errors.push({ line: lineOf(html, chunk.offset + m.index), message: "CSS @import loads another file" });
    for (const m of chunk.text.matchAll(/(?<![\w-])url\(\s*["']?(?!data:|#)([^)"']+)/gi)) errors.push({ line: lineOf(html, chunk.offset + m.index), message: "CSS url(" + shown(m[1]) + ") loads an external file (fonts and backgrounds must be system fonts or data: URIs)" });
  }
  if (!/<meta\b[^>]*charset/i.test(html)) errors.push({ line: 1, message: "no <meta charset>; add <meta charset=\"utf-8\">" });
  if (!/<meta\b[^>]*name=["']?viewport/i.test(html)) errors.push({ line: 1, message: "no viewport meta tag; phones will show it zoomed out" });
  if (!/<title>[^<]+<\/title>/i.test(html)) errors.push({ line: 1, message: "no <title>" });
  if (!/@media\s+print/i.test(html)) warnings.push({ line: 1, message: "no @media print block; printing will include screen styling" });
  const allCss = cssChunks.map((c) => c.text).join("\n");
  if (/<table\b/i.test(html) && !/(?:^|[,}\s])table(?:\.[-\w]+)?\s*(?:,[^{]*)?\{[^}]*\bwidth\s*:\s*100%/im.test(allCss)) warnings.push({ line: 1, message: "tables without width:100% can overflow the page" });
  if (/<img\b/i.test(html) && !/(?:^|[,}\s])img(?:\.[-\w]+)?\s*(?:,[^{]*)?\{[^}]*\bmax-width\s*:\s*100%/im.test(allCss)) warnings.push({ line: 1, message: "images without max-width:100% can overflow on phones" });
  add(warnings, /body\s*\{[^}]*text-align\s*:\s*center/gi, () => "centred body text is hard to read; left-align running text");
  add(warnings, /<h[1-3][^>]*>[^<]*\p{Extended_Pictographic}/giu, () => "emoji in a heading reads as decoration, not structure");
  const visible = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (s) => s.replace(/[^\n]/g, " "))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (s) => s.replace(/[^\n]/g, " "))
    .replace(/<[^>]+>/g, (s) => s.replace(/[^\n]/g, " "));
  for (const m of visible.matchAll(/lorem ipsum/gi)) warnings.push({ line: lineOf(html, m.index), message: "placeholder left in the page: " + m[0] });
  for (const m of visible.matchAll(/\{\{\s*\w+\s*\}\}|\b(?:TODO|TBD)\b/g)) warnings.push({ line: lineOf(html, m.index), message: "placeholder left in the page: " + m[0] });
  const families = new Set([...html.matchAll(/font-family\s*:\s*([^;}{]+)/gi)].map((m) => m[1].split(",")[0].trim().replace(/["']/g, "").toLowerCase()).filter((f) => !/monospace|menlo|consolas|courier|ui-monospace/.test(f)));
  if (families.size > 2) warnings.push({ line: 1, message: "more than two text typefaces (" + [...families].join(", ") + "); pick one, plus monospace for code" });
  const styleTags = [...html.matchAll(/<style\b[^>]*>/gi)];
  if (styleTags.length > 1) warnings.push({ line: lineOf(html, styleTags[1].index), message: styleTags.length + " <style> blocks; keep CSS in one <style> block in <head>" });
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*)/i);
  if (bodyMatch && /<style\b/i.test(bodyMatch[1])) warnings.push({ line: lineOf(html, bodyMatch.index + bodyMatch[1].search(/<style\b/i)), message: "<style> block inside <body>; keep CSS in one <style> block in <head>" });
  const inline = (html.match(/\sstyle=["']/gi) || []).length;
  if (inline > 20) warnings.push({ line: 1, message: inline + " inline style attributes; move repeated styling into the <style> block" });
  return { errors, warnings };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].startsWith("--")) { console.error("usage: check.mjs <file.html>"); process.exit(2); }
  const file = args[0];
  try {
    if (!existsSync(file) || !statSync(file).isFile()) {
      console.log(JSON.stringify({ file, errors: [{ line: 0, message: "input file not found or not a regular file: " + file }], warnings: [] }, null, 2));
      process.exit(2);
    }
    const r = checkHtml(readFileSync(file, "utf8"));
    console.log(JSON.stringify({ file, ...r }, null, 2));
    process.exit(r.errors.length ? 3 : 0);
  } catch (e) {
    console.log(JSON.stringify({ file, errors: [{ line: 0, message: e.message }], warnings: [] }, null, 2));
    process.exit(2);
  }
}
