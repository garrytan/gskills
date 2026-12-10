#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, SkillError, makeErrorCode, runCli } from "../../../lib/skill-cli.mjs";
import { buildSelftestCases, runAuditCommand } from "./xlsx-tool.mjs";

const SKILL = "spreadsheet-author";
const PREFIX = "XLSX";

const USAGE = [
  "usage: node skills/spreadsheet-author/scripts/audit-xls.mjs <file.xlsx> [options]",
  "",
  "Audit an .xlsx workbook for structure, formula errors, broken/circular refs, formula-series",
  "hardcodes, stale/uncached formulas, isolated host recalculation, and numeric tie-outs.",
  "",
  "Options:",
  "  --tieouts <rules.json>       JSON array (or { tieouts }) of cell numeric assertions",
  "  --recalc <auto|required|off> Recalculation mode (default: auto)",
  "  --allow-uncached             Downgrade unverified tie-outs from exit 4 to exit 3 (still never pass)",
  "  --fail-on <sev>              Minimum severity for exit 5 (critical|high|medium|low|info; default: high)",
  "  --timeout-ms <ms>            Host office converter timeout in ms (default: 30000)",
  "  --json                       Emit structured JSON on stdout (errors on stderr)",
  "  --selftest                   Run offline self-tests",
  "  -h, --help                   Show this usage text",
].join("\n");

const FLAG_SPEC = {
  tieouts: { type: "string", default: undefined },
  recalc: { type: "string", default: "auto" },
  "allow-uncached": { type: "boolean", default: false },
  "timeout-ms": { type: "string", default: undefined },
};

export async function main(argv = process.argv.slice(2), io = {}) {
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    spec: FLAG_SPEC,
    usage: USAGE,
    selftest: buildSelftestCases(),
    ...io,
    async main({ flags, positionals }) {
      if (positionals.length > 1) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Expected a single <file.xlsx> argument, received " + positionals.length + ".",
          { skill: SKILL, exitCode: EXIT_CODES.USAGE, side_effects: "none", retries_safe: 0, fix: "Pass one .xlsx path at a time." }
        );
      }
      return runAuditCommand({ file: positionals[0], flags });
    },
  });
}

const invoked = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
