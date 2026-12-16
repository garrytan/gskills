import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cut, cutInRoot, CutError, normalize, readMaterialFile, REPO, scan, verify, writeCut } from "../../tools/cases/cut.mjs";
import { pinProblems, runnerDir } from "../../runner/src/runner.ts";

setDefaultTimeout(30_000);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const PILOT = {
  core: ["live-state-check", "tool-loop-breaker", "brainstorm-lsd", "brain-plan"],
  scripts: ["task-hygiene", "atom-keep-delete", "catch-up", "content-atom-extractor", "file-archive-ingestion", "brain-librarian"],
};
const CANDIDATES = [...PILOT.core.map((s) => [s, "core"]), ...PILOT.scripts.flatMap((s) => [[s, "text-only"], [s, "tools-only"]])];
const materials = readMaterialFile();
const linesOf = (t) => t.replace(/\n$/, "").split("\n");
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof CutError) return e.code;
    throw e;
  }
  return null;
};

/** Each line of the cut is a line of the full text, in order, or that line with or without one listed sentence. */
function removalOnly(full, cutText, partials) {
  const F = linesOf(full).map((l) => l.replace(/\s+$/, ""));
  let j = 0;
  for (const c of linesOf(cutText)) {
    let found = false;
    for (; j < F.length && !found; j++) {
      const p = partials.find((x) => x.line === j + 1);
      found = c === F[j] || (p !== undefined && (c === F[j].replace(p.text, "").replace(/\s+$/, "") || c === p.text.trim()));
    }
    if (!found) return c;
  }
  return null;
}

describe("the 16 Phase 1 candidates", () => {
  for (const [skill, variant] of CANDIDATES) {
    test(skill + " " + variant + ": cut by removal only, keeping what the variant keeps", () => {
      const dir = join(REPO, "skills", skill);
      const full = readFileSync(join(dir, "SKILL.md"), "utf8");
      const r = cutInRoot(REPO, skill, variant);
      const text = r.files.get("SKILL.md").data.toString();
      const partials = (materials[skill]?.material ?? []).filter((m) => m.text !== undefined);
      expect(removalOnly(full, text, partials)).toBeNull();
      expect(cutInRoot(REPO, skill, variant).files.get("SKILL.md").data.equals(r.files.get("SKILL.md").data)).toBe(true);
      expect(r.summary.words_cut).toBeLessThan(r.summary.words_full);

      const F = linesOf(full);
      const s = scan(F);
      const fm = F.filter((_, i) => s.kind[i] === "fm").join("\n");
      expect(text.startsWith(fm + "\n")).toBe(true);
      const cutLines = new Set(linesOf(text));
      for (let i = 0; i < F.length; i++) if (s.kind[i] === "heading") expect(cutLines.has(F[i])).toBe(true);
      const contract = JSON.parse(readFileSync(join(REPO, "cases", skill, "contract-lines.json"), "utf8"));
      expect(r.summary.contract_lines_kept).toBe(contract.length);

      const files = readdirSync(dir, { recursive: true }).filter((f) => statSync(join(dir, f)).isFile()).sort();
      for (const f of files) {
        const isScript = f.startsWith("scripts/");
        if (variant !== "tools-only" && isScript) expect(r.files.has(f)).toBe(false);
        else if (f !== "SKILL.md") {
          expect(r.files.get(f).data.equals(readFileSync(join(dir, f)))).toBe(true);
          expect(r.files.get(f).mode).toBe(statSync(join(dir, f)).mode & 0o777);
        }
      }
      expect([...r.files.keys()].every((f) => files.includes(f))).toBe(true);

      if (variant === "text-only") {
        const removed = new Set(materials[skill].material.filter((m) => m.lines).flatMap((m) => {
          const [a, b] = String(m.lines).split("-").map(Number);
          return Array.from({ length: (b ?? a) - a + 1 }, (_, k) => a + k);
        }));
        for (let i = 0; i < F.length; i++) if (F[i].trim() && !removed.has(i + 1) && !partials.some((p) => p.line === i + 1)) expect(cutLines.has(F[i].replace(/\s+$/, ""))).toBe(true);
        expect(text).not.toContain("scripts/");
      }
    });
  }

  test("core and tools-only keep every numbered step", () => {
    for (const [skill, variant] of CANDIDATES.filter(([, v]) => v !== "text-only")) {
      const F = linesOf(readFileSync(join(REPO, "skills", skill, "SKILL.md"), "utf8"));
      const s = scan(F);
      const kept = new Set(linesOf(cutInRoot(REPO, skill, variant).files.get("SKILL.md").data.toString()));
      for (let i = 0; i < F.length; i++) if (s.kind[i] === "text" && /^\s*\d+[.)]\s+\S/.test(F[i])) expect(kept.has(F[i].replace(/\s+$/, ""))).toBe(true);
    }
  });

  test("tools-only holds every line of its script material and text-only none of it", () => {
    for (const skill of PILOT.scripts) {
      const F = linesOf(readFileSync(join(REPO, "skills", skill, "SKILL.md"), "utf8"));
      const tools = linesOf(cutInRoot(REPO, skill, "tools-only").files.get("SKILL.md").data.toString());
      const text = cutInRoot(REPO, skill, "text-only").files.get("SKILL.md").data.toString();
      for (const m of materials[skill].material) {
        if (m.text !== undefined) {
          expect(tools.some((l) => l === m.text.trim() || l === F[m.line - 1])).toBe(true);
          expect(text).not.toContain(m.text.trim());
          continue;
        }
        const [a, b] = String(m.lines).split("-").map(Number);
        for (let i = a; i <= (b ?? a); i++) if (F[i - 1].trim()) expect(tools).toContain(F[i - 1].replace(/\s+$/, ""));
      }
    }
  });
});

const dir = runnerDir();
const ready = pinProblems(dir).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(dir).join("; "));

describe.skipIf(!ready)("with the pinned runner's contract-line extractor", () => {
  test("every contract line is found where the runner's extractor finds it", async () => {
    const { contractLines, readSkillFiles } = await import(join(dir, "src/skill-eval/lock/contract-lines.ts"));
    for (const skill of [...PILOT.core, ...PILOT.scripts]) {
      const units = contractLines(readSkillFiles(join(REPO, "skills", skill)));
      const listed = JSON.parse(readFileSync(join(REPO, "cases", skill, "contract-lines.json"), "utf8"));
      expect(units.map((u) => [u.id, u.norm])).toEqual(listed.map((l) => [l.id, l.text]));
      for (const u of units) expect(normalize(u.norm)).toBe(u.norm);
    }
  });

  test("the runner reads every contract line of the full skill as kept in each candidate", async () => {
    const { contractLines, readSkillFiles, lineFates } = await import(join(dir, "src/skill-eval/lock/contract-lines.ts"));
    for (const [skill, variant] of CANDIDATES) {
      const out = mkdtempSync(join(tmpdir(), "gskills-cut-fates-"));
      writeCut(cutInRoot(REPO, skill, variant).files, out);
      const fates = lineFates(contractLines(readSkillFiles(join(REPO, "skills", skill))), readSkillFiles(out));
      expect(fates.filter((f) => f.class !== "kept").map((f) => skill + " " + variant + " " + f.id + " " + f.class)).toEqual([]);
    }
  });
});

const FIXTURE = [
  "---",
  "name: demo",
  "description: A demo.",
  "---",
  "",
  "# Demo",
  "",
  "Intro sentence without a stop",
  "Run the helper script now.",
  "You must keep this line.",
  "",
  "## Steps",
  "",
  "1. **First.** Do the first thing",
  "   and carry on.",
  "   - a detail nobody needs",
  "2. **Second.** Never skip it.",
  "",
  "```bash",
  "node skills/demo/scripts/run.mjs --go",
  "```",
  "",
  "| A | B |",
  "|---|---|",
  "| one | plain |",
  "| two | you must not drop this row |",
  "",
].join("\n");

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "gskills-cut-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}
const line = (id, text) => ({ id: "B:SKILL:" + String(id).padStart(4, "0"), file: "SKILL.md", text, text_sha256: sha(text) });
const CONTRACT = [line(10, "You must keep this line."), line(17, "Second. Never skip it."), line(26, "| two | you must not drop this row |")];

describe("cut on a small invented skill", () => {
  test("core keeps front matter, headings, numbered steps and contract lines, with their table header", () => {
    const root = fixture({ "SKILL.md": FIXTURE.replace(/```bash[\s\S]*?```\n/, "") });
    const r = cut(root, "demo", "core", [line(10, "You must keep this line."), line(17, "Second. Never skip it."), line(23, "| two | you must not drop this row |")], null);
    expect(r.files.get("SKILL.md").data.toString()).toBe(
      ["---", "name: demo", "description: A demo.", "---", "", "# Demo", "", "You must keep this line.", "", "## Steps", "", "1. **First.** Do the first thing", "   and carry on.", "2. **Second.** Never skip it.", "", "| A | B |", "|---|---|", "| two | you must not drop this row |", ""].join("\n"),
    );
  });

  const scripted = () => fixture({ "SKILL.md": FIXTURE, "scripts/run.mjs": "console.log(1)\n", "notes.txt": "x\n" });
  const material = (extra = {}) => ({ skill_md_sha256: sha(FIXTURE), material: [{ lines: "19-21", why: "runs it" }], kept_references: [{ line: 9, why: "names the script" }], ...extra });

  test("text-only drops the scripts and their material and keeps the rest; tools-only is core plus both", () => {
    const text = cut(scripted(), "demo", "text-only", CONTRACT, material());
    expect([...text.files.keys()]).toEqual(["SKILL.md", "notes.txt"]);
    expect(text.files.get("SKILL.md").data.toString()).not.toContain("run.mjs");
    expect(text.files.get("SKILL.md").data.toString()).toContain("Run the helper script now.");
    const tools = cut(scripted(), "demo", "tools-only", CONTRACT, material());
    expect([...tools.files.keys()]).toEqual(["SKILL.md", "notes.txt", "scripts/run.mjs"]);
    expect(tools.files.get("SKILL.md").data.toString()).toContain("node skills/demo/scripts/run.mjs --go");
    expect(tools.files.get("SKILL.md").data.toString()).not.toContain("a detail nobody needs");
  });

  test("refusals", () => {
    expect(code(() => cut(scripted(), "demo", "core", CONTRACT, material()))).toBe("CUT_VARIANT");
    expect(code(() => cut(fixture({ "SKILL.md": FIXTURE }), "demo", "text-only", CONTRACT, material()))).toBe("CUT_VARIANT");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, null))).toBe("CUT_MATERIAL");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ skill_md_sha256: sha("other") })))).toBe("CUT_STALE");
    expect(code(() => cut(scripted(), "demo", "text-only", [line(10, "You must keep that line.")], material()))).toBe("CUT_CONTRACT_UNRESOLVED");
    expect(code(() => cut(scripted(), "demo", "text-only", [{ ...CONTRACT[0], text_sha256: sha("x") }], material()))).toBe("CUT_CONTRACT_SHA");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ material: [{ lines: "10", why: "x" }] })))).toBe("CUT_MATERIAL_CONTRACT");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ material: [{ lines: "19-20", why: "x" }] })))).toBe("CUT_MATERIAL");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ kept_references: [] })))).toBe("CUT_REFERENCE_UNLISTED");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ material: [{ lines: "19-21", why: "x" }, { lines: "15", why: "x" }], kept_references: [{ line: 9, why: "x" }, { line: 15, why: "x" }] })))).toBe("CUT_REFERENCE_GONE");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ material: [{ lines: "15", why: "x" }], kept_references: [] })))).toBe("CUT_PATH_LEFT");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ material: [{ lines: "9", why: "x" }, { lines: "19-21", why: "x" }], kept_references: [] })))).toBe("CUT_UNIT_MERGED");
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ material: [{ lines: "19-21", why: "x" }, { line: 9, text: "helper script", why: "x" }] })))).toBe(null);
    expect(code(() => cut(scripted(), "demo", "text-only", CONTRACT, material({ material: [{ lines: "19-21", why: "x" }, { line: 9, text: "absent", why: "x" }] })))).toBe("CUT_MATERIAL");
    const linked = scripted();
    symlinkSync(join(linked, "notes.txt"), join(linked, "scripts", "more.mjs"));
    expect(code(() => cut(linked, "demo", "tools-only", CONTRACT, material()))).toBe("CUT_LINK");
  });

  test("a linked skill folder or contract-lines.json is refused", () => {
    const outside = fixture({ "SKILL.md": FIXTURE });
    const root = fixture({ "cases/demo/contract-lines.json": "[]" });
    mkdirSync(join(root, "skills"));
    symlinkSync(outside, join(root, "skills", "demo"));
    expect(code(() => cutInRoot(root, "demo", "core"))).toBe("CUT_LINK");
    expect(code(() => cut(join(root, "skills", "demo"), "demo", "core", [], null))).toBe("CUT_LINK");
    const root2 = fixture({ "skills/demo/SKILL.md": FIXTURE, "elsewhere.json": "[]" });
    mkdirSync(join(root2, "cases", "demo"), { recursive: true });
    symlinkSync(join(root2, "elsewhere.json"), join(root2, "cases", "demo", "contract-lines.json"));
    expect(code(() => cutInRoot(root2, "demo", "core"))).toBe("CUT_LINK");
  });

  test("writeCut never deletes files in a folder it was not asked to replace", () => {
    const out = fixture({ "keep.txt": "x\n" });
    expect(code(() => writeCut(new Map([["SKILL.md", { data: Buffer.from("y\n"), mode: 0o644 }]]), out))).toBe("CUT_OUT_USED");
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("x\n");
  });

  test("build refuses an --out folder that already holds files", () => {
    const out = fixture({ "keep.txt": "x\n" });
    const r = spawnSync("node", [join(REPO, "tools/cases/cut.mjs"), "build", "--skill", "brain-plan", "--variant", "core", "--out", out], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CUT_OUT_USED");
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("x\n");
  });
});

describe("verify", () => {
  const sh = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = (cwd, msg) => {
    sh(cwd, "add", "-A");
    sh(cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", msg);
    return sh(cwd, "rev-parse", "HEAD");
  };
  const skillText = FIXTURE.replace(/```bash[\s\S]*?```\n/, "");
  const contract = [line(10, "You must keep this line."), line(17, "Second. Never skip it."), line(23, "| two | you must not drop this row |")];

  test("passes on the cut's own commit and on a later base that leaves the skill alone, and refuses anything else", () => {
    const root = fixture({ "skills/demo/SKILL.md": skillText, "cases/demo/contract-lines.json": JSON.stringify(contract), "README.md": "x\n" });
    sh(root, "init", "-q");
    const base = commit(root, "base");
    writeCut(cutInRoot(root, "demo", "core").files, join(root, "skills", "demo"), { replace: true });
    expect(readdirSync(root).filter((n) => n.startsWith(".cut-"))).toEqual([]);
    const candidate = commit(root, "candidate");
    expect(verify(root, candidate, "demo", "core").commit).toBe(candidate);
    sh(root, "checkout", "-q", base);
    writeFileSync(join(root, "README.md"), "y\n");
    const later = commit(root, "later");
    expect(verify(root, candidate, "demo", "core", later).base).toBe(later);
    writeFileSync(join(root, "skills/demo/SKILL.md"), skillText.replace("a detail nobody needs", "a detail somebody needs"));
    const moved = commit(root, "a line core cuts changed");
    expect(code(() => verify(root, candidate, "demo", "core", moved))).toBe("CUT_BASE_DRIFT");
    sh(root, "checkout", "-q", candidate);
    writeFileSync(join(root, "README.md"), "z\n");
    expect(code(() => verify(root, commit(root, "outside"), "demo", "core", base))).toBe("CUT_COMMIT_SCOPE");
    sh(root, "checkout", "-q", base);
    writeCut(cutInRoot(root, "demo", "core").files, join(root, "skills", "demo"), { replace: true });
    writeFileSync(join(root, "skills/demo/SKILL.md"), readFileSync(join(root, "skills/demo/SKILL.md"), "utf8") + "extra\n");
    expect(code(() => verify(root, commit(root, "tampered"), "demo", "core", base))).toBe("CUT_MISMATCH");
    sh(root, "checkout", "-q", base);
    writeCut(cutInRoot(root, "demo", "core").files, join(root, "skills", "demo"), { replace: true });
    symlinkSync("SKILL.md", join(root, "skills/demo/extra.md"));
    expect(code(() => verify(root, commit(root, "linked"), "demo", "core", base))).toBe("CUT_LINK");
  });
});
