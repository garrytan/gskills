import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkSkill } from "../../../lib/load-check.mjs";
import { readZip, writeZip } from "../../../lib/ooxml-zip.mjs";
import { EXIT_CODES } from "../../../lib/skill-cli.mjs";
import { loadSkillDir } from "../../../lib/skill-threat-rules.mjs";
import { main as auditMain } from "../../../skills/spreadsheet-author/scripts/audit-xls.mjs";
import {
  CALC_ENGINE,
  auditWorkbookBuffer,
  buildWorkbookBuffer,
  evaluateWorkbook,
  inspectWorkbookBuffer,
  main as toolMain,
  parseWorkbookBuffer,
  recalcWithHostConverter,
} from "../../../skills/spreadsheet-author/scripts/xlsx-tool.mjs";

const REPO = resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = join(REPO, "skills", "spreadsheet-author");

async function runCliCapture(fn, argv) {
  let out = "";
  let err = "";
  const code = await fn(argv, {
    stdout: { write: (s) => { out += String(s); } },
    stderr: { write: (s) => { err += String(s); } },
  });
  return { code, stdout: out, stderr: err };
}

describe("skills/spreadsheet-author", () => {
  let root;
  beforeAll(() => {
    root = join(tmpdir(), "gskills-spreadsheet-author-test-" + process.pid + "-" + Date.now());
    mkdirSync(root, { recursive: true });
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("shipped skill passes checkSkill, stays <= 80 lines, and has no nested SKILL.md", () => {
    const md = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
    expect(md.trimEnd().split("\n").length).toBeLessThanOrEqual(80);
    const loaded = loadSkillDir(SKILL_DIR, { name: "spreadsheet-author" });
    const lc = checkSkill(loaded.skill, { bytes: loaded.bytes, lookup: loaded.lookup });
    expect(lc.verdict).toBe("loads");
    expect(lc.refusals).toEqual([]);
    expect(loaded.skill.files.filter((f) => /(?:^|\/)SKILL\.md$/i.test(f.path)).map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  test("--selftest passes for both xlsx-tool.mjs and audit-xls.mjs", () => {
    for (const rel of ["skills/spreadsheet-author/scripts/xlsx-tool.mjs", "skills/spreadsheet-author/scripts/audit-xls.mjs"]) {
      const r = spawnSync(process.execPath, [rel, "--selftest", "--json"], { cwd: REPO, encoding: "utf8" });
      expect(r.status).toBe(EXIT_CODES.OK);
      expect(r.stderr).toBe("");
      const data = JSON.parse(r.stdout);
      expect(data.ok).toBe(true);
      expect(data.passed).toBeGreaterThanOrEqual(4);
    }
  });

  test("builds examples/hello-model.json, evaluates formulas accurately, sets fullCalcOnLoad, and enforces no-clobber", async () => {
    const specPath = join(SKILL_DIR, "examples", "hello-model.json");
    const outPath = join(root, "hello.xlsx");
    const tieoutPath = join(root, "hello-tieouts.json");

    const buildRes = await runCliCapture(toolMain, ["build", specPath, outPath, "--json"]);
    expect(buildRes.code).toBe(EXIT_CODES.OK);
    expect(buildRes.stderr).toBe("");
    const built = JSON.parse(buildRes.stdout);
    expect(built.calc_engine).toBe(CALC_ENGINE);
    expect(built.full_calc_on_load).toBe(true);
    expect(built.formulas_total).toBe(12);
    expect(built.formulas_evaluated).toBe(12);
    expect(built.formulas_unverified).toEqual([]);

    // No-clobber check without --force
    const clobber = await runCliCapture(toolMain, ["build", specPath, outPath, "--json"]);
    expect(clobber.code).toBe(EXIT_CODES.USAGE);
    expect(clobber.stdout).toBe("");
    expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_XLSX_DEST_EXISTS");

    // Inspect values: Y1=120000, Y2=150000, Y3=187500 -> 3Y Rev = 457500, 3Y GP = 329400
    const insp = inspectWorkbookBuffer(readFileSync(outPath), { includeCells: true });
    expect(insp.sheets[1].cells.E2.value).toBeCloseTo(457500, 6);
    expect(insp.sheets[1].cells.E4.value).toBeCloseTo(329400, 6);

    writeFileSync(tieoutPath, JSON.stringify([
      { id: "rev-3y", cell: "Forecast!E2", expected: 457500 },
      { id: "gp-3y", cell: "Forecast!E4", expected: 329400 },
    ]));

    const auditOff = await runCliCapture(auditMain, [outPath, "--tieouts", tieoutPath, "--recalc", "off", "--json"]);
    expect(auditOff.code).toBe(EXIT_CODES.OK);
    const auditData = JSON.parse(auditOff.stdout);
    expect(auditData.structure_status).toBe("pass");
    expect(auditData.recalc_status).toBe("self_evaluated");
    expect(auditData.tieout_status).toBe("pass");
    expect(auditData.findings).toEqual([]);
  });

  test("conformance tests for in-process formula subset (SUM/AVERAGE/MIN/MAX/COUNT/IF/SUMIF/VLOOKUP/INDEX/MATCH/NPV/PMT)", () => {
    const spec = {
      sheets: [
        {
          name: "Data",
          rows: [
            ["Key", "Cat", "Amt"],
            ["A", "Core", 100],
            ["B", "Add", 200],
            ["C", "Core", 300],
          ],
        },
        {
          name: "Checks",
          cells: {
            A1: { formula: "=SUM(Data!C2:C4)" },
            A2: { formula: "=AVERAGE(Data!C2:C4)" },
            A3: { formula: "=MIN(Data!C2:C4)" },
            A4: { formula: "=MAX(Data!C2:C4)" },
            A5: { formula: "=COUNT(Data!C2:C4)" },
            A6: { formula: '=IF(A1>500, "High", "Low")' },
            A7: { formula: '=SUMIF(Data!B2:B4, "Core", Data!C2:C4)' },
            A8: { formula: '=COUNTIF(Data!C2:C4, ">=200")' },
            A9: { formula: '=VLOOKUP("B", Data!A2:C4, 3, FALSE)' },
            A10: { formula: '=INDEX(Data!C2:C4, MATCH("C", Data!A2:A4, 0))' },
            A11: { formula: "=ROUND(NPV(0.1, 110, 121), 2)" },
            A12: { formula: "=ROUND(PMT(0.05, 10, -1000), 2)" },
            A13: { formula: "=IFERROR(10/0, -1)" },
          },
        },
      ],
    };
    const built = buildWorkbookBuffer(spec);
    const insp = inspectWorkbookBuffer(built.buffer, { includeCells: true });
    const c = insp.sheets[1].cells;
    expect(c.A1.value).toBe(600);
    expect(c.A2.value).toBe(200);
    expect(c.A3.value).toBe(100);
    expect(c.A4.value).toBe(300);
    expect(c.A5.value).toBe(3);
    expect(c.A6.value).toBe("High");
    expect(c.A7.value).toBe(400);
    expect(c.A8.value).toBe(2);
    expect(c.A9.value).toBe(200);
    expect(c.A10.value).toBe(300);
    expect(c.A11.value).toBe(200);
    expect(c.A12.value).toBeCloseTo(129.5, 2);
    expect(c.A13.value).toBe(-1);
  });

  test("stale cached totals are caught and NEVER pass tie-outs", async () => {
    const built = buildWorkbookBuffer({
      sheets: [{ name: "S", rows: [["A", "B", "Sum"], [10, 20, "=A2+B2"]] }],
    });
    // Tamper with cached <v>30</v> -> <v>999</v> in sheet1.xml
    const arch = readZip(built.buffer);
    const tamperedEntries = new Map(arch.entries);
    const sheetXml = tamperedEntries.get("xl/worksheets/sheet1.xml").toString("utf8").replace("<v>30</v>", "<v>999</v>");
    tamperedEntries.set("xl/worksheets/sheet1.xml", Buffer.from(sheetXml, "utf8"));
    const tamperedBuf = writeZip(tamperedEntries);

    const audited = await auditWorkbookBuffer(tamperedBuf, {
      recalc: "off",
      tieouts: [{ id: "stale-attempt", cell: "S!C2", expected: 999 }],
    });
    expect(audited.structure_status).toBe("fail");
    expect(audited.tieout_status).toBe("fail");
    expect(audited.exit_code).toBe(EXIT_CODES.FINDINGS);
    expect(audited.findings.some((f) => f.rule_id === "xlsx/stale-cache" && f.cell === "C2")).toBe(true);
  });

  test("transitive unverified dependency refuses tie-outs with exit 4 GSKILLS_XLSX_TIEOUT_UNVERIFIED and --allow-uncached downgrades to exit 3 (never pass)", async () => {
    // C2 = SUM(B2:B2) is supported, but transitively depends on B2 = XIRR(...) which is unsupported!
    const built = buildWorkbookBuffer({
      sheets: [
        {
          name: "Model",
          rows: [
            ["A", "Unsupported", "Downstream"],
            [100, "=XIRR(A2:A2,A2:A2)", "=B2+10"],
          ],
        },
      ],
    });
    const strictRes = await auditWorkbookBuffer(built.buffer, {
      recalc: "off",
      tieouts: [{ id: "downstream", cell: "Model!C2", expected: 10 }],
    });
    expect(strictRes.recalc_status).toBe("unverified");
    expect(strictRes.tieout_status).toBe("unverified");
    expect(strictRes.code).toBe("GSKILLS_XLSX_TIEOUT_UNVERIFIED");
    expect(strictRes.exit_code).toBe(EXIT_CODES.UNAVAILABLE);
    expect(strictRes.ok).toBe(false);

    const softRes = await auditWorkbookBuffer(built.buffer, {
      recalc: "off",
      allowUncached: true,
      tieouts: [{ id: "downstream", cell: "Model!C2", expected: 10 }],
    });
    expect(softRes.tieout_status).toBe("unverified");
    expect(softRes.exit_code).toBe(EXIT_CODES.WARNINGS);
    expect(softRes.ok).toBe(true);
  });

  test("refuses macros, external links, forbidden formulas, broken refs, circular refs, and missing host converter on --recalc=required", async () => {
    // 1. Build rejects forbidden WEBSERVICE / external workbook formulas
    expect(() => buildWorkbookBuffer({
      sheets: [{ name: "S", rows: [["=WEBSERVICE(\"https://example.invalid\")"]] }],
    })).toThrow(/refused/i);

    // 2. Audit refuses macro-enabled workbook (vbaProject.bin) before any host converter runs
    const clean = buildWorkbookBuffer({ sheets: [{ name: "S", rows: [["Val"], [1]] }] });
    const arch = readZip(clean.buffer);
    const macroEntries = new Map(arch.entries);
    macroEntries.set("xl/vbaProject.bin", Buffer.from("VBA", "utf8"));
    const macroBuf = writeZip(macroEntries);
    await expect(auditWorkbookBuffer(macroBuf, { recalc: "required" })).rejects.toMatchObject({
      code: "GSKILLS_XLSX_MACROS_REFUSED",
      exitCode: EXIT_CODES.FINDINGS,
    });

    // 3. Audit refuses external links (xl/externalLinks/externalLink1.xml) before any host converter runs
    const extEntries = new Map(arch.entries);
    extEntries.set("xl/externalLinks/externalLink1.xml", Buffer.from("<externalLink/>", "utf8"));
    const extBuf = writeZip(extEntries);
    await expect(auditWorkbookBuffer(extBuf, { recalc: "required" })).rejects.toMatchObject({
      code: "GSKILLS_XLSX_EXTERNAL_LINKS_REFUSED",
      exitCode: EXIT_CODES.FINDINGS,
    });

    // 4. --recalc=required exits 4 GSKILLS_XLSX_RECALC_UNAVAILABLE when host binary is absent
    await expect(auditWorkbookBuffer(clean.buffer, { recalc: "required", binaryOverride: false })).rejects.toMatchObject({
      code: "GSKILLS_XLSX_RECALC_UNAVAILABLE",
      exitCode: EXIT_CODES.UNAVAILABLE,
    });

    // 5. Broken sheet reference & circular ref detected
    const broken = buildWorkbookBuffer({
      sheets: [{ name: "S", rows: [["=MissingSheet!A1", "=C1+1", "=B1+1"]] }],
    });
    const brokenRes = await auditWorkbookBuffer(broken.buffer, { recalc: "off" });
    expect(brokenRes.findings.some((f) => f.rule_id === "xlsx/broken-ref")).toBe(true);
    expect(brokenRes.findings.some((f) => f.rule_id === "xlsx/circular-ref")).toBe(true);
    expect(brokenRes.exit_code).toBe(EXIT_CODES.FINDINGS);
  });

  test("schema errors report exact JSON pointers and exit 2 on stderr with empty stdout", async () => {
    const badSpec = join(root, "bad-spec.json");
    writeFileSync(badSpec, JSON.stringify({ sheets: [{ name: "Bad/Name", cells: { NOT_A_CELL: 1 } }] }));
    const r = await runCliCapture(toolMain, ["build", badSpec, join(root, "never.xlsx"), "--json"]);
    expect(r.code).toBe(EXIT_CODES.USAGE);
    expect(r.stdout).toBe("");
    const err = JSON.parse(r.stderr).error;
    expect(err.code).toBe("GSKILLS_XLSX_SCHEMA_INVALID");
    expect(err.context.pointer).toBe("/sheets/0/name");
    expect(err.context.issues.some((i) => i.pointer === "/sheets/0/name")).toBe(true);
  });

  test("host office converter recalculates unsupported formulas cleanly with isolated profile when soffice is present", async () => {
    const probe = spawnSync("which", ["soffice"], { encoding: "utf8" });
    if (probe.status !== 0) return;

    const built = buildWorkbookBuffer({
      sheets: [
        {
          name: "Stats",
          rows: [
            ["A", "B", "C", "MedianVal"],
            [1, 2, 10, "=MEDIAN(A2:C2)"],
          ],
        },
      ],
    });
    // Without host recalc, MEDIAN is unverified -> tie-out MUST NOT pass (exit 4)
    const offRes = await auditWorkbookBuffer(built.buffer, {
      recalc: "off",
      tieouts: [{ id: "med", cell: "Stats!D2", expected: 2 }],
    });
    expect(offRes.recalc_status).toBe("unverified");
    expect(offRes.tieout_status).toBe("unverified");
    expect(offRes.code).toBe("GSKILLS_XLSX_TIEOUT_UNVERIFIED");
    expect(offRes.exit_code).toBe(EXIT_CODES.UNAVAILABLE);

    // With isolated host recalc (--recalc=required), LibreOffice evaluates MEDIAN(1,2,10)=2 -> tie-out passes!
    const hostRes = await auditWorkbookBuffer(built.buffer, {
      recalc: "required",
      tieouts: [{ id: "med", cell: "Stats!D2", expected: 2 }],
    });
    expect(hostRes.recalc_status).toBe("host_recalculated");
    expect(hostRes.host_recalc.isolated_profile).toBe(true);
    expect(hostRes.host_recalc.macros_disabled).toBe(true);
    expect(hostRes.host_recalc.external_links_disabled).toBe(true);
    expect(hostRes.tieout_status).toBe("pass");
    expect(hostRes.tieouts[0].actual).toBeCloseTo(2, 6);
  });

  test("missing tie-out cells fail and stale boolean/string/type caches are flagged while empty-string formulas audit clean", async () => {
    const built = buildWorkbookBuffer({
      sheets: [
        {
          name: "Checks",
          rows: [
            ["Kind", "Val"],
            ["Num", "=10+5"],
            ["Bool", "=1=1"],
            ["Text", '="PASS"'],
            ["Empty", '=""'],
          ],
        },
      ],
    });

    // Clean workbook including ="" formula audits clean with 0 findings
    const clean = await auditWorkbookBuffer(built.buffer, { recalc: "off" });
    expect(clean.ok).toBe(true);
    expect(clean.findings).toEqual([]);

    // Tie-out targeting an absent cell MUST fail (never silently pass as 0)
    const missingTieout = await auditWorkbookBuffer(built.buffer, {
      recalc: "off",
      tieouts: [{ id: "typo", cell: "Checks!Z99", expected: 0 }],
    });
    expect(missingTieout.ok).toBe(false);
    expect(missingTieout.exit_code).toBe(EXIT_CODES.FINDINGS);
    expect(missingTieout.tieout_status).toBe("fail");
    expect(missingTieout.tieouts[0].status).toBe("fail");
    expect(missingTieout.tieouts[0].reason).toBe("missing_cell");

    // Tamper cached values for boolean (1->0), string (PASS->FAIL), and type mismatch (15->"15")
    const arch = readZip(built.buffer);
    const entries = new Map(arch.entries);
    let sheetXml = entries.get("xl/worksheets/sheet1.xml").toString("utf8");
    sheetXml = sheetXml
      .replace('<c r="B2"><f>10+5</f><v>15</v></c>', '<c r="B2" t="str"><f>10+5</f><v>15</v></c>')
      .replace('<c r="B3" t="b"><f>1=1</f><v>1</v></c>', '<c r="B3" t="b"><f>1=1</f><v>0</v></c>')
      .replace('<v>PASS</v>', '<v>FAIL</v>');
    entries.set("xl/worksheets/sheet1.xml", Buffer.from(sheetXml, "utf8"));
    const tampered = writeZip(entries);

    const audited = await auditWorkbookBuffer(tampered, { recalc: "off" });
    expect(audited.ok).toBe(false);
    const staleCells = audited.findings.filter((f) => f.rule_id === "xlsx/stale-cache").map((f) => f.cell).sort();
    expect(staleCells).toEqual(["B2", "B3", "B4"]);
  });

  test("Excel formula semantics: negative ROUND, single-cell ref coercion, wildcards, case-insensitive sheets, and empty-string ISBLANK/COUNTA", async () => {
    const built = buildWorkbookBuffer({
      sheets: [
        {
          name: "Sales",
          rows: [
            ["Label", "Amount"],
            ["Sales - Q1", 100],
            ["Sales - Q2", 200],
            ["Ops - Q1", 50],
            ["100*", 40],
            ["a~b", 10],
          ],
        },
        {
          name: "Calc",
          cells: {
            A1: "10",
            A2: true,
            A3: 5,
            B1: "=ROUND(-2.5, 0)",
            B2: "=ROUND(-1.5, 0)",
            B3: "=ROUND(2.5, 0)",
            B4: "=ROUND(-1.005, 2)",
            B5: "=ROUND(1.005, 2)",
            B6: "=ROUND(-1250, -2)",
            B7: "=ROUNDUP(-2.1, 0)",
            B8: "=ROUNDDOWN(-2.9, 0)",
            B9: "=ROUND(1000000000000000, 0)",
            B10: "=ROUND(10000000000000, 2)",
            B11: "=ROUNDUP(0.0000000000000001, 0)",
            B12: "=ROUNDUP(10000000000000.005, 2)",
            B13: "=ROUNDDOWN(9999999999999.999, 2)",
            B14: "=ROUND(1, -999999999)",
            G1: 0.1,
            G2: 0.2,
            G3: '="Total: "&(G1+G2)',
            G4: "a".repeat(2000),
            G5: '=COUNTIF(G4:G4, "a*a*a*a*a*a*a*a*a*a*a*a*a*a*b")',
            C1: "=SUM(A1)",
            C2: "=SUM(A2)",
            C3: "=SUM(A1, A3)",
            C4: "=COUNT(A1)",
            C5: "=COUNT(A2)",
            C6: '=SUM("10", 5)',
            C7: "=SUM(TRUE, 5)",
            C8: "=AND(A2, A1)",
            D1: '=COUNTIF(Sales!A2:A6, "sales*")',
            D2: '=SUMIF(Sales!A2:A6, "sales*", Sales!B2:B6)',
            D3: '=COUNTIF(Sales!A2:A6, "Sales - Q?")',
            D4: '=SUMIF(Sales!A2:A6, "100~*", Sales!B2:B6)',
            D5: '=SUMIF(Sales!A2:A6, "a~~b", Sales!B2:B6)',
            D6: '=COUNTIF(Sales!A2:A6, "<>sales*")',
            D7: '=COUNTIF(Sales!B2:B6, "*")',
            E1: "=sAlEs!B2",
            E2: "=SUM(SALES!B2:B3)",
            F2: '=""',
            F3: "=F1",
            F4: "=ISBLANK(F1)",
            F5: "=ISBLANK(F2)",
            F6: "=ISBLANK(F3)",
            F7: "=COUNTA(F1:F3)",
            F8: "=COUNTA(F2:F2)",
          },
        },
      ],
    });

    const inspected = inspectWorkbookBuffer(built.buffer, { includeCells: true });
    const c = inspected.sheets.find((s) => s.name === "Calc").cells;
    expect(c.B1.value).toBe(-3);
    expect(c.B2.value).toBe(-2);
    expect(c.B3.value).toBe(3);
    expect(c.B4.value).toBe(-1.01);
    expect(c.B5.value).toBe(1.01);
    expect(c.B6.value).toBe(-1300);
    expect(c.B7.value).toBe(-3);
    expect(c.B8.value).toBe(-2);
    expect(c.B9.value).toBe(1000000000000000);
    expect(c.B10.value).toBe(10000000000000);
    expect(c.B11.value).toBe(1);
    expect(c.B12.value).toBe(10000000000000.01);
    expect(c.B13.value).toBe(9999999999999.99);
    expect(c.B14.value).toBe(0);
    expect(c.G3.value).toBe("Total: 0.3");
    expect(c.G5.value).toBe(0);

    expect(c.C1.value).toBe(0);
    expect(c.C2.value).toBe(0);
    expect(c.C3.value).toBe(5);
    expect(c.C4.value).toBe(0);
    expect(c.C5.value).toBe(0);
    expect(c.C6.value).toBe(15);
    expect(c.C7.value).toBe(6);
    expect(c.C8.value).toBe(true);

    expect(c.D1.value).toBe(2);
    expect(c.D2.value).toBe(300);
    expect(c.D3.value).toBe(2);
    expect(c.D4.value).toBe(40);
    expect(c.D5.value).toBe(10);
    expect(c.D6.value).toBe(3);
    expect(c.D7.value).toBe(0);

    expect(c.E1.value).toBe(100);
    expect(c.E2.value).toBe(300);

    expect(c.F4.value).toBe(true);
    expect(c.F5.value).toBe(false);
    expect(c.F6.value).toBe(false);
    expect(c.F7.value).toBe(2);
    expect(c.F8.value).toBe(1);

    const audited = await auditWorkbookBuffer(built.buffer, {
      recalc: "off",
      tieouts: [
        { id: "ci-sheet", cell: "sales!B2", expected: 100 },
        { id: "ci-sum", cell: "calc!E2", expected: 300 },
      ],
    });
    expect(audited.ok).toBe(true);
    expect(audited.findings).toEqual([]);
    expect(audited.tieout_status).toBe("pass");
  });

  test("formula semantics: formatExcelNumber >=1e15, SUMIF expansion, single-cell COUNTIF/SUMIF, wildcard VLOOKUP/MATCH, 1D horizontal INDEX", async () => {
    const built = buildWorkbookBuffer({
      sheets: [
        {
          name: "Calc",
          cells: {
            A1: "alpha-1",
            A2: "beta-2",
            A3: "alpha-3",
            B1: 10,
            B2: 20,
            B3: 30,
            C1: 100,
            C2: 200,
            C3: 300,
            D1: '=SUMIF(A1:A3,"alpha*",B1)',
            D2: '=COUNTIF(A1,"alpha*")',
            D3: '=SUMIF(A1,"alpha*",B1)',
            D4: '=VLOOKUP("beta*",A1:C3,3,FALSE)',
            D5: '=MATCH("*3",A1:A3,0)',
            D6: "=INDEX(A1:C1,3)",
            D7: "=INDEX(A1:C1,1,2)",
            E1: 4123456789012345,
            E2: '=E1&""',
          },
        },
      ],
    });
    const ev = evaluateWorkbook(parseWorkbookBuffer(built.buffer));
    const v = (r) => ev.evalResults.get("calc!" + r)?.value;
    expect(v("D1")).toBe(40);
    expect(v("D2")).toBe(1);
    expect(v("D3")).toBe(10);
    expect(v("D4")).toBe(200);
    expect(v("D5")).toBe(3);
    expect(v("D6")).toBe(100);
    expect(v("D7")).toBe(10);
    expect(v("E2")).toBe("4.12345678901235E+15");

    const edgeBuilt = buildWorkbookBuffer({
      sheets: [
        {
          name: "Edge",
          cells: {
            A1: 1,
            A2: 2,
            C1: '=IFERROR(VLOOKUP(1,A1:B2,2,TRUE),99)',
            C2: "=IF(0=0.0000000000001,10,20)",
            C3: "#N/A",
            C4: "=ISERROR(C3)",
            C5: "=IF(0.1+0.2=0.3,1,0)",
            D1: 1e-13,
            D2: "=COUNTIF(D1,0)",
            D3: '=COUNTIF(D1,"0")',
            D4: '=COUNTIF(D1,"=0")',
            D5: '=COUNTIF(D1,"<>0")',
          },
        },
      ],
    });
    const edgeEv = evaluateWorkbook(parseWorkbookBuffer(edgeBuilt.buffer));
    const ev2 = (r) => edgeEv.evalResults.get("edge!" + r)?.value;
    expect(ev2("C1")).toBe(0);
    expect(ev2("C2")).toBe(20);
    expect(ev2("C4")).toBe(false);
    expect(ev2("C5")).toBe(1);
    expect(ev2("D2")).toBe(0);
    expect(ev2("D3")).toBe(0);
    expect(ev2("D4")).toBe(0);
    expect(ev2("D5")).toBe(1);

    // Repeated range aggregates still respect cumulative MAX_RANGE_CELL_VISITS (2,000,000)
    const bigCells = {};
    for (let r = 1; r <= 100; r++) bigCells["A" + r] = r;
    for (let i = 1; i <= 250; i++) bigCells["B" + i] = "=SUM(A1:A10000)";
    const bigEv = evaluateWorkbook(parseWorkbookBuffer(buildWorkbookBuffer({ sheets: [{ name: "Big", cells: bigCells }] }).buffer));
    const budgetHit = [...bigEv.evalResults.values()].some((r) => !r.evaluated && r.reason === "eval_range_budget_exceeded");
    expect(budgetHit).toBe(true);

    // Additional Excel semantics: ""!=0, 1E308*10 overflow -> #NUM!, 2D MATCH -> #N/A, NBSP TRIM, 3-arg COUNTIF, CONCAT range, 4000-row chain
    const semBuilt = buildWorkbookBuffer({
      sheets: [
        {
          name: "Sem",
          cells: {
            A1: 1,
            B1: 3,
            A2: 2,
            B2: 4,
            C1: '=IF(""=0,100,200)',
            C2: "=IFERROR(1E308*10,77)",
            C3: "=IFERROR(MATCH(2,A1:B2,0),99)",
            C4: '=LEN(TRIM("a\u00a0\u00a0b"))',
            C5: "=IFERROR(COUNTIF(A1:A2,1,6),77)",
            C6: "=CONCAT(A1:B1)",
          },
        },
      ],
    });
    const semEv = evaluateWorkbook(parseWorkbookBuffer(semBuilt.buffer));
    const sv = (r) => semEv.evalResults.get("sem!" + r)?.value;
    expect(sv("C1")).toBe(200);
    expect(sv("C2")).toBe(77);
    expect(sv("C3")).toBe(99);
    expect(sv("C4")).toBe(4);
    expect(sv("C5")).toBe(77);
    expect(sv("C6")).toBe("13");

    // 4000-row forward chain must not throw RangeError
    const chainCells = { A4001: 1 };
    for (let i = 1; i <= 4000; i++) chainCells["A" + i] = "=A" + (i + 1) + "+1";
    expect(() => buildWorkbookBuffer({ sheets: [{ name: "Chain", cells: chainCells }] })).not.toThrow();

    // UTF-16LE BOM workbook XML decodes cleanly, 0-sheet workbook fails audit, printerSettings.bin is allowed, definedName WEBSERVICE is refused
    const baseWb = buildWorkbookBuffer({ sheets: [{ name: "Data", cells: { A1: 4, B1: "=A1*3" } }] });
    const baseZip = readZip(baseWb.buffer);

    const utf16Entries = [...baseZip.entries].map(([name, data]) => {
      if (name === "xl/workbook.xml") {
        const bom = Buffer.from([0xff, 0xfe]);
        return { name, data: Buffer.concat([bom, Buffer.from(data.toString("utf8"), "utf16le")]) };
      }
      return { name, data };
    });
    const utf16Audit = await auditWorkbookBuffer(writeZip(utf16Entries), { recalc: "off", tieouts: [{ id: "u16", cell: "Data!B1", expected: 12 }] });
    expect(utf16Audit.ok).toBe(true);
    expect(utf16Audit.tieout_status).toBe("pass");

    const zeroSheetEntries = [...baseZip.entries].map(([name, data]) => {
      if (name === "xl/workbook.xml") {
        return { name, data: Buffer.from(data.toString("utf8").replace(/<sheets>[\s\S]*?<\/sheets>/, "<sheets/>"), "utf8") };
      }
      return { name, data };
    });
    const zeroAudit = await auditWorkbookBuffer(writeZip(zeroSheetEntries), { recalc: "off" });
    expect(zeroAudit.ok).toBe(false);
    expect(zeroAudit.findings.some((f) => f.rule_id === "xlsx/no-sheets")).toBe(true);

    const printerEntries = [...baseZip.entries].map(([name, data]) => ({ name, data }));
    printerEntries.push({ name: "xl/printerSettings/printerSettings1.bin", data: Buffer.from([1, 2, 3, 4]) });
    const printerAudit = await auditWorkbookBuffer(writeZip(printerEntries), { recalc: "off" });
    expect(printerAudit.ok).toBe(true);

    const dnEntries = [...baseZip.entries].map(([name, data]) => {
      if (name === "xl/workbook.xml") {
        return {
          name,
          data: Buffer.from(
            data.toString("utf8").replace("</sheets>", '</sheets><definedNames><definedName name="ws">WEBSERVICE("http://127.0.0.1:9/")</definedName></definedNames>'),
            "utf8",
          ),
        };
      }
      return { name, data };
    });
    let dnErr = null;
    try { await auditWorkbookBuffer(writeZip(dnEntries), { recalc: "off" }); } catch (e) { dnErr = e; }
    expect(dnErr?.code).toBe("GSKILLS_XLSX_EXTERNAL_LINKS_REFUSED");

    // Embedded DDE is refused in build and audit, while quoted pipe literal is allowed
    for (const badDde of ["=1+cmd|' /C calc'!A0", "=SUM(cmd|'/C calc'!A0)", "=+cmd|'x'!A0", `='a"'!A1&cmd|'/C calc'!A0&"x"`]) {
      let bErr = null;
      try { buildWorkbookBuffer({ sheets: [{ name: "Bad", cells: { A1: badDde } }] }); } catch (e) { bErr = e; }
      expect(bErr?.code, badDde).toBe("GSKILLS_XLSX_FORBIDDEN_FORMULA");
    }
    for (const badXmlF of ["1+cmd|' /C calc'!A0", "'a&quot;'!A1&amp;cmd|'/C calc'!A0&amp;&quot;x&quot;"]) {
      const ddeAuditEntries = [...baseZip.entries].map(([name, data]) => {
        if (name === "xl/worksheets/sheet1.xml") {
          return { name, data: Buffer.from(data.toString("utf8").replace("<f>A1*3</f>", "<f>" + badXmlF + "</f>"), "utf8") };
        }
        return { name, data };
      });
      let ddeAuditErr = null;
      try { await auditWorkbookBuffer(writeZip(ddeAuditEntries), { recalc: "off" }); } catch (e) { ddeAuditErr = e; }
      expect(ddeAuditErr?.code, badXmlF).toBe("GSKILLS_XLSX_EXTERNAL_LINKS_REFUSED");
    }

    const pipeOk = buildWorkbookBuffer({ sheets: [{ name: "Pipe", cells: { A1: '="a|b"', A2: "=SUM(1E308,1E308)", A3: "=IFERROR(SUM(1E308,1E308),99)", B1: 5, B2: 6, C1: "=SUM(INDEX(B1:B2,0))" } }] });
    const pipeEv = evaluateWorkbook(parseWorkbookBuffer(pipeOk.buffer));
    expect(pipeEv.evalResults.get("pipe!A1")?.value).toBe("a|b");
    expect(pipeEv.evalResults.get("pipe!A2")?.value?.code).toBe("#NUM!");
    expect(pipeEv.evalResults.get("pipe!A3")?.value).toBe(99);
    expect(pipeEv.evalResults.get("pipe!C1")?.evaluated).toBe(false);

    // Falsy --tieouts JSON files (false, 0, "", null) must fail schema validation (exit 2), never silently skip
    const wbTmp = join(root, "falsy-tieouts.xlsx");
    writeFileSync(wbTmp, baseWb.buffer);
    for (const [idx, rawJson] of ["false", "0", '""', "null"].entries()) {
      const tFile = join(root, "bad-tieout-" + idx + ".json");
      writeFileSync(tFile, rawJson);
      const r = await runCliCapture(auditMain, [wbTmp, "--tieouts", tFile, "--recalc", "off", "--json"]);
      expect(r.code, rawJson).toBe(2);
    }

    // LibreOffice round-trip parity: _xlfn.CONCAT, _x0041_ shared string, blank COUNTIF criteria ref, ABS arity, SUM(""), E+021 normalization
    const loBuilt = buildWorkbookBuffer({
      sheets: [
        {
          name: "Parity",
          cells: {
            A1: "cat",
            A2: "dog",
            A3: "=CONCAT(A1:A2)",
            A6: '=IF(A3="catdog",1,0)',
            A4: "_x0041_",
            A5: "=LEN(A4)",
            B1: 0,
            B2: 1,
            B3: 2,
            B4: 3,
            B5: "=COUNTIF(B1:B4,C1)",
            D1: '=IFERROR(SUM(""),9)',
            D3: '="a"&1E+21',
            E1: '=IF(1=1,"","x")',
            E2: "=SUM(INDEX(E1:E1,1))",
            E3: "=SUM(IF(TRUE,E1))",
            E4: '=IFERROR(""+1,99)',
            G1: "=NPV(0.1,TRUE,110)",
            G2: "=PMT(1E-16,12,1200)",
          },
        },
      ],
    });
    const loTieouts = [
      { id: "concat", cell: "Parity!A6", expected: 1 },
      { id: "ooxml-esc", cell: "Parity!A5", expected: 7 },
      { id: "countif-blank", cell: "Parity!B5", expected: 1 },
      { id: "sum-empty", cell: "Parity!D1", expected: 9 },
      { id: "sum-index-empty", cell: "Parity!E2", expected: 0 },
      { id: "sum-if-empty", cell: "Parity!E3", expected: 0 },
      { id: "arith-empty", cell: "Parity!E4", expected: 99 },
      { id: "npv-bool", cell: "Parity!G1", expected: 1 / 1.1 + 110 / 1.21 },
      { id: "pmt-tiny", cell: "Parity!G2", expected: -100 },
    ];
    const loOff = await auditWorkbookBuffer(loBuilt.buffer, { recalc: "off", tieouts: loTieouts });
    expect(loOff.ok, JSON.stringify(loOff.findings)).toBe(true);
    expect(loOff.tieout_status).toBe("pass");
    const absBad = buildWorkbookBuffer({ sheets: [{ name: "Arity", cells: { A1: "=ABS(1,2)" } }] });
    const absAudit = await auditWorkbookBuffer(absBad.buffer, { recalc: "off", tieouts: [{ id: "bad-abs", cell: "Arity!A1", expected: 1 }] });
    expect(absAudit.ok).toBe(false);
    expect(absAudit.findings.some((f) => f.rule_id === "xlsx/formula-error")).toBe(true);
    const errCountWb = buildWorkbookBuffer({ sheets: [{ name: "Errs", cells: { B1: "=1/0", B2: '=COUNTIF(B1:B1,"#DIV/0!")' } }] });
    const errCountEv = evaluateWorkbook(parseWorkbookBuffer(errCountWb.buffer));
    expect(errCountEv.evalResults.get("errs!B2")?.value).toBe(1);
    if (spawnSync("which", ["soffice"], { encoding: "utf8" }).status === 0) {
      const loReq = await auditWorkbookBuffer(loBuilt.buffer, { recalc: "required", tieouts: loTieouts });
      expect(loReq.ok, JSON.stringify(loReq.findings)).toBe(true);
      expect(loReq.recalc_status).toBe("host_recalculated");
      expect(loReq.tieout_status).toBe("pass");
    }
    const edgeAudit = await auditWorkbookBuffer(edgeBuilt.buffer, {
      recalc: "off",
      tieouts: [
        { id: "vlookup-blank", cell: "Edge!C1", expected: 0 },
        { id: "small-diff", cell: "Edge!C2", expected: 20 },
      ],
    });
    expect(edgeAudit.ok).toBe(true);
    expect(edgeAudit.findings).toEqual([]);
    const audited = await auditWorkbookBuffer(built.buffer, { recalc: "off" });
    expect(audited.ok).toBe(true);
    expect(audited.findings).toEqual([]);
  });

  test("redacts external relationship URLs, tracks textless dataTable/array formulas, flags missing sheets, and forces OOXMLRecalcMode=0 in converter sandbox", async () => {
    const built = buildWorkbookBuffer({
      sheets: [{ name: "Main", cells: { A1: 10, B1: "=A1*2" } }],
    });
    const zip = readZip(built.buffer);

    const extEntries = [...zip.entries].map(([name, data]) => ({ name, data }));
    extEntries.push({
      name: "xl/worksheets/_rels/sheet1.xml.rels",
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rIdExt1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://alice:topsecret@private.invalid/path?token=xyz" TargetMode="External"/>'
        + "</Relationships>",
        "utf8",
      ),
    });
    let caught = null;
    try {
      await auditWorkbookBuffer(writeZip(extEntries), { recalc: "off" });
    } catch (err) {
      caught = err;
    }
    expect(caught?.code).toBe("GSKILLS_XLSX_EXTERNAL_LINKS_REFUSED");
    const serialized = JSON.stringify(caught?.context || {}) + " " + String(caught?.message || "");
    expect(serialized).not.toContain("topsecret");
    expect(serialized).not.toContain("private.invalid");
    expect(caught?.context?.external_rels?.[0]?.id).toBe("rIdExt1");

    const dtEntries = [...zip.entries].map(([name, data]) => {
      if (name === "xl/worksheets/sheet1.xml") {
        const xml = data.toString("utf8").replace(
          "</sheetData>",
          '<row r="2"><c r="A2"><f t="dataTable" ref="A2:A2"/><v>42</v></c><c r="B2"><f t="array" ref="B2:B2"/><v>99</v></c></row></sheetData>',
        );
        return { name, data: Buffer.from(xml, "utf8") };
      }
      return { name, data };
    });
    const dtParsed = parseWorkbookBuffer(writeZip(dtEntries));
    expect(dtParsed.sheets[0].cells.get("A2")?.formula).toBe("__DATA_TABLE__");
    expect(dtParsed.sheets[0].cells.get("B2")?.formula).toBe("__ARRAY_FORMULA__");
    const dtAudit = await auditWorkbookBuffer(writeZip(dtEntries), { recalc: "off" });
    expect(dtAudit.formulas_unverified.length).toBeGreaterThanOrEqual(2);

    const missEntries = [...zip.entries].map(([name, data]) => {
      if (name === "xl/workbook.xml") {
        const xml = data.toString("utf8").replace(
          "</sheets>",
          '<sheet name="Ghost" sheetId="2" r:id="rId999"/></sheets>',
        );
        return { name, data: Buffer.from(xml, "utf8") };
      }
      return { name, data };
    });
    const missAudit = await auditWorkbookBuffer(writeZip(missEntries), { recalc: "off" });
    expect(missAudit.ok).toBe(false);
    expect(missAudit.findings.some((f) => f.rule_id === "xlsx/missing-sheet" && f.sheet === "Ghost")).toBe(true);

    const fakeDir = join(root, "fake-lo-recalc");
    rmSync(fakeDir, { recursive: true, force: true });
    mkdirSync(fakeDir, { recursive: true });
    const regCopy = join(fakeDir, "captured-registry.xcu");
    const fakeBin = join(fakeDir, "soffice");
    writeFileSync(fakeBin, [
      "#!/bin/sh",
      "prof=''",
      "out=''",
      "src=''",
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    -env:UserInstallation=file://*) prof="${1#-env:UserInstallation=file://}"; shift ;;',
      '    --outdir) out="$2"; shift 2 ;;',
      '    *) src="$1"; shift ;;',
      "  esac",
      "done",
      'cp "$prof/user/registrymodifications.xcu" ' + JSON.stringify(regCopy),
      'cp "$src" "$out/input.xlsx"',
    ].join("\n") + "\n", { mode: 0o755 });
    const rec = await recalcWithHostConverter(built.buffer, { binaryOverride: fakeBin });
    expect(rec.ok).toBe(true);
    expect(readFileSync(regCopy, "utf8")).toContain('<prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop>');
  });

  test("relocated documents-only install works outside repo checkout with zero lib/install files (strict copyLib)", () => {
    const installRoot = join(root, "relocated-documents");
    rmSync(installRoot, { recursive: true, force: true });
    mkdirSync(join(installRoot, "skills"), { recursive: true });
    cpSync(join(REPO, "lib"), join(installRoot, "lib"), {
      recursive: true,
      filter: (p) => !p.endsWith("/lib/install") && !p.includes("/lib/install/"),
    });
    cpSync(SKILL_DIR, join(installRoot, "skills", "spreadsheet-author"), { recursive: true });

    const relScript = join(installRoot, "skills", "spreadsheet-author", "scripts", "audit-xls.mjs");
    const r = spawnSync("node", [relScript, "--selftest", "--json"], {
      cwd: installRoot,
      encoding: "utf8",
    });
    expect(r.status).toBe(EXIT_CODES.OK);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout).ok).toBe(true);
  });
});
