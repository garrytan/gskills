#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkHtml } from "./check.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = resolve(HERE, "../assets/page.css");
const MEDIA = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml" };
const escHtml = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function wrapPage(title, body, css) {
  return "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>" + escHtml(title) + "</title>\n<style>\n" + css + "</style>\n</head>\n<body>\n" + body + "</body>\n</html>\n";
}

const SENSITIVE_QUERY_KEYS = new Set([
  "accesstoken", "refreshtoken", "idtoken", "authtoken", "sessiontoken", "bearertoken", "apitoken",
  "token", "secret", "clientsecret", "apikey", "sig", "signature", "password", "passwd", "pwd",
  "xamzsignature", "xamzcredential", "xamzsecuritytoken",
  "xgoogsignature", "xgoogcredential", "xgoogsecuritytoken",
]);

function carriesQuerySecret(tail) {
  const idx = tail.search(/[?#]/);
  if (idx < 0) return false;
  for (const part of tail.slice(idx + 1).split(/[&?#]/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    let rawKey = part.slice(0, eq).trim();
    try { rawKey = decodeURIComponent(rawKey); } catch {}
    const key = rawKey.trim().toLowerCase().replace(/[_-]/g, "");
    const val = part.slice(eq + 1).trim();
    if (val && SENSITIVE_QUERY_KEYS.has(key)) return true;
  }
  return false;
}

export function hasLoginUrl(text) {
  const s = String(text).replace(/\bmailto:\S+/gi, "");
  for (const m of s.matchAll(/(?:\b([a-z][a-z0-9+.-]*):)?\/\/([^\s/?#()<>"'\]]+)([^\s()<>"'\]]*)/gi)) {
    const at = m[2].lastIndexOf("@");
    if (at > 0) {
      let user = m[2].slice(0, at);
      try { user = decodeURIComponent(user); } catch {}
      if (!/^(ssh|git|git\+ssh|sftp)$/i.test(m[1] || "") || !/^[\w.-]+$/.test(user)) return true;
    }
    if (m[3] && carriesQuerySecret(m[3])) return true;
  }
  return false;
}

const safeDecode = (p) => { try { return decodeURI(p); } catch { return p; } };

function confineImagePath(raw, baseDir) {
  const decoded = safeDecode(raw);
  if (isAbsolute(decoded)) return { error: "image path must stay inside the input folder (absolute paths are not allowed): " + raw };
  const root = existsSync(baseDir) ? realpathSync(baseDir) : resolve(baseDir);
  const candidate = resolve(root, decoded);
  const rel = relative(root, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) return { error: "image path escapes the input folder: " + raw };
  if (!existsSync(candidate)) return { missing: true };
  const real = realpathSync(candidate);
  const realRel = relative(root, real);
  if (realRel.startsWith("..") || isAbsolute(realRel)) return { error: "image symlink escapes the input folder: " + raw };
  const st = statSync(real);
  if (!st.isFile()) return { error: "image path is not a regular file: " + raw };
  if (st.size > 20 * 1024 * 1024) return { error: "image exceeds 20 MB size limit: " + raw };
  return { path: real };
}

function unsafeSvgReason(svgText) {
  if (/<script\b|javascript:|\bon[a-z]+\s*=/i.test(svgText)) return "active script or event handler inside SVG";
  if (/@import\b|\burl\(\s*["']?(?!data:|#)[^)"']+/i.test(svgText)) return "external CSS reference inside SVG";
  if (/<(?:image|use|feImage|a)\b[^>]*\b(?:xlink:)?href\s*=\s*["']?\s*(?!data:|#)[^"'\s>]+/i.test(svgText) || /\bsrc\s*=\s*["']?\s*(?!data:)[^"'\s>]+/i.test(svgText)) return "external link or media inside SVG";
  return null;
}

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
  const rewriteImagesInLine = (line) => line.replace(/(`+)([^\`]*?)\1|!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (all, ticks, code, alt, src) => {
    if (ticks) return all;
    if (/^data:/i.test(src)) return all;
    if (/^[a-z][a-z0-9+.-]*:/i.test(src)) {
      const hasQuery = /[?#]/.test(src);
      const clean = src.replace(/[?#].*$/, "");
      warnings.push("web image not embedded (save it locally to include it): " + clean + (hasQuery ? " (query stripped)" : ""));
      return hasQuery ? "*[image: " + (alt || "external") + " — " + clean + "]*" : "[" + (alt || "image") + "](" + clean + ")";
    }
    const loc = confineImagePath(src, baseDir);
    if (loc.error) { warnings.push(loc.error); return "*[image: " + (alt || src) + "]*"; }
    if (!loc.path) { warnings.push("image not found: " + src); return "*[image: " + (alt || src) + "]*"; }
    const type = MEDIA[extname(loc.path).toLowerCase()];
    if (!type) { warnings.push("unsupported image type (use PNG, JPEG, GIF, WebP or SVG): " + src); return "*[image: " + (alt || src) + "]*"; }
    const buf = readFileSync(loc.path);
    if (type === "image/svg+xml") {
      const bad = unsafeSvgReason(buf.toString("utf8"));
      if (bad) { warnings.push("SVG not embedded (" + bad + "): " + src); return "*[image: " + (alt || src) + "]*"; }
    }
    return "![" + alt + "](data:" + type + ";base64," + buf.toString("base64") + ")";
  });
  let inFence = null;
  body = body.split(/\r?\n/).map((line) => {
    const fm = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fm) {
      if (!inFence) inFence = fm[1][0];
      else if (fm[1][0] === inFence) inFence = null;
      return line;
    }
    if (inFence) return line;
    return rewriteImagesInLine(line);
  }).join("\n");
  const firstHeading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || null;
  return { markdown: body, title: title || firstHeading || "Document", warnings, ...(m && m[1].trimStart().startsWith("#") ? { commentFirst: true } : {}) };
}

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 128 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export async function buildHtml(input, output, { run = defaultRun, overwrite = false } = {}) {
  if (!existsSync(input)) return { ok: false, error: "input file not found: " + input };
  const srcPath = resolve(input);
  if (!statSync(srcPath).isFile()) return { ok: false, error: "input is not a regular file: " + input };
  const out = resolve(output);
  if (srcPath === out) return { ok: false, error: "input and output paths must be different" };
  if (!/^\.html?$/i.test(extname(out))) return { ok: false, error: "the output file name must end in .html or .htm" };
  if (existsSync(out) && !overwrite) return { ok: false, error: "output file already exists: " + out + " (pass --overwrite to replace it)" };
  const baseDir = dirname(srcPath);
  const source = readFileSync(srcPath, "utf8");
  if (hasLoginUrl(source)) return { ok: false, error: "a link or image address in the file carries a login (a name or password before the @); remove it before making a page someone else will open" };
  const prep = prepareMarkdown(source, baseDir);
  const note = frontmatterNote(source);
  if (note) console.error(input + ": " + note);
  mkdirSync(dirname(out), { recursive: true });
  const stamp = process.pid + "-" + Date.now() + "-" + randomBytes(4).toString("hex");
  const tmpMd = join(dirname(out), "." + basename(out) + "." + stamp + ".md");
  const tmpHtml = join(dirname(out), "." + basename(out) + "." + stamp + ".html");
  writeFileSync(tmpMd, prep.markdown, { flag: "wx" });
  try {
    const r = await run("pandoc", [tmpMd, "--from=gfm", "--to=html5", "--sandbox", "-o", tmpHtml]);
    if (r.code === "ENOENT") return { ok: false, missing: "pandoc", error: "pandoc is not installed; install it, or write the HTML by hand from the template in SKILL.md and run check.mjs on it" };
    if (r.code !== 0) return { ok: false, error: "pandoc exited with code " + r.code + (r.stderr ? ": " + String(r.stderr).trim().split("\n").slice(-2).join(" ") : "") };
    if (!existsSync(tmpHtml)) return { ok: false, error: "pandoc reported success but wrote no file" };
    const finalHtml = wrapPage(prep.title, readFileSync(tmpHtml, "utf8"), readFileSync(CSS, "utf8"));
    const check = checkHtml(finalHtml);
    if (check.errors.length) return { ok: false, error: "the page would load outside files; fix the source and build again (the existing output was left as it was)", check };
    writeFileSync(tmpHtml, finalHtml);
    if (overwrite) {
      renameSync(tmpHtml, out);
    } else {
      try {
        linkSync(tmpHtml, out);
        unlinkSync(tmpHtml);
      } catch (e) {
        if (e && e.code === "EEXIST") return { ok: false, error: "output file already exists: " + out + " (pass --overwrite to replace it)" };
        if (e && (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS")) {
          try { copyFileSync(tmpHtml, out, constants.COPYFILE_EXCL); } catch (ce) {
            if (ce && ce.code === "EEXIST") return { ok: false, error: "output file already exists: " + out + " (pass --overwrite to replace it)" };
            throw ce;
          }
          unlinkSync(tmpHtml);
        } else {
          throw e;
        }
      }
    }
    return { ok: true, path: out, title: prep.title, warnings: prep.warnings, check, ...(note ? { note } : {}) };
  } finally {
    rmSync(tmpMd, { force: true });
    rmSync(tmpHtml, { force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const overwrite = args.includes("--overwrite");
  const pos = args.filter((a) => a !== "--overwrite");
  if (pos.some((a) => a.startsWith("--")) || pos.length !== 2) { console.error("usage: build.mjs <input.md> <output.html> [--overwrite]"); process.exit(2); }
  buildHtml(pos[0], pos[1], { overwrite }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(!r.ok ? 1 : r.warnings.length || r.check.warnings.length ? 3 : 0);
  }, (e) => { console.error(e.message); process.exit(1); });
}
