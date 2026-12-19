#!/usr/bin/env node
// Writes .github/ISSUE_TEMPLATE/wrong-skill.yml, the public form for "the wrong skill
// was shown". It asks for an invented example and fixed public fields only.
// --check exits 1 when the committed file differs.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SKILL_DISPLAY_NAMES } from "../../lib/install/skills.mjs";

export const FORM = ".github/ISSUE_TEMPLATE/wrong-skill.yml";
export const PROPOSAL_FORM = ".github/ISSUE_TEMPLATE/skill-proposal.yml";
export const LAST_LINE = "Use invented text; never paste real messages.";
export const PROPOSAL_LAST_LINE = "Never paste real secrets, private hostnames, or personal data. Report security issues privately via Security Advisories.";
export const FIELDS = ["harness", "gskills_version", "gbrain_version", "level", "sets", "what_happened", "skills_shown", "skill_expected", "block_reason", "example", "invented"];
export const PROPOSAL_FIELDS = ["skill", "gskills_version", "release_commit", "harness", "summary", "repro", "diff", "public_privacy_ack"];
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

export function buildProposalForm() {
  const body = [
    { type: "markdown", attributes: { value: "Share a privacy-screened local improvement to an existing `garrytan/gskills` skill. This issue is **public and permanent**: editing later does not erase edit history.\n\nRun `gskills propose <slug> --summary \"...\"` to screen your diff offline and prefill this form. Maintainers review proposals and rebuild accepted changes internally through the eval-gated pipeline. Report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/garrytan/gskills/security/advisories/new)." } },
    { type: "input", id: "skill", attributes: { label: "Skill slug", description: "Lowercase kebab-case skill name in garrytan/gskills (for example, qr-code).", placeholder: "qr-code" }, validations: { required: true } },
    { type: "input", id: "gskills_version", attributes: { label: "gskills version", description: "Release version or tag recorded on the install.", placeholder: "1.0.0" }, validations: { required: true } },
    { type: "input", id: "release_commit", attributes: { label: "Release commit", description: "Verified release commit SHA your local edit is based on.", placeholder: "abcdef1234567890" }, validations: { required: true } },
    { type: "input", id: "harness", attributes: { label: "Active harnesses and OS", description: "Non-private harness IDs and OS platform (no local paths or hostnames).", placeholder: "claude-code, codex (darwin)" }, validations: { required: false } },
    { type: "textarea", id: "summary", attributes: { label: "What changed and why", description: "Explain the gap you hit and why this change improves the skill." }, validations: { required: true } },
    { type: "textarea", id: "repro", attributes: { label: "Invented reproduction or verification example", description: "Optional made-up example showing the failure or improvement. Never paste real conversations, personal data, or private notes." }, validations: { required: false } },
    { type: "textarea", id: "diff", attributes: { label: "Unified diff", description: "Paste the CommonMark-fenced unified diff from `gskills propose` (never paste credentials, private hosts, or personal paths)." }, validations: { required: true } },
    { type: "checkboxes", id: "public_privacy_ack", attributes: { label: "Before you submit", options: [{ label: "I reviewed the diff and text above and confirmed they contain no credentials, personal data, private URLs or hostnames, or proprietary material.", required: true }, { label: "I understand this issue is public and maintainers evaluate and rebuild accepted improvements internally.", required: true }] } },
    { type: "markdown", attributes: { value: PROPOSAL_LAST_LINE } },
  ];
  for (const el of body) {
    if (el.type !== "markdown" && !PROPOSAL_FIELDS.includes(el.id)) throw new Error(PROPOSAL_FORM + ": field " + el.id + " is not on the allowed list");
    if (el.id === "diff" && el.attributes.render !== undefined) throw new Error(PROPOSAL_FORM + ": diff field must omit render so 4+ backtick fences render cleanly");
  }
  return {
    name: "Propose a skill improvement",
    description: "Share a privacy-screened local improvement to an existing gskills skill (prefilled by gskills propose).",
    title: "[skill-proposal] ",
    labels: ["skill-proposal"],
    body,
  };
}

export function renderForm(ctx) {
  return "# Generated by node tools/issue-form/build.mjs from sets.json and coverage/gbrain-skills.json. Edit those or the generator, then run it again.\n" + yaml(buildForm(ctx), 0) + "\n";
}

export function renderProposalForm() {
  return "# Generated by node tools/issue-form/build.mjs. Edit the generator and run it again.\n" + yaml(buildProposalForm(), 0) + "\n";
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const ctx = { text: (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null) };
  const targets = [
    [FORM, renderForm(ctx)],
    [PROPOSAL_FORM, renderProposalForm()],
  ];
  if (argv.includes("--check")) {
    let exitCode = 0;
    for (const [rel, want] of targets) {
      const filePath = join(root, rel);
      const have = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
      if (have === want) console.error(rel + " matches the tree");
      else {
        console.error(rel + (have == null ? " is missing" : " is out of date") + "; run: node tools/issue-form/build.mjs");
        exitCode = 1;
      }
    }
    return exitCode;
  }
  for (const [rel, want] of targets) {
    const filePath = join(root, rel);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, want);
    console.error("wrote " + rel);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
