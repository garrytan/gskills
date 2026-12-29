import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { run, skill } from "./_import.mjs";
import { renderCatalog } from "../../tools/catalog/build.mjs";
import { renderJobs, INSTALL, UPGRADE, EXTRACTION_OFF, CONNECTOR_OFF } from "../../tools/jobs/build.mjs";

const LEVELS = JSON.stringify({
  classes: { "always-on": { min_level: 1 }, event: {}, "session-start": { min_level: 2 }, "on-request": { min_level: 0 } },
  levels: {
    "0": { name: "quiet", pin_classes: [], session_start_classes: [] },
    "1": { name: "assist", pin_classes: ["always-on"], session_start_classes: [] },
    "2": { name: "proactive", pin_classes: ["always-on"], session_start_classes: ["session-start"] },
    "3": { name: "chief of staff", pin_classes: ["always-on"], session_start_classes: ["session-start"] },
  },
});
const ASKS = "Saving to the brain can cost money. Turn it off with `" + EXTRACTION_OFF + "`. So before the first save in a session, tell the user that and ask once.\n";
const job = (title, skill) => ({ title, say: "Do the " + title + " job for Example Co.", skill, needs: "A made-up input." });

function fixture({ jobs, sets, skills }) {
  const files = {
    "levels.json": LEVELS,
    "sets.json": JSON.stringify({ sets }),
    "tools/jobs/jobs.json": JSON.stringify({ jobs }),
    ...Object.fromEntries(Object.entries(skills).map(([name, body]) => ["skills/" + name + "/SKILL.md", body])),
  };
  files["docs/catalog.md"] = renderCatalog({ files: Object.keys(files), text: (rel) => files[rel] ?? null });
  return files;
}
const render = (files) => renderJobs({ files: Object.keys(files), text: (rel) => files[rel] ?? null });
const section = (md, title) => md.split("### " + title + "\n")[1]?.split("\n### ")[0];

const BASE = fixture({
  jobs: [job("Draft a refund", "refund-request"), job("Prep a meeting", "prep"), job("Make a PDF", "pdf"), job("Hidden", "loose")],
  sets: { default: { description: "Every install.", skills: ["prep"] }, documents: { description: "Files.", skills: ["pdf"] } },
  skills: { prep: skill("prep", "proactive: session-start\n"), pdf: skill("pdf"), loose: skill("loose") },
});

test("a job is listed only when its skill is in the tree, in a set and in the catalog", () => {
  const { markdown, listed, left } = render(BASE);
  expect(listed).toEqual(["prep", "pdf"]);
  expect(left).toEqual(["refund-request", "loose"]);
  expect(markdown).not.toContain("refund");
  expect(markdown).not.toContain("Hidden");
  expect(markdown).not.toMatch(/coming soon/i);
});

test("each job carries the documented install command for its set, and the upgrade-then-add step", () => {
  const { markdown } = render(BASE);
  expect(section(markdown, "Prep a meeting")).toContain("```bash\n" + INSTALL + "\n```");
  expect(section(markdown, "Prep a meeting")).toContain("upgrade; it is in every install.");
  expect(section(markdown, "Prep a meeting")).toContain("**Runs on its own:** at session start, level 2 (proactive) and up.");
  expect(section(markdown, "Make a PDF")).toContain("```bash\n" + INSTALL + " --set documents\n```");
  expect(section(markdown, "Make a PDF")).toContain("upgrade, then run `gskills add documents`.");
  expect(section(markdown, "Make a PDF")).toContain('say "use pdf"');
  expect(markdown).toContain(UPGRADE);
  expect(markdown).toContain("if you installed for only one, add the same `--harness` to it again");
});

test("featured jobs render under Featured skills ahead of The jobs and non-boolean featured is refused", () => {
  const withFeatured = fixture({
    jobs: [job("Make a PDF", "pdf"), { ...job("Mirror a book", "prep"), featured: true }],
    sets: { default: { description: "Every install.", skills: ["prep"] }, documents: { description: "Files.", skills: ["pdf"] } },
    skills: { prep: skill("prep"), pdf: skill("pdf") },
  });
  const { markdown } = render(withFeatured);
  expect(markdown.indexOf("- [Mirror a book](#mirror-a-book)")).toBeLessThan(markdown.indexOf("- [Make a PDF](#make-a-pdf)"));
  expect(markdown.indexOf("## Featured skills")).toBeGreaterThan(markdown.indexOf("## Install"));
  expect(markdown.indexOf("## Featured skills")).toBeLessThan(markdown.indexOf("## The jobs"));
  const featSec = markdown.split("## Featured skills")[1].split("## The jobs")[0];
  expect(featSec).toContain("A flagship workflow you can try right away.");
  expect(featSec).toContain("Ships in the default set.");
  expect(featSec).not.toContain("brain's notes");
  const linkedFeatured = fixture({
    jobs: [
      { ...job("Mirror a book", "prep"), featured: true, mode: "linked" },
      { ...job("Make a PDF", "pdf"), featured: true, mode: "linked" },
    ],
    sets: { default: { description: "Every install.", skills: ["prep"] }, documents: { description: "Files.", skills: ["pdf"] } },
    skills: { prep: skill("prep"), pdf: skill("pdf") },
  });
  const linkedSec = render(linkedFeatured).markdown.split("## Featured skills")[1].split("## The jobs")[0];
  expect(linkedSec).toContain("Flagship linked-GBrain workflows that put your brain's notes to work right away.");
  const mixedFeatured = fixture({
    jobs: [
      { ...job("Automate a flow", "pdf"), featured: true, mode: "standalone" },
      { ...job("Mirror a book", "prep"), featured: true, mode: "linked" },
    ],
    sets: { default: { description: "Every install.", skills: ["prep"] }, documents: { description: "Files.", skills: ["pdf"] } },
    skills: { prep: skill("prep"), pdf: skill("pdf") },
  });
  const mixedSec = render(mixedFeatured).markdown.split("## Featured skills")[1].split("## The jobs")[0];
  expect(mixedSec).toContain("Flagship workflows you can try right away.");
  expect(mixedSec).not.toContain("brain's notes");
  expect(featSec).toContain("### Mirror a book");
  expect(markdown.split("## The jobs")[1]).toContain("### Make a PDF");
  expect(markdown.split("## The jobs")[1]).not.toContain("### Mirror a book");
  const optionalFeatured = fixture({
    jobs: [{ ...job("Make a PDF", "pdf"), featured: true }],
    sets: { default: { description: "Every install.", skills: ["prep"] }, documents: { description: "Files.", skills: ["pdf"] } },
    skills: { prep: skill("prep"), pdf: skill("pdf") },
  });
  const optSec = render(optionalFeatured).markdown.split("## Featured skills")[1].split("## The jobs")[0];
  expect(optSec).not.toContain("default set");
  const customNote = fixture({
    jobs: [{ ...job("Mirror a book", "prep"), featured: true, already_installed: "upgrade; see [Install](install.md)." }],
    sets: { default: { description: "Every install.", skills: ["prep"] } },
    skills: { prep: skill("prep") },
  });
  expect(section(render(customNote).markdown, "Mirror a book")).toContain("**Already installed:** upgrade; see [Install](install.md).");
  const bad = fixture({
    jobs: [{ ...job("Mirror a book", "prep"), featured: "yes" }],
    sets: { default: { description: "Every install.", skills: ["prep"] } },
    skills: { prep: skill("prep") },
  });
  expect(() => render(bad)).toThrow(/featured must be a boolean/);
  const badAlready = fixture({
    jobs: [{ ...job("Mirror a book", "prep"), already_installed: "   " }],
    sets: { default: { description: "Every install.", skills: ["prep"] } },
    skills: { prep: skill("prep") },
  });
  expect(() => render(badAlready)).toThrow(/already_installed must be a non-empty string/);
});

test("job titles must make plain, distinct heading links", () => {
  const with_ = (jobs) => fixture({ jobs, sets: { default: { description: "Every install.", skills: ["prep"] } }, skills: { prep: skill("prep") } });
  expect(() => render(with_([job("Prép a meeting", "prep")]))).toThrow(/a job title may use only/);
  expect(() => render(with_([job("Prep a meeting", "prep"), job("Prep a meeting", "prep")]))).toThrow(/same heading link/);
});

test("the page tells the user about paid extraction once, before the jobs, with both off switches", () => {
  const { markdown } = render(BASE);
  const notice = markdown.indexOf("## Before your first save");
  expect(notice).toBeGreaterThan(0);
  expect(notice).toBeLessThan(markdown.indexOf("## The jobs"));
  expect(markdown.split(EXTRACTION_OFF).length - 1).toBe(1);
  expect(markdown.split(CONNECTOR_OFF).length - 1).toBe(1);
  expect(markdown.indexOf(CONNECTOR_OFF)).toBeLessThan(markdown.indexOf("## Install"));
});

test("a job whose skill saves to the brain is refused until the skill asks once about extraction", () => {
  const saving = (body) => fixture({ jobs: [job("Save a note", "note")], sets: { default: { description: "Every install.", skills: ["note"] } }, skills: { note: skill("note", "tools:\n  - put_page\n", body) } });
  expect(() => render(saving("# Note\n\nSaves the note.\n"))).toThrow(/does not tell the user about GBrain's paid fact extraction/);
  const files = saving("# Note\n\n" + ASKS);
  expect(section(render(files).markdown, "Save a note")).toContain("**Saves to your brain:** yes, after asking you once");
  const findings = run(saving("# Note\n\nSaves the note.\n"), "jobs");
  expect(findings.map((f) => f.path)).toEqual(["tools/jobs/jobs.json"]);
  const indirect = fixture({ jobs: [job("Archive it", "arc")], sets: { default: { description: "Every install.", skills: ["arc"] } }, skills: { arc: skill("arc", "tools:\n  - exec\n", "# Arc\n\nAdd the receipt to the page with `append_page`.\n") } });
  expect(() => render(indirect)).toThrow(/does not tell the user/);
  const quiet = fixture({ jobs: [job("Read only", "ro")], sets: { default: { description: "Every install.", skills: ["ro"] } }, skills: { ro: skill("ro", "writes_pages: false\ntools:\n  - search\n") } });
  expect(section(render(quiet).markdown, "Read only")).toContain("**Saves to your brain:** no.");
});

test("a skill that writes through a gbrain command needs the job to say when it saves", () => {
  const cli = (body, extra = {}) => fixture({ jobs: [{ ...job("Catch up", "cu"), ...extra }], sets: { default: { description: "Every install.", skills: ["cu"] } }, skills: { cu: skill("cu", "tools:\n  - search\n", body) } });
  const SYNC = "# Cu\n\nOn a yes, run `gbrain sync --source mail`.\n";
  expect(() => render(cli(SYNC))).toThrow(/runs a gbrain command that writes to the brain/);
  expect(() => render(cli("# Cu\n\nRun `gbrain put notes/today`.\n"))).toThrow(/runs a gbrain command that writes/);
  expect(section(render(cli(SYNC, { saves: "only after you say yes to a sync" })).markdown, "Catch up")).toContain("**Saves to your brain:** only after you say yes to a sync ([why](#before-your-first-save)).");
  expect(() => render(cli("# Cu\n\nRun `gbrain search mail`.\n", { saves: "only after you say yes" }))).toThrow(/runs no gbrain command that writes; remove it/);
  expect(section(render(cli("# Cu\n\nRun `gbrain search mail` and `gbrain loops done 7`.\n")).markdown, "Catch up")).toContain("**Saves to your brain:** no.");
});

test("a missing, stale or hand-edited docs/jobs.md fails the check, and the generated one passes", () => {
  expect(run(BASE, "jobs").map((f) => f.message)).toEqual(["docs/jobs.md is missing; run: node tools/jobs/build.mjs"]);
  const good = render(BASE).markdown;
  expect(run({ ...BASE, "docs/jobs.md": good }, "jobs")).toEqual([]);
  const added = good.replace("## The jobs\n", "## The jobs\n\n### Draft a refund\n\nComing soon.\n");
  const f = run({ ...BASE, "docs/jobs.md": added }, "jobs");
  expect(f).toHaveLength(1);
  expect(f[0].message).toContain("does not match the tree");
  const removed = { ...BASE, "docs/jobs.md": good };
  delete removed["skills/pdf/SKILL.md"];
  removed["sets.json"] = JSON.stringify({ sets: { default: { description: "Every install.", skills: ["prep"] } } });
  removed["docs/catalog.md"] = renderCatalog({ files: Object.keys(removed), text: (rel) => removed[rel] ?? null });
  expect(run(removed, "jobs")).toHaveLength(1);
  const off = good.split("\n").find((l) => l.includes(EXTRACTION_OFF) && !l.includes("`"));
  for (const wrong of [
    good.replace(off, off + "\n  gbrain config set facts.extraction_enabled true"),
    good.replace("## Before your first save", "<!--\n## Before your first save").replace("## Install", "-->\n## Install"),
  ]) {
    expect(wrong).not.toBe(good);
    expect(run({ ...BASE, "docs/jobs.md": wrong }, "jobs")).toHaveLength(1);
  }
  const orphan = { "docs/jobs.md": good };
  expect(run(orphan, "jobs").map((f) => f.message)).toEqual(["docs/jobs.md exists without tools/jobs/jobs.json, so nothing checks it; restore the source or remove the page"]);
});

test("jobs marked standalone or linked are validated against brain-modes.json and say which skills a default install without GBrain gets", () => {
  const files = fixture({
    jobs: [
      { ...job("Check hours", "hours"), mode: "standalone" },
      { ...job("Read notes", "notes"), mode: "linked" },
    ],
    sets: { default: { description: "Default.", without_gbrain: ["hours"], skills: ["notes"] }, habits: { description: "Habits.", skills: ["hours"] } },
    skills: { hours: skill("hours"), notes: skill("notes") },
  });
  files["brain-modes.json"] = JSON.stringify({
    skills: { hours: { brain_mode: "none" }, notes: { brain_mode: "required" } },
  });
  const { markdown } = render(files);
  expect(markdown).toContain("- [Check hours](#check-hours) — standalone");
  expect(markdown).toContain("- [Read notes](#read-notes) — requires linked GBrain");
  expect(section(markdown, "Check hours")).toContain("# Without GBrain (the 1 default standalone skills, includes hours):\n" + INSTALL + "\n# With GBrain:\n" + INSTALL + " --set habits");
  expect(section(markdown, "Check hours")).toContain("default 1-skill standalone install");
  expect(markdown).not.toContain("62");
  files["sets.json"] = files["sets.json"].replace('"without_gbrain":["hours"],', "");
  expect(section(render(files).markdown, "Check hours")).toContain("standalone opt-in (no GBrain needed; excluded from a default 0-skill standalone install");
  expect(section(markdown, "Read notes")).toContain("requires a linked [GBrain](install.md#install)");
  const wrong = { ...files, "tools/jobs/jobs.json": JSON.stringify({ jobs: [{ ...job("Read notes", "notes"), mode: "standalone" }] }) };
  expect(() => render(wrong)).toThrow(/marked standalone, but brain-modes\.json classifies notes as required/);
});

test("standalone opt_in_only jobs document opt-in install instead of claiming default inclusion", () => {
  const files = fixture({
    jobs: [{ ...job("Study exemplars", "opt"), mode: "standalone" }],
    sets: {
      default: { description: "Default.", skills: ["base"] },
      "opt-pack": { description: "Opt-in.", opt_in_only: true, skills: ["opt"] },
    },
    skills: { base: skill("base"), opt: skill("opt") },
  });
  files["brain-modes.json"] = JSON.stringify({
    skills: { base: { brain_mode: "none" }, opt: { brain_mode: "none" } },
  });
  const md = render(files).markdown;
  expect(md).toContain("- [Study exemplars](#study-exemplars) — standalone (opt-in)");
  expect(md).toContain("jobs marked **standalone (opt-in)** are excluded");
  const sec = section(md, "Study exemplars");
  expect(sec).toContain("standalone opt-in (no GBrain needed; excluded from a default 1-skill standalone install");
  expect(sec).toContain("upgrade, then run `gskills add opt-pack`.");
  expect(sec).toContain(INSTALL + " --set opt-pack");
  expect(sec).not.toContain("includes opt");
});

test("the repository's docs/jobs.md matches its tree and links only skills that ship", async () => {
  const { check } = await import("../../tools/check/run.mjs");
  const root = new URL("../..", import.meta.url).pathname;
  expect(check(root, { only: ["jobs"] }).findings).toEqual([]);
  const sets = JSON.parse(readFileSync(root + "sets.json", "utf8")).sets;
  const shipped = new Set(Object.values(sets).flatMap((s) => s.skills));
  const linked = [...readFileSync(root + "docs/jobs.md", "utf8").matchAll(/\]\(\.\.\/skills\/([^/]+)\/SKILL\.md\)/g)].map((m) => m[1]);
  expect(linked.length).toBeGreaterThan(0);
  for (const name of linked) expect(shipped.has(name)).toBe(true);
  const cli = spawnSync(process.execPath, [root + "tools/jobs/build.mjs", "--check"], { encoding: "utf8" });
  expect(cli.status).toBe(0);
});
