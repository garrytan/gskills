#!/usr/bin/env node
import { execFile } from "node:child_process";
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { unescape } from "node:querystring";
import { fileURLToPath } from "node:url";

const PDF_ENGINES = new Set(["typst", "weasyprint", "wkhtmltopdf", "xelatex", "lualatex", "pdflatex", "tectonic"]);
const FONT_FALLBACK = /font fallback list must not be empty/;
const FIXED_PANDOC = "3.8.3";
const STRICT_SECRET_NAME = /^(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|token|(?:client[_-]?)?secret|api[_-]?key|apikey|x-(?:amz|goog)-(?:signature|credential|security-token)|password|passwd|pwd|authorization|credentials?)$/i;
const GENERIC_SECRET_NAME = /^(?:key|auth|sig|signature)$/i;
const TEMPLATE_VALUE = /^(?:\$\{?|\{\{|:[a-z_]|<[a-z_]|YOUR_|REPLACE_|EXAMPLE_|REDACTED)/i;

function readEnv(name, { env = process.env } = {}) {
  const value = env[name];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function defaultRun(file, args, { timeoutMs }) {
  return new Promise((done) => execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr, timedOut: Boolean(err?.killed) })));
}

function stderrCause(stderr) {
  const lines = String(stderr).split("\n").map((l) => l.trim()).filter(Boolean);
  const causes = lines.filter((l) => /^(?:error\b|! )/i.test(l));
  const kept = [...new Set([...causes.slice(0, 5), ...lines.slice(-3)])].join(" | ");
  return kept.length > 1500 ? kept.slice(0, 1497) + "..." : kept;
}

async function defaultToPdf(inputPath, outputPath, { title, engine, timeoutMs = 120000, env = process.env, run = defaultRun } = {}) {
  if (!existsSync(inputPath)) return { ok: false, error: "input file not found: " + inputPath };
  const pdfEngine = engine || readEnv("GSKILLS_PDF_ENGINE", { env }) || "typst";
  if (!PDF_ENGINES.has(pdfEngine)) return { ok: false, error: "unknown PDF engine " + JSON.stringify(pdfEngine) + "; use one of " + [...PDF_ENGINES].join(", ") };
  const args = [resolve(inputPath), "--from=gfm", "--standalone", "--sandbox", "--pdf-engine=" + pdfEngine, "-o", resolve(outputPath)];
  if (title) args.push("--metadata", "title=" + title);
  const r = await run("pandoc", args, { timeoutMs });
  if (r.code === "ENOENT") return { ok: false, missing: "pandoc", error: "pandoc is not installed; install pandoc and " + pdfEngine + " to make PDFs" };
  if (r.timedOut) return { ok: false, error: "pandoc did not finish within " + timeoutMs + " ms" };
  if (r.code === 0) return { ok: true, path: resolve(outputPath), engine: pdfEngine };
  const failed = { ok: false, error: "pandoc exited with code " + r.code + (r.stderr ? ": " + stderrCause(r.stderr) : "") };
  if (!FONT_FALLBACK.test(String(r.stderr ?? ""))) return failed;
  const found = String((await run("pandoc", ["--version"], { timeoutMs: 10000 })).stdout ?? "").match(/^pandoc\S*\s+(\d[\w.]*)/m)?.[1];
  return { ...failed, pandocVersion: found ?? null, needsPandoc: FIXED_PANDOC, error: failed.error + ". This typst is newer than " + (found ? "pandoc " + found : "the installed pandoc") + " understands; pandoc " + FIXED_PANDOC + " or newer works with it. Upgrade pandoc, or set GSKILLS_PDF_ENGINE to another engine." };
}

function webUrlFromRemote(remote) {
  const r = String(remote || "").trim();
  if (/^ssh:\/\//i.test(r)) {
    try {
      const u = new URL(r);
      const p = u.pathname.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/+$/, "");
      return p ? "https://" + u.hostname + "/" + p : null;
    } catch { return null; }
  }
  let m = /^git@([^:/]+):(.+?)(?:\.git)?\/?$/.exec(r);
  if (m) return "https://" + m[1] + "/" + m[2];
  m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(r);
  if (m) return "https://" + m[1] + "/" + m[2];
  return null;
}

export function stripFrontmatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: String(text) };
  const data = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const rawVal = kv[2].trim();
    if (/^[|>][+-]?$/.test(rawVal)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === "")) {
        block.push(lines[++i].trim());
      }
      data[kv[1]] = block.filter(Boolean).join(" ").trim();
    } else {
      data[kv[1]] = rawVal.replace(/^["']|["']$/g, "");
    }
  }
  return { data, body: String(text).slice(m[0].length) };
}

function stripInlineMarkdown(heading) {
  // Split out inline code spans so literal underscores/asterisks inside code are preserved.
  const parts = String(heading).split(/(`[^`]+`)/g);
  return parts.map((seg) => {
    if (seg.startsWith("`") && seg.endsWith("`") && seg.length >= 2) return seg.slice(1, -1);
    return seg
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|~~|\*)/g, "")
      .replace(/(^|[^\p{L}\p{N}])__+(?=[^\s])|(?<=[^\s])__+(?=$|[^\p{L}\p{N}])/gu, "$1")
      .replace(/(^|[^\p{L}\p{N}])_(?=[^\s_])|(?<=[^\s_])_(?=$|[^\p{L}\p{N}])/gu, "$1");
  }).join("");
}

export function slugify(heading) {
  return stripInlineMarkdown(heading).trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

function walkOutsideFences(body, onLine) {
  let fence = null;
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (f) {
      if (!fence) {
        fence = f[1];
        onLine(line, i, true);
        continue;
      }
      if (f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) {
        fence = null;
        onLine(line, i, true);
        continue;
      }
    }
    onLine(line, i, Boolean(fence));
  }
}

function transformOutsideInlineCode(text, fn) {
  let out = "";
  let i = 0;
  let plainStart = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let tickEnd = i;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd++;
      const ticks = text.slice(i, tickEnd);
      const close = text.indexOf(ticks, tickEnd);
      if (close >= 0) {
        if (i > plainStart) out += fn(text.slice(plainStart, i));
        out += text.slice(i, close + ticks.length);
        i = close + ticks.length;
        plainStart = i;
        continue;
      }
      i = tickEnd;
      continue;
    }
    i++;
  }
  if (plainStart < text.length) out += fn(text.slice(plainStart));
  return out;
}

function transformOutsideCode(body, fn) {
  const segments = [];
  let buf = [];
  let curFenced = null;
  walkOutsideFences(body, (line, _i, fenced) => {
    if (curFenced === null) { curFenced = fenced; buf = [line]; return; }
    if (fenced === curFenced) { buf.push(line); return; }
    segments.push({ fenced: curFenced, text: buf.join("\n") });
    curFenced = fenced;
    buf = [line];
  });
  if (buf.length) segments.push({ fenced: curFenced, text: buf.join("\n") });
  return segments.map((s) => (s.fenced ? s.text : transformOutsideInlineCode(s.text, fn))).join("\n");
}

function firstHeading(body) {
  let found = null;
  walkOutsideFences(body, (line, _i, fenced) => {
    if (found !== null || fenced) return;
    const m = line.match(/^#\s+(.+)$/);
    if (m) found = m[1].trim();
  });
  return found;
}

function stripFirstH1(body) {
  let stripped = false;
  const out = [];
  walkOutsideFences(body, (line, _i, fenced) => {
    if (!stripped && !fenced && /^#\s+.+$/.test(line)) { stripped = true; return; }
    out.push(line);
  });
  return out.join("\n");
}

function demote(body) {
  const out = [];
  walkOutsideFences(body, (line, _i, fenced) => {
    if (!fenced) out.push(line.replace(/^(#{1,5})(\s)/, "#$1$2"));
    else out.push(line);
  });
  return out.join("\n");
}

export function readFolder(dir, { includeSources = false } = {}) {
  let rootReal;
  try { rootReal = realpathSync(dir); } catch { return { ok: false, error: "compendium folder not found: " + dir }; }
  const confinedFile = (p) => {
    let real;
    try { real = realpathSync(p); } catch { return { ok: false, error: "unreadable path: " + p }; }
    if (real !== rootReal && !real.startsWith(rootReal + sep)) return { ok: false, error: "path escapes compendium folder via symlink: " + p };
    let st;
    try { st = statSync(real); } catch { return { ok: false, error: "unreadable path: " + p }; }
    if (!st.isFile()) return { ok: false, skip: true };
    return { ok: true, real };
  };
  const pick = (names) => names.map((n) => join(dir, n)).find((p) => existsSync(p));
  const main = pick(["compendium.md", "COMPENDIUM.md"]);
  if (!main) return { ok: false, error: "no compendium.md in " + dir };
  const mainCheck = confinedFile(main);
  if (!mainCheck.ok) return { ok: false, error: mainCheck.error || "compendium.md is not a regular file: " + main };
  const parts = [];
  for (const sub of includeSources ? ["summaries", "sources"] : ["summaries"]) {
    const subPath = join(dir, sub);
    if (!existsSync(subPath)) continue;
    let subReal;
    try { subReal = realpathSync(subPath); } catch { return { ok: false, error: "unreadable folder: " + subPath }; }
    if (subReal !== rootReal && !subReal.startsWith(rootReal + sep)) return { ok: false, error: "folder escapes compendium directory via symlink: " + sub };
    if (!statSync(subReal).isDirectory()) continue;
    for (const f of readdirSync(subReal).filter((x) => x.endsWith(".md")).sort()) {
      const check = confinedFile(join(subReal, f));
      if (check.skip) continue;
      if (!check.ok) return { ok: false, error: check.error };
      parts.push({ sub, file: f, key: f.replace(/\.md$/, "") });
    }
  }
  return { ok: true, main, parts };
}

function isSecretParam(n, v) {
  const val = String(v || "").trim();
  if (!val || TEMPLATE_VALUE.test(val)) return false;
  if (STRICT_SECRET_NAME.test(n)) return true;
  if (GENERIC_SECRET_NAME.test(n) && val.length >= 16) return true;
  return false;
}

export function carriesLogin(url) {
  let u;
  try { u = new URL(String(url).replace(/[.,;:!?'")\]`]+$/, "")); } catch { return false; }
  if (u.username || u.password) return true;
  const pairs = [...u.searchParams, ...(u.hash.includes("=") ? new URLSearchParams(u.hash.slice(1)) : [])];
  return pairs.some(([n, v]) => isSecretParam(n, v));
}

function textHasLogin(text) {
  return [...String(text || "").matchAll(/[a-z][a-z0-9+.-]*:\/\/(?:[^\s)<>"'`\/]*\[[^\]\s]+\][^\s)<>"'\]`]*|[^\s)<>"'\]`]+)/gi)].some((m) => carriesLogin(m[0]));
}

function headingsOf(body) {
  const out = [];
  walkOutsideFences(body, (line, _i, fenced) => {
    if (fenced) return;
    const h = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (h) out.push(h[1]);
  });
  return out;
}

function idsFor(texts, counts = new Map()) {
  return texts.map((t) => {
    const base = slugify(t);
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    return n ? base + "-" + n : base;
  });
}

export function buildDocument(dir, { title, includeSources = false, notesBase = null } = {}) {
  const folder = readFolder(dir, { includeSources });
  if (!folder.ok) return folder;
  const slug = basename(resolve(dir));
  const main = stripFrontmatter(readFileSync(folder.main, "utf8"));
  const docTitle = title || main.data.title || firstHeading(main.body) || slug;
  const pages = [{ key: "compendium", isSynthesis: true, label: "Synthesis", own: main.body, url: main.data.source_url || main.data.url || "", rawTitle: main.data.title || "" }];
  for (const p of folder.parts) {
    const { data, body } = stripFrontmatter(readFileSync(join(dir, p.sub, p.file), "utf8"));
    const label = (p.sub === "sources" ? "Source text " : "Source ") + p.key.split("-")[0] + ": " + (data.title || firstHeading(body) || p.key);
    pages.push({ key: p.sub + "/" + p.key, isSynthesis: false, label, own: body, url: data.source_url || data.url || "", rawTitle: data.title || "", file: p.sub + "/" + p.file });
  }
  const loginPages = [];
  if (title && textHasLogin(title)) loginPages.push("--title");
  for (const pg of pages) {
    const name = pg.file || "compendium.md";
    if ((pg.url && carriesLogin(pg.url)) || textHasLogin(pg.rawTitle) || textHasLogin(pg.label) || textHasLogin(pg.own)) {
      if (!loginPages.includes(name)) loginPages.push(name);
    }
  }
  if (loginPages.length) return { ok: false, error: "a link carries a login (a user name, password or token); remove it and export again. Pages: " + loginPages.join(", "), login: loginPages };
  const delinked = [], images = [];
  const bare = (u) => u.replace(/^<|>$/g, "").replace(/^https?:\/\/(?:www\.)?|^www\./i, "").replace(/\.git$/i, "").toLowerCase();
  const inNotes = (u) => { if (!notesBase) return false; const b = bare(u), root = bare(notesBase).replace(/\/+$/, ""); return b === root || /^[/?#]/.test(b.slice(root.length)) && b.startsWith(root); };
  const stripNotesFromLabel = (str, pg) => {
    if (!notesBase) return str;
    const note = (u) => { delinked.push((pg.file || "compendium.md") + ": " + u.replace(/^<|>$/g, "")); return ""; };
    return str
      .replace(/\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (all, t, raw) => (inNotes(raw.replace(/^<|>$/g, "")) ? (note(raw), t) : all))
      .replace(/<([a-z][a-z0-9+.-]*:[^\s<>]+)>|(?:https?:\/\/|www\.)[^\s<>()\]]*[^\s<>()\].,;:!?'"]/gi, (all, auto) => (inNotes(auto || all) ? note(auto || all) : all))
      .replace(/\s{2,}/g, " ")
      .trim();
  };
  const safeTitle = (notesBase ? stripNotesFromLabel(docTitle, pages[0]) : docTitle) || slug;
  for (const pg of pages) {
    if (notesBase) pg.label = stripNotesFromLabel(pg.label, pg) || pg.key;
  }
  const counts = new Map();
  idsFor([safeTitle, "Contents"], counts);
  for (const pg of pages) {
    const own = stripFirstH1(pg.own);
    pg.body = demote(own);
    const h1 = firstHeading(pg.own);
    const local = idsFor([...(h1 ? [h1] : []), ...headingsOf(own)]);
    const global = idsFor([pg.label, ...headingsOf(pg.body)], counts);
    pg.anchor = global[0];
    pg.map = new Map();
    if (h1) pg.map.set(local.shift(), pg.anchor);
    local.forEach((id, i) => { if (!pg.map.has(id)) pg.map.set(id, global[i + 1]); });
  }
  const byKey = new Map();
  for (const pg of pages) {
    byKey.set(pg.key, pg);
    if (pg.isSynthesis) byKey.set("COMPENDIUM", pg);
  }
  const missing = [];
  const section = (pg, frag, where) => {
    if (!frag) return pg.anchor ?? null;
    const a = pg.map.get(frag) ?? pg.map.get(slugify(unescape(frag)));
    if (!a) missing.push(where + "#" + frag);
    return a ?? null;
  };
  const target = (raw, here) => {
    const [path, frag] = raw.replace(/^<|>$/g, "").split("#");
    if (!path) return section(here, frag, here.key ?? "compendium");
    const t = path.replace(/\.md$/i, "").replace(/^\.\/+/, "");
    const sibling = !here.isSynthesis && here.key ? here.key.split("/")[0] + "/" + t : null;
    for (const prefix of ["research/" + slug + "/", "../", ""]) {
      if (!t.startsWith(prefix)) continue;
      const candidate = t.slice(prefix.length);
      const pg = byKey.get(candidate) ?? byKey.get(candidate.toLowerCase()) ?? (prefix === "" && sibling ? byKey.get(sibling) : undefined);
      if (pg) return frag ? section(pg, frag, pg.key) : pg.anchor;
    }
    return null;
  };
  const dropImage = (here, text, where) => {
    images.push((here.file || "compendium.md") + ": " + where);
    return "*[Image not included" + (text ? ": " + text : "") + "]*";
  };
  const rewritePlain = (md, here) => md
    .replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (all, text, ref) => dropImage(here, text, "[" + (ref || text) + "]"))
    .replace(/(!?)\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (all, bang, text, raw) => {
      if (bang) return dropImage(here, text, raw.replace(/^<|>$/g, "").split(/[?#]/)[0]);
      const plain = raw.replace(/^<|>$/g, "");
      if (/^(https?:|mailto:)/i.test(plain) && !inNotes(plain)) return all;
      const anchor = /^(https?:|mailto:)/i.test(plain) ? null : target(raw, here);
      if (anchor) return "[" + text + "](#" + anchor + ")";
      delinked.push((here.file || "compendium.md") + ": " + plain);
      return text;
    });
  const refDefPages = new Map();
  for (const pg of pages) {
    const seenOnPage = new Set();
    walkOutsideFences(pg.body, (line, _i, fenced) => {
      if (fenced) return;
      const def = line.match(/^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]*)>|(\S+))/);
      if (!def) return;
      const k = def[1].toLowerCase();
      if (!seenOnPage.has(k)) {
        seenOnPage.add(k);
        refDefPages.set(k, (refDefPages.get(k) || 0) + 1);
      }
    });
  }
  const rewriteRefDefsAndNotes = (md, here, pageIdx) => {
    const removedRefs = new Set();
    const renamedRefs = new Map();
    const note = (u) => { delinked.push((here.file || "compendium.md") + ": " + u.replace(/^<|>$/g, "")); return ""; };
    const rewrittenDefs = [];
    walkOutsideFences(md, (line, _i, fenced) => {
      if (fenced) { rewrittenDefs.push(line); return; }
      const def = line.match(/^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]*)>|(\S+))([ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/);
      if (!def) { rewrittenDefs.push(line); return; }
      const label = def[1], rawTarget = def[2] ?? def[3], titlePart = def[4] || "";
      const key = label.toLowerCase();
      if (inNotes(rawTarget)) {
        removedRefs.add(key);
        note(rawTarget);
        return;
      }
      const outLabel = (refDefPages.get(key) || 0) > 1 ? "p" + pageIdx + "-" + label : label;
      if (outLabel !== label) renamedRefs.set(key, outLabel);
      if (/^(https?:|mailto:)/i.test(rawTarget)) {
        const destPart = def[2] !== undefined ? "<" + def[2] + ">" : def[3];
        rewrittenDefs.push("[" + outLabel + "]: " + destPart + titlePart);
        return;
      }
      const anchor = target(rawTarget, here);
      if (anchor) { rewrittenDefs.push("[" + outLabel + "]: #" + anchor + titlePart); return; }
      removedRefs.add(key);
      delinked.push((here.file || "compendium.md") + ": " + rawTarget);
    });
    const afterDefs = rewrittenDefs.join("\n");
    return transformOutsideCode(afterDefs, (chunk) => {
      let s = chunk;
      if (removedRefs.size || renamedRefs.size) {
        s = s.replace(/\[([^\]]+)\](?:\[([^\]]*)\])?(?![(:])/g, (all, text, ref) => {
          const key = (ref || text).toLowerCase();
          if (removedRefs.has(key)) return text;
          const next = renamedRefs.get(key);
          if (next) return "[" + text + "][" + next + "]";
          return all;
        });
      }
      if (notesBase) {
        s = s.replace(/<([a-z][a-z0-9+.-]*:[^\s<>]+)>|(?:https?:\/\/|www\.)[^\s<>()\]]*[^\s<>()\].,;:!?'"]/gi, (all, auto) => (inNotes(auto || all) ? note(auto || all) : all));
      }
      return s;
    });
  };
  const processBody = (md, here, pageIdx) => rewriteRefDefsAndNotes(transformOutsideCode(md, (chunk) => rewritePlain(chunk, here)), here, pageIdx);
  const out = ["# " + safeTitle, "", "## Contents", ""];
  for (const pg of pages) out.push("- [" + pg.label + "](#" + pg.anchor + ")");
  out.push("");
  for (let pi = 0; pi < pages.length; pi++) {
    const pg = pages[pi];
    out.push("## " + pg.label, "");
    if (pg.url && inNotes(pg.url)) delinked.push((pg.file || "compendium.md") + ": " + pg.url);
    else if (pg.url) out.push("Original: <" + pg.url + ">", "");
    out.push(processBody(pg.body, pg, pi).trim(), "");
  }
  const markdown = out.join("\n");
  if (textHasLogin(markdown)) {
    return { ok: false, error: "the assembled Markdown contains a login or token URL; remove it and export again", login: ["assembled-markdown"] };
  }
  return { ok: true, title: safeTitle, markdown, sections: pages.length - 1, delinked: [...new Set(delinked)], images, broken: [...new Set([...brokenAnchors(markdown), ...missing])] };
}

export function brokenAnchors(markdown) {
  const ids = new Set(idsFor(headingsOf(markdown)));
  const broken = [];
  transformOutsideCode(markdown, (chunk) => {
    for (const m of chunk.matchAll(/\]\(#([^)\s]+)\)/g)) if (!ids.has(m[1])) broken.push(m[1]);
    for (const m of chunk.matchAll(/^ {0,3}\[[^\]]+\]:[ \t]*#([^\s]+)/gm)) if (!ids.has(m[1])) broken.push(m[1]);
    return chunk;
  });
  return [...new Set(broken)];
}

export async function exportCompendium(dir, { out, title, includeSources = false, formats = ["pdf", "docx"], overwrite = false, notesRepo, noNotesRepo = false, run = defaultRun, toPdf = defaultToPdf, rename = renameSync, restoreRename = renameSync, timeoutMs = 300000 } = {}) {
  let notesBase = null;
  if (notesRepo !== undefined && notesRepo !== null) {
    notesBase = webUrlFromRemote(String(notesRepo)) ?? (/^https?:\/\/[^\s/]+\/\S+$/i.test(String(notesRepo)) ? String(notesRepo) : null);
    if (!notesBase) return { ok: false, error: "--notes-repo needs the notes repository's web address (https://...) or its git remote; nothing was written" };
  }
  if (!notesBase && !noNotesRepo) {
    const tracked = await run("git", ["-C", resolve(dir), "ls-files", "--", "."], { timeoutMs: 10000 });
    const remote = tracked.code === 0 && String(tracked.stdout).trim() ? await run("git", ["-C", resolve(dir), "config", "--get", "remote.origin.url"], { timeoutMs: 10000 }) : { code: 1 };
    notesBase = remote.code === 0 ? webUrlFromRemote(String(remote.stdout)) : null;
    const pass = "pass --notes-repo <its web address>, or --no-notes-repo if the notes are not in any repository";
    if (!notesBase && remote.code === 0) return { ok: false, error: "the folder's git remote isn't an address this script can read, so links into the notes repository can't be removed; " + pass };
    if (!notesBase) return { ok: false, error: "can't tell which notes repository this folder came from (it isn't tracked in a git repository with a remote named origin), so links into it can't be removed; " + pass };
  }
  const doc = buildDocument(dir, { title, includeSources, notesBase });
  if (!doc.ok) return doc;
  if (doc.broken.length) return { ok: false, error: "links point at sections that do not exist: " + doc.broken.join(", "), broken: doc.broken };
  const base = resolve(out || join(dir, "export", basename(resolve(dir)) + "-compendium"));
  const wanted = ["md", ...formats];
  const existing = wanted.map((ext) => base + "." + ext).filter((f) => existsSync(f));
  if (existing.length && !overwrite) return { ok: false, error: "output already exists: " + existing.map((f) => basename(f)).join(", ") + "; pick a new --out, or pass --overwrite if the user agreed to replace it" };
  mkdirSync(dirname(base), { recursive: true });
  const stage = mkdtempSync(join(dirname(base), ".export-"));
  let preserveStage = false;
  try {
    const staged = (ext) => join(stage, basename(base) + "." + ext);
    const backup = (ext) => join(stage, "backup-" + basename(base) + "." + ext);
    writeFileSync(staged("md"), doc.markdown);
    const errors = [];
    if (formats.includes("pdf")) {
      const r = await toPdf(staged("md"), staged("pdf"), { title: doc.title, timeoutMs, run });
      if (!r.ok || !existsSync(staged("pdf"))) errors.push("PDF: " + (r.error || "no file was written"));
    }
    if (formats.includes("docx")) {
      const r = await run("pandoc", [staged("md"), "--from=gfm", "--to=docx", "--sandbox", "--metadata", "title=" + doc.title, "-o", staged("docx")], { timeoutMs });
      if (r.timedOut) errors.push("Word: pandoc did not finish within " + timeoutMs + " ms");
      else if (r.code !== 0 || !existsSync(staged("docx"))) {
        const cause = r.stderr ? ": " + stderrCause(r.stderr) : "";
        errors.push("Word: " + (r.code === "ENOENT" ? "pandoc is not installed" : "pandoc exited with code " + r.code + cause));
      }
    }
    if (errors.length) return { ok: false, files: {}, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors };
    const pubLock = base + ".export.lock";
    let lockFd = null;
    const reclaimLock = pubLock + ".reclaim";
    for (let attempt = 0; attempt < 40; attempt++) {
      try { lockFd = openSync(pubLock, "wx", 0o600); break; } catch (e) {
        if (e.code !== "EEXIST") throw e;
        try {
          if (Date.now() - statSync(pubLock).mtimeMs > 30000) {
            let rfd = null;
            try {
              rfd = openSync(reclaimLock, "wx", 0o600);
              if (Date.now() - statSync(pubLock).mtimeMs > 30000) rmSync(pubLock, { force: true });
            } catch {} finally {
              if (rfd !== null) { try { closeSync(rfd); } catch {} rmSync(reclaimLock, { force: true }); }
            }
          }
        } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    if (lockFd === null) {
      return { ok: false, files: {}, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors: ["another export is publishing to " + base + "; retry after it finishes"] };
    }
    const backedUp = [];
    const committed = [];
    try {
      for (const ext of wanted) {
        const dest = base + "." + ext;
        if (existsSync(dest)) {
          if (statSync(dest).isDirectory()) {
            return { ok: false, files: {}, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors: ["destination is a directory, not a file: " + dest] };
          }
          if (!overwrite) {
            return { ok: false, files: {}, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors: ["output appeared before publish: " + basename(dest) + "; pick a new --out, or pass --overwrite if the user agreed to replace it"] };
          }
        }
      }
      if (overwrite) {
        for (const ext of wanted) {
          const dest = base + "." + ext;
          if (existsSync(dest)) { renameSync(dest, backup(ext)); backedUp.push(ext); }
        }
      }
      const files = {};
      for (const ext of wanted) {
        const dest = base + "." + ext;
        if (!overwrite && rename === renameSync) {
          try {
            linkSync(staged(ext), dest);
            rmSync(staged(ext), { force: true });
          } catch (linkErr) {
            if (linkErr.code === "EEXIST") {
              throw new Error("output appeared before publish: " + basename(dest) + "; pick a new --out, or pass --overwrite if the user agreed to replace it");
            }
            if (linkErr.code === "EXDEV" || linkErr.code === "EPERM" || linkErr.code === "ENOTSUP") {
              if (existsSync(dest)) throw new Error("output appeared before publish: " + basename(dest));
              rename(staged(ext), dest);
            } else {
              throw linkErr;
            }
          }
        } else {
          rename(staged(ext), dest);
        }
        committed.push(ext);
        files[ext === "md" ? "markdown" : ext] = dest;
      }
      return { ok: true, files, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors };
    } catch (publishErr) {
      for (const ext of committed) { try { rmSync(base + "." + ext, { force: true }); } catch {} }
      const restoreErrors = [];
      for (const ext of backedUp) {
        try { restoreRename(backup(ext), base + "." + ext); } catch (re) { restoreErrors.push(ext + ": " + re.message); }
      }
      if (restoreErrors.length) {
        preserveStage = true;
        return {
          ok: false,
          rolledBack: false,
          recoveryDir: stage,
          restoreErrors,
          files: {},
          sections: doc.sections,
          delinked: doc.delinked,
          images: doc.images,
          errors: ["publish failed (" + publishErr.message + ") and rollback could not restore all previous files (" + restoreErrors.join("; ") + "); backups were preserved in " + stage],
        };
      }
      return { ok: false, rolledBack: true, files: {}, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors: ["publish failed (rolled back previous files): " + publishErr.message] };
    } finally {
      if (lockFd !== null) {
        try { closeSync(lockFd); } catch {}
        try { rmSync(pubLock, { force: true }); } catch {}
      }
    }
  } finally {
    if (!preserveStage) rmSync(stage, { recursive: true, force: true });
  }
}

export function parseCliArgs(args) {
  const o = { includeSources: false, overwrite: false, noNotesRepo: false, pdf: false, docx: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => {
      if (i + 1 >= args.length || /^--/.test(args[i + 1])) throw new Error(a + " needs a value");
      return args[++i];
    };
    if (a === "--dir") o.dir = next();
    else if (a === "--out") o.out = next();
    else if (a === "--title") o.title = next();
    else if (a === "--notes-repo") o.notesRepo = next();
    else if (a === "--sources") o.includeSources = true;
    else if (a === "--pdf") o.pdf = true;
    else if (a === "--docx") o.docx = true;
    else if (a === "--overwrite") o.overwrite = true;
    else if (a === "--no-notes-repo") o.noNotesRepo = true;
    else throw new Error("unknown option " + a);
  }
  if (!o.dir) throw new Error("missing --dir");
  if (o.notesRepo && o.noNotesRepo) throw new Error("pass either --notes-repo or --no-notes-repo, not both");
  o.formats = o.pdf && !o.docx ? ["pdf"] : o.docx && !o.pdf ? ["docx"] : ["pdf", "docx"];
  return o;
}

const USAGE = "usage: export.mjs --dir <research folder> [--out <basepath>] [--title text] [--sources] [--pdf | --docx] [--overwrite] [--notes-repo <url> | --no-notes-repo]";

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); process.exit(0); }
  let o;
  try { o = parseCliArgs(argv); } catch (e) {
    console.error(e.message + "\n" + USAGE);
    process.exit(2);
  }
  const r = await exportCompendium(o.dir, { out: o.out, title: o.title, includeSources: o.includeSources, formats: o.formats, overwrite: o.overwrite, notesRepo: o.notesRepo, noNotesRepo: o.noNotesRepo });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
