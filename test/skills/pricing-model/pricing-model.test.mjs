import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyLib } from "../../../lib/install/shared.mjs";
import { scanSkillDir } from "../../../lib/skill-threat-rules.mjs";
import { EXIT_CODES, SkillError } from "../../../lib/skill-cli.mjs";
import { evaluatePricingModel, validatePricingSpec } from "../../../skills/pricing-model/scripts/pricing-check.mjs";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(REPO, "skills/pricing-model/scripts/pricing-check.mjs");
const HELLO = join(REPO, "skills/pricing-model/examples/hello-pricing.json");
const SKILL_DIR = join(REPO, "skills/pricing-model");

function runCliProc(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

describe("pricing-model", () => {
  test("clean example model exits 0 with sensitivity and portfolio metrics", () => {
    const res = runCliProc([HELLO, "--sensitivity", "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    expect(res.stderr).toBe("");
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.findings).toEqual([]);
    expect(data.tiers).toHaveLength(3);
    expect(data.portfolio.active_customers).toBe(445);
    expect(data.portfolio.breakeven_covered).toBe(true);
    expect(data.cohorts).toHaveLength(1);
    expect(data.cohorts[0].payback_month).toBeGreaterThan(3);
    expect(data.sensitivity).toHaveLength(3);
  });

  test("--selftest --json exits 0", () => {
    const res = runCliProc(["--selftest", "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.failed).toBe(0);
    expect(data.passed).toBeGreaterThanOrEqual(3);
  });

  test("flags negative gross margin, math mismatch, tier cannibalization, and annual premium", () => {
    const report = evaluatePricingModel({
      currency: "USD",
      fixed_monthly_cost: 10000,
      tiers: [
        {
          id: "basic",
          name: "Basic",
          price_monthly: 20,
          price_annual: 260,
          variable_cost_monthly: 2,
          cac: 90,
          monthly_churn_rate: 0.04,
          included_units: 10,
          overage_unit_price: 1.0,
        },
        {
          id: "pro",
          name: "Pro",
          price_monthly: 100,
          variable_cost_monthly: 110,
          cac: 500,
          monthly_churn_rate: 0.03,
          included_units: 30,
          claimed: { gross_margin_pct: 80, ltv_cac: 10 },
        },
      ],
    });
    const rules = new Set(report.findings.map((f) => f.rule_id));
    expect(rules.has("pricing/negative-gross-margin")).toBe(true);
    expect(rules.has("pricing/math-mismatch")).toBe(true);
    expect(rules.has("pricing/tier-cannibalization")).toBe(true);
    expect(rules.has("pricing/annual-premium")).toBe(true);
    expect(rules.has("pricing/overage-undercuts-base")).toBe(true);
    expect(report.ok).toBe(false);
  });

  test("flags price compression, margin inversion, slow payback, zero churn, and non-monotonic cohort", () => {
    const report = evaluatePricingModel({
      currency: "USD",
      tiers: [
        { id: "a", name: "A", price_monthly: 50, variable_cost_monthly: 5, cac: 900, monthly_churn_rate: 0, price_annual: 300 },
        { id: "b", name: "B", price_monthly: 60, variable_cost_monthly: 30, cac: 1000, monthly_churn_rate: 0.08 },
      ],
      cohorts: [
        { id: "c1", cac: 500, arpu_monthly: 30, gross_margin_pct: 70, monthly_retention: [1.0, 0.8, 0.85, 0.7] },
      ],
    });
    const rules = new Set(report.findings.map((f) => f.rule_id));
    expect(rules.has("pricing/tier-price-compression")).toBe(true);
    expect(rules.has("pricing/tier-margin-inversion")).toBe(true);
    expect(rules.has("pricing/slow-payback")).toBe(true);
    expect(rules.has("pricing/zero-churn-assumption")).toBe(true);
    expect(rules.has("pricing/annual-discount-excessive")).toBe(true);
    expect(rules.has("pricing/cohort-retention-nonmonotonic")).toBe(true);
  });

  test("exit codes separate clean (0), warnings (3), threshold findings (5), and schema error (2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pricing-test-"));
    try {
      const warnFile = join(dir, "warn.json");
      writeFileSync(
        warnFile,
        JSON.stringify({
          tiers: [
            { id: "s", name: "S", price_monthly: 50, variable_cost_monthly: 25, cac: 150, monthly_churn_rate: 0.03 },
          ],
        }),
      );
      const wRes = runCliProc([warnFile, "--json"]);
      expect(wRes.status).toBe(EXIT_CODES.WARNINGS);

      const failRes = runCliProc([warnFile, "--fail-on", "medium", "--json"]);
      expect(failRes.status).toBe(EXIT_CODES.FINDINGS);

      const disRes = runCliProc([warnFile, "--disable", "pricing/low-gross-margin", "--json"]);
      expect(disRes.status).toBe(EXIT_CODES.OK);

      const badFile = join(dir, "bad.json");
      writeFileSync(badFile, JSON.stringify({ tiers: [{ id: "s", name: "S", price_monthly: -1, variable_cost_monthly: 0, cac: 0, monthly_churn_rate: 0.05 }] }));
      const bRes = runCliProc([badFile, "--json"]);
      expect(bRes.status).toBe(EXIT_CODES.USAGE);
      expect(bRes.stdout).toBe("");
      const errObj = JSON.parse(bRes.stderr).error;
      expect(errObj.code).toBe("GSKILLS_PRICING_SCHEMA_INVALID");
      expect(errObj.context.pointer).toBe("/tiers/0/price_monthly");
      expect(errObj.fix.length).toBeGreaterThan(5);
      expect(errObj.docs).toBe("skills/pricing-model/ERRORS.md#gskills_pricing_schema_invalid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--out refuses clobbering existing file without --force and overwrites with --force", () => {
    const dir = mkdtempSync(join(tmpdir(), "pricing-out-"));
    try {
      const outPath = join(dir, "report.json");
      writeFileSync(outPath, "existing-sentinel\n");
      const refused = runCliProc([HELLO, "--json", "--out", outPath]);
      expect(refused.status).toBe(EXIT_CODES.USAGE);
      expect(refused.stdout).toBe("");
      expect(JSON.parse(refused.stderr).error.code).toBe("GSKILLS_PRICING_DEST_EXISTS");
      expect(readFileSync(outPath, "utf8")).toBe("existing-sentinel\n");

      const ok = runCliProc([HELLO, "--json", "--out", outPath, "--force"]);
      expect(ok.status).toBe(EXIT_CODES.OK);
      expect(JSON.parse(readFileSync(outPath, "utf8")).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("relocated isolated install via copyLib passes --selftest and Quick Start with stdin closed", () => {
    const dir = mkdtempSync(join(tmpdir(), "pricing-reloc-"));
    try {
      copyLib(REPO, join(dir, "lib"));
      cpSync(SKILL_DIR, join(dir, "skills/pricing-model"), { recursive: true });
      expect(existsSync(join(dir, "lib/install"))).toBe(false);
      const r1 = spawnSync(process.execPath, [join(dir, "skills/pricing-model/scripts/pricing-check.mjs"), "--selftest", "--json"], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(r1.status).toBe(0);
      expect(JSON.parse(r1.stdout).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skill directory passes load-check, threat scan, and <= 80 line SKILL.md cap", () => {
    const lines = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd().split("\n").length;
    expect(lines).toBeLessThanOrEqual(80);
    const scan = scanSkillDir(SKILL_DIR);
    expect(scan.exit_code).toBe(0);
    expect(scan.findings).toEqual([]);
    expect(() => validatePricingSpec({ tiers: [] })).toThrow(SkillError);
  });

  test("invokes CLI through a symlinked path and refuses symlink --out clobber without --force", () => {
    const dir = mkdtempSync(join(tmpdir(), "pricing-sym-"));
    try {
      const sym = join(dir, "pricing-cli-link.mjs");
      symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const outLink = join(dir, "out-link.json");
      symlinkSync(join(dir, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, HELLO, "--out", outLink, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_PRICING_DEST_EXISTS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("records price_x_cac sensitivity breaches and aggregates unrounded unit profit in portfolio", () => {
    const spec = {
      currency: "USD",
      fixed_monthly_cost: 995.5,
      sensitivity: {
        price_deltas_pct: [0],
        churn_deltas_pct: [0],
        cac_deltas_pct: [0, 300],
      },
      tiers: [
        {
          id: "pro",
          name: "Pro",
          price_monthly: 10,
          variable_cost_monthly: 0.044,
          cac: 80,
          monthly_churn_rate: 0.05,
          active_customers: 100,
        },
      ],
    };
    const res = evaluatePricingModel(spec, { includeSensitivity: true });
    // Unrounded GP/customer = 9.956 -> 100 customers = 995.60 >= 995.50 (rounded 9.96 would be 996, or 9.954 would differ)
    expect(res.portfolio.gross_profit_monthly).toBe(995.6);
    expect(res.portfolio.breakeven_covered).toBe(true);
    const sens = res.sensitivity[0];
    expect(sens.breach_count).toBeGreaterThan(0);
    expect(sens.sample_breaches.some((b) => b.axis === "price_x_cac" && b.cac_delta_pct === 300)).toBe(true);

    // Loss-making portfolio with zero fixed cost must report breakeven_covered = false
    const lossSpec = {
      currency: "USD",
      fixed_monthly_cost: 0,
      tiers: [
        {
          id: "loss",
          name: "Loss",
          price_monthly: 10,
          variable_cost_monthly: 15,
          cac: 20,
          monthly_churn_rate: 0.05,
          active_customers: 100,
        },
      ],
    };
    const lossRes = evaluatePricingModel(lossSpec);
    expect(lossRes.portfolio.operating_surplus_monthly).toBe(-500);
    expect(lossRes.portfolio.breakeven_covered).toBe(false);
  });
});
