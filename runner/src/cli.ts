// gskills-eval: gskills' wrapper around the pinned skill-eval runner (runner/pin.json). It adds what the runner lacks
// for gskills: arms that are real GBrain and gskills installs (src/arms.ts), a rig that runs them (src/rig.ts), a reach
// check for masked arms (NONE_LEAK before any spend), stricter safety rules, and the per-run record (src/record.ts).
// Everything else (the contract, policy, keys, vacuity, lock, ledger, proxy, hosts, user simulator, verdict) is the
// runner's own code, called as the runner's skill-eval calls it.
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ARM_KINDS, armImage, armMismatchProblems, build, hostImage, loadoutFor, type ArmBuild, type ArmKind, type Host } from "./arms.ts";
import { checkSkillEvals, initSkillEvals, listSkillsWithCoLocatedEvals, loadPublicEvalPack, stagePublicEvalPack, type CheckEvalResult, type StagedPublicEvalPack } from "./co-located.ts";
import {
  ANTHROPIC_CACHE_COOLDOWN_SECONDS,
  GEMINI_4_REASONING_MAX_OUTPUT_TOKENS,
  checkAnthropicCacheTtlGuard,
  fingerprintApiKey,
  hashPromptPrefix,
  isGemini4ReasoningModel,
  resolveReasoningModelGuards,
  validateAnswerSource,
  type AnswerSource,
  type PairedArmSpec,
  type ResourceSpec,
} from "./frontier.ts";
import { finalizeRunVerdictFiles, loadTaskMapForVerdicts, runManagedRealHost, validateResolverMode, wrapRigForDeliverableArchiving } from "./host-exec.ts";
import { runPrecheck } from "./precheck.ts";
import { controlCacheDir, purgeControlCache, resolveControlCacheMode, type ControlCacheMode } from "./control-cache.ts";
import { alive, ambiguousTaskIds, codeOf, custodyRefusal, daemonId, DOCKER_LOCK, dockerCleanup, dockerCli, dockerSnapshot, journalLines, KNOWN_CODES, holdPlain, linksOutside, lockDocker, lockOwner, plainHolders, preflightJournalSummary, releasePlain, unlockDocker, type Leftover, outsideRoot, plannedSends, replaceFile, runnerBusy, quietLine, readCustody, sentSessions, STATE_SKIP, stopOf, total, writeStatus, type Custody } from "./custody.ts";
import { canonicalModelId, checkRequiredEvalKeys, defaultProductionJudgeFor, isRetiredModel, readGskillsPolicy, resolveSubjectModels, validateJudgeAssignment, type GskillsPolicy } from "./policy.ts";
import { reachProblems } from "./reach.ts";
import { gbrainRig } from "./rig.ts";
import { safetyStops } from "./safety.ts";
import { openRun, runFiles, sameTasks, snapshotTasks, writeRecord } from "./record.ts";
import { baseDir, dockerBin, fetchRunner, HERE, load, pinProblems, PIN, REPO, runnerDir } from "./runner.ts";
import { reportSettlementBarrierFailure, toSettlementError, writeSettlementDiagnosticLog, type SettlementCellError } from "./session-verdict.ts";
import { auditRunTranscripts, formatTranscriptAuditReport, regradeRunDir, runFrontierSelftest } from "./verifier.ts";

type Env = Record<string, string | undefined>;
/** In custody mode only each line's code is printed; stop holds the first stop code printed on stderr. */
const quiet = { on: false, stop: null as string | null };
const io = {
  out: (t: string) => {
    const shown = quiet.on ? quietLine(t) : t;
    if (shown !== null) console.log(shown);
  },
  err: (t: string) => {
    quiet.stop ??= (quiet.on ? stopOf(t.split("\n")[0]!) : /^(?:(?:E|CALIBRATION)_[A-Z0-9_]+|CAP_STOP)(?=[:\s]|$)/.exec(t.trimStart())?.[0]) ?? null;
    const shown = quiet.on ? quietLine(t) : t;
    if (shown !== null) console.error(shown);
  },
};

export const USAGE = `Usage: gskills-eval <command> [options]

  utility --help            Compare synthetic CSV inputs with required rules, expert help and local search; no model calls.
                            utility --fixture csv|sparse|broken|unavailable --json or utility --reclaim [handle] --json
  init [skill]              Scaffold offline skills/<skill>/evals/ (manifest, precheck.mjs, smoke task, fixture).
                            Works offline before fetch with zero API keys (--skill <name>, --tier 1|2, --reply-only|--workspace, --flagship, --force).
  check [skill]             Run offline Layer-1 checks and keyless two-sided artifact-only selftest on skills/<skill>/evals/
                            (--skill <name>, --all, --selftest, --timeout-ms <ms>, --json). Works offline before fetch.
  regrade <run dir>         Re-run deterministic artifact-only prechecks/verifiers offline at $0 LLM cost against archived
                            deliverables + transcripts without mutating original transcripts (--precheck, --tasks, --json).
  audit-transcripts <dir>   Surface top failed, infra-error, regressive-flip, negative-control, and unexpected-pass trials
                            for mandatory Stage-0 transcript audit (--limit <n>, --json). Works offline before fetch.
  check-keys                Fail closed with E_EVAL_KEYS_MISSING if required provider env vars for --tier/--model are unset.
  cache purge               Delete cached public control-arm receipts (--cache-dir <dir>). Works offline before fetch.
  fetch                     Fetch the pinned skill-eval runner (runner/pin.json) and install its locked dependencies.
  doctor [--host <h>]       The runner's own doctor, then gskills' checks: the pin, the policy, the host image.
  build  <arm options>      Install every arm for real and build its image; prints where each copy of the target is.
  preflight <call>          Every free check for the call, then stop. Nothing is spent.
  skill-eval <call>         Run the call (--dry-run prints the matrix and worst case, spending nothing).
  record <out dir>          Write record.json for a finished run from the tasks saved with it: the per-run record and its
                            classification. Exits 2 when the run is incomplete, 3 on a method failure.
  custody-clean <out dir>   Remove the Docker objects a custody call made when it was killed before its own cleanup.
  clean [--all]             Delete this state folder's built arms (homes and images) the last call did not use; --all
                            deletes every one of them. Other state folders' arms are left alone.
  fetch, build, preflight, skill-eval and clean hold the state folder's lock while they run: one at a time.

Arm options: --skill <name> --host claude|codex [--arms untouched,full,told,target-absent] [--gbrain <tag>]
             [--gskills <commit>] [--seed <dir>] [--edited <dir>] [--mask-gbrain]
--mask-gbrain masks GBrain's own copy of the skill in full and told, as a call with an edited arm does, so a skill new to
gskills that shares a name with one GBrain ships is measured from gskills' copy alone.
7-lever options: --tier 1|2|all, --models <csv>, --full-k (default), --early-stop, --no-control-cache, --refresh-control, --require-keys.
Frontier eval-loop options: --cost-eval (enforces fail-closed Anthropic 5m prompt-cache TTL guard), --sequential-cost-arms,
--cache-cooldown-s <n> (default 310, measured from session end), --cpu-floor <n>, --mem-floor-mb <n>, --cpu-ceiling <n>, --mem-ceiling-mb <n>.
Upstream runner options forwarded directly: --stage <name>, --max-output-tokens <n>, --session-output-cap <n>,
--resolver-mode static|keyword|none (vector/hybrid require an embedding provider), --max-tool-output-bytes <n>, --artifact-max-bytes <n>.
Custody mode: --custody <root> --max-sends <file> --budget <usd> keeps every state path under <root>, unconditionally
disables control caching, stops a call whose plan could send a model more sessions on a task than the file allows or whose
--spend-cap is over the budget, prints codes and counts only, and removes the Docker objects the call made (runner/README.md).
Public co-located skills/<skill>/evals/ is the default when --tasks is omitted without --custody (never falls back across lanes).
--plan-json with --dry-run prints the plan as JSON. Every real run writes gskills-status.json in its out folder.
A call is the arm options plus the runner's own flags (--tasks, --model, --trials, --spend-cap, --item, --stage, ...).
The runner's names for the arms: full is before, edited (else target-absent) is after, untouched is none;
told, target-absent (when edited is the after arm) and unmasked keep their own names (target-absent as absent),
added to the call after the runner resolves its three. The untouched arm runs as the runner's bare arm even when GBrain
ships its own copy of the skill: GBrain alone does not offer that copy, so the runner's calibration would demand the agent
dig it out of GBrain's package. The record reports whether it did (NOT_REACHED, opened).`;

export interface ArmOptions {
  skill: string;
  host: Host;
  arms: ArmKind[];
  gbrain: string;
  gskills: string;
  seed: string;
  edited: string | null;
  maskGbrain: boolean;
}

const GSKILLS_REQUIRES = () => JSON.parse(readFileSync(join(REPO, "gskills.json"), "utf8")).requires.gbrain.tag as string;
const DEFAULT_SEED = join(HERE, "proof", "seed");

const VALUE_FLAGS = [
  "--skill",
  "--host",
  "--arms",
  "--gbrain",
  "--gskills",
  "--seed",
  "--edited",
  "--custody",
  "--max-sends",
  "--budget",
  "--tier",
  "--models",
  "--cache-cooldown-s",
  "--cpu-floor",
  "--mem-floor-mb",
  "--cpu-ceiling",
  "--mem-ceiling-mb",
];

/** Whether argv asks for custody mode, read the way splitArgs reads it, so a value such as --seed --custody is not the flag. */
export function custodyRequested(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!.split("=")[0]!;
    if (key === "--custody") return true;
    if (VALUE_FLAGS.includes(key) && !argv[i]!.includes("=")) i++;
  }
  return false;
}

/** Splits argv into gskills-eval's arm options, 7-lever options, and the flags passed through to the runner. */
export function splitArgs(
  argv: string[],
  git: (args: string[]) => string = gitOut,
): {
  arms: ArmOptions;
  rest: string[];
  custody: Custody | null;
  planJson: boolean;
  controlCache: ControlCacheMode;
  fullK: boolean;
  requireKeys: boolean;
  tier: "1" | "2" | "all" | null;
  costEvalMode: boolean;
  sequentialCostArms: boolean;
  cacheCooldownS: number | undefined;
  armPrefixIsolation: boolean;
  resourceFloor: ResourceSpec | null;
  resourceCeiling: ResourceSpec | null;
} | string {
  const ours = new Map<string, string>();
  const rest: string[] = [];
  let planJson = false;
  let maskGbrain = false;
  let noControlCache = false;
  let refreshControl = false;
  let fullK = true;
  let requireKeys = false;
  let costEvalMode = false;
  let sequentialCostArms = false;
  let armPrefixIsolation = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const key = a.split("=")[0]!;
    if (key === "--lane") return "--lane is not supported; public skills/<skill>/evals/ is the default and sealed custody uses --custody <root>";
    if (a === "--plan-json") planJson = true;
    else if (a === "--mask-gbrain") maskGbrain = true;
    else if (a === "--no-control-cache") noControlCache = true;
    else if (a === "--refresh-control") refreshControl = true;
    else if (a === "--early-stop") fullK = false;
    else if (a === "--full-k") fullK = true;
    else if (a === "--require-keys") requireKeys = true;
    else if (a === "--cost-eval") costEvalMode = true;
    else if (a === "--sequential-cost-arms") sequentialCostArms = true;
    else if (a === "--arm-prefix-isolation") armPrefixIsolation = true;
    else if (VALUE_FLAGS.includes(key)) {
      const value = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (value === undefined) return a + " needs a value";
      ours.set(key, value);
      if (key === "--host") rest.push("--host", value);
    } else rest.push(a);
  }
  const skill = ours.get("--skill");
  if (!skill) return "--skill names the target skill";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(skill)) return "--skill must be a skill folder name (lower-case letters, digits and dashes)";
  const host = ours.get("--host");
  if (host !== "claude" && host !== "codex") return "--host must be claude or codex";
  const arms = (ours.get("--arms") ?? "untouched,full,told,target-absent").split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = arms.filter((a) => !(ARM_KINDS as readonly string[]).includes(a));
  if (unknown.length) return "unknown arm " + unknown.join(", ") + " (arms: " + ARM_KINDS.join(", ") + ")";
  if (!arms.includes("full")) return "--arms needs full: it is the before arm every comparison is read against";
  if (!arms.includes("edited") && !arms.includes("target-absent")) return "--arms needs edited or target-absent: one of them is the after arm";
  const edited = ours.get("--edited") ?? null;
  if (arms.includes("edited") !== (edited !== null)) return "the edited arm and --edited <dir> go together";
  const commit = git(["rev-parse", "--verify", (ours.get("--gskills") ?? "HEAD") + "^{commit}"]);
  if (!commit) return "--gskills " + (ours.get("--gskills") ?? "HEAD") + " is not a commit in this checkout";
  const custody = readCustody(ours.get("--custody"), ours.get("--max-sends"), ours.get("--budget"));
  if (typeof custody === "string") return custody;
  const rawTier = ours.get("--tier") ?? null;
  const rawModels = ours.get("--models");
  const hasRunnerModel = rest.some((x) => x === "--model" || x.startsWith("--model="));
  if (rawTier !== null && rawTier !== "1" && rawTier !== "2" && rawTier !== "all") return "--tier must be 1, 2, or all";
  if (rawTier !== null && (rawModels !== undefined || hasRunnerModel)) return "pass either --tier or --model/--models, not both";
  if (rawModels !== undefined && hasRunnerModel) return "pass either --models or --model, not both";
  if (rawTier !== null || rawModels !== undefined) {
    const loadedPol = loadPolicyForFlags(rest);
    if (!loadedPol.ok) return loadedPol.code + ": " + loadedPol.message + " (" + loadedPol.fix + ")";
    const resolved = resolveSubjectModels({ models: rawModels, tier: rawTier as "1" | "2" | "all" | null }, loadedPol.policy);
    if (!resolved.ok) return resolved.code + ": " + resolved.message + " (" + resolved.fix + ")";
    rest.push("--model", resolved.models.join(","));
  }
  const parsePositiveInt = (flag: string): number | undefined | string => {
    const raw = ours.get(flag);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) return flag + " must be a positive integer";
    return n;
  };
  const cacheCooldownS = parsePositiveInt("--cache-cooldown-s");
  if (typeof cacheCooldownS === "string") return cacheCooldownS;
  const cpuFloor = parsePositiveInt("--cpu-floor");
  if (typeof cpuFloor === "string") return cpuFloor;
  const memFloorMb = parsePositiveInt("--mem-floor-mb");
  if (typeof memFloorMb === "string") return memFloorMb;
  const cpuCeiling = parsePositiveInt("--cpu-ceiling");
  if (typeof cpuCeiling === "string") return cpuCeiling;
  const memCeilingMb = parsePositiveInt("--mem-ceiling-mb");
  if (typeof memCeilingMb === "string") return memCeilingMb;

  const resourceFloor: ResourceSpec | null =
    cpuFloor !== undefined || memFloorMb !== undefined
      ? { ...(cpuFloor !== undefined ? { cpu_count: cpuFloor } : {}), ...(memFloorMb !== undefined ? { mem_mb: memFloorMb } : {}) }
      : null;
  const resourceCeiling: ResourceSpec | null =
    cpuCeiling !== undefined || memCeilingMb !== undefined
      ? { ...(cpuCeiling !== undefined ? { cpu_count: cpuCeiling } : {}), ...(memCeilingMb !== undefined ? { mem_mb: memCeilingMb } : {}) }
      : null;

  const controlCache = resolveControlCacheMode({ custody: custody !== null, noControlCache: noControlCache || costEvalMode, refreshControl });
  return {
    arms: { skill, host, arms: arms as ArmKind[], gbrain: ours.get("--gbrain") ?? GSKILLS_REQUIRES(), gskills: commit, seed: resolve(ours.get("--seed") ?? DEFAULT_SEED), edited: edited ? resolve(edited) : null, maskGbrain },
    rest,
    custody,
    planJson,
    controlCache,
    fullK,
    requireKeys,
    tier: rawTier as "1" | "2" | "all" | null,
    costEvalMode,
    sequentialCostArms,
    cacheCooldownS,
    armPrefixIsolation,
    resourceFloor,
    resourceCeiling,
  };
}

function gitOut(args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", REPO, ...args], { stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : "";
}

/** The runner's name for each arm. */
export function runnerNames(arms: readonly ArmKind[]): Record<string, ArmKind> {
  const names: Record<string, ArmKind> = { before: "full" };
  names.after = arms.includes("edited") ? "edited" : "target-absent";
  if (arms.includes("untouched")) names.none = "untouched";
  if (arms.includes("told")) names.told = "told";
  if (arms.includes("edited") && arms.includes("target-absent")) names.absent = "target-absent";
  if (arms.includes("unmasked")) names.unmasked = "unmasked";
  return names;
}

/** Builds every arm of a call on the call's Docker daemon, telling built about each arm as soon as its image exists; returns the builds by the runner's arm names. */
export async function buildArms(o: ArmOptions, env: Env = process.env, built: (b: ArmBuild) => void = () => {}): Promise<Record<string, ArmBuild>> {
  const docker = dockerBin(env);
  const { checkImagePin, stateRoot } = await load("src/trial/image.ts", env);
  const pin = checkImagePin({ state: stateRoot(env), docker });
  if (!pin.ok) throw new Error(pin.code + ": " + pin.message + " (fix: gskills-eval doctor)");
  const state = join(baseDir(env), "state");
  mkdirSync(state, { recursive: true });
  const host = hostImage({ trialImage: pin.pin.tag, state, docker });
  const out: Record<string, ArmBuild> = {};
  for (const [name, kind] of Object.entries(runnerNames(o.arms))) {
    out[name] = build(loadoutFor(kind, o), { state, hostImage: host, skill: o.skill, docker, log: (l) => io.err(l) });
    built(out[name]!);
  }
  return out;
}

/** Arms built from a custom seed or an edited folder: inputs a sealed task could be in. */
const sealedInputs = (b: ArmBuild) => !!b.loadout.replace || b.loadout.seed !== DEFAULT_SEED;

type Split = Exclude<ReturnType<typeof splitArgs>, string>;

function loadPolicyForFlags(
  rest: readonly string[],
  override?: GskillsPolicy,
): { ok: true; policy: GskillsPolicy; path: string } | { ok: false; code: string; message: string; fix: string } {
  if (override) return { ok: true, policy: override, path: join(HERE, "policy.json") };
  const rawPath = flagValue([...rest], "--policy");
  const polPath = rawPath ? resolve(rawPath) : join(HERE, "policy.json");
  try {
    const loaded = readGskillsPolicy(polPath);
    if (!loaded.policy || typeof loaded.policy !== "object" || !loaded.policy.models || typeof loaded.policy.models !== "object") {
      return {
        ok: false,
        code: "E_MODEL_POLICY",
        message: "policy file at " + polPath + " is missing a valid models map",
        fix: "Pass a valid gskills policy JSON via --policy <path> or omit --policy to use runner/policy.json.",
      };
    }
    return { ok: true, policy: loaded.policy, path: polPath };
  } catch (err) {
    return {
      ok: false,
      code: "E_MODEL_POLICY",
      message: "could not load policy file " + polPath + ": " + String((err as Error)?.message ?? err),
      fix: "Pass an existing readable policy JSON via --policy <path> or omit --policy to use runner/policy.json.",
    };
  }
}

/** Normalizes model and judge aliases in forwarded runner args and enforces zero-sol + non-Google judge policy. */
export function normalizeRunnerModelFlags(
  rest: readonly string[],
  options: { policy?: GskillsPolicy } = {},
): { ok: true; rest: string[]; policy: GskillsPolicy } | { ok: false; code: string; message: string; fix: string } {
  const loadedPolicy = loadPolicyForFlags(rest, options.policy);
  if (!loadedPolicy.ok) return loadedPolicy;
  const activePolicy = loadedPolicy.policy;
  const out: string[] = [];
  let models: string[] = [];
  let firstModelIdx = -1;
  let firstModelEq = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--model" || a.startsWith("--model=")) {
      const hasEq = a.includes("=");
      const raw = hasEq ? a.slice("--model=".length) : rest[i + 1];
      if (raw !== undefined) {
        const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
        for (const p of parts) {
          if (isRetiredModel(p)) {
            return { ok: false, code: "E_MODEL_POLICY", message: p + " is retired and forbidden across all gskills evals", fix: "Use active Tier 1/Tier 2 models (claude-opus-5-5, google/gemini-4-carbon, google/gemini-4-neon, particle-ai/particle-1, claude-fable-5-2, gpt-6.2-astra)." };
          }
        }
        const resolvedSubjects = resolveSubjectModels({ models: parts }, activePolicy);
        if (!resolvedSubjects.ok) return resolvedSubjects;
        for (const resolved of resolvedSubjects.models) {
          if (!models.includes(resolved)) models.push(resolved);
        }
        if (firstModelIdx === -1) {
          firstModelIdx = out.length;
          firstModelEq = hasEq;
          if (hasEq) out.push("--model=");
          else out.push("--model", "");
        }
        if (!hasEq) i++;
      } else {
        out.push(a);
      }
      continue;
    }
    out.push(a);
  }
  if (firstModelIdx !== -1) {
    if (firstModelEq) out[firstModelIdx] = "--model=" + models.join(",");
    else out[firstModelIdx + 1] = models.join(",");
  }
  let explicitJudge: string | null = null;
  for (let i = 0; i < out.length; i++) {
    const a = out[i]!;
    if (a === "--judge-model" || a.startsWith("--judge-model=")) {
      const raw = a.includes("=") ? a.slice("--judge-model=".length) : out[i + 1];
      if (raw !== undefined) {
        const checked = validateJudgeAssignment(models, raw, activePolicy);
        if (!checked.ok) return checked;
        explicitJudge = checked.judge;
        if (a.includes("=")) out[i] = "--judge-model=" + checked.judge;
        else if (i + 1 < out.length) out[i + 1] = checked.judge;
      }
    }
  }
  if (!explicitJudge && models.length > 0) {
    const picked = defaultProductionJudgeFor(models, activePolicy);
    if (!picked) {
      return {
        ok: false,
        code: "E_JUDGE_POLICY",
        message: "no active non-Google cross-family judge can score subject(s) in one call: " + models.join(", "),
        fix: "Split subjects into separate calls by provider family, enable an eligible judge in --policy, or pass --judge-model.",
      };
    }
    if (models.length > 1) {
      out.push("--judge-model", picked);
    }
  }
  return { ok: true, rest: out, policy: activePolicy };
}

/**
 * Applies reasoning-model reliability bounds to forwarded runner flags:
 * - Raises an explicitly passed --timeout < 300s for reasoning models (leaving unset --timeout to upstream's 600s default).
 * - Fails closed with E_REASONING_GUARD if caller explicitly requests <= 16384 on Gemini 4, or requests < 24576 in a
 *   mixed-model run where rewriting the shared --max-output-tokens flag would silently alter non-Gemini subjects.
 * - Raises an explicitly passed --max-output-tokens in (16384, 24576) to 24576 only when every subject is Gemini 4
 *   (leaving unset --max-output-tokens untouched so per-model defaults stand).
 */
export function applyReasoningGuardsToRunnerArgs(
  rest: readonly string[],
  models: readonly string[],
): { ok: true; rest: string[]; warnings: string[] } | { ok: false; code: "E_REASONING_GUARD"; message: string; fix: string } {
  const out = [...rest];
  const warnings: string[] = [];
  if (!models.length) return { ok: true, rest: out, warnings };

  const rawTimeout = flagValue(out, "--timeout");
  const parsedTimeoutMs = rawTimeout !== undefined && Number.isFinite(Number(rawTimeout)) ? Number(rawTimeout) * 1000 : null;
  const rawMaxOut = flagValue(out, "--max-output-tokens");
  const parsedMaxOut = rawMaxOut !== undefined && Number.isFinite(Number(rawMaxOut)) ? Number(rawMaxOut) : null;
  const hasGemini4 = models.some((m) => isGemini4ReasoningModel(m));
  const allModelsAreGemini4 = models.every((m) => isGemini4ReasoningModel(m));

  let requiredTimeoutMs: number | null = null;
  let requiredGeminiMaxOut: number | null = null;

  for (const m of models) {
    const decision = resolveReasoningModelGuards(m, {
      role: "subject",
      timeoutMs: parsedTimeoutMs,
      maxOutputTokens: parsedMaxOut,
      strict: isGemini4ReasoningModel(m) && parsedMaxOut !== null && parsedMaxOut <= 16_384,
    });
    if (!decision.ok) {
      return { ok: false, code: decision.code, message: decision.message, fix: decision.fix };
    }
    warnings.push(...decision.warnings);
    if (decision.is_reasoning && parsedTimeoutMs !== null) {
      requiredTimeoutMs = Math.max(requiredTimeoutMs ?? 0, decision.timeout_ms);
    }
    if (
      decision.is_gemini_4 &&
      allModelsAreGemini4 &&
      parsedMaxOut !== null &&
      parsedMaxOut < GEMINI_4_REASONING_MAX_OUTPUT_TOKENS
    ) {
      requiredGeminiMaxOut = GEMINI_4_REASONING_MAX_OUTPUT_TOKENS;
      warnings.push(
        "raised explicit --max-output-tokens from " +
          parsedMaxOut +
          " to " +
          GEMINI_4_REASONING_MAX_OUTPUT_TOKENS +
          " for " +
          decision.model,
      );
    }
  }

  if (
    hasGemini4 &&
    !allModelsAreGemini4 &&
    parsedMaxOut !== null &&
    parsedMaxOut < GEMINI_4_REASONING_MAX_OUTPUT_TOKENS
  ) {
    return {
      ok: false,
      code: "E_REASONING_GUARD",
      message:
        "explicit --max-output-tokens=" +
        parsedMaxOut +
        " is below Gemini 4's " +
        GEMINI_4_REASONING_MAX_OUTPUT_TOKENS +
        " floor in a mixed-model run (" +
        models.join(", ") +
        "); rewriting the shared flag would silently alter non-Gemini subjects",
      fix:
        "Raise --max-output-tokens to >= " +
        GEMINI_4_REASONING_MAX_OUTPUT_TOKENS +
        ", omit --max-output-tokens to use per-model defaults, or split Gemini 4 and non-Gemini subjects into separate calls.",
    };
  }

  // Only raise an explicitly passed --timeout < 300s; leave unset --timeout untouched so upstream's 600s default stands.
  if (requiredTimeoutMs !== null && parsedTimeoutMs !== null && parsedTimeoutMs < requiredTimeoutMs) {
    const sec = String(Math.ceil(requiredTimeoutMs / 1000));
    const idx = out.findIndex((a) => a === "--timeout" || a.startsWith("--timeout="));
    if (idx >= 0) {
      if (out[idx]!.includes("=")) out[idx] = "--timeout=" + sec;
      else if (idx + 1 < out.length) out[idx + 1] = sec;
    }
  }

  // Only raise an explicitly passed --max-output-tokens < 24576 when every subject is Gemini 4; leave unset untouched.
  if (allModelsAreGemini4 && requiredGeminiMaxOut !== null && parsedMaxOut !== null && parsedMaxOut < requiredGeminiMaxOut) {
    const capStr = String(requiredGeminiMaxOut);
    const idx = out.findIndex((a) => a === "--max-output-tokens" || a.startsWith("--max-output-tokens="));
    if (idx >= 0) {
      if (out[idx]!.includes("=")) out[idx] = "--max-output-tokens=" + capStr;
      else if (idx + 1 < out.length) out[idx + 1] = capStr;
    }
  }

  return { ok: true, rest: out, warnings };
}

export function validateExplicitTasksAnswerSource(
  tasksPath: string,
  extPath?: string | null,
): { ok: true } | { ok: false; code: string; message: string; fix: string } {
  const absTasks = resolve(tasksPath);
  if (!existsSync(absTasks)) return { ok: true };
  let rawTasksDoc: unknown;
  try {
    rawTasksDoc = JSON.parse(readFileSync(absTasks, "utf8"));
  } catch {
    return { ok: true };
  }
  const list: unknown[] = Array.isArray(rawTasksDoc)
    ? rawTasksDoc
    : rawTasksDoc && typeof rawTasksDoc === "object" && Array.isArray((rawTasksDoc as { tasks?: unknown[] }).tasks)
      ? (rawTasksDoc as { tasks: unknown[] }).tasks
      : [];
  let sidecarTasks: Record<string, Record<string, unknown>> = {};
  const resolvedExt = extPath ? resolve(extPath) : join(dirname(absTasks), "tasks.ext.json");
  if (existsSync(resolvedExt)) {
    try {
      const extDoc = JSON.parse(readFileSync(resolvedExt, "utf8")) as { tasks?: Record<string, Record<string, unknown>> };
      if (extDoc && typeof extDoc === "object" && extDoc.tasks && typeof extDoc.tasks === "object") {
        sidecarTasks = extDoc.tasks;
      }
    } catch {}
  }
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const taskObj = item as Record<string, unknown>;
    const taskId = typeof taskObj.id === "string" && taskObj.id.trim() ? taskObj.id : "#" + i;
    const checked = validateAnswerSource(taskObj, absTasks + " task " + taskId, {
      sidecarEntry: sidecarTasks[taskId] ?? null,
    });
    if (!checked.ok) {
      return { ok: false, code: checked.code, message: checked.message, fix: checked.fix };
    }
  }
  return { ok: true };
}

async function prepare(split: Split, env: Env, mode: "run" | "preflight", built: (b: ArmBuild) => void = () => {}) {
  const normalized = normalizeRunnerModelFlags(split.rest);
  if (!normalized.ok) {
    io.err(normalized.code + " " + normalized.message + "\n" + normalized.code + " fix: " + normalized.fix);
    return { exit: 2 };
  }
  const activePolicy = normalized.policy;
  const rawModelsForGuards = Array.from(
    new Set(
      allFlagValues(normalized.rest, "--model")
        .flatMap((v) => v.split(","))
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
  const guarded = applyReasoningGuardsToRunnerArgs(normalized.rest, rawModelsForGuards);
  if (!guarded.ok) {
    io.err(guarded.code + " " + guarded.message + "\n" + guarded.code + " fix: " + guarded.fix);
    return { exit: 2 };
  }
  const runnerRest = [...guarded.rest];
  if (split.armPrefixIsolation) {
    io.err(
      "E_ANTHROPIC_CACHE_TTL_CONTAMINATION --arm-prefix-isolation is refused because the pinned host runner cannot inject distinct per-arm Anthropic system-prompt prefixes; concurrent arms would still share prompt cache\n" +
        "E_ANTHROPIC_CACHE_TTL_CONTAMINATION fix: pass --sequential-cost-arms (default 310s cooldown measured from session end) instead of --arm-prefix-isolation.",
    );
    return { exit: 2 };
  }
  if (split.costEvalMode && rawModelsForGuards.length > 0) {
    const parallelVal = Number(flagValue(runnerRest, "--parallel") ?? "2");
    const keyId = fingerprintApiKey(env.ANTHROPIC_API_KEY);
    const sharedPrefix = hashPromptPrefix("shared-system-prefix:" + split.arms.skill);
    const armSpecs: PairedArmSpec[] = Object.entries(runnerNames(split.arms.arms)).map(([name, kind]) => ({
      name,
      kind,
      promptPrefixSha256: sharedPrefix,
      apiKeyId: keyId,
    }));
    const ttlCheck = checkAnthropicCacheTtlGuard({
      models: rawModelsForGuards,
      arms: armSpecs,
      costEvalMode: true,
      parallel: Number.isFinite(parallelVal) && parallelVal > 0 ? parallelVal : 2,
      sequentialCooldown: split.sequentialCostArms,
      cooldownSeconds: split.cacheCooldownS,
    });
    if (!ttlCheck.ok) {
      io.err(ttlCheck.code + " " + ttlCheck.message + "\n" + ttlCheck.code + " fix: " + ttlCheck.fix);
      return { exit: 2 };
    }
  }
  const resolverCheck = validateResolverMode(flagValue(runnerRest, "--resolver-mode"));
  if (!resolverCheck.ok) {
    io.err(resolverCheck.code + " " + resolverCheck.message + "\n" + resolverCheck.code + " fix: " + resolverCheck.fix);
    return { exit: 2 };
  }
  if (split.requireKeys) {
    const rawModelFlags = allFlagValues(runnerRest, "--model");
    const preModels = rawModelFlags.length
      ? Array.from(new Set(rawModelFlags.flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean)))
      : (() => {
          const defaults = (activePolicy as unknown as { defaults?: { model?: string; models?: string[] } }).defaults;
          if (Array.isArray(defaults?.models) && defaults.models.length) return defaults.models;
          if (typeof defaults?.model === "string" && defaults.model) return [defaults.model];
          return [] as string[];
        })();
    if (preModels.length) {
      const preJudge = flagValue(runnerRest, "--judge-model") ?? defaultProductionJudgeFor(preModels, activePolicy);
      const preKeyCheck = checkRequiredEvalKeys(preModels, env, { judgeModel: preJudge, policy: activePolicy });
      if (!preKeyCheck.ok) {
        io.err(preKeyCheck.code + " " + preKeyCheck.message + "\n" + preKeyCheck.code + " fix: " + preKeyCheck.fix);
        return { exit: 2 };
      }
    }
  }
  let stagedPack: StagedPublicEvalPack | null = null;
  if (flagValue(runnerRest, "--tasks") === undefined) {
    if (split.custody) {
      return { exit: usage("--custody requires explicit --tasks <path>; custody mode never reads public skills/<skill>/evals/") };
    }
    const pack = loadPublicEvalPack(split.arms.skill);
    if (!pack.ok) {
      io.err(pack.code + " " + pack.message + "\n" + pack.code + " fix: " + pack.fix);
      return { exit: pack.exitCode };
    }
    if (!existsSync(pack.precheckPath)) {
      io.err(
        "E_PRECHECK_ERROR missing evals/precheck.mjs at " +
          pack.precheckPath +
          "\nE_PRECHECK_ERROR fix: create skills/" +
          split.arms.skill +
          "/evals/precheck.mjs or scaffold with ./runner/bin/gskills-eval init --skill " +
          split.arms.skill,
      );
      return { exit: 2 };
    }
    const evalCheck = await checkSkillEvals(split.arms.skill, { root: REPO, parentEnv: env });
    if (!evalCheck.ok) {
      for (const f of evalCheck.findings) {
        io.err(f.code + " " + f.message + (f.fix ? "\n" + f.code + " fix: " + f.fix : ""));
      }
      return { exit: evalCheck.exitCode };
    }
    const compiledDir = join(baseDir(env), "state", "co-located", split.arms.skill);
    try {
      stagedPack = stagePublicEvalPack(pack, compiledDir, { parentEnv: env });
    } catch (err) {
      io.err((err as Error).message || String(err));
      return { exit: 2 };
    }
    runnerRest.push("--tasks", stagedPack.tasksPath);
  } else {
    const explicitCheck = validateExplicitTasksAnswerSource(flagValue(runnerRest, "--tasks")!, flagValue(runnerRest, "--ext"));
    if (!explicitCheck.ok) {
      io.err(explicitCheck.code + " " + explicitCheck.message + "\n" + explicitCheck.code + " fix: " + explicitCheck.fix);
      return { exit: 2 };
    }
  }
  const [{ parseFlags, SKILL_EVAL_FLAGS }, { resolveCall, effectiveLines }, { containerRunner }, { diskReadings, preflight }, { hostReadiness }] = await Promise.all([
    load("src/skill-eval/cli/flags.ts", env), load("src/skill-eval/cli/call.ts", env), load("src/trial/sandbox.ts", env), load("src/skill-eval/cli/preflight.ts", env), load("src/skill-eval/cli/run-host.ts", env),
  ]);
  const builds = await buildArms(split.arms, env, built);
  const names = runnerNames(split.arms.arms);
  const empty = join(baseDir(env), "state", "no-skill");
  mkdirSync(empty, { recursive: true });
  const mismatches = armMismatchProblems(builds, names, split.arms.skill);
  if (mismatches.length) {
    throw new Error("E_ARM_MISMATCH: " + mismatches[0]!.message + " (fix: " + mismatches[0]!.fix + ")");
  }
  const full = builds.before!;
  if (!full.skill) throw new Error("E_ARM_MISMATCH: the full arm installs no skill named " + split.arms.skill + " (sets: " + full.loadout.sets.join(", ") + "); check --skill and sets.json");
  const placeholder = Object.keys(names).filter((n) => ["before", "after", "none"].includes(n)).map((n) => (n === "none" ? "none" : n + "=" + full.skill!.dir));
  const hasPolicyFlag = flagValue(runnerRest, "--policy") !== undefined;
  const parsed = parseFlags([...runnerRest, "--arms", placeholder.join(","), "--skill", split.arms.skill, ...(hasPolicyFlag ? [] : ["--policy", join(HERE, "policy.json")]), ...(runnerRest.includes("--no-noise-floor") ? [] : ["--no-noise-floor"])], SKILL_EVAL_FLAGS, env);
  if (typeof parsed === "string") return { exit: usage(parsed) };
  const call = resolveCall(parsed, env);
  if ("code" in call) {
    io.err(call.code + " " + call.message);
    return { exit: 2 };
  }
  if (split.requireKeys) {
    let includeUsersim = false;
    try {
      const extPath = call.ext ? resolve(call.ext) : join(dirname(resolve(call.tasks)), "tasks.ext.json");
      if (existsSync(extPath)) {
        const extDoc = JSON.parse(readFileSync(extPath, "utf8")) as { tasks?: Record<string, { user?: unknown }> };
        includeUsersim = Object.values(extDoc.tasks ?? {}).some((t) => Boolean(t && t.user));
      }
    } catch {}
    const keyCheck = checkRequiredEvalKeys(call.models, env, { judgeModel: call.judgeModel, includeUsersim, policy: activePolicy });
    if (!keyCheck.ok) {
      io.err(keyCheck.code + " " + keyCheck.message + "\n" + keyCheck.code + " fix: " + keyCheck.fix);
      return { exit: 2 };
    }
  }
  const outside = split.custody ? outsideRoot(split.custody.root, { "--out": call.out.path, ...(call.resume ? { "--resume": call.resume.dir } : {}) }) : [];
  if (outside.length) return io.err("E_CUSTODY_PATH: " + outside.join(", ") + " must be under " + split.custody!.root), { exit: 2 };
  const gate = (name: string) => builds[name]!.skill?.dir ?? (name === "after" ? empty : null);
  call.arms.base = null;
  call.arms.skill = { name: split.arms.skill, source: "--skill" };
  call.arms.arms = Object.keys(names).map((name) => (gate(name) ? { name, kind: "overlay", base: null, skill: split.arms.skill, dir: gate(name) } : { name, kind: "bare" }));
  io.out(effectiveLines(call).join("\n"));
  for (const [name, kind] of Object.entries(names)) io.out("  arm " + name + " = " + kind + " (" + builds[name]!.key + ", GBrain " + builds[name]!.gbrain_version + ", gskills " + (builds[name]!.loadout.gskills?.slice(0, 12) ?? "none") + ", " + builds[name]!.copies.length + " copies of " + split.arms.skill + ")");
  const tasks = snapshotTasks(resolve(call.tasks), call.ext);
  const tasksDir = dirname(resolve(call.tasks));
  const isolated = call.isolation === "docker" && !call.dryRun ? containerRunner(tasksDir, env) : null;
  const report = preflight(call, { env, dryRun: call.dryRun, host: () => hostReadiness(call, []), ...(call.dryRun ? {} : { disk: diskReadings(env) }), ...(isolated ? ("runner" in isolated ? { runner: isolated.runner } : { isolationStop: isolated.stop }) : {}) });
  const [contractLinesMod, lockMod] = await Promise.all([
    load("src/skill-eval/lock/contract-lines.ts", env),
    load("src/skill-eval/lock/lock.ts", env),
  ]);
  const stagedLock = resolveStagedPackPreflightLock(report, stagedPack, {
    skill: split.arms.skill,
    dryRun: call.dryRun,
    call,
    isEditedAfter: names.after === "edited",
    lockHelpers: { readSkillFiles: contractLinesMod.readSkillFiles, buildLock: lockMod.buildLock },
  });
  const reach = await reachProblems(builds, names, split.arms, env);
  report.stops.push(...reach);
  const removing = Object.entries(names).filter(([, k]) => k === "target-absent" || k === "unmasked").map(([n]) => n);
  if (!reach.length) report.passed.push("reach: " + (removing.length ? "no arm that removes " + split.arms.skill + " can still reach it (" + removing.join(", ") + "); " : "") + "every arm that holds it does");
  const safetyReport = stagedLock.safetyGate && report.lock ? { ...report, lock: { ...report.lock, gate: stagedLock.safetyGate } } : report;
  const safety = safetyStops(call, safetyReport, contractLinesMod);
  report.stops.push(...safety.stops);
  report.passed.push(...safety.passed);
  call.arms.arms = call.arms.arms.map((a: any) => (builds[a.name]!.skill && names[a.name] !== "untouched" ? a : { name: a.name, kind: "bare" }));
  replaceFile(join(baseDir(env), "state", "last-call.json"), JSON.stringify({ arms: names, builds: Object.fromEntries(Object.entries(builds).map(([n, b]) => [n, join(dirname(b.home), "arm.json")])) }, null, 2) + "\n");
  return { call, report, builds, names, mode, split, tasks, stagedPack };
}

const HEX64_LOCK_RE = /^[0-9a-f]{64}$/;

/**
 * Resolves upstream preflight's LOCK_MISSING stop ONLY for runtime-staged public co-located eval packs
 * (omitted --tasks, non-custody), where tasks.json is compiled into <baseDir>/state/co-located/<skill>/
 * outside the git tree and provenance is pinned by stagedPack.graderLock. When the after arm is an edited
 * overlay, derives a runtime Lock and preflight safetyGate from the before/after skill directories so
 * safetyStops enforces UNCOVERED_GATE_REMOVAL on safety contract lines before any spend, while keeping
 * report.lock.gate = null (because staged co-located packs carry no committed task-claim lock, so passing
 * an unclaimed GateEvidence into runOnHost would fail non-safety output rewrites with an unrecoverable exit 1).
 * Explicit --tasks calls, custody calls, and LOCK_DRIFT or any other preflight stops remain untouched.
 */
export function resolveStagedPackPreflightLock(
  report: {
    stops: { code: string; message: string; fix?: string }[];
    passed: string[];
    contract?: { tasks?: any; ext?: any } | null;
    lock?: { lock: any; commit: string; gate: any } | null;
  },
  stagedPack: StagedPublicEvalPack | null,
  options: {
    skill: string;
    dryRun?: boolean;
    call?: { arms?: { arms?: { name: string; kind: string; dir?: string | null }[] }; policy?: { path: string; sha256: string } | null } | null;
    isEditedAfter?: boolean;
    lockHelpers?: {
      readSkillFiles: (dir: string) => any[];
      buildLock: (input: any) => { lock: any };
    } | null;
  },
): { resolved: boolean; safetyGate: any | null } {
  if (!stagedPack || options.dryRun) return { resolved: false, safetyGate: null };
  const tasksFile = report.contract?.tasks;
  const extFile = report.contract?.ext ?? null;
  const contractTasksPath = tasksFile?.path;
  if (!contractTasksPath || resolve(contractTasksPath) !== resolve(stagedPack.tasksPath)) return { resolved: false, safetyGate: null };
  const graderLock = stagedPack.graderLock;
  if (
    !graderLock ||
    !HEX64_LOCK_RE.test(graderLock.precheck_sha256) ||
    !HEX64_LOCK_RE.test(graderLock.raw_tasks_sha256) ||
    !HEX64_LOCK_RE.test(graderLock.sidecar_sha256)
  ) {
    return { resolved: false, safetyGate: null };
  }
  if (!report.stops.some((s) => s.code === "LOCK_MISSING")) return { resolved: false, safetyGate: null };

  const isEditedAfter = options.isEditedAfter === true;
  const lockCommitId = "grader_lock:" + graderLock.raw_tasks_sha256.slice(0, 12);
  let derivedLock: { lock: any; commit: string; gate: null } | null = null;
  let safetyGate: any | null = null;
  const arms = options.call?.arms?.arms ?? [];
  const beforeArm = arms.find((a) => a.name === "before");
  const afterArm = arms.find((a) => a.name === "after");
  const contractValid =
    Boolean(tasksFile) &&
    Array.isArray(tasksFile.tasks) &&
    (!Array.isArray(tasksFile.problems) || tasksFile.problems.length === 0) &&
    (!extFile || !Array.isArray(extFile.problems) || extFile.problems.length === 0);

  if (isEditedAfter) {
    if (
      !options.lockHelpers ||
      !contractValid ||
      beforeArm?.kind !== "overlay" ||
      !beforeArm.dir ||
      afterArm?.kind !== "overlay" ||
      !afterArm.dir
    ) {
      return { resolved: false, safetyGate: null };
    }
    const lockPath = join(dirname(stagedPack.tasksPath), "tasks.lock.json");
    const policyPin = options.call?.policy ? { path: options.call.policy.path, sha256: options.call.policy.sha256 } : null;
    try {
      const beforeFiles = options.lockHelpers.readSkillFiles(beforeArm.dir);
      const afterFiles = options.lockHelpers.readSkillFiles(afterArm.dir);
      if (!beforeFiles.length || !afterFiles.length) return { resolved: false, safetyGate: null };
      const built = options.lockHelpers.buildLock({
        lockPath,
        tasks: tasksFile,
        ext: extFile,
        policy: policyPin,
        skillName: options.skill,
        before: beforeFiles,
      });
      safetyGate = { lockPath, lock: built.lock, tasks: tasksFile, ext: extFile, policy: policyPin, before: beforeFiles, after: afterFiles };
      derivedLock = { lock: built.lock, commit: lockCommitId, gate: null };
    } catch {
      return { resolved: false, safetyGate: null };
    }
  } else if (options.lockHelpers && contractValid && beforeArm?.kind === "overlay" && beforeArm.dir) {
    try {
      const beforeFiles = options.lockHelpers.readSkillFiles(beforeArm.dir);
      if (beforeFiles.length) {
        const lockPath = join(dirname(stagedPack.tasksPath), "tasks.lock.json");
        const policyPin = options.call?.policy ? { path: options.call.policy.path, sha256: options.call.policy.sha256 } : null;
        const built = options.lockHelpers.buildLock({
          lockPath,
          tasks: tasksFile,
          ext: extFile,
          policy: policyPin,
          skillName: options.skill,
          before: beforeFiles,
        });
        derivedLock = { lock: built.lock, commit: lockCommitId, gate: null };
      }
    } catch {
      derivedLock = null;
    }
  }

  if (derivedLock) report.lock = derivedLock;
  report.stops = report.stops.filter((s) => s.code !== "LOCK_MISSING");
  const gateNote = safetyGate ? ", preflight safety-line check active" : "";
  report.passed.push(
    "lock: co-located manifest pack for " +
      options.skill +
      " (grader_lock precheck=" +
      graderLock.precheck_sha256.slice(0, 12) +
      ", tasks=" +
      graderLock.raw_tasks_sha256.slice(0, 12) +
      ", sidecar=" +
      graderLock.sidecar_sha256.slice(0, 12) +
      gateNote +
      ")",
  );
  return { resolved: true, safetyGate };
}

function printStops(stops: { code: string; message: string; fix?: string }[]): void {
  quiet.stop ??= stops[0]?.code ?? null;
  for (const s of stops) io.err(s.code + " " + s.message + (s.fix ? "\n" + s.code + " fix: " + s.fix : ""));
}

/** The value of a runner flag the call passes through, as --flag v or --flag=v. */
const flagValue = (rest: string[], flag: string): string | undefined => {
  const i = rest.findIndex((a) => a === flag || a.startsWith(flag + "="));
  return i < 0 ? undefined : rest[i]!.includes("=") ? rest[i]!.slice(flag.length + 1) : rest[i + 1];
};

/** Every value of a repeatable runner flag, as --flag v or --flag=v. */
const allFlagValues = (rest: readonly string[], flag: string): string[] => {
  const vals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === flag && i + 1 < rest.length) vals.push(rest[++i]!);
    else if (a.startsWith(flag + "=")) vals.push(a.slice(flag.length + 1));
  }
  return vals;
};

type Seen = { planned: Custody["maxSends"] | null; out: string | null; resume: boolean; owned: boolean; from: number | null; started: number; keep: string[]; drop: string[] };

/**
 * A plain call on a Docker daemon a custody call holds would have its containers and images removed by that call's
 * cleanup, so it counts the daemon as held unless the lock network is conclusively absent from Docker's network list.
 */
const custodyHolds = (docker: ReturnType<typeof dockerCli>): string | null => {
  if (lockOwner(docker) !== null) return "E_CUSTODY_DOCKER: a custody call holds this Docker daemon (network " + DOCKER_LOCK + "); wait for it to finish, or run gskills-eval custody-clean <its out folder> if it died";
  const networks = docker(["network", "ls", "--no-trunc", "--format", "{{.ID}} {{.Name}}"]);
  return networks.ok && !networks.out.split("\n").some((l) => l.trim().split(" ")[1] === DOCKER_LOCK) ? null : "E_CUSTODY_DOCKER: could not tell whether a custody call holds this Docker daemon, since its lock network " + DOCKER_LOCK + " could not be read; run again";
};

/** Runs a plain call while it marks the daemon as in use, and refuses it when a custody call holds the daemon. */
async function plainCall(env: Env, run: () => number | Promise<number>): Promise<number> {
  const docker = dockerCli(dockerBin(env));
  const token = randomBytes(12).toString("hex");
  const held = holdPlain(docker, token);
  if (!held) return io.err("E_CUSTODY_DOCKER: could not mark this Docker daemon as in use (docker network create failed), so a custody call could clean up under this call; check that Docker runs and has free networks, and run again"), 2;
  try {
    const custody = custodyHolds(docker);
    return custody ? (io.err(custody), 2) : await run();
  } finally {
    if (held) releasePlain(docker, token);
  }
}

async function skillEval(argv: string[], env: Env, mode: "run" | "preflight"): Promise<number> {
  quiet.on = custodyRequested(argv);
  quiet.stop = null;
  if (quiet.on) {
    try {
      for (const code of Object.keys((await load("src/errors/codes.ts", env)).CODES)) KNOWN_CODES.add(code);
    } catch {}
  }
  const split = splitArgs(argv);
  if (typeof split === "string") return usage(split);
  const custody = split.custody;
  const seen: Seen = { planned: null, out: null, resume: false, owned: false, from: null, started: Date.now(), keep: [], drop: [] };
  if (!custody) {
    return plainCall(env, async () => {
      const release = lockState(env);
      try {
        const exit = await evalCall(split, env, mode, seen);
        if (mode === "run" && seen.out) status(seen, exit);
        return exit;
      } finally {
        release();
      }
    });
  }
  const [resume, outFlag] = [flagValue(split.rest, "--resume"), flagValue(split.rest, "--out")];
  if (outFlag === undefined) return usage("--custody needs --out <dir> (and, to continue a run, --resume <the same dir>) under " + custody.root);
  const out = resolve(outFlag);
  const sameFolder = resume === undefined || resolve(resume) === out;
  Object.assign(seen, { out, resume: resume !== undefined && sameFolder });
  const { stateRoot } = await load("src/trial/image.ts", env);
  const state = join(baseDir(env), "state");
  const outside = outsideRoot(custody.root, { GSKILLS_EVAL_HOME: baseDir(env), "GSKILLS_EVAL_HOME/state": state, "the runner's state root": stateRoot(env), TMPDIR: env.TMPDIR || tmpdir(), "--out": out, ...(resume === undefined ? {} : { "--resume": resolve(resume) }) });
  const links = outside.includes("--out") ? [] : linksOutside(custody.root, out);
  const stateLinks = outside.length ? [] : [...linksOutside(custody.root, state, STATE_SKIP), ...linksOutside(custody.root, stateRoot(env))];
  const ledger = [["--ledger", "GSTACK_EVALS_LEDGER"], ["--ledger-record", "GSTACK_EVALS_LEDGER_RECORD"]].filter(([flag, name]) => flagValue(split.rest, flag) === undefined && !env[name]).map(([flag]) => flag);
  const leftover = join(out, "gskills-docker-before.json");
  const refuse = (why: string, claimed = false) => {
    io.err(why);
    if (!outside.includes("--out") && !links.length) console.log("SENT: " + (claimed || (!seen.resume && !existsSync(leftover)) ? status(seen, 2) : 0));
    return 2;
  };
  const refusal = outside.length ? "E_CUSTODY_PATH: " + outside.join(", ") + " must be under " + custody.root
    : links.length ? "E_CUSTODY_PATH: links under " + out + " could lead out of " + custody.root + ": " + links.join(", ")
    : stateLinks.length ? "E_CUSTODY_PATH: links in the state folders could lead out of " + custody.root + ": " + stateLinks.join(", ")
    : ledger.length ? "E_CUSTODY_LEDGER: custody mode needs the spend ledger and its record named explicitly, never their default places; give " + ledger.join(" and ")
    : !sameFolder ? "E_CUSTODY_PATH: --resume and --out must name the same folder"
    : resume !== undefined && (split.arms.edited !== null || split.arms.seed !== DEFAULT_SEED) ? "E_NOT_RESUMABLE: custody mode removes the images of arms built from a custom --seed or an --edited folder when each call ends, and a rebuilt arm starts from another HOME, so such a run can't be resumed; start a new run"
    : split.rest.some((a) => a.split("=")[0] === "--mirror") ? "E_CUSTODY_MIRROR: --mirror copies run files out of " + custody.root + "; custody mode leaves it off"
    : null;
  if (refusal) return refuse(refusal);
  let release: () => void;
  try {
    release = lockState(env);
  } catch (error) {
    return io.err(String((error as Error)?.message ?? error)), console.log("SENT: 0"), 2;
  }
  const docker = dockerCli(dockerBin(env));
  const saved: Leftover = { pid: process.pid, token: randomBytes(12).toString("hex"), daemon: daemonId(docker), before: null, keep: [], drop: [] };
  const save = () => replaceFile(leftover, JSON.stringify({ ...saved, keep: seen.keep, drop: seen.drop } satisfies Leftover) + "\n");
  try {
    mkdirSync(out, { recursive: true });
    writeFileSync(leftover, JSON.stringify(saved) + "\n", { flag: "wx" });
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return release(), refuse("E_CUSTODY_DOCKER: " + leftover + " holds the Docker listing of another custody call, whose cleanup did not finish or which still runs; once it has stopped, run gskills-eval custody-clean " + out);
    return release(), refuse("E_CUSTODY_PATH: could not save the Docker listing in " + out + ": " + (error as Error).message);
  }
  const unheld = (why: string) => (rmSync(leftover, { force: true }), release(), refuse("E_CUSTODY_DOCKER: " + why, true));
  if (!lockDocker(docker, saved.token)) return unheld("could not create the network " + DOCKER_LOCK + ": another custody call holds this Docker daemon, or Docker is unreachable");
  saved.before = dockerSnapshot(docker);
  const busy = saved.before === null ? "could not list Docker's containers, networks and images, so the call could not tell afterwards what it made"
    : runnerBusy(saved.before) ? runnerBusy(saved.before) + " runner containers already run on this Docker daemon; custody mode needs a daemon no other run uses"
    : plainHolders(docker, saved.before.networks).length ? "a gskills-eval call without --custody is using this Docker daemon; custody mode needs a daemon no other run uses"
    : null;
  if (busy) return unlockDocker(docker, saved.token) ? unheld(busy) : (release(), refuse("E_CUSTODY_CLEANUP: could not remove the lock network " + DOCKER_LOCK + " after this refusal: " + busy + "; run gskills-eval custody-clean " + out, true));
  save();
  let exit = 2;
  let sent: number | null = 0;
  try {
    exit = await evalCall(split, env, mode, seen, save);
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    io.err((/^[A-Z][A-Z0-9_]+:/.test(message) ? "" : "E_INTERNAL: ") + message);
  } finally {
    const failed = dockerCleanup(docker, saved.before!, seen.keep, seen.drop);
    if (failed.length) exit = (io.err("E_CUSTODY_CLEANUP: could not remove " + failed.join(", ") + "; run gskills-eval custody-clean " + out), Math.max(exit, 2));
    const write = () => {
      try {
        sent = status(seen, exit);
      } catch (error) {
        exit = (io.err("E_INTERNAL: could not write gskills-status.json: " + (error as Error).message), Math.max(exit, 2));
        sent = sessionsSent(seen);
      }
    };
    write();
    if (!failed.length && unlockDocker(docker, saved.token)) rmSync(leftover, { force: true });
    else if (!failed.length) (exit = (io.err("E_CUSTODY_CLEANUP: could not remove the lock network " + DOCKER_LOCK + "; run gskills-eval custody-clean " + out), Math.max(exit, 2))), write();
    release();
  }
  console.log("SENT: " + (sent ?? "unknown"));
  return exit;
}

/**
 * Removes what a custody call made when its process died before its own cleanup ran, from the Docker listing it saved
 * once it held the daemon, then frees the daemon. A call that died before it held the daemon made nothing, so only its
 * file goes. When the daemon is no longer held, others may have used it since, so it takes the lock itself before it
 * lists and cleans, checks again that no other run uses the daemon, removes only arm images of the new images and frees
 * the lock when done. A listing and lock without a token come from an older gskills-eval and count as one call's. Refuses while that
 * call's process still runs, on another Docker daemon than the one it listed, while another custody call holds the
 * daemon, and while runner containers run that its listing can't account for.
 */
function custodyClean(out: string | undefined, env: Env): number {
  const leftover = out ? join(resolve(out), "gskills-docker-before.json") : "";
  if (!out || !existsSync(leftover)) return usage("custody-clean needs the out folder of a custody call that did not finish its cleanup");
  const release = lockFile(join(resolve(out), "gskills-custody-clean.lock"));
  try {
    return cleanFrom(out, leftover, env);
  } finally {
    release();
  }
}

/** custody-clean's work, run while it holds the out folder, so two custody-cleans never act on one listing at once. */
function cleanFrom(out: string, leftover: string, env: Env): number {
  if (!existsSync(leftover)) return io.out("CLEANED: " + out), 0;
  const saved: Leftover = JSON.parse(readFileSync(leftover, "utf8"));
  const docker = dockerCli(dockerBin(env));
  const token = saved.token ?? "";
  if (saved.pid !== process.pid && alive(saved.pid)) return io.err("E_CUSTODY_DOCKER: process " + saved.pid + " that made this listing still runs; stop it first"), 2;
  if (daemonId(docker) !== saved.daemon) return io.err("E_CUSTODY_DOCKER: this is not the Docker daemon the listing was taken on"), 2;
  const owner = lockOwner(docker);
  const now = dockerSnapshot(docker);
  if (owner === null && (!now || now.networks.some((n) => n.name === DOCKER_LOCK))) return io.err("E_CUSTODY_DOCKER: could not tell whether a custody call holds this Docker daemon, since its lock network could not be read; run custody-clean again"), 2;
  const done = () => (rmSync(leftover, { force: true }), io.out("CLEANED: " + out), 0);
  if (owner !== token && !saved.before) return done();
  const freed = owner === null || owner === saved.cleaner;
  if (!freed && owner !== token) return io.err("E_CUSTODY_DOCKER: another custody call holds this Docker daemon now; run custody-clean again once it has finished"), 2;
  if (!saved.before) return unlockDocker(docker, token) ? done() : (io.err("E_CUSTODY_CLEANUP: could not remove the lock network " + DOCKER_LOCK), 2);
  const lock = freed ? saved.cleaner ?? randomBytes(12).toString("hex") : token;
  if (owner === null) {
    replaceFile(leftover, JSON.stringify({ ...saved, cleaner: lock } satisfies Leftover) + "\n");
    if (!lockDocker(docker, lock)) return io.err("E_CUSTODY_DOCKER: could not create the lock network " + DOCKER_LOCK + ": a custody call has taken this Docker daemon, or Docker is unreachable; run custody-clean again once it has finished"), 2;
  }
  if (freed) {
    const held = dockerSnapshot(docker);
    const plain = held ? plainHolders(docker, held.networks) : [];
    const busy = !held ? "could not list Docker's containers, networks and images; run custody-clean again"
      : runnerBusy(held) ? "runner containers run on this daemon and no custody call held it, so they could be another run's; run custody-clean once they have finished"
      : plain.length ? "gskills-eval calls without --custody use this daemon now (" + plain.join(", ") + "); run custody-clean once they have finished"
      : null;
    if (busy) return io.err("E_CUSTODY_DOCKER: " + busy + (unlockDocker(docker, lock) ? "" : "; the lock network " + DOCKER_LOCK + " could not be removed, and the next custody-clean frees it")), 2;
  }
  const failed = dockerCleanup(docker, saved.before, saved.keep ?? [], saved.drop, freed ? /^gskills-eval-arm:/ : undefined);
  if (!failed.length && !unlockDocker(docker, lock)) failed.push("the lock network " + DOCKER_LOCK);
  if (failed.length) return io.err("E_CUSTODY_CLEANUP: could not remove " + failed.join(", ")), 2;
  return done();
}

const journalOf = (out: string) => (existsSync(join(out, "proxy", "journal.ndjson")) ? readFileSync(join(out, "proxy", "journal.ndjson"), "utf8") : "");

/** The sessions this call sent by the proxy's journal, or null when the journal can't be read. */
function sessionsSent(seen: Seen): number | null {
  try {
    const journal = journalOf(seen.out!);
    return total(sentSessions(journal, seen.from ?? journalLines(journal)));
  } catch {
    return null;
  }
}

/**
 * Writes gskills-status.json in the run's out folder, unless this is a fresh call refused because the folder already
 * holds another run, whose status stays. Returns the sessions this call sent.
 */
function status(seen: Seen, exit: number): number {
  const out = seen.out!;
  const read = (file: string) => (existsSync(join(out, file)) ? readFileSync(join(out, file), "utf8") : null);
  const journal = journalOf(out);
  const fromLine = seen.from ?? journalLines(journal);
  const sends = sentSessions(journal, fromLine);
  const preflight = preflightJournalSummary(journal, fromLine);
  if (!seen.owned && !seen.resume && runFiles(out).length) return total(sends);
  const json = (file: string) => {
    try {
      const at = existsSync(join(out, file)) ? statSync(join(out, file)).mtimeMs : -1;
      return at >= seen.started && at <= Date.now() ? JSON.parse(read(file) ?? "null") : null;
    } catch {
      return null;
    }
  };
  const perModel = Object.values((json("calibration.json")?.calibration ?? {}) as Record<string, { egress?: boolean | null }>).map((c) => c?.egress);
  const probe = perModel.length ? (perModel.includes(false) ? false : perModel.every((e) => e === true) ? true : null) : json("verdict.json")?.calibration?.egress;
  const internal = json("gskills-network.json")?.internal;
  mkdirSync(out, { recursive: true });
  writeStatus(out, { stop: quiet.stop ?? (exit ? "E_EXIT_" + exit : null), stage: total(sends) ? "after-session" : "before-session", sessions: total(sends), sends, sessions_total: total(sentSessions(journal)), ...(preflight.probes > 0 ? { preflight } : {}), planned: seen.planned, egress: { internal_network: typeof internal === "boolean" ? internal : null, probe: typeof probe === "boolean" ? probe : null } });
  return total(sends);
}

async function evalCall(split: Split, env: Env, mode: "run" | "preflight", seen: Seen, save: () => void = () => {}): Promise<number> {
  const p = await prepare(split, env, mode, (b) => {
    (sealedInputs(b) ? seen.drop : seen.keep).push(b.image);
    save();
  });
  if ("exit" in p) return p.exit!;
  const { call, report, builds, names } = p;
  const full = builds.before!;
  const outDir: string = call.resume?.dir ?? call.out.path;
  seen.out = outDir;
  seen.resume = !!call.resume;
  const journal = join(outDir, "proxy", "journal.ndjson");
  const journalText = existsSync(journal) ? readFileSync(journal, "utf8") : "";
  seen.from = journalLines(journalText);
  for (const w of report.warnings) io.err(w.code + " " + w.message);
  const exitFor = (stops: { code: string }[]) => (stops.some((s) => s.code.startsWith("CALIBRATION_")) ? 3 : 2);
  if (report.stops.length) {
    if (!call.dryRun) for (const line of report.passed) io.out("ok " + line);
    return printStops(report.stops), exitFor(report.stops);
  }
  const { plan, planLines } = await load("src/skill-eval/cli/dry-run.ts", env);
  if (split.custody || split.planJson) {
    const { isInteractive } = await load("src/skill-eval/contract/sidecar.ts", env);
    const ext = report.contract?.ext?.sidecar?.tasks ?? {};
    const usersim = call.host === "claude" && report.tasks.some((t: { id: string }) => isInteractive(ext[t.id])) ? [{ name: "calibration " + call.usersimModel, sessions: call.models.length }] : [];
    seen.planned = plannedSends((id) => plan(call, [{ id, judge: ext[id]?.judge !== undefined, interactive: isInteractive(ext[id]), timeout_s: ext[id]?.timeout_s ?? call.timeoutS }]).parts, report.tasks.map((t: { id: string }) => t.id), [...report.plan.parts, ...usersim]);
  }
  const ambiguous = split.custody ? ambiguousTaskIds(report.tasks.map((t: { id: string }) => t.id)) : [];
  const refused = ambiguous.length ? "E_CUSTODY_TASK_ID: these task ids read as judge, user-simulator or calibration sessions in the journal, so their sends could not be counted: " + ambiguous.join(", ")
    : split.custody ? custodyRefusal(split.custody, seen.planned!, call.spendCap, sentSessions(journalText)) : null;
  if (refused) return io.err(refused), 2;
  if (call.dryRun) {
    const planPayload = {
      plan: report.plan,
      sends: seen.planned,
      control_cache: { mode: split.controlCache.mode, dir: split.custody ? null : controlCacheDir(env) },
      early_stop: { full_k: split.fullK },
      ...(call.stage ? { stage: call.stage } : {}),
      ...(call.resolverMode ? { resolver_mode: call.resolverMode } : {}),
    };
    const planJson = JSON.stringify(planPayload);
    if (split.planJson && split.custody) replaceFile(join(outDir, "gskills-plan.json"), planJson + "\n");
    else if (split.planJson) console.log(planJson);
    else io.out(planLines(report.plan, call.parallel).join("\n"));
    return 0;
  }
  for (const line of report.passed) io.out("ok " + line);
  if (mode === "preflight") {
    io.out("PREFLIGHT: pass (" + report.passed.length + " steps; nothing was spent)");
    return 0;
  }
  const tasksFile = resolve(call.tasks);
  const unchanged = () => sameTasks(p.tasks, snapshotTasks(tasksFile, call.ext));
  if (!unchanged()) return io.err("E_TASKS_CHANGED: " + tasksFile + ", its lock or its sidecar changed after this call read it; run the call again"), 2;
  const { runOnRealHost } = await load("src/skill-eval/cli/skill-eval.ts", env);
  const rig = await gbrainRig(builds);
  const out = outDir;
  const costEvalPolicy = split.costEvalMode
    ? {
        cost_eval: true,
        sequential_cost_arms: split.sequentialCostArms,
        cache_cooldown_s: split.cacheCooldownS ?? ANTHROPIC_CACHE_COOLDOWN_SECONDS,
      }
    : undefined;
  const manifest = { runner: { repo: PIN.repo, commit: PIN.commit }, call: { skill: split.arms.skill, host: split.arms.host, tasks: resolve(call.tasks), models: call.models, tasks_only: call.tasksOnly, judge_model: call.judgeModel, ...(call.stage ? { stage: call.stage } : {}), ...(call.maxOutputTokens !== null && call.maxOutputTokens !== undefined ? { max_output_tokens: call.maxOutputTokens } : {}), ...(call.sessionOutputCap !== null && call.sessionOutputCap !== undefined ? { session_output_cap: call.sessionOutputCap } : {}), ...(call.resolverMode && call.resolverMode !== "static" ? { resolver_mode: call.resolverMode } : {}), ...(split.controlCache.mode !== "enabled" ? { control_cache_mode: split.controlCache.mode } : {}), ...(costEvalPolicy ? { cost_eval_policy: costEvalPolicy } : {}), ...(p.stagedPack ? { grader_lock: p.stagedPack.graderLock } : {}) }, arms: Object.fromEntries(Object.entries(names).map(([n, k]) => [n, { kind: k, key: builds[n]!.key, loadout: { ...builds[n]!.loadout, seed: null, replace: builds[n]!.loadout.replace ? { skill: builds[n]!.loadout.replace!.skill } : null }, gbrain_version: builds[n]!.gbrain_version, gbrain_tree_sha256: builds[n]!.gbrain_tree_sha256, home_tree_sha256: builds[n]!.home_tree_sha256, copies: builds[n]!.copies }])) };
  const opened = openRun(out, { resume: !!call.resume, snap: p.tasks, skill: full.skill ? readFileSync(full.skill.file) : null, copies: Object.fromEntries(Object.keys(names).filter((n) => builds[n]!.skill).map((n) => [n, readFileSync(builds[n]!.skill!.file)])), manifest });
  if (opened) return io.err(opened), 2;
  seen.owned = true;
  const needsManagedHost =
    p.stagedPack !== null ||
    call.resolverMode === "keyword" ||
    (!split.custody && (split.controlCache.read || split.controlCache.write)) ||
    (call.trials > 1 && !split.fullK) ||
    split.costEvalMode ||
    split.resourceFloor !== null ||
    split.resourceCeiling !== null;
  const verdictTasksById = needsManagedHost
    ? new Map<string, Record<string, unknown>>()
    : loadTaskMapForVerdicts({ tasksSource: p.tasks.tasks, reportTasks: report.tasks, onWarning: (line) => io.err(line) });
  const deliverableArchiveErrors = new Map<string, string>();
  const deliverableArchiveSucceeded = new Set<string>();
  const archiveWrappedRig = needsManagedHost
    ? rig
    : ((...args: Parameters<typeof rig>) =>
        wrapRigForDeliverableArchiving(rig(...args), {
          out,
          tasksById: verdictTasksById,
          onWarning: (line) => io.err(line),
          archiveErrors: deliverableArchiveErrors,
          archiveSucceeded: deliverableArchiveSucceeded,
        }).rig);
  const exit = needsManagedHost
    ? await runManagedRealHost({
        call,
        report,
        io,
        env,
        makeRig: rig,
        builds,
        names,
        skill: split.arms.skill,
        controlCache: split.controlCache,
        fullK: split.fullK,
        stagedPack: p.stagedPack,
        costEvalMode: split.costEvalMode,
        sequentialCostArms: split.sequentialCostArms,
        cacheCooldownS: split.cacheCooldownS,
        armPrefixIsolation: split.armPrefixIsolation,
        resourceFloor: split.resourceFloor,
        resourceCeiling: split.resourceCeiling,
        reusePreflightLease: true,
      })
    : await runOnRealHost(call, report, io, env, false, archiveWrappedRig, { reusePreflightLease: true });
  if (!unchanged()) return io.err("E_TASKS_CHANGED: " + tasksFile + ", its lock or its sidecar changed while the run read it; the record uses the copy saved when the call started (" + join(out, "gskills-tasks") + ")"), Math.max(exit, 2);
  if (call.calibrate) return io.out("RECORD: none (--calibrate runs no trial)"), exit;
  let settlementExit = 0;
  if (!needsManagedHost) {
    let settlementErrors: SettlementCellError[] = [], settlementTracePath: string | null = null;
    try {
      const settled = finalizeRunVerdictFiles({ out, skill: split.arms.skill, tasksById: verdictTasksById, sidecarTasks: (report.contract?.ext?.sidecar?.tasks ?? {}) as Record<string, Record<string, unknown>>, deliverableArchiveErrors, deliverableArchiveSucceeded, timeoutMs: call.timeoutS * 1000 });
      settlementErrors = settled.errors;
      settlementTracePath = settled.tracePath;
    } catch (err) {
      settlementErrors.push(toSettlementError("run", "run", out, err, "verdict reconciliation threw: "));
      settlementTracePath = writeSettlementDiagnosticLog(out, settlementErrors);
    }
    if (settlementErrors.length > 0) {
      settlementExit = 2;
      reportSettlementBarrierFailure(io, out, settlementErrors, settlementTracePath);
      const runFile = join(out, "run.json");
      if (existsSync(runFile)) {
        try {
          const runDoc = JSON.parse(readFileSync(runFile, "utf8"));
          if (runDoc && typeof runDoc === "object") {
            const ended = runDoc.ended && typeof runDoc.ended === "object" ? runDoc.ended : {};
            const reasons = Array.isArray(ended.reasons) ? [...ended.reasons] : [];
            if (!reasons.includes("E_VERIFIER")) reasons.push("E_VERIFIER");
            runDoc.ended = { ...ended, exit_code: Math.max(Number(ended.exit_code ?? 0), 2), reasons };
            replaceFile(runFile, JSON.stringify(runDoc, null, 2) + "\n");
          }
        } catch (patchErr) { io.err("WARN E_VERIFIER failed to patch run.json: " + String((patchErr as Error)?.message ?? patchErr)); }
      }
    }
  }
  const record = await writeRecord(out, env);
  for (const f of record.findings) io.err(f);
  if (record.exit) quiet.stop ??= record.classification[0] ?? null;
  io.out("RECORD: " + join(out, "record.json") + " " + (record.classification.join(", ") || "no method findings"));
  return Math.max(exit, settlementExit, record.exit);
}

async function doctor(argv: string[], env: Env): Promise<number> {
  const problems = pinProblems(runnerDir(env));
  if (problems.length) {
    io.err("fail runner pin: " + problems.join("; ") + " (fix: gskills-eval fetch)");
    return 1;
  }
  const { doctorCommand } = await load("src/skill-eval/cli/doctor.ts", env);
  let exit = await doctorCommand(argv, io, env);
  io.out("ok runner pin: " + PIN.commit + " at " + runnerDir(env));
  const { loadPolicy } = await load("src/skill-eval/cli/policy.ts", env);
  const policy = loadPolicy(join(HERE, "policy.json"));
  if ("problem" in policy) (io.err("fail policy: " + policy.problem), (exit = 1));
  else io.out("ok policy: " + policy.path + " " + policy.sha256.slice(0, 12) + " (" + Object.keys(policy.policy.models).length + " models)");
  try {
    const { checkImagePin, stateRoot } = await load("src/trial/image.ts", env);
    const pin = checkImagePin({ state: stateRoot(env), docker: dockerBin(env) });
    if (!pin.ok) throw new Error(pin.code + ": " + pin.message);
    const state = join(baseDir(env), "state");
    mkdirSync(state, { recursive: true });
    io.out("ok host image: " + hostImage({ trialImage: pin.pin.tag, state, docker: dockerBin(env) }) + " (the runner's trial image plus Node.js)");
  } catch (error) {
    io.err("fail host image: " + (error as Error).message);
    exit = 1;
  }
  io.out("ok gskills requires GBrain " + GSKILLS_REQUIRES());
  return exit;
}

/**
 * Arms are about 0.6 GB of home and 0.7 GB of image each, and the runner wants 20 GB free before a real call. Clean deletes
 * only what this state folder built: the images of the arms it drops (by the tag build() derives from this folder and
 * the arm's key, and the one its arm.json names) with any calibration copies a stopped run left, then those arms' homes.
 * A home is deleted only after Docker removed its images, so a failed removal can be retried; another state folder's
 * arms on the same Docker daemon are never touched.
 */
export function clean(all: boolean, env: Env, bin = "docker"): number {
  const state = join(baseDir(env), "state");
  const last = join(state, "last-call.json");
  const keep = new Set<string>(all || !existsSync(last) ? [] : Object.values(JSON.parse(readFileSync(last, "utf8")).builds as Record<string, string>).map((f) => basename(dirname(f))));
  const arms = join(state, "arms");
  const drop = existsSync(arms) ? readdirSync(arms).filter((k) => !keep.has(k)) : [];
  const docker = (args: string[]) => Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe" });
  const owned = new Set(drop.flatMap((k) => {
    const record = join(arms, k, "arm.json");
    return [armImage(state, k), ...(existsSync(record) ? [JSON.parse(readFileSync(record, "utf8")).image as string] : [])];
  }));
  const listed = docker(["images", "--format", "{{.Repository}}:{{.Tag}}", "gskills-eval-arm"]);
  if (listed.exitCode !== 0) return io.err("fail: could not list arm images: " + listed.stderr.toString().trim()), 1;
  const gone = listed.stdout.toString().trim().split("\n").filter(Boolean).filter((i) => [...owned].some((o) => i === o || i.startsWith(o + "-cal-")));
  if (gone.length) {
    const r = docker(["rmi", "-f", ...gone]);
    if (r.exitCode !== 0) return io.err("fail: could not delete arm images (" + gone.join(", ") + "): " + r.stderr.toString().trim() + "; their arm homes are kept, so clean can try again"), 1;
  }
  if (drop.length) {
    const image = docker(["images", "--format", "{{.Repository}}:{{.Tag}}", "gskills-eval-host"]).stdout.toString().trim().split("\n")[0];
    if (!image) return io.err("fail: no gskills-eval-host image to delete arm homes with (they belong to the container user); run gskills-eval doctor"), 1;
    const r = docker(["run", "--rm", "--user", "0", "--entrypoint", "rm", "-v", arms + ":/arms", image, "-rf", ...drop.map((k) => "/arms/" + k)]);
    if (r.exitCode !== 0) return io.err("fail: could not delete arm homes: " + r.stderr.toString().trim()), 1;
  }
  io.out("cleaned " + drop.length + " arm homes and " + gone.length + " arm images" + (keep.size ? "; kept the last call's " + keep.size : ""));
  return 0;
}

function usage(message: string): number {
  io.err("E_USAGE gskills-eval: " + message + "\n" + USAGE);
  return 2;
}

/**
 * Builds delete and rewrite arm homes, and clean deletes every arm the last call did not name, so one call at a time holds
 * the state folder.
 */
export function lockState(env: Env, beforeTakeover: () => void = () => {}): () => void {
  const state = join(baseDir(env), "state");
  mkdirSync(state, { recursive: true });
  return lockFile(join(state, "lock"), beforeTakeover);
}

/**
 * Holds a lock file for one process at a time. The lock file is created whole and at once (a hard link to a file that already holds this process's
 * pid and a random token), so no reader ever sees it half written. Only the process that creates lock.takeover (exclusively)
 * may remove a dead holder's lock, and it does so only after reading that lock again while it holds the marker, so no
 * process ever removes a lock another one holds. A marker left by a process that died stops the next call until it is
 * deleted by hand. Release removes the lock only while it still holds this process's token.
 */
function lockFile(file: string, beforeTakeover: () => void = () => {}): () => void {
  const marker = file + ".takeover";
  const mine = process.pid + " " + randomBytes(8).toString("hex");
  const claim = (target = file) => {
    const tmp = target + "." + randomBytes(6).toString("hex");
    writeFileSync(tmp, mine);
    try {
      linkSync(tmp, target);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") return false;
      throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
  };
  const holder = () => (existsSync(file) ? readFileSync(file, "utf8") : null);
  const alive = (text: string) => {
    const pid = Number(text.split(" ")[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as { code?: string }).code === "EPERM";
    }
  };
  const release = () => {
    if (holder() === mine) rmSync(file, { force: true });
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (claim()) return release;
    const seen = holder();
    if (seen === null) continue;
    if (alive(seen)) throw new Error("E_BUSY: gskills-eval process " + seen.split(" ")[0] + " holds " + file + "; wait for it to finish");
    beforeTakeover();
    if (!claim(marker)) {
      let other: string;
      try {
        other = readFileSync(marker, "utf8");
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") continue;
        throw error;
      }
      if (!other || alive(other)) throw new Error("E_BUSY: gskills-eval process " + (other.split(" ")[0] || "(starting)") + " is taking over " + file + "; wait for it to finish");
      throw new Error("E_STALE_TAKEOVER: a gskills-eval process died while taking over " + file + "; once no gskills-eval process runs, delete " + marker + " and run the command again");
    }
    try {
      if (holder() !== seen) continue;
      rmSync(file, { force: true });
    } finally {
      rmSync(marker, { force: true });
    }
  }
  throw new Error("E_BUSY: " + file + " kept changing hands; try again");
}

function offlineInit(argv: string[]): number {
  let skill: string | null = null;
  let root: string | undefined;
  let tier: 1 | 2 | undefined;
  let flagship = false;
  let force = false;
  let json = false;
  let replyOnlyFlag = false;
  let workspaceFlag = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--skill") skill = argv[++i] ?? null;
    else if (a.startsWith("--skill=")) skill = a.slice("--skill=".length);
    else if (a === "--root") root = argv[++i];
    else if (a.startsWith("--root=")) root = a.slice("--root=".length);
    else if (a === "--tier" || a.startsWith("--tier=")) {
      const v = a.includes("=") ? a.slice("--tier=".length) : argv[++i];
      if (v !== "1" && v !== "2") return usage("init --tier must be 1 or 2");
      tier = Number(v) as 1 | 2;
    } else if (a === "--reply-only") replyOnlyFlag = true;
    else if (a === "--workspace") workspaceFlag = true;
    else if (a === "--flagship") flagship = true;
    else if (a === "--force") force = true;
    else if (a === "--json") json = true;
    else if (a === "--help" || a === "-h") return io.out(USAGE), 0;
    else if (a.startsWith("-")) return usage("unknown init option " + a);
    else if (!skill) skill = a;
    else return usage("unexpected init argument " + a);
  }
  if (replyOnlyFlag && workspaceFlag) return usage("pass either --reply-only or --workspace, not both");
  if (!skill) return usage("init needs <skill> or --skill <name> (for example: gskills-eval init --skill qr-code)");
  const answerSource: AnswerSource = workspaceFlag ? "workspace_and_reply" : "reply_only";
  const res = initSkillEvals(skill, { root, tier, flagship, force, answerSource });
  if (json) console.log(JSON.stringify(res, null, 2));
  if (!res.ok) {
    if (!json) io.err(res.code + " " + res.message + "\n" + res.code + " fix: " + res.fix);
    return res.exitCode;
  }
  if (!json) {
    io.out("ok initialized co-located evals for " + res.skill + " (tier " + res.manifest.tier + ", set " + res.manifest.set + "):");
    for (const f of res.files) io.out("  " + f);
    io.out("next: ./runner/bin/gskills-eval check --skill " + res.skill);
  }
  return 0;
}

async function offlineCheck(argv: string[], env: Env): Promise<number> {
  let skill: string | null = null;
  let all = false;
  let selftest = false;
  let root: string | undefined;
  let timeoutMs: number | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--skill") skill = argv[++i] ?? null;
    else if (a.startsWith("--skill=")) skill = a.slice("--skill=".length);
    else if (a === "--all") all = true;
    else if (a === "--selftest") selftest = true;
    else if (a === "--root") root = argv[++i];
    else if (a.startsWith("--root=")) root = a.slice("--root=".length);
    else if (a === "--timeout-ms" || a.startsWith("--timeout-ms=")) {
      const raw = a.includes("=") ? a.slice("--timeout-ms=".length) : argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) return usage("check --timeout-ms must be a positive integer");
      timeoutMs = n;
    } else if (a === "--json") json = true;
    else if (a === "--help" || a === "-h") return io.out(USAGE), 0;
    else if (a.startsWith("-")) return usage("unknown check option " + a);
    else if (!skill) skill = a;
    else return usage("unexpected check argument " + a);
  }
  const targets = all ? listSkillsWithCoLocatedEvals(root) : skill ? [skill] : [];
  if (!targets.length && selftest) {
    const report = await runFrontierSelftest(env);
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      for (const c of report.checks) {
        (c.ok ? io.out : io.err)((c.ok ? "ok " : "fail ") + "selftest " + c.id + ": " + c.detail);
      }
      io.out("SELFTEST: " + (report.ok ? "pass" : "fail") + " (" + report.checks.filter((c) => c.ok).length + "/" + report.checks.length + " checks, $0 API cost)");
    }
    return report.ok ? 0 : 1;
  }
  if (!targets.length) {
    if (all) {
      if (json) console.log(JSON.stringify({ ok: true, checked: 0, results: [] }, null, 2));
      else io.out("ok check --all: 0 skills currently have co-located evals/manifest.json");
      return 0;
    }
    return usage("check needs <skill>, --skill <name>, --all, or --selftest (for example: gskills-eval check --skill qr-code)");
  }
  const results: CheckEvalResult[] = [];
  let maxExit = 0;
  for (const slug of targets) {
    const res = await checkSkillEvals(slug, { root, timeoutMs, parentEnv: env });
    results.push(res);
    if (res.exitCode > maxExit) maxExit = res.exitCode;
  }
  const frontierReport = selftest ? await runFrontierSelftest(env) : null;
  if (frontierReport && !frontierReport.ok && maxExit === 0) maxExit = 1;
  if (json) {
    const baseOut = targets.length === 1 && !all ? results[0] : { ok: maxExit === 0, checked: results.length, results };
    console.log(JSON.stringify(frontierReport ? { ...baseOut, frontier_selftest: frontierReport } : baseOut, null, 2));
    return maxExit;
  }
  for (const r of results) {
    for (const p of r.passed) io.out("ok " + r.skill + " " + p);
    for (const f of r.findings) io.err(f.code + " " + r.skill + " (" + f.stage + "): " + f.message + (f.fix ? "\n" + f.code + " fix: " + f.fix : ""));
    if (r.ok) io.out("CHECK: pass " + r.skill + " (" + r.passed.length + " checks, 0 API calls)");
  }
  if (frontierReport) {
    for (const c of frontierReport.checks) {
      (c.ok ? io.out : io.err)((c.ok ? "ok " : "fail ") + "selftest " + c.id + ": " + c.detail);
    }
    io.out("SELFTEST: " + (frontierReport.ok ? "pass" : "fail") + " (" + frontierReport.checks.filter((c) => c.ok).length + "/" + frontierReport.checks.length + " checks, $0 API cost)");
  }
  return maxExit;
}

async function offlineRegrade(argv: string[], env: Env): Promise<number> {
  let runDir: string | null = null;
  let precheckPath: string | null = null;
  let tasksPath: string | null = null;
  let timeoutMs: number | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--precheck") precheckPath = argv[++i] ?? null;
    else if (a.startsWith("--precheck=")) precheckPath = a.slice("--precheck=".length);
    else if (a === "--tasks") tasksPath = argv[++i] ?? null;
    else if (a.startsWith("--tasks=")) tasksPath = a.slice("--tasks=".length);
    else if (a === "--timeout-ms" || a.startsWith("--timeout-ms=")) {
      const raw = a.includes("=") ? a.slice("--timeout-ms=".length) : argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) return usage("regrade --timeout-ms must be a positive integer");
      timeoutMs = n;
    } else if (a === "--json") json = true;
    else if (a === "--help" || a === "-h") return io.out(USAGE), 0;
    else if (a.startsWith("-")) return usage("unknown regrade option " + a);
    else if (!runDir) runDir = a;
    else return usage("unexpected regrade argument " + a);
  }
  if (!runDir) return usage("regrade needs <run-dir> (for example: gskills-eval regrade ./out)");
  try {
    const summary = await regradeRunDir(resolve(runDir), { precheckPath, tasksPath, timeoutMs, parentEnv: env });
    if (json) console.log(JSON.stringify(summary, null, 2));
    else {
      const passPct = summary.summary.model_pass_rate === null ? "n/a" : Math.round(summary.summary.model_pass_rate * 1000) / 10 + "%";
      io.out(
        "REGRADE: " +
          summary.trials_regraded +
          " trial(s) regraded offline at $0 LLM cost (" +
          summary.summary.scored_trials +
          " scored, model_pass_rate=" +
          passPct +
          ", infra_errors=" +
          summary.summary.infra_error_count +
          ", regressive_flips=" +
          summary.summary.efficiency.total_regressive_flips +
          ") -> " +
          join(summary.run_dir, "regrade-summary.json"),
      );
    }
    return 0;
  } catch (err) {
    const raw = String((err as Error)?.message ?? err);
    if (json) {
      const parsed = formatJsonCliError(raw, "E_REGRADE_INPUT");
      console.log(JSON.stringify({ ok: false, ...parsed }, null, 2));
    } else {
      io.err(raw);
    }
    return 2;
  }
}

function formatJsonCliError(raw: string, fallbackCode: string): { code: string; message: string; fix: string } {
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? raw;
  const code = codeOf(first) ?? fallbackCode;
  const fixLine = lines.find((l) => /^[A-Z][A-Z0-9_]*\s+fix:\s*/.test(l) || /^fix:\s*/i.test(l));
  const fix = fixLine
    ? fixLine.replace(/^(?:[A-Z][A-Z0-9_]*\s+)?fix:\s*/i, "").trim()
    : code === "E_EVAL_TASK_INVALID" || code === "E_EVAL_MANIFEST_INVALID"
      ? "Fix the invalid task or manifest schema field and re-run ./runner/bin/gskills-eval check --skill <slug>."
      : code === "E_VERIFIER"
        ? "Inspect trial.json, grading.json, and diagnostics/ under the run directory, then re-run offline regrade."
        : "Check the run directory, tasks.json, and archived evidence, then retry the command.";
  return { code, message: first, fix };
}

function offlineAuditTranscripts(argv: string[]): number {
  let runDir: string | null = null;
  let limit = 10;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--limit" || a.startsWith("--limit=")) {
      const raw = a.includes("=") ? a.slice("--limit=".length) : argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) return usage("audit-transcripts --limit must be a positive integer");
      limit = n;
    } else if (a === "--json") json = true;
    else if (a === "--help" || a === "-h") return io.out(USAGE), 0;
    else if (a.startsWith("-")) return usage("unknown audit-transcripts option " + a);
    else if (!runDir) runDir = a;
    else return usage("unexpected audit-transcripts argument " + a);
  }
  if (!runDir) return usage("audit-transcripts needs <run-dir> [--limit 10]");
  try {
    const report = auditRunTranscripts(resolve(runDir), { limit });
    if (json) console.log(JSON.stringify(report, null, 2));
    else io.out(formatTranscriptAuditReport(report));
    return 0;
  } catch (err) {
    const raw = String((err as Error)?.message ?? err);
    if (json) {
      const parsed = formatJsonCliError(raw, "E_AUDIT_INPUT");
      console.log(JSON.stringify({ ok: false, ...parsed }, null, 2));
    } else {
      io.err(raw);
    }
    return 2;
  }
}

function offlineCheckKeys(argv: string[], env: Env): number {
  let modelsRaw: string | undefined;
  let tier: "1" | "2" | "all" | null = null;
  let judge: string | null = null;
  let noJudge = false;
  let policyPath: string | null = null;
  let includeUsersim = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--model" || a === "--models") modelsRaw = argv[++i];
    else if (a.startsWith("--model=")) modelsRaw = a.slice("--model=".length);
    else if (a.startsWith("--models=")) modelsRaw = a.slice("--models=".length);
    else if (a === "--tier" || a.startsWith("--tier=")) {
      const v = a.includes("=") ? a.slice("--tier=".length) : argv[++i];
      if (v !== "1" && v !== "2" && v !== "all") return usage("check-keys --tier must be 1, 2, or all");
      tier = v;
    } else if (a === "--judge-model") judge = argv[++i] ?? null;
    else if (a.startsWith("--judge-model=")) judge = a.slice("--judge-model=".length);
    else if (a === "--no-judge") noJudge = true;
    else if (a === "--policy") policyPath = argv[++i] ?? null;
    else if (a.startsWith("--policy=")) policyPath = a.slice("--policy=".length);
    else if (a === "--usersim") includeUsersim = true;
    else if (a === "--json") json = true;
    else if (a === "--help" || a === "-h") return io.out(USAGE), 0;
    else return usage("unknown check-keys option " + a);
  }
  if (noJudge && judge !== null) return usage("check-keys accepts either --judge-model or --no-judge, not both");
  const loadedPolicy = loadPolicyForFlags(policyPath ? ["--policy", policyPath] : []);
  if (!loadedPolicy.ok) {
    if (json) console.log(JSON.stringify(loadedPolicy, null, 2));
    else io.err(loadedPolicy.code + " " + loadedPolicy.message + "\n" + loadedPolicy.code + " fix: " + loadedPolicy.fix);
    return 2;
  }
  const activePolicy = loadedPolicy.policy;
  const resolved = resolveSubjectModels({ models: modelsRaw, tier: tier ?? (modelsRaw ? null : "1") }, activePolicy);
  if (!resolved.ok) {
    if (json) console.log(JSON.stringify(resolved, null, 2));
    else io.err(resolved.code + " " + resolved.message + "\n" + resolved.code + " fix: " + resolved.fix);
    return 2;
  }
  const effectiveJudge = noJudge ? null : (judge ?? defaultProductionJudgeFor(resolved.models, activePolicy));
  if (!noJudge && !effectiveJudge) {
    const err = {
      ok: false,
      code: "E_JUDGE_POLICY",
      message: "no active non-Google cross-family judge can score subject(s): " + resolved.models.join(", "),
      fix: "Split subjects by provider family, enable an eligible judge in --policy, or pass --no-judge for judge-free runs.",
    };
    if (json) console.log(JSON.stringify(err, null, 2));
    else io.err(err.code + " " + err.message + "\n" + err.code + " fix: " + err.fix);
    return 2;
  }
  let canonicalJudge = effectiveJudge;
  if (effectiveJudge) {
    const j = validateJudgeAssignment(resolved.models, effectiveJudge, activePolicy);
    if (!j.ok) {
      if (json) console.log(JSON.stringify(j, null, 2));
      else io.err(j.code + " " + j.message + "\n" + j.code + " fix: " + j.fix);
      return 2;
    }
    canonicalJudge = j.judge;
  }
  const check = checkRequiredEvalKeys(resolved.models, env, { judgeModel: canonicalJudge, includeUsersim, policy: activePolicy });
  if (json) console.log(JSON.stringify({ ...check, models: resolved.models, judge: canonicalJudge }, null, 2));
  if (!check.ok) {
    if (!json) io.err(check.code + " " + check.message + "\n" + check.code + " fix: " + check.fix);
    return 2;
  }
  if (!json) io.out("ok keys present for " + resolved.models.join(", ") + " (required: " + check.required.join(", ") + ")");
  return 0;
}

function offlineCache(argv: string[], env: Env): number {
  const [sub, ...rest] = argv;
  if (sub !== "purge") return usage("cache supports: gskills-eval cache purge [--cache-dir <dir>] [--json]");
  let cacheDir: string | undefined;
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--cache-dir") {
      const v = rest[++i];
      if (!v || !v.trim() || v.startsWith("-")) return usage("cache purge --cache-dir needs a non-empty directory path");
      cacheDir = v.trim();
    } else if (a.startsWith("--cache-dir=")) {
      const v = a.slice("--cache-dir=".length).trim();
      if (!v) return usage("cache purge --cache-dir needs a non-empty directory path");
      cacheDir = v;
    } else if (a === "--json") json = true;
    else return usage("unknown cache purge option " + a);
  }
  const dir = cacheDir ? resolve(cacheDir) : controlCacheDir(env);
  try {
    const res = purgeControlCache(dir);
    if (json) console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    else io.out("ok purged " + res.purged_files + " control-cache file(s) under " + res.cache_dir);
    return 0;
  } catch (err) {
    const message = String((err as Error)?.message ?? err);
    if (json) console.log(JSON.stringify({ ok: false, code: "E_CONTROL_CACHE_UNSAFE", message }, null, 2));
    else io.err(message);
    return 2;
  }
}

export async function main(argv: string[], env: Env = process.env): Promise<number> {
  const [command, ...rest] = argv;
  let release = () => {};
  try {
    if (!command || command === "--help" || command === "-h") return io.out(USAGE), 0;
    if (command === "utility") return await (await import("./utility.ts")).utility(rest);
    if (command === "init") return offlineInit(rest);
    if (command === "check") return await offlineCheck(rest, env);
    if (command === "regrade") return await offlineRegrade(rest, env);
    if (command === "audit-transcripts") return offlineAuditTranscripts(rest);
    if (command === "check-keys") return offlineCheckKeys(rest, env);
    if (command === "cache") return offlineCache(rest, env);
    if (["fetch", "build", "clean", "custody-clean"].includes(command ?? "")) release = lockState(env);
    if (command === "fetch") {
      const problems = fetchRunner(runnerDir(env), (l) => io.err(l));
      if (problems.length) return io.err("fail: " + problems.join("; ")), 1;
      return io.out("ok runner " + PIN.commit + " at " + runnerDir(env)), 0;
    }
    if (command === "doctor") return await doctor(rest, env);
    if (command === "build") {
      const split = splitArgs(rest);
      if (typeof split === "string") return usage(split);
      return await plainCall(env, async () => {
        const builds = await buildArms(split.arms, env);
        for (const [name, b] of Object.entries(builds)) io.out(name + " (" + b.loadout.arm + ") " + b.image + " GBrain " + b.gbrain_version + ": " + (b.copies.map((c) => "~/" + c.dir).join(", ") || "no copy of " + split.arms.skill));
        const reach = await reachProblems(builds, runnerNames(split.arms.arms), split.arms, env);
        return reach.length ? (printStops(reach), 3) : 0;
      });
    }
    if (command === "clean") return await plainCall(env, () => clean(rest.includes("--all"), env, dockerBin(env)));
    if (command === "custody-clean") return custodyClean(rest[0], env);
    if (command === "preflight") return await skillEval(rest, env, "preflight");
    if (command === "skill-eval") return await skillEval(rest, env, "run");
    if (command === "record") {
      if (!rest[0] || !existsSync(rest[0])) return usage("record needs a run's out directory");
      const r = await writeRecord(resolve(rest[0]), env);
      for (const f of r.findings) io.err(f);
      io.out("RECORD: " + join(resolve(rest[0]), "record.json") + " " + (r.classification.join(", ") || "no method findings"));
      return r.exit;
    }
    return usage("unknown command " + command);
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    io.err((/^[A-Z][A-Z0-9_]+:/.test(message) ? "" : "E_INTERNAL: ") + message);
    return 2;
  } finally {
    quiet.on = false;
    release();
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
