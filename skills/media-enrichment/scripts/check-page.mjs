#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const squash = (s) => String(s).normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, " ").toLowerCase().trim();

export function section(page, heading) {
  const m = page.match(new RegExp("^##\\s+" + heading + "\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))", "mi"));
  return m ? m[1] : "";
}

export function quotes(page) {
  const out = [];
  for (const line of section(page, "Quotable lines").split("\n")) {
    const m = line.match(/^\s*[-*>]\s*(?:>\s*)?["\u201c](.+?)["\u201d]/);
    if (m) out.push(m[1].replace(/\s*\[[^\]]*\]\s*$/, "").trim());
  }
  return out;
}

export function unreadable(page) {
  return section(page, "Quotable lines").split("\n").filter((l) => /^\s*[-*>]\s*\S/.test(l) && !/^\s*[-*>]\s*(?:>\s*)?["\u201c](.+?)["\u201d]/.test(l)).map((l) => l.trim());
}

export function checkQuotes(page, source) {
  const src = squash(source);
  const odd = unreadable(page).map((line) => ({ quote: line, verbatim: false, error: "not written as a quote in double quotes, so it could not be checked" }));
  return quotes(page).map((q) => {
    const parts = q.split(/\s*(?:\.\.\.|\u2026)\s*/).map(squash).filter(Boolean);
    let from = 0;
    const found = parts.every((p) => { const i = src.indexOf(p, from); if (i < 0) return false; from = i + p.length; return true; });
    return { quote: q, verbatim: found };
  }).concat(odd);
}

export function wikilinks(page) {
  return [...new Set([...page.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)].map((m) => m[1].trim()))];
}

function allPages(dir, base = dir, out = new Map()) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) allPages(p, base, out);
    else if (name.endsWith(".md")) out.set(relative(base, p).replace(/\.md$/, ""), p);
  }
  return out;
}

export function checkLinks(pagePath, brainDir) {
  const pages = allPages(brainDir);
  const self = relative(brainDir, pagePath).replace(/\.md$/, "");
  const selfName = basename(self);
  const result = { missing: [], no_backlink: [], linked: [] };
  for (const link of wikilinks(readFileSync(pagePath, "utf8"))) {
    const key = pages.has(link) ? link : [...pages.keys()].find((k) => basename(k) === link);
    if (!key) { result.missing.push(link); continue; }
    const target = readFileSync(pages.get(key), "utf8");
    const back = wikilinks(target).some((l) => l === self || l === selfName);
    (back ? result.linked : result.no_backlink).push(key);
  }
  return result;
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const source = opt("--source"), brain = opt("--brain-dir");
  if (args.length !== 1 || (!source && !brain)) { console.error("usage: check-page.mjs <page.md> [--source <transcript or article text>] [--brain-dir <dir>]"); process.exit(2); }
  for (const p of [args[0], source, brain]) if (p && !existsSync(p)) { console.error("not found: " + p); process.exit(2); }
  const page = readFileSync(args[0], "utf8");
  const report = {};
  if (source) report.quotes = checkQuotes(page, readFileSync(source, "utf8"));
  if (brain) report.links = checkLinks(args[0], brain);
  console.log(JSON.stringify(report, null, 2));
  const bad = (report.quotes || []).some((q) => !q.verbatim) || (report.links && (report.links.missing.length || report.links.no_backlink.length));
  process.exit(bad ? 3 : 0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
