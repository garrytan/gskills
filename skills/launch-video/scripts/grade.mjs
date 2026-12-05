#!/usr/bin/env node
// Grade a launch video script, or the evidence pulled from a finished video, on two models from different labs.
// With no --run it previews the exact prompt, models and frames and prints an approval code, with no paid call;
// --run --approve <code> makes the two calls, and refuses if anything that would be sent changed since that preview.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { askModel, loadRoster, panel } from "../../../lib/models.mjs";

export const RULES = [
  ["hook", "The payoff is on screen in the first three seconds: what the viewer gets, shown, not a logo, a name or an introduction."],
  ["shown", "The product is seen working; it doesn't feel like narrated slides or stock footage."],
  ["change", "It says what changes for the viewer, not a list of what the product has."],
  ["earned", "Every shot makes you want the next one; nothing could be cut without loss."],
  ["curious", "It leaves the viewer wanting more instead of explaining every feature."],
  ["order", "The order is clear: hook, the problem, the product, proof, the ask."],
  ["proof", "There is something real: a live demo, a real user or the maker on camera, not only polished animation."],
  ["want", "The reaction it aims for is 'I want to try this', not 'nice editing'."],
  ["ask", "It ends on one specific ask that the video has earned, not a bare 'sign up'."],
  ["turn", "At least one change of pace or tone re-grabs attention part way through."],
];
export const FLOORS = ["hook", "proof"];
const KEY = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY" };
const MAX_CHARS = 20000, MAX_FRAMES = 8, MAX_FRAME_BYTES = 3.5 * 1024 * 1024, MAX_TOTAL_FRAME_BYTES = 13 * 1024 * 1024;

export function prompt(evidence, kind) {
  return [
    "You are grading a product launch video " + (kind === "video" ? "from evidence pulled out of the finished video: a timestamped transcript, notes on what is on screen, and frames attached as images" : "from its script or storyboard") + ".",
    "Score each rule from 0 to 10. Quote the evidence for every score (a timestamp, an on-screen line or a shot). A rule with no evidence for it scores 0 and says 'no evidence'. When what is said and what is shown disagree, score the weaker one, and judge 'hook' and 'proof' on what is shown.",
    "Be blunt: a weak video gets low scores.",
    "",
    "Rules:",
    ...RULES.map(([id, text]) => "- " + id + ": " + text),
    "",
    "Reply with only a JSON object: {\"scores\": {\"<rule id>\": {\"score\": <0-10>, \"evidence\": \"...\"}}, \"mismatches\": [\"places where the words and the picture disagree\"], \"fix\": \"the one change that would help most\"}",
    "",
    "Material:",
    evidence,
  ].join("\n");
}

export function pickModels(models, env = process.env) {
  const picked = [];
  for (const m of models) {
    if (picked.length === 2) break;
    if (env[KEY[m.provider]] && !picked.some((p) => p.provider === m.provider)) picked.push(m);
  }
  return picked;
}

export function spread(files, n = MAX_FRAMES) {
  if (files.length <= n) return files;
  if (n <= 0) return [];
  if (n === 1) return [files[files.length - 1]];
  return Array.from({ length: n }, (_, i) => files[Math.round((i * (files.length - 1)) / (n - 1))]);
}

// Every opening frame (a_*) goes, up to n; the slots left are spread over the rest, in number order (b_2 before b_10).
export function pickFrames(names, n = MAX_FRAMES) {
  const sorted = [...names].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const opening = sorted.filter((f) => f.startsWith("a_"));
  const rest = sorted.filter((f) => !f.startsWith("a_"));
  return opening.length >= n ? spread(opening, n) : [...opening, ...spread(rest, n - opening.length)];
}

// The code a preview prints and --run must repeat: a hash of the prompt, each model and its provider, and every frame's bytes.
export function approvalCode(text, models, images) {
  const h = createHash("sha256").update(JSON.stringify({ prompt: text, models }));
  for (const i of images) h.update(i.data);
  return h.digest("hex").slice(0, 12);
}

export function plan({ evidenceFile, framesDir, env = process.env, roster }) {
  if (!evidenceFile || !existsSync(evidenceFile)) return { ok: false, error: "give the script, or the evidence file for a finished video, with --evidence" };
  const evidence = readFileSync(evidenceFile, "utf8");
  if (evidence.length > MAX_CHARS) return { ok: false, error: "the material is over " + MAX_CHARS + " characters; trim it to the script or the key beats" };
  if (framesDir && !existsSync(framesDir)) return { ok: false, error: "no folder at " + framesDir };
  const frames = framesDir ? pickFrames(readdirSync(framesDir).filter((f) => /\.(png|jpe?g)$/i.test(f))).map((f) => join(framesDir, f)) : [];
  if (framesDir && !frames.length) return { ok: false, error: "no PNG or JPEG frames in " + framesDir + "; a finished video can't be graded without them" };
  const r = roster || loadRoster({ env });
  const big = frames.find((f) => statSync(f).size > MAX_FRAME_BYTES);
  if (big) return { ok: false, error: basename(big) + " is over " + MAX_FRAME_BYTES / 1024 / 1024 + " MB, more than some providers take for one image; extract the frames as JPEG with the longer side at most 1280 px, as SKILL.md shows, and preview again" };
  const total = frames.reduce((n, f) => n + statSync(f).size, 0);
  if (total > MAX_TOTAL_FRAME_BYTES) return { ok: false, error: "the frames add up to " + (total / 1024 / 1024).toFixed(1) + " MB, more than one request to every provider can carry (" + MAX_TOTAL_FRAME_BYTES / 1024 / 1024 + " MB); extract them as JPEG or scaled down by the longer side and preview again" };
  const chosen = pickModels(panel(r).filter((m) => !frames.length || m.images), env);
  const clash = chosen.find((m) => r.roles && Object.hasOwn(r.roles, m.id) && r.roles[m.id] !== m.id);
  if (clash) return { ok: false, error: "the roster has a role named " + clash.id + ", the same as a panel model, so a call to it would go to another model; rename the role" };
  if (chosen.length < 2) return { ok: false, error: "needs API keys for two labs in the roster (" + Object.values(KEY).join(", ") + "); one model alone can't check itself" };
  const text = prompt(evidence, frames.length ? "video" : "script");
  const images = frames.map((f) => ({ mediaType: extname(f).toLowerCase() === ".png" ? "image/png" : "image/jpeg", data: readFileSync(f).toString("base64") }));
  const approval = approvalCode(text, chosen.map((m) => m.id + "@" + m.provider), images);
  return { ok: true, kind: frames.length ? "video" : "script", frames, models: chosen.map((m) => m.id), providers: chosen.map((m) => m.provider), calls: 2, retries: 0, sends: { evidence_chars: evidence.length, frames: frames.length }, prompt: text, approval, images, roster: r };
}

export function parseReply(text) {
  const m = /\{[\s\S]*\}/.exec(text || "");
  if (!m) return null;
  let o;
  try { o = JSON.parse(m[0]); } catch { return null; }
  if (!o || typeof o.scores !== "object" || Array.isArray(o.scores) || !o.scores) return null;
  const scores = {};
  for (const [id] of RULES) {
    const entry = o.scores[id];
    if (entry === undefined) continue;
    const score = entry?.score;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 10) return null;
    const evidence = typeof entry.evidence === "string" ? entry.evidence.trim() : "";
    scores[id] = { score: !evidence || /^no evidence/i.test(evidence) ? 0 : score, evidence };
  }
  return { scores, mismatches: Array.isArray(o.mismatches) ? o.mismatches.filter((x) => typeof x === "string") : [], fix: typeof o.fix === "string" ? o.fix : "" };
}

export function combine(replies) {
  const ok = replies.filter(Boolean);
  if (ok.length < 2) return { ok: false, error: "needs a usable reply from both models; got " + ok.length };
  const rules = RULES.map(([id]) => {
    const s = ok.map((r) => Number(r.scores?.[id]?.score ?? 0));
    return { rule: id, scores: s, score: Math.min(...s), split: Math.max(...s) - Math.min(...s) >= 3, evidence: ok.map((r) => r.scores?.[id]?.evidence || "no evidence") };
  });
  const floorFail = rules.filter((r) => FLOORS.includes(r.rule) && r.score < 6).map((r) => r.rule);
  const average = rules.reduce((n, r) => n + r.score, 0) / rules.length;
  const verdict = floorFail.length ? "FAIL" : average >= 7 ? "PASS" : "REWORK";
  return { ok: true, verdict, average: Number(average.toFixed(1)), floor_failures: floorFail, rules, disagreements: rules.filter((r) => r.split).map((r) => r.rule), mismatches: ok.flatMap((r) => r.mismatches || []), fixes: ok.map((r) => r.fix).filter(Boolean) };
}

export async function grade(opts, { ask = askModel, env = process.env } = {}) {
  const p = plan({ ...opts, env });
  if (!p.ok) return p;
  const { images, roster, ...shown } = p;
  if (!opts.run) return { ...shown, preview: true };
  if (!opts.approve) return { ok: false, error: "--run needs --approve <code> from the preview the user said yes to" };
  if (opts.approve !== p.approval) return { ok: false, error: "what would be sent changed since the preview (approved " + opts.approve + ", now " + p.approval + "); preview again and show the user" };
  const replies = await Promise.all(p.models.map((id) => ask(id, p.prompt, { images, maxTokens: 4000, retries: 0, roster, env })));
  const failed = replies.filter((r) => !r.ok).map((r) => r.model + ": " + (r.refused ? "refused" : r.error));
  const out = combine(replies.map((r) => (r.ok ? parseReply(r.text) : null)));
  return { ...out, models: p.models, ...(failed.length ? { failed } : {}) };
}

async function main() {
  const a = process.argv.slice(2);
  const get = (n) => { const i = a.indexOf("--" + n); return i < 0 ? undefined : a[i + 1]; };
  const out = await grade({ evidenceFile: get("evidence"), framesDir: get("frames"), run: a.includes("--run"), approve: get("approve") });
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
