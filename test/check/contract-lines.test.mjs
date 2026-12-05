import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, CONTRACT, run, skill, tree } from "./_import.mjs";
import { listFiles } from "../../tools/check/lib.mjs";
import {
  CODE_DRIFT,
  CODE_MISSING_SKILL,
  CODE_SCHEMA,
  CODE_UNREGISTERED,
  extractContractLines,
} from "../../tools/check/rules/contract-lines.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SUBFILE_RE = /^(?:sections|references)\/.+\.md$/;
const sha = (s) => createHash("sha256").update(s).digest("hex");

function readTrackedSkillMdFiles(repoRoot, files, skillName) {
  const prefix = "skills/" + skillName + "/";
  const sub = files
    .filter((f) => f.startsWith(prefix) && SUBFILE_RE.test(f.slice(prefix.length)))
    .map((f) => f.slice(prefix.length))
    .sort();
  const paths = [...(files.includes(prefix + "SKILL.md") ? ["SKILL.md"] : []), ...sub];
  return paths.map((p) => ({ path: p, text: readFileSync(join(repoRoot, prefix + p), "utf8") }));
}

function buildContract(files) {
  const entries = extractContractLines(files).map((u) => ({
    id: u.id,
    file: u.file,
    text: u.norm,
    text_sha256: u.text_sha256,
  }));
  return JSON.stringify(entries, null, 2) + "\n";
}

const RICH_SKILL = [
  "---",
  "name: demo",
  "description: Verifies live state before taking action.",
  "triggers:",
  '  - "verify live state"',
  "---",
  "",
  "# Demo",
  "",
  "Plain intro sentence.",
  "",
  "- You **MUST** verify live state",
  "  before replying.",
  "> **NEVER** skip the _final_ check with `smart` “quotes”.",
  "- `# Never guess` stays single-pass normalized.",
  "",
  "| Step | Rule |",
  "|---|---|",
  "| 1 | Always confirm before writing |",
  "",
  "```bash",
  "# MUST NEVER fire inside a shell fence",
  "echo done",
  "```",
  "",
  "```",
  "SUMMARY: one plain line",
  "```",
  "",
].join("\n");

test("a tree with no cases/*/contract-lines.json passes", () => {
  expect(run({ "skills/demo/SKILL.md": skill("demo") }, "contract-lines")).toEqual([]);
});

test("a valid skill with multi-line joins, tables, format fences, CRLF and sections passes", () => {
  const section = "# Extra\n\nYou MUST keep this section rule.\n";
  const ref = "# Ref\n\nNever fabricate output.\n";
  const contract = buildContract([
    { path: "SKILL.md", text: RICH_SKILL },
    { path: "references/guide.md", text: ref },
    { path: "sections/extra.md", text: section },
  ]);
  const findings = run({
    "skills/demo/SKILL.md": RICH_SKILL.replace(/\n/g, "\r\n"),
    "skills/demo/sections/extra.md": section,
    "skills/demo/references/guide.md": ref,
    "cases/demo/contract-lines.json": contract,
  }, "contract-lines");
  expect(findings).toEqual([]);
});

test("missing SKILL.md or missing cited section file fails with CODE_MISSING_SKILL without echoing unknown filenames", () => {
  const contract = buildContract([{ path: "SKILL.md", text: RICH_SKILL }]);
  const missingSkill = run({ "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(missingSkill.length).toBe(1);
  expect(missingSkill[0].path).toBe("cases/demo/contract-lines.json");
  expect(missingSkill[0].message).toContain(CODE_MISSING_SKILL);
  expect(missingSkill[0].message).toContain("skills/demo/SKILL.md");

  const marker = "SYNTHETIC_MISSING_SECTION";
  const section = "# Extra\n\nYou MUST keep this section rule.\n";
  const withSection = buildContract([
    { path: "SKILL.md", text: RICH_SKILL },
    { path: "sections/" + marker + ".md", text: section },
  ]);
  const missingSub = run({
    "skills/demo/SKILL.md": RICH_SKILL,
    "cases/demo/contract-lines.json": withSection,
  }, "contract-lines");
  expect(missingSub.length).toBe(1);
  expect(missingSub[0].message).toContain(CODE_MISSING_SKILL);
  expect(missingSub[0].message).toContain("missing skill file");
  expect(missingSub[0].message).not.toContain(marker);
});

test("a sealed case missing contract-lines.json or with a linked sealed.manifest.json fails with CODE_SCHEMA", () => {
  const findings = run({
    "skills/demo/SKILL.md": skill("demo"),
    "cases/demo/sealed.manifest.json": "{}\n",
  }, "contract-lines");
  expect(findings.length).toBe(1);
  expect(findings[0].path).toBe("cases/demo/contract-lines.json");
  expect(findings[0].message).toContain(CODE_SCHEMA);
  expect(findings[0].message).toContain("sealed case");

  // Live symlinked sealed.manifest.json with no contract-lines.json
  const rootLive = tree({
    "gskills.json": CONTRACT,
    "skills/demo/SKILL.md": skill("demo"),
    "cases/demo/everyday.txt": "Check state.\n",
    "elsewhere.manifest.json": "{}\n",
  });
  symlinkSync(join(rootLive, "elsewhere.manifest.json"), join(rootLive, "cases/demo/sealed.manifest.json"));
  const fLive = check(rootLive, { only: ["contract-lines"] }).findings;
  expect(fLive.length).toBe(1);
  expect(fLive[0].path).toBe("cases/demo/sealed.manifest.json");
  expect(fLive[0].message).toContain(CODE_SCHEMA);
  expect(fLive[0].message).toContain("symbolic link");

  // Dangling symlinked sealed.manifest.json with no contract-lines.json
  const rootDangling = tree({
    "gskills.json": CONTRACT,
    "skills/demo/SKILL.md": skill("demo"),
    "cases/demo/everyday.txt": "Check state.\n",
  });
  symlinkSync(join(rootDangling, "does-not-exist.json"), join(rootDangling, "cases/demo/sealed.manifest.json"));
  const fDangling = check(rootDangling, { only: ["contract-lines"] }).findings;
  expect(fDangling.length).toBe(1);
  expect(fDangling[0].path).toBe("cases/demo/sealed.manifest.json");
  expect(fDangling[0].message).toContain(CODE_SCHEMA);
  expect(fDangling[0].message).toContain("symbolic link");
});

test("symlinked contract-lines.json or skill files are refused before any rule reads them", () => {
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "You MUST verify live state.",
    "",
  ].join("\n");
  const contract = buildContract([{ path: "SKILL.md", text: base }]);

  // 1) Symlinked contract-lines.json
  const root1 = tree({
    "gskills.json": CONTRACT,
    "skills/demo/SKILL.md": base,
    "cases/demo/everyday.txt": "Check state.\n",
    "elsewhere.json": contract,
  });
  symlinkSync(join(root1, "elsewhere.json"), join(root1, "cases/demo/contract-lines.json"));
  const f1 = check(root1, { only: ["contract-lines"] }).findings;
  expect(f1.length).toBe(1);
  expect(f1[0].message).toContain(CODE_SCHEMA);
  expect(f1[0].message).toContain("symbolic link");

  // 2) Symlinked SKILL.md
  const root2 = tree({
    "gskills.json": CONTRACT,
    "skills/demo/notes.txt": "placeholder\n",
    "cases/demo/contract-lines.json": contract,
    "elsewhere.md": base,
  });
  symlinkSync(join(root2, "elsewhere.md"), join(root2, "skills/demo/SKILL.md"));
  const f2 = check(root2, { only: ["contract-lines"] }).findings;
  expect(f2.length).toBe(1);
  expect(f2[0].message).toContain(CODE_MISSING_SKILL);
  expect(f2[0].message).toContain("symbolic link");

  // 3) Symlinked section file under skills/<skill>/sections/
  const section = "# Extra\n\nYou MUST keep this section rule.\n";
  const withSection = buildContract([
    { path: "SKILL.md", text: base },
    { path: "sections/extra.md", text: section },
  ]);
  const root3 = tree({
    "gskills.json": CONTRACT,
    "skills/demo/SKILL.md": base,
    "skills/demo/sections/placeholder.txt": "x\n",
    "cases/demo/contract-lines.json": withSection,
    "elsewhere-section.md": section,
  });
  symlinkSync(join(root3, "elsewhere-section.md"), join(root3, "skills/demo/sections/extra.md"));
  const f3 = check(root3, { only: ["contract-lines"] }).findings;
  expect(f3.some((f) => f.message.includes(CODE_MISSING_SKILL) && f.message.includes("symbolic link"))).toBe(true);

  // 4) Symlinked contract-lines.json inside a real git checkout (where git ls-files lists symlinks)
  const rootGit = tree({
    "gskills.json": CONTRACT,
    "skills/demo/SKILL.md": base,
    "cases/demo/everyday.txt": "Check state.\n",
    "elsewhere.json": contract,
  });
  symlinkSync(join(rootGit, "elsewhere.json"), join(rootGit, "cases/demo/contract-lines.json"));
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  expect(spawnSync("git", ["init", "-q"], { cwd: rootGit, env: gitEnv }).status).toBe(0);
  expect(spawnSync("git", ["add", "-A"], { cwd: rootGit, env: gitEnv }).status).toBe(0);
  const fGit = check(rootGit, { only: ["contract-lines"] }).findings;
  expect(fGit.length).toBe(1);
  expect(fGit[0].message).toContain(CODE_SCHEMA);
  expect(fGit[0].message).toContain("symbolic link");

  // 5) Symlinked SKILL.md inside a git checkout is excluded from listFiles so frontmatter never reads it
  const marker = "SYNTHETIC_LINKED_FRONTMATTER";
  const rootGitSkill = tree({
    "gskills.json": CONTRACT,
    "skills/demo/notes.txt": "placeholder\n",
    "cases/demo/contract-lines.json": contract,
    "outside.md": "---\nname: " + marker + "\ndescription: External target.\n---\n",
  });
  symlinkSync(join(rootGitSkill, "outside.md"), join(rootGitSkill, "skills/demo/SKILL.md"));
  expect(spawnSync("git", ["init", "-q"], { cwd: rootGitSkill, env: gitEnv }).status).toBe(0);
  expect(spawnSync("git", ["add", "-A"], { cwd: rootGitSkill, env: gitEnv }).status).toBe(0);
  const fGitBoth = check(rootGitSkill, { only: ["frontmatter", "contract-lines"], gbrain: false }).findings;
  expect(fGitBoth.some((f) => f.rule === "contract-lines" && f.message.includes(CODE_MISSING_SKILL) && f.message.includes("symbolic link"))).toBe(true);
  expect(fGitBoth.every((f) => !f.message.includes(marker))).toBe(true);
});

test("unreadable skill subdirectories report CODE_MISSING_SKILL instead of aborting", () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return;
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "You MUST verify live state.",
    "",
  ].join("\n");
  const contract = buildContract([{ path: "SKILL.md", text: base }]);
  const root = tree({
    "gskills.json": CONTRACT,
    "skills/demo/SKILL.md": base,
    "skills/demo/references/note.md": "# Note\n\nPlain line.\n",
    "cases/demo/contract-lines.json": contract,
  });
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  expect(spawnSync("git", ["init", "-q"], { cwd: root, env: gitEnv }).status).toBe(0);
  expect(spawnSync("git", ["add", "-A"], { cwd: root, env: gitEnv }).status).toBe(0);
  const locked = join(root, "skills/demo/references");
  chmodSync(locked, 0o000);
  try {
    const findings = check(root, { only: ["contract-lines"] }).findings;
    expect(findings.length).toBe(1);
    expect(findings[0].message).toContain(CODE_MISSING_SKILL);
    expect(findings[0].message).toContain("skills/demo/references directory is not readable");
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("weakened or edited MUST/NEVER lines in SKILL.md fail cleanly with CODE_DRIFT and no source text leakage", () => {
  const marker = "SYNTHETIC_MARKER_NEVER_ECHO";
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "You MUST verify live state before replying.",
    "You MUST NEVER send without approval.",
    "You MUST log the file path.",
    "",
  ].join("\n");
  const contract = buildContract([{ path: "SKILL.md", text: base }]);

  // 1) Weakened out of contract status altogether (MUST -> Consider).
  const weakenedOut = base.replace("You MUST verify live state before replying.", "Consider verifying " + marker + " before replying.");
  const f1 = run({ "skills/demo/SKILL.md": weakenedOut, "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(f1.length).toBe(1);
  expect(f1[0].path).toBe("cases/demo/contract-lines.json");
  expect(f1[0].line).toBeGreaterThan(0);
  expect(f1[0].message).toContain(CODE_DRIFT);
  expect(f1[0].message).toContain("weakened: dropped must");
  expect(f1[0].message).toContain("sha256=");
  expect(f1[0].message).not.toContain(marker);

  // 2) Weakened partially (drops must and never, keeps ask).
  const weakenedPart = base.replace("You MUST NEVER send without approval.", "Ask before sending.");
  const f2 = run({ "skills/demo/SKILL.md": weakenedPart, "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(f2.length).toBe(1);
  expect(f2[0].message).toContain(CODE_DRIFT);
  expect(f2[0].message).toContain("dropped must, never");

  // 3) Edited while keeping the same category (must -> must).
  const editedSame = base.replace("You MUST log the file path.", "You MUST log " + marker + ".");
  const f3 = run({ "skills/demo/SKILL.md": editedSame, "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(f3.length).toBe(1);
  expect(f3[0].message).toContain(CODE_DRIFT);
  expect(f3[0].message).toContain("B:SKILL:0008");
  expect(f3[0].message).not.toContain(marker);
});

test("shifted lines and removed lines are distinguished cleanly without duplicate unregistered findings", () => {
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "Never guess.",
    "You MUST verify the result.",
    "",
  ].join("\n");
  const contract = buildContract([{ path: "SKILL.md", text: base }]);

  // Insert two plain lines above -> both contract lines shift down by 2.
  const shifted = base.replace("Never guess.", "Intro line one.\nIntro line two.\nNever guess.");
  const fShift = run({ "skills/demo/SKILL.md": shifted, "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(fShift.length).toBe(2);
  expect(fShift.every((f) => f.message.includes(CODE_DRIFT) && f.message.includes("shifted from"))).toBe(true);
  expect(fShift[0].message).toContain("B:SKILL:0008");
  expect(fShift[1].message).toContain("B:SKILL:0009");

  // Delete line 6 ("Never guess.") so line 7 shifts up into line 6.
  const deletedFirst = base.replace("Never guess.\n", "");
  const fDel = run({ "skills/demo/SKILL.md": deletedFirst, "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(fDel.length).toBe(2);
  expect(fDel.some((f) => f.message.includes("B:SKILL:0007 shifted from skills/demo/SKILL.md:7 to skills/demo/SKILL.md:6"))).toBe(true);
  expect(fDel.some((f) => f.message.includes("B:SKILL:0006 (never) is missing from skills/demo/SKILL.md"))).toBe(true);
});

test("a contract line moved from SKILL.md into sections/ is flagged as moved", () => {
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "You MUST verify live state.",
    "Never guess.",
    "",
  ].join("\n");
  const contract = buildContract([{ path: "SKILL.md", text: base }]);
  const movedSkill = base.replace("Never guess.\n", "");
  const section = "# Notes\n\nNever guess.\n";
  const findings = run({
    "skills/demo/SKILL.md": movedSkill,
    "skills/demo/sections/notes.md": section,
    "cases/demo/contract-lines.json": contract,
  }, "contract-lines");
  expect(findings.length).toBe(1);
  expect(findings[0].message).toContain(CODE_DRIFT);
  expect(findings[0].message).toContain("B:SKILL:0007 (skills/demo/SKILL.md:7) moved to skills/demo/sections/notes.md:3 (B:notes:0003)");
});

test("a format line downgraded into a shell fence or plain text fails with CODE_DRIFT", () => {
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "```",
    "SUMMARY: plain result",
    "```",
    "",
  ].join("\n");
  const contract = buildContract([{ path: "SKILL.md", text: base }]);

  // Fence turned into a bash fence -> format line is no longer extracted.
  const asBash = base.replace("```\nSUMMARY:", "```bash\nSUMMARY:");
  const fBash = run({ "skills/demo/SKILL.md": asBash, "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(fBash.length).toBe(1);
  expect(fBash[0].message).toContain(CODE_DRIFT);

  // Fence removed -> same text at line 7 is plain prose with no category.
  const asPlain = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "",
    "SUMMARY: plain result",
    "",
  ].join("\n");
  const fPlain = run({ "skills/demo/SKILL.md": asPlain, "cases/demo/contract-lines.json": contract }, "contract-lines");
  expect(fPlain.length).toBe(1);
  expect(fPlain[0].message).toContain(CODE_DRIFT);
  expect(fPlain[0].message).toContain("no longer extracted as a contract line");
});

test("an unregistered MUST/NEVER contract line added to SKILL.md fails with CODE_UNREGISTERED without echoing source text", () => {
  const marker = "SYNTHETIC_UNREGISTERED_VALUE";
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "You MUST verify live state.",
    "",
  ].join("\n");
  const contract = buildContract([{ path: "SKILL.md", text: base }]);
  const extended = base + "NEVER leak " + marker + " without approval.\n";
  const findings = run({
    "skills/demo/SKILL.md": extended,
    "cases/demo/contract-lines.json": contract,
  }, "contract-lines");
  expect(findings.length).toBe(1);
  expect(findings[0].path).toBe("skills/demo/SKILL.md");
  expect(findings[0].line).toBe(7);
  expect(findings[0].message).toContain(CODE_UNREGISTERED);
  expect(findings[0].message).toContain("B:SKILL:0007");
  expect(findings[0].message).toContain("never");
  expect(findings[0].message).not.toContain(marker);
});

test("malformed JSON and schema violations fail with CODE_SCHEMA without echoing raw values or unknown paths", () => {
  const marker = "SYNTHETIC_BAD_JSON_VALUE";
  const pathMarker = "SYNTHETIC_UNKNOWN_PATH";
  const base = [
    "---",
    "name: demo",
    "description: Verifies live state before taking action.",
    "---",
    "",
    "You MUST verify live state.",
    "",
  ].join("\n");

  const badJson = run({ "skills/demo/SKILL.md": base, "cases/demo/contract-lines.json": "{" + marker }, "contract-lines");
  expect(badJson.length).toBe(1);
  expect(badJson[0].message).toContain(CODE_SCHEMA);
  expect(badJson[0].message).toContain("not valid JSON");
  expect(badJson[0].message).not.toContain(marker);

  const emptyArr = run({ "skills/demo/SKILL.md": base, "cases/demo/contract-lines.json": "[]" }, "contract-lines");
  expect(emptyArr.length).toBe(1);
  expect(emptyArr[0].message).toContain(CODE_SCHEMA);

  const nonArr = run({ "skills/demo/SKILL.md": base, "cases/demo/contract-lines.json": "{}" }, "contract-lines");
  expect(nonArr.length).toBe(1);
  expect(nonArr[0].message).toContain(CODE_SCHEMA);

  // Bad digest emits CODE_SCHEMA and suppresses duplicate CODE_UNREGISTERED for the same id.
  const badSha = JSON.stringify([
    { id: "B:SKILL:0006", file: "SKILL.md", text: "You MUST verify live state.", text_sha256: "0".repeat(64) },
  ], null, 2);
  const fSha = run({ "skills/demo/SKILL.md": base, "cases/demo/contract-lines.json": badSha }, "contract-lines");
  expect(fSha.length).toBe(1);
  expect(fSha[0].message).toContain(CODE_SCHEMA);
  expect(fSha[0].message).toContain("does not match sha256(text)");

  // Duplicate id, bad id, mismatched stem on unknown path, escaping file path, non-object entry, empty text.
  const validEntry = { id: "B:SKILL:0006", file: "SKILL.md", text: "You MUST verify live state.", text_sha256: sha("You MUST verify live state.") };
  const badEntries = JSON.stringify([
    validEntry,
    validEntry,
    { id: "B:SKILL:6", file: "SKILL.md", text: "You MUST check.", text_sha256: sha("You MUST check.") },
    { id: "B:OTHER:0006", file: "references/" + pathMarker + ".md", text: "You MUST check.", text_sha256: sha("You MUST check.") },
    { id: "B:SKILL:0000", file: "SKILL.md", text: "You MUST check.", text_sha256: sha("You MUST check.") },
    { id: "B:SKILL:0007", file: "../other/SKILL.md", text: "You MUST check.", text_sha256: sha("You MUST check.") },
    { id: "B:SKILL:0008", file: "SKILL.md", text: "   ", text_sha256: "not-hex" },
    null,
  ], null, 2);
  const fBad = run({ "skills/demo/SKILL.md": base, "cases/demo/contract-lines.json": badEntries }, "contract-lines");
  const msgs = fBad.map((f) => f.message);
  expect(msgs.some((m) => m.includes("repeats an earlier contract line id"))).toBe(true);
  expect(msgs.some((m) => m.includes("entry #3 has an invalid id"))).toBe(true);
  expect(msgs.some((m) => m.includes("entry #4 id stem does not match its file field"))).toBe(true);
  expect(msgs.some((m) => m.includes("entry #5 has an invalid line number"))).toBe(true);
  expect(msgs.some((m) => m.includes("entry #6 has an invalid file path"))).toBe(true);
  expect(msgs.some((m) => m.includes("non-empty text string"))).toBe(true);
  expect(msgs.some((m) => m.includes("64-character lowercase hex"))).toBe(true);
  expect(msgs.some((m) => m.includes("entry #8 must be an object"))).toBe(true);
  expect(fBad.every((f) => f.message.includes(CODE_SCHEMA))).toBe(true);
  expect(msgs.every((m) => !m.includes("../other/SKILL.md") && !m.includes(pathMarker))).toBe(true);
});

test("the repository's own cases/*/contract-lines.json files pass cleanly and match tracked extraction by digest", () => {
  expect(check(REPO, { only: ["contract-lines"] }).findings).toEqual([]);
  const files = listFiles(REPO);
  const skills = files
    .map((f) => /^cases\/([^/]+)\/contract-lines\.json$/.exec(f)?.[1])
    .filter(Boolean)
    .sort();
  expect(skills.length).toBeGreaterThanOrEqual(10);
  for (const s of skills) {
    const raw = readFileSync(join(REPO, "cases", s, "contract-lines.json"), "utf8");
    const extracted = extractContractLines(readTrackedSkillMdFiles(REPO, files, s))
      .map((u) => ({ id: u.id, file: u.file, text: u.norm, text_sha256: u.text_sha256 }));
    const want = JSON.stringify(extracted, null, 2) + "\n";
    expect(sha(want)).toBe(sha(raw));
  }
});
