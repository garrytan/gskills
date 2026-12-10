#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnv } from "../../../lib/env.mjs";
import {
  classifyRunResult,
  formatUnavailableStderr,
  makeScriptRunner,
  SKILL_EXIT_UNAVAILABLE,
} from "../../../lib/gbrain-bin.mjs";

const NOTE_EXT = /\.(md|yaml|yml|json)$/;
const ROOT_OK = new Set(["README.md", "index.md", "RESOLVER.md", "SCHEMA.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md"]);
const SKIP_DIRS = ["daily/", "inbox/", "imports/", "templates/", "archive/", "attachments/", "test/"];
const TYPE_DIRS = { person: ["people/"], company: ["companies/"], project: ["projects/"], concept: ["concepts/", "originals/", "ideas/"], meeting: ["meetings/"] };
const ENTITY_TYPES = new Set(["person", "company", "project", "concept", "meeting"]);

function makeLibrarianRunner(env = process.env) {
  const timed = makeScriptRunner({ env, maxBuffer: 64 * 1024 * 1024 });
  const untimed = makeScriptRunner({ env, timeoutMs: 0, maxBuffer: 64 * 1024 * 1024 });
  return (cmd, args, cwd) => (cmd === "gbrain" && args?.[0] === "sync" ? untimed(cmd, args, cwd) : timed(cmd, args, cwd));
}

const defaultRun = (cmd, args, cwd) => makeLibrarianRunner(process.env)(cmd, args, cwd);

export function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const data = {};
  if (m) for (const line of m[1].split(/\r?\n/)) { const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line); if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim(); }
  return { data, body: m ? text.slice(m[0].length) : text };
}

function splitGitPaths(out) {
  if (!out) return [];
  return out.includes("\0") ? out.split("\0").filter(Boolean) : out.split("\n").filter(Boolean);
}

function stripYamlComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === q && s[i - 1] !== "\\") q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trim();
  }
  return s.trim();
}

export function dbOnlyPrefixes(brain) {
  const yml = join(brain, "gbrain.yml");
  const yaml = join(brain, "gbrain.yaml");
  const cfg = existsSync(yml) ? yml : existsSync(yaml) ? yaml : null;
  if (!cfg) return { prefixes: [] };
  let rawText;
  try { rawText = readFileSync(cfg, "utf8"); }
  catch (e) { return { error: "could not read " + basename(cfg) + " (" + e.message + "); refusing auto-commit until readable" }; }
  const lines = rawText.split(/\r?\n/);
  const out = [];
  let inDbOnly = false;
  let indent = 0;
  let currentSection = null;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const ind = raw.match(/^\s*/)[0].length;
    if (ind === 0 && !trimmed.startsWith("-")) {
      const top = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(trimmed);
      if (top && top[1] !== "db_only") {
        currentSection = top[1];
        const rest = stripYamlComment(top[2]);
        if (currentSection === "storage" && rest.startsWith("{")) {
          const fm = /db_only\s*:\s*(\[[^\]]*\])/.exec(rest);
          if (fm) {
            for (const v of fm[1].slice(1, -1).split(",")) { const p = v.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, ""); if (p) out.push(p + "/"); }
            continue;
          }
          if (/db_only\s*:/.test(rest)) return { error: "unsupported flow-style db_only mapping in " + basename(cfg) + "; refusing auto-commit" };
        }
      }
    }
    const m = /^(\s*)db_only\s*:\s*(.*)$/.exec(raw);
    if (m && (ind === 0 || currentSection === "storage")) {
      inDbOnly = true;
      indent = m[1].length;
      const inline = stripYamlComment(m[2]);
      if (inline) {
        if (inline.startsWith("[")) {
          if (!inline.endsWith("]")) return { error: "malformed inline db_only list in " + basename(cfg) + "; refusing auto-commit" };
          for (const v of inline.slice(1, -1).split(",")) { const p = v.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, ""); if (p) out.push(p + "/"); }
          inDbOnly = false;
        } else {
          return { error: "unsupported db_only value in " + basename(cfg) + "; refusing auto-commit" };
        }
      }
      continue;
    }
    if (!inDbOnly) continue;
    if (ind <= indent && !trimmed.startsWith("-")) { inDbOnly = false; continue; }
    const item = /^\s*-\s*(.+)$/.exec(raw);
    if (item) { const p = stripYamlComment(item[1]).replace(/^["']|["']$/g, "").replace(/\/+$/, ""); if (p) out.push(p + "/"); }
  }
  return { prefixes: out };
}

export function unshelved(brain, run = defaultRun) {
  const r = run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], brain);
  if (r.code !== 0) return { error: "not a git repository, or git failed" };
  const cfg = dbOnlyPrefixes(brain);
  if (cfg.error) return { error: cfg.error };
  const dbPrefixes = cfg.prefixes;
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
    else if (code[0] !== " " && code[0] !== "?" && code[1] !== " ") review.push({ path, change: "partially staged" });
    else if (ROOT_OK.has(path)) review.push({ path, change: "repository root file" });
    else if (dbPrefixes.some((p) => path.startsWith(p))) review.push({ path, change: "declared db_only folder" });
    else if (path.endsWith(".md")) {
      const full = resolve(brain, path);
      let safe = true;
      if (existsSync(full)) {
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile()) safe = false;
          else if (existsSync(brain)) {
            const brainReal = realpathSync(brain);
            const targetReal = realpathSync(full);
            if (!within(targetReal, brainReal)) safe = false;
          }
        } catch { safe = false; }
      }
      if (safe) files.push(path);
      else review.push({ path, change: "symlink or out-of-repo markdown file" });
    }
    else review.push({ path, change: "settings or data file" });
  }
  return { files, review };
}

function sampleFisherYates(items, count, seed) {
  const arr = [...items];
  const n = Math.min(count, arr.length);
  let x = (Math.abs(Math.floor(seed)) % 2147483647) || 1;
  for (let i = 0; i < n; i++) {
    x = (x * 48271) % 2147483647;
    const j = i + (x % (arr.length - i));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, n);
}

export function unindexed(brain, { sample = 20, seed = Date.now(), run = defaultRun } = {}) {
  const r = run("git", ["ls-files", "-z", "*.md"], brain);
  if (r.code !== 0) return { error: "git ls-files failed" };
  const all = splitGitPaths(r.out).filter((p) => p && !ROOT_OK.has(p));
  const pick = sampleFisherYates(all, sample, seed);
  if (pick.length) {
    const ver = run("gbrain", ["--version"], brain);
    const verRefusal = classifyRunResult(ver);
    if (ver.code === 127 || verRefusal.unavailable) {
      const msg = ver.code === 127 && (verRefusal.code === "launcher_missing" || verRefusal.code === "GSKILLS_GBRAIN_MISSING")
        ? "gbrain is not installed, so the index could not be checked"
        : verRefusal.message;
      const out = { error: msg, ...(verRefusal.fixLine ? { fix: verRefusal.fixLine } : {}) };
      if (verRefusal.unavailable) Object.defineProperty(out, "_refusal", { value: verRefusal, enumerable: false });
      return out;
    }
  }
  const missing = [], lookupErrors = [];
  let checked = 0;
  let found = 0;
  let firstAuthRefusal = null;
  let fatalRefusal = null;
  for (const p of pick) {
    checked++;
    const res = lookup(brain, p, run);
    if (res === "found") found++;
    else if (res === "missing") missing.push(p);
    else if (res && typeof res === "object" && res.status === "unavailable") {
      lookupErrors.push(p);
      if (res.refusal.kind !== "auth") {
        fatalRefusal = res.refusal;
        break;
      }
      if (!firstAuthRefusal) firstAuthRefusal = res.refusal;
    } else if (res === "error") lookupErrors.push(p);
  }
  const globalRefusal = fatalRefusal ?? (found === 0 && missing.length === 0 ? firstAuthRefusal : null);
  const out = {
    checked,
    total: all.length,
    missing,
    ...(lookupErrors.length ? { lookupErrors } : {}),
    ...(globalRefusal ? { error: globalRefusal.message, ...(globalRefusal.fixLine ? { fix: globalRefusal.fixLine } : {}) } : {}),
  };
  if (globalRefusal) Object.defineProperty(out, "_refusal", { value: globalRefusal, enumerable: false });
  return out;
}

function lookup(brain, path, run) {
  const r = run("gbrain", ["get", path.replace(/\.md$/, ""), "--json"], brain);
  if (r.code === 0) return "found";
  try {
    const doc = JSON.parse(r.out);
    if (doc?.code === "page_not_found") return "missing";
  } catch {}
  const refusal = classifyRunResult(r);
  if (refusal.unavailable) return { status: "unavailable", refusal };
  return "error";
}

export function driftFor(rel, text) {
  const norm = rel.split("\\").join("/");
  const { data, body } = frontmatter(text);
  const out = [];
  const size = body.length;
  const name = basename(norm);
  if (!norm.includes("/") && !ROOT_OK.has(name)) out.push({ signal: "root-level-misfiled", severity: "high", action: "refile" });
  const want = TYPE_DIRS[data.type];
  if (want && norm.includes("/") && !want.some((d) => norm.startsWith(d)) && !norm.startsWith("sources/")) out.push({ signal: "type-folder-mismatch", severity: "high", action: "refile", detail: "type " + data.type + " usually lives in " + want.join(" or ") });
  if (norm.startsWith("sources/") && ENTITY_TYPES.has(data.type)) out.push({ signal: "source-is-entity", severity: "high", action: "refile", detail: "type " + data.type });
  const title = data.title || (/^#\s+(.+)$/m.exec(body) || [])[1] || "";
  if (/^(notes on|draft|untitled|scratch|misc)\b/i.test(title) && size > 3000) out.push({ signal: "outgrown-title", severity: "medium", action: "rename-title" });
  if (/(^|[-_.])(v0|draft|wip)([-_.]|$)|[-_.]seed$/i.test(name.replace(/\.md$/, "")) && size > 5000) out.push({ signal: "outgrown-version", severity: "low", action: "version-up" });
  if (!data.type && size > 2000) out.push({ signal: "missing-type", severity: "low", action: "add-type" });
  return out;
}

const within = (child, parent) => child === parent || child.startsWith(parent === sep ? sep : parent + sep);

function resolveSafePage(brainReal, page) {
  const clean = page.split("\\").join("/");
  const full = resolve(brainReal, clean);
  if (clean.startsWith("/") || !within(full, brainReal)) return { error: "--page must be a relative path inside the notes repository: " + page };
  if (!existsSync(full)) return { error: "--page not found: " + page };
  const st = lstatSync(full);
  if (st.isSymbolicLink() || !st.isFile() || !full.endsWith(".md")) return { error: "--page must be a regular Markdown file inside the notes repository: " + page };
  let realTarget;
  try { realTarget = realpathSync(full); } catch { return { error: "--page could not be resolved safely: " + page }; }
  if (!within(realTarget, brainReal)) return { error: "--page resolves outside the notes repository (symlinked ancestor): " + page };
  return { rel: relative(brainReal, realTarget).split("\\").join("/"), real: realTarget };
}

export function drift(brain, { page, limit = 30, days = 7, run = defaultRun } = {}) {
  const brainReal = realpathSync(brain);
  let files;
  if (page) {
    const resolved = resolveSafePage(brainReal, page);
    if (resolved.error) return { error: resolved.error };
    files = [resolved.rel];
  } else {
    const r = run("git", ["ls-files", "-z", "*.md"], brain);
    if (r.code !== 0) return { error: "git ls-files failed" };
    const cutoff = Date.now() - days * 86400000;
    files = splitGitPaths(r.out).filter((p) => p && !SKIP_DIRS.some((d) => p.startsWith(d)))
      .map((p) => ({ p, t: existsSync(join(brain, p)) ? statSync(join(brain, p)).mtimeMs : 0 }))
      .filter((f) => f.t >= cutoff).sort((a, b) => b.t - a.t).slice(0, limit).map((f) => f.p);
  }
  const proposals = [];
  let scanned = 0;
  for (const rel of files) {
    const full = resolve(brainReal, rel);
    if (!within(full, brainReal) || !existsSync(full) || lstatSync(full).isSymbolicLink()) continue;
    let realTarget;
    try { realTarget = realpathSync(full); } catch { continue; }
    if (!within(realTarget, brainReal)) continue;
    scanned++;
    for (const s of driftFor(rel, readFileSync(realTarget, "utf8"))) proposals.push({ page: rel, ...s });
  }
  return { scanned, proposals };
}

export function fix(brain, report, run = defaultRun, { allowFiles = null, seenFiles = null } = {}) {
  const done = [];
  const detected = report.unshelved?.files || [];
  let files = detected;
  if (seenFiles) {
    const seen = new Set(seenFiles);
    const unexpected = detected.filter((f) => !seen.has(f));
    if (unexpected.length) return [{ step: "commit", files: 0, ok: false, error: "worktree changed since preview; unapproved file(s): " + unexpected.join(", ") }];
  }
  if (allowFiles) {
    const detectedSet = new Set(detected);
    const unknown = allowFiles.filter((f) => !detectedSet.has(f));
    if (unknown.length) return [{ step: "commit", files: 0, ok: false, error: "--only path(s) are not uncommitted note candidates: " + unknown.join(", ") }];
    const allow = new Set(allowFiles);
    files = detected.filter((f) => allow.has(f));
  }
  let committedFiles = [];
  if (files.length) {
    const paths = files.map((f) => ":(literal)" + f);
    const add = run("git", ["add", "--", ...paths], brain);
    const commit = add.code === 0 ? run("git", ["commit", "-m", "Save notes that were written but never committed", "--", ...paths], brain) : add;
    done.push({ step: "commit", files: files.length, ok: commit.code === 0 });
    if (commit.code === 0) committedFiles = files;
  }
  const toVerify = [...new Set([...(report.unindexed?.missing || []), ...(report.unindexed ? committedFiles : [])])];
  if (toVerify.length && !report.unindexed?._refusal?.unavailable) {
    const sync = run("gbrain", ["sync", "--no-pull", "--no-embed"], brain);
    const syncRefusal = classifyRunResult(sync);
    const stillMissing = sync.code === 0 ? toVerify.filter((p) => lookup(brain, p, run) !== "found") : toVerify;
    const step = {
      step: "sync",
      ok: sync.code === 0,
      stillMissing: stillMissing.length,
      ...(syncRefusal.unavailable ? { code: syncRefusal.code, error: syncRefusal.message, ...(syncRefusal.fixLine ? { fix: syncRefusal.fixLine } : {}) } : {}),
    };
    if (syncRefusal.unavailable) Object.defineProperty(step, "_refusal", { value: syncRefusal, enumerable: false });
    done.push(step);
  }
  return done;
}

const USAGE = "usage: librarian.mjs [--brain <dir>] [--all] [--fix [--only a.md,b.md] [--seen a.md,b.md]] [--taxonomy [--page rel.md]] [--sample 20] [--limit 30] [--json]";

export function parseArgs(argv) {
  const a = { fix: false, taxonomy: false, all: false, json: false, help: false, sample: 20, limit: 30, only: null, seen: null };
  const need = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(flag + " requires a value");
    return v;
  };
  const posInt = (flag, raw) => {
    if (!/^[1-9]\d*$/.test(raw)) throw new Error(flag + " must be a positive integer");
    return Number(raw);
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "-h" || v === "--help") a.help = true;
    else if (v === "--fix") a.fix = true;
    else if (v === "--taxonomy") a.taxonomy = true;
    else if (v === "--all") a.all = true;
    else if (v === "--json") a.json = true;
    else if (v === "--brain") { a.brain = need(v, i); i++; }
    else if (v === "--page") { a.page = need(v, i); i++; }
    else if (v === "--only") { a.only = need(v, i).split(",").map((s) => s.trim()).filter(Boolean); i++; }
    else if (v === "--seen") { a.seen = need(v, i).split(",").map((s) => s.trim()).filter(Boolean); i++; }
    else if (v === "--sample") { a.sample = posInt(v, need(v, i)); i++; }
    else if (v === "--limit") { a.limit = posInt(v, need(v, i)); i++; }
    else throw new Error("unknown option " + v);
  }
  if (a.taxonomy && a.fix && !a.all) throw new Error("--fix cannot be combined with --taxonomy alone (use --all --fix)");
  if (a.page && !a.taxonomy && !a.all) throw new Error("--page requires --taxonomy or --all");
  if (a.only && !a.fix) throw new Error("--only requires --fix");
  if (a.seen && !a.fix) throw new Error("--seen requires --fix");
  if (a.only && a.only.length === 0) throw new Error("--only requires at least one file path");
  return a;
}

export function main(argv = process.argv.slice(2), { env = process.env, run, writeErr = (s) => console.error(s) } = {}) {
  const exec = run ?? makeLibrarianRunner(env);
  let a;
  try { a = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  if (a.help) { console.log(USAGE); return 0; }
  const brain = a.brain || readEnv("BRAIN_DIR", { env });
  if (!brain) { console.error("pass --brain <dir> or set BRAIN_DIR (try: gbrain config get sync.repo_path)"); return 2; }
  if (!existsSync(brain) || !statSync(brain).isDirectory()) { console.error("notes folder not found: " + brain); return 2; }
  if ((a.taxonomy || a.all) && a.page) {
    const checkPage = resolveSafePage(realpathSync(brain), a.page);
    if (checkPage.error) { console.error(checkPage.error); return 2; }
  }
  const report = {};
  if (a.taxonomy && !a.all) {
    report.drift = drift(brain, { page: a.page, limit: a.limit, run: exec });
    if (report.drift.error && a.page) { console.error(report.drift.error); return 2; }
  } else {
    report.unshelved = unshelved(brain, exec);
    report.unindexed = unindexed(brain, { sample: a.sample, run: exec });
    if (a.fix) report.fixed = fix(brain, report, exec, { allowFiles: a.only, seenFiles: a.seen });
    if (a.all || a.taxonomy) {
      report.drift = drift(brain, { page: a.page, limit: a.limit, run: exec });
      if (report.drift.error && a.page) { console.error(report.drift.error); return 2; }
    }
  }
  const committed = report.fixed?.find((d) => d.step === "commit");
  const synced = report.fixed?.find((d) => d.step === "sync");
  const remainingUnshelved = committed?.ok ? Math.max(0, (report.unshelved?.files?.length || 0) - (committed.files || 0)) : (report.unshelved?.files?.length || 0);
  const remainingUnindexed = synced ? (synced.ok ? synced.stillMissing : (report.unindexed?.missing?.length || 1)) : (report.unindexed?.missing?.length || 0);
  const fixErrors = (report.fixed || []).filter((d) => !d.ok).length;
  const problems = remainingUnshelved + (report.unshelved?.review?.length || 0) + remainingUnindexed + (report.unindexed?.lookupErrors?.length || 0) + (report.drift?.proposals?.length || 0) + fixErrors + (report.unshelved?.error || report.unindexed?.error || report.drift?.error ? 1 : 0);
  if (a.json) console.log(JSON.stringify({ problems, ...report }, null, 2));
  else if (!problems) {
    if (committed?.ok || synced?.ok) console.log("Notes repository is clean after repairs" + (committed?.ok ? " (" + committed.files + " note file(s) committed)" : "") + (synced?.ok ? " (index synced)" : "") + ".");
    else console.log("Notes repository is clean.");
  } else {
    if (report.unshelved?.files?.length) {
      if (committed?.ok && remainingUnshelved === 0) console.log(committed.files + " note file(s) committed locally");
      else if (committed?.ok) console.log(committed.files + " note file(s) committed locally; " + remainingUnshelved + " declined note file(s) left uncommitted");
      else if (committed && !committed.ok) console.log("commit refused or failed: " + (committed.error || (report.unshelved.files.length + " note file(s) failed to commit")));
      else { console.log(report.unshelved.files.length + " note file(s) written but not committed:"); for (const f of report.unshelved.files) console.log("  " + f); }
    }
    for (const f of report.unshelved?.review || []) console.log("needs your review (" + f.change + "): " + f.path);
    if (synced && !synced.ok) console.log("index sync failed; " + synced.stillMissing + " page(s) still unindexed");
    else if (report.unindexed?.missing?.length || (synced?.stillMissing > 0)) console.log((report.unindexed?.missing?.length || synced?.stillMissing) + " page(s) missing from the search index" + (synced ? "; " + synced.stillMissing + " still missing after the sync" : ""));
    if (report.unindexed?.lookupErrors?.length) console.log(report.unindexed.lookupErrors.length + " sampled page(s) could not be looked up (gbrain returned an error other than page not found); nothing was synced for them");
    if (report.unshelved?.error) console.log(report.unshelved.error);
    if (report.unindexed?.error) console.log(report.unindexed.error);
    if (report.drift?.error) console.log(report.drift.error);
    for (const p of report.drift?.proposals || []) console.log("[" + p.severity + "] " + p.page + " — " + p.signal + " (" + p.action + (p.detail ? ": " + p.detail : "") + ")");
  }
  const refusal = report.unindexed?._refusal ?? synced?._refusal ?? null;
  if (refusal?.unavailable) {
    writeErr(formatUnavailableStderr(refusal));
    return SKILL_EXIT_UNAVAILABLE;
  }
  return problems ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
