import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, testDir } from "../../install/helpers.mjs";

const precheck = "skills/visual-design-eval/scripts/css-precheck.mjs";
function run(root, html, ...args) {
  const file = join(testDir("precheck"), "example.html");
  writeFileSync(file, html);
  const result = spawnSync("node", [join(root, precheck), file, "--json", ...args], { encoding: "utf8" });
  return { status: result.status, data: JSON.parse(result.stdout || result.stderr) };
}

test("publishing precheck works with only the shared helpers, no other skills", () => {
  const root = testDir("standalone");
  mkdirSync(join(root, "skills/visual-design-eval/scripts"), { recursive: true });
  cpSync(join(REPO, precheck), join(root, precheck));
  mkdirSync(join(root, "lib"));
  for (const name of ["css-check", "css-audit", "skill-cli", "privacy-check"]) {
    cpSync(join(REPO, "lib", `${name}.mjs`), join(root, "lib", `${name}.mjs`));
  }
  const html = "<style>p {font-size:9px}</style><p>Details</p>";
  const css = run(root, html, "--fail-on", "medium");
  expect(css.status).toBe(5);
  expect(css.data.findings.some(f => f.rule_id === "type/font-size-floor")).toBe(true);
  expect(css.data.render_checks.length).toBeGreaterThan(0);
  expect(css.data.render_checks.every(c => c.status === "needs_render")).toBe(true);
  expect(run(root, html, "--render").status).toBe(2);
});

test("configured floor and disabled rules are explicit", () => {
  const file = join(testDir("threshold"), "rules.json");
  writeFileSync(file, '{"minFontPx":16}');
  const args = ["--config", file, "--disable", "render/overflow-375"];
  const { data } = run(REPO, "<style>p{font-size:15px}</style>", ...args);
  expect(data.effective_config.minFontPx).toBe(16);
  expect(data.render_checks.some(c => c.rule_id === "render/overflow-375")).toBe(false);
  expect(data.mode).toBe("static");
  expect(run(REPO, "<p>Example</p>", "--disable", "typo").status).toBe(2);
});

test("a per-rule display cap cannot hide the strongest failure", () => {
  const file = join(testDir("cap"), "config.json");
  writeFileSync(file, '{"maxFindingsPerRule":1}');
  const html = "<style>a{transition:color 501ms}b{transition:color 1500ms}</style>";
  const result = run(REPO, html, "--config", file, "--fail-on", "medium");
  expect(result.status).toBe(5);
  expect(result.data.findings.some(f => f.severity === "medium" && f.message.includes("1500"))).toBe(true);
});

test("invalid thresholds and zero spacingGridPx stop before linting", () => {
  const file = join(testDir("count"), "config.json");
  for (const cfg of [
    { glassRuleCount: 0 },
    { emojiIconCount: 0 },
    { maxFindingsPerRule: 0 },
    { spacingGridPx: 0 },
    { minFontPx: -1 },
  ]) {
    writeFileSync(file, JSON.stringify(cfg));
    const res = run(REPO, "<p>Text</p>", "--config", file);
    expect(res.status).toBe(2);
    expect(res.data.error.code).toBe("GSKILLS_CSS_USAGE");
  }
  writeFileSync(file, "{not-json");
  expect(run(REPO, "<p>Text</p>", "--config", file).status).toBe(2);
});

test("clean CSS exits 0, warnings and --fail-on none exit 3, and invalid inputs/flags exit 2", () => {
  const dir = testDir("exits");
  const clean = join(dir, "clean.css");
  writeFileSync(clean, "body { font-family: system-ui, sans-serif; font-size: 16px; line-height: 1.5; }\n");
  const ok = spawnSync("node", [join(REPO, precheck), clean, "--json"], { encoding: "utf8" });
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout).ok).toBe(true);

  expect(run(REPO, "<style>a{transition:color 600ms}</style>", "--fail-on", "high").status).toBe(3);
  expect(run(REPO, "<style>button{outline:none}</style>", "--fail-on", "none").status).toBe(3);
  expect(run(REPO, "   \n").status).toBe(2);
  expect(run(REPO, "<p>Hi</p>", "--force").status).toBe(2);
  expect(run(REPO, "<p>Hi</p>", "--fail-on", "urgent").status).toBe(2);
  const missing = spawnSync("node", [join(REPO, precheck), join(dir, "absent.css"), "--json"], { encoding: "utf8" });
  expect(missing.status).toBe(2);
});
