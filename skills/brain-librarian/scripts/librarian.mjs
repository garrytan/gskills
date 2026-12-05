#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";

const NOTE_EXT = /\.(md|yaml|yml|json)$/;
const ROOT_OK = new Set(["README.md", "index.md", "RESOLVER.md", "SCHEMA.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md"]);
const SKIP_DIRS = ["daily/", "inbox/", "imports/", "templates/", "archive/", "attachments/", "test/"];
const TYPE_DIRS = { person: "people/", company: "companies/", project: "projects/", concept: "concepts/", meeting: "meetings/" };
const ENTITY_TYPES = new Set(["person", "company", "project", "concept"]);

function defaultRun(cmd, args, cwd) {
  try { return { code: 0, out: execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }) }; }
  catch (e) { return { code: e.code === "ENOENT" ? 127 : typeof e.status === "number" ? e.status : 1, out: String(e.stdout || "") }; }
}

export function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  const data = {};
  if (m) for (const line of m[1].split("\n")) { const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line); if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim(); }
  return { data, body: m ? text.slice(m[0].length) : text };
}

export function unshelved(brain, run = defaultRun) {
  const r = run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], brain);
  if (r.code !== 0) return { error: "not a git repository, or git failed" };
  const files = [], review = [];
  const parts = r.out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2), path = entry.slice(3);
    if (code.includes("R") || code.includes("C")) { review.push({ path, change: "renamed" }); i++; continue; }
    if (code.includes("U") || code === "AA" || code === "DD") { review.push({ path, change: "merge conflict" }); continue; }
    if (!NOTE_EXT.test(path)) continue;
    if (code.includes("D")) review.push({ path, change: "deleted" });
    else if (path.endsWith(".md")) files.push(path);
    else review.push({ path, change: "settings or data file" });
  }
  return { files, review };
}

export function unindexed(brain, { sample = 20, seed = Date.now(), run = defaultRun } = {}) {
  const r = run("git", ["ls-files", "*.md"], brain);
  if (r.code !== 0) return { error: "git ls-files failed" };
  const all = r.out.split("\n").filter((p) => p && !ROOT_OK.has(p));
  let x = seed % 2147483647 || 1;
  const pick = [...all].sort(() => ((x = (x * 48271) % 2147483647) / 2147483647) - 0.5).slice(0, sample);
  if (pick.length && run("gbrain", ["--version"], brain).code === 127) return { error: "gbrain is not installed, so the index could not be checked" };
  const missing = [], lookupErrors = [];
  for (const p of pick) {
    const r = lookup(brain, p, run);
    if (r === "missing") missing.push(p);
    else if (r === "error") lookupErrors.push(p);
  }
  return { checked: pick.length, total: all.length, missing, ...(lookupErrors.length ? { lookupErrors } : {}) };
}

function lookup(brain, path, run) {
  const r = run("gbrain", ["get", path.replace(/\.md$/, ""), "--json"], brain);
  if (r.code === 0) return "found";
  try { return JSON.parse(r.out).code === "page_not_found" ? "missing" : "error"; } catch { return "error"; }
}

export function driftFor(rel, text) {
  const { data, body } = frontmatter(text);
  const out = [];
  const size = body.length;
  const name = basename(rel);
  if (!rel.includes("/") && !ROOT_OK.has(name)) out.push({ signal: "root-level-misfiled", severity: "high", action: "refile" });
  const want = TYPE_DIRS[data.type];
  if (want && rel.includes("/") && !rel.startsWith(want) && !rel.startsWith("sources/")) out.push({ signal: "type-folder-mismatch", severity: "high", action: "refile", detail: "type " + data.type + " usually lives in " + want });
  if (rel.startsWith("sources/") && ENTITY_TYPES.has(data.type)) out.push({ signal: "source-is-entity", severity: "high", action: "refile", detail: "type " + data.type });
  const title = data.title || (/^#\s+(.+)$/m.exec(body) || [])[1] || "";
  if (/^(notes on|draft|untitled|scratch|misc)\b/i.test(title) && size > 3000) out.push({ signal: "outgrown-title", severity: "medium", action: "rename-title" });
  if (/(^|[-_.])(v0|seed|draft|concept|wip)([-_.]|$)/i.test(name.replace(/\.md$/, "")) && size > 5000) out.push({ signal: "outgrown-version", severity: "low", action: "version-up" });
  if (!data.type && size > 2000) out.push({ signal: "missing-type", severity: "low", action: "add-type" });
  return out;
}

export function drift(brain, { page, limit = 30, days = 7, run = defaultRun } = {}) {
  let files;
  if (page) files = [page];
  else {
    const r = run("git", ["ls-files", "*.md"], brain);
    if (r.code !== 0) return { error: "git ls-files failed" };
    const cutoff = Date.now() - days * 86400000;
    files = r.out.split("\n").filter((p) => p && !SKIP_DIRS.some((d) => p.startsWith(d)))
      .map((p) => ({ p, t: existsSync(join(brain, p)) ? statSync(join(brain, p)).mtimeMs : 0 }))
      .filter((f) => f.t >= cutoff).sort((a, b) => b.t - a.t).slice(0, limit).map((f) => f.p);
  }
  const proposals = [];
  for (const rel of files) {
    const full = join(brain, rel);
    if (rel.startsWith("/") || rel.split("/").includes("..") || !existsSync(full) || lstatSync(full).isSymbolicLink()) continue;
    for (const s of driftFor(rel, readFileSync(full, "utf8"))) proposals.push({ page: rel, ...s });
  }
  return { scanned: files.length, proposals };
}

export function fix(brain, report, run = defaultRun) {
  const done = [];
  const files = report.unshelved?.files || [];
  if (files.length) {
    const paths = files.map((f) => ":(literal)" + f);
    const add = run("git", ["add", "--", ...paths], brain);
    const commit = add.code === 0 ? run("git", ["commit", "-m", "Save notes that were written but never committed", "--", ...paths], brain) : add;
    done.push({ step: "commit", files: files.length, ok: commit.code === 0 });
  }
  if (report.unindexed?.missing?.length) {
    const sync = run("gbrain", ["sync", "--no-pull", "--no-embed"], brain);
    const stillMissing = sync.code === 0 ? report.unindexed.missing.filter((p) => lookup(brain, p, run) !== "found") : report.unindexed.missing;
    done.push({ step: "sync", ok: sync.code === 0, stillMissing: stillMissing.length });
  }
  return done;
}

function parseArgs(argv) {
  const a = { fix: false, taxonomy: false, json: false, sample: 20, limit: 30 };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--fix") a.fix = true;
    else if (v === "--taxonomy") a.taxonomy = true;
    else if (v === "--json") a.json = true;
    else if (v === "--brain") a.brain = argv[++i];
    else if (v === "--page") a.page = argv[++i];
    else if (v === "--sample") a.sample = Number(argv[++i]);
    else if (v === "--limit") a.limit = Number(argv[++i]);
  }
  return a;
}

export function main(argv = process.argv.slice(2), { run = defaultRun, env = process.env } = {}) {
  const a = parseArgs(argv);
  const brain = a.brain || readEnv("BRAIN_DIR", { env });
  if (!brain || !existsSync(brain)) { console.error("set BRAIN_DIR or pass --brain <notes repository>"); return 2; }
  const report = {};
  if (a.taxonomy) report.drift = drift(brain, { page: a.page, limit: a.limit, run });
  else {
    report.unshelved = unshelved(brain, run);
    report.unindexed = unindexed(brain, { sample: a.sample, run });
    if (a.fix) report.fixed = fix(brain, report, run);
  }
  const synced = report.fixed?.find((d) => d.step === "sync" && d.ok);
  const problems = (report.unshelved?.files?.length || 0) + (report.unshelved?.review?.length || 0) + (synced ? synced.stillMissing : report.unindexed?.missing?.length || 0) + (report.unindexed?.lookupErrors?.length || 0) + (report.drift?.proposals?.length || 0) + (report.unshelved?.error || report.unindexed?.error || report.drift?.error ? 1 : 0);
  if (a.json) console.log(JSON.stringify({ problems, ...report }, null, 2));
  else if (!problems) console.log("Notes repository is clean.");
  else {
    if (report.unshelved?.files?.length) console.log(report.unshelved.files.length + " note file(s) written but not committed");
    for (const f of report.unshelved?.review || []) console.log("needs your review (" + f.change + "): " + f.path);
    if (report.unindexed?.missing?.length) console.log(report.unindexed.missing.length + " of " + report.unindexed.checked + " sampled pages missing from the search index" + (synced ? "; " + synced.stillMissing + " still missing after the sync" : ""));
    if (report.unindexed?.lookupErrors?.length) console.log(report.unindexed.lookupErrors.length + " sampled page(s) could not be looked up (gbrain returned an error other than page not found); nothing was synced for them");
    for (const p of report.drift?.proposals || []) console.log("[" + p.severity + "] " + p.page + ": " + p.signal + " -> " + p.action + (p.detail ? " (" + p.detail + ")" : ""));
    for (const e of [report.unshelved?.error, report.unindexed?.error, report.drift?.error].filter(Boolean)) console.log("error: " + e);
  }
  return problems ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = main();
