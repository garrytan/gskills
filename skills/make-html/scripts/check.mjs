#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const lineOf = (html, index) => html.slice(0, index).split("\n").length;
const NO_LOAD = new Set(["canonical", "alternate", "author", "license", "help", "me", "next", "prev", "search", "bookmark", "tag", "nofollow", "noopener", "noreferrer", "external"]);
const shown = (url) => url.replace(/\/\/[^\/@\s]*@/, "//[login removed]@");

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
  add(errors, /<script\b[^>]*\bsrc\s*=\s*["']?\s*([^"'\s>]+)/gi, (m) => "external script " + shown(m[1]) + "; documents need no JavaScript, and essential script must be inline");
  add(errors, /<(?:img|source|video|audio|track|embed|input)\b[^>]*\bsrc\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "linked media " + shown(m[1]) + "; embed it as a data: URI");
  for (const m of html.matchAll(/<(?:img|source)\b[^>]*\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const value = (m[1] ?? m[2] ?? m[3]).replace(/data:[^\s,]*,[^\s,]*/gi, "data:");
    for (const url of value.split(",").map((c) => c.trim().split(/\s+/)[0]).filter((u) => u && u !== "data:")) errors.push({ line: lineOf(html, m.index), message: "linked media in srcset " + shown(url) + "; embed it as a data: URI" });
  }
  add(errors, /<(?:video)\b[^>]*\bposter\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "linked poster image " + shown(m[1]) + "; embed it as a data: URI");
  add(errors, /<object\b[^>]*\bdata\s*=\s*["']?\s*(?!data:)([^"'\s>]+)/gi, (m) => "linked object " + shown(m[1]) + "; embed it or remove it");
  add(errors, /<(?:image|use|feImage)\b[^>]*\b(?:xlink:)?href\s*=\s*["']?\s*(?!data:|#)([^"'\s>]+)/gi, (m) => "linked image " + shown(m[1]) + " in SVG; embed it as a data: URI");
  add(errors, /<iframe\b/gi, () => "iframe pulls in another page; remove it or link to the page");
  add(errors, /@import\b/gi, () => "CSS @import loads another file");
  add(errors, /url\(\s*["']?(?!data:|#)([^)"']+)/gi, (m) => "CSS url(" + shown(m[1]) + ") loads an external file (fonts and backgrounds must be system fonts or data: URIs)");
  if (!/<meta\b[^>]*charset/i.test(html)) errors.push({ line: 1, message: "no <meta charset>; add <meta charset=\"utf-8\">" });
  if (!/<meta\b[^>]*name=["']?viewport/i.test(html)) errors.push({ line: 1, message: "no viewport meta tag; phones will show it zoomed out" });
  if (!/<title>[^<]+<\/title>/i.test(html)) errors.push({ line: 1, message: "no <title>" });
  if (!/@media\s+print/i.test(html)) warnings.push({ line: 1, message: "no @media print block; printing will include screen styling" });
  if (/<table\b/i.test(html) && !/table\s*\{[^}]*width\s*:\s*100%/i.test(html)) warnings.push({ line: 1, message: "tables without width:100% can overflow the page" });
  if (/<img\b/i.test(html) && !/img\s*\{[^}]*max-width\s*:\s*100%/i.test(html)) warnings.push({ line: 1, message: "images without max-width:100% can overflow on phones" });
  add(warnings, /body\s*\{[^}]*text-align\s*:\s*center/gi, () => "centred body text is hard to read; left-align running text");
  add(warnings, /<h[1-3][^>]*>[^<]*\p{Extended_Pictographic}/giu, () => "emoji in a heading reads as decoration, not structure");
  add(warnings, /lorem ipsum|\{\{\s*\w+\s*\}\}|TODO|TBD/gi, (m) => "placeholder left in the page: " + m[0]);
  const families = new Set([...html.matchAll(/font-family\s*:\s*([^;}{]+)/gi)].map((m) => m[1].split(",")[0].trim().replace(/["']/g, "").toLowerCase()).filter((f) => !/monospace|menlo|consolas|courier|ui-monospace/.test(f)));
  if (families.size > 2) warnings.push({ line: 1, message: "more than two text typefaces (" + [...families].join(", ") + "); pick one, plus monospace for code" });
  const inline = (html.match(/\sstyle=["']/gi) || []).length;
  if (inline > 20) warnings.push({ line: 1, message: inline + " inline style attributes; move repeated styling into the <style> block" });
  return { errors, warnings };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) { console.error("usage: check.mjs <file.html>"); process.exit(2); }
  const r = checkHtml(readFileSync(file, "utf8"));
  console.log(JSON.stringify({ file, ...r }, null, 2));
  process.exit(r.errors.length ? 3 : 0);
}
