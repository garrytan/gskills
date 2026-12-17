#!/usr/bin/env node
// Writes .github/ISSUE_TEMPLATE/wrong-skill.yml, the public form for "the wrong skill
// was shown". It asks for an invented example and fixed public fields only.
// --check exits 1 when the committed file differs.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SKILL_DISPLAY_NAMES } from "../../lib/install/skills.mjs";

export const FORM = ".github/ISSUE_TEMPLATE/wrong-skill.yml";
export const LAST_LINE = "Use invented text; never paste real messages.";
export const FIELDS = ["harness", "gskills_version", "gbrain_version", "level", "sets", "what_happened", "skills_shown", "skill_expected", "block_reason", "example", "invented"];
export const FREE_TEXT = ["gskills_version", "gbrain_version", "example"];
export const BLOCK_REASONS = ["ack", "no_match", "filtered", "weak_top_match", "deduped", "paced", "budget_exhausted", "shadow", "error"];

const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

export function buildForm({ text }) {
  const sets = json(text("sets.json") ?? "")?.sets ?? {};
  const optional = Object.keys(sets).filter((s) => s !== "default");
  const ours = [...new Set(Object.values(sets).flatMap((s) => s?.skills ?? []))].sort();
  const gbrain = Object.entries(json(text("coverage/gbrain-skills.json") ?? "")?.skills ?? {}).filter(([, v]) => v?.disposition === "keep").map(([k]) => k).filter((k) => !ours.includes(k)).sort();
  const formatOwn = (k) => (Object.hasOwn(SKILL_DISPLAY_NAMES, k) ? k + " (" + SKILL_DISPLAY_NAMES[k] + ")" : k);
  const skills = [...ours.map(formatOwn), ...gbrain.map((k) => k + " (GBrain)"), "a gstack skill", "a skill not listed here"];
  const body = [
    { type: "markdown", attributes: { value: "Thanks for telling us. This form is public: anyone can read what you write here, and an edit doesn't remove it from the issue's history.\n\nSo it asks only for an **invented example** and a few public fields. Please don't paste or attach GBrain's resolver output (`gbrain skills resolve`, with or without `--json`), a session transcript, a screenshot of a session, or anything from your brain: they carry the words of your real messages, the titles and contents of your notes, and the names of people you know. The resolver matches words, so a made-up message that shares the words that mattered usually shows the same problem." } },
    { type: "dropdown", id: "harness", attributes: { label: "Harness", options: ["Claude Code", "Codex", "Both"] }, validations: { required: true } },
    { type: "input", id: "gskills_version", attributes: { label: "gskills version", description: "The version number from the first line of `gskills status`, and nothing else." }, validations: { required: true } },
    { type: "input", id: "gbrain_version", attributes: { label: "GBrain version", description: "The version number from `gbrain --version`, and nothing else.", placeholder: "0.60.769.0" }, validations: { required: true } },
    { type: "dropdown", id: "level", attributes: { label: "gskills level", description: "`gskills level` prints it.", options: ["0", "1", "2", "3"] }, validations: { required: true } },
    { type: "dropdown", id: "sets", attributes: { label: "Optional sets you added", description: "`gskills sets` shows which are installed. Leave it empty if you added none.", multiple: true, options: optional } },
    { type: "dropdown", id: "what_happened", attributes: { label: "What went wrong", options: ["The wrong skill was shown", "No skill was shown", "A skill was shown when none was needed"] }, validations: { required: true } },
    { type: "dropdown", id: "skills_shown", attributes: { label: "Skills shown", description: "Claude Code shows gskills' skills as gsk:<name>; pick the name after gsk:. Leave it empty if none was shown.", multiple: true, options: skills } },
    { type: "dropdown", id: "skill_expected", attributes: { label: "Skill you expected", options: ["no skill was needed", ...skills] }, validations: { required: true } },
    { type: "dropdown", id: "block_reason", attributes: { label: "block_reason", description: "Only if you ran `gbrain skills resolve ... --json` on your invented example: the value of its block_reason field. Don't paste the rest of the output.", options: [...BLOCK_REASONS, "a value not listed here"] } },
    { type: "textarea", id: "example", attributes: { label: "An invented example", description: "Make up a message like the one that went wrong, with made-up names, companies, places and dates, and check that it still shows the problem. If you can't make one that does, say that instead of using the real message.", placeholder: "Turn the notes from Example Co's board call into a PDF", render: "text" }, validations: { required: true } },
    { type: "checkboxes", id: "invented", attributes: { label: "Before you submit", options: [{ label: "My example is made up, and I pasted or attached no resolver output, session text, screenshot or brain content.", required: true }] } },
    { type: "markdown", attributes: { value: LAST_LINE } },
  ];
  for (const el of body) {
    if (el.type !== "markdown" && !FIELDS.includes(el.id)) throw new Error(FORM + ": field " + el.id + " is not on the allowed list");
    if (el.type === "dropdown" && !el.attributes.options.length) throw new Error(FORM + ": the " + el.id + " list is empty, and GitHub refuses a dropdown with no options");
  }
  return { name: "Wrong skill shown, or no skill shown", description: "GBrain's resolver showed the wrong skill, or none, for a request. Uses an invented example only.", title: "Wrong skill: ", body };
}

function yaml(value, indent) {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) return value.map((v) => pad + "- " + (typeof v === "object" ? yaml(v, indent + 2).trimStart() : scalar(v))).join("\n");
  return Object.entries(value).map(([k, v]) => {
    if (v !== null && typeof v === "object") return pad + k + ":\n" + yaml(v, indent + 2);
    return pad + k + ": " + scalar(v);
  }).join("\n");
}

const scalar = (v) => (typeof v === "string" ? JSON.stringify(v) : String(v));

export function renderForm(ctx) {
  return "# Generated by node tools/issue-form/build.mjs from sets.json and coverage/gbrain-skills.json. Edit those or the generator, then run it again.\n" + yaml(buildForm(ctx), 0) + "\n";
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const want = renderForm({ text: (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null) });
  const path = join(root, FORM);
  if (argv.includes("--check")) {
    const have = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (have === want) { console.error(FORM + " matches the tree"); return 0; }
    console.error(FORM + (have == null ? " is missing" : " is out of date") + "; run: node tools/issue-form/build.mjs");
    return 1;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, want);
  console.error("wrote " + FORM);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
