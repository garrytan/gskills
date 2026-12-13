import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findChrome } from "../../../skills/page-layout/scripts/cdp.mjs";
import { REPO, testDir } from "../../install/helpers.mjs";

const page = "skills/page-layout/scripts/dom-audit.mjs";
const precheck = "skills/visual-design-eval/scripts/css-precheck.mjs";
function run(root, command, html, ...args) {
  const file = join(testDir("audit"), "example.html");
  writeFileSync(file, html);
  const result = spawnSync("node", [join(root, command), file, "--json", ...args], { encoding: "utf8" });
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
  const css = run(root, precheck, html, "--fail-on", "medium");
  expect(css.status).toBe(5);
  expect(css.data.findings.some(f => f.rule_id === "type/font-size-floor")).toBe(true);
  expect(css.data.render_checks.length).toBeGreaterThan(0);
  expect(css.data.render_checks.every(c => c.status === "needs_render")).toBe(true);
  expect(run(REPO, page, html).data.render_checks).toEqual(css.data.render_checks);
  expect(run(root, precheck, html, "--render").status).toBe(2);
});

test("configured floor and disabled rules are explicit", () => {
  const file = join(testDir("threshold"), "rules.json");
  writeFileSync(file, '{"minFontPx":16}');
  const args = ["--config", file, "--disable", "render/overflow-375"];
  const { data } = run(REPO, page, "<style>p{font-size:15px}</style>", ...args);
  expect(data.effective_config.minFontPx).toBe(16);
  expect(data.render_checks.some(c => c.rule_id === "render/overflow-375")).toBe(false);
  expect(data.mode).toBe("static");
  expect(run(REPO, page, "<p>Example</p>", "--disable", "typo").status).toBe(2);
});

test("a per-rule display cap cannot hide the strongest failure", () => {
  const file = join(testDir("cap"), "config.json");
  writeFileSync(file, '{"maxFindingsPerRule":1}');
  const html = "<style>a{transition:color 501ms}b{transition:color 1500ms}</style>";
  const result = run(REPO, page, html, "--config", file, "--fail-on", "medium");
  expect(result.status).toBe(5);
  expect(result.data.findings.some(f => f.severity === "medium" && f.message.includes("1500"))).toBe(true);
});

test("invalid count thresholds stop before linting", () => {
  const file = join(testDir("count"), "config.json");
  for (const key of ["glassRuleCount", "emojiIconCount"]) {
    writeFileSync(file, JSON.stringify({ [key]: 0 }));
    expect(run(REPO, precheck, "<p>Text</p>", "--config", file).status).toBe(2);
  }
});

test.skipIf(!findChrome())("a missing local image produces no rendered verdict", () => {
  const result = run(REPO, page, "<!doctype html><img src=missing.png alt=sample>", "--render", "--no-sandbox");
  expect(result.status).toBe(4);
  expect(result.data.error.code).toBe("GSKILLS_DOM_INCOMPLETE");
}, 60000);

test.skipIf(!findChrome())("a missing scroll root leaves overflow pending without losing font and focus samples", () => {
  const html = "<style>html,body{overflow:auto;height:100px}</style><p style='font-size:9px'>Details</p><button>Go</button>";
  const audit = (prefix, ...flags) => run(REPO, page, prefix + html, "--render", "--no-sandbox", ...flags).data;
  const overflow = data => data.render_checks.find(c => c.rule_id === "render/overflow-375");
  const legacy = audit("");
  expect(overflow(legacy).status).toBe("needs_render");
  expect(legacy.sample.scroll_width).toBeUndefined();
  expect(legacy.sample.fonts[0].px).toBe(9);
  expect(legacy.sample.focus.tag).toBe("button");
  const disabled = audit("", "--disable", "render/overflow-375");
  expect(overflow(disabled)).toBeUndefined();
  expect(disabled.sample.client_width).toBeUndefined();
  expect(disabled.sample.focus.tag).toBe("button");
  const standard = audit("<!doctype html>");
  expect(standard.sample.client_width).toBeGreaterThan(0);
  expect(overflow(standard).status).toBe("pass");
}, 60000);

test.skipIf(!findChrome())("trusted sample measures overflow, font size and first Tab, not contrast or focus visibility", () => {
  const sample = "<!doctype html><p style='width:600px;font-size:9px'>Details</p><button>Next</button>";
  const { status, data } = run(REPO, page, sample, "--render", "--no-sandbox", "--fail-on", "medium");
  expect(status).toBe(5);
  expect(data.sample.viewport).toBe(375);
  expect(data.sample.scroll_width).toBeGreaterThan(375);
  expect(data.sample.focus.tag).toBe("button");
  const checks = Object.fromEntries(data.render_checks.map(c => [c.rule_id, c.status]));
  expect(checks["render/overflow-375"]).toBe("fail");
  expect(checks["render/computed-font-size"]).toBe("fail");
  expect(checks["render/contrast-computed"]).toBe("needs_render");
  expect(checks["render/focus-indicator"]).toBe("needs_render");
  const narrow = run(REPO, page, "<!doctype html><p>Small page</p>", "--render", "--no-sandbox");
  expect(narrow.data.render_checks.filter(c => c.status === "pass").map(c => c.rule_id)).toEqual(["render/overflow-375"]);
}, 60000);
