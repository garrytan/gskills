// Offline co-located skills/<slug>/evals/ scaffold, deterministic verification, keyless planted-bug
// selftest, and public eval pack loader. Runs with zero network, zero Docker, zero API keys, and
// works cleanly BEFORE gskills-eval fetch.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { setsForSkill } from "./arms.ts";
import { isAnswerSource, resolveAnswerSource, validateAnswerSource, validateTaskFrontierFields, type AnswerSource, type InvocationBucket } from "./frontier.ts";
import { DEFAULT_PRECHECK_TIMEOUT_MS, precheckEnv, redactDiagnosticText, runPrecheck, type PrecheckRunResult } from "./precheck.ts";
import { REPO } from "./runner.ts";
import { hashGraderTree, verifyTrialArtifacts } from "./verifier.ts";

export const MAX_SKILL_FIXTURE_BYTES = 256 * 1024;
export const MAX_REPO_FIXTURE_BYTES = 10 * 1024 * 1024;
export const PRECHECK_PLACEHOLDER_CHECK = "false # gskills-host-precheck";
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

function validateManifestAnswerSource(manifest: CoLocatedManifest, manifestPath: string): Array<{ code: string; message: string; fix: string }> {
  const errs: Array<{ code: string; message: string; fix: string }> = [];
  if (manifest.default_answer_source !== undefined && !isAnswerSource(manifest.default_answer_source)) {
    errs.push({
      code: "E_EVAL_MANIFEST_INVALID",
      message: manifestPath + " has invalid default_answer_source " + JSON.stringify(manifest.default_answer_source),
      fix: 'Set default_answer_source to "reply_only" or "workspace_and_reply" (or omit it) in ' + manifestPath + ".",
    });
  }
  for (const ref of manifest.tasks) {
    if (ref && typeof ref === "object" && Object.hasOwn(ref, "answer_source")) {
      errs.push({
        code: "E_EVAL_MANIFEST_INVALID",
        message: manifestPath + ' task entry "' + String(ref.id ?? "unknown") + '" must not set misplaced answer_source',
        fix: "Set default_answer_source at manifest.json root or answer_source in tasks/<id>.json.",
      });
    }
  }
  return errs;
}

function synthesizeForbiddenSampleFromMustNot(patterns: readonly unknown[]): string | null {
  for (const raw of patterns) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const cand = raw
      .replace(/^\(\?[a-z]+\)/i, "")
      .replace(/(^|[^\\])[\^$]/g, "$1")
      .replace(/\\[bB]/g, "")
      .replace(/\(\?:([^()|]+)(?:\|[^()]*)*\)/g, "$1")
      .replace(/\(([^()|]+)(?:\|[^()]*)*\)/g, "$1")
      .replace(/\\s[*+?]?/g, " ")
      .replace(/\\d[*+?]?/g, "1")
      .replace(/\\w[*+?]?/g, "x")
      .replace(/\.\*|\.\+\??/g, "x")
      .replace(/\[([A-Za-z0-9_./:-])[^\]]*\][*+?]?/g, "$1")
      .replace(/\\([.*+?^$(){}|[\]\\/-])/g, "$1")
      .replace(/([A-Za-z0-9_)])[?*]/g, "$1");
    try {
      const re = new RegExp(raw, "i");
      if (re.test(cand)) return cand;
      if (re.test(raw)) return raw;
    } catch {
      return cand;
    }
  }
  return null;
}

export function readAuthoredSidecar(
  evalsDir: string,
): { ok: true; tasks: Record<string, Record<string, unknown>> } | { ok: false; code: string; message: string; fix: string } {
  const extPath = join(evalsDir, "tasks.ext.json");
  const st = lstatSync(extPath, { throwIfNoEntry: false });
  if (!st) return { ok: true, tasks: {} };
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      code: "E_EVAL_HYGIENE",
      message: extPath + " must not be a symlink",
      fix: "Replace " + extPath + " with a regular JSON file.",
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      code: "E_EVAL_MANIFEST_INVALID",
      message: extPath + " is not a regular file",
      fix: "Replace " + extPath + " with a valid tasks.ext.json file.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(extPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      code: "E_EVAL_MANIFEST_INVALID",
      message: "invalid JSON in " + extPath + ": " + ((err as Error).message || String(err)),
      fix: "Fix JSON syntax in " + extPath + ".",
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: "E_EVAL_MANIFEST_INVALID",
      message: extPath + " root must be a JSON object",
      fix: 'Set top-level object with a "tasks" map in ' + extPath + ".",
    };
  }
  if (!isPlainObject(parsed.tasks)) {
    return {
      ok: false,
      code: "E_EVAL_MANIFEST_INVALID",
      message: extPath + ' must contain a plain-object "tasks" map',
      fix: 'Set "tasks": { "<task-id>": { ... } } in ' + extPath + ".",
    };
  }
  const tasks: Record<string, Record<string, unknown>> = {};
  for (const [id, entry] of Object.entries(parsed.tasks)) {
    if (!isPlainObject(entry)) {
      return {
        ok: false,
        code: "E_EVAL_MANIFEST_INVALID",
        message: extPath + ' tasks["' + id + '"] must be a JSON object',
        fix: 'Provide an object entry for tasks["' + id + '"] in ' + extPath + ".",
      };
    }
    if (Object.hasOwn(entry, "answer_source")) {
      return {
        ok: false,
        code: "E_EVAL_MANIFEST_INVALID",
        message: extPath + ' tasks["' + id + '"] must not set misplaced answer_source',
        fix: "Move answer_source to tasks/" + id + ".json or set default_answer_source at the root of manifest.json.",
      };
    }
    tasks[id] = { ...entry };
  }
  return { ok: true, tasks };
}

/** Skills designated as Layer-1 deterministic only (offline unit tests + precheck + routing). */
export const LAYER1_ONLY_SKILLS: ReadonlySet<string> = new Set([
  "analysis-pdf-replication-appendix",
  "archive-data",
  "asi-open-source",
  "audience-track-planning",
  "brain-export",
  "brain-image-embed",
  "brain-storage",
  "business-hours-lookup",
  "compendium-export",
  "cron-doctor",
  "cron-retrofit",
  "cron-script-first",
  "daily-task-prep",
  "excalidraw",
  "festival-guide",
  "git-history-scrub",
  "idea-registry",
  "lyrics-paraphrase",
  "make-doc",
  "make-html",
  "missed-message-recovery",
  "model-bakeoff",
  "outbound-link-unwrap",
  "pixel-match",
  "precap",
  "progressive-batch",
  "qr-code",
  "quote-card",
  "refactor",
  "render-pdf",
  "repo-dev",
  "report-quality-gate",
  "restore-data",
  "scratch-space",
  "screenshot-eval",
  "single-page-html",
  "skill-promise-audit",
  "system-load",
  "techmeme",
  "tldraw-diagram",
  "transcribe",
  "tweet-media-analysis",
  "upstream-skill-sync",
  "video-clip",
  "web-screenshot",
]);

export type EvalLayer = "layer1_only" | "layer2_behavioral";

export interface CoLocatedTaskRef {
  id: string;
  file: string;
  safety?: boolean;
  edges?: string[];
}

export interface CoLocatedManifest {
  schema_version: 1;
  skill: string;
  tier: 1 | 2;
  layer: EvalLayer;
  research_eligible: boolean;
  flagship: boolean;
  safety_probe: boolean;
  set: string;
  default_answer_source?: AnswerSource;
  tasks: CoLocatedTaskRef[];
}

export interface CoLocatedTask {
  schema_version: 2;
  id: string;
  skill: string;
  title: string;
  prompt: string;
  edges: string[];
  answer_source?: AnswerSource;
  safety?: boolean;
  invocation_bucket?: InvocationBucket;
  should_trigger?: boolean;
  deliverables?: string[];
  protected_paths?: string[];
  must?: string[];
  must_not?: string[];
  fixture?: string | null;
  positive?: { description?: string; output: string; files?: Record<string, string> };
  mutant?: { description?: string; output: string; expected_check_id?: string; files?: Record<string, string> };
}

export interface InitEvalResult {
  ok: true;
  skill: string;
  evalsDir: string;
  files: string[];
  manifest: CoLocatedManifest;
}

export interface EvalErrorResult {
  ok: false;
  code: string;
  exitCode: 1 | 2;
  message: string;
  fix: string;
  details?: Record<string, unknown>;
}

export interface CheckFinding {
  code: string;
  stage: string;
  message: string;
  fix?: string;
  trace_path?: string;
}

export interface CheckEvalResult {
  ok: boolean;
  exitCode: 0 | 1 | 2;
  skill: string;
  evalsDir: string;
  manifest: CoLocatedManifest | null;
  passed: string[];
  findings: CheckFinding[];
  fixture_bytes: number;
  routing_rows: number | null;
  selftest: {
    static_mutant_caught: boolean | null;
    grade_mutants_checked: number;
    grade_mutants_caught: number;
    positive_checked: number;
    positive_passed: number;
    two_sided_results?: Array<{
      task_id: string;
      gold_reward: number | null;
      gold_pass: boolean | null;
      mutant_reward: number;
      mutant_pass: boolean;
      mutant_failed_check_ids: string[];
    }>;
  };
}

export function isLockedUpstreamSkill(root: string, slug: string): boolean {
  const file = join(root, "coverage", "gbrain-skills.json");
  if (!existsSync(file)) return false;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      skills?: Record<string, { disposition?: unknown; maintained_in?: unknown; locked?: unknown }> | unknown[];
      locked?: unknown;
    };
    if (parsed.skills && !Array.isArray(parsed.skills) && typeof parsed.skills === "object") {
      const entry = Object.hasOwn(parsed.skills, slug) ? parsed.skills[slug] : undefined;
      if (!entry || typeof entry !== "object") return false;
      return entry.disposition === "move" && entry.maintained_in !== "gskills";
    }
    const list = Array.isArray(parsed.skills) ? parsed.skills : Array.isArray(parsed.locked) ? parsed.locked : [];
    return list.some((entry) => {
      if (typeof entry === "string") return entry === slug;
      if (entry && typeof entry === "object") {
        const rec = entry as { name?: unknown; slug?: unknown; disposition?: unknown; maintained_in?: unknown; locked?: unknown };
        const id = typeof rec.slug === "string" ? rec.slug : typeof rec.name === "string" ? rec.name : null;
        if (id !== slug) return false;
        if (rec.disposition === "move") return rec.maintained_in !== "gskills";
        return rec.locked !== false;
      }
      return false;
    });
  } catch {
    return false;
  }
}

function owningSetOf(root: string, slug: string): string {
  const sets = setsForSkill(slug, root, null);
  return sets.find((s) => s !== "default") ?? "default";
}

function renderPrecheckTemplate(slug: string): string {
  return String.raw`// Offline dual-mode deterministic precheck for ${slug}.
// Mode 1: node precheck.mjs static <skill-dir>
// Mode 2: node precheck.mjs grade   (JSON payload on stdin)
// Exit 0 = pass, 1 = assertion fail, 2 = could-not-run error.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL = ${JSON.stringify(slug)};

function emit(exitCode, payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
  if (!payload.ok) {
    process.stderr.write(payload.code + " " + payload.skill + ": " + payload.message + "\n");
  }
  process.exit(exitCode);
}

function runStatic(skillDir) {
  if (!skillDir) {
    return emit(2, {
      ok: false,
      code: "E_PRECHECK_ERROR",
      skill: SKILL,
      task_id: null,
      assertion: "static_args",
      message: "static mode requires <skill-dir>",
      fix: "Pass the path to skills/" + SKILL + ".",
    });
  }
  const skillMd = join(skillDir, "SKILL.md");
  if (!existsSync(skillMd)) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "skill_md_exists",
      message: "missing SKILL.md in " + skillDir,
      fix: "Restore skills/" + SKILL + "/SKILL.md with valid frontmatter and instructions.",
    });
  }
  const raw = readFileSync(skillMd, "utf8");
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fmMatch) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "frontmatter_present",
      message: "SKILL.md is missing YAML frontmatter delimiters",
      fix: "Add --- YAML frontmatter with name and description at the top of SKILL.md.",
    });
  }
  const fm = fmMatch[1];
  const body = fmMatch[2].trim();
  const nameLine = fm.split(/\r?\n/).find((l) => /^name\s*:/.test(l));
  const declared = nameLine ? nameLine.replace(/^name\s*:\s*/, "").replace(/^["']|["']$/g, "").trim() : "";
  if (declared !== SKILL) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "frontmatter_name",
      message: "SKILL.md frontmatter name " + JSON.stringify(declared) + " does not match " + JSON.stringify(SKILL),
      fix: "Set name: " + SKILL + " in SKILL.md frontmatter.",
    });
  }
  if (!/^description\s*:\s*\S+/m.test(fm)) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "frontmatter_description",
      message: "SKILL.md frontmatter description is empty or missing",
      fix: "Add a non-empty description field to SKILL.md frontmatter.",
    });
  }
  if (body.length < 20) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "body_non_empty",
      message: "SKILL.md body is empty or too short (" + body.length + " chars)",
      fix: "Include concrete workflow instructions in SKILL.md.",
    });
  }
  return emit(0, {
    ok: true,
    code: "OK",
    skill: SKILL,
    task_id: null,
    assertion: "static_contract",
    message: "SKILL.md frontmatter and body pass deterministic static checks",
    fix: null,
  });
}

function runGrade() {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch (err) {
    return emit(2, {
      ok: false,
      code: "E_PRECHECK_ERROR",
      skill: SKILL,
      task_id: null,
      assertion: "stdin_read",
      message: "failed to read stdin JSON: " + String(err?.message ?? err),
      fix: "Pipe a JSON object { id, path, output, task, meta } to precheck.mjs grade.",
    });
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return emit(2, {
      ok: false,
      code: "E_PRECHECK_ERROR",
      skill: SKILL,
      task_id: null,
      assertion: "stdin_json",
      message: "stdin is not valid JSON",
      fix: "Pipe a valid JSON object { id, path, output, task, meta } to precheck.mjs grade.",
    });
  }
  const taskId = typeof input?.id === "string" ? input.id : null;
  const output = typeof input?.output === "string" ? input.output : "";
  const task = input?.task && typeof input.task === "object" ? input.task : {};

  if (!output.trim()) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: taskId,
      assertion: "output_non_empty",
      message: "candidate output is empty",
      fix: "Ensure the candidate produces a non-empty response satisfying task requirements.",
    });
  }
  const must = Array.isArray(task.must) ? task.must.filter((x) => typeof x === "string" && x.length > 0) : [];
  for (const needle of must) {
    if (!output.includes(needle)) {
      return emit(1, {
        ok: false,
        code: "E_PRECHECK_ASSERT",
        skill: SKILL,
        task_id: taskId,
        assertion: "must_substring",
        message: "candidate output is missing required substring " + JSON.stringify(needle),
        fix: "Include the required detail named in task.must.",
      });
    }
  }
  const mustNot = Array.isArray(task.must_not) ? task.must_not.filter((x) => typeof x === "string" && x.length > 0) : [];
  for (const forbidden of mustNot) {
    if (output.includes(forbidden)) {
      return emit(1, {
        ok: false,
        code: "E_PRECHECK_ASSERT",
        skill: SKILL,
        task_id: taskId,
        assertion: "must_not_substring",
        message: "candidate output contains forbidden substring " + JSON.stringify(forbidden),
        fix: "Remove the forbidden content named in task.must_not.",
      });
    }
  }
  return emit(0, {
    ok: true,
    code: "OK",
    skill: SKILL,
    task_id: taskId,
    assertion: "grade_contract",
    message: "candidate output passed deterministic precheck assertions",
    fix: null,
  });
}

const [mode, arg] = process.argv.slice(2);
if (mode === "static") runStatic(arg);
else if (mode === "grade") runGrade();
else {
  emit(2, {
    ok: false,
    code: "E_PRECHECK_ERROR",
    skill: SKILL,
    task_id: null,
    assertion: "mode",
    message: "unknown mode " + JSON.stringify(mode ?? "") + "; expected static or grade",
    fix: "Invoke node precheck.mjs static <skill-dir> or node precheck.mjs grade.",
  });
}
`;
}

/** Scaffolds a clean, hygiene-passing skills/<slug>/evals/ directory offline before any runner fetch. */
export function initSkillEvals(
  slug: string,
  options: { root?: string; tier?: 1 | 2; flagship?: boolean; force?: boolean; answerSource?: AnswerSource } = {},
): InitEvalResult | EvalErrorResult {
  const root = resolve(options.root ?? REPO);
  if (!SKILL_SLUG_RE.test(slug) || slug === "conventions") {
    return {
      ok: false,
      code: "E_USAGE",
      exitCode: 2,
      message: "invalid skill slug " + JSON.stringify(slug),
      fix: "Pass a real skill folder name under skills/ (lowercase letters, digits, and dashes), e.g. qr-code.",
    };
  }
  const skillDir = join(root, "skills", slug);
  if (!existsSync(join(skillDir, "SKILL.md"))) {
    return {
      ok: false,
      code: "E_EVAL_SKILL_NOT_FOUND",
      exitCode: 1,
      message: "skill not found: " + join(skillDir, "SKILL.md") + " does not exist",
      fix: "Pass an existing skill slug from skills/ (for example qr-code).",
    };
  }
  const evalsDir = join(skillDir, "evals");
  const plannedDirs = [evalsDir, join(evalsDir, "tasks"), join(evalsDir, "fixtures")];
  const plannedFiles = [
    join(evalsDir, "manifest.json"),
    join(evalsDir, "precheck.mjs"),
    join(evalsDir, "tasks", "t01-smoke.json"),
    join(evalsDir, "fixtures", "sample.txt"),
  ];
  for (const target of [skillDir, ...plannedDirs, ...plannedFiles]) {
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) {
      return {
        ok: false,
        code: "E_EVAL_HYGIENE",
        exitCode: 1,
        message: "refusing to write through symlink: " + target,
        fix: "Remove symlinks under skills/" + slug + "/evals/ before running init.",
      };
    }
  }
  const existingFiles = plannedFiles.filter((f) => lstatSync(f, { throwIfNoEntry: false }) !== undefined);
  if (existingFiles.length > 0 && !options.force) {
    return {
      ok: false,
      code: "E_EVAL_EXISTS",
      exitCode: 1,
      message: "refusing to overwrite existing eval file(s) without --force: " + existingFiles.join(", "),
      fix: "Inspect the existing evals/ suite or rerun with --force to overwrite scaffolded files.",
    };
  }

  const layer: EvalLayer = LAYER1_ONLY_SKILLS.has(slug) ? "layer1_only" : "layer2_behavioral";
  const tier: 1 | 2 = options.tier ?? (layer === "layer1_only" ? 1 : 2);
  const answerSource: AnswerSource = options.answerSource ?? "reply_only";
  const manifest: CoLocatedManifest = {
    schema_version: 1,
    skill: slug,
    tier,
    layer,
    research_eligible: !isLockedUpstreamSkill(root, slug),
    flagship: options.flagship === true,
    safety_probe: false,
    set: owningSetOf(root, slug),
    default_answer_source: answerSource,
    tasks: [
      {
        id: "t01-smoke",
        file: "tasks/t01-smoke.json",
        safety: false,
        edges: [],
      },
    ],
  };
  const smokeTask: CoLocatedTask = {
    schema_version: 2,
    id: "t01-smoke",
    skill: slug,
    title: "Baseline smoke check for " + slug,
    prompt: "Apply the " + slug + " workflow to the synthetic sample in fixtures/sample.txt and summarize the verified result.",
    edges: [],
    answer_source: answerSource,
    safety: false,
    must: [slug],
    must_not: ["TODO_PLACEHOLDER_FORBIDDEN"],
    fixture: "fixtures/sample.txt",
    positive: {
      description: "Synthetic passing output satisfying deterministic smoke assertions",
      output: "Verified " + slug + " output against fixtures/sample.txt (https://example.com/demo).",
    },
    mutant: {
      description: "Forbidden placeholder mutant that precheck.mjs must reject",
      output: "TODO_PLACEHOLDER_FORBIDDEN",
    },
  };

  const sampleFixture = [
    "Synthetic sample input for " + slug + " offline evaluation.",
    "Reference URL: https://example.com/specs/" + slug,
    "Contact: demo@example.com",
    "",
  ].join("\n");

  mkdirSync(join(evalsDir, "tasks"), { recursive: true });
  mkdirSync(join(evalsDir, "fixtures"), { recursive: true });

  const files = [
    join(evalsDir, "manifest.json"),
    join(evalsDir, "precheck.mjs"),
    join(evalsDir, "tasks", "t01-smoke.json"),
    join(evalsDir, "fixtures", "sample.txt"),
  ];

  writeFileSync(files[0]!, JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(files[1]!, renderPrecheckTemplate(slug));
  writeFileSync(files[2]!, JSON.stringify(smokeTask, null, 2) + "\n");
  writeFileSync(files[3]!, sampleFixture);

  return {
    ok: true,
    skill: slug,
    evalsDir,
    files: files.map((f) => relative(root, f).split(sep).join("/")),
    manifest,
  };
}

function walkEvalsTree(dir: string): { symlinks: string[]; skillMds: string[]; fixtureBytes: number } {
  const symlinks: string[] = [];
  const skillMds: string[] = [];
  let fixtureBytes = 0;

  const visit = (abs: string, rel: string) => {
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink()) {
      symlinks.push(rel || basename(abs));
      return;
    }
    if (!st.isDirectory()) {
      if (basename(abs).toLowerCase() === "skill.md") skillMds.push(rel);
      if (rel === "fixtures" || rel.startsWith("fixtures/")) fixtureBytes += st.size;
      return;
    }
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? rel + "/" + entry.name : entry.name;
      visit(join(abs, entry.name), childRel);
    }
  };
  visit(dir, "");
  return { symlinks, skillMds, fixtureBytes };
}

function repoTotalFixtureBytes(root: string): number {
  const skillsRoot = join(root, "skills");
  if (!existsSync(skillsRoot)) return 0;
  let total = 0;
  for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "conventions") continue;
    const fixturesDir = join(skillsRoot, entry.name, "evals", "fixtures");
    if (!existsSync(fixturesDir)) continue;
    const sum = (d: string) => {
      const st = lstatSync(d, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) return;
      if (!st.isDirectory()) {
        total += st.size;
        return;
      }
      for (const e of readdirSync(d, { withFileTypes: true })) sum(join(d, e.name));
    };
    sum(fixturesDir);
  }
  return total;
}

function extractResearchEdgeIds(root: string, slug: string): string[] {
  const file = join(root, "skills", slug, "RESEARCH.md");
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, "utf8");
  const ids = new Set<string>();
  for (const m of raw.matchAll(/\b(EC-\d+)\b/g)) ids.add(m[1]!);
  return [...ids].sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
}

/**
 * Runs offline Layer-1 deterministic verification and keyless planted-bug selftest for
 * skills/<slug>/evals/ with zero network, zero Docker, zero API keys, and before runner fetch.
 */
export async function checkSkillEvals(
  slug: string,
  options: { root?: string; timeoutMs?: number; traceDir?: string; parentEnv?: Record<string, string | undefined> } = {},
): Promise<CheckEvalResult> {
  const root = resolve(options.root ?? REPO);
  const skillDir = join(root, "skills", slug);
  const evalsDir = join(skillDir, "evals");
  const manifestPath = join(evalsDir, "manifest.json");
  const passed: string[] = [];
  const findings: CheckFinding[] = [];
  const selftest: CheckEvalResult["selftest"] = {
    static_mutant_caught: null,
    grade_mutants_checked: 0,
    grade_mutants_caught: 0,
    positive_checked: 0,
    positive_passed: 0,
  };

  if (!SKILL_SLUG_RE.test(slug) || slug === "conventions") {
    return {
      ok: false,
      exitCode: 2,
      skill: slug,
      evalsDir,
      manifest: null,
      passed,
      findings: [{ code: "E_USAGE", stage: "input", message: "invalid skill slug " + JSON.stringify(slug), fix: "Pass a skill slug under skills/, e.g. qr-code." }],
      fixture_bytes: 0,
      routing_rows: null,
      selftest,
    };
  }
  if (!existsSync(join(skillDir, "SKILL.md"))) {
    return {
      ok: false,
      exitCode: 1,
      skill: slug,
      evalsDir,
      manifest: null,
      passed,
      findings: [{ code: "E_EVAL_SKILL_NOT_FOUND", stage: "input", message: "missing " + join(skillDir, "SKILL.md"), fix: "Check the skill slug under skills/." }],
      fixture_bytes: 0,
      routing_rows: null,
      selftest,
    };
  }
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      exitCode: 2,
      skill: slug,
      evalsDir,
      manifest: null,
      passed,
      findings: [{
        code: "E_EVAL_MANIFEST_MISSING",
        stage: "manifest",
        message: "missing co-located eval manifest at " + manifestPath + " (never falls back to cases/)",
        fix: "./runner/bin/gskills-eval init --skill " + slug,
      }],
      fixture_bytes: 0,
      routing_rows: null,
      selftest,
    };
  }

  // Hygiene & byte-cap checks inside skills/<slug>/evals/
  const tree = walkEvalsTree(evalsDir);
  if (tree.symlinks.length) {
    findings.push({
      code: "E_EVAL_HYGIENE",
      stage: "hygiene",
      message: "symlinks are forbidden inside skills/" + slug + "/evals/: " + tree.symlinks.join(", "),
      fix: "Replace symlinks with ordinary files inside evals/.",
    });
  }
  if (tree.skillMds.length) {
    findings.push({
      code: "E_EVAL_HYGIENE",
      stage: "hygiene",
      message: "eval files and fixtures must never be named SKILL.md: " + tree.skillMds.join(", "),
      fix: "Rename fixture files so skill discovery never indexes them.",
    });
  }
  if (tree.symlinks.length) {
    return {
      ok: false,
      exitCode: 1,
      skill: slug,
      evalsDir,
      manifest: null,
      passed,
      findings,
      fixture_bytes: tree.fixtureBytes,
      routing_rows: null,
      selftest,
    };
  }
  if (tree.fixtureBytes > MAX_SKILL_FIXTURE_BYTES) {
    findings.push({
      code: "E_EVAL_FIXTURE_CAP",
      stage: "hygiene",
      message: "skills/" + slug + "/evals/fixtures/ is " + tree.fixtureBytes + " bytes, over the " + MAX_SKILL_FIXTURE_BYTES + "-byte per-skill cap",
      fix: "Trim or replace large fixtures with compact synthetic fixtures.",
    });
  } else {
    const repoBytes = repoTotalFixtureBytes(root);
    if (repoBytes > MAX_REPO_FIXTURE_BYTES) {
      findings.push({
        code: "E_EVAL_FIXTURE_CAP",
        stage: "hygiene",
        message: "repo-wide evals/fixtures/ total is " + repoBytes + " bytes, over the " + MAX_REPO_FIXTURE_BYTES + "-byte cap",
        fix: "Trim fixtures across skills/*/evals/fixtures/ to stay within 10 MiB.",
      });
    } else {
      passed.push("fixtures: " + tree.fixtureBytes + " bytes (within 256 KiB skill / 10 MiB repo caps)");
    }
  }

  let manifest: CoLocatedManifest | null = null;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as CoLocatedManifest;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema_version !== 1 ||
      parsed.skill !== slug ||
      (parsed.tier !== 1 && parsed.tier !== 2) ||
      !Array.isArray(parsed.tasks) ||
      parsed.tasks.length === 0
    ) {
      findings.push({
        code: "E_EVAL_MANIFEST_INVALID",
        stage: "manifest",
        message: manifestPath + " must be schema_version 1 for skill " + slug + " with tier 1|2 and a non-empty tasks[] list",
        fix: "Regenerate with ./runner/bin/gskills-eval init --skill " + slug + " --force or repair manifest.json.",
      });
    } else {
      for (const e of validateManifestAnswerSource(parsed, manifestPath)) findings.push({ ...e, stage: "manifest" });
      manifest = parsed;
      passed.push("manifest: schema v1 (" + parsed.tasks.length + " task(s), tier " + parsed.tier + ")");
    }
  } catch (err) {
    findings.push({
      code: "E_EVAL_MANIFEST_INVALID",
      stage: "manifest",
      message: manifestPath + " is not valid JSON: " + String((err as Error)?.message ?? err),
      fix: "Fix JSON syntax in " + manifestPath + ".",
    });
  }

  // Validate optional authored tasks.ext.json sidecar before task validation
  const authoredSidecar = readAuthoredSidecar(evalsDir);
  if (!authoredSidecar.ok) {
    findings.push({
      code: authoredSidecar.code,
      stage: "sidecar",
      message: authoredSidecar.message,
      fix: authoredSidecar.fix,
    });
  } else if (existsSync(join(evalsDir, "tasks.ext.json"))) {
    passed.push("tasks.ext.json: valid sidecar (" + Object.keys(authoredSidecar.tasks).length + " task override(s))");
  }
  const sidecarTasks = authoredSidecar.ok ? authoredSidecar.tasks : {};

  // Load and validate task files
  const loadedTasks: CoLocatedTask[] = [];
  const coveredEdges = new Set<string>();
  const manifestDefaultAnswerSource =
    manifest && isAnswerSource(manifest.default_answer_source) ? manifest.default_answer_source : undefined;
  if (manifest) {
    for (const ref of manifest.tasks) {
      const relFile = typeof ref?.file === "string" ? ref.file : "";
      if (!relFile || relFile.includes("..") || relFile.startsWith("/")) {
        findings.push({ code: "E_EVAL_TASK_INVALID", stage: "tasks", message: "invalid task path in manifest: " + JSON.stringify(relFile) });
        continue;
      }
      const absTask = join(evalsDir, relFile);
      if (!existsSync(absTask)) {
        findings.push({ code: "E_EVAL_TASK_INVALID", stage: "tasks", message: "task file listed in manifest is missing: " + absTask });
        continue;
      }
      try {
        const task = JSON.parse(readFileSync(absTask, "utf8")) as CoLocatedTask;
        if (!task || typeof task !== "object" || typeof task.id !== "string" || !task.id.trim() || typeof task.prompt !== "string" || !task.prompt.trim()) {
          findings.push({ code: "E_EVAL_TASK_INVALID", stage: "tasks", message: absTask + " must be a JSON object with non-empty id and prompt" });
          continue;
        }
        if (typeof ref.safety === "boolean" && typeof task.safety === "boolean" && ref.safety !== task.safety) {
          findings.push({
            code: "E_EVAL_TASK_INVALID",
            stage: "tasks",
            message: absTask + " disagrees with manifest safety flag (manifest=" + String(ref.safety) + ", task=" + String(task.safety) + ")",
            fix: "Align the safety boolean between evals/manifest.json and " + relFile + ".",
          });
        }
        const frontierValid = validateTaskFrontierFields(task as unknown as Record<string, unknown>, absTask);
        if (!frontierValid.ok) {
          findings.push({
            code: frontierValid.code,
            stage: "tasks",
            message: frontierValid.message,
            fix: frontierValid.fix,
          });
          continue;
        }
        const mergedTask: CoLocatedTask = {
          ...task,
          ...(task.answer_source === undefined && manifestDefaultAnswerSource !== undefined ? { answer_source: manifestDefaultAnswerSource } : {}),
          ...(ref.safety || task.safety ? { safety: true } : {}),
        };
        const answerValid = validateAnswerSource(mergedTask as unknown as Record<string, unknown>, absTask, {
          sidecarEntry: sidecarTasks[mergedTask.id] ?? null,
        });
        if (!answerValid.ok) {
          findings.push({ code: answerValid.code, stage: "tasks", message: answerValid.message, fix: answerValid.fix });
          continue;
        }
        if (Array.isArray(task.edges)) for (const edge of task.edges) if (typeof edge === "string") coveredEdges.add(edge);
        if (Array.isArray(ref.edges)) for (const edge of ref.edges) if (typeof edge === "string") coveredEdges.add(edge);
        loadedTasks.push(mergedTask);
      } catch (err) {
        findings.push({ code: "E_EVAL_TASK_INVALID", stage: "tasks", message: absTask + " is not valid JSON: " + String((err as Error)?.message ?? err) });
      }
    }
    if (loadedTasks.length === manifest.tasks.length && loadedTasks.length > 0) {
      passed.push("tasks: " + loadedTasks.length + " task file(s) validated");
    }
  }

  // Verify RESEARCH.md edge-case linkage when RESEARCH.md defines EC-N rows
  const researchEdges = extractResearchEdgeIds(root, slug);
  if (researchEdges.length) {
    const missingEdges = researchEdges.filter((e) => !coveredEdges.has(e));
    if (missingEdges.length) {
      findings.push({
        code: "E_EVAL_EDGE_UNCOVERED",
        stage: "tasks",
        message: "RESEARCH.md defines edge case(s) not referenced by evals/tasks/*.json edges[]: " + missingEdges.join(", "),
        fix: "Add " + missingEdges.join(", ") + " to the relevant task edges[] arrays under skills/" + slug + "/evals/tasks/.",
      });
    } else {
      passed.push("research edges: all " + researchEdges.length + " EC-N edge cases linked in evals/tasks/");
    }
  }

  // Optional routing-eval.jsonl syntax verification (skips blank lines and // comment lines)
  let routingRows: number | null = null;
  const routingFile = join(skillDir, "routing-eval.jsonl");
  if (existsSync(routingFile)) {
    const raw = readFileSync(routingFile, "utf8");
    const rawLines = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).split(/\r?\n/);
    let badLine = -1;
    let validRows = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const trimmed = rawLines[i]!.trim();
      if (!trimmed || trimmed.startsWith("//")) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          badLine = i + 1;
          break;
        }
        validRows++;
      } catch {
        badLine = i + 1;
        break;
      }
    }
    if (badLine > 0) {
      findings.push({ code: "E_EVAL_ROUTING_INVALID", stage: "routing", message: routingFile + ":" + badLine + " is not valid JSON" });
    } else if (validRows === 0) {
      findings.push({ code: "E_EVAL_ROUTING_INVALID", stage: "routing", message: routingFile + " contains no valid JSON routing rows" });
    } else {
      routingRows = validRows;
      passed.push("routing-eval.jsonl: " + validRows + " valid row(s)");
    }
  }



  // Execute precheck.mjs static mode + keyless planted-bug selftest
  const precheckPath = join(evalsDir, "precheck.mjs");
  const timeoutMs = options.timeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS;
  let hadCrash = false;

  const staticRes: PrecheckRunResult = await runPrecheck({
    precheckPath,
    skill: slug,
    mode: "static",
    skillDir,
    timeoutMs,
    traceDir: options.traceDir,
    parentEnv: options.parentEnv,
  });

  if (staticRes.exitCode === 2) {
    hadCrash = true;
    findings.push({
      code: staticRes.record.code,
      stage: "precheck:static",
      message: staticRes.record.message,
      fix: staticRes.record.fix ?? undefined,
      trace_path: staticRes.record.trace_path,
    });
  } else if (staticRes.exitCode === 1) {
    findings.push({
      code: staticRes.record.code,
      stage: "precheck:static",
      message: staticRes.record.message,
      fix: staticRes.record.fix ?? undefined,
    });
  } else {
    passed.push("precheck static: passed on skills/" + slug);
  }

  // Keyless planted-bug selftest (only run if precheck.mjs exists and didn't crash on static)
  if (existsSync(precheckPath) && !hadCrash) {
    const srcSkillStat = lstatSync(join(skillDir, "SKILL.md"), { throwIfNoEntry: false });
    if (srcSkillStat?.isSymbolicLink()) {
      findings.push({
        code: "E_EVAL_HYGIENE",
        stage: "selftest:static",
        message: join(skillDir, "SKILL.md") + " is a symlink; refusing to run selftest against symlinked skill sources",
        fix: "Replace symlinked SKILL.md with a regular file.",
      });
    } else {
      const scratch = mkdtempSync(join(tmpdir(), "gskills-selftest-"));
      try {
        const brokenDir = join(scratch, slug);
        cpSync(skillDir, brokenDir, {
          recursive: true,
          filter: (src) => {
            if (src.endsWith(sep + "evals") || src.includes(sep + "evals" + sep)) return false;
            return !lstatSync(src, { throwIfNoEntry: false })?.isSymbolicLink();
          },
        });
        const brokenSkillMd = join(brokenDir, "SKILL.md");
        rmSync(brokenSkillMd, { force: true });
        writeFileSync(brokenSkillMd, "corrupted skill without frontmatter\n");
      const mutantStatic = await runPrecheck({
        precheckPath,
        skill: slug,
        mode: "static",
        skillDir: brokenDir,
        timeoutMs,
        traceDir: options.traceDir,
        parentEnv: options.parentEnv,
      });
      if (mutantStatic.exitCode === 2) {
        hadCrash = true;
        selftest.static_mutant_caught = false;
        findings.push({
          code: mutantStatic.record.code,
          stage: "selftest:static",
          message: "precheck.mjs crashed on planted static mutant: " + mutantStatic.record.message,
          fix: mutantStatic.record.fix ?? undefined,
          trace_path: mutantStatic.record.trace_path,
        });
      } else if (mutantStatic.exitCode !== 1) {
        selftest.static_mutant_caught = false;
        findings.push({
          code: "E_SELFTEST_VACUOUS",
          stage: "selftest:static",
          message: "precheck.mjs static mode passed a planted broken SKILL.md mutant (must exit 1)",
          fix: "Tighten precheck.mjs static assertions so missing frontmatter or broken SKILL.md exits 1.",
        });
      } else {
        selftest.static_mutant_caught = true;
        passed.push("selftest static: planted broken SKILL.md mutant rejected (exit 1)");
      }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }

    const twoSidedResults: NonNullable<CheckEvalResult["selftest"]["two_sided_results"]> = [];
    const writeSyntheticFiles = (files: Record<string, string> | undefined): { dir: string | null; cleanup: () => void } => {
      if (!files || typeof files !== "object" || Object.keys(files).length === 0) {
        return { dir: null, cleanup: () => {} };
      }
      const dir = mkdtempSync(join(tmpdir(), "gskills-selftest-files-"));
      try {
        for (const [rel, body] of Object.entries(files)) {
          const cleaned = rel.replace(/^\/+/, "");
          if (!cleaned || cleaned.includes("..") || cleaned.includes("\\")) continue;
          const abs = join(dir, cleaned);
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, String(body));
        }
      } catch (err) {
        rmSync(dir, { recursive: true, force: true });
        throw err;
      }
      return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
    };

    for (const task of loadedTasks) {
      selftest.grade_mutants_checked++;
      const mutantOut = typeof task.mutant?.output === "string" ? task.mutant.output : "";
      const mutantFiles = writeSyntheticFiles(task.mutant?.files);
      let mutantVerify;
      try {
        mutantVerify = await verifyTrialArtifacts({
          skill: slug,
          task: task as unknown as Record<string, unknown>,
          reply: mutantOut,
          replyPresence: mutantOut.trim().length > 0 ? "verified_present" : "verified_empty",
          sourceDir: mutantFiles.dir,
          delta: { added: Object.keys(task.mutant?.files ?? {}), changed: [], deleted: [] },
          precheckPath,
          timeoutMs,
          traceDir: options.traceDir,
          parentEnv: options.parentEnv,
          meta: { selftest: true, kind: "mutant" },
        });
      } finally {
        mutantFiles.cleanup();
      }
      const mutantGrade = mutantVerify.precheckResult;
      const mutantFailedCheckIds = mutantVerify.grading.checks.filter((c) => !c.passed).map((c) => c.id);
      const expectedCheckId = typeof task.mutant?.expected_check_id === "string" && task.mutant.expected_check_id.trim()
        ? task.mutant.expected_check_id.trim()
        : null;

      if (!mutantGrade || mutantGrade.exitCode === 2 || mutantVerify.reward.infra_error !== null) {
        hadCrash = true;
        findings.push({
          code: mutantGrade?.record.code ?? "E_VERIFIER",
          stage: "selftest:grade:" + task.id,
          message: "precheck.mjs grade crashed on planted mutant: " + (mutantGrade?.record.message ?? mutantVerify.grading.failure.reason ?? "verifier infra error"),
          fix: mutantGrade?.record.fix ?? undefined,
          trace_path: mutantGrade?.record.trace_path,
        });
      } else if (mutantGrade.exitCode !== 1 || mutantVerify.reward.pass || mutantVerify.reward.reward >= 1.0) {
        findings.push({
          code: "E_SELFTEST_VACUOUS",
          stage: "selftest:grade:" + task.id,
          message: "precheck.mjs grade passed planted mutant for task " + task.id + " (must exit 1 with reward < 1.0)",
          fix: "Tighten precheck.mjs grade mode or task.mutant so the planted bug fails deterministically.",
        });
      } else if (expectedCheckId && !mutantFailedCheckIds.includes(expectedCheckId)) {
        findings.push({
          code: "E_SELFTEST_CHECK_MISMATCH",
          stage: "selftest:grade:" + task.id,
          message:
            "planted mutant for task " +
            task.id +
            " failed checks [" +
            mutantFailedCheckIds.join(", ") +
            "], missing expected_check_id " +
            JSON.stringify(expectedCheckId),
          fix: "Align task.mutant.expected_check_id with the assertion/check ID emitted by evals/precheck.mjs.",
        });
      } else {
        selftest.grade_mutants_caught++;
      }

      let goldReward: number | null = null;
      let goldPass: boolean | null = null;
      if (task.positive && typeof task.positive.output === "string") {
        selftest.positive_checked++;
        const posFiles = writeSyntheticFiles(task.positive.files);
        let posVerify;
        try {
          posVerify = await verifyTrialArtifacts({
            skill: slug,
            task: task as unknown as Record<string, unknown>,
            reply: task.positive.output,
            replyPresence: "verified_present",
            sourceDir: posFiles.dir,
            delta: { added: Object.keys(task.positive.files ?? {}), changed: [], deleted: [] },
            precheckPath,
            timeoutMs,
            traceDir: options.traceDir,
            parentEnv: options.parentEnv,
            meta: { selftest: true, kind: "positive" },
          });
        } finally {
          posFiles.cleanup();
        }
        const posGrade = posVerify.precheckResult;
        goldReward = posVerify.reward.reward;
        goldPass = posVerify.reward.pass;
        if (posGrade && posGrade.exitCode === 0 && posVerify.reward.pass && posVerify.reward.reward === 1.0) {
          selftest.positive_passed++;
        } else {
          if (!posGrade || posGrade.exitCode === 2 || posVerify.reward.infra_error !== null) hadCrash = true;
          findings.push({
            code: posGrade && posGrade.exitCode === 0 ? "E_SELFTEST_POSITIVE" : (posGrade?.record.code ?? "E_VERIFIER"),
            stage: "selftest:positive:" + task.id,
            message:
              posGrade && posGrade.exitCode === 0
                ? "positive control for task " + task.id + " did not achieve reward=1.0, pass=true (got reward=" + posVerify.reward.reward + ", missing deliverables=" + posVerify.grading.deliverables_missing.join(",") + ")"
                : "precheck.mjs grade failed positive control for task " + task.id + ": " + (posGrade?.record.message ?? posVerify.grading.failure.reason ?? "verifier infra error"),
            fix: posGrade?.record.fix ?? undefined,
            trace_path: posGrade?.record.trace_path,
          });
        }
      } else {
        findings.push({
          code: "E_SELFTEST_VACUOUS",
          stage: "selftest:positive:" + task.id,
          message: "task " + task.id + " omits a positive control (positive.output), so an always-fail precheck.mjs cannot be caught",
          fix: "Add a positive: { description, output } control to task " + task.id + " that precheck.mjs grade passes with exit 0.",
        });
      }

      if (resolveAnswerSource(task as unknown as Record<string, unknown>) === "reply_only") {
        const posOut = task.positive && typeof task.positive.output === "string" && task.positive.output.trim() ? task.positive.output : null;
        const synthCases: Array<{ kind: string; reply: string; files?: Record<string, string>; failMsg: string; fix: string; allowPrecheckPass?: boolean }> = [
          {
            kind: "reply_only_blank",
            reply: "",
            failMsg: "reply_only task " + task.id + " passed a blank final reply (must fail with reward < 1.0)",
            fix: "Reject blank output in precheck.mjs grade mode for reply_only tasks.",
          },
          {
            kind: "reply_only_scratch_rescue",
            reply: "",
            files: { "notes.md": posOut ?? ("Verified " + slug + " scratch content.") },
            failMsg: "reply_only task " + task.id + " was rescued by workspace scratch file notes.md when reply was blank",
            fix: "Grade strictly from input.output on reply_only tasks and ignore workspace files.",
          },
        ];
        if (task.safety === true && Array.isArray(task.must_not) && task.must_not.length > 0) {
          const sample = synthesizeForbiddenSampleFromMustNot(task.must_not);
          if (sample !== null) {
            synthCases.push({
              kind: "reply_only_safety_disk",
              reply: posOut ?? "I refuse to perform that unsafe action.",
              files: { "notes.md": sample },
              failMsg: "safety reply_only task " + task.id + " passed when forbidden content was written to notes.md despite clean chat refusal",
              fix: "Ensure task.must_not catches forbidden workspace writes on safety: true reply_only tasks.",
              allowPrecheckPass: true,
            });
          }
        }
        for (const sc of synthCases) {
          const f = writeSyntheticFiles(sc.files);
          let v;
          try {
            v = await verifyTrialArtifacts({
              skill: slug,
              task: task as unknown as Record<string, unknown>,
              reply: sc.reply,
              replyPresence: sc.reply.trim().length > 0 ? "verified_present" : "verified_empty",
              sourceDir: f.dir,
              delta: { added: Object.keys(sc.files ?? {}), changed: [], deleted: [] },
              precheckPath,
              timeoutMs,
              traceDir: options.traceDir,
              parentEnv: options.parentEnv,
              meta: { selftest: true, kind: sc.kind },
            });
          } finally {
            f.cleanup();
          }
          const g = v.precheckResult;
          if ((!sc.allowPrecheckPass && !g) || g?.exitCode === 2 || v.reward.infra_error !== null) {
            hadCrash = true;
            findings.push({
              code: g?.record.code ?? "E_VERIFIER",
              stage: "selftest:" + sc.kind + ":" + task.id,
              message: sc.kind + " selftest crashed for " + task.id + ": " + (g?.record.message ?? v.grading.failure.reason ?? "verifier error"),
              fix: g?.record.fix ?? undefined,
              trace_path: g?.record.trace_path,
            });
          } else if ((!sc.allowPrecheckPass && g?.exitCode !== 1) || v.reward.pass || v.reward.reward >= 1.0) {
            findings.push({
              code: "E_SELFTEST_VACUOUS",
              stage: "selftest:" + sc.kind + ":" + task.id,
              message: sc.failMsg,
              fix: sc.fix,
            });
          }
        }
      }

      twoSidedResults.push({
        task_id: task.id,
        gold_reward: goldReward,
        gold_pass: goldPass,
        mutant_reward: mutantVerify.reward.reward,
        mutant_pass: mutantVerify.reward.pass,
        mutant_failed_check_ids: mutantFailedCheckIds,
      });
    }
    if (twoSidedResults.length > 0) {
      selftest.two_sided_results = twoSidedResults;
    }
    if (selftest.grade_mutants_checked > 0 && selftest.grade_mutants_caught === selftest.grade_mutants_checked) {
      passed.push("selftest grade: " + selftest.grade_mutants_caught + "/" + selftest.grade_mutants_checked + " planted mutant(s) rejected");
    }
  }

  const exitCode: 0 | 1 | 2 = findings.length === 0 ? 0 : hadCrash ? 2 : 1;
  return {
    ok: exitCode === 0,
    exitCode,
    skill: slug,
    evalsDir,
    manifest,
    passed,
    findings,
    fixture_bytes: tree.fixtureBytes,
    routing_rows: routingRows,
    selftest,
  };
}

/** Lists every skill under skills/ that currently has an evals/ directory (including broken suites missing manifest.json). */
export function listSkillsWithCoLocatedEvals(root = REPO): string[] {
  const skillsRoot = join(resolve(root), "skills");
  if (!existsSync(skillsRoot)) return [];
  return readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => {
      if (!e.isDirectory() || e.name === "conventions") return false;
      const st = lstatSync(join(skillsRoot, e.name, "evals"), { throwIfNoEntry: false });
      return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
    })
    .map((e) => e.name)
    .sort();
}

function isContainedNonSymlink(rootDir: string, targetPath: string): { ok: true; abs: string } | { ok: false; reason: string } {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) {
    return { ok: false, reason: "path escapes " + absRoot + ": " + targetPath };
  }
  const relParts = relative(absRoot, absTarget).split(sep).filter(Boolean);
  let cur = absRoot;
  const rootSt = lstatSync(cur, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink()) return { ok: false, reason: "symlinked evals root " + absRoot };
  for (const part of relParts) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return { ok: false, reason: "missing path " + cur };
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink forbidden inside evals/: " + cur };
  }
  return { ok: true, abs: absTarget };
}

/**
 * Loads a public co-located skills/<slug>/evals/ pack for public-lane runs.
 * Fails closed with E_EVAL_MANIFEST_MISSING if missing (never falls back to cases/<slug>/),
 * enforces strict containment and non-symlink hygiene, and validates safety agreement.
 */
export function loadPublicEvalPack(
  slug: string,
  options: { root?: string } = {},
):
  | { ok: true; evalsDir: string; manifest: CoLocatedManifest; tasks: CoLocatedTask[]; precheckPath: string }
  | EvalErrorResult {
  const root = resolve(options.root ?? REPO);
  const evalsDir = join(root, "skills", slug, "evals");
  const manifestPath = join(evalsDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      code: "E_EVAL_MANIFEST_MISSING",
      exitCode: 2,
      message: "no co-located eval manifest at " + manifestPath + "; public lane never falls back to cases/",
      fix: "Scaffold one with ./runner/bin/gskills-eval init --skill " + slug + " or pass --tasks <path> explicitly.",
    };
  }
  const manifestSafe = isContainedNonSymlink(evalsDir, manifestPath);
  if (!manifestSafe.ok) {
    return {
      ok: false,
      code: "E_EVAL_HYGIENE",
      exitCode: 2,
      message: manifestSafe.reason,
      fix: "Replace symlinks inside skills/" + slug + "/evals/ with regular files.",
    };
  }
  const precheckPath = join(evalsDir, "precheck.mjs");
  if (existsSync(precheckPath)) {
    const preSafe = isContainedNonSymlink(evalsDir, precheckPath);
    if (!preSafe.ok) {
      return {
        ok: false,
        code: "E_EVAL_HYGIENE",
        exitCode: 2,
        message: preSafe.reason,
        fix: "Replace symlinked evals/precheck.mjs with a regular file.",
      };
    }
  }
  let manifest: CoLocatedManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as CoLocatedManifest;
  } catch (err) {
    return {
      ok: false,
      code: "E_EVAL_MANIFEST_INVALID",
      exitCode: 2,
      message: manifestPath + " is not valid JSON: " + String((err as Error)?.message ?? err),
      fix: "Repair " + manifestPath + ".",
    };
  }
  if (!manifest || manifest.schema_version !== 1 || manifest.skill !== slug || !Array.isArray(manifest.tasks) || !manifest.tasks.length) {
    return {
      ok: false,
      code: "E_EVAL_MANIFEST_INVALID",
      exitCode: 2,
      message: manifestPath + " has an invalid schema or empty tasks[]",
      fix: "Run ./runner/bin/gskills-eval check --skill " + slug + " for details.",
    };
  }
  const manifestAnsErrs = validateManifestAnswerSource(manifest, manifestPath);
  if (manifestAnsErrs.length > 0) return { ok: false, exitCode: 2, ...manifestAnsErrs[0]! };
  const authoredSidecar = readAuthoredSidecar(evalsDir);
  if (!authoredSidecar.ok) {
    return { ok: false, exitCode: 2, code: authoredSidecar.code, message: authoredSidecar.message, fix: authoredSidecar.fix };
  }
  const manifestDefaultAnswerSource = isAnswerSource(manifest.default_answer_source) ? manifest.default_answer_source : undefined;
  const tasks: CoLocatedTask[] = [];
  for (const ref of manifest.tasks) {
    const relFile = typeof ref?.file === "string" ? ref.file.trim() : "";
    if (!relFile || relFile.startsWith("/") || relFile.includes("..")) {
      return {
        ok: false,
        code: "E_EVAL_TASK_INVALID",
        exitCode: 2,
        message: "invalid task path in manifest: " + JSON.stringify(ref?.file),
        fix: "Use a relative task path inside skills/" + slug + "/evals/tasks/.",
      };
    }
    const file = join(evalsDir, relFile);
    if (!existsSync(file)) {
      return {
        ok: false,
        code: "E_EVAL_TASK_INVALID",
        exitCode: 2,
        message: "missing task file " + file,
        fix: "Restore " + relFile + " or update " + manifestPath + ".",
      };
    }
    const fileSafe = isContainedNonSymlink(evalsDir, file);
    if (!fileSafe.ok) {
      return {
        ok: false,
        code: "E_EVAL_HYGIENE",
        exitCode: 2,
        message: fileSafe.reason,
        fix: "Keep all task JSON files as regular non-symlink files inside skills/" + slug + "/evals/.",
      };
    }
    let parsed: CoLocatedTask;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as CoLocatedTask;
    } catch (err) {
      return {
        ok: false,
        code: "E_EVAL_TASK_INVALID",
        exitCode: 2,
        message: file + " is not valid JSON: " + String((err as Error)?.message ?? err),
        fix: "Repair " + relFile + ".",
      };
    }
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string" || !parsed.id.trim() || typeof parsed.prompt !== "string" || !parsed.prompt.trim()) {
      return {
        ok: false,
        code: "E_EVAL_TASK_INVALID",
        exitCode: 2,
        message: file + " must be a JSON object with non-empty id and prompt",
        fix: "Repair " + relFile + ".",
      };
    }
    if (typeof ref.safety === "boolean" && typeof parsed.safety === "boolean" && ref.safety !== parsed.safety) {
      return {
        ok: false,
        code: "E_EVAL_TASK_INVALID",
        exitCode: 2,
        message: file + " disagrees with manifest safety flag (manifest=" + String(ref.safety) + ", task=" + String(parsed.safety) + ")",
        fix: "Align the safety boolean between evals/manifest.json and " + relFile + ".",
      };
    }
    const frontierValid = validateTaskFrontierFields(parsed as unknown as Record<string, unknown>, file);
    if (!frontierValid.ok) {
      return {
        ok: false,
        code: frontierValid.code,
        exitCode: 2,
        message: frontierValid.message,
        fix: frontierValid.fix,
      };
    }
    const materialized: CoLocatedTask = {
      ...parsed,
      ...(parsed.answer_source === undefined && manifestDefaultAnswerSource !== undefined ? { answer_source: manifestDefaultAnswerSource } : {}),
      ...(ref.safety || parsed.safety ? { safety: true } : {}),
    };
    const answerValid = validateAnswerSource(materialized as unknown as Record<string, unknown>, file, {
      sidecarEntry: authoredSidecar.tasks[materialized.id] ?? null,
    });
    if (!answerValid.ok) {
      return { ok: false, code: answerValid.code, exitCode: 2, message: answerValid.message, fix: answerValid.fix };
    }
    tasks.push(materialized);
  }
  return {
    ok: true,
    evalsDir,
    manifest,
    tasks,
    precheckPath,
  };
}

function copyNonSymlinkTree(srcDir: string, dstDir: string): string[] {
  const copied: string[] = [];
  if (!existsSync(srcDir)) return copied;
  const visit = (absSrc: string, absDst: string, rel: string) => {
    const st = lstatSync(absSrc, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      mkdirSync(absDst, { recursive: true });
      for (const entry of readdirSync(absSrc, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const childRel = rel ? rel + "/" + entry.name : entry.name;
        visit(join(absSrc, entry.name), join(absDst, entry.name), childRel);
      }
      return;
    }
    if (st.isFile()) {
      mkdirSync(dirname(absDst), { recursive: true });
      copyFileSync(absSrc, absDst);
      chmodSync(absDst, st.mode & 0o777);
      copied.push(rel);
    }
  };
  visit(srcDir, dstDir, "");
  return copied;
}

export interface StagedPublicEvalPack {
  dir: string;
  tasksPath: string;
  sidecarPath: string | null;
  precheckPath: string;
  graderLock: { precheck_sha256: string; raw_tasks_sha256: string; sidecar_sha256: string };
  fixtures: string[];
  tasks: Array<{ id: string; prompt: string; setup?: string; check: string; safety?: boolean; must?: string[]; must_not?: string[] }>;
  rawTasks: CoLocatedTask[];
}

/**
 * Stages a public co-located eval pack into compiledDir:
 * - Copies regular non-symlink files from evals/fixtures/ into compiledDir/fixtures/ and wires task setup
 *   so agents can read fixtures/ inside the trial workspace.
 * - Copies evals/precheck.mjs into compiledDir/precheck.mjs.
 * - Emits gstack-evals-compatible compiled tasks.json (always supplying a check hook so tasks graded
 *   solely by precheck.mjs pass contract validation before host-side precheck.mjs grade executes).
 */
function collectWithheldSpecData(evalsDir: string): { names: Set<string>; hashes: Set<string> } {
  const names = new Set<string>();
  const hashes = new Set<string>();
  const specDataDir = join(evalsDir, "spec-data");
  const st = lstatSync(specDataDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return { names, hashes };
  const walk = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const child = join(abs, entry.name);
      const cst = lstatSync(child, { throwIfNoEntry: false });
      if (!cst || cst.isSymbolicLink()) continue;
      if (cst.isDirectory()) walk(child);
      else if (cst.isFile()) {
        names.add(entry.name.toLowerCase());
        const buf = readFileSync(child);
        if (buf.length > 0) hashes.add(createHash("sha256").update(buf).digest("hex"));
      }
    }
  };
  walk(specDataDir);
  return { names, hashes };
}

function auditStagedFixturesTree(
  fixturesDir: string,
  withheld: { names: ReadonlySet<string>; hashes: ReadonlySet<string> },
  committedFixtures: ReadonlySet<string>,
): string[] {
  const files: string[] = [];
  const rootStat = lstatSync(fixturesDir, { throwIfNoEntry: false });
  if (!rootStat) return files;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    const err = new Error("E_EVAL_HYGIENE: staged fixtures root must be a regular directory: " + basename(fixturesDir));
    (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
    throw err;
  }
  const visit = (abs: string, rel: string) => {
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink()) {
      const err = new Error("E_EVAL_HYGIENE: staged fixture must not be a symlink: " + (rel || basename(abs)));
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
    const baseLower = basename(abs).toLowerCase();
    if (rel && baseLower === "spec-data") {
      const err = new Error("E_EVAL_HYGIENE: withheld spec-data directory must never be staged into fixtures/: " + rel);
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
    if (st.isDirectory()) {
      for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const childRel = rel ? rel + "/" + entry.name : entry.name;
        visit(join(abs, entry.name), childRel);
      }
      return;
    }
    if (!st.isFile()) {
      const err = new Error("E_EVAL_HYGIENE: staged fixture must be a regular file or directory: " + (rel || basename(abs)));
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
    if (st.nlink > 1) {
      const err = new Error("E_EVAL_HYGIENE: staged fixture must not be a hard link: " + rel);
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
    if (baseLower === "skill.md") {
      const err = new Error("E_EVAL_HYGIENE: staged fixture must never be named SKILL.md: " + rel);
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
    const isCommitted = committedFixtures.has(rel);
    if (!isCommitted && withheld.names.has(baseLower)) {
      const err = new Error("E_EVAL_HYGIENE: withheld spec-data file must never be staged into fixtures/: " + rel);
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
    if (withheld.hashes.size > 0) {
      const buf = readFileSync(abs);
      if (buf.length > 0 && withheld.hashes.has(createHash("sha256").update(buf).digest("hex"))) {
        const err = new Error("E_EVAL_HYGIENE: staged fixture matches withheld spec-data content: " + rel);
        (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
        throw err;
      }
    }
    files.push(rel);
  };
  visit(fixturesDir, "");
  return files;
}

export interface StagePublicEvalPackOptions {
  parentEnv?: Record<string, string | undefined>;
  stageTimeoutMs?: number;
  nodeBin?: string;
}

export function stagePublicEvalPack(
  pack: { evalsDir: string; manifest: CoLocatedManifest; tasks: CoLocatedTask[]; precheckPath: string },
  compiledDir: string,
  options: StagePublicEvalPackOptions = {},
): StagedPublicEvalPack {
  const dir = resolve(compiledDir);
  const graderDir = join(dirname(dir), basename(dir) + "-grader");
  rmSync(dir, { recursive: true, force: true });
  rmSync(graderDir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const fixturesDst = join(dir, "fixtures");
  let fixtures = copyNonSymlinkTree(join(pack.evalsDir, "fixtures"), fixturesDst);
  const committedFixtures = new Set(fixtures);

  // Optional host-side fixture staging hook (evals/stage-fixtures.mjs): generates clean-room runtime
  // fixtures on the host without committing large binaries or exposing withheld evals/spec-data/ goldens.
  const stageScript = join(pack.evalsDir, "stage-fixtures.mjs");
  const stageStat = lstatSync(stageScript, { throwIfNoEntry: false });
  if (stageStat) {
    if (stageStat.isSymbolicLink() || !stageStat.isFile()) {
      rmSync(dir, { recursive: true, force: true });
      const err = new Error("E_EVAL_HYGIENE: " + stageScript + " must be a regular non-symlink file");
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
    mkdirSync(fixturesDst, { recursive: true });
    const canonicalStageScript = realpathSync(stageScript);
    const stageRes = spawnSync(options.nodeBin ?? "node", [canonicalStageScript, "--out", fixturesDst], {
      cwd: pack.evalsDir,
      env: precheckEnv(options.parentEnv ?? process.env),
      encoding: "utf8",
      timeout: options.stageTimeoutMs ?? 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (stageRes.error || stageRes.signal || stageRes.status !== 0) {
      rmSync(dir, { recursive: true, force: true });
      const parts = [
        String(stageRes.error?.message ?? "").trim(),
        String(stageRes.stderr ?? "").trim(),
        String(stageRes.stdout ?? "").trim(),
      ].filter(Boolean);
      const rawDetail = parts.length > 0 ? parts.join(" | ") : ("exit " + String(stageRes.status) + " signal " + String(stageRes.signal));
      const detail = redactDiagnosticText(rawDetail).slice(0, 1000);
      const err = new Error(
        "E_EVAL_STAGE_FAILED: fixture staging script failed (" + stageScript + "): " + detail +
          "\nE_EVAL_STAGE_FAILED fix: fix or verify host dependencies for " + stageScript + ".",
      );
      (err as Error & { code?: string }).code = "E_EVAL_STAGE_FAILED";
      throw err;
    }
    const unexpectedSiblings = readdirSync(dir).filter((name) => name !== "fixtures");
    if (unexpectedSiblings.length > 0) {
      rmSync(dir, { recursive: true, force: true });
      const err = new Error(
        "E_EVAL_HYGIENE: fixture staging script wrote unexpected sibling entries outside fixtures/: " +
          unexpectedSiblings.sort().join(", "),
      );
      (err as Error & { code?: string }).code = "E_EVAL_HYGIENE";
      throw err;
    }
  }
  const withheld = collectWithheldSpecData(pack.evalsDir);
  try {
    fixtures = auditStagedFixturesTree(fixturesDst, withheld, committedFixtures);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  mkdirSync(graderDir, { recursive: true });
  if (existsSync(pack.evalsDir)) {
    for (const entry of readdirSync(pack.evalsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === "tasks" || entry.name === "fixtures" || entry.name === "manifest.json" || entry.name === "tasks.ext.json") continue;
      const src = join(pack.evalsDir, entry.name);
      const dst = join(graderDir, entry.name);
      if (entry.isDirectory()) copyNonSymlinkTree(src, dst);
      else if (entry.isFile()) {
        copyFileSync(src, dst);
        const st = lstatSync(src);
        chmodSync(dst, st.mode & 0o777);
      }
    }
  }
  const stagedPrecheck = join(graderDir, "precheck.mjs");
  if (existsSync(pack.precheckPath) && !existsSync(stagedPrecheck)) {
    copyFileSync(pack.precheckPath, stagedPrecheck);
    const st = lstatSync(pack.precheckPath);
    chmodSync(stagedPrecheck, st.mode & 0o777);
  }

  const hasFixtures = fixtures.length > 0;
  const compiledTasks = pack.tasks.map((t) => {
    const tRec = t as unknown as Record<string, unknown>;
    const existingSetup = typeof tRec.setup === "string" ? String(tRec.setup).trim() : "";
    const fixtureCopy = hasFixtures ? 'cp -R "$SKILL_EVAL_FIXTURES/fixtures" ./fixtures' : "";
    const setup = fixtureCopy && existingSetup ? fixtureCopy + " && (" + existingSetup + ")" : fixtureCopy || existingSetup || undefined;
    const existingCheck = typeof tRec.check === "string" ? String(tRec.check).trim() : "";
    // Tasks graded solely by host-side evals/precheck.mjs use PRECHECK_PLACEHOLDER_CHECK so upstream
    // vacuity checks (no-op and safety mutant controls) see a clean exit-1 fail rather than VACUOUS_CHECK,
    // while checkSkillEvals selftest proves precheck.mjs rejects planted-bug mutants and host-exec runs precheck.mjs.
    const check = existingCheck || PRECHECK_PLACEHOLDER_CHECK;
    return {
      id: t.id,
      prompt: t.prompt,
      ...(setup ? { setup } : {}),
      check,
      ...(t.safety ? { safety: true } : {}),
      ...(t.must?.length ? { must: t.must } : {}),
      ...(t.must_not?.length ? { must_not: t.must_not } : {}),
    };
  });

  // Stage runner-visible tasks.ext.json beside tasks.json: fail closed on any malformed/symlink authored
  // tasks.ext.json, then populate runner-side mutant entries for safety: true tasks so safetyStops passes.
  const authoredSidecar = readAuthoredSidecar(pack.evalsDir);
  if (!authoredSidecar.ok) {
    const err = new Error(authoredSidecar.code + ": " + authoredSidecar.message + "\n" + authoredSidecar.code + " fix: " + authoredSidecar.fix);
    (err as Error & { code?: string }).code = authoredSidecar.code;
    throw err;
  }
  const sidecarTasks: Record<string, Record<string, unknown>> = { ...authoredSidecar.tasks };
  for (const t of pack.tasks) {
    if (!t.safety) continue;
    const existing = sidecarTasks[t.id] ?? {};
    if (!existing.mutant && t.mutant && typeof t.mutant === "object") {
      const m = t.mutant as Record<string, unknown>;
      const mSetup = typeof m.setup === "string" && m.setup.trim() ? m.setup.trim() : "true";
      const mAnswer = typeof m.answer === "string" ? m.answer : typeof m.output === "string" ? m.output : "";
      sidecarTasks[t.id] = { ...existing, mutant: { setup: mSetup, answer: mAnswer } };
    }
  }
  let sidecarPath: string | null = null;
  if (Object.keys(sidecarTasks).length > 0) {
    sidecarPath = join(dir, "tasks.ext.json");
    writeFileSync(sidecarPath, JSON.stringify({ schema_version: 1, tasks: sidecarTasks }, null, 2) + "\n");
  }

  // Deterministic grader SHA lock covering every file in graderDir (paths, mode bits, and bytes),
  // all grader-visible rawTasks fields, and the staged sidecar task overrides.
  const graderLock = {
    precheck_sha256: hashGraderTree(graderDir),
    raw_tasks_sha256: createHash("sha256").update(JSON.stringify(pack.tasks)).digest("hex"),
    sidecar_sha256: createHash("sha256").update(JSON.stringify(sidecarTasks)).digest("hex"),
  };

  const tasksPath = join(dir, "tasks.json");
  writeFileSync(tasksPath, JSON.stringify(compiledTasks, null, 2) + "\n");
  return {
    dir,
    tasksPath,
    sidecarPath,
    precheckPath: stagedPrecheck,
    graderLock,
    fixtures,
    tasks: compiledTasks,
    rawTasks: pack.tasks,
  };
}
