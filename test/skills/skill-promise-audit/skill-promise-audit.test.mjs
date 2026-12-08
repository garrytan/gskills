import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit, extractClaims, scheduledSkills, updateLedger } from "../../../skills/skill-promise-audit/scripts/audit.mjs";

const AUDIT = join(import.meta.dir, "../../../skills/skill-promise-audit/scripts/audit.mjs");
const DAY = 86400000;

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "spa-"));
  const sk = (name, md) => { mkdirSync(join(root, "skills", name), { recursive: true }); writeFileSync(join(root, "skills", name, "SKILL.md"), "---\nname: " + name + "\n---\n" + md); };
  mkdirSync(join(root, "jobs", "moved"), { recursive: true });
  writeFileSync(join(root, "jobs", "sync.mjs"), "");
  writeFileSync(join(root, "jobs", "moved", "report.mjs"), "");
  mkdirSync(join(root, "out", "digest"), { recursive: true });
  writeFileSync(join(root, "out", "digest", "today.md"), "x");
  mkdirSync(join(root, "out", "quiet"), { recursive: true });
  writeFileSync(join(root, "out", "quiet", "old.md"), "x");
  const t = (Date.now() - 60 * DAY) / 1000;
  utimesSync(join(root, "out", "quiet", "old.md"), t, t);
  utimesSync(join(root, "out", "quiet"), t, t);
  sk("good", "Run it:\n\n```bash\nnode jobs/sync.mjs\n```\n\nIt writes the digest to `out/digest/`. Read `jobs/sync.mjs` first.\n");
  sk("drifted", "Runs `jobs/report.mjs` daily. Writes to `out/quiet/`. See `docs/guide.md`.\n\n```json\n{\"example\": \"jobs/not-real.mjs\"}\n```\n\n## Changelog\n\nUsed `jobs/ancient.mjs` before.\n");
  sk("broken", "Calls `jobs/gone.mjs` and saves to `out/<date>/report.md`.\n");
  return root;
}

describe("skill-promise-audit", () => {
  test("extracts claims, skipping frontmatter, changelog and example data", () => {
    const md = "---\nname: x\nscript: jobs/front.mjs\n---\nRuns `jobs/a.mjs`. Writes to `out/x/`. See `docs/y.md` and Atom/RSS feeds.\n```\n{\"path\": \"jobs/example.mjs\"}\nnode jobs/real.mjs\n```\n## History\n`jobs/old.mjs`\n## Next\nRuns every hour.\n";
    const c = extractClaims(md).map((x) => x.type + ":" + x.target);
    expect(c).toEqual(["code:jobs/a.mjs", "write-path:out/x/", "ref-path:docs/y.md", "code:jobs/real.mjs", "schedule:Runs every hour."]);
    expect(extractClaims("Then run:\n```\nnode audit.mjs --all\n```\n").map((x) => x.target)).toEqual(["audit.mjs"]);
  });

  test("verdicts per claim and per skill, with and without a job list", () => {
    const root = workspace();
    const plain = Object.fromEntries(audit({ skillsDir: join(root, "skills"), root }).map((r) => [r.skill, r]));
    expect(plain.good.verdict).toBe("kept");
    expect(plain.drifted.verdict).toBe("stale-doc");
    expect(plain.drifted.claims.find((c) => c.target === "jobs/report.mjs").evidence).toContain("jobs/moved/report.mjs");
    expect(plain.drifted.claims.find((c) => c.type === "write-path").verdict).toBe("unverifiable");
    expect(plain.drifted.claims.some((c) => c.target.includes("not-real") || c.target.includes("ancient"))).toBe(false);
    expect(plain.broken.verdict).toBe("unimplemented");
    const sched = Object.fromEntries(audit({ skillsDir: join(root, "skills"), root, jobsText: "0 7 * * * node skills/drifted/run.mjs\n" }).map((r) => [r.skill, r]));
    expect(sched.drifted.claims.find((c) => c.type === "write-path").verdict).toBe("unimplemented");
    expect(sched.drifted.claims.find((c) => c.type === "schedule").verdict).toBe("kept");
    expect(scheduledSkills('{"prompt":"Read skills/inbox-sweep/SKILL.md"}')).toEqual(new Set(["inbox-sweep"]));
    expect(scheduledSkills('{"jobs":[{"name":"a","prompt":"Run the digest skill"},{"name":"b","enabled":false,"prompt":"Run the broken skill"}]}', ["digest", "broken"])).toEqual(new Set(["digest"]));
    expect(scheduledSkills("# 0 7 * * * node skills/old/run.mjs\n0 8 * * * node skills/new/run.mjs\n")).toEqual(new Set(["new"]));
  });

  test("the ledger keeps one section per date, newest first", () => {
    let l = updateLedger("", "2026-01-01", "## 2026-01-01\n\nfirst\n");
    l = updateLedger(l, "2026-01-08", "## 2026-01-08\n\nsecond\n");
    l = updateLedger(l, "2026-01-08", "## 2026-01-08\n\nsecond again\n");
    expect(l.startsWith("# Skill promise audit")).toBe(true);
    expect(l.indexOf("2026-01-08")).toBeLessThan(l.indexOf("2026-01-01"));
    expect(l).not.toContain("second\n");
    expect(l).toContain("second again");
  });

  test("CLI writes only the ledger and json it is given", () => {
    const root = workspace();
    const ledger = join(root, "ledger.md");
    const out = execFileSync("node", [AUDIT, "--root", root, "--ledger", ledger, "--date", "2026-01-08", "--json", join(root, "a.json")], { encoding: "utf8" });
    expect(out).toContain("Skills: 3.");
    expect(readFileSync(ledger, "utf8")).toContain("## 2026-01-08");
    expect(JSON.parse(readFileSync(join(root, "a.json"), "utf8")).results.length).toBe(3);

    // Clean tracked file uses Git commit timestamp rather than fresh-checkout filesystem mtime
    const repo = mkdtempSync(join(tmpdir(), "spa-git-"));
    mkdirSync(join(repo, "skills", "s1"), { recursive: true });
    mkdirSync(join(repo, "out"), { recursive: true });
    writeFileSync(join(repo, "skills", "s1", "SKILL.md"), "---\nname: s1\n---\n# s1\n\nRuns daily and writes `out/report.md`.\n");
    writeFileSync(join(repo, "out", "report.md"), "old content\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "old commit"], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z" },
    });
    writeFileSync(join(repo, "jobs.json"), JSON.stringify({ jobs: [{ name: "s1", script: "skills/s1/run.mjs" }] }));
    const freshOut = execFileSync("node", [AUDIT, "--root", repo, "--jobs", join(repo, "jobs.json"), "--date", "2026-01-08", "--json", join(repo, "g.json")], { encoding: "utf8" });
    expect(freshOut).toContain("Skills: 1.");
    const rep = JSON.parse(readFileSync(join(repo, "g.json"), "utf8"));
    expect(rep.results[0].claims[0].verdict).toBe("unimplemented");
    expect(rep.results[0].claims[0].evidence).toContain("nothing changed here in 14 days");

    // Missing absolute path inside workspace is classified as unimplemented, not outside/unverifiable
    const absRoot = mkdtempSync(join(tmpdir(), "audit-abs-"));
    const absSkill = join(absRoot, "skills", "abs-skill");
    mkdirSync(absSkill, { recursive: true });
    const missingAbs = join(absRoot, "scripts", "missing-runner.mjs");
    writeFileSync(join(absSkill, "SKILL.md"), "---\nname: abs-skill\ndescription: test\n---\nRuns `" + missingAbs + "` on demand.\n");
    const absRep = audit({ skillsDir: join(absRoot, "skills"), root: absRoot });
    expect(absRep[0].claims[0].verdict).toBe("unimplemented");
  });
});
