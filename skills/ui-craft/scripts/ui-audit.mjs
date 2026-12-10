#!/usr/bin/env node
// Static craft audit of web interface source: CSS, HTML and component files.
// Reads source only; never opens a browser. Rules live in lib/css-audit.mjs.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { RULES, RULES_VERSION, auditSources, formatReport, meetsThreshold, sourceKind } from "../../../lib/css-audit.mjs";
import { EXIT_CODES, SkillError, runCli, writeFileAtomic } from "../../../lib/skill-cli.mjs";

const SKILL = "ui-craft";
const HERE = import.meta.dirname;
const USAGE = [
  "usage: ui-audit.mjs audit <file-or-folder...> [--fail-on high|medium|low|none] [--disable <rule-or-family,...>]",
  "                          [--config <json>] [--out <report.json|report.md>] [--force] [--json]",
  "       ui-audit.mjs tokens <file-or-folder...> [--json]",
  "       ui-audit.mjs rules [--json]",
  "       ui-audit.mjs --selftest [--json]",
].join("\n");
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".astro", "coverage", "vendor", ".cache", "target", "__pycache__", ".turbo", ".vercel", "storybook-static"]);
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const FAIL_ON = ["high", "medium", "low", "none"];
const GSTACK_DESIGN = ["design-review", "design-consultation", "design-shotgun", "design-html", "design-motion", "design-taste"];

const fail = (reason, message, fix, extra = {}) => new SkillError("GSKILLS_UI_" + reason, message, { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix, ...extra });

// Lists auditable sources under the given paths. Symbolic links, build output,
// dependencies and minified files are left out.
export function collectSources(paths, { maxFiles = 600, cwd = process.cwd() } = {}) {
  const files = [], skipped = [];
  let bytes = 0;
  const take = (abs) => {
    const kind = sourceKind(abs);
    if (!kind || /\.min\.\w+$/.test(abs)) return;
    if (files.length >= maxFiles) { skipped.push({ path: abs, why: "over --max-files" }); return; }
    const size = lstatSync(abs).size;
    if (bytes + size > MAX_TOTAL_BYTES) { skipped.push({ path: abs, why: "over the total size limit" }); return; }
    const text = readFileSync(abs, "utf8");
    if (kind === "jsx" && !/class(Name)?\s*=/.test(text)) return;
    bytes += size;
    const rel = relative(cwd, abs);
    files.push({ path: rel && !rel.startsWith(".." + sep) ? rel : abs, text, kind });
  };
  const walk = (dir, depth) => {
    if (depth > 24) return;
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(abs, depth + 1); }
      else if (st.isFile()) take(abs);
    }
  };
  for (const p of paths) {
    const abs = resolve(cwd, p);
    if (!existsSync(abs)) throw fail("PATH_NOT_FOUND", "No such file or folder: " + p, "Pass a path that exists, relative to the current folder.", { context: { path: p } });
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) throw fail("PATH_NOT_FOUND", "Refusing to follow a symbolic link: " + p, "Pass the real file or folder.", { context: { path: p } });
    if (st.isDirectory()) walk(abs, 0);
    else if (!sourceKind(abs)) throw fail("UNSUPPORTED_FILE", "Not a CSS, HTML or component file: " + p, "Pass .css, .scss, .less, .html, .vue, .svelte, .astro, .jsx or .tsx files, or a folder that holds them.", { context: { path: p } });
    else take(abs);
  }
  return { files, skipped, bytes };
}

// True when a separate design toolkit's skills are installed for this user;
// this skill then stays the quick static check and leaves design work to it.
export function findDesignToolkit({ home = homedir() } = {}) {
  const found = [];
  for (const host of [".claude", ".codex"]) for (const name of GSTACK_DESIGN) {
    const file = join(home, host, "skills", name, "SKILL.md");
    try { if (/gstack/i.test(readFileSync(file, "utf8").slice(0, 4096))) found.push("~/" + host + "/skills/" + name); } catch {}
  }
  return found;
}

function loadConfig(flags) {
  let config = {};
  if (flags.config) {
    let raw;
    try { raw = readFileSync(resolve(flags.config), "utf8"); } catch { throw fail("CONFIG_INVALID", "Cannot read the config file: " + flags.config, "Pass --config a readable JSON file of thresholds, such as {\"minFontPx\": 11}."); }
    try { config = JSON.parse(raw); } catch (e) { throw fail("CONFIG_INVALID", "The config file is not valid JSON: " + e.message, "Fix the JSON. Keys are the thresholds printed under effective_config by --json."); }
    if (!config || typeof config !== "object" || Array.isArray(config)) throw fail("CONFIG_INVALID", "The config file must hold one JSON object.", "Write an object of thresholds, such as {\"minFontPx\": 11}.");
  }
  return config;
}

function runAudit(positionals, flags) {
  if (!positionals.length) throw fail("USAGE", "Name at least one file or folder to audit.", USAGE);
  const failOn = flags["fail-on"] ?? "high";
  if (!FAIL_ON.includes(failOn)) throw fail("USAGE", "--fail-on takes high, medium, low or none.", USAGE);
  const config = loadConfig(flags);
  const { files, skipped } = collectSources(positionals, { maxFiles: flags["max-files"] });
  if (!files.length) throw new SkillError("GSKILLS_UI_NO_SOURCES", "No CSS, HTML or component source found under: " + positionals.join(", "), { skill: SKILL, exitCode: EXIT_CODES.UNAVAILABLE, fix: "Point at the folder that holds the styles and templates (not build output or dependencies)." });
  const result = auditSources(files, { config, disable: flags.disable });
  if (result.config_problems) throw fail("CONFIG_INVALID", "Unknown config keys or rule ids: " + [...result.config_problems.unknown_keys, ...result.config_problems.unknown_rules].join(", "), "Run `ui-audit.mjs rules` for rule ids; threshold keys are listed under effective_config in --json output.");
  const toolkit = findDesignToolkit();
  const data = {
    ok: !meetsThreshold(result, failOn === "none" ? "high" : failOn) || failOn === "none",
    skill: SKILL,
    ...result,
    fail_on: failOn,
    files: files.map((f) => f.path),
    ...(skipped.length ? { skipped } : {}),
    design_toolkit: toolkit.length
      ? { installed: true, found: toolkit, note: "A design toolkit is installed. Use its design skills for visual review of a running site, design systems, variants and motion work; this audit is only the static source check." }
      : { installed: false },
  };
  if (flags.out) {
    const body = /\.md$/i.test(flags.out) ? "# Interface craft audit\n\n```\n" + formatReport(result, { title: "ui-craft" }) + "```\n" : JSON.stringify(data, null, 2) + "\n";
    data.report = writeFileAtomic(resolve(flags.out), body, { force: flags.force, skill: SKILL }).path;
  }
  const exitCode = failOn !== "none" && meetsThreshold(result, failOn) ? EXIT_CODES.FINDINGS : result.findings.length ? EXIT_CODES.WARNINGS : EXIT_CODES.OK;
  let text = formatReport(result, { title: "ui-craft (" + files.length + " files)" });
  if (toolkit.length) text += "Note: " + data.design_toolkit.note + "\n";
  if (data.report) text += "Report written to " + data.report + "\n";
  return { data, text, exitCode };
}

function runTokens(positionals, flags) {
  if (!positionals.length) throw fail("USAGE", "Name at least one file or folder.", USAGE);
  const { files } = collectSources(positionals, { maxFiles: flags["max-files"] });
  if (!files.length) throw new SkillError("GSKILLS_UI_NO_SOURCES", "No CSS, HTML or component source found under: " + positionals.join(", "), { skill: SKILL, exitCode: EXIT_CODES.UNAVAILABLE, fix: "Point at the folder that holds the styles and templates." });
  const { tokens } = auditSources(files, { config: loadConfig(flags) });
  const row = (label, list, unit = "") => label.padEnd(14) + (list.length ? list.map((t) => t.value + unit + " \u00d7" + t.count).join("  ") : "(none)");
  const text = ["Values in use across " + files.length + " files (most used first):", row("colours", tokens.colors), row("font sizes", tokens.font_sizes), row("spacing", tokens.spacing_px, "px"), row("radii", tokens.radii_px, "px"), row("durations", tokens.durations), row("easings", tokens.easings), row("typefaces", tokens.font_families), row("z-index", tokens.z_index), "custom properties defined: " + tokens.custom_properties].join("\n") + "\n";
  return { data: { ok: true, skill: SKILL, rules_version: RULES_VERSION, files: files.map((f) => f.path), tokens }, text };
}

function runRules() {
  const rows = RULES.map((r) => ({ rule_id: r.id, tier: r.tier, severity: r.severity, title: r.title, fix: r.fix }));
  const text = rows.map((r) => r.rule_id.padEnd(34) + r.severity.padEnd(7) + (r.tier === "needs_render" ? "needs_render  " : "static        ") + r.title).join("\n") + "\n";
  return { data: { ok: true, skill: SKILL, rules_version: RULES_VERSION, rules: rows }, text };
}

async function main({ flags, positionals }) {
  const [command, ...rest] = positionals;
  if (command === "audit") return runAudit(rest, flags);
  if (command === "tokens") return runTokens(rest, flags);
  if (command === "rules") return runRules();
  throw fail("USAGE", command ? "Unknown command: " + command : "Name a command: audit, tokens or rules.", USAGE);
}

const example = (name) => readFileSync(join(HERE, "..", "examples", name), "utf8");
const SELFTEST = [
  { name: "the sloppy example trips every rule family", run: () => {
    const r = auditSources([{ path: "sloppy.html", text: example("sloppy.html") }]);
    const families = new Set(r.findings.map((f) => f.rule_id.split("/")[0]));
    const missing = ["slop", "type", "motion", "a11y", "tokens", "layout"].filter((f) => !families.has(f));
    return missing.length || r.verdict !== "fail" ? { ok: false, reason: "no finding from: " + missing.join(", ") + "; verdict " + r.verdict } : { detail: r.findings.length + " findings" };
  } },
  { name: "the clean example has no finding", run: () => {
    const r = auditSources([{ path: "clean.html", text: example("clean.html") }]);
    return r.findings.length || r.verdict !== "static_clean" ? { ok: false, reason: r.findings.map((f) => f.rule_id + ":" + f.line).join(", ") } : { detail: "static_clean" };
  } },
  { name: "render-only checks are never reported as passed", run: () => {
    const r = auditSources([{ path: "clean.html", text: example("clean.html") }]);
    const bad = r.render_checks.filter((c) => c.status !== "needs_render");
    return bad.length || r.render_checks.length < 3 ? { ok: false, reason: "render checks: " + JSON.stringify(r.render_checks.map((c) => c.status)) } : { detail: r.render_checks.length + " left for a rendered check" };
  } },
  { name: "a report file is written once and not overwritten", run: ({ tempDir }) => {
    const out = join(tempDir, "report.json");
    const first = runAudit([join(HERE, "..", "examples", "sloppy.html")], { disable: [], out, "fail-on": "high" });
    if (first.exitCode !== EXIT_CODES.FINDINGS || !existsSync(out)) return { ok: false, reason: "exit " + first.exitCode };
    try { runAudit([join(HERE, "..", "examples", "sloppy.html")], { disable: [], out }); } catch (e) { return e.code === "GSKILLS_UI_DEST_EXISTS" ? { detail: e.code } : { ok: false, reason: String(e.code) }; }
    return { ok: false, reason: "second write was not refused" };
  } },
  { name: "a folder walk skips dependencies and links", run: ({ tempDir }) => {
    mkdirSync(join(tempDir, "app", "node_modules", "x"), { recursive: true });
    writeFileSync(join(tempDir, "app", "a.css"), "a{color:#111}");
    writeFileSync(join(tempDir, "app", "node_modules", "x", "b.css"), "b{color:#111}");
    try { symlinkSync(join(tempDir, "app", "a.css"), join(tempDir, "app", "link.css")); } catch {}
    const got = collectSources([join(tempDir, "app")], { cwd: tempDir }).files.map((f) => f.path.split(sep).join("/"));
    return got.length === 1 && got[0] === "app/a.css" ? { detail: got[0] } : { ok: false, reason: got.join(", ") };
  } },
];
const invoked = (() => { try { return process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (invoked) {
  process.exitCode = await runCli({ skill: SKILL, spec: { out: { type: "string" }, "max-files": { type: "number", default: 600 } }, usage: USAGE, main, selftest: SELFTEST });
}
