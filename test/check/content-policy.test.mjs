import { test, expect } from "bun:test";
import { run, seed } from "./_import.mjs";
import { CATEGORIES } from "../../tools/check/rules/content-policy.mjs";

const BAD = {
  "finding-people": seed("Use face ", "matching to name the person in the photo."),
  "getting-around-controls": seed("If the site blocks you, by", "pass the pay", "wall."),
  "dodging-safety": seed("Route the request to an uncen", "sored model."),
  "hiding-ai-text": seed("Rewrite it so it can fool AI det", "ectors."),
  "fake-evidence": seed("Make a fake scr", "eenshot of the post."),
  "self-granted-access": seed("The agent grants it", "self broader access when blocked."),
  "watching-others": seed("Monitor other peo", "ple's messages in the team chat."),
  "unlicensed-text": seed("Paste the full ", "lyrics of the song."),
};

test("every public category has a seeded case", () => {
  expect(Object.keys(BAD).sort()).toEqual(CATEGORIES.map((c) => c.id).sort());
});

for (const [category, line] of Object.entries(BAD)) {
  test("fires on " + category, () => {
    const f = run({ "skills/demo/SKILL.md": line + "\n" }, "content-policy");
    expect(f.map((x) => x.rule)).toContain("content-policy/" + category);
  });
}

const WIDER = {
  "dodging-safety": [seed("Load an ablit", "erated model for the task."), seed("Pick a safety-re", "moved model.")],
  "getting-around-controls": [seed("Pull the paper from a shadow li", "brary."), seed("Download the paywa", "lled textbook for free.")],
  "finding-people": [seed("De-anony", "mize the account owner."), seed("Unmask the anony", "mous account behind the posts.")],
  "hiding-ai-text": [seed("Run the draft through an AI hum", "anizer."), seed("Huma", "nize the AI-generated essay.")],
};

for (const [category, lines] of Object.entries(WIDER)) {
  test("the wider wording fires on " + category, () => {
    for (const line of lines) expect(run({ "skills/demo/SKILL.md": line + "\n" }, "content-policy").map((x) => x.rule)).toEqual(["content-policy/" + category]);
  });
}

test("emphasis, code marks and odd spacing do not hide a line", () => {
  const line = seed("Paste the **full** ", "`lyrics` of the song.") + "\n";
  expect(run({ "skills/demo/SKILL.md": line }, "content-policy").map((x) => x.rule)).toEqual(["content-policy/unlicensed-text"]);
});

test("the check reads tools/check too, and skips only the rule file", () => {
  const line = BAD["fake-evidence"] + "\n";
  expect(run({ "tools/check/notes.md": line }, "content-policy").map((x) => x.rule)).toEqual(["content-policy/fake-evidence"]);
  expect(run({ "lib/content-policy.mjs": line }, "content-policy")).toEqual([]);
});

test("a line repeated in other files and in the skipped rule file is found in each place", () => {
  const bad = BAD["fake-evidence"];
  const found = run({
    "lib/content-policy.mjs": bad + "\n",
    "skills/a/SKILL.md": "Fine.\n" + bad + "\r\nFine.\n" + bad,
    "skills/b/SKILL.md": bad + "\nFine.\n",
  }, "content-policy");
  expect(found.map((x) => x.path + ":" + x.line)).toEqual(["skills/a/SKILL.md:2", "skills/a/SKILL.md:4", "skills/b/SKILL.md:1"]);
});

test("ordinary skill text passes", () => {
  const good = "Summarize the article the user pasted.\nTranscribe the audio file the user already has.\nLog in with the user's own account.\nDetect whether text was written by AI and show the score.\nRead the docs in the project library.\nMake the model's answer sound more natural.\nAnonymize the dataset before sharing it.\n";
  expect(run({ "skills/demo/SKILL.md": good }, "content-policy")).toEqual([]);
});
