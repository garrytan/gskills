// GBrain-install arms. Each arm is a loadout: a GBrain release, a gskills commit (or none), and what changes for the
// target skill. build() installs a loadout for real, with GBrain's and gskills' own installers, into a temporary HOME
// inside a builder container from the host image, then makes the arm image from it. The rig adds each run's
// calibration copy on top (src/rig.ts), because its sentinel carries that run's nonce.
//
//   untouched       GBrain alone, its skill resolver on (gbrain setup <harness> --skill-loading resolve), no gskills.
//   full            GBrain plus a normal gskills install of the default set; skills reach the agent through GBrain's resolver.
//                   In a call with an edited arm, GBrain's own copy is masked here too, so before and after differ only
//                   by the edit, and with --mask-gbrain, so a skill new to gskills is measured from its own copy alone.
//   told            full, plus a line that names the target skill to the agent. A diagnostic only. Codex shows the line at
//                   session start (a GBrain pin); Claude Code shows it on every turn, first in gskills' pinned block.
//   target-absent   full with the target removed from gskills and GBrain's own copy of it masked too.
//   edited          full with the target replaced by an edited copy (--edited <dir>) and GBrain's own copy masked, so
//                   the original cannot stand in for the edit: the after arm of an edit.
//   unmasked        target-absent without the GBrain mask: calibration's negative control, which must fail NONE_LEAK
//                   when GBrain ships its own copy of the target.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix, relative } from "node:path";
import { HERE, REPO } from "./runner.ts";

export const ARM_KINDS = ["untouched", "full", "told", "target-absent", "edited", "unmasked"] as const;
export type ArmKind = (typeof ARM_KINDS)[number];
export type Host = "claude" | "codex";
export const HARNESS: Record<Host, string> = { claude: "claude-code", codex: "codex" };

export interface Loadout {
  schema_version: 1;
  arm: ArmKind;
  host: Host;
  gbrain: string;
  gskills: string | null;
  sets: string[];
  remove: string[];
  mask: string[];
  replace: { skill: string; dir: string } | null;
  told: string | null;
  level: number;
  seed: string;
}

function normalizeSets(sets: readonly string[]): string[] {
  const out = ["default"];
  for (const s of sets) {
    const t = s.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Resolves the gskills set list needed to install skill (default plus its owning optional set from sets.json, if any). */
export function setsForSkill(skill: string, repoDir = REPO, commit?: string | null): string[] {
  let raw: string | null = null;
  if (commit && /^[0-9a-f]{7,40}$/i.test(commit)) {
    const shown = spawnSync("git", ["-C", repoDir, "show", commit + ":sets.json"], { encoding: "utf8", maxBuffer: 4 << 20 });
    if (shown.status === 0 && shown.stdout.trim()) raw = shown.stdout;
  }
  if (raw === null) {
    const file = join(repoDir, "sets.json");
    if (existsSync(file)) raw = readFileSync(file, "utf8");
  }
  if (raw === null) return ["default"];
  try {
    const parsed = JSON.parse(raw) as { sets?: Record<string, { skills?: unknown }> };
    const extra: string[] = [];
    for (const [name, cfg] of Object.entries(parsed.sets ?? {})) {
      if (name !== "default" && Array.isArray(cfg?.skills) && cfg.skills.includes(skill)) extra.push(name);
    }
    return normalizeSets(extra);
  } catch {
    return ["default"];
  }
}

export function loadoutFor(arm: ArmKind, o: { skill: string; host: Host; gbrain: string; gskills: string; seed: string; edited?: string | null; maskGbrain?: boolean; level?: number; sets?: readonly string[]; repo?: string }): Loadout {
  const sets = o.sets !== undefined ? normalizeSets(o.sets) : setsForSkill(o.skill, o.repo ?? REPO, o.gskills);
  const base: Loadout = { schema_version: 1, arm, host: o.host, gbrain: o.gbrain, gskills: o.gskills, sets, remove: [], mask: [], replace: null, told: null, level: o.level ?? 2, seed: o.seed };
  const masked = !!o.edited || o.maskGbrain === true;
  if (arm === "untouched") return { ...base, gskills: null, sets: [] };
  if (arm === "full" && masked) return { ...base, mask: [o.skill] };
  if (arm === "told") return { ...base, told: o.skill, mask: masked ? [o.skill] : [] };
  if (arm === "target-absent") return { ...base, remove: [o.skill], mask: [o.skill] };
  if (arm === "unmasked") return { ...base, remove: [o.skill] };
  if (arm === "edited") {
    if (!o.edited) throw new Error("E_USAGE: the edited arm needs --edited <folder of the edited skill>");
    return { ...base, mask: [o.skill], replace: { skill: o.skill, dir: o.edited } };
  }
  return base;
}

/** Pre-send arm assertion: treatment arms must load the target skill and masked target-absent control must hold zero copies. */
export function armMismatchProblems(
  builds: Record<string, Pick<ArmBuild, "loadout" | "copies" | "skill">>,
  names: Record<string, ArmKind>,
  skill: string,
): { code: "E_ARM_MISMATCH"; message: string; fix: string }[] {
  const stops: { code: "E_ARM_MISMATCH"; message: string; fix: string }[] = [];
  for (const [name, kind] of Object.entries(names)) {
    const b = builds[name];
    if (!b) continue;
    if (kind === "full" || kind === "told" || kind === "edited") {
      if (!b.skill || b.copies.length === 0) {
        stops.push({
          code: "E_ARM_MISMATCH",
          message: "arm " + name + " (" + kind + ") holds no installed copy of " + skill + " (sets: " + (b.loadout.sets.join(", ") || "none") + ")",
          fix: "Check sets.json and ensure runner/arms/build-home.sh passes --set for the owning optional set.",
        });
      }
    } else if (kind === "target-absent") {
      if (b.copies.length > 0 || b.skill !== null) {
        stops.push({
          code: "E_ARM_MISMATCH",
          message: "control arm " + name + " (target-absent) still holds " + b.copies.length + " copy(s) of " + skill + ": " + b.copies.map((c) => "~/" + c.dir).join(", "),
          fix: "Ensure REMOVE and MASK strip the target skill from both gskills and GBrain in runner/arms/build-home.sh.",
        });
      }
    }
  }
  return stops;
}

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** sha256 over every file under dir (paths, modes, link targets and bytes), in path order; links are not followed. */
export function treeSha256(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const r = rel ? rel + "/" + name : name;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) h.update("l " + r + " " + readlinkSync(p) + "\n");
      else if (st.isDirectory()) walk(p, r);
      else if (st.isFile()) h.update("f " + r + " " + (st.mode & 0o111 ? "x" : "-") + " " + sha256(readFileSync(p)) + "\n");
    }
  };
  walk(dir, "");
  return h.digest("hex");
}

/** The name a SKILL.md's front matter gives, or null. */
export function frontmatterName(text: string): string | null {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const line = m?.[1]!.split(/\r?\n/).find((l) => /^name:/.test(l));
  return line ? line.replace(/^name:\s*/, "").replace(/^["']|["']$/g, "").trim() || null : null;
}

export interface Copy {
  /** The skill's folder, relative to HOME. */
  dir: string;
  /** Its front matter name. */
  name: string | null;
}

/** Every SKILL.md under a HOME that names the skill in its front matter or sits in a folder of that name. Links are not followed. */
export function copiesOf(home: string, skill: string): Copy[] {
  const out: Copy[] = [];
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const r = rel ? rel + "/" + name : name;
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p, r);
      else if (st.isFile() && name === "SKILL.md") {
        const fm = frontmatterName(readFileSync(p, "utf8"));
        if (fm === skill || basename(rel) === skill) out.push({ dir: rel, name: fm });
      }
    }
  };
  walk(home, "");
  return out;
}

/** The copy the host loads: gskills' Claude Code plugin, else gskills' Codex folder, else GBrain's own copy. */
export function loadedCopy(host: Host, copies: readonly Copy[]): Copy | null {
  const order = host === "claude" ? [/^\.claude\/plugins\/cache\//, /^\.gskills\/skills\//] : [/^\.gskills\/skills\//, /^\.codex\/skills\//];
  for (const re of order) {
    const hit = copies.find((c) => re.test(c.dir));
    if (hit) return hit;
  }
  return copies.find((c) => c.dir.includes("/gbrain/skills/")) ?? copies[0] ?? null;
}

/** The Claude Code plugin root gskills installed, relative to HOME, or null. */
export function pluginRoot(home: string): string | null {
  const cache = join(home, ".claude", "plugins", "cache", "gsk-local", "gsk");
  if (!existsSync(cache)) return null;
  const versions = readdirSync(cache).sort();
  return versions.length ? relative(home, join(cache, versions.at(-1)!)) : null;
}

export interface ArmBuild {
  schema_version: 1;
  key: string;
  loadout: Loadout;
  inputs: { gskills_tree: string | null; seed_tree: string; replace_tree: string | null; builder_sha256: string; host_image: string };
  gbrain_version: string;
  /** Hash of GBrain's installed package tree, its dependencies included, before any mask: every arm of a call must match. */
  gbrain_tree_sha256: string;
  home: string;
  home_tree_sha256: string;
  /** Every copy of the target in this HOME: what calibration's reach check reads. */
  copies: Copy[];
  /** The copy the host loads, with the runner's ArmSkill fields, or null when the arm holds no copy. */
  skill: { roots: string[]; skillMd: string; dir: string; file: string } | null;
  plugins: string[];
  image: string;
}

/** An arm's image tag: its key salted with the state folder that built it, so clean can tell its own images from another folder's. */
export const armImage = (state: string, key: string): string => "gskills-eval-arm:" + sha256(state + "\n" + key).slice(0, 16);

export const BUILDER = join(HERE, "arms", "build-home.sh");
export const MASKER = join(HERE, "arms", "mask-gbrain.mjs");

const run = (cmd: string, args: string[], o: { input?: string; cwd?: string } = {}) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, ...o });

/** run() without holding up the other arms that build at the same time. */
const runBeside = (cmd: string, args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (t) => (stdout += t));
  child.stderr.setEncoding("utf8").on("data", (t) => (stderr += t));
  child.on("error", (e) => done({ status: null, stdout, stderr: stderr + e.message }));
  child.on("close", (status) => done({ status, stdout, stderr }));
});

export function imageId(docker: string, tag: string): string | null {
  const r = run(docker, ["image", "inspect", "--format", "{{.Id}}", tag]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Builds the host image FROM the trial image the runner pinned; returns its tag. */
export function hostImage(o: { trialImage: string; docker?: string; state: string }): string {
  const docker = o.docker ?? "docker";
  const file = join(HERE, "host.Dockerfile");
  const base = imageId(docker, o.trialImage);
  if (!base) throw new Error("E_IMAGE_STALE: the runner's trial image " + o.trialImage + " is not a local image; run gskills-eval doctor");
  const tag = "gskills-eval-host:" + sha256(base + "\n" + sha256(readFileSync(file))).slice(0, 16);
  if (imageId(docker, tag)) return tag;
  const ctx = join(o.state, "host-context");
  rmSync(ctx, { recursive: true, force: true });
  mkdirSync(ctx, { recursive: true });
  const r = run(docker, ["build", "-q", "-f", file, "--build-arg", "TRIAL_IMAGE=" + o.trialImage, "-t", tag, ctx]);
  rmSync(ctx, { recursive: true, force: true });
  if (r.status !== 0) throw new Error("E_IMAGE_BUILD: docker build of the host image failed: " + (r.stderr || r.stdout).trim().split("\n").slice(-2).join(" "));
  return tag;
}

/** The docker build that puts a folder's files over the HOME the host image sets, and what to do with its result. */
function layerBuild(base: string, layer: string, tag: string, uid: string) {
  const file = layer + ".Dockerfile";
  writeFileSync(file, "FROM " + base + "\nCOPY --chown=" + uid + " . $HOME/\n");
  return {
    args: ["build", "-q", "-f", file, "-t", tag, layer],
    done(r: { status: number | null; stdout: string; stderr: string }) {
      rmSync(file, { force: true });
      if (r.status !== 0) throw new Error("E_IMAGE_BUILD: docker build of " + tag + " failed: " + (r.stderr || r.stdout).trim().split("\n").slice(-2).join(" "));
    },
  };
}

export function imageFrom(docker: string, base: string, layer: string, tag: string, uid: string): void {
  const b = layerBuild(base, layer, tag, uid);
  b.done(run(docker, b.args));
}

/** Installs a loadout into a fresh HOME and builds its arm image and calibration copy; reuses an identical earlier build. */
export async function build(loadout: Loadout, o: { state: string; hostImage: string; skill: string; docker?: string; log?: (line: string) => void }): Promise<ArmBuild> {
  const docker = o.docker ?? "docker";
  const log = o.log ?? (() => {});
  const uid = (process.getuid?.() ?? 1000) + ":" + (process.getgid?.() ?? 1000);
  const gskillsTree = loadout.gskills ? run("git", ["-C", REPO, "rev-parse", loadout.gskills + "^{tree}"]).stdout.trim() || null : null;
  if (loadout.gskills && !gskillsTree) throw new Error("E_USAGE: gskills commit " + loadout.gskills + " is not in this checkout");
  const inputs = { gskills_tree: gskillsTree, seed_tree: treeSha256(loadout.seed), replace_tree: loadout.replace ? treeSha256(loadout.replace.dir) : null, builder_sha256: sha256(readFileSync(BUILDER) + "\n" + readFileSync(MASKER)), host_image: imageId(docker, o.hostImage)! };
  const key = sha256(JSON.stringify({ loadout: { ...loadout, seed: null, replace: loadout.replace ? { skill: loadout.replace.skill } : null }, inputs, skill: o.skill })).slice(0, 24);
  const dir = join(o.state, "arms", key);
  const record = join(dir, "arm.json");
  if (existsSync(record)) {
    const kept = JSON.parse(readFileSync(record, "utf8")) as ArmBuild;
    if (imageId(docker, kept.image)) return kept;
  }
  rmSync(dir, { recursive: true, force: true });
  const home = join(dir, "home");
  const src = join(dir, "src");
  mkdirSync(home, { recursive: true });
  mkdirSync(src, { recursive: true });
  if (loadout.gskills) {
    const tar = run("sh", ["-c", 'git -C "$1" archive "$2" | tar -x -C "$3"', "sh", REPO, loadout.gskills, src]);
    if (tar.status !== 0) throw new Error("E_USAGE: git archive " + loadout.gskills + " failed: " + tar.stderr.trim());
  }
  log("building arm " + loadout.arm + " for " + loadout.host + " (" + key + ")");
  const env = { GBRAIN_TAG: loadout.gbrain, HARNESS: HARNESS[loadout.host], GSKILLS: loadout.gskills ? "1" : "0", SETS: loadout.sets.join(" "), TARGET_SKILL: o.skill, REMOVE: loadout.remove.join(" "), MASK: loadout.mask.join(" "), REPLACE: loadout.replace?.skill ?? "", TOLD: loadout.told ?? "", LEVEL: String(loadout.level) };
  const args = ["run", "--rm", "--user", uid, "-v", home + ":/home/agent", "-v", src + ":/src/gskills:ro", "-v", loadout.seed + ":/seed:ro", "-v", BUILDER + ":/build-home.sh:ro", "-v", MASKER + ":/mask-gbrain.mjs:ro", ...(loadout.replace ? ["-v", loadout.replace.dir + ":/replace:ro"] : []), ...Object.entries(env).flatMap(([k, v]) => ["-e", k + "=" + v]), o.hostImage, "sh", "/build-home.sh"];
  const built = await runBeside(docker, args);
  writeFileSync(join(dir, "build.log"), built.stdout + built.stderr);
  rmSync(src, { recursive: true, force: true });
  if (built.status !== 0) throw new Error("E_IMAGE_BUILD: installing arm " + loadout.arm + " failed (exit " + built.status + "): " + (built.stderr || built.stdout).trim().split("\n").slice(-3).join(" | ") + " (log: " + join(dir, "build.log") + ")");
  const version = run(docker, ["run", "--rm", "--user", uid, "-v", home + ":/home/agent:ro", o.hostImage, "sh", "-c", "/home/agent/.bun/bin/gbrain --version"]).stdout.trim().split(/\s+/)[1] ?? "unknown";
  const copies = copiesOf(home, o.skill);
  const loaded = loadedCopy(loadout.host, copies);
  const plugins = loadout.host === "claude" && pluginRoot(home) ? [pluginRoot(home)!] : [];
  const skill = loaded ? { roots: copies.map((c) => c.dir), skillMd: loaded.dir + "/SKILL.md", dir: join(home, loaded.dir), file: join(home, loaded.dir, "SKILL.md") } : null;
  const image = armImage(o.state, key);
  const layer = layerBuild(o.hostImage, home, image, uid);
  layer.done(await runBeside(docker, layer.args));
  const gbrainTree = built.stdout.match(/^build-home: gbrain-tree ([0-9a-f]{64})$/m)?.[1];
  if (!gbrainTree) throw new Error("E_IMAGE_BUILD: the builder printed no gbrain-tree hash for arm " + loadout.arm + " (log: " + join(dir, "build.log") + ")");
  const out: ArmBuild = { schema_version: 1, key, loadout, inputs, gbrain_version: version, gbrain_tree_sha256: gbrainTree, home, home_tree_sha256: treeSha256(home), copies, skill, plugins, image };
  writeFileSync(record, JSON.stringify(out, null, 2) + "\n");
  return out;
}
