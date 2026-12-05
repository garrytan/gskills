#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { unescape } from "node:querystring";
import { fileURLToPath } from "node:url";
import { markdownToPdf } from "../../../lib/pdf.mjs";
import { webUrlFromRemote } from "../../../lib/note-links.mjs";

function defaultRun(file, args, { timeoutMs }) {
  return new Promise((done) => execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr, timedOut: Boolean(err?.killed) })));
}

export function stripFrontmatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: String(text) };
  const data = {};
  for (const line of m[1].split("\n")) { const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/); if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, ""); }
  return { data, body: String(text).slice(m[0].length) };
}

export function slugify(heading) {
  return String(heading).trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

function firstHeading(body) {
  const m = body.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : null;
}

function demote(body) {
  return body.replace(/^(#{1,5})(\s)/gm, "#$1$2");
}

export function readFolder(dir, { includeSources = false } = {}) {
  const pick = (names) => names.map((n) => join(dir, n)).find((p) => existsSync(p));
  const main = pick(["compendium.md", "COMPENDIUM.md"]);
  if (!main) return { ok: false, error: "no compendium.md in " + dir };
  const list = (sub) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).filter((f) => f.endsWith(".md")).sort().map((f) => ({ sub, file: f, key: f.replace(/\.md$/, "") })) : []);
  const parts = [...list("summaries"), ...(includeSources ? list("sources") : [])];
  return { ok: true, main, parts };
}

const SECRET_NAME = /^(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|token|(?:client[_-]?)?secret|api[_-]?key|apikey|key|sig|signature|x-(?:amz|goog)-(?:signature|credential|security-token)|password|passwd|pwd|auth|authorization|credentials?)$/i;

export function carriesLogin(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.username || u.password) return true;
  const pairs = [...u.searchParams, ...(u.hash.includes("=") ? new URLSearchParams(u.hash.slice(1)) : [])];
  return pairs.some(([n, v]) => v && SECRET_NAME.test(n));
}

function headingsOf(body) {
  const out = [];
  let fence = null;
  for (const line of body.split("\n")) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (f) { if (!fence) fence = f[1]; else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; continue; }
    if (fence) continue;
    const h = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (h) out.push(h[1]);
  }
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
  const pages = [{ key: null, label: "Synthesis", own: main.body, url: "" }];
  for (const p of folder.parts) {
    const { data, body } = stripFrontmatter(readFileSync(join(dir, p.sub, p.file), "utf8"));
    const label = (p.sub === "sources" ? "Source text " : "Source ") + p.key.split("-")[0] + ": " + (data.title || firstHeading(body) || p.key);
    pages.push({ key: p.sub + "/" + p.key, label, own: body, url: data.source_url || data.url || "", file: p.sub + "/" + p.file });
  }
  const loginPages = pages.filter((pg) => (pg.url && carriesLogin(pg.url)) || [...pg.own.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s)<>"'\]]+/gi)].some((m) => carriesLogin(m[0]))).map((pg) => pg.file || "compendium.md");
  if (loginPages.length) return { ok: false, error: "a link carries a login (a user name, password or token); remove it and export again. Pages: " + loginPages.join(", "), login: loginPages };
  const counts = new Map();
  idsFor([docTitle, "Contents"], counts);
  for (const pg of pages) {
    const own = pg.own.replace(/^#\s+.+\n?/m, "");
    pg.body = demote(own);
    const h1 = firstHeading(pg.own);
    const local = idsFor([...(h1 ? [h1] : []), ...headingsOf(own)]);
    const global = idsFor([pg.label, ...headingsOf(pg.body)], counts);
    pg.anchor = global[0];
    pg.map = new Map();
    if (h1) pg.map.set(local.shift(), pg.anchor);
    local.forEach((id, i) => { if (!pg.map.has(id)) pg.map.set(id, global[i + 1]); });
  }
  const byKey = new Map(pages.filter((pg) => pg.key).map((pg) => [pg.key, pg]));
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
    const t = path.replace(/\.md$/, "").replace(/^\.\/+/, "");
    const sibling = here.key ? here.key.split("/")[0] + "/" + t : null;
    for (const prefix of ["research/" + slug + "/", "../", ""]) {
      if (!t.startsWith(prefix)) continue;
      const pg = byKey.get(t.slice(prefix.length)) ?? (prefix === "" && sibling ? byKey.get(sibling) : undefined);
      if (pg) return frag ? section(pg, frag, pg.key) : pg.anchor;
    }
    return null;
  };
  const delinked = [], images = [];
  const bare = (u) => u.replace(/^<|>$/g, "").replace(/^https?:\/\/(?:www\.)?|^www\./i, "").replace(/\.git$/i, "").toLowerCase();
  const inNotes = (u) => { if (!notesBase) return false; const b = bare(u), root = bare(notesBase).replace(/\/+$/, ""); return b === root || /^[/?#]/.test(b.slice(root.length)) && b.startsWith(root); };
  const dropImage = (here, text, where) => {
    images.push((here.file || "compendium.md") + ": " + where);
    return "*[Image not included" + (text ? ": " + text : "") + "]*";
  };
  const rewrite = (md, here) => md.replace(/!\[([^\]]*)\]\[([^\]]*)\]/g, (all, text, ref) => dropImage(here, text, "[" + (ref || text) + "]")).replace(/(!?)\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (all, bang, text, raw) => {
    if (bang) return dropImage(here, text, raw.replace(/^<|>$/g, "").split(/[?#]/)[0]);
    const plain = raw.replace(/^<|>$/g, "");
    if (/^(https?:|mailto:)/i.test(plain) && !inNotes(plain)) return all;
    const a = /^(https?:|mailto:)/i.test(plain) ? null : target(raw, here);
    if (a) return "[" + text + "](#" + a + ")";
    delinked.push((here.file || "compendium.md") + ": " + plain);
    return text;
  });
  const dropNotes = (md, here) => {
    if (!notesBase) return md;
    const note = (u) => { delinked.push((here.file || "compendium.md") + ": " + u.replace(/^<|>$/g, "")); return ""; };
    const refs = new Set();
    md = md.replace(/^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]*)>|(\S+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/gm, (all, label, angled, plain) => (inNotes(angled ?? plain) ? (refs.add(label.toLowerCase()), note(angled ?? plain)) : all));
    md = md.replace(/\[([^\]]+)\](?:\[([^\]]*)\])?(?![(:])/g, (all, text, ref) => (refs.has((ref || text).toLowerCase()) ? text : all));
    return md.replace(/<([a-z][a-z0-9+.-]*:[^\s<>]+)>|(?:https?:\/\/|www\.)[^\s<>()\]]*[^\s<>()\].,;:!?'"]/gi, (all, auto) => (inNotes(auto || all) ? note(auto || all) : all));
  };
  const out = ["# " + docTitle, "", "## Contents", "", ...pages.map((pg) => "- [" + pg.label + "](#" + pg.anchor + ")"), ""];
  for (const pg of pages) {
    out.push("## " + pg.label, "");
    if (pg.url && inNotes(pg.url)) delinked.push((pg.file || "compendium.md") + ": " + pg.url);
    else if (pg.url) out.push("Original: <" + pg.url + ">", "");
    out.push(dropNotes(rewrite(pg.body, pg), pg).trim(), "");
  }
  const markdown = out.join("\n");
  return { ok: true, title: docTitle, markdown, sections: pages.length - 1, delinked: [...new Set(delinked)], images, broken: [...new Set([...brokenAnchors(markdown), ...missing])] };
}

export function brokenAnchors(markdown) {
  const ids = new Set(idsFor(headingsOf(markdown)));
  const broken = [];
  for (const m of markdown.matchAll(/\]\(#([^)\s]+)\)/g)) if (!ids.has(m[1])) broken.push(m[1]);
  return [...new Set(broken)];
}

export async function exportCompendium(dir, { out, title, includeSources = false, formats = ["pdf", "docx"], overwrite = false, notesRepo, noNotesRepo = false, run = defaultRun, toPdf = markdownToPdf, timeoutMs = 300000 } = {}) {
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
  try {
    const staged = (ext) => join(stage, basename(base) + "." + ext);
    writeFileSync(staged("md"), doc.markdown);
    const errors = [];
    if (formats.includes("pdf")) {
      const r = await toPdf(staged("md"), staged("pdf"), { title: doc.title, timeoutMs, run });
      if (!r.ok || !existsSync(staged("pdf"))) errors.push("PDF: " + (r.error || "no file was written"));
    }
    if (formats.includes("docx")) {
      const r = await run("pandoc", [staged("md"), "--from=gfm", "--to=docx", "--toc", "--sandbox", "--metadata", "title=" + doc.title, "-o", staged("docx")], { timeoutMs });
      if (r.code !== 0 || !existsSync(staged("docx"))) errors.push("Word: " + (r.code === "ENOENT" ? "pandoc is not installed" : "pandoc exited with code " + r.code));
    }
    if (errors.length) return { ok: false, files: {}, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors };
    const files = {};
    for (const ext of wanted) { renameSync(staged(ext), base + "." + ext); files[ext === "md" ? "markdown" : ext] = base + "." + ext; }
    return { ok: true, files, sections: doc.sections, delinked: doc.delinked, images: doc.images, errors };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  if (args.includes("--notes-repo") && !/^[^-]/.test(opt("--notes-repo") || "")) { console.error("--notes-repo needs the notes repository's address after it"); process.exit(2); }
  const dir = opt("--dir");
  if (!dir) { console.error("usage: export.mjs --dir <research folder> [--out <basepath>] [--title text] [--sources] [--pdf | --docx] [--overwrite] [--notes-repo <url> | --no-notes-repo]"); process.exit(2); }
  const formats = args.includes("--pdf") && !args.includes("--docx") ? ["pdf"] : args.includes("--docx") && !args.includes("--pdf") ? ["docx"] : ["pdf", "docx"];
  const r = await exportCompendium(dir, { out: opt("--out"), title: opt("--title"), includeSources: args.includes("--sources"), formats, overwrite: args.includes("--overwrite"), notesRepo: opt("--notes-repo"), noNotesRepo: args.includes("--no-notes-repo") });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
