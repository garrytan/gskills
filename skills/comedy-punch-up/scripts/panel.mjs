#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { askModel, loadRoster, panel } from "../../../lib/models.mjs";

const KEY = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY" };
const hasKey = (env, provider) => typeof env?.[KEY[provider]] === "string" && env[KEY[provider]].trim().length > 0;
export const POINTS = { LAUGH: 2, SMILE: 1, FLAT: 0, CONFUSED: -1 };
export const PERSONAS = {
  enthusiast: "ENTHUSIAST: supportive and easily amused, but honest. You laugh out loud only when something truly surprises you.",
  skeptic: "SKEPTIC: a comedy-club regular who has heard everything. Anything familiar, predictable or machine-sounding is FLAT.",
  overthinker: "OVERTHINKER: literal-minded. Mark CONFUSED whenever you think \"wait, but actually\", and say why.",
  target: "TARGET AUDIENCE: a member of the audience named below, scrolling past. Would you share it, screenshot it, or wince? Say which.",
};
export const PAIRS = [["enthusiast", "skeptic"], ["overthinker", "target"]];

const METADATA_HEADER = /^\s*(?:#+\s|(?:FACTS|NEVER|AUDIENCE|GOAL|BRIEF|NOTES|CONTEXT|TOPIC|FORMAT|VOICE|TRUE OBSERVATION)\s*:)/i;

export function parseJokes(text) {
  const normalized = String(text).replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "");
  const jokes = [];
  let closed = false;
  let inMeta = false;
  for (const line of normalized.split("\n")) {
    const m = line.match(/^\s*\[J(\d+)\]\s*(.+)$/);
    if (m) {
      jokes.push({ id: "J" + m[1], text: m[2].trim() });
      closed = false;
      inMeta = false;
      continue;
    }
    if (!jokes.length) continue;
    if (/^---/.test(line)) break;
    if (METADATA_HEADER.test(line)) {
      inMeta = true;
      closed = true;
      continue;
    }
    if (inMeta) continue;
    if (!line.trim()) {
      closed = true;
      continue;
    }
    if (!closed) jokes[jokes.length - 1].text += " " + line.trim();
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
    "J1: <choose ONE of LAUGH, SMILE, FLAT, or CONFUSED> - <15 words or fewer on why>",
    "(one line per joke)",
    "Best: Jx  Worst: Jy",
  ].filter((l) => l !== "").join("\n");
}

function matchPersonaHeading(raw, pair) {
  const cleaned = raw.replace(/\*+/g, "").replace(/\([^)]*\)/g, "").trim().toLowerCase();
  if (pair.includes("target") && /^(?:persona\s*\d+\s*[.:)-]?\s*)?(?:target(?:\s+audience)?|audience)\b/.test(cleaned)) {
    return "target";
  }
  const nonTarget = pair.filter((p) => p !== "target" && cleaned.includes(p));
  if (nonTarget.length === 1) return nonTarget[0];
  if (nonTarget.length === 0 && pair.includes("target") && /\b(?:target|audience)\b/.test(cleaned)) return "target";
  return null;
}

export function parseReactions(text, pair) {
  const out = Object.fromEntries(pair.map((p) => [p, {}]));
  const conflicts = Object.fromEntries(pair.map((p) => [p, new Set()]));
  let current = null;
  for (const line of String(text).replace(/\r\n/g, "\n").split("\n")) {
    const h = line.match(/^#+\s*(.+)$/) || line.match(/^\s*(?:\d+[.)]\s*)?\*\*([^*]+)\*\*\s*:?\s*$/);
    if (h) {
      const matched = matchPersonaHeading(h[1], pair);
      if (matched || /^#+\s/.test(line)) {
        current = matched;
        continue;
      }
    }
    const m = line.match(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?\**\s*\[?(J\d+)\]?\s*\**\s*[:.-]?\s*\**\s*(LAUGH|SMILE|FLAT|CONFUSED)\b(.*)$/i);
    if (m && current) {
      const id = m[1].toUpperCase();
      const mark = m[2].toUpperCase();
      const rest = m[3] || "";
      // Reject echoed ballot templates like "LAUGH | SMILE | FLAT | CONFUSED"
      if (/^\s*\*\*\s*\||^\s*\|\s*(?:LAUGH|SMILE|FLAT|CONFUSED)\b/i.test(rest) || /\b(?:LAUGH|SMILE|FLAT|CONFUSED)\s*(?:\||\/)\s*(?:LAUGH|SMILE|FLAT|CONFUSED)\b/i.test(line)) {
        continue;
      }
      if (conflicts[current].has(id)) continue;
      if (out[current][id] && out[current][id] !== mark) {
        delete out[current][id];
        conflicts[current].add(id);
      } else {
        out[current][id] = mark;
      }
    }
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
    if (!hasKey(env, m.provider) || picked.some((p) => p.provider === m.provider)) continue;
    picked.push(m);
  }
  return picked;
}

export const LIMITS = { jokes: 12, jokeChars: 400, audienceChars: 200, outputTokens: 4000 };

export function planPanel(jokes, { audience, models, env = process.env, roster } = {}) {
  if (!jokes.length) return { ok: false, error: "no jokes found; write them as lines starting [J1], [J2] ..." };
  const seenIds = new Set();
  const duplicateIds = new Set();
  for (const j of jokes) {
    if (seenIds.has(j.id)) duplicateIds.add(j.id);
    seenIds.add(j.id);
  }
  if (duplicateIds.size) return { ok: false, error: "duplicate joke id(s): " + [...duplicateIds].join(", ") + "; give each joke a unique [Jn] id" };
  if (jokes.length > LIMITS.jokes) return { ok: false, error: "at most " + LIMITS.jokes + " jokes per round" };
  const long = jokes.filter((j) => j.text.length > LIMITS.jokeChars).map((j) => j.id);
  if (long.length) return { ok: false, error: "jokes over " + LIMITS.jokeChars + " characters: " + long.join(", ") + "; tighten them first" };
  if (audience && audience.length > LIMITS.audienceChars) return { ok: false, error: "the audience description is over " + LIMITS.audienceChars + " characters" };
  const r = roster || loadRoster({ env });
  let chosen;
  if (models !== undefined) {
    if (!Array.isArray(models) || !models.length) return { ok: false, error: "--models must name one or two valid model IDs" };
    if (models.length > 2) return { ok: false, error: "at most two models per round; each one is a paid call" };
    const unknown = models.filter((id) => !Object.hasOwn(r.models, id));
    if (unknown.length) return { ok: false, error: "not in the model roster: " + unknown.join(", ") };
    chosen = models.map((id) => ({ id, ...r.models[id] }));
    if (chosen.length === 2 && chosen[0].provider === chosen[1].provider) return { ok: false, error: "the two models must come from different labs; two models from one lab can't check each other" };
    const keyless = chosen.filter((m) => !hasKey(env, m.provider)).map((m) => m.id);
    if (keyless.length) return { ok: false, error: "no API key set for " + keyless.join(", ") };
  } else chosen = pickPanel(panel(r), env);
  if (!chosen.length) return { ok: false, error: "no panel model has an API key set; set one of " + Object.values(KEY).join(", ") };
  const clash = chosen.find((m) => r.roles && Object.hasOwn(r.roles, m.id) && r.roles[m.id] !== m.id);
  if (clash) return { ok: false, error: "the roster has a role named " + clash.id + ", the same as a model, so the call would go to " + r.roles[clash.id] + "; rename the role or the model" };
  const pairs = chosen.length === 2 ? PAIRS : [[...PAIRS[0], ...PAIRS[1]]];
  const calls = pairs.map((pair, i) => ({ model: chosen[i].id, provider: chosen[i].provider, personas: pair, prompt: panelPrompt(pair, jokes, audience) }));
  return { ok: true, calls, roster: r, confirmable: new Set(chosen.map((m) => m.provider)).size === 2, max_output_tokens_per_call: LIMITS.outputTokens };
}

const safeError = (v) => {
  if (v.ok) return undefined;
  if (v.refused) return "refused";
  if (v.truncated) return "reply too long";
  if (v.status) return "HTTP " + v.status;
  if (typeof v.error === "string" && (/^HTTP \d{3}$/.test(v.error) || /^no response within \d+ ms$/.test(v.error))) return v.error;
  return "request failed";
};

export async function runPanel(jokes, { audience, models, env = process.env, roster, ask = askModel } = {}) {
  const plan = planPanel(jokes, { audience, models, env, roster });
  if (!plan.ok) return plan;
  const settled = await Promise.allSettled(plan.calls.map((c) => ask(c.model, c.prompt, { roster: plan.roster, env, maxTokens: LIMITS.outputTokens, retries: 0 })));
  const reactions = {};
  const replies = settled.map((s, i) => {
    const v = s.status === "fulfilled" ? s.value : { ok: false };
    const c = plan.calls[i];
    let parsedMarks = 0;
    if (v.ok) {
      const parsed = parseReactions(v.text, c.personas);
      Object.assign(reactions, parsed);
      for (const p of c.personas) parsedMarks += Object.keys(parsed[p] || {}).length;
    }
    return { model: c.model, provider: c.provider, personas: c.personas, ok: Boolean(v.ok), refused: Boolean(v.refused), parsed_marks: parsedMarks, text: v.ok ? v.text : "", error: safeError(v) };
  });
  const answered = replies.filter((x) => x.ok);
  const scoredReplies = answered.filter((x) => x.parsed_marks > 0);
  const confirmed = new Set(scoredReplies.map((x) => x.provider)).size === 2;
  const unscored = answered.length > 0 && scoredReplies.length === 0;
  const scores = scoreJokes(jokes, reactions).map((sc) => (confirmed ? sc : { ...sc, landed: false }));
  return {
    ok: scoredReplies.length > 0,
    unscored,
    single_model: !confirmed,
    unconfirmed: !confirmed,
    replies,
    scores,
  };
}

export function parseCliArgs(args) {
  const USAGE = "usage: panel.mjs <jokes.md> (--dry-run | --out <dir>) [--audience text] [--models id,id] [--allow-unconfirmed]";
  const file = args[0];
  if (!file || file.startsWith("--") || file === "-h") return { error: USAGE };
  const opts = { file, dryRun: false, allowUnconfirmed: false, out: undefined, audience: undefined, models: undefined };
  const VALUE_FLAGS = new Set(["--out", "--audience", "--models"]);
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") { opts.dryRun = true; continue; }
    if (a === "--allow-unconfirmed") { opts.allowUnconfirmed = true; continue; }
    if (VALUE_FLAGS.has(a)) {
      const val = args[i + 1];
      if (!val || !val.trim() || val.startsWith("--")) return { error: a + " requires a value\n" + USAGE };
      if (a === "--out") opts.out = val.trim();
      else if (a === "--audience") opts.audience = val;
      else if (a === "--models") {
        const parts = val.split(",").map((x) => x.trim());
        if (parts.some((x) => !x)) return { error: "--models must be a comma-separated list of non-empty model IDs\n" + USAGE };
        opts.models = parts;
      }
      i++;
      continue;
    }
    return { error: "unknown option: " + a + "\n" + USAGE };
  }
  return { opts };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error) { console.error(parsed.error); process.exit(2); }
  const { file, dryRun, allowUnconfirmed, out, audience, models } = parsed.opts;
  const jokes = parseJokes(readFileSync(file, "utf8"));
  if (dryRun) {
    const plan = planPanel(jokes, { audience, models });
    const { roster, ...shown } = plan;
    console.log(JSON.stringify(shown, null, 2));
    process.exit(plan.ok ? 0 : 1);
  }
  if (!out) { console.error("--out <dir> is required"); process.exit(2); }
  if (existsSync(out) && readdirSync(out).length) { console.error(out + " already has files; pass a new --out folder so earlier rounds are kept"); process.exit(2); }
  const prePlan = planPanel(jokes, { audience, models });
  if (!prePlan.ok) { console.error(prePlan.error); process.exit(1); }
  if (!prePlan.confirmable && !allowUnconfirmed) {
    console.error("panel is not confirmable: at least two API keys from different labs are required (" + Object.values(KEY).join(", ") + "); pass --allow-unconfirmed only if you explicitly want unconfirmed single-lab feedback");
    process.exit(1);
  }
  mkdirSync(out, { recursive: true, mode: 0o700 });
  chmodSync(out, 0o700);
  const result = await runPanel(jokes, { audience, models });
  (result.replies || []).forEach((r, i) => {
    if (r.text) writeFileSync(join(out, i + 1 + "-" + r.model.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) + ".md"), r.text, { mode: 0o600, flag: "wx" });
  });
  const summary = { ...result, replies: (result.replies || []).map(({ text, ...rest }) => rest) };
  writeFileSync(join(out, "scores.json"), JSON.stringify(summary, null, 2), { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify(summary, null, 2));
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
