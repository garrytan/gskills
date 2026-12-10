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
} from "../../../skills/diligence-table/scripts/legal-check.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "diligence-table");
const SCRIPT = path.join(SKILL_DIR, "scripts", "legal-check.mjs");

const DOC_A = [
  "CUSTOMER AGREEMENT A",
  "1. Change of Control",
  "Any change of control of Vendor shall require Customer prior written consent.",
  "2. Governing Law",
  "This Agreement is governed by the laws of the State of Delaware.",
].join("\n");

const DOC_B = [
  "PARTNER AGREEMENT B",
  "1. Exclusivity",
  "Vendor grants Partner most favored customer pricing and territorial exclusivity.",
  "2. Governing Law",
  "This Agreement is governed by the laws of the State of California.",
].join("\n");

describe("diligence-table skill", () => {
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
    const ver = checkSkill({ name: "diligence-table", dir: "", files }, { bytes, lookup: (r) => (fs.existsSync(path.join(SKILL_DIR, r)) ? { type: "file" } : null), bundled: true });
    expect(ver.verdict).toBe("loads");
    expect(ver.refusals).toEqual([]);
  });

  test("--selftest --json exits 0", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--selftest", "--json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).ok).toBe(true);
  });

  test("batch scans multi-contract folder and verifies complete matrix vs missing docs/columns/citations", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "diligence-"));
    try {
      const room = path.join(tmp, "dataroom");
      fs.mkdirSync(room);
      fs.writeFileSync(path.join(room, "cust-a.txt"), DOC_A, "utf8");
      fs.writeFileSync(path.join(room, "partner-b.txt"), DOC_B, "utf8");

      const loaded = loadSources(room);
      expect(loaded.docs.size).toBe(2);
      const scanA = scanDocument(loaded.docs.get("cust-a.txt"), "diligence");
      const scanB = scanDocument(loaded.docs.get("partner-b.txt"), "diligence");
      expect(scanA.risk_signals.some((r) => r.id === "coc_consent_or_termination")).toBe(true);
      expect(scanB.risk_signals.some((r) => r.id === "exclusivity_or_mfn")).toBe(true);

      const qCoc = "Any change of control of Vendor shall require Customer prior written consent.";
      const qLawA = "This Agreement is governed by the laws of the State of Delaware.";
      const qLawB = "This Agreement is governed by the laws of the State of California.";
      const dA = loaded.docs.get("cust-a.txt");
      const dB = loaded.docs.get("partner-b.txt");

      const completeMatrix = {
        mode: "diligence",
        disclaimer: DISCLAIMER,
        columns: ["change_of_control", "governing_law"],
        rows: [
          {
            doc_id: "cust-a.txt",
            fields: {
              change_of_control: {
                status: "found",
                value: "Prior written consent required",
                risk: "high",
                section_id: "S1",
                span: [dA.text.indexOf(qCoc), dA.text.indexOf(qCoc) + qCoc.length],
                quote: qCoc,
              },
              governing_law: {
                status: "found",
                value: "Delaware",
                risk: "none",
                section_id: "S2",
                span: [dA.text.indexOf(qLawA), dA.text.indexOf(qLawA) + qLawA.length],
                quote: qLawA,
              },
            },
          },
          {
            doc_id: "partner-b.txt",
            fields: {
              change_of_control: {
                status: "not_found",
                risk: "missing",
                searched_sections: dB.sections.map((s) => s.section_id),
              },
              governing_law: {
                status: "found",
                value: "California",
                risk: "none",
                section_id: "S2",
                span: [dB.text.indexOf(qLawB), dB.text.indexOf(qLawB) + qLawB.length],
                quote: qLawB,
              },
            },
          },
        ],
      };

      const okRes = verifyReport(completeMatrix, loaded, { mode: "diligence" });
      expect(okRes.ok).toBe(true);
      expect(okRes.exitCode).toBe(0);
      expect(okRes.quotes_verified).toBe(3);
      expect(okRes.not_found_checked).toBe(1);

      // Missing document + missing column + duplicate row caught
      const incomplete = {
        mode: "diligence",
        disclaimer: DISCLAIMER,
        columns: ["change_of_control", "governing_law"],
        rows: [
          { doc_id: "cust-a.txt", fields: { governing_law: completeMatrix.rows[0].fields.governing_law } },
          { doc_id: "cust-a.txt", fields: completeMatrix.rows[0].fields },
        ],
      };
      const badRes = verifyReport(incomplete, loaded, { mode: "diligence" });
      expect(badRes.ok).toBe(false);
      expect(badRes.exitCode).toBe(5);
      const codes = badRes.verification_errors.map((e) => e.code);
      expect(codes).toContain("missing_column");
      expect(codes).toContain("duplicate_document_row");
      expect(codes).toContain("missing_document_row");

      // Strict copyLib relocated single-skill install
      const reloc = path.join(tmp, "reloc");
      copyLib(REPO, path.join(reloc, "lib"));
      fs.cpSync(SKILL_DIR, path.join(reloc, "skills", "diligence-table"), { recursive: true });
      const relocRun = spawnSync(process.execPath, [path.join(reloc, "skills", "diligence-table", "scripts", "legal-check.mjs"), "--selftest", "--json"], {
        cwd: reloc,
        encoding: "utf8",
      });
      expect(relocRun.status, relocRun.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invokes CLI through a symlinked path and refuses overwriting existing symlink --out without --force", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "diligence-sym-"));
    try {
      const sym = path.join(tmp, "diligence-cli-link.mjs");
      fs.symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const doc = path.join(tmp, "vendor.txt");
      fs.writeFileSync(doc, "1. Governing Law\nGoverned by Delaware law.\n");
      const outLink = path.join(tmp, "out-link.json");
      fs.symlinkSync(path.join(tmp, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, "scan", "--source", doc, "--out", outLink, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_LEGAL_DEST_EXISTS");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
