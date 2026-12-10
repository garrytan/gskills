import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSkill } from "../../../lib/load-check.mjs";
import { copyLib } from "../../../lib/install/shared.mjs";
import { profileFile, redactValue } from "../../../skills/local-eda/scripts/eda-profile.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "local-eda");
const SCRIPT = path.join(SKILL_DIR, "scripts", "eda-profile.mjs");

describe("local-eda skill", () => {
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
    const ver = checkSkill({ name: "local-eda", dir: "", files }, { bytes, lookup: (r) => (fs.existsSync(path.join(SKILL_DIR, r)) ? { type: "file" } : null), bundled: true });
    expect(ver.verdict).toBe("loads");
    expect(ver.refusals).toEqual([]);
  });

  test("--selftest --json exits 0", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--selftest", "--json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.ok).toBe(true);
    expect(json.passed).toBeGreaterThanOrEqual(4);
  });

  test("reservoir sampling past --max-rows eliminates prefix bias on strictly sorted 10,000-row CSV", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eda-sorted-"));
    try {
      const f = path.join(tmp, "sorted.csv");
      const lines = ["row_id,metric"];
      for (let i = 1; i <= 10000; i += 1) lines.push(i + "," + i);
      fs.writeFileSync(f, lines.join("\n") + "\n", "utf8");

      const prof = profileFile(f, { maxRows: 500, seed: 42 });
      expect(prof.total_rows).toBe(10000);
      expect(prof.sampled).toBe(true);
      expect(prof.sampling_method).toBe("reservoir");

      const col = prof.columns.find((c) => c.name === "metric");
      expect(col.numeric.min).toBe(1);
      expect(col.numeric.max).toBe(10000);
      expect(Math.abs(col.numeric.mean - 5000.5)).toBeLessThan(1e-3);
      // Prefix-biased sample of first 500 rows would yield p50 ~ 250.5; reservoir must center near 5000
      expect(col.numeric.quantiles.p50).toBeGreaterThan(4400);
      expect(col.numeric.quantiles.p50).toBeLessThan(5600);
      expect(col.numeric.quantiles.p25).toBeGreaterThan(2000);
      expect(col.numeric.quantiles.p75).toBeGreaterThan(7000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("enforces pre-allocation bounds on record bytes, columns, and total accumulator bytes (CSV + JSONL)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eda-bounds-"));
    try {
      // Record byte cap on CSV
      const bigCsv = path.join(tmp, "big.csv");
      fs.writeFileSync(bigCsv, "a,b\n1," + "z".repeat(1024) + "\n", "utf8");
      const r1 = spawnSync(process.execPath, [SCRIPT, bigCsv, "--max-record-bytes", "256", "--json"], { encoding: "utf8" });
      expect(r1.status).toBe(4);
      expect(r1.stdout).toBe("");
      expect(JSON.parse(r1.stderr).error.code).toBe("GSKILLS_EDA_RECORD_TOO_LARGE");

      // Record byte cap on JSONL
      const bigJsonl = path.join(tmp, "big.jsonl");
      fs.writeFileSync(bigJsonl, JSON.stringify({ id: 1, blob: "y".repeat(1024) }) + "\n", "utf8");
      const r2 = spawnSync(process.execPath, [SCRIPT, bigJsonl, "--max-record-bytes", "256", "--json"], { encoding: "utf8" });
      expect(r2.status).toBe(4);
      expect(JSON.parse(r2.stderr).error.code).toBe("GSKILLS_EDA_RECORD_TOO_LARGE");

      // Column cap on CSV and JSONL
      const wideCsv = path.join(tmp, "wide.csv");
      fs.writeFileSync(wideCsv, "c1,c2,c3,c4,c5,c6\n1,2,3,4,5,6\n", "utf8");
      const r3 = spawnSync(process.execPath, [SCRIPT, wideCsv, "--max-columns", "4", "--json"], { encoding: "utf8" });
      expect(r3.status).toBe(4);
      expect(JSON.parse(r3.stderr).error.code).toBe("GSKILLS_EDA_TOO_MANY_COLUMNS");

      const wideJsonl = path.join(tmp, "wide.jsonl");
      fs.writeFileSync(wideJsonl, JSON.stringify({ a: 1, b: 2 }) + "\n" + JSON.stringify({ c: 3, d: 4, e: 5 }) + "\n", "utf8");
      const r4 = spawnSync(process.execPath, [SCRIPT, wideJsonl, "--max-columns", "4", "--json"], { encoding: "utf8" });
      expect(r4.status).toBe(4);
      expect(JSON.parse(r4.stderr).error.code).toBe("GSKILLS_EDA_TOO_MANY_COLUMNS");

      // High-cardinality accumulator budget cleanly transitions to bounded KMV sketch
      const hcCsv = path.join(tmp, "highcard.csv");
      const rows = ["uid,bucket"];
      for (let i = 0; i < 2500; i += 1) rows.push("user_token_" + i + "_" + "x".repeat(20) + "," + (i % 5));
      fs.writeFileSync(hcCsv, rows.join("\n") + "\n", "utf8");
      const prof = profileFile(hcCsv, { maxDistinct: 200, maxAccumulatorBytes: 32768 });
      const uidCol = prof.columns.find((c) => c.name === "uid");
      expect(uidCol.distinct_exact).toBe(false);
      expect(uidCol.distinct_count).toBeGreaterThan(1500);
      expect(uidCol.distinct_count).toBeLessThan(3500);
      expect(prof.bounds.accumulator_bytes_used).toBeLessThanOrEqual(prof.bounds.max_accumulator_bytes + 8192);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("redacts PII by default, supports --no-redact for owner data, parses RFC-4180 CSV/TSV, and passes relocated copyLib install", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eda-pii-"));
    try {
      // Construct synthetic PII strings at runtime so committed source has zero literal PII
      const email = "jordan" + "@" + "example" + ".com";
      const phone = "555" + "-" + "014" + "-" + "7890";
      const ssn = "123" + "-" + "45" + "-" + "6789";
      const card = "4111" + "-" + "1111" + "-" + "1111" + "-" + "1111";
      const ip = "192" + "." + "0" + "." + "2" + "." + "42";

      expect(redactValue(email)).toBe("[REDACTED_EMAIL]");
      expect(redactValue(phone)).toBe("[REDACTED_PHONE]");
      expect(redactValue(ssn)).toBe("[REDACTED_SSN]");
      expect(redactValue(card)).toBe("[REDACTED_CARD]");
      expect(redactValue(ip)).toBe("[REDACTED_IP]");

      // RFC-4180 CSV with UTF-8 BOM, quoted newline, escaped quote, duplicate row, and outlier
      const csvPath = path.join(tmp, "crm.csv");
      const csvText = "\ufeff" + [
        "note,email,phone,amount",
        '"Line 1\n""Quoted"", comma",' + email + "," + phone + ",10",
        '"Line 1\n""Quoted"", comma",' + email + "," + phone + ",10",
        "normal," + email + "," + phone + ",12",
        "normal," + email + "," + phone + ",11",
        "normal," + email + "," + phone + ",13",
        "normal," + email + "," + phone + ",12",
        "normal," + email + "," + phone + ",11",
        "spike," + email + "," + phone + ",999",
      ].join("\n") + "\n";
      fs.writeFileSync(csvPath, csvText, "utf8");

      const redRes = spawnSync(process.execPath, [SCRIPT, csvPath, "--json"], { encoding: "utf8" });
      expect(redRes.status, redRes.stderr).toBe(0);
      const redJson = JSON.parse(redRes.stdout);
      expect(redJson.redacted).toBe(true);
      expect(redJson.total_rows).toBe(8);
      expect(redJson.duplicate_rows).toBe(3);
      expect(redRes.stdout).not.toContain(email);
      expect(redRes.stdout).not.toContain(phone);
      expect(redJson.pii_columns).toContain("email");
      expect(redJson.pii_columns).toContain("phone");
      expect(redJson.columns.find((c) => c.name === "amount").numeric.iqr_outlier_sample_count).toBeGreaterThanOrEqual(1);

      // --no-redact preserves owner data verbatim
      const rawRes = spawnSync(process.execPath, [SCRIPT, csvPath, "--no-redact", "--json"], { encoding: "utf8" });
      expect(rawRes.status, rawRes.stderr).toBe(0);
      const rawJson = JSON.parse(rawRes.stdout);
      expect(rawJson.redacted).toBe(false);
      expect(rawRes.stdout).toContain(email);

      // TSV check
      const tsvPath = path.join(tmp, "items.tsv");
      fs.writeFileSync(tsvPath, "sku\tqty\nA1\t5\nB2\t10\n", "utf8");
      const tsvProf = profileFile(tsvPath);
      expect(tsvProf.format).toBe("tsv");
      expect(tsvProf.total_rows).toBe(2);

      // No-clobber --out
      const outPath = path.join(tmp, "out.json");
      expect(spawnSync(process.execPath, [SCRIPT, tsvPath, "--out", outPath, "--json"], { encoding: "utf8" }).status).toBe(0);
      const clobber = spawnSync(process.execPath, [SCRIPT, tsvPath, "--out", outPath, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_EDA_DEST_EXISTS");

      // Strict copyLib relocated install
      const reloc = path.join(tmp, "reloc");
      copyLib(REPO, path.join(reloc, "lib"));
      fs.cpSync(SKILL_DIR, path.join(reloc, "skills", "local-eda"), { recursive: true });
      const relocRun = spawnSync(process.execPath, [path.join(reloc, "skills", "local-eda", "scripts", "eda-profile.mjs"), "--selftest", "--json"], {
        cwd: reloc,
        encoding: "utf8",
      });
      expect(relocRun.status, relocRun.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invokes CLI through a symlinked path and refuses overwriting symlink --out without --force", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eda-sym-"));
    try {
      const sym = path.join(tmp, "eda-cli-link.mjs");
      fs.symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const csv = path.join(tmp, "data.csv");
      fs.writeFileSync(csv, "a,b\n1,2\n");
      const outLink = path.join(tmp, "out-link.json");
      fs.symlinkSync(path.join(tmp, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, csv, "--out", outLink, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_EDA_DEST_EXISTS");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("recursively redacts nested JSONL PII, survives exhausted quantile budget, and preserves full-string distinct identity past 128 chars", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eda-reg-"));
    try {
      // 1. Nested JSONL PII redaction across sample_rows, --json stdout, and --out file
      const nestedEmail = "nested.user" + "@" + "example" + ".com";
      const nestedPhone = "555" + "-" + "019" + "-" + "4321";
      const jsonlPath = path.join(tmp, "nested.jsonl");
      fs.writeFileSync(
        jsonlPath,
        JSON.stringify({ id: 1, profile: { email: nestedEmail, contacts: [{ phone: nestedPhone }] } }) + "\n",
        "utf8",
      );
      const outPath = path.join(tmp, "nested-report.json");
      const jsonlRun = spawnSync(process.execPath, [SCRIPT, jsonlPath, "--out", outPath, "--json"], { encoding: "utf8" });
      expect(jsonlRun.status, jsonlRun.stderr).toBe(0);
      expect(jsonlRun.stdout).not.toContain(nestedEmail);
      expect(jsonlRun.stdout).not.toContain(nestedPhone);
      const savedText = fs.readFileSync(outPath, "utf8");
      expect(savedText).not.toContain(nestedEmail);
      expect(savedText).not.toContain(nestedPhone);
      const nestedParsed = JSON.parse(jsonlRun.stdout);
      expect(nestedParsed.sample_rows[0].profile.email).toBe("[REDACTED_EMAIL]");
      expect(nestedParsed.sample_rows[0].profile.contacts[0].phone).toBe("[REDACTED_PHONE]");

      // 2. Exhausted accumulator budget: 4 cols x 256B == 1024B leaves 0B for quantile reservoir (no crash)
      const tightCsv = path.join(tmp, "tight.csv");
      fs.writeFileSync(tightCsv, "a,b,c,d\n1,2,3,4\n", "utf8");
      const tightRun = spawnSync(process.execPath, [SCRIPT, tightCsv, "--max-accumulator-bytes", "1024", "--json"], { encoding: "utf8" });
      expect(tightRun.status, tightRun.stderr).toBe(0);
      const tightParsed = JSON.parse(tightRun.stdout);
      expect(tightParsed.columns[0].numeric.quantiles_sample_size).toBe(0);
      expect(tightParsed.columns[0].numeric.quantiles.p50).toBeNull();
      expect(tightParsed.columns[0].numeric.mean).toBe(1);

      // 5 cols x 256B > 1024B -> structured budget refusal exit 4
      const tooTightCsv = path.join(tmp, "too-tight.csv");
      fs.writeFileSync(tooTightCsv, "a,b,c,d,e\n1,2,3,4,5\n", "utf8");
      const overRun = spawnSync(process.execPath, [SCRIPT, tooTightCsv, "--max-accumulator-bytes", "1024", "--json"], { encoding: "utf8" });
      expect(overRun.status).toBe(4);
      expect(JSON.parse(overRun.stderr).error.code).toBe("GSKILLS_EDA_BUDGET_EXCEEDED");

      // 3. Long strings sharing the exact same 128-character prefix stay distinct in exact and sketch modes
      const prefix = "p".repeat(130);
      const longCsv = path.join(tmp, "long-prefix.csv");
      fs.writeFileSync(longCsv, "tag\n" + prefix + "_alpha\n" + prefix + "_beta\n", "utf8");
      const exactProf = profileFile(longCsv);
      const tagCol = exactProf.columns.find((c) => c.name === "tag");
      expect(tagCol.distinct_count).toBe(2);
      expect(tagCol.distinct_exact).toBe(true);
      expect(tagCol.warnings).not.toContain("constant_column");
      expect(tagCol.top_values.length).toBe(2);
      expect(tagCol.top_values[0].value.length).toBeLessThanOrEqual(128);

      const sketchProf = profileFile(longCsv, { maxDistinct: 1 });
      const sketchCol = sketchProf.columns.find((c) => c.name === "tag");
      expect(sketchCol.distinct_exact).toBe(false);
      expect(sketchCol.distinct_count).toBe(2);
      expect(sketchCol.warnings).not.toContain("constant_column");

      // 4. Numeric JSONL payment cards are redacted across sample_rows, top_values, and numeric extrema
      const cardJsonl = path.join(tmp, "cards.jsonl");
      fs.writeFileSync(cardJsonl, JSON.stringify({ id: 1, pan: 4111111111111111 }) + "\n" + JSON.stringify({ id: 2, pan: 4242424242424242 }) + "\n", "utf8");
      const cardProf = profileFile(cardJsonl);
      const cardJson = JSON.stringify(cardProf);
      expect(cardJson).not.toContain("4111111111111111");
      expect(cardJson).not.toContain("4242424242424242");
      const panCol = cardProf.columns.find((c) => c.name === "pan");
      expect(panCol.pii_flags).toContain("payment_card");
      expect(panCol.numeric.redacted).toBe(true);
      expect(panCol.numeric.min).toBeNull();
      expect(panCol.numeric.max).toBeNull();

      // 5. Preview reservoir charges --max-accumulator-bytes and cannot exceed budget
      const bigPrevCsv = path.join(tmp, "big-preview.csv");
      const bigRows = ["payload"];
      for (let i = 0; i < 60; i += 1) bigRows.push("v" + i + "_" + "x".repeat(200));
      fs.writeFileSync(bigPrevCsv, bigRows.join("\n") + "\n", "utf8");
      const prevProf = profileFile(bigPrevCsv, { maxAccumulatorBytes: 1024, sampleRows: 60 });
      const previewBytes = Buffer.byteLength(JSON.stringify(prevProf.sample_rows), "utf8");
      expect(previewBytes).toBeLessThanOrEqual(1024);

      // 6. Duplicate CSV header a,a,a_2 preserves all 3 physical columns with 0 malformed rows
      const dupHdrCsv = path.join(tmp, "dup-hdr.csv");
      fs.writeFileSync(dupHdrCsv, "a,a,a_2\n1,2,3\n4,5,6\n", "utf8");
      const dupProf = profileFile(dupHdrCsv);
      expect(dupProf.column_count).toBe(3);
      expect(dupProf.malformed_rows).toBe(0);
      expect(dupProf.columns.map((c) => c.name)).toEqual(["a", "a_3", "a_2"]);

      // 7. Numeric ssn and phone columns are fully redacted across numeric stats, top_values, and sample_rows
      const numPiiCsv = path.join(tmp, "numeric-pii.csv");
      const rawSsn1 = "1234" + "56789";
      const rawSsn2 = "9876" + "54321";
      const rawPhone1 = "4155" + "550101";
      const rawPhone2 = "4155" + "550199";
      fs.writeFileSync(
        numPiiCsv,
        ["id,ssn,phone,amount", "1," + rawSsn1 + "," + rawPhone1 + ",50", "2," + rawSsn2 + "," + rawPhone2 + ",75"].join("\n") + "\n",
        "utf8",
      );
      const numPiiProf = profileFile(numPiiCsv);
      const numPiiJson = JSON.stringify(numPiiProf);
      expect(numPiiJson).not.toContain(rawSsn1);
      expect(numPiiJson).not.toContain(rawSsn2);
      expect(numPiiJson).not.toContain(rawPhone1);
      expect(numPiiJson).not.toContain(rawPhone2);
      const ssnCol = numPiiProf.columns.find((c) => c.name === "ssn");
      const phoneCol = numPiiProf.columns.find((c) => c.name === "phone");
      expect(ssnCol.numeric.redacted).toBe(true);
      expect(ssnCol.numeric.min).toBeNull();
      expect(ssnCol.numeric.max).toBeNull();
      expect(phoneCol.numeric.redacted).toBe(true);
      expect(phoneCol.numeric.min).toBeNull();
      expect(phoneCol.numeric.max).toBeNull();
      expect(numPiiProf.sample_rows[0].ssn).toBe("[REDACTED_SSN]");
      expect(numPiiProf.sample_rows[0].phone).toBe("[REDACTED_PHONE]");
      expect(numPiiProf.columns.find((c) => c.name === "amount").numeric.min).toBe(50);

      // 8. Bare 19-digit JSONL integer > 2^53 is Luhn-checked on raw digits before float rounding
      const card19 = "4111111111111111110"; // 19-digit Luhn-valid (> MAX_SAFE_INTEGER; Number() rounds to non-Luhn 4111111111111111000)
      const nonLuhn19 = "9223372036854775807"; // non-Luhn 64-bit integer (> MAX_SAFE_INTEGER)
      const bigCardJsonl = path.join(tmp, "big-int-jsonl.jsonl");
      fs.writeFileSync(
        bigCardJsonl,
        '{"ref_num":' + card19 + ',"snowflake_id":' + nonLuhn19 + "}\n",
        "utf8",
      );
      const bigCardProf = profileFile(bigCardJsonl);
      const bigCardOut = JSON.stringify(bigCardProf);
      expect(bigCardOut).not.toContain(card19);
      const refCol = bigCardProf.columns.find((c) => c.name === "ref_num");
      expect(refCol.pii_flags).toContain("payment_card");
      expect(refCol.numeric.redacted).toBe(true);
      expect(refCol.numeric.min).toBeNull();
      expect(bigCardProf.sample_rows[0].ref_num).toBe("[REDACTED_CARD]");
      const idCol = bigCardProf.columns.find((c) => c.name === "snowflake_id");
      expect(idCol.pii_flags).toEqual([]);
      expect(bigCardProf.sample_rows[0].snowflake_id).toBe(nonLuhn19);

      // 9. Quoted empty single-column CSV record is counted toward missingness (including at EOF)
      const emptyQuotedCsv = path.join(tmp, "quoted-empty.csv");
      fs.writeFileSync(emptyQuotedCsv, 'value\n""\n7\n', "utf8");
      const eqProf = profileFile(emptyQuotedCsv);
      expect(eqProf.total_rows).toBe(2);
      expect(eqProf.columns[0].null_count).toBe(1);
      const emptyEofCsv = path.join(tmp, "quoted-empty-eof.csv");
      fs.writeFileSync(emptyEofCsv, 'value\n7\n""', "utf8");
      const eqEofProf = profileFile(emptyEofCsv);
      expect(eqEofProf.total_rows).toBe(2);
      expect(eqEofProf.columns[0].null_count).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
