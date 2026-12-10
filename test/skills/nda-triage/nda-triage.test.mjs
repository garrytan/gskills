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
  parseSections,
  scanDocument,
  verifyReport,
} from "../../../skills/nda-triage/scripts/legal-check.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "nda-triage");
const SCRIPT = path.join(SKILL_DIR, "scripts", "legal-check.mjs");

function checkSkillDir(dir, name) {
  const files = [];
  const bytes = new Map();
  const walk = (d, relBase) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      const rel = relBase ? relBase + "/" + e.name : e.name;
      if (e.isDirectory()) walk(abs, rel);
      else {
        const buf = fs.readFileSync(abs);
        files.push({ path: rel, kind: "file", size: buf.length });
        bytes.set(rel, buf);
      }
    }
  };
  walk(dir, "");
  return checkSkill(
    { name, dir: "", files },
    { bytes, lookup: (rel) => (fs.existsSync(path.join(dir, rel)) ? { type: "file" } : null), bundled: true }
  );
}

const SAMPLE_NDA = [
  "MUTUAL NON-DISCLOSURE AGREEMENT",
  "",
  "1. Confidential Information",
  'Confidential Information means any non-public data disclosed by Acme Corp or Northwind Labs, whether or not marked confidential. Access by Designated Personnel is subject to this Agreement.',
  "",
  "2. Exclusions",
  "Confidential Information shall not include information that enters the public domain or is independently developed by the receiving party.",
  "",
  "3. Term and Residual Knowledge",
  "Obligations under this Agreement shall continue in perpetuity. Any residual knowledge retained in unaided memory by Designated Personnel may be used freely.",
  "",
  "4. Non-Solicitation",
  "Recipient shall not solicit or hire any employee of Discloser for twenty-four months.",
  "",
  "5. Governing Law",
  "This Agreement is governed by the laws of the State of Delaware.",
  "",
].join("\n");

describe("nda-triage skill", () => {
  test("passes checkSkill cleanly with lean SKILL.md <= 80 lines and zero nested SKILL.md", () => {
    const mdLines = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd().split("\n").length;
    expect(mdLines).toBeLessThanOrEqual(80);
    const verdict = checkSkillDir(SKILL_DIR, "nda-triage");
    expect(verdict.verdict).toBe("loads");
    expect(verdict.refusals).toEqual([]);
    expect(verdict.may_not_work).toEqual([]);
  });

  test("--selftest --json exits 0 with all checks passing", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--selftest", "--json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.failed).toBe(0);
    expect(json.passed).toBeGreaterThanOrEqual(4);
  });

  test("scan detects sections, verbatim spans, NDA risk signals, missing carve-outs, and undefined terms", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nda-scan-"));
    try {
      const f = path.join(tmp, "northwind-nda.txt");
      fs.writeFileSync(f, SAMPLE_NDA, "utf8");
      const loaded = loadSources(f);
      const doc = loaded.docs.get("northwind-nda.txt");
      expect(parseSections(SAMPLE_NDA).map((s) => s.section_id)).toEqual(["S0", "S1", "S2", "S3", "S4", "S5"]);

      const scan = scanDocument(doc, "nda");
      const riskIds = new Set(scan.risk_signals.map((r) => r.id));
      expect(riskIds.has("perpetual_term")).toBe(true);
      expect(riskIds.has("residuals_clause_present")).toBe(true);
      expect(riskIds.has("restrictive_covenant_in_nda")).toBe(true);
      expect(riskIds.has("missing_prior_possession_carveout")).toBe(true);
      expect(riskIds.has("missing_third_party_carveout")).toBe(true);

      // Every positive quote matches exact source slice verbatim
      for (const c of scan.clauses.filter((x) => x.status === "found")) {
        expect(doc.text.slice(c.span[0], c.span[1])).toBe(c.quote);
      }
      // Absent clause emits not_found with searched_sections
      const retClause = scan.clauses.find((x) => x.category === "return_or_destruction");
      expect(retClause.status).toBe("not_found");
      expect(retClause.searched_sections).toEqual(["S0", "S1", "S2", "S3", "S4", "S5"]);
      // Undefined capitalized term flagged
      expect(scan.undefined_terms.some((u) => u.term === "Designated Personnel")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("verify passes valid verbatim report and catches hallucinated quotes, wrong sections, and quote on not_found", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nda-verify-"));
    try {
      const f = path.join(tmp, "nda.txt");
      fs.writeFileSync(f, SAMPLE_NDA, "utf8");
      const loaded = loadSources(f);
      const doc = loaded.docs.get("nda.txt");
      const qResid = "Any residual knowledge retained in unaided memory by Designated Personnel may be used freely.";
      const start = doc.text.indexOf(qResid);

      const goodReport = {
        mode: "nda",
        doc_id: "nda.txt",
        disclaimer: DISCLAIMER,
        findings: [
          {
            clause_category: "residual_knowledge",
            status: "found",
            severity: "high",
            classification: "red",
            section_id: "S3",
            span: [start, start + qResid.length],
            quote: qResid,
            rationale: "Residuals clause permits reuse of retained concepts.",
          },
          {
            clause_category: "return_or_destruction",
            status: "not_found",
            severity: "medium",
            classification: "missing",
            searched_sections: ["S0", "S1", "S2", "S3", "S4", "S5"],
            rationale: "No return or destruction obligation present.",
          },
        ],
      };
      const goodRes = verifyReport(goodReport, loaded, { mode: "nda" });
      expect(goodRes.ok).toBe(true);
      expect(goodRes.quotes_verified).toBe(1);
      expect(goodRes.not_found_checked).toBe(1);

      // Bad report: paraphrased quote + wrong section + quote attached to not_found
      const badReport = {
        mode: "nda",
        doc_id: "nda.txt",
        disclaimer: DISCLAIMER,
        findings: [
          {
            clause_category: "residual_knowledge",
            status: "found",
            severity: "high",
            classification: "red",
            section_id: "S1", // wrong section (actual S3)
            span: [start, start + qResid.length],
            quote: qResid,
            rationale: "Misattributed section.",
          },
          {
            clause_category: "term_and_survival",
            status: "found",
            severity: "high",
            classification: "red",
            section_id: "S3",
            span: [start, start + 30],
            quote: "Paraphrased clause not in doc",
            rationale: "Paraphrased text.",
          },
          {
            clause_category: "return_or_destruction",
            status: "not_found",
            severity: "low",
            classification: "missing",
            quote: "Should not be here",
            searched_sections: ["S1"],
            rationale: "Unexpected quote on not_found.",
          },
        ],
      };
      const badRes = verifyReport(badReport, loaded, { mode: "nda" });
      expect(badRes.ok).toBe(false);
      expect(badRes.exitCode).toBe(5);
      const codes = badRes.verification_errors.map((e) => e.code);
      expect(codes).toContain("section_mismatch");
      expect(codes).toContain("quote_not_verbatim");
      expect(codes).toContain("quote_on_not_found");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("enforces non-legal-advice disclaimer, no-clobber --out, symlink escape refusal, and relocated copyLib install", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nda-cli-"));
    try {
      const f = path.join(tmp, "nda.txt");
      fs.writeFileSync(f, SAMPLE_NDA, "utf8");
      const badReportPath = path.join(tmp, "bad-disclaimer.json");
      fs.writeFileSync(badReportPath, JSON.stringify({ mode: "nda", doc_id: "nda.txt", disclaimer: "Approved", findings: [] }));

      const schemaRun = spawnSync(process.execPath, [SCRIPT, "verify", "--report", badReportPath, "--source", f, "--json"], { encoding: "utf8" });
      expect(schemaRun.status).toBe(2);
      expect(schemaRun.stdout).toBe("");
      const errObj = JSON.parse(schemaRun.stderr);
      expect(errObj.error.code).toBe("GSKILLS_LEGAL_SCHEMA_INVALID");

      // No-clobber --out
      const outPath = path.join(tmp, "scan.json");
      const s1 = spawnSync(process.execPath, [SCRIPT, "scan", "--source", f, "--out", outPath, "--json"], { encoding: "utf8" });
      expect([0, 3]).toContain(s1.status);
      const s2 = spawnSync(process.execPath, [SCRIPT, "scan", "--source", f, "--out", outPath, "--json"], { encoding: "utf8" });
      expect(s2.status).toBe(2);
      expect(JSON.parse(s2.stderr).error.code).toBe("GSKILLS_LEGAL_DEST_EXISTS");
      const s3 = spawnSync(process.execPath, [SCRIPT, "scan", "--source", f, "--out", outPath, "--force", "--json"], { encoding: "utf8" });
      expect([0, 3]).toContain(s3.status);

      // Symlink escape refusal inside source directory
      const outside = path.join(tmp, "outside.txt");
      fs.writeFileSync(outside, SAMPLE_NDA, "utf8");
      const srcDir = path.join(tmp, "docs");
      fs.mkdirSync(srcDir);
      fs.symlinkSync(outside, path.join(srcDir, "escape.txt"));
      const escRun = spawnSync(process.execPath, [SCRIPT, "scan", "--source", srcDir, "--json"], { encoding: "utf8" });
      expect(escRun.status).toBe(2);
      expect(JSON.parse(escRun.stderr).error.code).toBe("GSKILLS_LEGAL_SYMLINK_ESCAPE");

      // Strict copyLib relocated install (excludes lib/install/)
      const reloc = path.join(tmp, "reloc");
      copyLib(REPO, path.join(reloc, "lib"));
      fs.cpSync(SKILL_DIR, path.join(reloc, "skills", "nda-triage"), { recursive: true });
      const relocRun = spawnSync(process.execPath, [path.join(reloc, "skills", "nda-triage", "scripts", "legal-check.mjs"), "--selftest", "--json"], {
        cwd: reloc,
        encoding: "utf8",
      });
      expect(relocRun.status, relocRun.stderr).toBe(0);
      expect(JSON.parse(relocRun.stdout).ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invokes CLI through a symlinked path and rejects dangling symlink source and symlink --out clobber cleanly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nda-sym-"));
    try {
      const sym = path.join(tmp, "nda-cli-link.mjs");
      fs.symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const dangling = path.join(tmp, "dangling.txt");
      fs.symlinkSync(path.join(tmp, "missing-target.txt"), dangling);
      const bad = spawnSync(process.execPath, [sym, "scan", "--source", dangling, "--json"], { encoding: "utf8" });
      expect(bad.status).toBe(2);
      expect(JSON.parse(bad.stderr).error.code).toBe("GSKILLS_LEGAL_SOURCE_NOT_FOUND");

      const realDoc = path.join(tmp, "nda.txt");
      fs.writeFileSync(realDoc, "1. Confidentiality\nConfidential Information stays secret for 3 years.\n");
      const outLink = path.join(tmp, "out-link.json");
      fs.symlinkSync(path.join(tmp, "other-target.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, "scan", "--source", realDoc, "--out", outLink, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_LEGAL_DEST_EXISTS");

      // NDA verify rejects a finding whose doc_id points to a different NDA in the same directory
      const multiDir = path.join(tmp, "multi-nda");
      fs.mkdirSync(multiDir);
      const ndaA = "1. Term\nThis NDA lasts 2 years.\n";
      const ndaB = "1. Non-Compete\nRecipient shall not compete in any market for 5 years.\n";
      fs.writeFileSync(path.join(multiDir, "nda-a.txt"), ndaA, "utf8");
      fs.writeFileSync(path.join(multiDir, "nda-b.txt"), ndaB, "utf8");
      const quoteB = "Recipient shall not compete in any market for 5 years.";
      const startB = ndaB.indexOf(quoteB);
      const crossNda = verifyReport(
        {
          doc_id: "nda-a.txt",
          disclaimer: DISCLAIMER,
          findings: [
            {
              clause_category: "non_compete",
              status: "found",
              doc_id: "nda-b.txt",
              section_id: "1",
              span: [startB, startB + quoteB.length],
              quote: quoteB,
              severity: "high",
              classification: "red",
              rationale: "Attempts to cite nda-b clause in nda-a report.",
            },
          ],
        },
        loadSources(multiDir, "nda-triage"),
        { mode: "nda", skill: "nda-triage" },
      );
      expect(crossNda.ok).toBe(false);
      expect(crossNda.verification_errors.some((e) => e.code === "finding_doc_mismatch")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
