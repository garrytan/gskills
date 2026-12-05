#!/usr/bin/env node
// Three-way merge of a skill folder: the user's edited copy, the version they started from, and the new version.
// Writes the result to a new folder and lists every file that needs a person's decision. Never touches its inputs;
// "apply" hands a checked result to `gskills mine merge <skill> --apply` when gskills keeps an update to that skill
// waiting, which saves it to the user's history and writes every installed copy, after keeping a backup of the live
// copy. Otherwise it swaps the folder in itself.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const gitRun = (args, encoding = "utf8") => spawnSync("git", args, { encoding, maxBuffer: 1 << 28 });
const home = () => process.env.GSKILLS_HOME || join(homedir(), ".gskills");

// Every entry under root: a file as its content hash plus " x" when executable, a symlink as "link:<target>".
function files(root, withModes = false) {
  const out = new Map();
  if (!root || !existsSync(root)) return out;
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      if (n === ".git") continue;
      const p = join(d, n);
      const s = lstatSync(p);
      if (s.isSymbolicLink()) out.set(relative(root, p), "link:" + readlinkSync(p));
      else if (s.isDirectory()) walk(p);
      else if (s.isFile()) out.set(relative(root, p), createHash("sha256").update(readFileSync(p)).digest("hex") + (withModes ? " m" + (s.mode & 0o777).toString(8) : "") + (s.mode & 0o111 ? " x" : ""));
    }
  };
  walk(root);
  return out;
}

const digest = (d, withModes = true) => createHash("sha256").update([...files(d, withModes)].sort().map((e) => e.join(" ")).join("\n")).digest("hex");
const links = (m) => [...m].filter(([, v]) => v.startsWith("link:")).map(([k]) => k);
const isText = (p) => !readFileSync(p).subarray(0, 8000).includes(0);
const executable = (sig) => Boolean(sig && sig.endsWith(" x"));

// Lines that differ between two folders, counted as unmatched lines on either side; a mode-only change counts one.
function distance(a, b) {
  const A = files(a), B = files(b);
  let n = 0;
  for (const rel of new Set([...A.keys(), ...B.keys()])) {
    const x = A.get(rel), y = B.get(rel);
    if (x === y) continue;
    if (x?.startsWith("link:") || y?.startsWith("link:")) { n++; continue; }
    const lines = (d, sig) => (sig ? readFileSync(join(d, rel), "utf8").split("\n") : []);
    const left = new Map();
    for (const l of lines(a, x)) left.set(l, (left.get(l) || 0) + 1);
    for (const l of lines(b, y)) { const c = left.get(l) || 0; if (c) left.set(l, c - 1); else n++; }
    for (const c of left.values()) n += c;
    if (x && y && x.split(" ")[0] === y.split(" ")[0]) n++;
  }
  return n;
}

export function mergeSkill(mine, base, theirs, out, { git = gitRun } = {}) {
  if (existsSync(out)) return { ok: false, error: "the output folder " + out + " already exists; pick a new one" };
  const M = files(mine), B = files(base), T = files(theirs);
  const linked = [["your copy", M], ["the base", B], ["the new version", T]].flatMap(([who, m]) => links(m).map((rel) => rel + " in " + who));
  if (linked.length) return { ok: false, error: "symlinks are not merged: " + linked.join(", ") + ". Replace each with the file it points to, or merge this skill by hand." };
  const names = [...new Set([...M.keys(), ...B.keys(), ...T.keys()])].sort();
  const kind = (m, p) => (m.has(p) ? "a file" : [...m.keys()].some((q) => q.startsWith(p + "/")) ? "a folder" : "absent");
  const clashes = names.filter((p) => names.some((q) => q.startsWith(p + "/"))).map((p) => p + " (" + [["yours", M], ["base", B], ["new", T]].map(([who, m]) => who + ": " + kind(m, p)).join(", ") + ")");
  if (clashes.length) return { ok: false, error: "a path is a file in one copy and a folder in another, so no merged folder was written; decide each by hand: " + clashes.join("; "), conflicts: clashes };
  const result = { ok: true, out, yours_digest: digest(mine), kept_mine: [], took_new: [], merged: [], conflicts: [], deleted: [], same: [] };
  const put = (rel, from) => { mkdirSync(dirname(join(out, rel)), { recursive: true }); cpSync(from, join(out, rel)); };
  const note = sidecar(out);
  if (lstatSync(note, { throwIfNoEntry: false })) return { ok: false, error: note + " already exists; remove it or pick a new output folder" };
  mkdirSync(out, { recursive: true });
  const tmp = note + ".new-" + process.pid;
  writeFileSync(tmp, JSON.stringify({ theirs: digest(theirs, false) }) + "\n", { flag: "wx" });
  renameSync(tmp, note);
  for (const rel of names) {
    const m = M.get(rel), b = B.get(rel), t = T.get(rel);
    if (m === t) { if (m) put(rel, join(mine, rel)); result.same.push(rel); continue; }
    if (m === b) { if (t) { put(rel, join(theirs, rel)); result.took_new.push(rel); } else result.deleted.push(rel + " (removed in the new version)"); continue; }
    if (t === b) { if (m) { put(rel, join(mine, rel)); result.kept_mine.push(rel); } else result.deleted.push(rel + " (you removed it)"); continue; }
    if (!m || !t) { put(rel, join(m ? mine : theirs, rel)); writeFileSync(join(out, rel + ".removed"), (m ? "The new version removes " : "You removed ") + basename(rel) + (m ? ", and you changed it." : ", and the new version changed it.") + " Keep the file or delete it, then delete this note.\n"); result.conflicts.push(rel + (m ? " (the new version removed a file you changed; your copy kept, with a .removed note beside it)" : " (you removed a file the new version changed; the new copy kept, with a .removed note beside it)")); continue; }
    if (!b || !isText(join(mine, rel)) || !isText(join(theirs, rel))) { put(rel, join(mine, rel)); writeFileSync(join(out, rel + ".new"), readFileSync(join(theirs, rel))); result.conflicts.push(rel + " (no common base or not text: yours kept, the new one beside it as .new)"); continue; }
    const r = git(["merge-file", "-p", "-L", "yours", "-L", "base", "-L", "new", join(mine, rel), join(base, rel), join(theirs, rel)], "buffer");
    if (r.status < 0 || r.status === null || r.status > 127) return { ok: false, error: "git merge-file failed on " + rel };
    mkdirSync(dirname(join(out, rel)), { recursive: true });
    writeFileSync(join(out, rel), r.stdout);
    const own = lstatSync(join(mine, rel)).mode & 0o666;
    chmodSync(join(out, rel), (executable(m) === executable(b) ? executable(t) : executable(m)) ? own | ((own & 0o444) >> 2) : own);
    (r.status === 0 ? result.merged : result.conflicts).push(rel + (r.status === 0 ? "" : " (" + r.status + " conflict block" + (r.status > 1 ? "s" : "") + " marked <<<<<<< yours / >>>>>>> new)"));
  }
  result.clean = result.conflicts.length === 0;
  return result;
}

// One committed version of a skill (the files under prefix in rev) written to a temporary folder, or null if that
// commit has no plain-file copy. repo is the git arguments that pick the repository.
function gitVersion(repo, rev, prefix, name, git, temp) {
  const ls = git([...repo, "ls-tree", "-r", "-z", rev, ...(prefix ? ["--", prefix] : [])]);
  const entries = ls.status === 0 ? ls.stdout.split("\0").filter(Boolean).map((l) => /^(100644|100755) blob (\w+)\t(.+)$/s.exec(l)) : [];
  if (!entries.length || entries.some((e) => !e) || !entries.some((e) => e[3] === prefix + "SKILL.md")) return null;
  const dir = mkdtempSync(join(tmpdir(), name + "-" + rev.slice(0, 12) + "-"));
  temp.push(dir);
  for (const [, mode, blob, path] of entries) {
    const p = join(dir, path.slice(prefix.length));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, git([...repo, "cat-file", "blob", blob], "buffer").stdout);
    chmodSync(p, mode === "100755" ? 0o755 : 0o644);
  }
  return dir;
}

// Beside the merged folder, never inside it: the digest of the new version it was merged toward.
const sidecar = (out) => out.replace(/\/+$/, "") + ".gskills-merge.json";

const mineRepo = (gskills) => ["--git-dir=" + join(gskills, "mine", ".git")];

// The version gskills recorded as the one the user's edit started from, kept in their history as
// refs/gskills/base/<name>, written to a temporary folder; null when there is none.
function recordedBase(gskills, name, git, temp) {
  if (!existsSync(join(gskills, "mine", ".git"))) return null;
  const ref = git([...mineRepo(gskills), "rev-parse", "-q", "--verify", "refs/gskills/base/" + name + "^{commit}"]);
  if (ref.status !== 0) return null;
  const sha = ref.stdout.trim();
  const recs = git([...mineRepo(gskills), "cat-file", "blob", "refs/gskills/records:records.json"]);
  let rec = null;
  try { rec = JSON.parse(recs.stdout).skills?.[name]; } catch {}
  if (rec?.base_ref?.commit !== sha) return null;
  return gitVersion(mineRepo(gskills), sha, "", name, git, temp) && { dir: temp[temp.length - 1], sha };
}

export function findCopies(name, { gskills = home(), checkout = null, git = gitRun } = {}) {
  const mine = join(gskills, "skills", name), theirs = join(gskills, "app", "skills", name);
  const found = { mine: existsSync(mine) ? mine : null, new: existsSync(theirs) ? theirs : null, base: null };
  if (!found.mine || !found.new) return { ok: false, ...found, error: "need both your copy (" + mine + ") and the new one (" + theirs + ")" };
  const cands = [], temp = [];
  let best = null;
  const recorded = recordedBase(gskills, name, git, temp);
  if (recorded) return { ok: true, ...found, base: recorded.dir, why: "gskills recorded the version your copy started from: commit " + recorded.sha.slice(0, 12) + " (refs/gskills/base/" + name + ") in " + join(gskills, "mine") + ".", candidates: [{ from: "the version gskills recorded", dir: recorded.dir, changed_lines: distance(mine, recorded.dir) }] };
  try {
    const jdir = join(gskills, "journal");
    if (existsSync(jdir)) {
      for (const id of readdirSync(jdir)) {
        const bdir = join(jdir, id, "backup");
        if (!existsSync(bdir)) continue;
        const when = Date.parse(id.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, "T$1:$2:$3.$4Z")) || 0;
        for (const n of readdirSync(bdir)) {
          const dir = join(bdir, n, "skills", name);
          if (existsSync(join(dir, "SKILL.md")) && existsSync(join(bdir, n, "install.mjs"))) cands.push({ dir, from: "the gskills runtime backed up by install " + id, when });
        }
      }
    }
    if (checkout) {
      const log = git(["-C", checkout, "log", "--format=%H %cI", "--", "skills/" + name]);
      if (log.status !== 0) return { ok: false, ...found, error: "git log failed in " + checkout + ": " + String(log.stderr).trim() };
      for (const line of log.stdout.split("\n").filter(Boolean)) {
        const [sha, when] = line.split(" ");
        const dir = gitVersion(["-C", checkout], sha, "skills/" + name + "/", name, git, temp);
        if (dir) cands.push({ dir, from: "commit " + sha.slice(0, 12) + " in " + checkout, when: Date.parse(when) });
      }
    }
    const seen = new Set([digest(theirs, false)]);
    const scored = cands.sort((a, b) => a.when - b.when).filter((c) => { const d = digest(c.dir, false); if (seen.has(d)) return false; seen.add(d); return true; }).map((c) => ({ ...c, changed_lines: distance(mine, c.dir) }));
    if (!scored.length) return { ok: false, ...found, error: "no earlier upstream version of " + name + " was found (" + (checkout ? "no journal backup and no older commit in " + checkout : "no journal backup; pass --checkout <your gskills checkout> to search its history") + "), so a three-way merge isn't possible" };
    best = [...scored].sort((a, b) => a.changed_lines - b.changed_lines || a.when - b.when)[0];
    return {
      ok: true,
      ...found,
      base: best.dir,
      why: "gskills has no record of which version your copy came from, so the base is the earlier upstream version closest to your copy: " + best.from + ", " + best.changed_lines + " changed lines, chosen from " + scored.length + " candidate" + (scored.length > 1 ? "s" : "") + " (ties go to the older one).",
      candidates: scored.map((c) => ({ from: c.from, dir: c === best || !temp.includes(c.dir) ? c.dir : null, changed_lines: c.changed_lines })),
    };
  } finally {
    for (const d of temp) if (d !== best?.dir) rmSync(d, { recursive: true, force: true });
  }
}

export function checkSkill(dir) {
  const problems = [];
  const md = join(dir, "SKILL.md");
  if (!existsSync(md)) return { ok: false, problems: ["no SKILL.md"] };
  const text = readFileSync(md, "utf8");
  if (/^(<{7}|>{7}|={7})( |$)/m.test(text)) problems.push("SKILL.md still has conflict markers");
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!fm) problems.push("SKILL.md has no frontmatter block");
  else {
    if (!/^name:\s*\S/m.test(fm[1])) problems.push("frontmatter has no name");
    if (!/^description:/m.test(fm[1])) problems.push("frontmatter has no description");
  }
  for (const m of text.matchAll(/\((scripts\/[^)\s]+|references\/[^)\s]+)\)|`((?:scripts|references)\/[^`\s]+)`/g)) {
    const rel = m[1] || m[2];
    if (!existsSync(join(dir, rel))) problems.push("SKILL.md names " + rel + ", which is not in the folder");
  }
  const all = files(dir);
  for (const rel of links(all)) problems.push(rel + " is a symlink; replace it with the file it points to");
  for (const [rel] of all) if (rel.endsWith(".new")) problems.push(rel + " is a conflict sidecar: fold what you want into " + rel.slice(0, -4) + " and delete it");
  for (const [rel] of all) if (rel.endsWith(".removed")) problems.push(rel + " marks a file one side removed and the other changed: keep or delete " + rel.slice(0, -8) + ", then delete the note");
  for (const [rel, sig] of all) if (rel !== "SKILL.md" && !sig.startsWith("link:") && isText(join(dir, rel)) && /^(<{7}|>{7}) /m.test(readFileSync(join(dir, rel), "utf8"))) problems.push(rel + " still has conflict markers");
  return { ok: problems.length === 0, problems };
}

const backup = (gskills, name) => {
  mkdirSync(join(gskills, "merge-backups"), { recursive: true });
  return mkdtempSync(join(gskills, "merge-backups", name + "-" + new Date().toISOString().replace(/[:.]/g, "-") + "-"));
};

// Replace the live copy with the merged folder exactly, after checking the live copy is still the one merged from.
// When gskills keeps an update to the skill waiting in the user's history (~/.gskills/mine), gskills itself applies
// it: `gskills mine merge <skill> --apply` saves the merge as a new version with the new release as its base and
// writes every installed copy. Otherwise the folder is swapped in here, and the next save keeps it in the history.
export function applyMerge(name, merged, expected, { gskills = home(), run = spawnSync, git = gitRun } = {}) {
  const live = join(gskills, "skills", name);
  if (!existsSync(live)) return { ok: false, error: "no installed skill at " + live };
  const check = checkSkill(merged);
  if (!check.ok) return { ok: false, error: "the merged folder fails the check", problems: check.problems };
  let toward = null;
  try { toward = JSON.parse(readFileSync(sidecar(merged), "utf8")).theirs; } catch {}
  const installed = join(gskills, "app", "skills", name);
  if (toward && existsSync(installed) && digest(installed, false) !== toward) return { ok: false, error: "gskills installed a newer version of " + name + " after this folder was merged; merge again from it" };
  const waiting = existsSync(join(gskills, "mine", ".git")) && git([...mineRepo(gskills), "rev-parse", "-q", "--verify", "refs/gskills/pending/" + name + "^{commit}"]).status === 0;
  if (waiting) {
    if (digest(live) !== expected) return { ok: false, error: "your copy at " + live + " changed after the merge was computed; merge again from it" };
    const saved = git([...mineRepo(gskills), "rev-parse", "-q", "--verify", "refs/heads/main:skills/" + name]);
    if (saved.status !== 0) return { ok: false, error: "no saved version of " + name + " in " + join(gskills, "mine") + "; run gskills mine save, then merge again" };
    const cli = join(gskills, "app", "lib", "install", "cli.mjs");
    if (!existsSync(cli)) return { ok: false, error: "no gskills command in " + join(gskills, "app") + "; run install.mjs from your gskills checkout to repair it" };
    const dir = backup(gskills, name);
    cpSync(live, join(dir, name), { recursive: true, verbatimSymlinks: true });
    const r = run(process.execPath, [cli, "mine", "merge", name, "--apply", merged, "--from", saved.stdout.trim(), "--json"], { env: { ...process.env, GSKILLS_HOME: gskills }, encoding: "utf8" });
    const last = (s) => { try { return JSON.parse(String(s ?? "").trim().split("\n").pop()); } catch { return null; } };
    const out = last(r.stdout), err = last(r.stderr)?.error;
    if (r.status === 0 && out?.applied?.some((a) => a.skill === name)) return { ok: true, live, backup: join(dir, name), saved: out.applied.find((a) => a.skill === name).commit };
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: err ? err.code + ": " + err.message : "gskills mine merge " + name + " --apply did not apply it (exit " + r.status + "): " + String(r.stderr || r.stdout).trim().slice(0, 500), ...(err ? { fix: err.fix } : {}) };
  }
  const lock = join(gskills, "install.lock");
  try { writeFileSync(lock, process.pid + "\n", { flag: "wx" }); } catch { return { ok: false, error: "a gskills install is running (" + lock + " exists); wait for it to finish" }; }
  try {
    if (digest(live) !== expected) return { ok: false, error: "your copy at " + live + " changed after the merge was computed; merge again from it" };
    const dir = backup(gskills, name);
    cpSync(merged, join(dir, "incoming"), { recursive: true });
    renameSync(live, join(dir, name));
    try { renameSync(join(dir, "incoming"), live); } catch (e) { renameSync(join(dir, name), live); throw e; }
    rmSync(join(gskills, "upgrade-diffs", name + ".patch"), { force: true });
    return { ok: true, live, backup: join(dir, name) };
  } finally {
    rmSync(lock, { force: true });
  }
}

function main() {
  const [cmd, ...a] = process.argv.slice(2);
  const i = a.indexOf("--checkout");
  const checkout = i < 0 ? null : a.splice(i, 2)[1];
  let out;
  if (cmd === "merge" && a.length === 4) out = mergeSkill(...a);
  else if (cmd === "check" && a.length === 1) out = checkSkill(a[0]);
  else if (cmd === "find" && a.length === 1) out = findCopies(a[0], { checkout });
  else if (cmd === "apply" && a.length === 3) out = applyMerge(...a);
  else { console.error("usage: merge.mjs find <skill name> [--checkout <gskills checkout>] | merge <your copy> <base copy> <new copy> <out folder> | check <folder> | apply <skill name> <merged folder> <yours_digest from merge>"); process.exit(2); }
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
