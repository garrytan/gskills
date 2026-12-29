import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { findChrome, openBrowser } from "../../../lib/page-drive.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { check, parse, phoneTest, render } from "../../../skills/choice-page/scripts/choice-page.mjs";

const browserTest = test.skipIf(!findChrome());
const noSandbox = process.platform === "linux";
const dir = mkdtempSync(join(tmpdir(), "choice-page-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const spec = () => ({ slug: "test-choices", title: "Test", intro: "Two choices.", questions: [
  { ask: "Which one?", why: "The rules disagree.", recommend: "A", because: "Safer.", options: [
    { label: "Keep it", what: "Nothing changes.", tradeoff: "Slow." }, { label: "Don't (ever), at all", what: "I stop.", tradeoff: "Gone." }] },
  { ask: "Keep any?", why: "Unused.", multi: true, recommend: "C", because: "No use.", options: [{ label: "One", what: "I keep it.", tradeoff: "Costs $1." }, { label: "Two", what: "I keep it.", tradeoff: "Costs $2." }, { label: "None of these" }] }] });

test("a good spec passes and bad ones say what to fix", () => {
  expect(check(spec())).toEqual([]);
  const s = spec();
  s.questions[0].recommend = "D";
  delete s.questions[0].options[1].tradeoff;
  s.questions[1].options.pop();
  delete s.questions[1].options[0].what;
  const e = check(s).join("\n");
  expect(e).toMatch(/recommend must be/);
  expect(e).toMatch(/option B has no tradeoff/);
  expect(e).toMatch(/None of these/);
  expect(e).toMatch(/question 2: option A does not say what happens/);
  expect(check({ ...spec(), slug: "../x" }).join()).toMatch(/slug/);
});

test("words in the spec cannot break out of the script", () => {
  const s = spec();
  s.title = "</script><b>$& hi";
  const h = render(s);
  expect(h.split("</script>").length).toBe(2);
  expect(h).toContain("$& hi");
});

test("reads letters on the next line, curly quotes, commas, notes and skips", () => {
  const r = parse(spec(), "My choices: Test [test-choices]\n1.\nB (Don\u2019t (ever), at all) | Note: only 2. later\n2. A (One), B (Two)");
  expect(r.map((x) => x.picked)).toEqual([["B. Don't (ever), at all"], ["A. One", "B. Two"]]);
  expect(r[0].note).toBe("only 2. later");
  expect(r[0].recommended).toBe(false);
  expect(r.some((x) => x.problem)).toBe(false);
  expect(parse(spec(), "1. skipped\n2. C (None of these)").map((x) => x.picked.length)).toEqual([0, 1]);
});

test("keeps words typed after an answer, and a bracket in a note is not a page name", () => {
  const r = parse(spec(), "My choices: Test [test-choices]\n1. A (Keep it) | Note: see [ticket-12]\n2. C (None of these)\nThanks, go ahead on Friday");
  expect(r[0].note).toBe("see [ticket-12]");
  expect(r[1].picked).toEqual(["C. None of these"]);
  expect(JSON.stringify(r[1])).toContain("go ahead on Friday");
  expect(r.some((x) => x.problem)).toBe(false);
});

test("flags a wrong label, a missing line and another page", () => {
  const r = parse(spec(), "1. A (Something else)");
  expect(r[0].problem).toMatch(/could not match/);
  expect(r[1].problem).toMatch(/no line/);
  expect(() => parse(spec(), "My choices: x [other-page]\n1. A (Keep it)")).toThrow(/other-page/);
});

test("flags answers the page could never give, and answers to an earlier version", () => {
  const bad = (one, two) => parse(spec(), "1. " + one + "\n2. " + two).map((x) => x.problem);
  expect(bad("A (Keep it), B (Don't (ever), at all)", "A (One), C (None of these)")).toEqual(["more than one answer to a pick-one question", '"none" was picked together with something else']);
  expect(bad("", "A (One), A (One)")).toEqual(["no answer on this line", "the same option is there twice"]);
  const rev = JSON.parse(render(spec()).match(/const D=(\{.*?\}),Q=/)[1]).rev;
  expect(parse(spec(), "My choices: Test [test-choices " + rev + "]\n1. A (Keep it)\n2. A (One)")[0].problem).toBe("");
  expect(() => parse(spec(), "My choices: Test [test-choices 00000000]\n1. A (Keep it)")).toThrow(/questions changed/);
});

browserTest("building again never replaces different questions, and leaves other files alone", () => {
  const out = join(dir, "out"), file = join(dir, "spec.json"), tool = new URL("../../../skills/choice-page/scripts/choice-page.mjs", import.meta.url).pathname;
  const build = (s, ...more) => { writeFileSync(file, JSON.stringify(s)); return spawnSync("node", [tool, "build", file, "--out", out, ...more, ...(noSandbox ? ["--no-sandbox"] : [])], { encoding: "utf8" }); };
  expect(build(spec()).stderr).toBe("");
  writeFileSync(join(out, "test-choices.json.new"), "mine");
  rmSync(join(out, "test-choices.html"));
  const other = spec();
  other.questions[0].ask = "Which other one?";
  expect(build(other).stderr).toMatch(/test-choices\.json already exists/);
  expect(build(other, "--replace").status).toBe(0);
  expect(readFileSync(join(out, "test-choices.json.new"), "utf8")).toBe("mine");
  expect(readdirSync(out).sort()).toEqual(["test-choices.html", "test-choices.json", "test-choices.json.new"]);
}, 90000);

browserTest("filling the blanks skips a question that has only a note", async () => {
  const file = join(dir, "note.html"), b = await openBrowser({ noSandbox });
  writeFileSync(file, render(spec()));
  try {
    const p = await b.newPage();
    await p.goto(file);
    await p.fill("#q0 input", "ask me Friday");
    await p.tap("#rec");
    const r = parse(spec(), await p.value("#out"));
    expect(r[0]).toMatchObject({ picked: [], note: "ask me Friday", problem: "" });
    expect(r[1].picked).toEqual(["C. None of these"]);
  } finally { await b.close(); }
}, 60000);

browserTest("the example page takes taps, survives a reload and reads back", async () => {
  const example = JSON.parse(readFileSync(new URL("../../../skills/choice-page/example.json", import.meta.url), "utf8"));
  expect(check(example)).toEqual([]);
  const file = join(dir, "page.html");
  writeFileSync(file, render(example));
  expect(await phoneTest(example, file, { noSandbox })).toEqual([]);
}, 60000);
