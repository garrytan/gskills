#!/usr/bin/env node
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const squash = (s) => String(s).normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, " ").toLowerCase().trim();
const toPosix = (p) => p.replace(/\\/g, "/");

export function section(page, heading) {
  const m = page.match(new RegExp("^##\\s+" + heading + "\\s*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))", "mi"));
  return m ? m[1] : "";
}

function hasSection(page, heading) {
  return new RegExp("^##\\s+" + heading + "\\s*$", "mi").test(page);
}

function quoteEntries(page) {
  const sec = section(page, "Quotable lines");
  if (!sec.trim()) return [];
  const items = [];
  let cur = null;
  for (const raw of sec.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) { if (cur) { items.push(cur); cur = null; } continue; }
    if (/^[-*>]|^\d+[.)]\s/.test(trimmed)) {
      if (cur) items.push(cur);
      cur = trimmed;
    } else if (cur && /^\s+\S/.test(raw)) {
      cur += " " + trimmed;
    } else {
      if (cur) { items.push(cur); cur = null; }
      items.push(trimmed);
    }
  }
  if (cur) items.push(cur);
  return items;
}

const NONE_MARKER = /^(?:[-*]\s*)?(?:none|\(no verbatim quotes\)|no verbatim quotes\.?)$/i;

function extractQuoted(entry) {
  const stripped = entry.replace(/^(?:[-*>]\s*(?:>\s*)?|\d+[.)]\s+)/, "").trim();
  const m = /^["\u201c]([\s\S]*?)["\u201d](?=\s*(?:$|[(\[]|[\u2014\u2013]|--|\s-\s|\s+by\b))/.exec(stripped);
  if (!m) return null;
  const inner = m[1].trim();
  return inner ? inner : null;
}

export function quotes(page) {
  const out = [];
  for (const item of quoteEntries(page)) {
    if (NONE_MARKER.test(item)) continue;
    const q = extractQuoted(item);
    if (q) out.push(q);
  }
  return out;
}

export function unreadable(page) {
  return quoteEntries(page).filter((item) => !NONE_MARKER.test(item) && extractQuoted(item) === null);
}

export function checkQuotes(page, source) {
  if (!hasSection(page, "Quotable lines") || quoteEntries(page).length === 0) {
    return [{ quote: "", verbatim: false, error: "missing ## Quotable lines section or explicit '- None' marker" }];
  }
  const src = squash(source);
  const stripCues = (t) => String(t)
    .replace(/\[(?:\d{1,2}:)?\d{1,2}:\d{2}(?:\.\d+)?\]/g, " ")
    .replace(/^\s*(?:Speaker\s+[A-Z0-9?]+):\s*/gmi, "");
  const srcFlat = squash(stripCues(source));
  const matchesAll = (haystack, parts) => {
    let from = 0;
    return parts.length > 0 && parts.every((p) => { const i = haystack.indexOf(p, from); if (i < 0) return false; from = i + p.length; return true; });
  };
  const odd = unreadable(page).map((line) => ({ quote: line, verbatim: false, error: "not written as a quote in double quotes, so it could not be checked" }));
  return quotes(page).map((q) => {
    const parts = q.split(/\s*(?:\.\.\.|\u2026)\s*/).map(squash).filter(Boolean);
    const found = matchesAll(src, parts) || matchesAll(srcFlat, parts);
    return { quote: q, verbatim: found };
  }).concat(odd);
}

function stripQuotedText(page) {
  const withoutQuotesSec = String(page).replace(/^##\s+Quotable lines\s*$[\s\S]*?(?=^##\s|(?![\s\S]))/mi, "");
  return withoutQuotesSec
    .replace(/(`{3,}|~{3,})[\s\S]*?\1/g, "")
    .replace(/`[^`]*`/g, "")
    .replace(/^>.*$/gm, "")
    .replace(/(^|[\s(\[])["\u201c][^"\u201d\n]*["\u201d]/g, "$1");
}

export function wikilinks(page) {
  const authored = stripQuotedText(page);
  return [...new Set([...authored.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)].map((m) => m[1].trim()))];
}

function markdownLocalLinks(page, pageDirRel = "") {
  const authored = stripQuotedText(page);
  const out = [];
  for (const m of authored.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s#]+)(?:#[^)\s]*)?\)/g)) {
    const href = m[1].trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) continue;
    if (!href.endsWith(".md")) continue;
    let clean;
    if (href.startsWith("../") || href.startsWith("./")) {
      clean = posix.normalize(posix.join(pageDirRel || ".", href)).replace(/\.md$/, "");
    } else {
      clean = href.replace(/^\/+/, "").replace(/\.md$/, "");
    }
    if (clean) out.push(clean);
  }
  return out;
}

function pageLinks(page, pageDirRel = "") {
  return [...new Set([...wikilinks(page), ...markdownLocalLinks(page, pageDirRel)])];
}

function allPages(dir) {
  const realBase = realpathSync(dir);
  const out = new Map();
  const visited = new Set([realBase]);
  function walk(cur) {
    for (const name of readdirSync(cur)) {
      if (name.startsWith(".")) continue;
      const p = join(cur, name);
      let real;
      try {
        lstatSync(p);
        real = realpathSync(p);
      } catch {
        continue;
      }
      if (real !== realBase && !real.startsWith(realBase + sep)) continue;
      let st;
      try { st = statSync(real); } catch { continue; }
      if (st.isDirectory()) {
        if (visited.has(real)) continue;
        visited.add(real);
        walk(real);
      } else if (st.isFile() && name.endsWith(".md")) {
        out.set(toPosix(relative(realBase, real)).replace(/\.md$/, ""), real);
      }
    }
  }
  walk(realBase);
  return out;
}

export function checkLinks(pagePath, brainDir, { slug, preFile = false } = {}) {
  const pages = allPages(brainDir);
  const realBrain = realpathSync(brainDir);
  const realPage = existsSync(pagePath) ? realpathSync(pagePath) : resolve(pagePath);
  const relSelf = toPosix(relative(realBrain, realPage)).replace(/\.md$/, "");
  const self = slug ? toPosix(slug).replace(/\.md$/, "") : (relSelf.startsWith("..") ? "media/" + basename(pagePath, ".md") : relSelf);
  const selfDir = posix.dirname(self);
  const selfName = basename(self);
  const result = { missing: [], no_backlink: [], linked: [] };
  if (preFile) result.pre_file = true;
  const ambiguous = [];
  for (const link of pageLinks(readFileSync(pagePath, "utf8"), selfDir === "." ? "" : selfDir)) {
    let key = null;
    if (pages.has(link)) key = link;
    else if (!link.startsWith("..")) {
      const matches = [...pages.keys()].filter((k) => basename(k) === link);
      if (matches.length === 1) key = matches[0];
      else if (matches.length > 1) { ambiguous.push({ link, matches }); continue; }
    }
    if (!key) { result.missing.push(link); continue; }
    const targetDir = posix.dirname(key);
    const target = readFileSync(pages.get(key), "utf8");
    const back = pageLinks(target, targetDir === "." ? "" : targetDir).some((l) => l === self || l === selfName);
    (back ? result.linked : result.no_backlink).push(key);
  }
  if (ambiguous.length) result.ambiguous = ambiguous;
  return result;
}

function main() {
  const raw = process.argv.slice(2);
  let source, brain, slug, preFile = false;
  const pos = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (a === "--source") { source = raw[++i]; if (!source) { console.error("missing value for --source"); process.exit(2); } }
    else if (a === "--brain-dir") { brain = raw[++i]; if (!brain) { console.error("missing value for --brain-dir"); process.exit(2); } }
    else if (a === "--slug") { slug = raw[++i]; if (!slug) { console.error("missing value for --slug"); process.exit(2); } }
    else if (a === "--pre-file") preFile = true;
    else if (a.startsWith("--")) { console.error("unknown option: " + a); process.exit(2); }
    else pos.push(a);
  }
  if (pos.length !== 1 || (!source && !brain)) {
    console.error("usage: check-page.mjs <page.md> [--source <transcript>] [--brain-dir <dir>] [--slug <media/slug>] [--pre-file]");
    process.exit(2);
  }
  let pagePath = pos[0];
  if (!existsSync(pagePath) && brain && existsSync(join(brain, pagePath))) pagePath = join(brain, pagePath);
  for (const p of [pagePath, source, brain]) if (p && !existsSync(p)) { console.error("not found: " + p); process.exit(2); }
  if (!statSync(pagePath).isFile()) { console.error("not a file: " + pagePath); process.exit(2); }
  if (source && !statSync(source).isFile()) { console.error("not a file: " + source); process.exit(2); }
  if (brain && !statSync(brain).isDirectory()) { console.error("not a directory: " + brain); process.exit(2); }
  const page = readFileSync(pagePath, "utf8");
  const report = {};
  if (source) report.quotes = checkQuotes(page, readFileSync(source, "utf8"));
  if (brain) report.links = checkLinks(pagePath, brain, { slug, preFile });
  console.log(JSON.stringify(report, null, 2));
  const linkBad = report.links && ((report.links.ambiguous || []).length || (!preFile && (report.links.missing.length || report.links.no_backlink.length)));
  const bad = (report.quotes || []).some((q) => !q.verbatim) || linkBad;
  process.exit(bad ? 3 : 0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
