import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSkill } from "../../../lib/load-check.mjs";
import { copyLib } from "../../../lib/install/shared.mjs";
import {
  MIN_DUCKDB_VERSION,
  assertDuckDbVersion,
  buildSafeQueryArgs,
  buildTrustedIngestSql,
  parseDuckDbJsonOutput,
  rewriteDeclaredInputRefs,
  validateReadOnlySql,
} from "../../../skills/duckdb-sql/scripts/duckdb-run.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "duckdb-sql");
const SCRIPT = path.join(SKILL_DIR, "scripts", "duckdb-run.mjs");

function writeExecScript(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

describe("duckdb-sql skill", () => {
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
    const ver = checkSkill({ name: "duckdb-sql", dir: "", files }, { bytes, lookup: (r) => (fs.existsSync(path.join(SKILL_DIR, r)) ? { type: "file" } : null), bundled: true });
    expect(ver.verdict).toBe("loads");
    expect(ver.refusals).toEqual([]);
  });

  test("--selftest --json passes and reports skipped: host_binary_missing when duckdb absent", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--selftest", "--duckdb-bin", "nonexistent-duckdb-bin-xyz", "--json"], {
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.ok).toBe(true);
    const hostCheck = report.checks.find((c) => c.name === "host-duckdb-live-query");
    expect(hostCheck.status).toBe("skip");
    expect(hostCheck.skipped).toBe("host_binary_missing");
  });

  test("refuses every CLI dot-command and mutating/DDL/escape SQL while allowing clean read-only queries", () => {
    for (const dotSql of [
      ".shell id",
      ".system uname -a",
      ".output /tmp/pwn",
      "  .read evil.sql",
      "SELECT 1\n.shell whoami",
      "\t.open /etc/passwd",
    ]) {
      expect(() => validateReadOnlySql(dotSql)).toThrow(/dot-command refused/i);
    }

    for (const badSql of [
      "INSERT INTO t VALUES (1)",
      "UPDATE t SET x = 1",
      "DELETE FROM t",
      "CREATE TABLE t(a INT)",
      "DROP TABLE t",
      "COPY (SELECT 1) TO 'out.csv'",
      "EXPORT DATABASE '/tmp/out'",
      "ATTACH 'other.db' AS o",
      "INSTALL httpfs",
      "LOAD httpfs",
      "SET enable_external_access = true",
      "PRAGMA enable_object_cache",
      "CALL duckdb_settings()",
      "SELECT 1; SELECT 2",
      "EXPLAIN CREATE TABLE x(a INT)",
      "SELECT getenv('PATH')",
      "SELECT read_text('/etc/hosts')",
      "SELECT * FROM read_csv('https://example.com/a.csv')",
      "SELECT * FROM read_parquet('s3://bucket/a.parquet')",
    ]) {
      expect(() => validateReadOnlySql(badSql), badSql).toThrow();
    }

    // Valid read-only queries including keywords inside string literals and comments
    for (const okSql of [
      "SELECT 42 AS answer",
      "WITH cte AS (SELECT 1 AS x) SELECT * FROM cte",
      "FROM sales SELECT region, SUM(amount) GROUP BY 1",
      "DESCRIBE sales",
      "SUMMARIZE sales",
      "EXPLAIN SELECT count(*) FROM sales",
      "-- DROP TABLE ignored in comment\nSELECT 'CREATE TABLE' AS note, 1 AS n;",
    ]) {
      expect(validateReadOnlySql(okSql).sql.length).toBeGreaterThan(0);
    }
  });

  test("enforces exact minimum DuckDB version (1.2.0) and emits GSKILLS_DUCKDB_TOO_OLD / GSKILLS_DUCKDB_MISSING with per-OS install instructions", () => {
    expect(MIN_DUCKDB_VERSION).toBe("1.2.0");
    expect(assertDuckDbVersion("v1.2.0 5f5512b")).toBe("1.2.0");
    expect(assertDuckDbVersion("v1.4.2 abcdef0")).toBe("1.4.2");
    expect(assertDuckDbVersion("v2.0.1 8d78114")).toBe("2.0.1");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "duckdb-ver-"));
    try {
      // Missing binary -> exit 4 GSKILLS_DUCKDB_MISSING
      const miss = spawnSync(process.execPath, [SCRIPT, "--sql", "SELECT 1", "--duckdb-bin", path.join(tmp, "no-such-duckdb"), "--json"], {
        encoding: "utf8",
      });
      expect(miss.status).toBe(4);
      expect(miss.stdout).toBe("");
      const missErr = JSON.parse(miss.stderr).error;
      expect(missErr.code).toBe("GSKILLS_DUCKDB_MISSING");
      expect(missErr.fix).toContain("brew install duckdb");
      expect(missErr.context.install.linux).toContain("duckdb.org/install");
      expect(missErr.context.install.windows).toContain("winget");

      // Too-old binary (v1.1.3) -> exit 4 GSKILLS_DUCKDB_TOO_OLD
      const oldShim = path.join(tmp, "duckdb-old");
      writeExecScript(oldShim, "#!/bin/sh\necho 'v1.1.3 19864453f7'\n");
      const oldRun = spawnSync(process.execPath, [SCRIPT, "--sql", "SELECT 1", "--duckdb-bin", oldShim, "--json"], {
        encoding: "utf8",
      });
      expect(oldRun.status).toBe(4);
      expect(oldRun.stdout).toBe("");
      const oldErr = JSON.parse(oldRun.stderr).error;
      expect(oldErr.code).toBe("GSKILLS_DUCKDB_TOO_OLD");
      expect(oldErr.context.detected_version).toBe("1.1.3");
      expect(oldErr.context.minimum_version).toBe("1.2.0");
      expect(oldErr.fix).toContain("brew install duckdb");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("mock duckdb >= 1.2.0 verifies -safe, -readonly, -c (no stdin), allowed_paths + lock_configuration, row truncation, and relocated copyLib install", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "duckdb-mock-"));
    try {
      const logFile = path.join(tmp, "calls.jsonl");
      const mockBin = path.join(tmp, "duckdb-mock");
      writeExecScript(mockBin, [
        "#!" + process.execPath,
        'const fs = require("fs");',
        'const args = process.argv.slice(2);',
        'if (args.includes("--version")) { console.log("v1.4.2 abc1234"); process.exit(0); }',
        'fs.appendFileSync(' + JSON.stringify(logFile) + ', JSON.stringify({ args }) + "\\n");',
        'if (args.includes("-json")) {',
        '  console.log(JSON.stringify([{ region: "East", rev: 100 }, { region: "West", rev: 200 }, { region: "North", rev: 300 }]));',
        '}',
      ].join("\n") + "\n");

      const csvPath = path.join(tmp, "sales.csv");
      fs.writeFileSync(csvPath, "region,rev\nEast,100\nWest,200\nNorth,300\n", "utf8");

      const outPath = path.join(tmp, "result.json");
      const run = spawnSync(
        process.execPath,
        [
          SCRIPT,
          "--duckdb-bin", mockBin,
          "--input", csvPath,
          "--sql", "SELECT region, rev FROM read_csv('sales.csv') ORDER BY rev DESC",
          "--max-rows", "2",
          "--out", outPath,
          "--json",
        ],
        { encoding: "utf8" }
      );
      expect(run.status, run.stderr).toBe(0);
      const data = JSON.parse(run.stdout);
      expect(data.ok).toBe(true);
      expect(data.duckdb_version).toBe("1.4.2");
      expect(data.safe_mode).toBe(true);
      expect(data.readonly).toBe(true);
      expect(data.truncated).toBe(true);
      expect(data.row_count).toBe(3);
      expect(data.returned_rows).toBe(2);

      // Verify both Stage 1 (allowed_paths + lock_configuration) and Stage 2 (-safe -readonly -c)
      const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
      expect(calls.length).toBe(2);
      const stage1Sql = calls[0][calls[0].indexOf("-c") + 1];
      expect(stage1Sql).toContain("SET allowed_paths = [");
      expect(stage1Sql).toContain("SET enable_external_access = false;");
      expect(stage1Sql).toContain("SET autoinstall_known_extensions = false;");
      expect(stage1Sql).toContain("SET autoload_known_extensions = false;");
      expect(stage1Sql).toContain("SET allow_community_extensions = false;");
      expect(stage1Sql).toContain("SET lock_configuration = true;");

      const stage2 = calls[1];
      expect(stage2).toContain("-readonly");
      expect(stage2).toContain("-no-init");
      expect(stage2).toContain("-json");
      expect(stage2).toContain("-c");
      const initIdx = stage2.findIndex((a) => typeof a === "string" && a.includes("SET memory_limit = '512MB';"));
      const safeIdx = stage2.indexOf(".safe_mode");
      const cIdx = stage2.indexOf("-c");
      expect(initIdx).toBeGreaterThan(-1);
      expect(safeIdx).toBeGreaterThan(initIdx);
      expect(cIdx).toBeGreaterThan(safeIdx);
      const stage2Sql = stage2[cIdx + 1];
      expect(stage2Sql).toContain('FROM "sales"');

      // Verify --memory-limit is applied in query subprocess for --db and input-free :memory: queries too
      const dbFile = path.join(tmp, "existing.duckdb");
      fs.writeFileSync(dbFile, "mock-db", "utf8");
      const dbRun = spawnSync(
        process.execPath,
        [SCRIPT, "--duckdb-bin", mockBin, "--db", dbFile, "--memory-limit", "256MB", "--sql", "SELECT 1", "--json"],
        { encoding: "utf8" }
      );
      expect(dbRun.status, dbRun.stderr).toBe(0);
      const memRun = spawnSync(
        process.execPath,
        [SCRIPT, "--duckdb-bin", mockBin, "--memory-limit", "128MB", "--sql", "SELECT 1", "--json"],
        { encoding: "utf8" }
      );
      expect(memRun.status, memRun.stderr).toBe(0);
      const allCalls = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l).args);
      expect(allCalls.length).toBe(4);
      expect(allCalls[2].some((a) => a.includes("SET memory_limit = '256MB';"))).toBe(true);
      expect(allCalls[2]).toContain(".safe_mode");
      expect(allCalls[2]).toContain("-readonly");
      expect(allCalls[3].some((a) => a.includes("SET memory_limit = '128MB';"))).toBe(true);
      expect(allCalls[3]).toContain(".safe_mode");

      // Direct unit checks for helpers
      const safeArgs = buildSafeQueryArgs({ dbPath: ":memory:", sql: "SELECT 1", memoryLimit: "256MB" });
      expect(safeArgs.slice(0, 4)).toEqual(["-no-init", "-bail", "-json", ":memory:"]);
      expect(safeArgs[4]).toBe("-cmd");
      expect(safeArgs[5]).toContain("SET memory_limit = '256MB';");
      expect(safeArgs.slice(6)).toEqual(["-cmd", ".safe_mode", "-c", "SELECT 1"]);
      expect(buildTrustedIngestSql([{ alias: "t", realPath: "/data/a.csv", reader: "read_csv_auto" }], { memoryLimit: "256MB" })).toContain("SET lock_configuration = true;");
      expect(rewriteDeclaredInputRefs("SELECT * FROM 'sales.csv'", [{ alias: "sales", rawPath: "sales.csv", absPath: "/x/sales.csv", realPath: "/x/sales.csv", baseName: "sales.csv" }])).toBe('SELECT * FROM "sales"');

      // No-clobber --out check
      const clobber = spawnSync(process.execPath, [SCRIPT, "--duckdb-bin", mockBin, "--sql", "SELECT 1", "--out", outPath, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_DUCKDB_DEST_EXISTS");

      // Strict copyLib relocated single-skill install
      const reloc = path.join(tmp, "reloc");
      copyLib(REPO, path.join(reloc, "lib"));
      fs.cpSync(SKILL_DIR, path.join(reloc, "skills", "duckdb-sql"), { recursive: true });
      const relocRun = spawnSync(process.execPath, [path.join(reloc, "skills", "duckdb-sql", "scripts", "duckdb-run.mjs"), "--selftest", "--duckdb-bin", "nonexistent-duckdb", "--json"], {
        cwd: reloc,
        encoding: "utf8",
      });
      expect(relocRun.status, relocRun.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invokes CLI through a symlinked path and blocks quoted forbidden functions, file:// schemes, and bare-CR dot commands", () => {
    expect(() => validateReadOnlySql('SELECT "getenv"(\'HOME\')')).toThrow(/Disallowed host-access function/i);
    expect(() => validateReadOnlySql("SELECT * FROM read_csv('file:///etc/hosts')")).toThrow(/Remote URI access/i);
    expect(() => validateReadOnlySql("SELECT 1\r.shell id")).toThrow(/dot-command refused/i);
    expect(() => validateReadOnlySql("SELECT * FROM duckdb_settings()")).toThrow(/Disallowed host-access function/i);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "duckdb-sym-"));
    try {
      const sym = path.join(tmp, "duckdb-cli-link.mjs");
      fs.symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--duckdb-bin", "nonexistent-duckdb", "--json"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const dirRun = spawnSync(process.execPath, [sym, "--sql-file", tmp, "--json"], { encoding: "utf8" });
      expect(dirRun.status).toBe(2);
      expect(JSON.parse(dirRun.stderr).error.code).toBe("GSKILLS_DUCKDB_USAGE");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rewriteDeclaredInputRefs only rewrites parsed relation refs and never mutates dollar-quoted strings, string literals, or comments", () => {
    const inputs = [{ alias: "sales", rawPath: "sales.csv", absPath: "/x/sales.csv", realPath: "/x/sales.csv", baseName: "sales.csv" }];
    const dollarSql = "SELECT $$FROM 'sales.csv' read_csv('sales.csv')$$ AS note, * FROM 'sales.csv'";
    expect(rewriteDeclaredInputRefs(dollarSql, inputs)).toBe(
      "SELECT $$FROM 'sales.csv' read_csv('sales.csv')$$ AS note, * FROM \"sales\"",
    );
    const literalSql = "SELECT 'FROM ''sales.csv'' read_csv(''sales.csv'')' AS s FROM read_csv('sales.csv')";
    expect(rewriteDeclaredInputRefs(literalSql, inputs)).toBe(
      "SELECT 'FROM ''sales.csv'' read_csv(''sales.csv'')' AS s FROM \"sales\"",
    );
    const commentSql = "SELECT /* FROM 'sales.csv' */ 1 FROM 'sales.csv' JOIN read_parquet('sales.csv')";
    expect(rewriteDeclaredInputRefs(commentSql, inputs)).toBe(
      "SELECT /* FROM 'sales.csv' */ 1 FROM \"sales\" JOIN \"sales\"",
    );

    // Expression-position FROM keywords (IS DISTINCT FROM, TRIM, EXTRACT) are never rewritten
    const distinctSql = "SELECT 'x' IS DISTINCT FROM /* label */ 'sales.csv'";
    expect(rewriteDeclaredInputRefs(distinctSql, inputs)).toBe(distinctSql);
    const trimSql = "SELECT TRIM(FROM 'sales.csv'), TRIM('s' FROM 'sales.csv') FROM 'sales.csv' WHERE a IS NOT DISTINCT FROM 'sales.csv'";
    expect(rewriteDeclaredInputRefs(trimSql, inputs)).toBe(
      "SELECT TRIM(FROM 'sales.csv'), TRIM('s' FROM 'sales.csv') FROM \"sales\" WHERE a IS NOT DISTINCT FROM 'sales.csv'",
    );
    const subqSql = "SELECT (SELECT count(*) FROM 'sales.csv') FROM 'sales.csv' WHERE EXISTS (SELECT 1 FROM 'sales.csv')";
    expect(rewriteDeclaredInputRefs(subqSql, inputs)).toBe(
      "SELECT (SELECT count(*) FROM \"sales\") FROM \"sales\" WHERE EXISTS (SELECT 1 FROM \"sales\")",
    );
  });

  test("parseDuckDbJsonOutput preserves unsafe BIGINT values losslessly in JSON-array and NDJSON outputs", () => {
    const jsonArr = '[{"id":9007199254740992,"safe":42},{"id":9007199254740993,"min_i64":-9223372036854775808,"rate":1.25}]';
    const arrRows = parseDuckDbJsonOutput(jsonArr);
    expect(arrRows.length).toBe(2);
    expect(arrRows[0].id).toBe("9007199254740992");
    expect(arrRows[0].safe).toBe(42);
    expect(arrRows[1].id).toBe("9007199254740993");
    expect(arrRows[1].id).not.toBe(arrRows[0].id);
    expect(arrRows[1].min_i64).toBe("-9223372036854775808");
    expect(arrRows[1].rate).toBe(1.25);

    const ndjson = '{"id":9007199254740992}\n{"id":9007199254740993}\n';
    const ndRows = parseDuckDbJsonOutput(ndjson);
    expect(ndRows).toEqual([{ id: "9007199254740992" }, { id: "9007199254740993" }]);
  });
});
