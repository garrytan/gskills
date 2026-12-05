#!/usr/bin/env node
// Builds the cut-down versions of a skill that the Phase 1 pilot compares with the full skill (cases/phase1-prereg.md,
// "Arms"), by removal only, from the skill's folder, its cases/<skill>/contract-lines.json and, for a skill with scripts,
// its entry in cut-material.json beside this file. cases/README.md, "Cut-down versions", says what each variant keeps.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, "..", "..");
export const MATERIAL_FILE = join(HERE, "cut-material.json");
export const VARIANTS = ["core", "text-only", "tools-only"];

export class CutError extends Error {
  constructor(code, message) {
    super(code + ": " + message);
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new CutError(code, message);
};
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const words = (text) => text.split(/\s+/).filter(Boolean).length;

// The pinned runner's normalization of a logical line (gstack-evals src/skill-eval/lock/contract-lines.ts), so a
// contract line's text in contract-lines.json can be found again in SKILL.md.
export function normalize(s) {
  return s
    .replace(/^\s*(?:>\s?)+/, "")
    .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6})\s+/, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/`/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/(?<=^|[\s(["'])\*(?=\S)(.+?)(?<=\S)\*(?=$|[\s).,;:!?"'\]])/g, "$1")
    .replace(/(?<=^|[\s(["'])_(?=\S)(.+?)(?<=\S)_(?=$|[\s).,;:!?"'\]])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const TERMINAL = /[.?!:;]["'”’)\]*_`]*\s*$/;
const LIST_MARKER = /^\s*(?:[-*+]\s|\d+[.)]\s|[A-Z]\)\s)/;
const FENCE = /^\s*(?:>\s*)?(```+|~~~+)\s*([\w-]*)/;
const STEP = /^\s*\d+[.)]\s+\S/;

/** Each line's kind as the runner's extractor reads it: fm, fence (a delimiter), code (inside a fence), blank, heading, table or text. */
export function scan(lines) {
  const kind = new Array(lines.length);
  const fenceOf = new Array(lines.length).fill(-1);
  const fences = [];
  let i = 0;
  if (lines[0] === "---") {
    kind[0] = "fm";
    for (i = 1; i < lines.length && lines[i] !== "---"; i++) kind[i] = "fm";
    if (i >= lines.length) fail("CUT_FRONTMATTER", "the front matter never closes");
    kind[i++] = "fm";
  }
  let open = -1;
  for (; i < lines.length; i++) {
    const t = lines[i].trim();
    if (FENCE.test(lines[i])) {
      kind[i] = "fence";
      if (open < 0) open = i;
      else {
        fences.push({ open, close: i });
        for (let k = open; k <= i; k++) fenceOf[k] = fences.length - 1;
        open = -1;
      }
    } else if (open >= 0) kind[i] = "code";
    else if (!t || /^<!--.*-->$/.test(t) || /^(?:-{3,}|\*{3,})$/.test(t) || /^>\s*$/.test(t)) kind[i] = "blank";
    else if (/^#{1,6}\s+/.test(t)) kind[i] = "heading";
    else if (t.startsWith("|")) kind[i] = "table";
    else kind[i] = "text";
  }
  if (open >= 0) fail("CUT_FENCE", "the code block opened on line " + (open + 1) + " never closes");
  return { kind, fenceOf, fences };
}

const body = (line) => {
  const t = line.trim();
  return t.startsWith(">") ? t.replace(/^(?:>\s?)+/, "") : t;
};

/** Finds each contract line's unit (first and last line, 0-based) in SKILL.md, refusing any it cannot find exactly. */
export function contractUnits(lines, s, contract) {
  return contract.map((c) => {
    if (c.file !== "SKILL.md") fail("CUT_CONTRACT_FILE", c.id + " is in " + c.file + "; only SKILL.md contract lines are supported");
    if (sha256(c.text) !== c.text_sha256) fail("CUT_CONTRACT_SHA", c.id + ": text_sha256 does not match its text");
    const start = Number(String(c.id).split(":").pop()) - 1;
    const k = s.kind[start];
    if (k === "heading" || k === "table" || k === "code") {
      const t = lines[start].trim();
      if (normalize(k === "heading" ? t.replace(/^#{1,6}\s+/, "") : t) === c.text) return { id: c.id, start, end: start, kind: k };
    } else if (k === "text") {
      let raw = body(lines[start]);
      for (let end = start; ; ) {
        if (normalize(raw) === c.text) return { id: c.id, start, end, kind: k };
        end++;
        if (end >= lines.length || s.kind[end] !== "text" || LIST_MARKER.test(body(lines[end]))) break;
        raw += " " + body(lines[end]);
      }
    }
    fail("CUT_CONTRACT_UNRESOLVED", c.id + " does not match SKILL.md at line " + (start + 1) + "; rebuild contract-lines.json (cases/README.md)");
  });
}

/** The lines of every numbered step: a numbered list item at any depth, its own paragraph only (not the bullets, tables or code under it). */
export function stepLines(lines, s) {
  const out = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (s.kind[i] !== "text" || !STEP.test(lines[i])) continue;
    out.add(i);
    for (let k = i + 1; k < lines.length && s.kind[k] === "text" && !LIST_MARKER.test(lines[k]); k++) out.add(k);
  }
  return out;
}

const rangeOf = (spec) => {
  const [a, b] = String(spec).split("-").map(Number);
  return [a - 1, (b ?? a) - 1];
};

/** Material entries as whole lines (0-based) and partial sentences, checked against SKILL.md. */
function readMaterial(lines, s, entry, inContract) {
  const whole = new Set();
  const partial = new Map();
  for (const m of entry.material) {
    if (m.text !== undefined) {
      const i = m.line - 1;
      if (!lines[i] || lines[i].split(m.text).length !== 2) fail("CUT_MATERIAL", "line " + m.line + " does not hold its listed sentence exactly once");
      if (inContract.has(i)) fail("CUT_MATERIAL_CONTRACT", "line " + m.line + " is part of a contract line, which is never cut");
      partial.set(i, m.text);
      continue;
    }
    const [a, b] = rangeOf(m.lines);
    if (!(a >= 0 && b >= a && b < lines.length)) fail("CUT_MATERIAL", "lines " + m.lines + " are outside SKILL.md");
    for (let i = a; i <= b; i++) {
      if (inContract.has(i)) fail("CUT_MATERIAL_CONTRACT", "line " + (i + 1) + " is part of a contract line, which is never cut");
      if (s.kind[i] === "fm") fail("CUT_MATERIAL", "line " + (i + 1) + " is front matter, which every variant keeps");
      whole.add(i);
    }
  }
  for (const f of s.fences) {
    const n = [...Array(f.close - f.open + 1).keys()].filter((k) => whole.has(f.open + k)).length;
    if (n && n !== f.close - f.open + 1) fail("CUT_MATERIAL", "lines " + (f.open + 1) + "-" + (f.close + 1) + " are one code block; list all of it or none");
  }
  return { whole, partial };
}

/** Keeps a code block's delimiters when any line inside it is kept, and a table's header and separator when any row is. */
function addStructure(lines, s, keep) {
  for (const f of s.fences) {
    let any = false;
    for (let k = f.open + 1; k < f.close; k++) if (keep[k] !== null) any = true;
    if (any) keep[f.open] = keep[f.close] = "whole";
  }
  for (let i = 0; i < lines.length; i++) {
    if (s.kind[i] !== "table" || (i > 0 && s.kind[i - 1] === "table")) continue;
    let end = i;
    while (end + 1 < lines.length && s.kind[end + 1] === "table") end++;
    let any = false;
    for (let k = i; k <= end; k++) if (keep[k] !== null) any = true;
    if (!any) continue;
    keep[i] = "whole";
    if (i + 1 <= end && /^\|[-:|\s]+\|$/.test(lines[i + 1].trim())) keep[i + 1] = "whole";
  }
}

/** Emits the kept lines with runs of blank lines collapsed to one; returns the text and each output line's source line. */
function emit(lines, s, keep) {
  const out = [];
  const from = [];
  for (let i = 0; i < lines.length; i++) {
    let line = null;
    if (keep[i] === "whole") line = lines[i];
    else if (typeof keep[i] === "string") line = keep[i];
    else if (s.kind[i] === "blank" && !lines[i].trim()) line = "";
    if (line === null) continue;
    line = line.replace(/\s+$/, "");
    if (!line && keep[i] !== "whole" && (keep[i] !== null || !out.length || out[out.length - 1] === "")) continue;
    out.push(line);
    from.push(i);
  }
  while (out.length && out[out.length - 1] === "") {
    out.pop();
    from.pop();
  }
  return { text: out.join("\n") + "\n", out, from };
}

/** Checks that every contract line is still one logical line of its own in the output, as the runner's extractor reads it. */
function checkUnits(lines, s, units, out, from) {
  const at = new Map(from.map((src, o) => [src, o]));
  const sep = (o) => o < 0 || o >= out.length || !out[o].trim() || /^#{1,6}\s/.test(out[o].trim()) || out[o].trim().startsWith("|") || FENCE.test(out[o]) || /^---$/.test(out[o]);
  for (const u of units) {
    const os = at.get(u.start);
    const oe = at.get(u.end);
    if (os === undefined || oe === undefined || oe - os !== u.end - u.start) fail("CUT_UNIT_BROKEN", u.id + " is not kept whole");
    for (let k = 0; k <= u.end - u.start; k++) if (out[os + k] !== lines[u.start + k].replace(/\s+$/, "")) fail("CUT_UNIT_BROKEN", u.id + " changed");
    if (u.kind !== "text") continue;
    const startsFresh = sep(os - 1) || TERMINAL.test(out[os - 1]) || LIST_MARKER.test(body(out[os]));
    const endsClean = sep(oe + 1) || TERMINAL.test(out[oe]) || LIST_MARKER.test(body(out[oe + 1]));
    if (!startsFresh || !endsClean) fail("CUT_UNIT_MERGED", u.id + " would join a neighbouring line in the cut, so the runner would read it as rewritten");
  }
}

/** Lines of the text-only cut that still name a removed script, a flag of a removed command or a script in words. */
function references(out, from, s, scripts, flags) {
  const hits = [];
  const names = scripts.map((p) => p.split("/").pop());
  for (let o = 0; o < out.length; o++) {
    if (s.kind[from[o]] === "fm") continue;
    const line = out[o];
    const named = line.includes("scripts/") || names.some((n) => line.includes(n));
    const flagged = flags.some((f) => new RegExp("(^|[^\\w-])" + f + "(?![\\w-])").test(line));
    const worded = /\b(?:script|scripts|scorer|crawler)\b/i.test(line);
    if (named || flagged || worded) hits.push({ line: from[o] + 1, named });
  }
  return hits;
}

/** Every file under dir, refusing a symbolic link anywhere, dir itself included, so nothing is read from outside it. */
function listFiles(dir, rel = "") {
  if (!rel && lstatSync(dir).isSymbolicLink()) fail("CUT_LINK", dir + " is a link; a skill folder holds only plain files");
  const found = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const r = rel ? rel + "/" + name : name;
    const st = lstatSync(join(dir, r));
    if (st.isSymbolicLink()) fail("CUT_LINK", r + " is a link; a skill folder holds only plain files");
    if (st.isDirectory()) found.push(...listFiles(dir, r));
    else found.push(r);
  }
  return found;
}

/**
 * Cuts one skill. skillDir holds the full skill, contract is its contract-lines.json, material its cut-material.json entry
 * (null for a skill without scripts). Returns every file of the cut with its bytes and mode, and a summary.
 */
export function cut(skillDir, skill, variant, contract, material) {
  if (!VARIANTS.includes(variant)) fail("CUT_VARIANT", "variant must be one of " + VARIANTS.join(", "));
  const files = listFiles(skillDir);
  const scripts = files.filter((f) => f.startsWith("scripts/"));
  if (variant === "core" && scripts.length) fail("CUT_VARIANT", skill + " has scripts; core is for skills without them (use text-only or tools-only)");
  if (variant !== "core" && !scripts.length) fail("CUT_VARIANT", skill + " has no scripts; " + variant + " is for skills with them (use core)");
  if (variant !== "core" && !material) fail("CUT_MATERIAL", skill + " has no entry in cut-material.json");
  const full = readFileSync(join(skillDir, "SKILL.md"), "utf8");
  if (material && sha256(full) !== material.skill_md_sha256) fail("CUT_STALE", skill + "/SKILL.md is not the one cut-material.json was written for; update its line numbers and skill_md_sha256");
  const lines = full.replace(/\n$/, "").split("\n");
  const s = scan(lines);
  const units = contractUnits(lines, s, contract);
  const inContract = new Set(units.flatMap((u) => [...Array(u.end - u.start + 1).keys()].map((k) => u.start + k)));
  const mat = material ? readMaterial(lines, s, material, inContract) : { whole: new Set(), partial: new Map() };
  const keep = new Array(lines.length).fill(null);
  if (variant === "text-only") {
    for (let i = 0; i < lines.length; i++) if (s.kind[i] !== "blank" || lines[i].trim()) keep[i] = "whole";
    for (const i of mat.whole) keep[i] = null;
    for (const [i, t] of mat.partial) keep[i] = lines[i].replace(t, "");
  } else {
    const steps = stepLines(lines, s);
    for (let i = 0; i < lines.length; i++) if (s.kind[i] === "fm" || s.kind[i] === "heading" || steps.has(i) || inContract.has(i)) keep[i] = "whole";
    if (variant === "tools-only") {
      for (const i of mat.whole) keep[i] = "whole";
      for (const [i, t] of mat.partial) if (keep[i] === null) keep[i] = t;
    }
  }
  addStructure(lines, s, keep);
  const { text, out, from } = emit(lines, s, keep);
  checkUnits(lines, s, units, out, from);
  const kept = [];
  if (variant === "text-only") {
    const flags = [...new Set([...mat.whole].filter((i) => s.kind[i] === "code").flatMap((i) => lines[i].match(/--[a-z][\w-]*/g) ?? []))];
    const listed = new Set(material.kept_references.map((r) => r.line));
    for (const r of material.kept_references) if (!from.includes(r.line - 1)) fail("CUT_REFERENCE_GONE", "kept reference on line " + r.line + " is not in the cut");
    const hits = references(out, from, s, scripts, flags);
    for (const h of hits) if (h.named) fail("CUT_PATH_LEFT", "line " + h.line + " still names a removed script file");
    for (const h of hits) if (!listed.has(h.line)) fail("CUT_REFERENCE_UNLISTED", "line " + h.line + " still refers to a removed script; list it in kept_references or as material");
    kept.push(...material.kept_references);
  }
  const result = new Map();
  for (const f of files) {
    if (variant !== "tools-only" && f.startsWith("scripts/")) continue;
    const mode = statSync(join(skillDir, f)).mode & 0o777;
    result.set(f, { data: f === "SKILL.md" ? Buffer.from(text) : readFileSync(join(skillDir, f)), mode });
  }
  return {
    files: result,
    summary: {
      skill,
      variant,
      words_full: words(full),
      words_cut: words(text),
      lines_full: lines.length,
      lines_cut: out.length,
      contract_lines_kept: units.length,
      files_removed: files.filter((f) => !result.has(f)),
      partial_removals: variant === "text-only" ? [...mat.partial.entries()].map(([i, t]) => ({ line: i + 1, removed: t.trim() })) : [],
      kept_references: kept,
    },
  };
}

export function readMaterialFile(file = MATERIAL_FILE) {
  const m = JSON.parse(readFileSync(file, "utf8"));
  if (m.schema_version !== 1) fail("CUT_MATERIAL", "unknown cut-material.json schema_version");
  return m.skills;
}

/** Cuts skills/<skill> under root, with root's cases/<skill>/contract-lines.json. */
export function cutInRoot(root, skill, variant, materials = readMaterialFile()) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(skill ?? "")) fail("CUT_USAGE", "--skill names a skill folder");
  const dir = join(root, "skills", skill);
  const lines = join(root, "cases", skill, "contract-lines.json");
  if (!existsSync(join(dir, "SKILL.md"))) fail("CUT_USAGE", "no skills/" + skill + "/SKILL.md under " + root);
  if (!existsSync(lines)) fail("CUT_USAGE", "no cases/" + skill + "/contract-lines.json under " + root);
  for (const p of [join(root, "skills"), dir, join(root, "cases"), join(root, "cases", skill), lines]) if (lstatSync(p).isSymbolicLink()) fail("CUT_LINK", p + " is a link");
  return cut(dir, skill, variant, JSON.parse(readFileSync(lines, "utf8")), materials[skill] ?? null);
}

function writeFiles(files, dest) {
  for (const [rel, f] of files) {
    mkdirSync(dirname(join(dest, rel)), { recursive: true });
    writeFileSync(join(dest, rel), f.data, { flag: "wx" });
    chmodSync(join(dest, rel), f.mode);
  }
}

/**
 * Writes a cut into dest. Without replace, dest must be new or empty and nothing in it is ever deleted. With replace,
 * the cut is written beside dest first and swapped in only once every file is written, so an interrupted write leaves
 * the old folder in place.
 */
export function writeCut(files, dest, { replace = false } = {}) {
  if (!replace) {
    if (existsSync(dest) && (!statSync(dest).isDirectory() || readdirSync(dest).length)) fail("CUT_OUT_USED", dest + " must be a new or empty folder");
    mkdirSync(dest, { recursive: true });
    writeFiles(files, dest);
    return;
  }
  const staged = mkdtempSync(join(dirname(dest), ".cut-"));
  try {
    writeFiles(files, staged);
  } catch (e) {
    rmSync(staged, { recursive: true, force: true });
    throw e;
  }
  const old = staged + ".old";
  renameSync(dest, old);
  renameSync(staged, dest);
  rmSync(old, { recursive: true, force: true });
}

const git = (repo, args, opts = {}) => {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: opts.encoding ?? "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) fail("CUT_GIT", "git " + args.join(" ") + " failed: " + String(r.stderr).trim());
  return r.stdout;
};

function extract(repo, commit, paths, dest) {
  mkdirSync(dest, { recursive: true });
  const tar = join(dest, ".x.tar");
  git(repo, ["archive", "--format=tar", "-o", tar, commit, ...paths]);
  const x = spawnSync("tar", ["-xf", tar, "-C", dest]);
  rmSync(tar, { force: true });
  if (x.status !== 0) fail("CUT_GIT", "could not unpack " + commit);
}

/**
 * Checks a candidate commit: its tree differs from its parent only inside skills/<skill>/, base (default: the candidate's
 * parent) holds the same skills/<skill> and cases/<skill>/contract-lines.json as that parent, and the candidate's folder is
 * exactly their cut.
 */
export function verify(repo, commit, skill, variant, base = null) {
  const parents = git(repo, ["rev-list", "--parents", "-n", "1", commit]).trim().split(" ").slice(1);
  if (parents.length !== 1) fail("CUT_COMMIT_SCOPE", commit + " must have exactly one parent");
  const changed = git(repo, ["diff", "--name-only", "--no-renames", parents[0], commit]).trim().split("\n").filter(Boolean);
  const outside = changed.filter((p) => !p.startsWith("skills/" + skill + "/"));
  if (outside.length) fail("CUT_COMMIT_SCOPE", commit + " also changes " + outside.slice(0, 5).join(", "));
  const from = base ?? parents[0];
  for (const p of ["skills/" + skill, "cases/" + skill + "/contract-lines.json"]) {
    if (git(repo, ["rev-parse", parents[0] + ":" + p]).trim() !== git(repo, ["rev-parse", from + ":" + p]).trim()) fail("CUT_BASE_DRIFT", p + " at " + from + " differs from the one the candidate was cut from; rebuild the candidate from " + from);
  }
  const tmp = mkdtempSync(join(tmpdir(), "gskills-cut-"));
  try {
    extract(repo, from, ["skills/" + skill, "cases/" + skill + "/contract-lines.json"], join(tmp, "base"));
    extract(repo, commit, ["skills/" + skill], join(tmp, "candidate"));
    const want = cutInRoot(join(tmp, "base"), skill, variant);
    const dir = join(tmp, "candidate", "skills", skill);
    const have = listFiles(dir);
    const diff = [];
    for (const f of new Set([...have, ...want.files.keys()])) {
      const w = want.files.get(f);
      if (!w || !have.includes(f)) diff.push(f + (w ? " missing" : " extra"));
      else if (!readFileSync(join(dir, f)).equals(w.data)) diff.push(f + " differs");
      else if ((statSync(join(dir, f)).mode & 0o111) !== (w.mode & 0o111)) diff.push(f + " mode differs");
    }
    if (diff.length) fail("CUT_MISMATCH", commit + " is not the " + variant + " cut of " + skill + " at " + from + ": " + diff.join(", "));
    return { ...want.summary, commit: git(repo, ["rev-parse", commit]).trim(), base: git(repo, ["rev-parse", from]).trim() };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const USAGE = [
  "usage: node tools/cases/cut.mjs build  --skill <name> --variant core|text-only|tools-only --out <dir> [--root <repo>]",
  "       node tools/cases/cut.mjs apply  --skill <name> --variant <variant> [--root <repo>]   (rewrites skills/<name> in place)",
  "       node tools/cases/cut.mjs verify --skill <name> --variant <variant> --commit <sha> [--base <sha>] [--root <repo>]",
].join("\n");

function main(argv) {
  const [cmd, ...rest] = argv;
  const o = { root: REPO };
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!["--skill", "--variant", "--out", "--root", "--commit", "--base"].includes(k) || rest[i + 1] === undefined) fail("CUT_USAGE", USAGE);
    o[k.slice(2)] = rest[++i];
  }
  o.root = resolve(o.root);
  if (cmd === "build" && o.out) {
    const r = cutInRoot(o.root, o.skill, o.variant);
    writeCut(r.files, resolve(o.out));
    return r.summary;
  }
  if (cmd === "apply") {
    const r = cutInRoot(o.root, o.skill, o.variant);
    writeCut(r.files, join(o.root, "skills", o.skill), { replace: true });
    return r.summary;
  }
  if (cmd === "verify" && o.commit) return verify(o.root, o.commit, o.skill, o.variant, o.base ?? null);
  fail("CUT_USAGE", USAGE);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))));
  } catch (e) {
    console.error(e instanceof CutError ? e.message : e);
    process.exit(e instanceof CutError && e.code === "CUT_USAGE" ? 2 : 1);
  }
}
