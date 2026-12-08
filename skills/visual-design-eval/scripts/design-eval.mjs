#!/usr/bin/env node
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DIMENSIONS = ["grid", "hierarchy", "rhythm", "micro_typography", "color_restraint", "texture", "craft", "genre_integrity"];
const FIRST_GLANCE = ["grid", "hierarchy", "texture"];
const POINTS = { "A+": 4.3, A: 4, "A-": 3.7, "B+": 3.3, B: 3, "B-": 2.7, "C+": 2.3, C: 2, "C-": 1.7, "D+": 1.3, D: 1, "D-": 0.7, F: 0 };

const BY_EXT = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export function imageType(buf, name = "", { strictMagic = false } = {}) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (strictMagic || buf.length >= 12) return null;
  return BY_EXT[extname(name).toLowerCase()] || null;
}

export function extractJsonObject(text) {
  let s = String(text || "").trim();
  const fence = /\`\`\`(?:json)?\s*([\s\S]*?)\`\`\`/i.exec(s);
  if (fence) s = fence[1].trim();
  let searchFrom = 0;
  while (searchFrom < s.length) {
    const start = s.indexOf("{", searchFrom);
    if (start < 0) return null;
    let depth = 0, inStr = false, esc = false, matched = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          matched = true;
          try {
            const parsed = JSON.parse(s.slice(start, i + 1));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
          } catch {}
          searchFrom = start + 1;
          break;
        }
      }
    }
    if (!matched) return null;
  }
  return null;
}

export function selectPages(sizes, max = 8) {
  const n = sizes.length;
  if (n <= 10) return sizes.map((_, i) => i + 1);
  const picked = new Set([1, n]);
  // Only add density picks when sizes actually vary; otherwise spread evenly across the whole document
  const interior = sizes.map((s, i) => [s, i + 1]).filter(([, p]) => p > 1 && p < n);
  const hasVariance = interior.length > 0 && Math.max(...interior.map(([s]) => s)) > Math.min(...interior.map(([s]) => s));
  const denseQuota = hasVariance ? Math.min(max - 2, Math.ceil((max - 2) / 2)) : 0;
  if (denseQuota > 0) {
    const byDensity = [...interior].sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    for (const [, p] of byDensity) {
      if (picked.size >= 2 + denseQuota) break;
      picked.add(p);
    }
  }
  // Spread remaining slots evenly across the full 1..n range (2..n-1)
  const rem = max - picked.size;
  if (rem > 0) {
    for (let k = 1; k <= rem && picked.size < max; k++) {
      const target = Math.max(2, Math.min(n - 1, Math.round((k * (n - 1)) / (rem + 1)) + 1));
      if (!picked.has(target)) {
        picked.add(target);
      } else {
        for (let offset = 1; offset < n; offset++) {
          if (target + offset < n && !picked.has(target + offset)) { picked.add(target + offset); break; }
          if (target - offset > 1 && !picked.has(target - offset)) { picked.add(target - offset); break; }
        }
      }
    }
  }
  return [...picked].sort((a, b) => a - b).slice(0, max);
}

export function batches(list, size = 8) {
  const out = [];
  const count = Math.ceil(list.length / size);
  const per = Math.ceil(list.length / count);
  for (let i = 0; i < list.length; i += per) out.push(list.slice(i, i + per));
  return out;
}

export function buildPrompt(pages, goal) {
  const isViewport = pages.some((p) => typeof p === "string");
  const pageDesc = isViewport
    ? "The images are viewports " + pages.join(", ") + ", in that order (different viewport widths of the same web page)."
    : "The images are pages " + pages.join(", ") + ", in that order.";
  return [
    "You are a demanding design director trained in Swiss typography. Judge only the visual craft of these rendered pages, not the writing.",
    goal ? "What the document is and who it is for: " + goal : "",
    pageDesc,
    "Grade each dimension A to F (plus or minus allowed) with specific, located evidence such as 'p3: H3 collides with the list below it':",
    "grid: a modular grid you can feel; consistent measure, aligned edges, indents on a system.",
    "hierarchy: levels step down cleanly, no two compete, few signals per level (weight, size, case, colour).",
    "rhythm: spacing is modular, more space above headings than below, steady leading.",
    "micro_typography: clean rag, hyphenation, no widows or orphans, dash discipline, tabular figures in tables.",
    "color_restraint: accent colour does accent work only, one system of marks, greys earn their place.",
    "texture: even type colour when you squint; no visual static (boxed code chips, competing fills, star ratings).",
    "craft: consistent rules and weights, aligned block edges, horizontal-only table rules, top-aligned cells, a header and footer system.",
    "genre_integrity: whatever the style, it is executed with grid, rhythm and restraint; style is no excuse for sloppiness.",
    "Then rank the fixes by priority, at most 8, each located and specific.",
    'Reply with JSON only: {"grades":{"grid":{"grade":"B+","evidence":"..."},...},"fixes":["..."],"verdict":"SHIP|ITERATE|REJECT"}',
  ].filter(Boolean).join("\n");
}

const SECRET_URL_PARAM = /^(?:(?:access|id|refresh|auth|share|session|csrf|oauth|client|api|user|app|private|public|signing|verify|reset|magic)[_-]?)?(?:token|apikey|key|secret|sig|signature|password|passwd|pwd|auth|auth[_-]?code|otp|jwt|bearer|sid|sess|session|session[_-]?id|phpsessid|jsessionid|credential|x-amz-[a-z0-9-]+|x-goog-[a-z0-9-]+|code)$/i;

function scrubUrlForError(raw) {
  let s = String(raw || "").replace(/(\/\/)[^\s/?#]*@/g, "$1REDACTED@");
  const cut = Math.min(...[s.indexOf("?"), s.indexOf("#")].filter((i) => i >= 0));
  if (Number.isFinite(cut)) s = s.slice(0, cut) + " (query redacted)";
  return s;
}

function hasSecretUrlParam(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  const tail = (u.search || "") + (u.hash || "");
  const re = /(?:^|[?&#;])([^=?&#;\s]+)=/g;
  let m;
  while ((m = re.exec(tail))) {
    let key = m[1];
    try { key = decodeURIComponent(key); } catch {}
    if (SECRET_URL_PARAM.test(key.trim())) return key.trim();
  }
  return false;
}

export function parseGrades(raw) {
  const grades = {};
  const missingEvidence = [];
  for (const d of DIMENSIONS) {
    const g = raw?.[d];
    const isObj = typeof g === "object" && g !== null && !Array.isArray(g);
    const gradeVal = isObj ? g.grade : g;
    if (typeof gradeVal !== "string") return { ok: false, error: "missing or invalid grade for " + d };
    const grade = gradeVal.trim().toUpperCase();
    if (!Object.hasOwn(POINTS, grade)) return { ok: false, error: "missing or invalid grade for " + d };
    let evidence = "";
    if (isObj && g.evidence !== undefined && g.evidence !== null) {
      if (typeof g.evidence !== "string") return { ok: false, error: "evidence for " + d + " must be a string" };
      evidence = g.evidence.trim();
    }
    if (!evidence) missingEvidence.push(d);
    grades[d] = { grade, evidence };
  }
  return { ok: true, grades, missingEvidence };
}

export function worstOf(list) {
  const out = {};
  for (const d of DIMENSIONS) out[d] = list.map((g) => g[d]).reduce((a, b) => (POINTS[b.grade] < POINTS[a.grade] ? b : a));
  return out;
}

export function verdict(grades) {
  const p = (d) => POINTS[grades[d].grade];
  if (DIMENSIONS.some((d) => p(d) === 0)) return { verdict: "REJECT", why: "an F on " + DIMENSIONS.filter((d) => p(d) === 0).join(", ") };
  const weakFirst = FIRST_GLANCE.filter((d) => p(d) < POINTS["B-"]);
  const weakAny = DIMENSIONS.filter((d) => p(d) < POINTS.C);
  if (weakFirst.length || weakAny.length) return { verdict: "ITERATE", why: [...new Set([...weakFirst, ...weakAny])].join(", ") + " below the bar" };
  return { verdict: "SHIP", why: "grid, hierarchy and texture at B- or better, nothing below C" };
}

export function textOffenders(text) {
  const out = [];
  if (/[\u2605\u2606]/.test(text)) out.push("star-glyph ratings: use numbers, bars or dots");
  if (/^\s*[\u2014\u2013]\s+\S/m.test(text)) out.push("dashes used as list markers: use real list marks on an indent");
  const lines = String(text).split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1 && lines[0].length > 3 && lines[0] === lines[1]) out.push("the title appears twice at the top");
  return out;
}

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 64 * 1024 * 1024, timeout: 180000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

function pageNumFromFile(filename, fallback) {
  const m = /-(\d+)\.png$/i.exec(filename);
  return m ? Number(m[1]) : fallback;
}

function interleave(arrays, limit = 12) {
  const out = [];
  const maxLen = Math.max(0, ...arrays.map((a) => a.length));
  for (let i = 0; i < maxLen && out.length < limit; i++) {
    for (const arr of arrays) {
      if (i < arr.length && out.length < limit) out.push(arr[i]);
    }
  }
  return out;
}

function assertStaticLocalHtml(entryFile) {
  const rootDir = realpathSync(dirname(resolve(entryFile)));
  const visited = new Set();
  const scanFile = (filePath, kind) => {
    const real = realpathSync(filePath);
    if (real !== rootDir && !real.startsWith(rootDir + sep)) {
      throw new Error("--no-sandbox refuses local asset escaping HTML folder: " + filePath);
    }
    if (visited.has(real)) return;
    visited.add(real);
    const src = readFileSync(real, "utf8");
    const remoteRef = /(?:https?:|wss?:|ftp:|file:)\/\//i;
    if (kind === "html") {
      if (/<script\b/i.test(src) || /\bon[a-z]+\s*=/i.test(src) || /<meta\b[^>]*http-equiv\s*=\s*["']?refresh\b/i.test(src) || /<(?:base|iframe|frame|object|embed|applet)\b/i.test(src)) {
        throw new Error("--no-sandbox refuses local HTML with scripts, event handlers, redirects, or embedded frames; run with the browser sandbox enabled");
      }
      const attrRe = /\b(?:src|srcset|data|poster|codebase|background|action|formaction|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
      let m;
      while ((m = attrRe.exec(src))) {
        const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (!val || /^data:/i.test(val)) continue;
        if (remoteRef.test(val) || /^\/\//.test(val)) {
          throw new Error("--no-sandbox refuses local HTML referencing remote URLs; run with the browser sandbox enabled");
        }
      }
      const linkRe = /<link\b([^>]*)>/gi;
      while ((m = linkRe.exec(src))) {
        const hrefM = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[1]);
        if (!hrefM) continue;
        const val = (hrefM[1] ?? hrefM[2] ?? hrefM[3] ?? "").trim();
        if (!val || /^data:/i.test(val)) continue;
        if (remoteRef.test(val) || /^\/\//.test(val)) {
          throw new Error("--no-sandbox refuses local HTML referencing remote stylesheets or links; run with the browser sandbox enabled");
        }
        const dep = resolve(dirname(real), val.split(/[?#]/)[0]);
        if (existsSync(dep) && statSync(dep).isFile()) scanFile(dep, "css");
      }
      const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
      while ((m = styleRe.exec(src))) scanCssText(m[1], dirname(real));
      const inlineStyleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
      while ((m = inlineStyleRe.exec(src))) scanCssText(m[1] ?? m[2] ?? "", dirname(real));
    } else {
      scanCssText(src, dirname(real));
    }
  };
  const scanCssText = (css, baseDir) => {
    const remoteRef = /(?:https?:|wss?:|ftp:|file:)\/\//i;
    const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
    let m;
    while ((m = urlRe.exec(css))) {
      const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (!val || /^data:/i.test(val)) continue;
      if (remoteRef.test(val) || /^\/\//.test(val)) {
        throw new Error("--no-sandbox refuses local CSS referencing remote URLs; run with the browser sandbox enabled");
      }
    }
    const impRe = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s;)]+))/gi;
    while ((m = impRe.exec(css))) {
      const val = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (!val) continue;
      if (remoteRef.test(val) || /^\/\//.test(val)) {
        throw new Error("--no-sandbox refuses local CSS @import of remote URLs; run with the browser sandbox enabled");
      }
      const dep = resolve(baseDir, val.split(/[?#]/)[0]);
      if (existsSync(dep) && statSync(dep).isFile()) scanFile(dep, "css");
    }
  };
  scanFile(entryFile, "html");
}

export async function rasterize(input, dir, { run = defaultRun, shoot, mobile = false, noSandbox = false, keepImageCopy = false, excludeDirs = [] } = {}) {
  const isUrl = /^https?:\/\//i.test(input);
  if (isUrl && noSandbox) {
    throw new Error("--no-sandbox is restricted to trusted local HTML files, never external URLs");
  }
  if (isUrl && /\.pdf$/i.test(new URL(input).pathname)) {
    throw new Error("download the PDF and pass the file, so its pages are read rather than a browser's viewer");
  }
  const materialize = (paths) => {
    if (!keepImageCopy) return paths;
    return paths.map((src, idx) => {
      const dest = join(dir, String(idx + 1).padStart(3, "0") + "-" + basename(src));
      copyFileSync(src, dest);
      return dest;
    });
  };
  const loadValidatedManifest = (manifestPath) => {
    let m;
    try { m = JSON.parse(readFileSync(manifestPath, "utf8")); } catch (e) { throw new Error("invalid manifest JSON: " + e.message); }
    if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("manifest must be a JSON object");
    const rawList = Array.isArray(m.pages_selected) ? m.pages_selected : (Array.isArray(m.pages_rendered) ? m.pages_rendered : null);
    if (!rawList || rawList.length === 0) throw new Error("manifest has no selected page images: " + manifestPath);
    const rootReal = realpathSync(dirname(resolve(manifestPath)));
    const resolvedImages = [];
    for (const item of rawList) {
      if (typeof item !== "string" || !item.trim()) throw new Error("manifest contains invalid page path");
      const cand = isAbsolute(item) ? item : resolve(rootReal, item);
      if (!existsSync(cand)) throw new Error("manifest image does not exist: " + item);
      const real = realpathSync(cand);
      if (real !== rootReal && !real.startsWith(rootReal + sep)) {
        throw new Error("manifest page path escapes its run directory: " + item);
      }
      const buf = readFileSync(real);
      if (!imageType(buf, real)) throw new Error("manifest page is not a supported image: " + item);
      resolvedImages.push(real);
    }
    return {
      images: materialize(resolvedImages),
      pageNumbers: Array.isArray(m.pages_selected_numbers) && m.pages_selected_numbers.length === resolvedImages.length ? m.pages_selected_numbers : resolvedImages.map((_, i) => i + 1),
      sourcePagesTotal: Number.isInteger(m.source_pages_total) && m.source_pages_total > 0 ? m.source_pages_total : resolvedImages.length,
      offenders: Array.isArray(m.offenders) ? m.offenders : [],
      fromManifest: true,
    };
  };
  // Support consuming a previously kept render-only folder or manifest.json without re-rendering!
  if (!isUrl && existsSync(input) && statSync(input).isDirectory()) {
    const manifestPath = join(input, "manifest.json");
    if (existsSync(manifestPath)) return loadValidatedManifest(manifestPath);
    const rootReal = realpathSync(input);
    const assertInside = (candidate) => {
      const real = realpathSync(candidate);
      const rel = relative(rootReal, real);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        throw new Error("directory entry escapes selected folder: " + candidate);
      }
      return real;
    };
    const pngs = [];
    const excludedReals = new Set(excludeDirs.map((x) => { try { return realpathSync(x); } catch { return resolve(x); } }));
    const isExcluded = (p) => {
      for (const ex of excludedReals) if (p === ex || p.startsWith(ex + sep)) return true;
      return false;
    };
    const visitedDirs = new Set();
    const seenFiles = new Set();
    const walk = (d) => {
      if (visitedDirs.has(d) || isExcluded(d)) return;
      visitedDirs.add(d);
      for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) => pageNumFromFile(a.name, 0) - pageNumFromFile(b.name, 0) || a.name.localeCompare(b.name))) {
        const full = join(d, entry.name);
        const real = assertInside(full);
        const st = statSync(real);
        if (st.isDirectory()) walk(real);
        else if (st.isFile() && Object.hasOwn(BY_EXT, extname(entry.name).toLowerCase()) && !seenFiles.has(real)) {
          seenFiles.add(real);
          pngs.push(real);
        }
      }
    };
    walk(rootReal);
    if (!pngs.length) throw new Error("directory contains no rendered page images or manifest.json: " + input);
    pngs.sort((a, b) => pageNumFromFile(basename(a), 0) - pageNumFromFile(basename(b), 0) || a.localeCompare(b));
    return { images: materialize(pngs), pageNumbers: pngs.map((f, idx) => pageNumFromFile(basename(f), idx + 1)), sourcePagesTotal: pngs.length, offenders: [], fromManifest: false };
  }
  const ext = extname(input).toLowerCase();
  if (!isUrl && ext === ".json" && basename(input) === "manifest.json") {
    return loadValidatedManifest(input);
  }
  if (ext === ".pdf") {
    const info = await run("pdfinfo", [input]);
    const total = Number(String(info.stdout || "").match(/^Pages:\s+(\d+)/m)?.[1] || 0);
    const r = await run("pdftoppm", ["-png", "-r", "100", "-l", total > 60 ? "59" : "60", input, join(dir, "page")]);
    if (r.code === "ENOENT") throw new Error("pdftoppm (poppler) is not installed; install poppler, or export the pages as images and pass those");
    if (r.code !== 0) throw new Error("pdftoppm could not read the PDF");
    if (total > 60) {
      const rLast = await run("pdftoppm", ["-png", "-r", "100", "-f", String(total), "-l", String(total), input, join(dir, "zlast")]);
      if (rLast.code !== 0) throw new Error("pdftoppm failed to render final page " + total);
      const hasLast = readdirSync(dir).some((f) => f.startsWith("zlast") && f.endsWith(".png"));
      if (!hasLast) throw new Error("pdftoppm did not write final page " + total);
    }
    const text = await run("pdftotext", ["-layout", "-l", "60", input, "-"]);
    const rawFiles = readdirSync(dir).filter((f) => f.endsWith(".png")).sort((a, b) => {
      const aLast = a.startsWith("zlast");
      const bLast = b.startsWith("zlast");
      if (aLast !== bLast) return aLast ? 1 : -1;
      return pageNumFromFile(a, 0) - pageNumFromFile(b, 0) || a.localeCompare(b);
    });
    const files = rawFiles.map((f) => join(dir, f));
    const pageNumbers = rawFiles.map((f, idx) => pageNumFromFile(f, idx + 1));
    return { images: files, pageNumbers, sourcePagesTotal: total || files.length, offenders: text.code === 0 ? textOffenders(String(text.stdout)) : [] };
  }
  if (ext === ".html" || ext === ".htm" || isUrl) {
    if (noSandbox && !isUrl) {
      assertStaticLocalHtml(input);
    }
    let shootFn = shoot;
    if (!shootFn) {
      try {
        ({ screenshot: shootFn } = await import("../../../lib/browser.mjs"));
      } catch (e) {
        throw new Error("shared browser helper unavailable (" + e.message + "); export page images or a PDF and pass those, or run from a full gskills install");
      }
    }
    const shots = [[1280, 2000, "desktop", "desktop 1280x2000"], ...(mobile ? [[390, 1600, "phone", "mobile 390x1600"]] : [])];
    const images = [];
    const labels = [];
    const safeInput = isUrl ? scrubUrlForError(input) : input;
    const offlineLookup = async () => { throw new Error("external network disabled under --no-sandbox"); };
    for (const [width, height, name, label] of shots) {
      const out = join(dir, name + ".png");
      const r = await shootFn(input, out, { width, height, ...(noSandbox ? { noSandbox: true, lookup: offlineLookup } : {}) });
      if (!r.ok) throw new Error("could not capture the page: " + scrubUrlForError(r.error));
      if ((isUrl || noSandbox) && Array.isArray(r.blockedRequests) && r.blockedRequests.length > 0) {
        throw new Error("could not capture the page: request redirected to or triggered a blocked host");
      }
      if (!existsSync(out) || statSync(out).size === 0) {
        throw new Error("could not capture the page: " + safeInput + " did not load or is not allowed");
      }
      images.push(out);
      labels.push(label);
    }
    return { images, pageNumbers: labels, sourcePagesTotal: images.length, offenders: [] };
  }
  // Standalone image input: validate file type immediately so .pptx/.docx/.txt never pass silently
  const buf = readFileSync(input);
  const detected = imageType(buf, input);
  if (!detected) {
    return { invalidImage: input };
  }
  const [targetPath] = materialize([input]);
  return { images: [targetPath], pageNumbers: [1], sourcePagesTotal: 1, offenders: [] };
}

export async function designEval(inputs, { goal, gradesFile, keep, mobile = false, renderOnly = false, noSandbox = false, model: modelRoleOrId = "vision", ask, run, shoot } = {}) {
  const hasGrades = gradesFile !== undefined;
  if (renderOnly && hasGrades) {
    return { ok: false, error: "--render-only cannot be combined with --grades; run --render-only --keep <dir> first, then grade the kept folder with --grades <file>" };
  }
  if (hasGrades && (typeof gradesFile !== "string" || !gradesFile.trim())) {
    return { ok: false, model: "self", error: "--grades path must not be blank (no vision call was made)" };
  }
  for (const input of inputs) {
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s/?#]*@/i.test(input)) throw new Error("the page address carries a login; remove it and open a page that needs no sign-in");
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !/^https?:\/\//i.test(input)) throw new Error("only http and https page addresses are supported");
    if (/^https?:\/\//i.test(input) && hasSecretUrlParam(input)) throw new Error("the page address carries a secret or token parameter; remove credentials before rendering");
    if (/^https?:\/\//i.test(input) && noSandbox) throw new Error("--no-sandbox is restricted to trusted local HTML files, never external URLs");
  }
  if (keep) {
    const keepAbs = resolve(keep);
    for (const input of inputs) {
      if (!/^https?:\/\//i.test(input) && existsSync(input) && statSync(input).isDirectory()) {
        const inReal = realpathSync(input);
        const keepCheck = existsSync(keepAbs) ? realpathSync(keepAbs) : keepAbs;
        if (keepCheck === inReal || keepCheck.startsWith(inReal + sep)) {
          throw new Error("--keep folder must not be inside an input directory (" + input + ")");
        }
      }
    }
    mkdirSync(keepAbs, { recursive: true });
  }
  const keepDir = Boolean(keep || renderOnly);
  const dir = keep ? mkdtempSync(join(resolve(keep), "run-")) : mkdtempSync(join(tmpdir(), "design-eval-"));
  try {
    let images = [], pageNumbers = [], offenders = [], sourcePagesTotal = 0, anyManifest = false;
    for (const [i, input] of inputs.entries()) {
      if (!/^https?:\/\//i.test(input) && !existsSync(input)) throw new Error("not found: " + input);
      const sub = join(dir, String(i + 1));
      mkdirSync(sub, { recursive: true });
      const r = await rasterize(input, sub, { run, shoot, mobile, noSandbox, keepImageCopy: keepDir, excludeDirs: keep ? [resolve(keep), dir] : [dir] });
      if (r.invalidImage) {
        return { ok: false, error: "unsupported image type: " + r.invalidImage + " (export .pptx/.key/.docx to PDF first, or pass PNG, JPEG, GIF or WebP)" };
      }
      if (r.fromManifest) anyManifest = true;
      const offset = inputs.length > 1 ? sourcePagesTotal : 0;
      const prefixLabel = inputs.length > 1 ? (/^https?:\/\//i.test(input) ? new URL(input).hostname : basename(input)) + " " : "";
      images.push(...r.images);
      pageNumbers.push(...(r.pageNumbers || r.images.map((_, idx) => idx + 1)).map((p) => (typeof p === "number" ? p + offset : prefixLabel + p)));
      sourcePagesTotal += r.sourcePagesTotal || r.images.length;
      offenders.push(...r.offenders);
    }
    if (!images.length) return { ok: false, verdict: "INCOMPLETE", error: "no page images available to judge" };
    // Always enforce the <=10-page / <=2-call cap across all input types, including directories and combined manifests
    const pages = anyManifest && images.length <= 10 ? images.map((_, i) => i + 1) : selectPages(images.map((f) => statSync(f).size));
    const pagesJudgedNumbers = pages.map((p) => pageNumbers[p - 1]);
    const pagesSelected = pages.map((p) => images[p - 1]);
    const toRel = (p) => {
      try {
        const rel = relative(realpathSync(dir), realpathSync(p));
        return rel && !rel.startsWith("..") ? rel : p;
      } catch { return p; }
    };
    const writeKeepManifest = () => {
      const m = {
        ok: true,
        mode: renderOnly ? "render-only" : "eval",
        pages_total: images.length,
        source_pages_total: sourcePagesTotal,
        pages_rendered: images.map(toRel),
        pages_selected: pagesSelected.map(toRel),
        pages_selected_numbers: pagesJudgedNumbers,
        offenders,
        images_kept: dir,
      };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
      return m;
    };
    if (renderOnly) {
      const manifest = writeKeepManifest();
      return {
        ...manifest,
        pages_rendered: images,
        pages_selected: pagesSelected,
        manifest: join(dir, "manifest.json"),
        ...(keep ? {} : { cleanup_hint: "pass --keep <folder> to store renders in your workspace, or remove " + dir + " when done" }),
      };
    }
    if (keep) writeKeepManifest();
    let grades, fixes = [], modelVerdicts = [], model = "self", missingEvidence = [];
    if (hasGrades) {
      let own;
      try {
        const rawText = gradesFile === "-" ? readFileSync(0, "utf8") : readFileSync(gradesFile, "utf8");
        own = JSON.parse(rawText);
      } catch (e) { return { ok: false, model, error: "could not read grades file: " + e.message }; }
      if (!own || typeof own !== "object" || Array.isArray(own)) return { ok: false, model, error: "grades file must contain a JSON object" };
      const g = parseGrades(own.grades);
      if (!g.ok) return { ok: false, model, error: g.error };
      if (g.missingEvidence.length) {
        return {
          ok: false,
          model,
          verdict: "INCOMPLETE",
          error: "incomplete review: missing located evidence for " + g.missingEvidence.join(", "),
          missing_evidence: g.missingEvidence,
          grades: g.grades,
        };
      }
      grades = g.grades;
      fixes = Array.isArray(own.fixes) ? own.fixes.map(String) : [];
    } else {
      let askFn = ask;
      const realNetwork = !askFn;
      if (!askFn) {
        try {
          ({ askModel: askFn } = await import("../../../lib/models.mjs"));
        } catch (e) {
          return { ok: false, error: "shared model client unavailable (" + e.message + "); run --render-only --keep <dir> first, then pass the kept folder with --grades <mine.json>" };
        }
      }
      const results = [];
      const batchFixes = [];
      const missingSet = new Set();
      for (const group of batches(pages)) {
        const imgs = group.map((p) => {
          const filePath = images[p - 1];
          const buf = readFileSync(filePath);
          return { file: filePath, mediaType: imageType(buf, filePath, { strictMagic: realNetwork }), data: buf.toString("base64") };
        });
        const odd = imgs.find((i) => !i.mediaType);
        if (odd) return { ok: false, error: "unsupported image type: " + odd.file + " (use valid PNG, JPEG, GIF or WebP image bytes, or a PDF or HTML page)" };
        for (const i of imgs) delete i.file;
        const realPages = group.map((p) => pageNumbers[p - 1]);
        let r;
        try {
          r = await askFn(modelRoleOrId, buildPrompt(realPages, goal), { images: imgs, maxTokens: 4000, retries: 0 });
        } catch (e) {
          return {
            ok: false,
            error: e?.message || String(e),
            next: "set the provider API key, pass --model <id>, override GSKILLS_MODELS_FILE (keeping a non-empty panel array), or run --render-only --keep <dir> first and then grade that folder with --grades <mine.json>",
          };
        }
        if (!r.ok) return { ok: false, model: r.model, error: r.refused ? "the model declined: " + r.reason : r.error };
        const v = extractJsonObject(r.text);
        if (!v || typeof v !== "object") return { ok: false, model: r.model, error: "the model did not return valid JSON" };
        const g = parseGrades(v.grades);
        if (!g.ok) return { ok: false, model: r.model, error: g.error };
        for (const d of g.missingEvidence) missingSet.add(d);
        results.push(g.grades);
        batchFixes.push(Array.isArray(v.fixes) ? v.fixes.map(String) : []);
        modelVerdicts.push(String(v.verdict || ""));
        model = r.model;
      }
      grades = worstOf(results);
      missingEvidence = [...missingSet];
      fixes = interleave(batchFixes, 12);
      if (missingEvidence.length) {
        return {
          ok: false,
          model,
          verdict: "INCOMPLETE",
          error: "incomplete review: missing located evidence for " + missingEvidence.join(", "),
          missing_evidence: missingEvidence,
          grades,
          fixes,
        };
      }
    }
    return {
      ok: true,
      model,
      pages_judged: pagesSelected,
      pages_judged_numbers: pagesJudgedNumbers,
      pages_total: images.length,
      source_pages_total: sourcePagesTotal,
      grades,
      ...verdict(grades),
      model_verdicts: modelVerdicts,
      fixes: fixes.slice(0, 12),
      offenders,
      images_kept: keep ? dir : false,
    };
  } finally {
    if (!keepDir) rmSync(dir, { recursive: true, force: true });
  }
}

export function parseCliArgs(argv) {
  let goal, gradesFile, keep, model, mobile = false, renderOnly = false, noSandbox = false;
  const inputs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "--mobile") { mobile = true; continue; }
    if (a === "--render-only") { renderOnly = true; continue; }
    if (a === "--no-sandbox") { noSandbox = true; continue; }
    const eq = /^(--(?:goal|grades|keep|model))=(.*)$/.exec(a);
    if (eq) {
      const [, flag, val] = eq;
      if (!val.trim()) return { error: "blank value for " + flag };
      if (flag === "--goal") goal = val;
      else if (flag === "--grades") gradesFile = val;
      else if (flag === "--keep") keep = val;
      else model = val;
      continue;
    }
    if (a === "--goal" || a === "--grades" || a === "--keep" || a === "--model") {
      if (i + 1 >= argv.length) return { error: "missing value after " + a };
      const val = argv[i + 1];
      if (!val.trim() || val.startsWith("--")) return { error: "missing or option-like value after " + a + " (use " + a + "=<text> for values starting with --)" };
      i++;
      if (a === "--goal") goal = val;
      else if (a === "--grades") gradesFile = val;
      else if (a === "--keep") keep = val;
      else model = val;
      continue;
    }
    if (a.startsWith("-")) return { error: "unknown option: " + a };
    inputs.push(a);
  }
  if (!inputs.length) return { error: "missing input file or URL" };
  if (renderOnly && gradesFile !== undefined) {
    return { error: "--render-only cannot be combined with --grades; run --render-only --keep <dir> first, then grade the kept folder with --grades <file>" };
  }
  return { inputs, goal, gradesFile, keep, mobile, renderOnly, noSandbox, ...(model ? { model } : {}) };
}

const USAGE = "usage: design-eval.mjs <file.pdf | page.html | https://... | image.png | kept-run-dir ...> [--goal <what it is, for whom>] [--model <role-or-id>] [--keep <folder>] [--mobile] [--no-sandbox] [--render-only] [--grades <your-own-grades.json>]";

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help || parsed.error) {
    console.error(parsed.error ? parsed.error + "\n" + USAGE : USAGE);
    process.exit(2);
  }
  if (parsed.noSandbox && parsed.inputs.some((x) => /^https?:\/\//i.test(x))) {
    console.log(JSON.stringify({ ok: false, error: "--no-sandbox is restricted to trusted local HTML files, never external URLs" }, null, 2));
    process.exit(2);
  }
  designEval(parsed.inputs, { goal: parsed.goal, gradesFile: parsed.gradesFile, keep: parsed.keep, mobile: parsed.mobile, renderOnly: parsed.renderOnly, noSandbox: parsed.noSandbox, model: parsed.model }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(!r.ok ? 1 : r.mode === "render-only" || r.verdict === "SHIP" ? 0 : 3);
  }, (e) => {
    console.log(JSON.stringify({ ok: false, error: e.message }, null, 2));
    process.exit(1);
  });
}
