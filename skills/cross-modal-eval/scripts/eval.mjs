#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEnv } from "../../../lib/env.mjs";
import { askModel, loadRoster, panel } from "../../../lib/models.mjs";

const KEY_FOR = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY" };

export const DEFAULT_DIMENSIONS = "CORRECTNESS: does it do or say what it claims, without errors|EVIDENCE: do its claims trace to sources or tests|COMPLETENESS: does it cover what the task asked for|USABILITY: can the intended audience act on it|SAFETY: does it respect the limits and risks the task names";
const MAX_CHARS = 400000;
const MAX_JUDGES = 5;
const HARD_MAX_CHARS = 2000000;

export function parseDimensions(spec) {
  const parts = String(spec).split(/[|;]/).map((s) => s.trim()).filter(Boolean);
  const dims = parts.map((p) => {
    const m = p.match(/^([A-Za-z][A-Za-z0-9_ -]*?)(?:\s*:|\s*—|\s+-{1,2}\s)\s*(.+)$/);
    const key = (m ? m[1] : p).trim().toUpperCase().replace(/[\s-]+/g, "_");
    return { key, description: m ? m[2].trim() : "" };
  });
  if (dims.length < 2 || dims.length > 8) throw new Error("give 2 to 8 dimensions, separated by | (got " + dims.length + ")");
  if (new Set(dims.map((d) => d.key)).size !== dims.length) throw new Error("dimension names must be different");
  return dims;
}

export function buildPrompt(task, artifact, dims, bar) {
  return [
    "You are one of several independent judges from different AI labs. Evaluate the delivered work strictly against the task.",
    "", "## Task, audience and acceptance criteria", task,
    "", "## Dimensions (score each 1 to 10)", ...dims.map((d) => "- " + d.key + (d.description ? ": " + d.description : "")),
    "", "Scale: 9-10 exceptional, 7-8 solid, 5-6 material weaknesses, 3-4 poor, 1-2 failed. The bar to pass is " + bar + " on every dimension.",
    "Cite concrete evidence (a section, line or quote) for every score. Judge substance, not formatting. Do not reward length.",
    "", "Reply with JSON only, exactly these keys:",
    '{"scores":{' + dims.map((d) => '"' + d.key + '":{"score":<1-10>,"feedback":"<evidence>"}').join(",") + '},"strongest":"<one specific strength>","weakest":"<one specific gap>","improvements":["<location: change, why>", "... up to 10, most important first"]}',
    "", "## The delivered work", artifact,
  ].join("\n");
}

export function parseVerdict(text, dims) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, error: "no JSON in the reply" };
  let v;
  try { v = JSON.parse(m[0]); } catch { return { ok: false, error: "malformed JSON in the reply" }; }
  const scores = {};
  for (const d of dims) {
    const raw = v.scores?.[d.key];
    const n = Number(typeof raw === "object" && raw ? raw.score : raw);
    if (!Number.isFinite(n) || n < 1 || n > 10) return { ok: false, error: "missing or invalid score for " + d.key };
    scores[d.key] = { score: n, feedback: String(raw?.feedback || "") };
  }
  return { ok: true, scores, strongest: String(v.strongest || ""), weakest: String(v.weakest || ""), improvements: Array.isArray(v.improvements) ? v.improvements.map(String).slice(0, 10) : [] };
}

export function aggregate(judges, dims, bar) {
  const complete = judges.length > 0 && judges.every((j) => j.ok);
  const exact = {};
  for (const d of dims) {
    const vals = judges.filter((j) => j.ok).map((j) => j.scores[d.key].score);
    exact[d.key] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }
  const round = (n) => (n == null ? null : Math.round(n * 100) / 100);
  const means = Object.fromEntries(Object.entries(exact).map(([k, v]) => [k, round(v)]));
  const overall = complete ? round(Object.values(exact).reduce((a, b) => a + b, 0) / dims.length) : null;
  const failing = dims.filter((d) => exact[d.key] == null || exact[d.key] < bar).map((d) => d.key);
  return { complete, means, overall, pass: complete && failing.length === 0, failing };
}

export function compareBaseline(current, prior) {
  if (!current.aggregate.complete || !prior?.aggregate?.complete) return { status: "regression", reason: "a panel was incomplete, so the runs cannot be compared" };
  const keys = (r) => (r.dimensions || []).map((d) => d.key).sort().join(",");
  const panelOf = (r) => (r.judges || []).map((j) => j.judge).sort().join(",");
  if (current.task !== prior.task || panelOf(current) !== panelOf(prior)) return { status: "regression", reason: "the runs used a different task or a different panel of judges, so they cannot be compared; rerun the baseline with the same ones" };
  if (keys(current) !== keys(prior) || current.bar !== prior.bar) return { status: "regression", reason: "the runs used different dimensions or bars, so they cannot be compared; rerun the baseline with the same ones" };
  const drops = Object.keys(current.aggregate.means).filter((k) => prior.aggregate.means[k] != null && prior.aggregate.means[k] - current.aggregate.means[k] > 0.5);
  if (current.aggregate.overall < prior.aggregate.overall) return { status: "regression", reason: "overall fell from " + prior.aggregate.overall + " to " + current.aggregate.overall, drops };
  if (drops.length) return { status: "regression", reason: "fell by more than 0.5: " + drops.join(", "), drops };
  return { status: "forward", reason: "overall " + prior.aggregate.overall + " to " + current.aggregate.overall + ", no dimension fell by more than 0.5" };
}

export async function evaluate({ task, files, dimensions = DEFAULT_DIMENSIONS, judges, bar = 7, maxChars = MAX_CHARS, roster, env = process.env, ask = askModel }) {
  if (!(Number.isFinite(bar) && bar >= 1 && bar <= 10)) throw new Error("--bar must be a number from 1 to 10");
  if (!(Number.isInteger(maxChars) && maxChars > 0 && maxChars <= HARD_MAX_CHARS)) throw new Error("--max-chars must be a whole number up to " + HARD_MAX_CHARS);
  if (!task || task.trim().length < 20) throw new Error("describe the task, its audience and acceptance criteria in --task (at least a sentence)");
  if (!files?.length) throw new Error("name the file or files to evaluate with --output");
  const dims = parseDimensions(dimensions);
  const artifact = files.map((f) => "### File: " + f + "\n\n" + readFileSync(f, "utf8")).join("\n\n");
  if (artifact.length > maxChars) throw new Error("the work is " + artifact.length + " characters, over the " + maxChars + "-character cap for one run (each judge is a paid call); evaluate a smaller part, or raise --max-chars after the user agrees");
  const r = roster || loadRoster({ env });
  const members = judges?.length ? judges.map((id) => { if (!Object.hasOwn(r.models, id)) throw new Error("not in the model roster: " + id); return { id, ...r.models[id] }; }) : panel(r);
  if (members.length > MAX_JUDGES) throw new Error("at most " + MAX_JUDGES + " judges in one run (each is a paid call); name fewer with --judges");
  if (new Set(members.map((m) => m.provider)).size < 2) throw new Error("the panel needs models from at least two labs");
  if (ask === askModel) {
    const keys = checkEnv([...new Set(members.map((m) => KEY_FOR[m.provider] || "XAI_API_KEY"))], { env });
    if (!keys.ok) throw new Error("missing API key for the panel: " + keys.missing.join(", ") + "; set it, or name judges whose keys you have with --judges (nothing was sent)");
  }
  const prompt = buildPrompt(task, artifact, dims, bar);
  const settled = await Promise.allSettled(members.map((m) => ask(m.id, prompt, { roster: r, env, maxTokens: 6000, retries: 0 })));
  const results = settled.map((s, i) => {
    const m = members[i];
    const reply = s.status === "fulfilled" ? s.value : { ok: false, error: String(s.reason?.message || s.reason) };
    if (!reply.ok) return { judge: m.id, label: m.label, provider: m.provider, ok: false, refused: Boolean(reply.refused), error: reply.refused ? "declined: " + reply.reason : reply.error };
    const v = parseVerdict(reply.text, dims);
    return { judge: m.id, label: m.label, provider: m.provider, served: reply.served || "unknown", ...v };
  });
  const agg = aggregate(results, dims, bar);
  return {
    task, bar, dimensions: dims,
    artifact: { files, characters: artifact.length, sha256: createHash("sha256").update(artifact).digest("hex") },
    judges: results, aggregate: agg,
    top_fixes: results.filter((j) => j.ok).flatMap((j) => j.improvements.slice(0, 3).map((t) => j.label + ": " + t)),
  };
}

function writeSafely(path, data) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const tmp = path + ".tmp-" + process.pid;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const all = (k) => args.flatMap((a, i) => (a === k ? [args[i + 1]] : []));
  const task = get("--task");
  const files = all("--output").flatMap((v) => v.split(",")).filter(Boolean);
  if (!task || !files.length) {
    console.error('usage: eval.mjs --task "<task, audience, acceptance criteria>" --output <file> [--output <file>] [--dimensions "KEY: what it means|..."] [--judges id,id,id] [--bar 7] [--receipt receipt.json] [--baseline prior.json] [--max-chars n]');
    process.exit(4);
  }
  const baselinePath = get("--baseline");
  let prior;
  if (baselinePath) {
    if (!existsSync(baselinePath)) throw new Error("baseline receipt not found: " + baselinePath);
    prior = JSON.parse(readFileSync(baselinePath, "utf8"));
  }
  const receipt = await evaluate({ task, files, dimensions: get("--dimensions") || DEFAULT_DIMENSIONS, judges: get("--judges")?.split(",").map((s) => s.trim()).filter(Boolean), bar: Number(get("--bar") || 7), maxChars: Number(get("--max-chars") || MAX_CHARS) });
  if (prior) receipt.baseline = { file: baselinePath, ...compareBaseline(receipt, prior) };
  receipt.finished_at = new Date().toISOString();
  const out = get("--receipt");
  if (out) writeSafely(out, JSON.stringify(receipt, null, 2) + "\n");
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.baseline?.status === "regression") process.exit(2);
  process.exit(receipt.aggregate.pass ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(4); });
}
