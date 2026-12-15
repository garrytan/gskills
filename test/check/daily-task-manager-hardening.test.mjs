import { test, expect } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseFrontmatter } from "../../tools/check/lib.mjs";
import { checkSkill, readFrontmatter } from "../../lib/load-check.mjs";
import { buildSkillIndex, parseHardeningDocs, resolveSkills } from "../../lib/core/resolver.js";
import { run } from "./_import.mjs";

const REPO = resolve(import.meta.dir, "..", "..");
const DTM_DIR = join(REPO, "skills", "daily-task-manager");
const BULK_DIR = join(REPO, "skills", "bulk-ingestion");
const FRONTMATTER_RE = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;

function makeRuntime(root) {
  return {
    hostId: "gskills",
    hostVersion: "1.2.0",
    rebuildCommandPrefix: ["gskills"],
    allowedRebuildPrefixes: ["gskills", "gbrain"],
    paths: {
      stateRoot: root,
      configFile: join(root, "settings.json"),
      claudeUserSettings: join(root, "claude.json"),
      claudeManagedSettings: [],
      claudeUserSkillsDir: join(root, "skills"),
      codexHooksFile: join(root, "hooks.json"),
      codexConfigFile: join(root, "config.toml"),
    },
  };
}

function loadCheckDir(name, dir) {
  const files = [];
  const bytes = new Map();
  const types = new Map();
  function walk(cur, relDir) {
    for (const entry of readdirSync(cur)) {
      const fp = join(cur, entry);
      const st = lstatSync(fp);
      const rel = relDir + "/" + entry;
      if (st.isSymbolicLink()) {
        files.push({ path: rel, kind: "link", size: 0 });
        types.set(rel, { type: "link" });
      } else if (st.isDirectory()) {
        types.set(rel, { type: "dir" });
        walk(fp, rel);
      } else if (st.isFile()) {
        const buf = readFileSync(fp);
        files.push({ path: rel, kind: "file", size: buf.length });
        bytes.set(rel, buf);
        types.set(rel, { type: "file" });
      }
    }
  }
  walk(dir, "skills/" + name);
  return checkSkill(
    { name, dir: "skills/" + name, files },
    {
      bytes,
      lookup: (p) => types.get(p) ?? null,
      bundled: true,
    },
  );
}

test("daily-task-manager declares hardening_docs and passes checker and load-check", () => {
  const skillPath = join(DTM_DIR, "SKILL.md");
  const hardeningPath = join(DTM_DIR, "hardening.md");
  expect(existsSync(skillPath)).toBe(true);
  expect(existsSync(hardeningPath)).toBe(true);
  expect(lstatSync(hardeningPath).isFile()).toBe(true);

  const skillText = readFileSync(skillPath, "utf8");
  const fm = parseFrontmatter(skillText);
  expect(fm.error).toBeUndefined();
  expect(fm.data.name).toBe("daily-task-manager");
  expect(fm.data.mutating).toBe(true);
  expect(fm.data.audience).toBe("owner");
  expect(fm.data.hardening_docs).toEqual(["hardening.md"]);
  expect(parseHardeningDocs(fm.data.hardening_docs)).toEqual(["hardening.md"]);

  const findings = run(
    {
      "coverage/gbrain-skills.json": readFileSync(join(REPO, "coverage", "gbrain-skills.json"), "utf8"),
      "skills/daily-task-manager/SKILL.md": skillText,
      "skills/daily-task-manager/hardening.md": readFileSync(hardeningPath, "utf8"),
    },
    "frontmatter",
  );
  expect(findings).toEqual([]);

  const lc = loadCheckDir("daily-task-manager", DTM_DIR);
  expect(lc.verdict).toBe("loads");
  expect(lc.refusals).toEqual([]);
});

test("daily-task-manager keeps hardening override past the 4096-byte BM25F body prefix", () => {
  const skillText = readFileSync(join(DTM_DIR, "SKILL.md"), "utf8");
  const hardeningText = readFileSync(join(DTM_DIR, "hardening.md"), "utf8");
  const body = skillText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(FRONTMATTER_RE, "").trim();
  const bodyBuf = Buffer.from(body, "utf8");

  const heading = "## Hardening notes";
  const headingByteOffset = bodyBuf.indexOf(Buffer.from(heading, "utf8"));
  expect(headingByteOffset).toBeGreaterThanOrEqual(4096);

  const prefix = bodyBuf.subarray(0, 4096).toString("utf8");
  const tail = bodyBuf.subarray(4096).toString("utf8");
  expect(prefix).not.toContain("Authoritative override of locked prefix");
  expect(prefix).not.toContain("hardening_docs");
  expect(tail).toContain("[hardening.md](hardening.md)");
  expect(tail).toContain("Authoritative override of locked prefix");
  expect(tail).toContain("Read-only `Load` and `review` / `list`");
  expect(hardeningText).toContain("## Authoritative Override of SKILL.md Summary (Read-Only Load vs Authorized Initialization)");

  const bulkText = readFileSync(join(BULK_DIR, "SKILL.md"), "utf8");
  const bulkBody = bulkText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(FRONTMATTER_RE, "").trim();
  const bulkBuf = Buffer.from(bulkBody, "utf8");
  const reuseByteOffset = bulkBuf.indexOf(Buffer.from("Reuse `media-ingest` / `meeting-ingestion`", "utf8"));
  expect(reuseByteOffset).toBeGreaterThanOrEqual(4096);
  expect(loadCheckDir("bulk-ingestion", BULK_DIR).verdict).toBe("loads");
});

test("@gskills/core indexes daily-task-manager hardening_docs, renders cue, suppresses namesOnly, and fails closed when absent", async () => {
  const root = mkdtempSync(join(tmpdir(), "dtm-hardening-core-"));
  try {
    const skillsDir = join(root, "skills");
    cpSync(DTM_DIR, join(skillsDir, "daily-task-manager"), { recursive: true });
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const rt = makeRuntime(home);

    const receipt = await buildSkillIndex(
      { catalog: "dtm", dirs: [skillsDir], harness: "codex" },
      { runtime: rt, env: {} },
    );
    expect(receipt.catalog.skill_count).toBe(1);

    const normal = (await resolveSkills(
      { message: "review my daily tasks and add a P1 task", harness: "codex" },
      { runtime: rt, catalogs: ["dtm"], offline: true, env: {} },
    )).output;
    expect(normal.suggestions[0]?.id).toBe("daily-task-manager");
    expect(normal.suggestions[0]?.hardening_docs).toEqual(["hardening.md"]);
    expect(normal.block).toContain("(also read: hardening.md)");

    const namesOnly = (await resolveSkills(
      { message: "review my daily tasks and add a P1 task", harness: "codex" },
      { runtime: rt, catalogs: ["dtm"], namesOnly: true, offline: true, env: {} },
    )).output;
    expect(namesOnly.suggestions[0]?.id).toBe("daily-task-manager");
    expect(namesOnly.suggestions[0]?.hardening_docs).toBeUndefined();
    expect(namesOnly.block).not.toContain("also read");

    const missingSkillsDir = join(root, "skills-missing");
    mkdirSync(join(missingSkillsDir, "daily-task-manager"), { recursive: true });
    cpSync(join(DTM_DIR, "SKILL.md"), join(missingSkillsDir, "daily-task-manager", "SKILL.md"));
    const homeMissing = join(root, "home-missing");
    mkdirSync(homeMissing, { recursive: true });
    const rtMissing = makeRuntime(homeMissing);

    await buildSkillIndex(
      { catalog: "dtm-missing", dirs: [missingSkillsDir], harness: "codex" },
      { runtime: rtMissing, env: {} },
    );
    const missing = (await resolveSkills(
      { message: "review my daily tasks and add a P1 task", harness: "codex" },
      { runtime: rtMissing, catalogs: ["dtm-missing"], offline: true, env: {} },
    )).output;
    expect(missing.suggestions[0]?.id).toBe("daily-task-manager");
    expect(missing.suggestions[0]?.hardening_docs).toBeUndefined();
    expect(missing.block).not.toContain("also read");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inline flow-style hardening_docs: [hardening.md] matches block-style parsing across checker, load-check, and @gskills/core", async () => {
  const root = mkdtempSync(join(tmpdir(), "dtm-flow-hdocs-"));
  try {
    const flowSkill = [
      "---",
      "name: flow-task-sample",
      "description: Manage personal tasks and review priorities using a flow hardening_docs list.",
      "triggers:",
      "  - review flow tasks",
      "mutating: true",
      "hardening_docs: [hardening.md]",
      "---",
      "# Flow Task Sample",
      "Read-only review and validated writes.",
      "",
    ].join("\n");
    const hardeningBody = "# Flow Hardening\nRead-only load invariant.\n";

    const fm = parseFrontmatter(flowSkill);
    expect(fm.error).toBeUndefined();
    expect(fm.data.hardening_docs).toEqual(["hardening.md"]);
    expect(parseHardeningDocs(fm.data.hardening_docs)).toEqual(["hardening.md"]);

    const skillsDir = join(root, "skills");
    const sampleDir = join(skillsDir, "flow-task-sample");
    mkdirSync(sampleDir, { recursive: true });
    writeFileSync(join(sampleDir, "SKILL.md"), flowSkill);
    writeFileSync(join(sampleDir, "hardening.md"), hardeningBody);

    const lcFm = readFrontmatter(flowSkill);
    expect(lcFm.problems).toEqual([]);
    expect(lcFm.data.hardening_docs).toEqual(["hardening.md"]);

    const flowFindings = run(
      {
        "skills/flow-task-sample/SKILL.md": flowSkill,
        "skills/flow-task-sample/hardening.md": hardeningBody,
      },
      "frontmatter",
    );
    expect(flowFindings).toEqual([]);

    const lc = loadCheckDir("flow-task-sample", sampleDir);
    expect(lc.verdict).toBe("loads");
    expect(lc.refusals).toEqual([]);

    const badDir = join(root, "skills-bad", "flow-task-sample");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "SKILL.md"), flowSkill);
    writeFileSync(
      join(badDir, "hardening.md"),
      "# Bad Hardening\nHidden \u202e bidi and [escape](../../../outside.md)\n",
    );
    const badLc = loadCheckDir("flow-task-sample", badDir);
    expect(badLc.verdict).toBe("refused");
    expect(badLc.refusals.map((r) => r.rule)).toEqual(
      expect.arrayContaining(["b/hidden-chars", "b/reference-escape"]),
    );

    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const rt = makeRuntime(home);
    await buildSkillIndex(
      { catalog: "flow", dirs: [skillsDir], harness: "codex" },
      { runtime: rt, env: {} },
    );
    const res = (await resolveSkills(
      { message: "review flow tasks", harness: "codex" },
      { runtime: rt, catalogs: ["flow"], offline: true, env: {} },
    )).output;
    expect(res.suggestions[0]?.id).toBe("flow-task-sample");
    expect(res.suggestions[0]?.hardening_docs).toEqual(["hardening.md"]);
    expect(res.block).toContain("(also read: hardening.md)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
