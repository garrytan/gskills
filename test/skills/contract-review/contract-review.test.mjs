import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSkill } from "../../../lib/load-check.mjs";
import { copyLib } from "../../../lib/install/shared.mjs";
import {
  DISCLAIMER,
  loadSources,
  scanDocument,
  verifyReport,
} from "../../../skills/contract-review/scripts/legal-check.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "contract-review");
const SCRIPT = path.join(SKILL_DIR, "scripts", "legal-check.mjs");

const SAMPLE_MSA = [
  "MASTER SERVICES AGREEMENT",
  "",
  "1. Fees and Payment",
  "Customer shall pay invoices net 30. Vendor may increase its fees upon renewal in its sole discretion.",
  "",
  "2. Term and Renewal",
  "This Agreement shall automatically renew for successive twelve-month terms unless terminated 90 days prior. Vendor may terminate this Agreement for convenience on 15 days notice.",
  "",
  "3. Limitation of Liability",
  "Customer shall bear unlimited liability for any breach of confidentiality.",
  "",
  "4. Indemnification",
  "Customer shall defend and indemnify Vendor against any and all claims arising from Customer use.",
  "",
  "5. Intellectual Property",
  "Contractor hereby assigns all right, title, and interest in all deliverables and related tools.",
  "",
  "6. Assignment and Change of Control",
  "A change of control shall be deemed an assignment requiring prior written consent.",
  "",
  "7. Governing Law",
  "This Agreement is governed by the laws of the State of New York.",
  "",
].join("\n");

describe("contract-review skill", () => {
  test("passes checkSkill cleanly with lean SKILL.md <= 80 lines", () => {
    const mdLines = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd().split("\n").length;
    expect(mdLines).toBeLessThanOrEqual(80);
    const files = [];
    const bytes = new Map();
    const walk = (d, relBase) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const abs = path.join(d, e.name);
        const rel = relBase ? relBase + "/" + e.name : e.name;
        if (e.isDirectory()) walk(abs, rel);
        else { const buf = fs.readFileSync(abs); files.push({ path: rel, kind: "file", size: buf.length }); bytes.set(rel, buf); }
      }
    };
    walk(SKILL_DIR, "");
    const ver = checkSkill({ name: "contract-review", dir: "", files }, { bytes, lookup: (r) => (fs.existsSync(path.join(SKILL_DIR, r)) ? { type: "file" } : null), bundled: true });
    expect(ver.verdict).toBe("loads");
    expect(ver.refusals).toEqual([]);
  });

  test("--selftest --json exits 0", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--selftest", "--json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).ok).toBe(true);
  });

  test("scan detects commercial risk signals and verify enforces contract deviation schema + --fail-on", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-review-"));
    try {
      const f = path.join(tmp, "vendor-msa.txt");
      fs.writeFileSync(f, SAMPLE_MSA, "utf8");
      const loaded = loadSources(f);
      const doc = loaded.docs.get("vendor-msa.txt");
      const scan = scanDocument(doc, "contract");

      const riskIds = new Set(scan.risk_signals.map((r) => r.id));
      expect(riskIds.has("uncapped_liability")).toBe(true);
      expect(riskIds.has("broad_indemnity")).toBe(true);
      expect(riskIds.has("broad_ip_assignment")).toBe(true);
      expect(riskIds.has("auto_renewal")).toBe(true);
      expect(riskIds.has("unilateral_termination")).toBe(true);
      expect(riskIds.has("unilateral_price_increase")).toBe(true);
      expect(riskIds.has("coc_consent_required")).toBe(true);

      const qLol = "Customer shall bear unlimited liability for any breach of confidentiality.";
      const start = doc.text.indexOf(qLol);
      const report = {
        mode: "contract",
        doc_id: "vendor-msa.txt",
        disclaimer: DISCLAIMER,
        findings: [
          {
            clause_category: "limitation_of_liability",
            status: "found",
            severity: "high",
            deviation: "material",
            section_id: "S3",
            span: [start, start + qLol.length],
            quote: qLol,
            playbook_position: "12-month fees cap with mutual consequential waiver.",
            rationale: "Uncapped liability exposure.",
          },
          {
            clause_category: "audit_rights",
            status: "not_found",
            severity: "low",
            deviation: "missing",
            searched_sections: doc.sections.map((s) => s.section_id),
            rationale: "No audit rights clause in agreement.",
          },
        ],
      };

      const vClean = verifyReport(report, loaded, { mode: "contract" });
      expect(vClean.ok).toBe(true);
      expect(vClean.quotes_verified).toBe(1);

      const vFailHigh = verifyReport(report, loaded, { mode: "contract", failOn: "high" });
      expect(vFailHigh.ok).toBe(false);
      expect(vFailHigh.exitCode).toBe(5);
      expect(vFailHigh.threshold_exceeded).toBe(true);

      // Missing required contract deviation field triggers schema error (exit 2)
      const badReport = path.join(tmp, "bad.json");
      fs.writeFileSync(badReport, JSON.stringify({
        mode: "contract",
        doc_id: "vendor-msa.txt",
        disclaimer: DISCLAIMER,
        findings: [{ clause_category: "limitation_of_liability", status: "not_found", severity: "low", rationale: "missing deviation" }],
      }));
      const badRun = spawnSync(process.execPath, [SCRIPT, "verify", "--report", badReport, "--source", f, "--json"], { encoding: "utf8" });
      expect(badRun.status).toBe(2);
      expect(badRun.stdout).toBe("");
      expect(JSON.parse(badRun.stderr).error.code).toBe("GSKILLS_LEGAL_SCHEMA_INVALID");

      // Strict copyLib relocated single-skill install
      const reloc = path.join(tmp, "reloc");
      copyLib(REPO, path.join(reloc, "lib"));
      fs.cpSync(SKILL_DIR, path.join(reloc, "skills", "contract-review"), { recursive: true });
      const relocRun = spawnSync(process.execPath, [path.join(reloc, "skills", "contract-review", "scripts", "legal-check.mjs"), "--selftest", "--json"], {
        cwd: reloc,
        encoding: "utf8",
      });
      expect(relocRun.status, relocRun.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invokes CLI through a symlinked path and refuses overwriting existing symlink --out without --force", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-sym-"));
    try {
      const sym = path.join(tmp, "contract-cli-link.mjs");
      fs.symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const doc = path.join(tmp, "msa.txt");
      fs.writeFileSync(doc, "1. Liability\nTotal liability is capped at twelve months of fees.\n");
      const outLink = path.join(tmp, "out-link.json");
      fs.symlinkSync(path.join(tmp, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, "scan", "--source", doc, "--out", outLink, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_LEGAL_DEST_EXISTS");

      // Verify fails cleanly when report.doc_id is not among loaded --source documents even with findings: []
      const badRep = path.join(tmp, "bad-docid.json");
      fs.writeFileSync(badRep, JSON.stringify({ doc_id: "nonexistent.txt", disclaimer: "Not legal advice.", findings: [] }), "utf8");
      const badVer = spawnSync(process.execPath, [SCRIPT, "verify", "--source", doc, "--report", badRep, "--json"], { encoding: "utf8" });
      expect(badVer.status).toBe(5);
      const parsedBad = JSON.parse(badVer.stdout);
      expect(parsedBad.ok).toBe(false);
      expect(parsedBad.verification_errors.some((e) => e.code === "doc_not_found")).toBe(true);

      // Cross-contract doc_id override in a multi-doc directory must fail with finding_doc_mismatch
      const multiDir = path.join(tmp, "multi");
      fs.mkdirSync(multiDir);
      const textA = "1. Fees\nCustomer shall pay fees within 30 days.\n";
      const textB = "1. Liability\nLiability is strictly uncapped for all claims.\n";
      fs.writeFileSync(path.join(multiDir, "contract-a.txt"), textA, "utf8");
      fs.writeFileSync(path.join(multiDir, "contract-b.txt"), textB, "utf8");
      const quoteB = "Liability is strictly uncapped for all claims.";
      const spanStart = textB.indexOf(quoteB);
      const crossReport = {
        doc_id: "contract-a.txt",
        disclaimer: DISCLAIMER,
        findings: [
          {
            clause_category: "liability_cap",
            status: "found",
            doc_id: "contract-b.txt",
            section_id: "1",
            span: [spanStart, spanStart + quoteB.length],
            quote: quoteB,
            severity: "high",
            deviation: "material",
            rationale: "Attempts to cite contract-b inside contract-a report.",
          },
        ],
      };
      const loadedMulti = loadSources(multiDir, "contract-review");
      const crossVer = verifyReport(crossReport, loadedMulti, { mode: "contract", skill: "contract-review" });
      expect(crossVer.ok).toBe(false);
      expect(crossVer.verification_errors.some((e) => e.code === "finding_doc_mismatch")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
