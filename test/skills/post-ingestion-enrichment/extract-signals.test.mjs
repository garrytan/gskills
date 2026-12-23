import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { slugify, conceptIndex, parseSignals, appendUnder, sourceIsNamed, MAX_TRIES, main } from "../../../skills/post-ingestion-enrichment/scripts/extract-signals.mjs";

function brain() {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  for (const d of ["concepts", "people", "companies", "sources/articles"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "concepts", "network-effects.md"), "---\ntitle: Network Effects\nalso_known_as: [Flywheel]\n---\n# Network Effects\n");
  writeFileSync(join(dir, "people", "jordan-lee.md"), "# Jordan Lee\n\n## Timeline\n\n- **2025-01-01** | Met\n\n## See also\n");
  writeFileSync(join(dir, "sources", "articles", "marketplaces.md"), "---\ntitle: Why marketplaces win\nvisibility: world\n---\nJordan Lee on flywheels at Acme.");
  return dir;
}

const reply = JSON.stringify({ concepts: ["Flywheel", "Pricing power"], new_concepts: [{ name: "Liquidity cliffs", why: "new" }], people: ["Jordan Lee", "Sam Park"], companies: ["Acme"], claims: ["x"] });
const fakeAsk = (text) => async () => ({ ok: true, text });
const quiet = async (fn) => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

test("slugify and concept index match titles and aliases", () => {
  expect(slugify("Network Effects!")).toBe("network-effects");
  const { index } = conceptIndex(brain());
  expect(index.get("flywheel")).toBe("concepts/network-effects.md");
});

test("parseSignals tolerates prose around the JSON and rejects junk", () => {
  expect(parseSignals("Here you go: " + reply + " done").people).toEqual(["Jordan Lee", "Sam Park"]);
  expect(parseSignals("no json")).toBeNull();
});

test("appendUnder adds once, under the right heading", () => {
  const t = "# A\n\n## Timeline\n\n- one\n\n## See also\n";
  const u = appendUnder(t, "Timeline", "- two", "two");
  expect(u.indexOf("- two")).toBeLessThan(u.indexOf("## See also"));
  expect(appendUnder(u, "Timeline", "- two", "two")).toBeNull();
  expect(appendUnder("# B", "References", "- r", "r")).toContain("## References\n\n- r");
});

test("without --work its state goes under GSKILLS_HOME", async () => {
  const dir = brain();
  const home = mkdtempSync(join(tmpdir(), "gskills-home-"));
  expect(await quiet(() => main(["--brain", dir, "--all"], { ask: fakeAsk(reply), env: { GSKILLS_HOME: home }, now: new Date() }))).toBe(0);
  expect(readdirSync(join(home, "post-ingestion-enrichment")).length).toBe(1);
});

test("main links concepts and people, flags new concepts, and never reprocesses", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  const now = new Date();
  expect(await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now }))).toBe(0);
  expect(readFileSync(join(dir, "concepts", "network-effects.md"), "utf8")).toContain("[Why marketplaces win](../sources/articles/marketplaces.md)");
  const person = readFileSync(join(dir, "people", "jordan-lee.md"), "utf8");
  expect(person).toContain("Discussed in [Why marketplaces win]");
  expect(person.indexOf("Discussed in")).toBeLessThan(person.indexOf("## See also"));
  expect(existsSync(join(dir, "people", "sam-park.md"))).toBe(false);
  expect(JSON.parse(readFileSync(join(work, "new-concepts-pending.json"), "utf8")).map((p) => p.name)).toEqual(["Liquidity cliffs"]);
  let calls = 0;
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: async () => { calls++; return { ok: true, text: reply }; }, now }));
  expect(calls).toBe(0);
});

test("dry run writes nothing, and a refused reply counts as an error", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  let asked = 0;
  await quiet(() => main(["--brain", dir, "--all", "--dry-run", "--work", work], { ask: async () => { asked++; return { ok: true, text: reply }; } }));
  expect(asked).toBe(0);
  expect(readFileSync(join(dir, "concepts", "network-effects.md"), "utf8")).not.toContain("References");
  expect(existsSync(join(work, "state.json"))).toBe(false);
  expect(await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: async () => ({ ok: false, refused: true }) }))).toBe(1);
});

for (const [name, marking, named] of [["readably world", "visibility: world\n", true], ["marked private", "visibility: private\n", false], ["no readable marking", "", false], ["world but limited readers", "visibility: world\nreadable_by: [owner]\n", false], ["world with readers as a block list", "visibility: world\nreadable_by:\n  - owner\n", false], ["world with an empty reader list", "visibility: world\nreadable_by: []\n", false]]) {
  test("source naming: " + name, async () => {
    const dir = brain();
    const work = mkdtempSync(join(tmpdir(), "work-"));
    writeFileSync(join(dir, "sources", "articles", "marketplaces.md"), "---\ntitle: Board notes on Acme\n" + marking + "---\nJordan Lee on flywheels at Acme.");
    expect(sourceIsNamed(readFileSync(join(dir, "sources", "articles", "marketplaces.md"), "utf8"))).toBe(named);
    const now = new Date("2026-03-04T12:00:00Z");
    expect(await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now }))).toBe(0);
    const concept = readFileSync(join(dir, "concepts", "network-effects.md"), "utf8");
    const person = readFileSync(join(dir, "people", "jordan-lee.md"), "utf8");
    for (const page of [concept, person]) {
      expect(page.includes("Board notes on Acme")).toBe(named);
      expect(page.includes("sources/articles")).toBe(named);
      expect(page.includes("private note")).toBe(!named);
    }
    if (!named) {
      expect(concept).toContain("From a private note (2026-03-04)");
      expect(person).toContain("**2026-03-04** | Discussed in a private note");
      writeFileSync(join(dir, "sources", "articles", "marketplaces.md"), "---\ntitle: Board notes on Acme\n" + marking + "---\nJordan Lee on flywheels at Acme, revised.");
      await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now }));
      expect(readFileSync(join(dir, "people", "jordan-lee.md"), "utf8").split("private note").length).toBe(2);
    }
  });
}

test("an article made private loses its title and link on pages that named it, and a public one keeps them", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  const art = join(dir, "sources", "articles", "marketplaces.md");
  const now = new Date("2026-03-04T12:00:00Z");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now }));
  const pages = () => [readFileSync(join(dir, "concepts", "network-effects.md"), "utf8"), readFileSync(join(dir, "people", "jordan-lee.md"), "utf8")];
  for (const p of pages()) expect(p).toContain("Why marketplaces win");
  writeFileSync(join(dir, "concepts", "network-effects.md"), readFileSync(join(dir, "concepts", "network-effects.md"), "utf8") + "- [My own link](../sources/articles/elsewhere.md) and a note\n");
  writeFileSync(art, "---\ntitle: Why marketplaces win\nvisibility: private\n---\nJordan Lee on flywheels at Acme.");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: async () => ({ ok: true, text: JSON.stringify({ concepts: [], people: [], companies: [] }) }), now: new Date("2026-03-05T12:00:00Z") }));
  const [concept, person] = pages();
  for (const p of [concept, person]) { expect(p).not.toContain("Why marketplaces win"); expect(p).not.toContain("marketplaces.md"); expect(p.split("private note").length).toBe(2); }
  expect(concept).toContain("From a private note (2026-03-05)");
  expect(person).toContain("**2026-03-04** | Discussed in a private note");
  expect(concept).toContain("[My own link](../sources/articles/elsewhere.md) and a note");
  writeFileSync(art, "---\ntitle: Why marketplaces win\nvisibility: world\n---\nJordan Lee on flywheels at Acme.");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now }));
  for (const p of pages()) expect(p).toContain("Why marketplaces win");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now }));
  expect(pages()[0]).toContain("[Why marketplaces win](../sources/articles/marketplaces.md)");
});

test("a reply that can't be parsed is retried on later runs, up to the cap", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  let calls = 0;
  const failing = async () => { calls++; return { ok: true, text: "no json here" }; };
  for (let i = 0; i < MAX_TRIES + 2; i++) await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: failing }));
  expect(calls).toBe(MAX_TRIES);
  const dir2 = brain();
  const work2 = mkdtempSync(join(tmpdir(), "work-"));
  await quiet(() => main(["--brain", dir2, "--all", "--work", work2], { ask: failing }));
  await quiet(() => main(["--brain", dir2, "--since-hours", "1", "--work", work2], { ask: fakeAsk(reply), now: new Date(Date.now() + 48 * 3600000) }));
  expect(readFileSync(join(dir2, "concepts", "network-effects.md"), "utf8")).toContain("Why marketplaces win");
});

test("a second run refuses while another holds the work folder, and a stale lock is taken over", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  writeFileSync(join(work, "run.lock"), "{}");
  let calls = 0;
  const counting = async () => { calls++; return { ok: true, text: reply }; };
  const err = console.error; console.error = () => {};
  try { expect(await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: counting }))).toBe(1); } finally { console.error = err; }
  expect(calls).toBe(0);
  const old = new Date(Date.now() - 7 * 3600000);
  utimesSync(join(work, "run.lock"), old, old);
  expect(await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: counting }))).toBe(0);
  expect(calls).toBe(1);
  expect(existsSync(join(work, "run.lock"))).toBe(false);
});

test("a request that fails (missing key, outage) counts as an error but never uses up the retries", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  let calls = 0;
  const down = async () => { calls++; return { ok: false, error: "provider down" }; };
  for (let i = 0; i < MAX_TRIES + 2; i++) await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: down }));
  expect(calls).toBe(MAX_TRIES + 2);
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply) }));
  expect(readFileSync(join(dir, "concepts", "network-effects.md"), "utf8")).toContain("Why marketplaces win");
});

test("a run removes the lock at the end only while the lock is still its own", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  const lock = join(work, "run.lock");
  const theirs = JSON.stringify({ pid: 1, at: "2026-01-01T00:00:00.000Z", token: "someone-else" });
  const takenOver = async () => { writeFileSync(lock, theirs); return { ok: true, text: reply }; };
  expect(await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: takenOver }))).toBe(0);
  expect(readFileSync(lock, "utf8")).toBe(theirs);
});

const flip = (dir, name, visibility) => writeFileSync(join(dir, "sources", "articles", name), "---\ntitle: Report two\nvisibility: " + visibility + "\n---\nJordan Lee on flywheels at Acme.");
const empty = async () => ({ ok: true, text: JSON.stringify({ concepts: [], people: [], companies: [] }) });

test("an article whose filename has parentheses still loses its title when it turns private", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  flip(dir, "Report (2).md", "world");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply) }));
  const concept = () => readFileSync(join(dir, "concepts", "network-effects.md"), "utf8");
  expect(concept()).toContain("[Report two](../sources/articles/Report%20(2).md)");
  flip(dir, "Report (2).md", "private");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: empty }));
  expect(concept()).not.toContain("Report two");
  expect(readFileSync(join(dir, "people", "jordan-lee.md"), "utf8")).not.toContain("Report two");
});

test("--articles given as ./sources/articles/ still hides titles once an article turns private", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  await quiet(() => main(["--brain", dir, "--all", "--articles", "./sources/articles/", "--work", work], { ask: fakeAsk(reply) }));
  const concept = () => readFileSync(join(dir, "concepts", "network-effects.md"), "utf8");
  expect(concept()).toContain("Why marketplaces win");
  writeFileSync(join(dir, "sources", "articles", "marketplaces.md"), "---\ntitle: Why marketplaces win\nvisibility: private\n---\nJordan Lee on flywheels at Acme.");
  await quiet(() => main(["--brain", dir, "--all", "--articles", "./sources/articles/", "--work", work], { ask: empty }));
  expect(concept()).not.toContain("Why marketplaces win");
});

test("a line the user wrote that links the article is left alone, in either shape", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply) }));
  const page = join(dir, "concepts", "network-effects.md");
  const own = "- See also [my notes](../sources/articles/marketplaces.md) from the offsite";
  writeFileSync(page, readFileSync(page, "utf8") + "- [Marketplaces, my copy](../sources/articles/marketplaces.md)\n" + own + "\n");
  writeFileSync(join(dir, "sources", "articles", "marketplaces.md"), "---\ntitle: Why marketplaces win\nvisibility: private\n---\nJordan Lee on flywheels at Acme.");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: empty }));
  const text = readFileSync(page, "utf8");
  expect(text).not.toContain("Why marketplaces win");
  expect(text).toContain("- [Marketplaces, my copy](../sources/articles/marketplaces.md)\n");
  expect(text.split("From a private note").length).toBe(2);
  expect(text).toContain(own);
});

test("a bullet the user wrote is never rewritten, even between two of the tool's own", async () => {
  const dir = brain();
  writeFileSync(join(dir, "sources", "articles", "pricing.md"), "---\ntitle: Pricing notes\nvisibility: world\n---\nJordan Lee on flywheels at Acme.");
  const work = mkdtempSync(join(tmpdir(), "work-"));
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now: new Date("2026-03-04T12:00:00Z") }));
  const page = join(dir, "concepts", "network-effects.md");
  const lines = readFileSync(page, "utf8").split("\n");
  const first = lines.findIndex((l) => l.includes("](../sources/articles/"));
  expect(lines[first + 1]).toContain("](../sources/articles/");
  const mine = "- [My own take on marketplaces](../sources/articles/marketplaces.md)";
  lines.splice(first + 1, 0, mine);
  writeFileSync(page, lines.join("\n"));
  writeFileSync(join(dir, "sources", "articles", "marketplaces.md"), "---\ntitle: Why marketplaces win\nvisibility: private\n---\nJordan Lee on flywheels at Acme.");
  await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: fakeAsk(reply), now: new Date("2026-03-05T12:00:00Z") }));
  const after = readFileSync(page, "utf8");
  expect(after.split("\n")[first + 1]).toBe(mine);
  expect(after.split(mine).length).toBe(2);
  expect(after).not.toContain("Why marketplaces win");
  expect(after).toContain("[Pricing notes](../sources/articles/pricing.md)");
});

test("a refused, cut-off or empty reply uses up one of the tries", async () => {
  for (const answer of [{ ok: false, refused: true }, { ok: false, truncated: true, text: "{" }, { ok: false, error: "the model returned an empty reply" }]) {
    const dir = brain();
    const work = mkdtempSync(join(tmpdir(), "work-"));
    let calls = 0;
    for (let i = 0; i <= MAX_TRIES; i++) await quiet(() => main(["--brain", dir, "--all", "--work", work], { ask: async () => { calls++; return answer; } }));
    expect(calls).toBe(MAX_TRIES);
  }
});

test("loop2: parses block YAML aliases, excludes private concepts under --skip-private, uses article frontmatter date, and sends the article text unmasked", async () => {
  const dir = brain();
  writeFileSync(join(dir, "concepts", "block-alias.md"), "---\ntitle: Block Alias\naliases:\n  - Multi Line Alias\n---\n# Block Alias\n");
  writeFileSync(join(dir, "concepts", "secret-concept.md"), "---\ntitle: Private Thesis\nvisibility: private\n---\n# Private Thesis\n");
  const { index, titles } = conceptIndex(dir, { excludePrivateTitles: true });
  expect(index.get("multi-line-alias")).toBe("concepts/block-alias.md");
  expect(titles).not.toContain("Private Thesis");
  writeFileSync(join(dir, "sources", "articles", "dated.md"), "---\ntitle: Old Essay\ndate: 2019-03-04\nvisibility: world\n---\nJordan Lee discussed sk-" + "A".repeat(24) + ".");
  const work = mkdtempSync(join(tmpdir(), "work-l2-"));
  const seenPrompts = [];
  await quiet(() => main(["--brain", dir, "--all", "--skip-private", "--work", work], { ask: async (_r, p) => { seenPrompts.push(p); return { ok: true, text: reply }; }, now: new Date("2026-12-07T12:00:00Z") }));
  const allPrompts = seenPrompts.join("\n");
  expect(allPrompts).not.toContain("Private Thesis");
  expect(allPrompts).toContain("discussed sk-" + "A".repeat(24));
  expect(readFileSync(join(dir, "people", "jordan-lee.md"), "utf8")).toContain("**2019-03-04** | Discussed in [Old Essay]");
});

test("loop3: fail-closed concept visibility under --skip-private, strips YAML comments, dry-run reports privateRewrites, and --limit rejects non-integers", async () => {
  const { parseArgs } = await import("../../../skills/post-ingestion-enrichment/scripts/extract-signals.mjs");
  expect(() => parseArgs(["--all", "--limit", "0.5"])).toThrow(/positive integer/);
  const dir = brain();
  writeFileSync(join(dir, "concepts", "unmarked.md"), "---\ntitle: Unmarked Internal Concept\n---\n# Unmarked\n");
  writeFileSync(join(dir, "concepts", "world-concept.md"), "---\ntitle: Public Concept\nvisibility: world # ok\n---\n# Public\n");
  const { titles } = conceptIndex(dir, { excludePrivateTitles: true });
  expect(titles).toContain("Public Concept");
  expect(titles).not.toContain("Unmarked Internal Concept");
  const work = mkdtempSync(join(tmpdir(), "work-l3-"));
  let outStr = "";
  const origLog = console.log; console.log = (s) => { outStr = s; };
  try {
    expect(await main(["--brain", dir, "--all", "--skip-private", "--dry-run", "--work", work], { ask: fakeAsk(reply) })).toBe(0);
  } finally { console.log = origLog; }
  const dry = JSON.parse(outStr);
  expect(dry.dryRun).toBe(true);
  expect(typeof dry.privateRewrites).toBe("number");
  expect(dry.conceptTitlesSent).toBe(1);
});

test("review fix: persists new-concepts-pending.json even if writing state.json fails mid-run", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-order-"));
  const statePath = join(work, "state.json");
  const pendingPath = join(work, "new-concepts-pending.json");
  const failingAsk = async (...args) => {
    const out = await fakeAsk(reply)(...args);
    mkdirSync(statePath, { recursive: true });
    writeFileSync(join(statePath, "block"), "force-rename-failure");
    return out;
  };
  await expect(main(["--brain", dir, "--all", "--work", work], { ask: failingAsk })).rejects.toThrow();
  const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
  expect(pending.length).toBeGreaterThan(0);
  expect(pending.some((p) => p.slug === "liquidity-cliffs")).toBe(true);
});

test("review fix: --skip-private blocks articles and concept titles with restricted sensitivity or audience", async () => {
  const { isPublicForExternalSend } = await import("../../../skills/post-ingestion-enrichment/scripts/extract-signals.mjs");
  const sensDoc = "---\ntitle: Sensitive World Note\nvisibility: world\nsensitivity: high\n---\n# Secret\n";
  const audDoc = "---\ntitle: Team World Note\nvisibility: world\naudience: internal\n---\n# Internal\n";
  const okDoc = "---\ntitle: Open Note\nvisibility: world\nsensitivity: low\naudience: public\n---\n# Open\n";
  expect(isPublicForExternalSend(sensDoc)).toBe(false);
  expect(isPublicForExternalSend(audDoc)).toBe(false);
  expect(isPublicForExternalSend(okDoc)).toBe(true);
  expect(isPublicForExternalSend("---\nvisibility: world\naudience: [internal]\n---\n# x\n")).toBe(false);
  expect(isPublicForExternalSend("---\nvisibility: world\naudience:\n  - team\n---\n# x\n")).toBe(false);
  expect(isPublicForExternalSend("---\nvisibility: world\naudience: []\n---\n# x\n")).toBe(false);
  expect(isPublicForExternalSend("---\nvisibility: world\naudience: [public]\n---\n# x\n")).toBe(true);
  expect(isPublicForExternalSend("---\nvisibility: world\nsensitivity: [high]\n---\n# x\n")).toBe(false);
  expect(isPublicForExternalSend("---\nvisibility: world\nsensitivity: [low]\n---\n# x\n")).toBe(true);

  const dir = brain();
  writeFileSync(join(dir, "concepts", "sens-concept.md"), sensDoc);
  writeFileSync(join(dir, "concepts", "aud-concept.md"), audDoc);
  writeFileSync(join(dir, "concepts", "ok-concept.md"), okDoc);
  const { titles } = conceptIndex(dir, { excludePrivateTitles: true });
  expect(titles).toContain("Open Note");
  expect(titles).not.toContain("Sensitive World Note");
  expect(titles).not.toContain("Team World Note");

  writeFileSync(join(dir, "sources", "articles", "sens-article.md"), sensDoc);
  const work = mkdtempSync(join(tmpdir(), "work-sens-"));
  const prompts = [];
  const recAsk = async (role, prompt) => { prompts.push(prompt); return { ok: true, text: reply }; };
  expect(await quiet(() => main(["--brain", dir, "--all", "--skip-private", "--work", work], { ask: recAsk }))).toBe(0);
  expect(prompts.join("\n")).not.toContain("Sensitive World Note");
});

for (const [field, restricted, open] of [
  ["visibility", "private", "world"],
  ["audience", "internal", "world"],
  ["sensitivity", "high", "low"],
]) {
  for (const [first, second] of [[restricted, open], [open, restricted]]) {
    test(`--skip-private rechecks article and concept ${field} after preview (${first} then ${second})`, async () => {
      const dir = brain();
      const markCandidate = (marking) => {
        const visibility = field === "visibility" ? "" : "visibility: world\n";
        const doc = `---\ntitle: Preview candidate\n${visibility}${marking}\n---\nCandidate text\n`;
        writeFileSync(join(dir, "sources", "articles", "candidate.md"), doc);
        writeFileSync(join(dir, "concepts", "candidate.md"), doc);
      };
      markCandidate(`${field}: ${open}`);
      const args = ["--brain", dir, "--all", "--skip-private", "--work", mkdtempSync(join(tmpdir(), "work-"))];
      const prompts = [];
      const ask = async (_role, prompt) => { prompts.push(prompt); return empty(); };
      const log = console.log;
      let preview;
      try {
        console.log = (line) => { preview = JSON.parse(line); };
        expect(await main([...args, "--dry-run"], { ask })).toBe(0);
      } finally { console.log = log; }
      expect(preview.totalEligible).toBe(2);
      expect(preview.conceptTitlesSent).toBe(1);
      expect(prompts).toHaveLength(0);

      markCandidate(`${field}: ${first}\n${field}: ${second}`);
      expect(await quiet(() => main(args, { ask }))).toBe(0);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Why marketplaces win");
      expect(prompts[0]).not.toContain("Preview candidate");
    });
  }
}

test("--skip-private withholds repeated privacy fields from articles and concept titles", async () => {
  const dir = brain();
  const work = mkdtempSync(join(tmpdir(), "work-"));
  const markings = [
    "visibility: private\nvisibility: world",
    "visibility: world\nvisibility: private",
    "visibility : private\nvisibility: world",
    "visibility: world\nvisibility : private",
    "visibility: world\nvisibility: world",
    "visibility: world\n\"visibility\": world",
    "visibility: private\nvisibility: world\nvisibility: world",
    "visibility: world\naudience: [internal]\naudience: world",
    "visibility: world\naudience: world\naudience: internal",
    "visibility: world\nsensitivity:\n  - high\nsensitivity: low",
    "visibility: world\nsensitivity: low\nsensitivity: high",
    "sensitivity: public\naudience: world",
  ];
  for (const [i, marking] of markings.entries()) {
    const doc = `---\ntitle: Withheld ${i}\n${marking}\n---\nWithheld article ${i}\n`;
    writeFileSync(join(dir, "sources", "articles", `candidate-${i}.md`), doc);
    writeFileSync(join(dir, "concepts", `candidate-${i}.md`), doc);
  }
  writeFileSync(join(dir, "concepts", "open.md"), "---\ntitle: Open concept\nvisibility: world\n---\n");
  const prompts = [];
  const ask = async (_role, prompt) => { prompts.push(prompt); return empty(); };
  expect(await quiet(() => main(["--brain", dir, "--all", "--skip-private", "--work", work], { ask }))).toBe(0);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("Why marketplaces win");
  expect(prompts[0]).toContain("Open concept");
  expect(prompts[0]).not.toContain("Withheld");
});
