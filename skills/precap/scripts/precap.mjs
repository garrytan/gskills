#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SECTIONS = ["Task", "End state", "Path", "Footprint", "Verification", "Forks", "Not done", "Assumptions", "Drift signals", "Revisions"];
const MAX_WORDS = 1500;
const NONE_BULLET = /^\s*[-*]\s+_?(none|n\/a)\b/i;
const URI_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function template() {
  return [
    "# Precap: <one-line job name>",
    "",
    "Workdir: <the git folder this job edits>",
    "",
    "## Task",
    "<the request, quoted word for word, then one paragraph of what you take it to mean>",
    "",
    "## End state",
    "<the acceptance check in prose, past tense>",
    "",
    "## Path",
    "1. <what was done, past tense>",
    "   Grounded in: `<path:line or path:start-end, a command, or a commit>`",
    "   Checkpoint: <a fact anyone can check: a file exists, a test passes, a command exits 0>",
    "",
    "## Footprint",
    "- `<path>` (modified)",
    "",
    "## Verification",
    "- `<command>`",
    "",
    "## Forks",
    "- <the choice> Decided by: <you, the user, or the user (undecided)>",
    "",
    "## Not done",
    "- <what this job leaves alone>",
    "",
    "## Assumptions",
    "- [unverified] <a belief you could not confirm yet>",
    "",
    "## Drift signals",
    "- A failed check stays unfinished: no step is done while its Checkpoint fails.",
    "- Two identical failures in a row mean change approach, not retry.",
    "",
    "## Revisions",
    "",
  ].join("\n");
}

export function parse(text) {
  const lines = String(text || "").split(/\r?\n/);
  const workdirLine = lines.find((l) => /^Workdir:\s*/.test(l));
  const sections = {};
  let current = null;
  lines.forEach((line, i) => {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      current = h[1];
      sections[current] = { start: i + 1, lines: [] };
      return;
    }
    if (current) sections[current].lines.push({ n: i + 1, text: line });
  });
  return { workdir: workdirLine ? workdirLine.replace(/^Workdir:\s*/, "").trim() : "", sections, lines };
}

export function steps(section) {
  const out = [];
  for (const l of section?.lines || []) {
    const m = l.text.match(/^(\d+)\.\s+(.*)$/);
    if (m) out.push({ n: l.n, number: Number(m[1]), title: m[2], body: [] });
    else if (out.length && l.text.trim()) out[out.length - 1].body.push(l);
  }
  return out;
}

export function footprint(section) {
  const out = [];
  for (const l of section?.lines || []) {
    const m = l.text.match(/^\s*[-*]\s+`([^`]+)`\s*\((new|modified|deleted)\)/);
    if (m) out.push({ n: l.n, path: m[1], kind: m[2] });
  }
  return out;
}

const looksLikePath = (s) => /[\/]/.test(s) || /\.[A-Za-z0-9]{1,6}(?::\d+(?:-\d+)?)?$/.test(s) || /^[\w.-]+:\d+(?:-\d+)?$/.test(s);

export function citation(raw) {
  const m = raw.match(/^(.+?)(?::(\d+)(?:-(\d+))?)?$/);
  return { path: m[1], start: m[2] ? Number(m[2]) : null, end: m[3] ? Number(m[3]) : m[2] ? Number(m[2]) : null };
}

function isValidGitRevision(token, workdir) {
  if (!token || token.startsWith("-")) return false;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", token], { cwd: workdir, stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

function checkCitation(raw, workdir, { checkMode = false } = {}) {
  const trimmed = raw.trim();
  if (/\s/.test(trimmed) || URI_RE.test(trimmed) || !looksLikePath(trimmed)) return null;
  const c = citation(trimmed);
  const abs = isAbsolute(c.path) ? resolve(c.path) : resolve(workdir, c.path);
  if (!insideDir(workdir, abs)) {
    return { level: "error", message: "cites " + c.path + ", which escapes Workdir" };
  }
  if (!existsSync(abs)) {
    if (c.start === null && isValidGitRevision(c.path, workdir)) return null;
    return { level: checkMode ? "note" : "error", message: "cites " + c.path + ", which does not exist" + (checkMode ? " (deleted or moved since precap was written)" : "") };
  }
  if (c.start == null) return null;
  if (!statSync(abs).isFile()) return { level: "error", message: "cites lines of " + c.path + ", which is not a file" };
  const body = readFileSync(abs, "utf8");
  const count = body === "" ? 0 : body.replace(/\r?\n$/, "").split(/\r?\n/).length;
  if (c.start < 1 || c.end < c.start) return { level: "error", message: "cites a backwards or empty line range in " + c.path };
  if (c.end > count) return { level: checkMode ? "note" : "error", message: "cites line " + c.end + " of " + c.path + ", which has " + count + " lines" + (checkMode ? " (file shrunk since precap was written)" : "") };
  return null;
}

const PLACEHOLDER = /<[a-z][^<>]*>|\bTODO\b|\bTBD\b|\bFIXME\b/i;
const TASK_TEMPLATE_PLACEHOLDER = /<the request, quoted word for word/i;

function resolveNearestReal(p) {
  const abs = resolve(p);
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(cur.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
      cur = parent;
    }
  }
}

function insideDir(root, target) {
  const r = resolveNearestReal(root);
  const t = resolveNearestReal(target);
  return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function precapStatePath(slug, { workdir = process.cwd(), env = process.env } = {}) {
  const cleanSlug = String(slug || "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleanSlug) throw new Error("slug is required");
  const base = (env === process.env ? process.env.XDG_STATE_HOME : env?.XDG_STATE_HOME)?.trim() || join(homedir(), ".local", "state");
  let realW = resolve(workdir);
  try { realW = realpathSync(realW); } catch {}
  const hash = createHash("sha256").update(realW).digest("hex").slice(0, 8);
  return join(base, "precap", hash + "-" + cleanSlug, "PRECAP.md");
}

function isInGitRepo(dir) {
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

function resolveWorkdir(raw, cwd) {
  const expanded = expandHome(raw);
  return expanded ? resolve(cwd, expanded) : "";
}

function defaultCwdForFile(file, text, explicitWorkdir) {
  if (explicitWorkdir) return resolve(explicitWorkdir);
  const fileDir = resolve(file, "..");
  const doc = parse(text);
  const expanded = expandHome(doc.workdir || "");
  if (expanded && !isAbsolute(expanded) && !isInGitRepo(fileDir) && isInGitRepo(process.cwd())) {
    return process.cwd();
  }
  return fileDir;
}

export function validate(text, { cwd = process.cwd(), checkMode = false } = {}) {
  const errors = [];
  const notes = [];
  const doc = parse(text);
  const workdir = resolveWorkdir(doc.workdir, cwd);
  if (!doc.workdir) errors.push({ line: 1, message: "no Workdir: line naming the folder the job edits" });
  else if (!existsSync(workdir)) errors.push({ line: 1, message: "Workdir " + doc.workdir + " does not exist" });
  for (const name of SECTIONS) if (!doc.sections[name]) errors.push({ line: 1, message: "missing section ## " + name });
  const taskLines = new Set((doc.sections.Task?.lines || []).map((l) => l.n));
  let fence = null;
  doc.lines.forEach((l, i) => {
    const lineNo = i + 1;
    const fm = /^\s*(`{3,}|~{3,})/.exec(l);
    if (fm) {
      if (!fence) fence = { ch: fm[1][0], len: fm[1].length };
      else if (fm[1][0] === fence.ch && fm[1].length >= fence.len && /^\s*(?:`{3,}|~{3,})\s*$/.test(l)) fence = null;
      return;
    }
    if (fence) return;
    if (/^Workdir:/.test(l)) return;
    if (taskLines.has(lineNo)) {
      if (TASK_TEMPLATE_PLACEHOLDER.test(l)) errors.push({ line: lineNo, message: "placeholder text left in (a <...> marker, TODO, TBD or FIXME)" });
      return;
    }
    // Strip inline code spans so literal code examples like Array<string> or TODO comments in code do not false-positive.
    const outsideCode = l.replace(/`[^`]*`/g, "");
    if (PLACEHOLDER.test(outsideCode)) errors.push({ line: lineNo, message: "placeholder text left in (a <...> marker, TODO, TBD or FIXME)" });
  });
  if (doc.sections["End state"] && !doc.sections["End state"].lines.some((l) => l.text.trim())) {
    errors.push({ line: doc.sections["End state"].start, message: "## End state is empty" });
  }
  if (doc.sections.Verification && !doc.sections.Verification.lines.some((l) => l.text.trim())) {
    errors.push({ line: doc.sections.Verification.start, message: "## Verification has no commands or checks" });
  }
  const path = steps(doc.sections.Path);
  if (doc.sections.Path && !path.length) errors.push({ line: doc.sections.Path.start, message: "## Path has no numbered steps" });
  for (const s of path) {
    const grounded = s.body.find((b) => /^\s*Grounded in:/i.test(b.text));
    const checkpoint = s.body.find((b) => /^\s*Checkpoint:/i.test(b.text));
    if (!grounded) errors.push({ line: s.n, message: "step " + s.number + " has no Grounded in: line" });
    if (!checkpoint || !checkpoint.text.replace(/^\s*Checkpoint:/i, "").trim()) errors.push({ line: s.n, message: "step " + s.number + " has no Checkpoint" });
    if (grounded && workdir && existsSync(workdir)) {
      const liveGrounded = grounded.text.replace(/~~[^~]*~~/g, "");
      const cites = [...liveGrounded.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      if (!cites.length) errors.push({ line: grounded.n, message: "step " + s.number + " is grounded in nothing in backticks (a path, command or commit)" });
      for (const c of cites) {
        const problem = checkCitation(c, workdir, { checkMode });
        if (problem) {
          (problem.level === "note" ? notes : errors).push({ line: grounded.n, message: "step " + s.number + " " + problem.message });
        }
      }
    }
  }
  const fp = footprint(doc.sections.Footprint);
  if (doc.sections.Footprint) {
    if (!fp.length) errors.push({ line: doc.sections.Footprint.start, message: "## Footprint lists no paths tagged (new), (modified) or (deleted)" });
    for (const l of doc.sections.Footprint.lines) {
      if (/^\s*[-*]\s+\S/.test(l.text) && !NONE_BULLET.test(l.text) && !/^\s*[-*]\s+`([^`]+)`\s*\((new|modified|deleted)\)/.test(l.text)) {
        errors.push({ line: l.n, message: "footprint entry must be formatted as `<path>` (new|modified|deleted)" });
      }
    }
  }
  if (workdir && existsSync(workdir)) {
    for (const f of fp) {
      const target = resolve(workdir, f.path);
      if (!insideDir(workdir, target)) {
        errors.push({ line: f.n, message: f.path + " escapes Workdir" });
        continue;
      }
      const there = existsSync(target);
      if (f.kind === "new" && there) notes.push({ line: f.n, message: f.path + " is marked new and now exists (progress, if work has started)" });
      if (f.kind === "modified" && !there) {
        (checkMode ? notes : errors).push({ line: f.n, message: f.path + " is marked modified but does not exist" });
      }
      if (f.kind === "deleted" && !there) {
        (checkMode ? notes : errors).push({ line: f.n, message: f.path + " is marked deleted but does not exist" + (checkMode ? " (deleted since precap was written)" : "") });
      }
    }
  }
  for (const l of doc.sections.Forks?.lines || []) {
    if (/^\s*[-*]\s+\S/.test(l.text) && !NONE_BULLET.test(l.text)) {
      const m = /Decided by:\s*(.*)$/i.exec(l.text);
      if (!m || !m[1].trim()) errors.push({ line: l.n, message: "fork has no Decided by: owner" });
    }
  }
  for (const l of doc.sections.Assumptions?.lines || []) {
    if (/^\s*[-*]\s+\S/.test(l.text) && !NONE_BULLET.test(l.text) && !/\[(verified|unverified)\]/i.test(l.text)) errors.push({ line: l.n, message: "assumption is not tagged [verified] or [unverified]" });
  }
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words > MAX_WORDS) notes.push({ line: 1, message: words + " words; aim for at most " + MAX_WORDS });
  const unverified = (doc.sections.Assumptions?.lines || []).filter((l) => /\[unverified\]/i.test(l.text)).length;
  return { ok: errors.length === 0, errors, notes, steps: path.length, footprint: fp.length, unverified };
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function parseStatusZ(out, { includeRenameOld = false } = {}) {
  const files = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const x = entry[0], y = entry[1];
    files.push(entry.slice(3));
    if (x === "R" || y === "R") {
      if (includeRenameOld && parts[i + 1]) files.push(parts[i + 1]);
      i++;
    } else if (x === "C" || y === "C") {
      i++;
    }
  }
  return files;
}

export function validateBaseRef(base, workdir) {
  if (!base) return null;
  if (base.startsWith("-")) throw new Error("invalid --base ref (must not start with '-'): " + base);
  git(["rev-parse", "--verify", "--quiet", base + "^{commit}"], workdir);
  return base;
}

export function touchedFiles(workdir, { base = "" } = {}) {
  const files = new Set();
  const prefix = git(["rev-parse", "--show-prefix"], workdir).trim();
  if (base) {
    validateBaseRef(base, workdir);
    // Include both rename endpoints from committed diff via --name-status -z -M
    const raw = git(["diff", "-z", "-M", "--name-status", "--relative", base + "...HEAD", "--"], workdir).split("\0");
    for (let i = 0; i < raw.length; i++) {
      const status = raw[i];
      if (!status) continue;
      if (status.startsWith("R")) {
        const oldPath = raw[++i], newPath = raw[++i];
        if (oldPath) files.add(oldPath);
        if (newPath) files.add(newPath);
      } else if (status.startsWith("C")) {
        i++; // unchanged source
        const newPath = raw[++i];
        if (newPath) files.add(newPath);
      } else {
        const p = raw[++i];
        if (p) files.add(p);
      }
    }
  }
  for (const f of parseStatusZ(git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], workdir), { includeRenameOld: true })) {
    if (f.startsWith(prefix)) files.add(f.slice(prefix.length));
  }
  return [...files].sort();
}

export function drift(text, { cwd = process.cwd(), base = "", scopes = [], touched } = {}) {
  const doc = parse(text);
  const workdir = resolveWorkdir(doc.workdir || ".", cwd);
  const predicted = footprint(doc.sections.Footprint).map((f) => f.path);
  const defaultScopes = [...new Set(predicted.map((p) => (p.includes("/") ? p.split("/")[0] + "/" : p)))];
  const inScope = (f) => (scopes.length ? scopes : defaultScopes).some((s) => f === s || f.startsWith(s.endsWith("/") ? s : s + "/"));
  const all = touched ?? touchedFiles(workdir, { base });
  const seen = all.filter(inScope);
  const done = predicted.filter((p) => seen.includes(p));
  const pending = predicted.filter((p) => !seen.includes(p));
  const unpredicted = seen.filter((f) => !predicted.includes(f));
  const outOfScope = all.filter((f) => !inScope(f));
  const verdict = unpredicted.length > 0 || outOfScope.length > 0 ? "drifted" : pending.length === 0 && done.length > 0 ? "ahead" : "on path";
  return {
    verdict,
    base_compared: base || "(working tree only; pass --base <ref> to include committed changes)",
    done,
    pending,
    unpredicted,
    outOfScope,
    scopes: scopes.length ? scopes : defaultScopes,
  };
}

const USAGE = "usage: precap.mjs path <slug> [--workdir <dir>] | template [<new PRECAP.md>] | validate (<PRECAP.md> | --stdin) [--workdir <dir>] [--check|--resume] [--json] | drift <PRECAP.md> [--workdir <dir>] [--base <ref>] [--scope <prefix>]... [--json]\n";

export function main(argv = process.argv.slice(2), { readStdin = () => readFileSync(0, "utf8") } = {}) {
  const [cmd, ...args] = argv;
  if (cmd === "-h" || cmd === "--help" || args.includes("-h") || args.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (cmd === "path") {
    let slug = null, explicitWorkdir = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--workdir") {
        const v = args[++i];
        if (!v || v.startsWith("-")) { process.stderr.write("missing value for --workdir\n"); return 2; }
        explicitWorkdir = v;
      } else if (a.startsWith("-")) {
        process.stderr.write("unknown option: " + a + "\n" + USAGE);
        return 2;
      } else if (!slug) {
        slug = a;
      } else {
        process.stderr.write("unexpected argument: " + a + "\n" + USAGE);
        return 2;
      }
    }
    if (!slug) { process.stderr.write(USAGE); return 2; }
    try {
      process.stdout.write(precapStatePath(slug, { workdir: explicitWorkdir ? resolve(explicitWorkdir) : process.cwd() }) + "\n");
      return 0;
    } catch (e) {
      process.stderr.write((e?.message || String(e)) + "\n");
      return 2;
    }
  }
  if (cmd === "template") {
    const file = args[0];
    if (args.length > 1 || (file && file.startsWith("-"))) {
      process.stderr.write(USAGE);
      return 2;
    }
    if (!file) {
      process.stdout.write(template() + "\n");
      return 0;
    }
    mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, template() + "\n", { flag: "wx", mode: 0o600 });
    } catch (e) {
      if (e.code === "EEXIST") {
        process.stderr.write(file + " already exists; check or revise it instead of starting over\n");
        return 1;
      }
      throw e;
    }
    process.stdout.write("wrote " + file + "\n");
    return 0;
  }
  if (cmd === "validate") {
    let file = null, useStdin = false, checkMode = false, json = false, explicitWorkdir = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--stdin") useStdin = true;
      else if (a === "--check" || a === "--resume") checkMode = true;
      else if (a === "--json") json = true;
      else if (a === "--workdir") {
        const v = args[++i];
        if (!v || v.startsWith("-")) { process.stderr.write("missing value for --workdir\n"); return 2; }
        explicitWorkdir = v;
      } else if (a.startsWith("-")) {
        process.stderr.write("unknown option: " + a + "\n" + USAGE);
        return 2;
      } else if (!file) {
        file = a;
      } else {
        process.stderr.write("unexpected argument: " + a + "\n" + USAGE);
        return 2;
      }
    }
    const failVal = (msg) => {
      if (json) process.stdout.write(JSON.stringify({ ok: false, error: msg }, null, 2) + "\n");
      else process.stderr.write(msg + "\n");
      return 2;
    };
    if (!useStdin && !file) return failVal(USAGE.trim());
    let text, cwd;
    if (useStdin) {
      text = readStdin();
      cwd = explicitWorkdir ? resolve(explicitWorkdir) : process.cwd();
    } else {
      if (!existsSync(file)) return failVal("no such file: " + file);
      text = readFileSync(file, "utf8");
      cwd = defaultCwdForFile(file, text, explicitWorkdir);
    }
    const r = validate(text, { cwd, checkMode });
    if (json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    else {
      for (const e of r.errors) process.stdout.write("error line " + e.line + ": " + e.message + "\n");
      for (const n of r.notes) process.stdout.write("note line " + n.line + ": " + n.message + "\n");
      process.stdout.write((r.ok ? "valid" : "invalid") + ": " + r.steps + " steps, " + r.footprint + " footprint paths, " + r.unverified + " unverified assumptions\n");
    }
    return r.ok ? 0 : 1;
  }
  if (cmd === "drift") {
    let file = null, base = "", json = args.includes("--json"), explicitWorkdir = null;
    const scopes = [];
    const failDrift = (msg) => {
      if (json) process.stdout.write(JSON.stringify({ ok: false, error: msg }, null, 2) + "\n");
      else process.stderr.write(msg + "\n");
      return 2;
    };
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--json") json = true;
      else if (a === "--workdir") {
        const v = args[++i];
        if (!v || v.startsWith("-")) return failDrift("missing value for --workdir");
        explicitWorkdir = v;
      } else if (a === "--scope") {
        const v = args[++i];
        if (!v || v.startsWith("-")) return failDrift("missing value for --scope");
        scopes.push(v);
      } else if (a === "--base") {
        const v = args[++i];
        if (!v || v.startsWith("-")) return failDrift("invalid or missing value for --base");
        base = v;
      } else if (a.startsWith("-")) {
        return failDrift("unknown option: " + a);
      } else if (!file) {
        file = a;
      } else {
        return failDrift("unexpected argument: " + a);
      }
    }
    if (!file) return failDrift(USAGE.trim());
    if (!existsSync(file)) return failDrift("no such file: " + file);
    const text = readFileSync(file, "utf8");
    const cwd = defaultCwdForFile(file, text, explicitWorkdir);
    let r;
    try {
      r = drift(text, { cwd, base, scopes });
    } catch (e) {
      const detail = String(e.stderr || e.message || "git error").trim().split("\n")[0];
      return failDrift("precap drift failed (is Workdir a git repository and does --base exist?): " + detail);
    }
    if (json) process.stdout.write(JSON.stringify({ ok: true, ...r }, null, 2) + "\n");
    else {
      process.stdout.write("base compared: " + r.base_compared + "\n");
      process.stdout.write("predicted and touched: " + r.done.length + "\n" + r.done.map((f) => "  " + f + "\n").join(""));
      process.stdout.write("predicted, not yet touched: " + r.pending.length + "\n" + r.pending.map((f) => "  " + f + "\n").join(""));
      process.stdout.write("touched, never predicted: " + r.unpredicted.length + "\n" + r.unpredicted.map((f) => "  " + f + "\n").join(""));
      process.stdout.write("touched outside the scope (" + r.scopes.join(", ") + "): " + r.outOfScope.length + "\n" + r.outOfScope.map((f) => "  " + f + "\n").join(""));
    }
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isMain()) process.exitCode = main();
