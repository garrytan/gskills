import { readFileSync, statSync } from "node:fs";
import { LIMITS, formatReport, meetsThreshold, mergeRenderResults } from "./css-audit.mjs";
import { EXIT_CODES, SkillError, makeErrorCode, runCli } from "./skill-cli.mjs";

export function cssCheck(skill, script, auditSources, render) {
  const usage = `node ${script} FILE.html|FILE.css${render ? " [--render [--no-sandbox]]" : ""} [--disable RULE] [--config FILE.json] [--fail-on high|medium|low|none] [--json]`;
  function invalid(message, fix = usage) {
    throw new SkillError(makeErrorCode(skill, "USAGE"), message, { skill, exitCode: EXIT_CODES.USAGE, fix });
  }
  function read(file) {
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > LIMITS.sourceBytes) invalid("Expected a local file of at most 2 MiB.");
    return readFileSync(file, "utf8");
  }
  return runCli({
    skill, usage,
    spec: render ? { render: { type: "boolean" }, "no-sandbox": { type: "boolean" } } : {},
    selftest: [{ name: "Static checks leave browser measurements pending", run: () => {
      const r = auditSources([{ path: "sample.html", text: "<p>News</p>" }]);
      return { ok: r.render_checks.length > 0 && r.render_checks.every(c => c.status === "needs_render") };
    } }],
    async main({ flags, positionals }) {
      const [path] = positionals;
      const floor = flags["fail-on"] ?? "high";
      if (positionals.length !== 1 || !/\.(html?|css)$/i.test(path) || flags.force) invalid("Name one local HTML or CSS file.");
      if (flags.render && !/\.html?$/i.test(path)) invalid("Render a trusted HTML page, not a style sheet.");
      if (flags["no-sandbox"] && !flags.render) invalid("--no-sandbox requires --render.");
      if (!["high", "medium", "low", "none"].includes(floor)) invalid("Unknown severity threshold.");
      let config = {};
      if (flags.config !== undefined) {
        const raw = read(flags.config);
        try { config = JSON.parse(raw); } catch { invalid("Expected a JSON configuration file."); }
        if (!config || typeof config !== "object" || Array.isArray(config) ||
            ("disable" in config && !Array.isArray(config.disable)) ||
            Object.entries(config).some(([key, value]) => key !== "disable" && (!Number.isFinite(value) || value < 0)) ||
            ["maxFindingsPerRule", "glassRuleCount", "emojiIconCount"].some(key =>
              key in config && (!Number.isInteger(config[key]) || config[key] < 1))) invalid("Invalid CSS configuration.");
      }
      const text = read(path);
      if (!text.trim()) invalid("The input file is empty.");
      let result = auditSources([{ path, text }], { config, disable: flags.disable, keepStrongest: true });
      if (result.config_problems) invalid("Unknown threshold or rule.", "Use numeric thresholds from effective_config and rule IDs from the report.");
      let evidence = "Static source only. No page rendered. Linked files were not linted.";
      if (flags.render) {
        const sample = await render(path, flags, result);
        result = { ...mergeRenderResults(result, sample.measurements), sample: sample.data };
        evidence = sample.text;
      }
      const fails = floor !== "none" && meetsThreshold(result, floor);
      const warns = result.findings.length || result.summary.render_failed;
      return {
        data: { ok: !warns, skill, static_scope: "input file only", ...result },
        text: `${evidence}\n${formatReport(result, { title: skill })}`,
        exitCode: fails ? EXIT_CODES.FINDINGS : warns ? EXIT_CODES.WARNINGS : EXIT_CODES.OK,
      };
    },
  });
}
