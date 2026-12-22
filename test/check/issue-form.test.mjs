import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { run, seed } from "./_import.mjs";
import { buildForm, buildProposalForm, renderForm, renderProposalForm, FORM, PROPOSAL_FORM, FIELDS, PROPOSAL_FIELDS, FREE_TEXT, LAST_LINE, PROPOSAL_LAST_LINE } from "../../tools/issue-form/build.mjs";

const SETS = JSON.stringify({ sets: { default: { description: "Every install.", skills: ["brain-pdf", "catch-up"] }, documents: { description: "Files.", skills: ["make-doc"] } } });
const COVERAGE = JSON.stringify({ skills: { capture: { disposition: "keep" }, cold: { disposition: "move" } } });
const FILES = { "sets.json": SETS, "coverage/gbrain-skills.json": COVERAGE, "skills/brain-pdf/SKILL.md": "---\nname: brain-pdf\n---\n" };
const text = (files) => (rel) => files[rel] ?? null;
const form = buildForm({ text: text(FILES) });
const fields = form.body.filter((el) => el.type !== "markdown");

const EMAIL = seed("jane.doe", "@", "example-mail.test");
const TOKEN = seed("sk-", "ant-", "api03-", "Zx9".repeat(12));
const RESOLVER = JSON.stringify({ schema_version: 1, text: "email " + EMAIL + " about the Acme term sheet", block: [{ id: "gsk:brain-pdf", matched: ["term", "sheet"], page: "people/jane-doe" }], block_reason: null });
const SESSION = "user: forward my notes on " + seed("Jane", " Doe") + "'s contract to " + seed("my ", "lawyer") + "\nassistant: reading people/jane-doe ...";
const BRAIN = "# " + seed("Jane", " Doe") + "\nPhone: " + seed("+1 415 ", "555 0142") + "\nKey: " + TOKEN;
const SENSITIVE = [EMAIL, TOKEN, RESOLVER, SESSION, BRAIN];

function submit(answers) {
  const out = [];
  for (const el of fields) {
    const a = answers[el.id];
    let value = "_No response_";
    if (el.type === "dropdown" && a != null) {
      const picked = [].concat(a);
      for (const p of picked) if (!el.attributes.options.includes(p)) throw new Error(el.id + " has no option " + JSON.stringify(p).slice(0, 40));
      if (picked.length > 1 && !el.attributes.multiple) throw new Error(el.id + " takes one option");
      value = picked.join(", ");
    } else if (el.type === "checkboxes") {
      value = el.attributes.options.map((o, i) => "- [" + ([].concat(a ?? []).includes(i) ? "X" : " ") + "] " + o.label).join("\n");
    } else if (el.type === "input" && a) value = String(a).replace(/[\r\n]+/g, "");
    else if (a) value = String(a);
    out.push("### " + el.attributes.label + "\n\n" + value);
  }
  return out.join("\n\n");
}

const GOOD = { harness: "Codex", gskills_version: "0.1.0", gbrain_version: "0.60.769.0", level: "2", sets: ["documents"], what_happened: "The wrong skill was shown", skills_shown: ["brain-pdf"], skill_expected: "make-doc", block_reason: "weak_top_match", example: "Turn the notes from Example Co's board call into a Word file", invented: [0] };

test("the form asks for an allowed list of fields, and free text only for two version numbers and an invented example", () => {
  expect(fields.map((f) => f.id)).toEqual(FIELDS);
  expect(fields.filter((f) => f.type === "input" || f.type === "textarea").map((f) => f.id)).toEqual(FREE_TEXT);
  expect(fields.filter((f) => f.type === "textarea").map((f) => f.id)).toEqual(["example"]);
  expect(fields.find((f) => f.id === "example").attributes.render).toBe("text");
  for (const f of fields) {
    if (f.id !== "example") expect(f.attributes.render).toBeUndefined();
    expect(f.attributes.value).toBeUndefined();
    expect(f.attributes.label).not.toMatch(/\b(?:output|logs?|transcript|session|trace|brain|pages?|json|paste)\b/i);
  }
});

test("the form says why, makes the user confirm the example is invented, and ends with the invented-text line", () => {
  const intro = form.body[0].attributes.value;
  expect(intro).toContain("public");
  expect(intro).toMatch(/don't paste or attach GBrain's resolver output/);
  expect(intro).toMatch(/screenshot/);
  expect(intro).toMatch(/session transcript/);
  expect(intro).toMatch(/anything from your brain/);
  const confirm = form.body.find((el) => el.id === "invented");
  expect(confirm.attributes.options).toEqual([{ label: expect.stringContaining("made up"), required: true }]);
  expect(form.body.at(-1)).toEqual({ type: "markdown", attributes: { value: LAST_LINE } });
  expect(LAST_LINE).toBe("Use invented text; never paste real messages.");
});

test("the fixed choices are public names only: optional sets, skill ids and resolver block reasons", () => {
  const options = (id) => fields.find((f) => f.id === id).attributes.options;
  expect(options("sets")).toEqual(["documents"]);
  expect(options("skills_shown")).toEqual(["brain-pdf", "catch-up", "make-doc", "capture (GBrain)", "a gstack skill", "a skill not listed here"]);
  expect(options("skill_expected")[0]).toBe("no skill was needed");
  expect(options("block_reason")).toContain("weak_top_match");
});

test("synthetic sensitive input can't reach the shareable report through any field but the free-text ones", () => {
  const body = submit({ ...GOOD, resolver_output: RESOLVER, session: SESSION, brain_page: BRAIN, logs: TOKEN });
  for (const s of SENSITIVE) expect(body).not.toContain(s);
  for (const s of [EMAIL, TOKEN, "people/jane-doe"]) expect(body).not.toContain(s);
  for (const f of fields.filter((f) => f.type === "dropdown")) for (const s of SENSITIVE) expect(() => submit({ ...GOOD, [f.id]: s })).toThrow(/has no option/);
  expect(body.split("\n").filter((l) => l.startsWith("### "))).toEqual(fields.map((f) => "### " + f.attributes.label));
  expect(body).toContain("Turn the notes from Example Co's board call");
});

test("the committed form is valid YAML for GitHub's issue form schema and matches what the generator builds", () => {
  const parsed = Bun.YAML.parse(renderForm({ text: text(FILES) }));
  expect(parsed).toEqual(form);
  const ids = fields.map((f) => f.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const f of fields) {
    expect(f.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(f.attributes.label.trim().length).toBeGreaterThan(0);
    if (f.type === "dropdown") {
      expect(f.attributes.options.length).toBeGreaterThan(0);
      expect(new Set(f.attributes.options).size).toBe(f.attributes.options.length);
      for (const o of f.attributes.options) expect(["none", "n/a"]).not.toContain(o.toLowerCase());
    }
  }
  expect(["name", "description", "body"].every((k) => parsed[k])).toBe(true);
});

test("a dropdown with no options is refused before GitHub would refuse the form", () => {
  const none = { ...FILES, "sets.json": JSON.stringify({ sets: { default: { description: "Every install.", skills: ["brain-pdf"] } } }) };
  expect(() => buildForm({ text: text(none) })).toThrow(/sets list is empty/);
});

test("a missing or stale form fails the check, and the generated forms pass", () => {
  expect(run(FILES, "issue-form").map((f) => f.message)).toEqual([
    FORM + " is missing; run: node tools/issue-form/build.mjs",
    PROPOSAL_FORM + " is missing; run: node tools/issue-form/build.mjs",
  ]);
  const good = renderForm({ text: text(FILES) });
  const goodProposal = renderProposalForm();
  expect(run({ ...FILES, [FORM]: good, [PROPOSAL_FORM]: goodProposal }, "issue-form")).toEqual([]);
  const raw = good.replace('  - type: "markdown"\n    attributes:\n      value: "Use', '  - type: "textarea"\n    id: "resolver_output"\n    attributes:\n      label: "Paste the resolver output"\n  - type: "markdown"\n    attributes:\n      value: "Use');
  expect(raw).not.toBe(good);
  expect(run({ ...FILES, [FORM]: raw, [PROPOSAL_FORM]: goodProposal }, "issue-form")).toHaveLength(1);
  expect(run({ ...FILES, [FORM]: good, [PROPOSAL_FORM]: goodProposal + "# drift\n" }, "issue-form")).toHaveLength(1);
});

test("a choice that asks for private text, or a changed label, blocks", () => {
  const good = renderForm({ text: text(FILES) }), goodProposal = renderProposalForm();
  const asks = good.replace('"Both"', '"Other: paste your session transcript in the example field"');
  const relabelled = goodProposal.replace('  - "skill-proposal"', '  - "approved"');
  expect([asks === good, relabelled === goodProposal]).toEqual([false, false]);
  expect(run({ ...FILES, [FORM]: asks, [PROPOSAL_FORM]: goodProposal }, "issue-form")).toHaveLength(1);
  expect(run({ ...FILES, [FORM]: good, [PROPOSAL_FORM]: relabelled }, "issue-form")).toHaveLength(1);
});

test("the skill-proposal form uses exact 1:1 field IDs, labels skill-proposal, omits render: diff, and parses as valid YAML", () => {
  const proposal = buildProposalForm();
  const parsed = Bun.YAML.parse(renderProposalForm());
  expect(parsed).toEqual(proposal);
  expect(parsed.labels).toEqual(["skill-proposal"]);
  const pFields = parsed.body.filter((el) => el.type !== "markdown");
  expect(pFields.map((f) => f.id)).toEqual(PROPOSAL_FIELDS);
  const diffField = pFields.find((f) => f.id === "diff");
  expect(diffField.type).toBe("textarea");
  expect(diffField.attributes.render).toBeUndefined();
  const ackField = pFields.find((f) => f.id === "public_privacy_ack");
  expect(ackField.type).toBe("checkboxes");
  expect(ackField.attributes.options.every((o) => o.required === true)).toBe(true);
  expect(parsed.body.at(-1)).toEqual({ type: "markdown", attributes: { value: PROPOSAL_LAST_LINE } });
});

test("the repository's own form matches its tree", async () => {
  const { check } = await import("../../tools/check/run.mjs");
  const root = new URL("../..", import.meta.url).pathname;
  expect(check(root, { only: ["issue-form"] }).findings).toEqual([]);
  const parsed = Bun.YAML.parse(readFileSync(root + FORM, "utf8"));
  expect(parsed.body.at(-1).attributes.value).toBe(LAST_LINE);
  for (const id of ["skills_shown", "skill_expected"]) {
    const opts = parsed.body.find((el) => el.id === id).attributes.options;
    expect(opts).toContain("cross-modal-eval (Crossfire)");
    expect(opts).not.toContain("cross-modal-eval");
  }
});
