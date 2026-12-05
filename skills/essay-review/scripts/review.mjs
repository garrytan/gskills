#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { askModel, loadRoster, panel } from "../../../lib/models.mjs";

const KEY = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY" };

export function pickReviewers(models, env = process.env, n = 2) {
  const picked = [];
  for (const m of models) {
    if (picked.length === n) break;
    if (!env[KEY[m.provider]]) continue;
    if (picked.some((p) => p.provider === m.provider)) continue;
    picked.push(m);
  }
  return picked;
}

export function reviewPrompt(essay, venue) {
  return [
    "You are reviewing an essay before it is published" + (venue ? " for " + venue : "") + ". Your job is to find every problem a careful, skeptical reader would find, so the writer can fix it first.",
    "",
    "Report, with the exact passage quoted for each item:",
    "1. FACTUAL ERRORS: what the essay says, what is actually true, and a source if you know one. Say so when you are unsure; never invent a source.",
    "2. WEAK ARGUMENTS: reasoning that does not follow, straw men, false equivalences, overgeneralisations; why it is weak and how a critic would use it.",
    "3. QUOTE RISKS: lines a hostile reader could quote out of context, and what they would say.",
    "4. MISSING CONTEXT: counterarguments or nuance that would make the essay stronger if addressed.",
    "5. PROSE: sentences that are unclear, redundant or easy to misread.",
    "",
    "Be direct and specific. Do not rewrite the essay, and do not suggest softening a claim that is correct.",
    "",
    "ESSAY:",
    essay,
  ].join("\n");
}

export function reviewFile(index, modelId) {
  return String(index + 1) + "-" + String(modelId).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80) + ".md";
}

export async function runReview(essay, { venue, models, env = process.env, roster, ask = askModel } = {}) {
  const r = roster || loadRoster({ env });
  let reviewers;
  if (models?.length) {
    if (models.length > 2) return { ok: false, error: "at most two models per run; each one is a paid call", reviews: [] };
    const unknown = models.filter((id) => !Object.hasOwn(r.models, id));
    if (unknown.length) return { ok: false, error: "not in the model roster: " + unknown.join(", "), reviews: [] };
    reviewers = models.map((id) => ({ id, ...r.models[id] }));
  } else reviewers = pickReviewers(panel(r), env);
  if (reviewers.length === 0) return { ok: false, error: "no panel model has an API key set; set one of " + Object.values(KEY).join(", "), reviews: [] };
  const prompt = reviewPrompt(essay, venue);
  const settled = await Promise.allSettled(reviewers.map((m) => ask(m.id, prompt, { roster: r, env, maxTokens: 12000 })));
  const reviews = settled.map((s, i) => {
    const m = reviewers[i];
    const v = s.status === "fulfilled" ? s.value : { ok: false, error: String(s.reason?.message || s.reason) };
    return { model: m.id, label: m.label, provider: m.provider, ok: Boolean(v.ok), refused: Boolean(v.refused), text: v.text || "", error: v.ok ? undefined : v.reason || v.error };
  });
  const answered = reviews.filter((x) => x.ok).length;
  return { ok: answered > 0, single_model: answered === 1, reviews };
}

async function main() {
  const args = process.argv.slice(2);
  const file = args[0];
  const opt = (k) => { const i = args.indexOf(k); return i > 0 ? args[i + 1] : undefined; };
  if (!file) { console.error("usage: review.mjs <draft.md> [--out dir] [--venue text] [--models id,id]"); process.exit(2); }
  const out = opt("--out") || "review";
  if (existsSync(out) && readdirSync(out).length) { console.error(out + " already has files; pass a new --out folder so earlier reviews are kept"); process.exit(2); }
  const models = opt("--models")?.split(",").map((x) => x.trim()).filter(Boolean);
  const result = await runReview(readFileSync(file, "utf8"), { venue: opt("--venue"), models });
  mkdirSync(out, { recursive: true });
  const files = result.reviews.map((r, i) => (r.text ? join(out, reviewFile(i, r.model)) : null));
  result.reviews.forEach((r, i) => { if (files[i]) writeFileSync(files[i], r.text); });
  const summary = { ...result, reviews: result.reviews.map(({ text, ...rest }, i) => ({ ...rest, file: files[i] })) };
  writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
