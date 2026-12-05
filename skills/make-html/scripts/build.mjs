#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkHtml } from "./check.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = resolve(HERE, "../assets/page.css");
const MEDIA = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" };
const escHtml = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function wrapPage(title, body, css) {
  return "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>" + escHtml(title) + "</title>\n<style>\n" + css + "</style>\n</head>\n<body>\n" + body + "</body>\n</html>\n";
}

export function hasLoginUrl(text) {
  const s = String(text).replace(/\bmailto:\S+/gi, "");
  for (const m of s.matchAll(/(?:\b([a-z][a-z0-9+.-]*):)?\/\/([^\s/?#()<>"'\]]+)/gi)) {
    const at = m[2].lastIndexOf("@");
    if (at <= 0) continue;
    let user = m[2].slice(0, at);
    try { user = decodeURIComponent(user); } catch {}
    if (!/^(ssh|git|git\+ssh|sftp)$/i.test(m[1] || "") || !/^[\w.-]+$/.test(user)) return true;
  }
  return false;
}

const safeDecode = (p) => { try { return decodeURI(p); } catch { return p; } };

const isMetadata = (block) => {
  const lines = block.split(/\r?\n/).filter((l) => l.trim());
  const key = /^(?:"[^"]*"|'[^']*'|[^\s#].*?):(\s|$)/;
  const markdown = /^(?:[>*+|`!\[]|\d+[.)]\s)/;
  return lines.some((l) => !l.startsWith("#") && key.test(l)) && lines.every((l) => l.startsWith("#") || /^\s+\S/.test(l) || /^-\s/.test(l) || (key.test(l) && !markdown.test(l)));
};

export const FRONTMATTER_NOTE = "the block between the opening --- lines starts with a # line, so it was read as frontmatter and left out; if that line is a heading, delete the --- lines to keep the block";

export function frontmatterNote(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/);
  if (!m || !isMetadata(m[1])) return null;
  if (m[1].trimStart().startsWith("#")) return FRONTMATTER_NOTE;
  const labels = m[1].split(/\r?\n/).map((l) => l.match(/^([^\s#"'][^:]*):(?:\s|$)/)?.[1]).filter((k) => k && /^\p{Lu}|\s/u.test(k));
  return labels.length ? "the block between the opening --- lines was read as frontmatter and left out; if it is part of the text, delete the --- lines to keep it" : null;
}

export function prepareMarkdown(text, baseDir) {
  const warnings = [];
  const found = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/);
  const m = found && isMetadata(found[1]) ? found : null;
  const title = m ? (m[1].match(/^title:\s*(.+)$/m)?.[1] || "").replace(/^["']|["']$/g, "").trim() || null : null;
  let body = m ? String(text).slice(m[0].length) : String(text);
  body = body.replace(/!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (all, alt, src) => {
    if (/^data:/i.test(src)) return all;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) { warnings.push("web image not embedded (save it locally to include it): " + src); return "[" + (alt || "image") + "](" + src + ")"; }
    const path = isAbsolute(src) ? src : resolve(baseDir, safeDecode(src));
    const type = MEDIA[extname(path).toLowerCase()];
    if (!existsSync(path)) { warnings.push("image not found: " + src); return "*[image: " + (alt || src) + "]*"; }
    if (!type) { warnings.push("unsupported image type (use PNG, JPEG, GIF, WebP or SVG): " + src); return "*[image: " + (alt || src) + "]*"; }
    return "![" + alt + "](data:" + type + ";base64," + readFileSync(path).toString("base64") + ")";
  });
  const firstHeading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || null;
  return { markdown: body, title: title || firstHeading || "Document", warnings, ...(m && m[1].trimStart().startsWith("#") ? { commentFirst: true } : {}) };
}

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 128 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export async function buildHtml(input, output, { run = defaultRun } = {}) {
  if (!existsSync(input)) return { ok: false, error: "input file not found: " + input };
  const baseDir = dirname(resolve(input));
  const source = readFileSync(input, "utf8");
  if (hasLoginUrl(source)) return { ok: false, error: "a link or image address in the file carries a login (a name or password before the @); remove it before making a page someone else will open" };
  const prep = prepareMarkdown(source, baseDir);
  const note = frontmatterNote(source);
  if (note) console.error(input + ": " + note);
  const out = resolve(output);
  mkdirSync(dirname(out), { recursive: true });
  const stamp = process.pid + "-" + Date.now();
  const tmpMd = join(dirname(out), "." + basename(out) + "." + stamp + ".md");
  const tmpHtml = join(dirname(out), "." + basename(out) + "." + stamp + ".html");
  writeFileSync(tmpMd, prep.markdown);
  try {
    const r = await run("pandoc", [tmpMd, "--from=gfm", "--to=html5", "--sandbox", "-o", tmpHtml]);
    if (r.code === "ENOENT") return { ok: false, missing: "pandoc", error: "pandoc is not installed; install it, or write the HTML by hand from the template in SKILL.md and run check.mjs on it" };
    if (r.code !== 0) return { ok: false, error: "pandoc exited with code " + r.code + (r.stderr ? ": " + String(r.stderr).trim().split("\n").slice(-2).join(" ") : "") };
    if (!existsSync(tmpHtml)) return { ok: false, error: "pandoc reported success but wrote no file" };
    writeFileSync(tmpHtml, wrapPage(prep.title, readFileSync(tmpHtml, "utf8"), readFileSync(CSS, "utf8")));
    const check = checkHtml(readFileSync(tmpHtml, "utf8"));
    if (check.errors.length) return { ok: false, error: "the page would load outside files; fix the source and build again (the existing output was left as it was)", check };
    renameSync(tmpHtml, out);
    return { ok: true, path: out, title: prep.title, warnings: prep.warnings, check, ...(note ? { note } : {}) };
  } finally {
    rmSync(tmpMd, { force: true });
    rmSync(tmpHtml, { force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) { console.error("usage: build.mjs <input.md> <output.html>"); process.exit(2); }
  buildHtml(input, output).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(!r.ok ? 1 : r.warnings.length || r.check.warnings.length ? 3 : 0);
  }, (e) => { console.error(e.message); process.exit(1); });
}
