#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SECTIONS = ["Task", "End state", "Path", "Footprint", "Verification", "Forks", "Not done", "Assumptions", "Drift signals", "Revisions"];
const MAX_WORDS = 1500;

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
  const lines = text.split(/\r?\n/);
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

function checkCitation(raw, workdir) {
  if (/\s/.test(raw.trim()) || !looksLikePath(raw)) return null;
  const c = citation(raw.trim());
  const abs = isAbsolute(c.path) ? c.path : join(workdir, c.path);
  if (!existsSync(abs)) return "cites " + c.path + ", which does not exist";
  if (c.start == null) return null;
  if (!statSync(abs).isFile()) return "cites lines of " + c.path + ", which is not a file";
  const body = readFileSync(abs, "utf8");
  const count = body === "" ? 0 : body.replace(/\r?\n$/, "").split(/\r?\n/).length;
  if (c.start < 1 || c.end < c.start) return "cites a backwards or empty line range in " + c.path;
  if (c.end > count) return "cites line " + c.end + " of " + c.path + ", which has " + count + " lines";
  return null;
}

const PLACEHOLDER = /<[a-z][^<>]*>|\bTODO\b|\bTBD\b|\bFIXME\b/i;

export function validate(text, { cwd = process.cwd() } = {}) {
  const errors = [];
  const notes = [];
  const doc = parse(text);
  const workdir = doc.workdir ? resolve(cwd, doc.workdir) : "";
  if (!doc.workdir) errors.push({ line: 1, message: "no Workdir: line naming the folder the job edits" });
  else if (!existsSync(workdir)) errors.push({ line: 1, message: "Workdir " + doc.workdir + " does not exist" });
  for (const name of SECTIONS) if (!doc.sections[name]) errors.push({ line: 1, message: "missing section ## " + name });
  doc.lines.forEach((l, i) => {
    if (PLACEHOLDER.test(l) && !/^Workdir:/.test(l)) errors.push({ line: i + 1, message: "placeholder text left in (a <...> marker, TODO, TBD or FIXME)" });
  });
  const path = steps(doc.sections.Path);
  if (doc.sections.Path && !path.length) errors.push({ line: doc.sections.Path.start, message: "## Path has no numbered steps" });
  for (const s of path) {
    const grounded = s.body.find((b) => /^\s*Grounded in:/i.test(b.text));
    const checkpoint = s.body.find((b) => /^\s*Checkpoint:/i.test(b.text));
    if (!grounded) errors.push({ line: s.n, message: "step " + s.number + " has no Grounded in: line" });
    if (!checkpoint || !checkpoint.text.replace(/^\s*Checkpoint:/i, "").trim()) errors.push({ line: s.n, message: "step " + s.number + " has no Checkpoint" });
    if (grounded && workdir && existsSync(workdir)) {
      const cites = [...grounded.text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
      if (!cites.length) errors.push({ line: grounded.n, message: "step " + s.number + " is grounded in nothing in backticks (a path, command or commit)" });
      for (const c of cites) {
        const problem = checkCitation(c, workdir);
        if (problem) errors.push({ line: grounded.n, message: "step " + s.number + " " + problem });
      }
    }
  }
  const fp = footprint(doc.sections.Footprint);
  if (doc.sections.Footprint && !fp.length) errors.push({ line: doc.sections.Footprint.start, message: "## Footprint lists no paths tagged (new), (modified) or (deleted)" });
  if (workdir && existsSync(workdir)) {
    for (const f of fp) {
      const there = existsSync(join(workdir, f.path));
      if (f.kind === "new" && there) notes.push({ line: f.n, message: f.path + " is marked new and now exists (progress, if work has started)" });
      if (f.kind === "modified" && !there) errors.push({ line: f.n, message: f.path + " is marked modified but does not exist" });
    }
  }
  for (const l of doc.sections.Forks?.lines || []) {
    if (/^\s*[-*]\s+\S/.test(l.text) && !/Decided by:/i.test(l.text)) errors.push({ line: l.n, message: "fork has no Decided by:" });
  }
  for (const l of doc.sections.Assumptions?.lines || []) {
    if (/^\s*[-*]\s+\S/.test(l.text) && !/\[(verified|unverified)\]/i.test(l.text)) errors.push({ line: l.n, message: "assumption is not tagged [verified] or [unverified]" });
  }
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words > MAX_WORDS) notes.push({ line: 1, message: words + " words; aim for at most " + MAX_WORDS });
  const unverified = (doc.sections.Assumptions?.lines || []).filter((l) => /\[unverified\]/i.test(l.text)).length;
  return { ok: errors.length === 0, errors, notes, steps: path.length, footprint: fp.length, unverified };
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function parseStatusZ(out) {
  const files = [];
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return files;
}

export function touchedFiles(workdir, { base = "" } = {}) {
  const files = new Set();
  const prefix = git(["rev-parse", "--show-prefix"], workdir).trim();
  if (base) for (const f of git(["diff", "-z", "--name-only", "--relative", base + "...HEAD"], workdir).split("\0")) if (f) files.add(f);
  for (const f of parseStatusZ(git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], workdir))) if (f.startsWith(prefix)) files.add(f.slice(prefix.length));
  return [...files].sort();
}

export function drift(text, { cwd = process.cwd(), base = "", scopes = [], touched } = {}) {
  const doc = parse(text);
  const workdir = resolve(cwd, doc.workdir || ".");
  const predicted = footprint(doc.sections.Footprint).map((f) => f.path);
  const defaultScopes = [...new Set(predicted.map((p) => (p.includes("/") ? p.split("/")[0] + "/" : p)))];
  const inScope = (f) => (scopes.length ? scopes : defaultScopes).some((s) => f === s || f.startsWith(s.endsWith("/") ? s : s + "/"));
  const all = touched ?? touchedFiles(workdir, { base });
  const seen = all.filter(inScope);
  return {
    done: predicted.filter((p) => seen.includes(p)),
    pending: predicted.filter((p) => !seen.includes(p)),
    unpredicted: seen.filter((f) => !predicted.includes(f)),
    outOfScope: all.filter((f) => !inScope(f)),
    scopes: scopes.length ? scopes : defaultScopes,
  };
}

function main(argv) {
  const [cmd, file, ...rest] = argv;
  if (cmd === "template") {
    if (!file) {
      process.stdout.write(template() + "\n");
      return 0;
    }
    if (existsSync(file)) {
      process.stderr.write(file + " already exists; check or revise it instead of starting over\n");
      return 1;
    }
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, template() + "\n", { flag: "wx" });
    renameSync(tmp, file);
    process.stdout.write("wrote " + file + "\n");
    return 0;
  }
  if (!["validate", "drift"].includes(cmd) || !file) {
    process.stderr.write("usage: precap.mjs template [<new PRECAP.md>] | validate <PRECAP.md> | drift <PRECAP.md> [--base <ref>] [--scope <prefix>]... [--json]\n");
    return 2;
  }
  if (!existsSync(file)) {
    process.stderr.write("no such file: " + file + "\n");
    return 2;
  }
  const text = readFileSync(file, "utf8");
  const cwd = resolve(file, "..");
  const json = rest.includes("--json");
  if (cmd === "validate") {
    const r = validate(text, { cwd });
    if (json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
    else {
      for (const e of r.errors) process.stdout.write("error line " + e.line + ": " + e.message + "\n");
      for (const n of r.notes) process.stdout.write("note line " + n.line + ": " + n.message + "\n");
      process.stdout.write((r.ok ? "valid" : "invalid") + ": " + r.steps + " steps, " + r.footprint + " footprint paths, " + r.unverified + " unverified assumptions\n");
    }
    return r.ok ? 0 : 1;
  }
  const scopes = [];
  let base = "";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--scope") scopes.push(rest[++i]);
    else if (rest[i] === "--base") base = rest[++i];
  }
  const r = drift(text, { cwd, base, scopes });
  if (json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
  else {
    process.stdout.write("predicted and touched: " + r.done.length + "\n" + r.done.map((f) => "  " + f + "\n").join(""));
    process.stdout.write("predicted, not yet touched: " + r.pending.length + "\n" + r.pending.map((f) => "  " + f + "\n").join(""));
    process.stdout.write("touched, never predicted: " + r.unpredicted.length + "\n" + r.unpredicted.map((f) => "  " + f + "\n").join(""));
    process.stdout.write("touched outside the scope (" + r.scopes.join(", ") + "): " + r.outOfScope.length + "\n" + r.outOfScope.map((f) => "  " + f + "\n").join(""));
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
