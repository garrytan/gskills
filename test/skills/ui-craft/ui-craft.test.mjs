import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { testDir } from "../../install/helpers.mjs";
import { lintSkillFolder } from "../../../lib/install/mine-lint.mjs";
import { checkBytes } from "../../../lib/privacy-check.mjs";
import { RULES } from "../../../lib/css-audit.mjs";
import { brainMode } from "../../../tools/check/rules/brain-modes.mjs";
import { envReads } from "../../../tools/check/rules/env-keys.mjs";
import { parseRows } from "../../../bench/lib/rows.ts";
import { collectSources, findDesignToolkit } from "../../../skills/ui-craft/scripts/ui-audit.mjs";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
const SKILL = "ui-craft";
const SKILL_DIR = path.join(REPO, "skills", SKILL);
const CLI = path.join(SKILL_DIR, "scripts", "ui-audit.mjs");
const SLOPPY = path.join(SKILL_DIR, "examples", "sloppy.html");
const CLEAN = path.join(SKILL_DIR, "examples", "clean.html");

function run(args, { cwd = REPO, home } = {}) {
  const env = { ...process.env, GSKILLS_TRACES_DIR: path.join(cwd, ".traces") };
  if (home) { env.HOME = home; env.USERPROFILE = home; }
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  let err = null;
  try { err = JSON.parse(r.stderr.trim().split("\n").pop()).error; } catch {}
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json, err };
}
const write = (dir, rel, text) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };

describe("ui-craft: audit", () => {
  test("the page of faults fails with file, line and fix for each finding", () => {
    const r = run(["audit", SLOPPY, "--json"]);
    expect(r.status).toBe(5);
    expect(r.json.ok).toBe(false);
    expect(r.json.verdict).toBe("fail");
    expect(r.json.summary.high).toBeGreaterThanOrEqual(5);
    for (const f of r.json.findings) {
      expect(f.file).toBe(path.relative(REPO, SLOPPY));
      expect(typeof f.line).toBe("number");
      expect(f.fix.length).toBeGreaterThan(10);
      expect(RULES.some((x) => x.id === f.rule_id)).toBe(true);
    }
    const ids = new Set(r.json.findings.map((f) => f.rule_id));
    for (const id of ["a11y/contrast-text", "a11y/outline-none", "motion/no-reduced-motion", "slop/purple-gradient", "a11y/viewport-zoom-locked"]) expect([...ids]).toContain(id);
  });

  test("the clean page is static_clean, exits 0 and says what was not checked", () => {
    const r = run(["audit", CLEAN]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("static_clean");
    expect(r.stdout).toContain("never counted as passed");
    expect(r.stdout).toContain("NEEDS_RENDER render/focus-indicator");
    const j = run(["audit", CLEAN, "--json"]).json;
    expect(j.verdict).toBe("static_clean");
    expect(j.render_checks.length).toBeGreaterThanOrEqual(6);
    expect(j.render_checks.every((c) => c.status === "needs_render")).toBe(true);
  });

  test("--fail-on moves the line between exit 3 and exit 5", () => {
    const dir = testDir("ui-craft");
    const css = write(dir, "a.css", ".fine{font-size:9px}\n");
    expect(run(["audit", css], { cwd: dir }).status).toBe(3);
    expect(run(["audit", css, "--fail-on", "medium"], { cwd: dir }).status).toBe(5);
    expect(run(["audit", SLOPPY, "--fail-on", "none"]).status).toBe(3);
    const bad = run(["audit", css, "--fail-on", "sometimes", "--json"], { cwd: dir });
    expect(bad.status).toBe(2);
    expect(bad.err.code).toBe("GSKILLS_UI_USAGE");
  });

  test("a folder is walked; dependencies, build output, minified files and links are left out", () => {
    const dir = testDir("ui-craft");
    write(dir, "src/app.css", ".btn:focus{outline:none}\n");
    write(dir, "src/Button.tsx", 'export const B = () => <button className="transition-all">Go</button>;\n');
    write(dir, "src/util.ts", "export const x = 1;\n");
    write(dir, "node_modules/pkg/pkg.css", ".x:focus{outline:none}\n");
    write(dir, "dist/out.css", ".y:focus{outline:none}\n");
    write(dir, "src/vendor.min.css", ".z:focus{outline:none}");
    const outside = write(testDir("ui-craft-outside"), "secret.css", ".s:focus{outline:none}\n");
    fs.symlinkSync(outside, path.join(dir, "src", "linked.css"));
    const r = run(["audit", ".", "--json"], { cwd: dir });
    expect(r.status).toBe(5);
    expect(r.json.files.sort()).toEqual(["src/Button.tsx", "src/app.css"].map((p) => p.split("/").join(path.sep)).sort());
    expect(r.json.findings.filter((f) => f.rule_id === "a11y/outline-none").map((f) => [f.file, f.line])).toEqual([[path.join("src", "app.css"), 1]]);
    expect(run(["audit", path.join("src", "linked.css"), "--json"], { cwd: dir }).err.code).toBe("GSKILLS_UI_PATH_NOT_FOUND");
  });

  test("--max-files stops the walk and says what was skipped", () => {
    const dir = testDir("ui-craft");
    for (let i = 0; i < 5; i++) write(dir, "s/f" + i + ".css", ".a" + i + "{color:#111}\n");
    const got = collectSources(["s"], { cwd: dir, maxFiles: 3 });
    expect(got.files.length).toBe(3);
    expect(got.skipped.length).toBe(2);
    const r = run(["audit", "s", "--max-files", "3", "--json"], { cwd: dir });
    expect(r.json.skipped.length).toBe(2);
  });

  test("a rule can be switched off, a threshold changed, and bad settings are refused", () => {
    const dir = testDir("ui-craft");
    const css = write(dir, "a.css", ".btn:focus{outline:none}\n.fine{font-size:9px}\n");
    expect(run(["audit", css, "--disable", "a11y/outline-none"], { cwd: dir }).status).toBe(3);
    const cfg = write(dir, "cfg.json", JSON.stringify({ minFontPx: 8, disable: ["a11y"] }));
    expect(run(["audit", css, "--config", cfg], { cwd: dir }).status).toBe(0);
    for (const body of ["{not json", JSON.stringify({ nonsense: 1 })]) {
      const r = run(["audit", css, "--config", write(dir, "bad.json", body), "--json"], { cwd: dir });
      expect(r.status).toBe(2);
      expect(r.err.code).toBe("GSKILLS_UI_CONFIG_INVALID");
    }
    expect(run(["audit", css, "--disable", "nope/rule", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_UI_CONFIG_INVALID");
  });

  test("--out writes a report once and refuses to overwrite it", () => {
    const dir = testDir("ui-craft");
    const css = write(dir, "a.css", ".btn:focus{outline:none}\n");
    expect(run(["audit", css, "--out", "report.md"], { cwd: dir }).status).toBe(5);
    const md = fs.readFileSync(path.join(dir, "report.md"), "utf8");
    expect(md).toContain("a11y/outline-none");
    const again = run(["audit", css, "--out", "report.md", "--json"], { cwd: dir });
    expect(again.status).toBe(2);
    expect(again.err.code).toBe("GSKILLS_UI_DEST_EXISTS");
    expect(fs.readFileSync(path.join(dir, "report.md"), "utf8")).toBe(md);
    expect(run(["audit", css, "--out", "report.md", "--force"], { cwd: dir }).status).toBe(5);
    expect(run(["audit", css, "--out", "report.json"], { cwd: dir }).status).toBe(5);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8")).findings[0].rule_id).toBe("a11y/outline-none");
  });

  test("nothing to audit is exit 4, not a pass; wrong paths and files are exit 2", () => {
    const dir = testDir("ui-craft");
    write(dir, "docs/readme.md", "# hi\n");
    const none = run(["audit", "docs", "--json"], { cwd: dir });
    expect(none.status).toBe(4);
    expect(none.err.code).toBe("GSKILLS_UI_NO_SOURCES");
    const missing = run(["audit", "nowhere", "--json"], { cwd: dir });
    expect(missing.status).toBe(2);
    expect(missing.err.code).toBe("GSKILLS_UI_PATH_NOT_FOUND");
    expect(missing.err.docs).toBe("skills/ui-craft/ERRORS.md#gskills_ui_path_not_found");
    expect(run(["audit", path.join("docs", "readme.md"), "--json"], { cwd: dir }).err.code).toBe("GSKILLS_UI_UNSUPPORTED_FILE");
    expect(run(["audit", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_UI_USAGE");
    expect(run(["polish", "x", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_UI_USAGE");
  });
});

describe("ui-craft: tokens, rules, toolkit", () => {
  test("tokens lists values in use, most used first", () => {
    const dir = testDir("ui-craft");
    const css = write(dir, "a.css", ".a{color:#111111;padding:8px}.b{color:#111111;padding:13px}.c{color:#222222}\n");
    const r = run(["tokens", css, "--json"], { cwd: dir });
    expect(r.status).toBe(0);
    expect(r.json.tokens.colors.map((c) => [c.value, c.count])).toEqual([["#111111", 2], ["#222222", 1]]);
    expect(r.json.tokens.spacing_px.map((c) => c.value).sort((a, b) => a - b)).toEqual([8, 13]);
    expect(run(["tokens", css], { cwd: dir }).stdout).toContain("#111111 \u00d72");
  });

  test("rules lists every rule and whether source settles it", () => {
    const r = run(["rules", "--json"]);
    expect(r.status).toBe(0);
    expect(r.json.rules.map((x) => x.rule_id ?? x.id).sort()).toEqual(RULES.map((x) => x.id).sort());
    const text = run(["rules"]).stdout;
    expect(text).toContain("a11y/contrast-text");
    expect(text).toMatch(/render\/tap-target\s+medium\s+needs_render/);
  });

  test("an installed design toolkit is detected and the audit defers to it", () => {
    const home = testDir("ui-craft-home");
    expect(findDesignToolkit({ home })).toEqual([]);
    expect(run(["audit", CLEAN, "--json"], { home }).json.design_toolkit).toEqual({ installed: false });
    write(home, ".claude/skills/design-review/SKILL.md", "---\nname: design-review\n---\nPart of gstack.\n");
    write(home, ".claude/skills/unrelated/SKILL.md", "---\nname: unrelated\n---\ngstack\n");
    write(home, ".codex/skills/design-review/SKILL.md", "---\nname: design-review\n---\nSomething else entirely.\n");
    expect(findDesignToolkit({ home })).toEqual(["~/.claude/skills/design-review"]);
    const r = run(["audit", CLEAN, "--json"], { home });
    expect(r.json.design_toolkit.installed).toBe(true);
    expect(r.json.design_toolkit.note).toContain("static source check");
    expect(run(["audit", CLEAN], { home }).stdout).toContain("design toolkit is installed");
  });

  test("--selftest passes", () => {
    const r = run(["--selftest"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/selftest: PASS \(\d+ passed, 0 failed/);
  });
});

describe("ui-craft: gskills checks", () => {
  test("the skill folder lints clean, is lean, and documents every error it can raise", () => {
    expect(lintSkillFolder(SKILL_DIR).errors).toBe(0);
    const skillMd = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
    expect(skillMd.split("\n").length - 1).toBeLessThanOrEqual(80);
    expect(skillMd.match(/\]\(ERRORS\.md\)/g)?.length).toBe(1);
    expect(skillMd).toMatch(/^name: ui-craft$/m);
    expect(skillMd).toContain("gstack's design skills");
    const errors = fs.readFileSync(path.join(SKILL_DIR, "ERRORS.md"), "utf8");
    const documented = new Set([...errors.matchAll(/^## (GSKILLS_UI_[A-Z_]+)$/gm)].map((m) => m[1]));
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(SKILL_DIR);
    expect(files.filter((f) => path.basename(f) === "SKILL.md")).toEqual([path.join(SKILL_DIR, "SKILL.md")]);
    const raised = new Set(["GSKILLS_UI_USAGE", "GSKILLS_UI_DEST_EXISTS", "GSKILLS_UI_DEST_IS_DIR", "GSKILLS_UI_INTERNAL"]);
    const env = new Set();
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      expect(brainMode(text), f).toBe("none");
      expect(checkBytes(path.relative(REPO, f), Buffer.from(text)), f).toEqual([]);
      for (const k of envReads(path.relative(REPO, f), text)) env.add(k);
      if (f.endsWith(".mjs")) {
        for (const m of text.matchAll(/"(GSKILLS_UI_[A-Z_]+)"/g)) raised.add(m[1]);
        for (const m of text.matchAll(/\bfail\("([A-Z_]+)"/g)) raised.add("GSKILLS_UI_" + m[1]);
      }
    }
    expect([...env]).toEqual([]);
    expect([...raised].filter((c) => !documented.has(c))).toEqual([]);
    expect([...documented].filter((c) => !raised.has(c))).toEqual([]);
  });

  test("routing rows are strict: ten for the skill, ten against, both halves", () => {
    const text = fs.readFileSync(path.join(SKILL_DIR, "routing-eval.jsonl"), "utf8");
    expect(text.startsWith("{")).toBe(true);
    const rows = parseRows(text);
    expect(rows.length).toBe(20);
    expect(new Set(rows.map((r) => r.id)).size).toBe(20);
    expect(rows.filter((r) => r.expected_skill === SKILL).length).toBe(10);
    for (const half of ["dev", "heldout"]) {
      expect(rows.filter((r) => r.half === half && r.expected_skill === SKILL).length).toBe(5);
      expect(rows.filter((r) => r.half === half && r.expected_skill !== SKILL).length).toBe(5);
    }
    for (const r of rows) if (r.expected_skill && r.expected_skill !== SKILL) expect(fs.existsSync(path.join(REPO, "skills", r.expected_skill, "SKILL.md")), r.expected_skill).toBe(true);
  });
});
