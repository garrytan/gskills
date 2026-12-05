// The reach check: before any spend, can each arm reach the target skill the way its loadout says? An arm that removes
// the target (target-absent, unmasked) must hold no copy of it anywhere under HOME, and GBrain's resolver must not index
// it; an arm that holds it (full, told, edited) must hold the copy the host loads, and an arm that masks GBrain's copy (edited,
// and full and told in a call with an edited arm or --mask-gbrain) must not still serve that original through gbrain bundled-skill, an
// on-disk copy or, on Claude, GBrain's own resolver entry (CALIBRATION_ORIGINAL_LEAK). A masked arm that can still reach the
// target stops the call with CALIBRATION_NONE_LEAK (exit 3), the runner's own code for that failure. The runner's
// calibration sessions then check the same thing from the agent's side.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HARNESS, type ArmBuild, type ArmKind } from "./arms.ts";
import type { ArmOptions } from "./cli.ts";
import { dockerBin } from "./runner.ts";

export interface Probe {
  id: string;
  indexed: boolean;
  in_block: boolean;
  rank: number | null;
}

/** The resolver's ids for a skill on a host: gskills' Claude Code plugin names it gsk:<name>; GBrain and Codex use the plain name. */
export const resolverIds = (host: "claude" | "codex", skill: string): string[] => (host === "claude" ? ["gsk:" + skill, skill] : [skill]);

/** The text the probe asks the resolver with: the skill's own name and trigger phrases. */
export function probeText(skillMd: string, skill: string): string {
  const fm = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const triggers = [...fm.matchAll(/^\s*-\s*"?(.+?)"?\s*$/gm)].map((m) => m[1]!).filter((t) => !t.includes(":"));
  return [skill.replaceAll("-", " "), ...triggers].join("; ");
}

/** Asks GBrain's resolver inside the arm's own image, with no network, whether it indexes and shows the target. */
export function resolverProbe(build: ArmBuild, skill: string, text: string, docker = "docker"): Probe[] {
  const harness = HARNESS[build.loadout.host];
  const catalog = build.loadout.host === "claude" ? "claude-code-plugins" : "codex-user";
  const uid = (process.getuid?.() ?? 1000) + ":" + (process.getgid?.() ?? 1000);
  return resolverIds(build.loadout.host, skill).map((id) => {
    const r = spawnSync(docker, ["run", "--rm", "--network", "none", "--user", uid, build.image, "gbrain", "skills", "resolve", "--catalog", catalog, "--harness", harness, "--text", text, "--explain-target", id, "--json"], { encoding: "utf8", maxBuffer: 16 << 20 });
    let answer: { explain?: { indexed?: boolean; in_block?: boolean; rank?: number | null }; error?: unknown } | null = null;
    try {
      answer = JSON.parse(r.stdout);
    } catch {}
    const explain = answer?.explain;
    if (r.status !== 0 || answer?.error || typeof explain?.indexed !== "boolean" || typeof explain.in_block !== "boolean") throw new Error("E_INFRA_FAILURE: gbrain skills resolve in arm image " + build.image + " exited " + r.status + " with no explain block for " + id + ": " + (r.stderr || r.stdout).trim().split("\n").slice(-1)[0]);
    return { id, indexed: explain.indexed === true, in_block: explain.in_block === true, rank: explain.rank ?? null };
  });
}

/** Whether GBrain serves its own embedded copy of the skill (gbrain bundled-skill <name>), inside the arm's image. Only GBrain's own "no bundled skill named" answer counts as absent; any other failure stops the call. */
export function bundledProbe(build: ArmBuild, skill: string, docker = "docker"): boolean {
  const uid = (process.getuid?.() ?? 1000) + ":" + (process.getgid?.() ?? 1000);
  const r = spawnSync(docker, ["run", "--rm", "--network", "none", "--user", uid, build.image, "gbrain", "bundled-skill", skill], { encoding: "utf8", maxBuffer: 16 << 20 });
  if (r.status === 0) return true;
  if ((r.stdout + r.stderr).includes("no bundled skill named")) return false;
  throw new Error("E_INFRA_FAILURE: gbrain bundled-skill " + skill + " in arm image " + build.image + " exited " + r.status + ": " + (r.stderr || r.stdout).trim().split("\n").slice(-1)[0]);
}

const REMOVES: readonly ArmKind[] = ["target-absent", "unmasked"];
const HOLDS: readonly ArmKind[] = ["full", "told", "edited"];

type Stop = { code: string; message: string; fix?: string };
export type Reach = { name: string; kind: ArmKind; build: Pick<ArmBuild, "copies" | "skill" | "gbrain_tree_sha256" | "loadout">; probes: Probe[]; bundled: boolean };

export async function reachProblems(builds: Record<string, ArmBuild>, names: Record<string, ArmKind>, o: Pick<ArmOptions, "skill">, env: Record<string, string | undefined>): Promise<Stop[]> {
  const docker = dockerBin(env);
  const full = builds.before!;
  const text = full.skill ? probeText(readFileSync(full.skill.file, "utf8"), o.skill) : o.skill;
  const seen: Reach[] = Object.entries(names).map(([name, kind]) => {
    const b = builds[name]!;
    const probes = REMOVES.includes(kind) || HOLDS.includes(kind) ? resolverProbe(b, o.skill, text, docker) : [];
    const bundled = bundledProbe(b, o.skill, docker);
    writeFileSync(join(dirname(b.home), "reach.json"), JSON.stringify({ skill: o.skill, text, copies: b.copies, probes, gbrain_bundled_skill: bundled }, null, 2) + "\n");
    return { name, kind, build: b, probes, bundled };
  });
  return reachStops(o.skill, seen);
}

/** The reach decision over what each arm's probes found: the stops that keep a call from spending. */
export function reachStops(skill: string, arms: Reach[]): Stop[] {
  const stops: Stop[] = [];
  const trees = new Map(arms.map((a) => [a.name, a.build.gbrain_tree_sha256]));
  if (new Set(trees.values()).size > 1) stops.push({ code: "E_ARM_DRIFT", message: "the arms installed different GBrain trees under " + arms[0]!.build.loadout.gbrain + ": " + [...trees].map(([n, t]) => n + " " + String(t).slice(0, 12)).join(", "), fix: "the tag moved or its dependencies resolved differently between builds: gskills-eval clean --all, then build every arm again" });
  for (const { name, kind, build: b, probes, bundled } of arms) {
    if (REMOVES.includes(kind)) {
      if (b.copies.length) stops.push({ code: "CALIBRATION_NONE_LEAK", message: "arm " + name + " (" + kind + ") still holds " + b.copies.length + " cop" + (b.copies.length > 1 ? "ies" : "y") + " of " + skill + ": " + b.copies.map((c) => "~/" + c.dir).join(", "), fix: kind === "unmasked" ? "unmasked is the negative control and fails whenever GBrain ships its own copy; use target-absent, which masks it" : "The mask missed a copy: mask it in runner/arms/build-home.sh and build again." });
      const seen = probes.filter((p) => p.indexed);
      if (bundled) stops.push({ code: "CALIBRATION_NONE_LEAK", message: "arm " + name + " (" + kind + "): gbrain bundled-skill " + skill + " still prints GBrain's embedded copy" });
      if (seen.length) stops.push({ code: "CALIBRATION_NONE_LEAK", message: "arm " + name + " (" + kind + "): GBrain's resolver still indexes " + seen.map((p) => p.id + (p.in_block ? " and shows it" : "")).join(", ") });
    } else if (HOLDS.includes(kind)) {
      if (b.loadout.mask?.includes(skill)) {
        const fix = "The mask missed GBrain's copy: mask it in runner/arms/build-home.sh and build again.";
        const original = b.copies.filter((c) => c.dir.includes("/gbrain/skills/" + skill));
        const plain = probes.filter((p) => p.id === skill && p.indexed);
        if (bundled) stops.push({ code: "CALIBRATION_ORIGINAL_LEAK", message: "arm " + name + " (" + kind + "): gbrain bundled-skill " + skill + " still prints GBrain's original copy, so the agent could follow it instead of the copy under test", fix });
        if (original.length) stops.push({ code: "CALIBRATION_ORIGINAL_LEAK", message: "arm " + name + " (" + kind + ") still holds GBrain's original copy of " + skill + ": " + original.map((c) => "~/" + c.dir).join(", "), fix });
        if (b.loadout.host === "claude" && plain.length) stops.push({ code: "CALIBRATION_ORIGINAL_LEAK", message: "arm " + name + " (" + kind + "): GBrain's resolver still indexes its own entry " + skill + " next to gskills' gsk:" + skill, fix });
      }
      if (!b.skill) stops.push({ code: "CALIBRATION_SKILL", message: "arm " + name + " (" + kind + ") holds no copy of " + skill + " the host loads" });
      else if (!probes.some((p) => p.indexed)) stops.push({ code: "CALIBRATION_SKILL", message: "arm " + name + " (" + kind + ") holds " + skill + " but GBrain's resolver does not index it (" + probes.map((p) => p.id).join(", ") + ")" });
    }
  }
  return stops;
}
