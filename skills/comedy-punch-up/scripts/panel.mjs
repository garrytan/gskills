#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { askModel, loadRoster, panel } from "../../../lib/models.mjs";

const KEY = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY" };
export const POINTS = { LAUGH: 2, SMILE: 1, FLAT: 0, CONFUSED: -1 };
export const PERSONAS = {
  enthusiast: "ENTHUSIAST: supportive and easily amused, but honest. You laugh out loud only when something truly surprises you.",
  skeptic: "SKEPTIC: a comedy-club regular who has heard everything. Anything familiar, predictable or machine-sounding is FLAT.",
  overthinker: "OVERTHINKER: literal-minded. Mark CONFUSED whenever you think \"wait, but actually\", and say why.",
  target: "TARGET AUDIENCE: a member of the audience named below, scrolling past. Would you share it, screenshot it, or wince? Say which.",
};
export const PAIRS = [["enthusiast", "skeptic"], ["overthinker", "target"]];

export function parseJokes(text) {
  const jokes = [];
  for (const line of String(text).split("\n")) {
    const m = line.match(/^\s*\[J(\d+)\]\s*(.+)$/);
    if (m) jokes.push({ id: "J" + m[1], text: m[2].trim() });
    else if (jokes.length && line.trim() && !/^---/.test(line)) jokes[jokes.length - 1].text += " " + line.trim();
    else if (/^---/.test(line)) break;
  }
  return jokes;
}

export function panelPrompt(pair, jokes, audience) {
  return [
    "You are test-audience members reacting to new comedy material. Do not be polite; the writer needs the truth.",
    "Answer as each persona in turn. Score every joke as one persona before you start the next, and do not agree with or build on the other persona.",
    ...pair.map((p, i) => "PERSONA " + (i + 1) + ". " + PERSONAS[p]),
    audience ? "AUDIENCE: " + audience : "",
    "",
    "MATERIAL:",
    ...jokes.map((j) => "[" + j.id + "] " + j.text),
    "",
    "For EACH persona, output exactly:",
    "## <PERSONA NAME>",
    "J1: LAUGH | SMILE | FLAT | CONFUSED - <15 words or fewer on why>",
    "(one line per joke)",
    "Best: Jx  Worst: Jy",
  ].filter((l) => l !== "").join("\n");
}

export function parseReactions(text, pair) {
  const out = Object.fromEntries(pair.map((p) => [p, {}]));
  let current = null;
  for (const line of String(text).split("\n")) {
    const h = line.match(/^#+\s*(.+)$/);
    if (h) {
      const name = h[1].toLowerCase();
      current = pair.find((p) => name.includes(p === "target" ? "target" : p)) || null;
      continue;
    }
    const m = line.match(/^\s*\**\s*(J\d+)\s*\**\s*[:.-]\s*\**\s*(LAUGH|SMILE|FLAT|CONFUSED)\b/i);
    if (m && current) out[current][m[1].toUpperCase()] = m[2].toUpperCase();
  }
  return out;
}

export function scoreJokes(jokes, reactions) {
  return jokes.map((j) => {
    const marks = Object.fromEntries(Object.entries(reactions).map(([p, r]) => [p, r[j.id] || null]));
    const score = Object.values(marks).reduce((s, m) => s + (m ? POINTS[m] : 0), 0);
    const ok = (m) => m === "LAUGH" || m === "SMILE";
    const complete = Object.keys(PERSONAS).every((p) => marks[p]);
    return { id: j.id, text: j.text, marks, score, complete, landed: complete && score >= 4 && ok(marks.skeptic) && ok(marks.target) };
  });
}

export function pickPanel(models, env = process.env) {
  const picked = [];
  for (const m of models) {
    if (picked.length === 2) break;
    if (!env[KEY[m.provider]] || picked.some((p) => p.provider === m.provider)) continue;
    picked.push(m);
  }
  return picked;
}

export const LIMITS = { jokes: 12, jokeChars: 400, audienceChars: 200, outputTokens: 4000 };

export function planPanel(jokes, { audience, models, env = process.env, roster } = {}) {
  if (!jokes.length) return { ok: false, error: "no jokes found; write them as lines starting [J1], [J2] ..." };
  if (jokes.length > LIMITS.jokes) return { ok: false, error: "at most " + LIMITS.jokes + " jokes per round" };
  const long = jokes.filter((j) => j.text.length > LIMITS.jokeChars).map((j) => j.id);
  if (long.length) return { ok: false, error: "jokes over " + LIMITS.jokeChars + " characters: " + long.join(", ") + "; tighten them first" };
  if (audience && audience.length > LIMITS.audienceChars) return { ok: false, error: "the audience description is over " + LIMITS.audienceChars + " characters" };
  const r = roster || loadRoster({ env });
  let chosen;
  if (models?.length) {
    if (models.length > 2) return { ok: false, error: "at most two models per round; each one is a paid call" };
    const unknown = models.filter((id) => !Object.hasOwn(r.models, id));
    if (unknown.length) return { ok: false, error: "not in the model roster: " + unknown.join(", ") };
    chosen = models.map((id) => ({ id, ...r.models[id] }));
    if (chosen.length === 2 && chosen[0].provider === chosen[1].provider) return { ok: false, error: "the two models must come from different labs; two models from one lab can't check each other" };
    const keyless = chosen.filter((m) => !env[KEY[m.provider]]).map((m) => m.id);
    if (keyless.length) return { ok: false, error: "no API key set for " + keyless.join(", ") };
  } else chosen = pickPanel(panel(r), env);
  if (!chosen.length) return { ok: false, error: "no panel model has an API key set; set one of " + Object.values(KEY).join(", ") };
  const clash = chosen.find((m) => r.roles && Object.hasOwn(r.roles, m.id) && r.roles[m.id] !== m.id);
  if (clash) return { ok: false, error: "the roster has a role named " + clash.id + ", the same as a model, so the call would go to " + r.roles[clash.id] + "; rename the role or the model" };
  const pairs = chosen.length === 2 ? PAIRS : [[...PAIRS[0], ...PAIRS[1]]];
  const calls = pairs.map((pair, i) => ({ model: chosen[i].id, provider: chosen[i].provider, personas: pair, prompt: panelPrompt(pair, jokes, audience) }));
  return { ok: true, calls, roster: r, confirmable: new Set(chosen.map((m) => m.provider)).size === 2, max_output_tokens_per_call: LIMITS.outputTokens };
}

const safeError = (v) => (v.ok ? undefined : v.refused ? "refused" : v.truncated ? "reply too long" : v.status ? "HTTP " + v.status : "request failed");

export async function runPanel(jokes, { audience, models, env = process.env, roster, ask = askModel } = {}) {
  const plan = planPanel(jokes, { audience, models, env, roster });
  if (!plan.ok) return plan;
  const settled = await Promise.allSettled(plan.calls.map((c) => ask(c.model, c.prompt, { roster: plan.roster, env, maxTokens: LIMITS.outputTokens, retries: 0 })));
  const replies = settled.map((s, i) => {
    const v = s.status === "fulfilled" ? s.value : { ok: false };
    const c = plan.calls[i];
    return { model: c.model, provider: c.provider, personas: c.personas, ok: Boolean(v.ok), refused: Boolean(v.refused), text: v.ok ? v.text : "", error: safeError(v) };
  });
  const reactions = {};
  for (const rep of replies) if (rep.ok) Object.assign(reactions, parseReactions(rep.text, rep.personas));
  const answered = replies.filter((x) => x.ok);
  const confirmed = new Set(answered.map((x) => x.provider)).size === 2;
  const scores = scoreJokes(jokes, reactions).map((sc) => (confirmed ? sc : { ...sc, landed: false }));
  return { ok: answered.length > 0, single_model: !confirmed, unconfirmed: !confirmed, replies, scores };
}

async function main() {
  const args = process.argv.slice(2);
  const file = args[0];
  const opt = (k) => { const i = args.indexOf(k); return i > 0 ? args[i + 1] : undefined; };
  if (!file || file.startsWith("--")) { console.error("usage: panel.mjs <jokes.md> (--dry-run | --out <dir>) [--audience text] [--models id,id]"); process.exit(2); }
  const models = opt("--models")?.split(",").map((x) => x.trim()).filter(Boolean);
  if (args.includes("--dry-run")) {
    const plan = planPanel(parseJokes(readFileSync(file, "utf8")), { audience: opt("--audience"), models });
    const { roster, ...shown } = plan;
    console.log(JSON.stringify(shown, null, 2));
    process.exit(plan.ok ? 0 : 1);
  }
  const out = opt("--out");
  if (!out) { console.error("--out <dir> is required"); process.exit(2); }
  if (existsSync(out) && readdirSync(out).length) { console.error(out + " already has files; pass a new --out folder so earlier rounds are kept"); process.exit(2); }
  const result = await runPanel(parseJokes(readFileSync(file, "utf8")), { audience: opt("--audience"), models });
  mkdirSync(out, { recursive: true });
  (result.replies || []).forEach((r, i) => { if (r.text) writeFileSync(join(out, i + 1 + "-" + r.model.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) + ".md"), r.text); });
  const summary = { ...result, replies: (result.replies || []).map(({ text, ...rest }) => rest) };
  writeFileSync(join(out, "scores.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
