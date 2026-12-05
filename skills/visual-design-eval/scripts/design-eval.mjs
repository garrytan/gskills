#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { askModel } from "../../../lib/models.mjs";
import { screenshot } from "../../../lib/browser.mjs";

export const DIMENSIONS = ["grid", "hierarchy", "rhythm", "micro_typography", "color_restraint", "texture", "craft", "genre_integrity"];
const FIRST_GLANCE = ["grid", "hierarchy", "texture"];
const POINTS = { "A+": 4.3, A: 4, "A-": 3.7, "B+": 3.3, B: 3, "B-": 2.7, "C+": 2.3, C: 2, "C-": 1.7, "D+": 1.3, D: 1, "D-": 0.7, F: 0 };

const BY_EXT = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

export function imageType(buf, name = "") {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return BY_EXT[extname(name).toLowerCase()] || null;
}

export function selectPages(sizes, max = 8) {
  const n = sizes.length;
  if (n <= 10) return sizes.map((_, i) => i + 1);
  const picked = new Set([1, n]);
  const byDensity = sizes.map((s, i) => [s, i + 1]).sort((a, b) => b[0] - a[0]);
  for (const [, p] of byDensity) { if (picked.size >= Math.min(max, 2 + Math.ceil((max - 2) / 2))) break; picked.add(p); }
  for (let k = 1; picked.size < max && k < n; k++) picked.add(Math.round((k * n) / max) || 1);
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
  return [
    "You are a demanding design director trained in Swiss typography. Judge only the visual craft of these rendered pages, not the writing.",
    goal ? "What the document is and who it is for: " + goal : "",
    "The images are pages " + pages.join(", ") + ", in that order.",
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

export function parseGrades(raw) {
  const grades = {};
  for (const d of DIMENSIONS) {
    const g = raw?.[d];
    const grade = String(typeof g === "object" && g ? g.grade : g || "").trim().toUpperCase();
    if (!Object.hasOwn(POINTS, grade)) return { ok: false, error: "missing or invalid grade for " + d };
    grades[d] = { grade, evidence: String(g?.evidence || "") };
  }
  return { ok: true, grades };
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

export async function rasterize(input, dir, { run = defaultRun, shoot = screenshot, mobile = false } = {}) {
  const ext = extname(input).toLowerCase();
  if (/^https?:\/\//i.test(input) && /\.pdf$/i.test(new URL(input).pathname)) throw new Error("download the PDF and pass the file, so its pages are read rather than a browser's viewer");
  if (ext === ".pdf") {
    const info = await run("pdfinfo", [input]);
    const total = Number(String(info.stdout || "").match(/^Pages:\s+(\d+)/m)?.[1] || 0);
    const r = await run("pdftoppm", ["-png", "-r", "100", "-l", total > 60 ? "59" : "60", input, join(dir, "page")]);
    if (r.code === "ENOENT") throw new Error("pdftoppm (poppler) is not installed; install poppler, or export the pages as images and pass those");
    if (r.code !== 0) throw new Error("pdftoppm could not read the PDF");
    if (total > 60) await run("pdftoppm", ["-png", "-r", "100", "-f", String(total), "-l", String(total), input, join(dir, "zlast")]);
    const text = await run("pdftotext", ["-layout", "-l", "60", input, "-"]);
    const files = readdirSync(dir).filter((f) => f.endsWith(".png")).sort().map((f) => join(dir, f));
    return { images: files, offenders: text.code === 0 ? textOffenders(String(text.stdout)) : [] };
  }
  if (ext === ".html" || ext === ".htm" || /^https?:\/\//i.test(input)) {
    const shots = [[1280, 2000, "desktop"], ...(mobile ? [[390, 1600, "phone"]] : [])];
    const images = [];
    for (const [width, height, name] of shots) {
      const out = join(dir, name + ".png");
      const r = await shoot(input, out, { width, height });
      if (!r.ok) throw new Error("could not capture the page: " + r.error);
      images.push(out);
    }
    return { images, offenders: [] };
  }
  return { images: [input], offenders: [] };
}

export async function designEval(inputs, { goal, gradesFile, keep, mobile, ask = askModel, run, shoot } = {}) {
  for (const input of inputs) {
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s/?#]*@/i.test(input)) throw new Error("the page address carries a login; remove it and open a page that needs no sign-in");
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input) && !/^https?:\/\//i.test(input)) throw new Error("only http and https page addresses are supported");
  }
  if (keep) mkdirSync(resolve(keep), { recursive: true });
  const dir = keep ? mkdtempSync(join(resolve(keep), "run-")) : mkdtempSync(join(tmpdir(), "design-eval-"));
  try {
    let images = [], offenders = [];
    for (const [i, input] of inputs.entries()) {
      if (!/^https?:\/\//i.test(input) && !existsSync(input)) throw new Error("not found: " + input);
      const sub = join(dir, String(i + 1));
      mkdirSync(sub, { recursive: true });
      const r = await rasterize(input, sub, { run, shoot, mobile });
      images.push(...r.images);
      offenders.push(...r.offenders);
    }
    const pages = selectPages(images.map((f) => statSync(f).size));
    let grades, fixes = [], modelVerdicts = [], model = "self";
    if (gradesFile) {
      const own = JSON.parse(readFileSync(gradesFile, "utf8"));
      const g = parseGrades(own.grades);
      if (!g.ok) return { ok: false, error: g.error };
      grades = g.grades; fixes = own.fixes || [];
    } else {
      const results = [];
      for (const group of batches(pages)) {
        const imgs = group.map((p) => { const buf = readFileSync(images[p - 1]); return { file: images[p - 1], mediaType: imageType(buf, images[p - 1]), data: buf.toString("base64") }; });
        const odd = imgs.find((i) => !i.mediaType);
        if (odd) return { ok: false, error: "unsupported image type: " + odd.file + " (use PNG, JPEG, GIF or WebP, or a PDF or HTML page)" };
        for (const i of imgs) delete i.file;
        const r = await ask("vision", buildPrompt(group, goal), { images: imgs, maxTokens: 4000, retries: 0 });
        if (!r.ok) return { ok: false, model: r.model, error: r.refused ? "the model declined: " + r.reason : r.error };
        const m = String(r.text).match(/\{[\s\S]*\}/);
        let v;
        try { v = JSON.parse(m ? m[0] : ""); } catch { return { ok: false, model: r.model, error: "the model did not return valid JSON" }; }
        const g = parseGrades(v.grades);
        if (!g.ok) return { ok: false, model: r.model, error: g.error };
        results.push(g.grades);
        fixes.push(...(Array.isArray(v.fixes) ? v.fixes.map(String) : []));
        modelVerdicts.push(String(v.verdict || ""));
        model = r.model;
      }
      grades = worstOf(results);
    }
    return { ok: true, model, pages_judged: pages.map((p) => images[p - 1]), pages_total: images.length, grades, ...verdict(grades), model_verdicts: modelVerdicts, fixes: fixes.slice(0, 12), offenders, images_kept: keep ? dir : false };
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const flag = (k) => { const i = args.indexOf(k); return i >= 0 ? (args.splice(i, 1), true) : false; };
  const goal = opt("--goal"), gradesFile = opt("--grades"), keep = opt("--keep"), mobile = flag("--mobile");
  if (!args.length) { console.error("usage: design-eval.mjs <file.pdf | page.html | https://... | image.png ...> [--goal <what it is, for whom>] [--keep <folder for page images>] [--mobile] [--grades <your-own-grades.json>]"); process.exit(2); }
  designEval(args, { goal, gradesFile, keep, mobile }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(!r.ok ? 1 : r.verdict === "SHIP" ? 0 : 3);
  }, (e) => { console.error(e.message); process.exit(1); });
}
