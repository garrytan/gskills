#!/usr/bin/env node
// Deterministic Wave-1b provenance backfill script for unlocked skills.
// Stamps updated_at (from git log -1 --format=%cs -- skills/<slug>/),
// authored_by (unknown/pre-provenance when absent, preserving valid existing),
// and eval: ONLY when a verified receipt under skills/<slug>/evals/ matches
// live skill_sha256, closure_sha256, and suite_sha256.
// Locked upstream GBrain skills (config/locked-upstream-skills.json) are skipped
// and remain byte-identical.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFrontmatter } from "../../lib/load-check.mjs";
import {
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  formatUtcDate,
  isValidCalendarIsoDate,
  loadLockedUpstreamSkills,
  normalizeAuthorModel,
  safeReadRegularBytes,
  stampSkillFrontmatter,
  validateEvalBlock,
  validateIsoDate,
} from "../../lib/skill-provenance.mjs";

const USAGE = "usage: node tools/check/backfill-provenance.mjs [--root DIR] [--only slug,slug] [--dry-run] [--json]";

function defaultGitDate(root, slug) {
  try {
    const out = execFileSync(
      "git",
      ["-C", root, "log", "-1", "--format=%cs", "--", "skills/" + slug + "/"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(out)) return out;
  } catch {}
  return null;
}

function collectReceiptCandidates(evalsDir) {
  const files = [];
  for (const folder of ["receipts", "results"]) {
    const dir = path.join(evalsDir, folder);
    const dst = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!dst || !dst.isDirectory() || dst.isSymbolicLink()) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".json")) {
        files.push({ file: full, relPath: folder + "/" + entry.name });
      } else if (entry.isDirectory()) {
        const nested = path.join(full, "eval-stamp.json");
        const nst = fs.lstatSync(nested, { throwIfNoEntry: false });
        if (nst && nst.isFile() && !nst.isSymbolicLink()) {
          files.push({ file: nested, relPath: folder + "/" + entry.name + "/eval-stamp.json" });
        }
      }
    }
  }
  return files;
}

function parseRecordedAtMs(raw) {
  if (typeof raw !== "string" || !raw.trim()) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function compareReceiptsNewestFirst(a, b) {
  if (a.ev.date !== b.ev.date) return a.ev.date > b.ev.date ? -1 : 1;
  if (a.recordedAtMs !== b.recordedAtMs) return b.recordedAtMs - a.recordedAtMs;
  if (a.ev.pass !== b.ev.pass) return a.ev.pass === false ? -1 : 1;
  if (a.ev.run_id !== b.ev.run_id) return a.ev.run_id > b.ev.run_id ? -1 : 1;
  return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
}

function findVerifiedEvalReceipt(skillDir, { skillsRoots, trustedBases = [], nowUtc }) {
  const evalsDir = path.join(skillDir, "evals");
  const st = fs.lstatSync(evalsDir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return null;

  // Only scan ephemeral receipt folders excluded from computeSuiteDigest();
  // placing eval-stamp.json directly in evals/ would invalidate suite_sha256.
  const candidates = collectReceiptCandidates(evalsDir);
  if (!candidates.length) return null;
  const suite = computeSuiteDigest(skillDir);
  if (!suite.available || !suite.digest) return null;
  const liveSkillSha = computeSkillContentDigest(skillDir, { trustedBases });
  const liveClosure = computeClosureDigest(skillDir, { skillsRoots, trustedBases });
  if (!liveClosure.ok || !liveClosure.digest) return null;

  const valid = [];
  for (const { file, relPath } of candidates) {
    const read = safeReadRegularBytes(file, { maxBytes: 1 << 20 });
    if (!read.ok) continue;
    let doc;
    try { doc = JSON.parse(read.buffer.toString("utf8")); } catch { continue; }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
    if (doc.declined === true || doc.stamped === false) continue;
    const ev = doc.eval && typeof doc.eval === "object" && !Array.isArray(doc.eval) ? doc.eval : doc;
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) continue;
    if (validateEvalBlock(ev, { nowUtc }).length > 0) continue;
    if (ev.pass === true && ev.score < suite.pass_threshold) continue;
    if (ev.skill_sha256 !== liveSkillSha) continue;
    if (ev.closure_sha256 !== liveClosure.digest) continue;
    if (ev.suite_sha256 !== suite.digest) continue;
    valid.push({ ev, recordedAtMs: parseRecordedAtMs(doc.recorded_at), relPath });
  }
  if (!valid.length) return null;
  valid.sort(compareReceiptsNewestFirst);
  return valid[0].ev;
}

export function backfillProvenance({
  root = process.cwd(),
  dryRun = false,
  only = null,
  nowUtc = Date.now(),
  gitDateFn = defaultGitDate,
} = {}) {
  const absRoot = path.resolve(root);
  const locked = loadLockedUpstreamSkills({ root: absRoot }).skills;
  const skillsRoot = path.join(absRoot, "skills");
  if (!fs.existsSync(skillsRoot)) {
    return { ok: true, dry_run: dryRun, stamped: [], unchanged: [], skipped_locked: [], errors: [] };
  }
  const onlySet = only && only.length ? new Set(only) : null;
  const slugs = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.lstatSync(path.join(skillsRoot, e.name, "SKILL.md"), { throwIfNoEntry: false }))
    .map((e) => e.name)
    .sort()
    .filter((s) => !onlySet || onlySet.has(s));

  const stamped = [];
  const unchanged = [];
  const skipped_locked = [];
  const errors = [];

  for (const slug of slugs) {
    if (locked.has(slug)) {
      skipped_locked.push(slug);
      continue;
    }
    const skillDir = path.join(skillsRoot, slug);
    const mdPath = path.join(skillDir, "SKILL.md");
    try {
      const read = safeReadRegularBytes(mdPath);
      if (!read.ok) throw new Error("Cannot read SKILL.md: " + read.reason);
      const fm = readFrontmatter(read.buffer.toString("utf8"));
      const existingAuthor = fm.data?.authored_by;
      const empty = existingAuthor == null || (typeof existingAuthor === "string" && !existingAuthor.trim());
      const normalized = normalizeAuthorModel(empty ? "unknown/pre-provenance" : existingAuthor);
      if (!normalized.ok) throw new Error("Invalid authored_by: " + normalized.error);
      const author = normalized.canonical;
      const existingDate = typeof fm.data?.updated_at === "string" && validateIsoDate(fm.data.updated_at, { nowUtc }).ok
        ? fm.data.updated_at.trim()
        : null;
      const updatedAt = existingDate || gitDateFn(absRoot, slug) || formatUtcDate(nowUtc);
      const rawExistingEvalDate = typeof fm.data?.eval?.date === "string" ? fm.data.eval.date.trim() : null;
      const existingEvalDate = rawExistingEvalDate && isValidCalendarIsoDate(rawExistingEvalDate) ? rawExistingEvalDate : null;
      const candidateEval = findVerifiedEvalReceipt(skillDir, { skillsRoots: [skillsRoot], trustedBases: [absRoot], nowUtc });
      const verifiedEval = candidateEval && (!existingEvalDate || candidateEval.date >= existingEvalDate) ? candidateEval : null;
      const needAuthor = empty || typeof existingAuthor !== "string" || existingAuthor.trim() !== author;
      const needDate = !existingDate;
      if (!needAuthor && !needDate && !verifiedEval) {
        unchanged.push(slug);
        continue;
      }

      const res = stampSkillFrontmatter(skillDir, {
        slug,
        ...(needAuthor ? { model: author } : {}),
        ...(needDate ? { updatedAt } : {}),
        ...(verifiedEval ? { evalData: verifiedEval, evalImportMode: false } : {}),
        lockedSkills: locked,
        skillsRoots: [skillsRoot],
        trustedBases: [absRoot],
        nowUtc,
        dryRun,
      });
      if (res.changed) stamped.push({ slug, authored_by: author, updated_at: updatedAt, eval_stamped: Boolean(verifiedEval) });
      else unchanged.push(slug);
    } catch (e) {
      errors.push({ slug, code: e?.code ?? "BACKFILL_ERROR", message: e?.message ?? String(e) });
    }
  }

  return {
    ok: errors.length === 0,
    dry_run: dryRun,
    stamped,
    unchanged,
    skipped_locked,
    errors,
  };
}

function main(argv) {
  let root = process.cwd();
  let dryRun = false;
  let json = false;
  let only = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") root = argv[++i];
    else if (a === "--only") only = (argv[++i] || "").split(",").filter(Boolean);
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") { console.log(USAGE); return 0; }
    else { console.error(USAGE); return 2; }
  }
  const res = backfillProvenance({ root, dryRun, only });
  if (json) console.log(JSON.stringify(res, null, 2));
  else {
    console.log(
      (dryRun ? "Dry run: " : "") +
        res.stamped.length +
        " stamped, " +
        res.unchanged.length +
        " unchanged, " +
        res.skipped_locked.length +
        " skipped (upstream-locked), " +
        res.errors.length +
        " error(s)",
    );
    for (const err of res.errors) console.error(err.slug + ": " + err.code + ": " + err.message);
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
