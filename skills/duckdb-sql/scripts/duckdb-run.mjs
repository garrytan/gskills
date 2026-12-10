#!/usr/bin/env node
// Strictly read-only, sandboxed DuckDB CLI runner for local files and databases.
// Enforces minimum DuckDB >= 1.2.0 (-safe, allowed_paths, lock_configuration),
// rejects dot-commands and mutating/DDL/escape SQL before execution, and passes
// SQL strictly via -c with stdin closed (never stdin).

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  runSubprocess,
  subprocessError,
  withTempDir,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const SKILL = "duckdb-sql";
export const MIN_DUCKDB_VERSION = "1.2.0";
export const DEFAULT_MAX_ROWS = 1000;
export const HARD_MAX_ROWS = 50000;
export const DEFAULT_TIMEOUT_MS = 30000;
export const HARD_MAX_TIMEOUT_MS = 300000;
export const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_INPUT_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MEMORY_LIMIT = "512MB";

export const INSTALL_INSTRUCTIONS = Object.freeze({
  macos: "brew install duckdb",
  linux: "Download the DuckDB CLI release from https://duckdb.org/install/?platform=linux (or: brew install duckdb)",
  windows: "winget install DuckDB.cli",
});

const READONLY_START_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "FROM",
  "TABLE",
  "VALUES",
  "DESCRIBE",
  "DESC",
  "SHOW",
  "SUMMARIZE",
  "EXPLAIN",
]);

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "UPSERT",
  "REPLACE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "COPY",
  "EXPORT",
  "IMPORT",
  "ATTACH",
  "DETACH",
  "INSTALL",
  "LOAD",
  "SET",
  "RESET",
  "PRAGMA",
  "CALL",
  "USE",
  "CHECKPOINT",
  "VACUUM",
  "FORCE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "GRANT",
  "REVOKE",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
  "COMMENT",
  "TRANSACTION",
  "SAVEPOINT",
  "RELEASE",
]);

const MAX_SQL_FILE_BYTES = 1024 * 1024;
const HARD_MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
const HARD_MAX_INPUT_BYTES = 2 * 1024 * 1024 * 1024;

const FORBIDDEN_FUNCTIONS = new Set([
  "GETENV",
  "READ_TEXT",
  "READ_BLOB",
  "GLOB",
  "DUCKDB_SECRETS",
  "DUCKDB_SETTINGS",
  "DUCKDB_EXTENSIONS",
  "WHICH_SECRET",
  "PG_READ_FILE",
  "LOAD_AWS_CREDENTIALS",
  "READ_XLSX",
  "ST_READ",
  "SQLITE_SCAN",
  "POSTGRES_SCAN",
  "MYSQL_SCAN",
  "ICEBERG_SCAN",
  "DELTA_SCAN",
  "PARQUET_METADATA",
  "PARQUET_SCHEMA",
  "PARQUET_FILE_METADATA",
  "PARQUET_KV_METADATA",
  "SNIFF_CSV",
  "CSV_SNIFF",
]);

const REMOTE_SCHEME_RE = /^(?:https?|s3a?|gs|gcs|az|abfs|abfss|hf|r2|ftp|sftp|file):\/\//i;

const INPUT_READERS = Object.freeze({
  ".csv": "read_csv_auto",
  ".tsv": "read_csv_auto",
  ".parquet": "read_parquet",
  ".json": "read_json_auto",
  ".jsonl": "read_json_auto",
  ".ndjson": "read_json_auto",
});

function duckdbError(reason, message, opts = {}) {
  return new SkillError(makeErrorCode("DUCKDB", reason), message, {
    skill: SKILL,
    exitCode: opts.exitCode ?? EXIT_CODES.USAGE,
    side_effects: opts.side_effects ?? "none",
    retries_safe: opts.retries_safe ?? 0,
    fix: opts.fix || "Fix the query or arguments and rerun.",
    recovery: opts.recovery,
    context: opts.context || {},
  });
}

export function installHelpText() {
  return "macOS: `" + INSTALL_INSTRUCTIONS.macos
    + "` | Linux: `" + INSTALL_INSTRUCTIONS.linux
    + "` | Windows: `" + INSTALL_INSTRUCTIONS.windows + "`";
}

export function parseSemver(versionText) {
  const m = /v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(versionText ?? ""));
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3] ?? 0),
    raw: m[1] + "." + m[2] + "." + (m[3] ?? "0"),
  };
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function assertDuckDbVersion(versionOutput) {
  const parsed = parseSemver(versionOutput);
  const minParsed = parseSemver(MIN_DUCKDB_VERSION);
  if (!parsed) {
    throw duckdbError("VERSION_UNPARSEABLE", "Could not parse DuckDB version from binary output.", {
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: "Install DuckDB >= " + MIN_DUCKDB_VERSION + " (" + installHelpText() + ") and verify `duckdb --version`.",
      context: { output: String(versionOutput ?? "").slice(0, 120), required: MIN_DUCKDB_VERSION },
    });
  }
  if (compareSemver(parsed, minParsed) < 0) {
    throw duckdbError(
      "TOO_OLD",
      "Installed DuckDB " + parsed.raw + " is older than the required minimum " + MIN_DUCKDB_VERSION + " (needed for -safe mode, allowed_paths, and lock_configuration).",
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Upgrade DuckDB to >= " + MIN_DUCKDB_VERSION + ": " + installHelpText(),
        context: {
          detected_version: parsed.raw,
          minimum_version: MIN_DUCKDB_VERSION,
          install: INSTALL_INSTRUCTIONS,
        },
      }
    );
  }
  return parsed.raw;
}

// Lex SQL into tokens while preserving string literals, quoted identifiers, dollar strings, and skipping comments.
export function tokenizeSql(sql) {
  const src = String(sql ?? "");
  const tokens = [];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // Line comment --
    if (ch === "-" && src[i + 1] === "-") {
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    // Block comment /* ... */ (supports nesting in DuckDB/PostgreSQL)
    if (ch === "/" && src[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) {
        throw duckdbError("SQL_SYNTAX", "Unterminated block comment in SQL query.", {
          fix: "Close every /* block comment with */ and rerun.",
        });
      }
      continue;
    }
    // Single-quoted string literal '...'
    if (ch === "'") {
      const start = i;
      i += 1;
      let val = "";
      let closed = false;
      while (i < n) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            val += "'";
            i += 2;
          } else {
            i += 1;
            closed = true;
            break;
          }
        } else {
          val += src[i];
          i += 1;
        }
      }
      if (!closed) {
        throw duckdbError("SQL_SYNTAX", "Unterminated single-quoted string literal in SQL query.", {
          fix: "Close all single-quoted strings and rerun.",
        });
      }
      tokens.push({ type: "string", value: val, start, end: i });
      continue;
    }
    // Double-quoted identifier "..."
    if (ch === '"') {
      const start = i;
      i += 1;
      let val = "";
      let closed = false;
      while (i < n) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            val += '"';
            i += 2;
          } else {
            i += 1;
            closed = true;
            break;
          }
        } else {
          val += src[i];
          i += 1;
        }
      }
      if (!closed) {
        throw duckdbError("SQL_SYNTAX", "Unterminated double-quoted identifier in SQL query.", {
          fix: "Close all double-quoted identifiers and rerun.",
        });
      }
      tokens.push({ type: "ident", value: val, start, end: i });
      continue;
    }
    // Dollar-quoted string $tag$...$tag$
    if (ch === "$") {
      const dm = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i));
      if (dm) {
        const tag = dm[0];
        const start = i;
        i += tag.length;
        const closeIdx = src.indexOf(tag, i);
        if (closeIdx < 0) {
          throw duckdbError("SQL_SYNTAX", "Unterminated dollar-quoted string literal in SQL query.", {
            fix: "Close the " + tag + " dollar-quoted string and rerun.",
          });
        }
        const val = src.slice(i, closeIdx);
        i = closeIdx + tag.length;
        tokens.push({ type: "string", value: val, start, end: i });
        continue;
      }
    }
    if (ch === ";") {
      tokens.push({ type: "semi", value: ";", start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === ",") {
      tokens.push({ type: "punct", value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      tokens.push({ type: "word", value: src.slice(start, i), upper: src.slice(start, i).toUpperCase(), start, end: i });
      continue;
    }
    // Numbers / operators / other symbols
    const start = i;
    i += 1;
    tokens.push({ type: "other", value: ch, start, end: i });
  }
  return tokens;
}

// Validate SQL before any subprocess spawn: reject dot-commands, multi-statement queries,
// non-read-only statements, forbidden keywords, unsafe functions, and remote URL schemes.
export function validateReadOnlySql(rawSql) {
  if (typeof rawSql !== "string" || !rawSql.trim()) {
    throw duckdbError("EMPTY_SQL", "SQL query is empty.", {
      fix: "Pass a single read-only SQL query via --sql 'SELECT ...' or --sql-file <file>.",
    });
  }
  if (rawSql.includes("\0")) {
    throw duckdbError("SQL_SYNTAX", "SQL query contains a NUL byte.", {
      fix: "Remove binary/NUL bytes from the SQL query and rerun.",
    });
  }

  // Strictly refuse any line starting with '.' (dot-command bypass prevention, including bare CR splits)
  const lines = rawSql.split(/\r\n|\r|\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx].trimStart();
    if (trimmed.startsWith(".")) {
      const cmdWord = trimmed.split(/\s+/)[0];
      throw duckdbError(
        "DOT_COMMAND",
        "DuckDB CLI dot-command refused on line " + (idx + 1) + ": " + cmdWord,
        {
          fix: "Remove all CLI dot-commands (lines starting with '.') and pass only read-only SQL.",
          context: { line: idx + 1, command: cmdWord },
        }
      );
    }
  }

  const tokens = tokenizeSql(rawSql);
  // Split into non-empty statements separated by ';'
  const statements = [];
  let current = [];
  for (const tok of tokens) {
    if (tok.type === "semi") {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) statements.push(current);

  if (statements.length === 0) {
    throw duckdbError("EMPTY_SQL", "SQL query contains only comments or whitespace.", {
      fix: "Provide a read-only SELECT, WITH, FROM, DESCRIBE, SHOW, SUMMARIZE, or EXPLAIN statement.",
    });
  }
  if (statements.length > 1) {
    throw duckdbError("MULTI_STATEMENT", "Only a single read-only SQL statement is permitted (found " + statements.length + ").", {
      fix: "Run one statement per invocation without semicolon-chained statements.",
      context: { statements: statements.length },
    });
  }

  const stmt = statements[0];
  const first = stmt[0];
  if (first.type !== "word" || !READONLY_START_KEYWORDS.has(first.upper)) {
    throw duckdbError(
      "READONLY_VIOLATION",
      "Only read-only SQL statements are allowed (got leading token: " + first.value + ").",
      {
        fix: "Start the query with SELECT, WITH, FROM, TABLE, VALUES, DESCRIBE, SHOW, SUMMARIZE, or EXPLAIN.",
        context: { leading_token: first.value },
      }
    );
  }

  // If EXPLAIN, verify inner statement also starts with a read-only keyword
  if (first.upper === "EXPLAIN") {
    let idx = 1;
    if (stmt[idx]?.type === "word" && stmt[idx].upper === "ANALYZE") idx += 1;
    if (stmt[idx]?.type === "punct" && stmt[idx].value === "(") {
      let depth = 1;
      idx += 1;
      while (idx < stmt.length && depth > 0) {
        if (stmt[idx].type === "punct" && stmt[idx].value === "(") depth += 1;
        else if (stmt[idx].type === "punct" && stmt[idx].value === ")") depth -= 1;
        idx += 1;
      }
    }
    const inner = stmt[idx];
    if (!inner || inner.type !== "word" || !READONLY_START_KEYWORDS.has(inner.upper)) {
      throw duckdbError("READONLY_VIOLATION", "EXPLAIN may only inspect a read-only query.", {
        fix: "Use EXPLAIN only with SELECT, WITH, FROM, VALUES, or SUMMARIZE.",
      });
    }
  }

  // Reject any forbidden mutating/DDL/config keyword and unsafe functions / remote URLs
  for (let i = 0; i < stmt.length; i += 1) {
    const tok = stmt[i];
    if (tok.type === "word") {
      if (FORBIDDEN_KEYWORDS.has(tok.upper)) {
        throw duckdbError(
          "READONLY_VIOLATION",
          "Disallowed SQL keyword in read-only mode: " + tok.upper,
          {
            fix: "Remove mutating, DDL, extension, or configuration statements (" + tok.upper + ") and rerun.",
            context: { keyword: tok.upper },
          }
        );
      }
      if (FORBIDDEN_FUNCTIONS.has(tok.upper) && stmt[i + 1]?.type === "punct" && stmt[i + 1].value === "(") {
        throw duckdbError(
          "EXTERNAL_ACCESS_REFUSED",
          "Disallowed host-access function in sandboxed mode: " + tok.value + "()",
          {
            fix: "Declare input data files with --input instead of calling " + tok.value + "().",
            context: { function: tok.value },
          }
        );
      }
    } else if (
      tok.type === "ident" &&
      FORBIDDEN_FUNCTIONS.has(tok.value.toUpperCase()) &&
      stmt[i + 1]?.type === "punct" &&
      stmt[i + 1].value === "("
    ) {
      throw duckdbError(
        "EXTERNAL_ACCESS_REFUSED",
        "Disallowed host-access function in sandboxed mode: " + tok.value + "()",
        {
          fix: "Declare input data files with --input instead of calling " + tok.value + "().",
          context: { function: tok.value },
        }
      );
    } else if (tok.type === "string" && REMOTE_SCHEME_RE.test(tok.value.trim())) {
      throw duckdbError(
        "EXTERNAL_ACCESS_REFUSED",
        "Remote URI access is disabled in local read-only mode.",
        {
          fix: "Download data to a local file first and pass it with --input <path>.",
        }
      );
    }
  }

  return {
    leading: first.upper,
    sql: rawSql.slice(stmt[0].start, stmt[stmt.length - 1].end).trim(),
    tokens: stmt,
  };
}

function sqlQuoteString(s) {
  return "'" + String(s).replaceAll("'", "''") + "'";
}

function sqlQuoteIdent(name) {
  return '"' + String(name).replaceAll('"', '""') + '"';
}

function sanitizeTableAlias(rawName, usedAliases) {
  let base = String(rawName)
    .replace(/[^A-Za-z0-9_]/g, "_")
    .replace(/^_+/, "")
    .replace(/_+$/, "")
    .toLowerCase();
  if (!base || /^[0-9]/.test(base)) base = "t_" + base;
  let name = base;
  let k = 2;
  while (usedAliases.has(name)) {
    name = base + "_" + k;
    k += 1;
  }
  usedAliases.add(name);
  return name;
}

export function resolveDeclaredInputs(rawInputs, { maxInputBytes = DEFAULT_MAX_INPUT_BYTES } = {}) {
  const inputs = [];
  const usedAliases = new Set();
  let totalBytes = 0;

  for (const item of rawInputs) {
    const eq = item.indexOf("=");
    let rawAlias = null;
    let rawPath = item;
    if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(item.slice(0, eq))) {
      rawAlias = item.slice(0, eq);
      rawPath = item.slice(eq + 1);
    }
    const absPath = resolve(rawPath);
    let real;
    let st;
    try {
      real = realpathSync(absPath);
      st = lstatSync(real);
    } catch (err) {
      throw duckdbError("INPUT_NOT_FOUND", "Declared input file could not be read: " + rawPath, {
        fix: "Verify the --input file path exists and is readable, then rerun.",
        context: { input: rawPath, code: err?.code },
      });
    }
    if (!st.isFile()) {
      throw duckdbError("INPUT_INVALID", "Declared --input must be a regular file: " + rawPath, {
        fix: "Pass regular .csv, .tsv, .parquet, .json, or .jsonl files to --input.",
        context: { input: rawPath },
      });
    }
    const ext = extname(real).toLowerCase();
    const reader = INPUT_READERS[ext];
    if (!reader) {
      throw duckdbError("INPUT_UNSUPPORTED_FORMAT", "Unsupported --input file extension: " + (ext || "(none)"), {
        fix: "Pass a .csv, .tsv, .parquet, .json, .jsonl, or .ndjson file (or use --db for .duckdb files).",
        context: { input: rawPath, extension: ext, supported: Object.keys(INPUT_READERS) },
      });
    }
    totalBytes += st.size;
    if (totalBytes > maxInputBytes) {
      throw duckdbError("INPUT_TOO_LARGE", "Total declared --input size (" + totalBytes + " bytes) exceeds limit (" + maxInputBytes + " bytes).", {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Raise --max-input-bytes or query a smaller slice/Parquet subset.",
        context: { total_bytes: totalBytes, max_input_bytes: maxInputBytes },
      });
    }
    const stem = basename(real, ext);
    const alias = sanitizeTableAlias(rawAlias || stem, usedAliases);
    inputs.push({
      alias,
      rawPath,
      absPath,
      realPath: real,
      baseName: basename(real),
      ext,
      reader,
      bytes: st.size,
    });
  }
  return inputs;
}

// Build trusted Stage-1 init SQL that confines DuckDB file reads to exact declared realpaths
// via allowed_paths + enable_external_access=false + lock_configuration=true (zero user SQL).
export function buildTrustedIngestSql(inputs, { memoryLimit = DEFAULT_MEMORY_LIMIT, tempDir }) {
  const allowedList = inputs.map((i) => sqlQuoteString(i.realPath)).join(", ");
  const stmts = [
    "SET memory_limit = " + sqlQuoteString(memoryLimit) + ";",
    ...(tempDir ? ["SET temp_directory = " + sqlQuoteString(tempDir) + ";"] : []),
    "SET autoinstall_known_extensions = false;",
    "SET autoload_known_extensions = false;",
    "SET allow_community_extensions = false;",
    "SET allowed_paths = [" + allowedList + "];",
    "SET enable_external_access = false;",
    "SET lock_configuration = true;",
  ];
  for (const inp of inputs) {
    stmts.push(
      "CREATE TABLE " + sqlQuoteIdent(inp.alias) + " AS SELECT * FROM " + inp.reader + "(" + sqlQuoteString(inp.realPath) + ");"
    );
  }
  return stmts.join(" ");
}

const DECLARED_READER_NAMES = new Set([
  "read_csv_auto",
  "read_csv",
  "read_parquet",
  "read_json_auto",
  "read_json",
  "read_ndjson_auto",
  "read_ndjson",
]);

// Rewrite exact parsed relation references to declared --input paths in validated user SQL so queries
// written as read_csv('sales.csv') or FROM 'sales.csv' run cleanly inside strict safe mode without
// altering string literals, dollar-quoted strings, quoted identifiers, or comments.
export function rewriteDeclaredInputRefs(validatedSql, inputs) {
  if (!inputs.length) return validatedSql;
  const aliasByPath = new Map();
  for (const inp of inputs) {
    const quotedAlias = sqlQuoteIdent(inp.alias);
    for (const cand of [inp.rawPath, inp.absPath, inp.realPath, inp.baseName]) {
      if (cand && !aliasByPath.has(cand)) aliasByPath.set(cand, quotedAlias);
    }
  }
  if (aliasByPath.size === 0) return validatedSql;
  const SUBQUERY_STARTERS = new Set(["SELECT", "WITH", "FROM", "VALUES", "TABLE", "PIVOT", "UNPIVOT"]);
  const EXPR_FROM_FUNCTIONS = new Set(["TRIM", "LTRIM", "RTRIM", "BTRIM", "EXTRACT", "SUBSTRING", "SUBSTR", "OVERLAY"]);
  const RESET_CLAUSES = new Set(["UNION", "INTERSECT", "EXCEPT"]);
  const EXPR_CLAUSES = new Set(["WHERE", "GROUP", "HAVING", "WINDOW", "QUALIFY", "ORDER", "LIMIT", "OFFSET", "FETCH"]);
  const tokens = tokenizeSql(validatedSql);
  const edits = [];
  const stack = [{ inQuery: true, clause: "START" }];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const frame = stack[stack.length - 1];
    if (tok.type === "punct" && tok.value === "(") {
      const prev = i > 0 ? tokens[i - 1] : null;
      const next = tokens[i + 1];
      const isExprFn = prev?.type === "word" && EXPR_FROM_FUNCTIONS.has(prev.upper);
      const startsSubquery = !isExprFn && ((next?.type === "word" && SUBQUERY_STARTERS.has(next.upper)) || (next?.type === "punct" && next.value === "("));
      if (startsSubquery) {
        stack.push({ inQuery: true, clause: "START" });
      } else if (frame.inQuery && frame.clause === "FROM" && tokens[i - 1]?.upper !== "USING") {
        stack.push({ inQuery: true, clause: "FROM" });
      } else {
        stack.push({ inQuery: false, clause: "EXPR" });
      }
      continue;
    }
    if (tok.type === "punct" && tok.value === ")") {
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (tok.type !== "word") continue;
    const low = tok.value.toLowerCase();
    const up = tok.upper;
    if (
      DECLARED_READER_NAMES.has(low)
      && tokens[i + 1]?.type === "punct" && tokens[i + 1].value === "("
      && tokens[i + 2]?.type === "string" && validatedSql[tokens[i + 2].start] === "'"
      && tokens[i + 3]?.type === "punct" && tokens[i + 3].value === ")"
    ) {
      const replacement = aliasByPath.get(tokens[i + 2].value);
      if (replacement) {
        edits.push({ start: tok.start, end: tokens[i + 3].end, text: replacement });
        i += 3;
        continue;
      }
    }
    if (!frame.inQuery) continue;
    if (RESET_CLAUSES.has(up)) {
      frame.clause = "START";
      continue;
    }
    if (up === "SELECT") {
      frame.clause = "SELECT";
      continue;
    }
    if (EXPR_CLAUSES.has(up)) {
      frame.clause = up;
      continue;
    }
    if (up === "ON") {
      if (frame.clause === "FROM") frame.clause = "ON";
      continue;
    }
    const prev = i > 0 ? tokens[i - 1] : null;
    const isRelationFrom = up === "FROM" && (frame.clause === "START" || frame.clause === "SELECT") && !(prev?.type === "word" && prev.upper === "DISTINCT");
    const isRelationJoin = up === "JOIN" && (frame.clause === "FROM" || frame.clause === "ON");
    if (isRelationFrom || isRelationJoin) {
      frame.clause = "FROM";
      if (tokens[i + 1]?.type === "string" && validatedSql[tokens[i + 1].start] === "'") {
        const replacement = aliasByPath.get(tokens[i + 1].value);
        if (replacement) {
          edits.push({ start: tokens[i + 1].start, end: tokens[i + 1].end, text: replacement });
          i += 1;
        }
      }
    }
  }
  if (edits.length === 0) return validatedSql;
  let out = "";
  let cursor = 0;
  for (const e of edits) {
    out += validatedSql.slice(cursor, e.start) + e.text;
    cursor = e.end;
  }
  out += validatedSql.slice(cursor);
  return out;
}

// Build strict safe-mode CLI args for user SQL execution: apply trusted memory/extension bounds
// before activating .safe_mode (which sets enable_external_access=false and lock_configuration=true),
// then execute validated user SQL strictly via -c with -no-init, -bail, -json (never stdin).
export function buildSafeQueryArgs({ dbPath = ":memory:", sql, memoryLimit = DEFAULT_MEMORY_LIMIT, tempDir } = {}) {
  const args = [];
  if (dbPath !== ":memory:") args.push("-readonly");
  const initStmts = [
    "SET memory_limit = " + sqlQuoteString(memoryLimit) + ";",
    ...(tempDir ? ["SET temp_directory = " + sqlQuoteString(tempDir) + ";"] : []),
    "SET autoinstall_known_extensions = false;",
    "SET autoload_known_extensions = false;",
    "SET allow_community_extensions = false;",
  ].join(" ");
  args.push("-no-init", "-bail", "-json", dbPath, "-cmd", initStmts, "-cmd", ".safe_mode", "-c", sql);
  return args;
}

export async function probeDuckDbBinary(duckdbBin = "duckdb") {
  const res = await runSubprocess(duckdbBin, ["--version"], {
    timeoutMs: 5000,
    maxOutputBytes: 65536,
  });
  if (res.spawnError === "ENOENT") {
    throw duckdbError("MISSING", "DuckDB CLI binary was not found on PATH: " + duckdbBin, {
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: "Install DuckDB >= " + MIN_DUCKDB_VERSION + ": " + installHelpText(),
      context: { binary: duckdbBin, minimum_version: MIN_DUCKDB_VERSION, install: INSTALL_INSTRUCTIONS },
    });
  }
  if (res.spawnError) {
    throw subprocessError(res, { skill: SKILL, prefix: "DUCKDB", cmd: duckdbBin, sideEffects: "none", retriesSafe: 0 });
  }
  if (!res.ok) {
    throw duckdbError("PROBE_FAILED", "Failed to read DuckDB version from " + duckdbBin + ".", {
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: "Verify `" + duckdbBin + " --version` works and installs DuckDB >= " + MIN_DUCKDB_VERSION + ".",
      context: { exit_code: res.exitCode, stderr: res.stderr.trim().slice(0, 200) },
    });
  }
  const combined = (res.stdout + " " + res.stderr).trim();
  const version = assertDuckDbVersion(combined);
  return { binary: duckdbBin, version };
}

const JSON_INT_TOKEN_RE = /^-?\d+$/;

function parseJsonPreservingUnsafeIntegers(text) {
  return JSON.parse(text, (_key, value, ctx) => {
    if (
      typeof value === "number" &&
      ctx &&
      typeof ctx.source === "string" &&
      JSON_INT_TOKEN_RE.test(ctx.source) &&
      !Number.isSafeInteger(value)
    ) {
      return ctx.source;
    }
    return value;
  });
}

export function parseDuckDbJsonOutput(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return [];
  try {
    const parsed = parseJsonPreservingUnsafeIntegers(trimmed);
    if (Array.isArray(parsed)) return parsed;
    return [parsed];
  } catch {
    // Fallback: NDJSON lines
    const rows = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      rows.push(parseJsonPreservingUnsafeIntegers(t));
    }
    return rows;
  }
}

export async function runDuckDbQuery({
  sql,
  db,
  inputs = [],
  duckdbBin = "duckdb",
  maxRows = DEFAULT_MAX_ROWS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  memoryLimit = DEFAULT_MEMORY_LIMIT,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  maxInputBytes = DEFAULT_MAX_INPUT_BYTES,
} = {}) {
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > HARD_MAX_ROWS) {
    throw duckdbError("USAGE", "--max-rows must be an integer between 1 and " + HARD_MAX_ROWS + ".", {
      fix: "Pass --max-rows with an integer from 1 to " + HARD_MAX_ROWS + ".",
    });
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > HARD_MAX_TIMEOUT_MS) {
    throw duckdbError("USAGE", "--timeout-ms must be between 100 and " + HARD_MAX_TIMEOUT_MS + ".", {
      fix: "Pass --timeout-ms between 100 and " + HARD_MAX_TIMEOUT_MS + ".",
    });
  }
  if (!/^\d+(?:KB|MB|GB)$/i.test(String(memoryLimit))) {
    throw duckdbError("USAGE", "Invalid --memory-limit value: " + memoryLimit, {
      fix: "Pass --memory-limit such as 256MB, 512MB, or 2GB.",
    });
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1024 || maxOutputBytes > HARD_MAX_OUTPUT_BYTES) {
    throw duckdbError("USAGE", "--max-output-bytes must be an integer between 1024 and " + HARD_MAX_OUTPUT_BYTES + ".", {
      fix: "Pass --max-output-bytes between 1024 and " + HARD_MAX_OUTPUT_BYTES + ".",
    });
  }
  if (!Number.isInteger(maxInputBytes) || maxInputBytes < 1024 || maxInputBytes > HARD_MAX_INPUT_BYTES) {
    throw duckdbError("USAGE", "--max-input-bytes must be an integer between 1024 and " + HARD_MAX_INPUT_BYTES + ".", {
      fix: "Pass --max-input-bytes between 1024 and " + HARD_MAX_INPUT_BYTES + ".",
    });
  }
  if (db && inputs.length > 0) {
    throw duckdbError("USAGE", "Pass either --db <file.duckdb> or --input <file>, not both.", {
      fix: "Use --db for an existing .duckdb database or --input for local CSV/TSV/Parquet/JSON files.",
    });
  }

  // 1. Validate SQL strictly BEFORE spawning anything
  const validated = validateReadOnlySql(sql);

  // 2. Validate declared database / inputs BEFORE probing/spawning
  let resolvedDb = ":memory:";
  if (db) {
    let realDb;
    let st;
    try {
      realDb = realpathSync(resolve(db));
      st = lstatSync(realDb);
    } catch (err) {
      throw duckdbError("DB_NOT_FOUND", "Database file could not be read: " + db, {
        fix: "Verify the --db file path exists and is readable, then rerun.",
        context: { db, code: err?.code },
      });
    }
    if (!st.isFile()) {
      throw duckdbError("DB_INVALID", "--db must point to a regular .duckdb file: " + db, {
        fix: "Pass a regular DuckDB database file to --db.",
      });
    }
    resolvedDb = realDb;
  }
  const declaredInputs = resolveDeclaredInputs(inputs, { maxInputBytes });

  // 3. Probe host duckdb binary and enforce exact minimum version >= 1.2.0
  const probe = await probeDuckDbBinary(duckdbBin);

  // 4. Execute query strictly in -safe mode via -c (never stdin)
  return withTempDir(async (tempDir) => {
    let targetDb = resolvedDb;
    let effectiveSql = validated.sql;

    if (declaredInputs.length > 0) {
      const stageDb = join(tempDir, "inputs.duckdb");
      const ingestSql = buildTrustedIngestSql(declaredInputs, { memoryLimit, tempDir });
      const stageArgs = ["-no-init", "-bail", stageDb, "-c", ingestSql];
      const stageRes = await runSubprocess(duckdbBin, stageArgs, {
        timeoutMs,
        maxOutputBytes: 1024 * 1024,
        cwd: tempDir,
      });
      if (!stageRes.ok) {
        if (stageRes.timedOut || stageRes.overflow || stageRes.spawnError) {
          throw subprocessError(stageRes, {
            skill: SKILL,
            prefix: "DUCKDB",
            cmd: duckdbBin,
            timeoutMs,
            sideEffects: "none",
            retriesSafe: 0,
          });
        }
        throw duckdbError("INGEST_FAILED", "Failed to load declared --input file(s) into read-only query snapshot.", {
          exitCode: EXIT_CODES.RUNTIME,
          fix: "Verify input file syntax/headers and retry.",
          context: { stderr: stageRes.stderr.trim().slice(0, 400) },
        });
      }
      targetDb = stageDb;
      effectiveSql = rewriteDeclaredInputRefs(validated.sql, declaredInputs);
    }

    const queryArgs = buildSafeQueryArgs({ dbPath: targetDb, sql: effectiveSql, memoryLimit, tempDir });
    const runRes = await runSubprocess(duckdbBin, queryArgs, {
      timeoutMs,
      maxOutputBytes,
      cwd: tempDir,
    });
    if (!runRes.ok) {
      if (runRes.timedOut || runRes.overflow || runRes.spawnError) {
        throw subprocessError(runRes, {
          skill: SKILL,
          prefix: "DUCKDB",
          cmd: duckdbBin,
          timeoutMs,
          sideEffects: "none",
          retriesSafe: 0,
        });
      }
      throw duckdbError("QUERY_FAILED", "DuckDB query failed: " + (runRes.stderr.trim().split("\n")[0] || "exit " + runRes.exitCode), {
        exitCode: EXIT_CODES.RUNTIME,
        fix: "Check SQL syntax, column names, and table aliases, then rerun.",
        context: {
          exit_code: runRes.exitCode,
          stderr: runRes.stderr.trim().slice(0, 500),
          tables: declaredInputs.map((i) => i.alias),
        },
      });
    }

    let allRows;
    try {
      allRows = parseDuckDbJsonOutput(runRes.stdout);
    } catch (err) {
      throw duckdbError("PARSE_ERROR", "Could not parse DuckDB JSON output: " + err.message, {
        exitCode: EXIT_CODES.RUNTIME,
        fix: "Verify the query returns tabular rows and rerun.",
      });
    }

    const truncated = allRows.length > maxRows;
    const rows = truncated ? allRows.slice(0, maxRows) : allRows;
    const columns = rows.length > 0 && rows[0] && typeof rows[0] === "object" ? Object.keys(rows[0]) : [];

    return {
      ok: true,
      duckdb_version: probe.version,
      safe_mode: true,
      readonly: true,
      tables: declaredInputs.map((i) => ({ alias: i.alias, file: i.baseName, bytes: i.bytes })),
      columns,
      row_count: allRows.length,
      returned_rows: rows.length,
      truncated,
      max_rows: maxRows,
      duration_ms: runRes.durationMs,
      rows,
    };
  }, { prefix: "gskills-duckdb-" });
}

function formatHumanTable(res) {
  const lines = [
    "DuckDB read-only query (-safe, v" + res.duckdb_version + ") — " + res.returned_rows + " row(s)" + (res.truncated ? " (truncated from " + res.row_count + ")" : ""),
  ];
  if (res.columns.length && res.rows.length) {
    lines.push("| " + res.columns.join(" | ") + " |");
    lines.push("| " + res.columns.map(() => "---").join(" | ") + " |");
    for (const row of res.rows.slice(0, 50)) {
      lines.push("| " + res.columns.map((c) => String(row[c] ?? "")).join(" | ") + " |");
    }
    if (res.rows.length > 50) {
      lines.push("... (" + (res.rows.length - 50) + " more rows; use --json or --out for full output)");
    }
  }
  return lines.join("\n") + "\n";
}

const USAGE = [
  "Usage: node scripts/duckdb-run.mjs --sql <query> [options]",
  "  --sql <query>            Single read-only SQL statement (or --sql-file <file.sql>)",
  "  --input <[alias=]file>   Local CSV/TSV/Parquet/JSON/JSONL file (repeatable)",
  "  --db <file.duckdb>       Existing DuckDB file (opened -safe -readonly)",
  "  --max-rows <n>           Row cap (default 1000, max 50000)",
  "  --timeout-ms <ms>        Timeout in ms (default 30000, max 300000)",
  "  --memory-limit <size>    DuckDB memory cap (default 512MB)",
  "  --duckdb-bin <path>      Override duckdb executable path",
  "  --out <file> [--force]   Write JSON result atomically (no-clobber default)",
  "  --json | --selftest",
].join("\n");

function buildSelftestCases(duckdbBin = "duckdb") {
  return [
    {
      name: "refuses-dot-commands",
      run: async () => {
        for (const bad of [".shell id", "  .system uname", "SELECT 1;\n.output /tmp/x", "\t.read evil.sql"]) {
          let caught = null;
          try { validateReadOnlySql(bad); } catch (err) { caught = err; }
          if (!caught || caught.code !== "GSKILLS_DUCKDB_DOT_COMMAND") {
            return { ok: false, reason: "dot-command not refused: " + bad };
          }
        }
        return { ok: true };
      },
    },
    {
      name: "refuses-mutating-and-escape-sql",
      run: async () => {
        const badQueries = [
          "CREATE TABLE x(a INT)",
          "COPY (SELECT 1) TO '/tmp/out.csv'",
          "ATTACH '/tmp/x.db' AS x",
          "INSTALL httpfs",
          "LOAD httpfs",
          "SET enable_external_access = true",
          "SELECT 1; DROP TABLE t",
          "SELECT getenv('HOME')",
          "SELECT * FROM read_csv('https://example.com/a.csv')",
        ];
        for (const q of badQueries) {
          let caught = null;
          try { validateReadOnlySql(q); } catch (err) { caught = err; }
          if (!caught || caught.exitCode !== EXIT_CODES.USAGE) {
            return { ok: false, reason: "disallowed SQL not refused: " + q };
          }
        }
        return { ok: true };
      },
    },
    {
      name: "enforces-min-duckdb-version",
      run: async () => {
        let caught = null;
        try { assertDuckDbVersion("v1.1.3 19864453f7"); } catch (err) { caught = err; }
        if (!caught || caught.code !== "GSKILLS_DUCKDB_TOO_OLD" || caught.exitCode !== EXIT_CODES.UNAVAILABLE) {
          return { ok: false, reason: "expected GSKILLS_DUCKDB_TOO_OLD exit 4 for v1.1.3" };
        }
        if (assertDuckDbVersion("v1.2.0 5f5512b") !== "1.2.0") {
          return { ok: false, reason: "expected v1.2.0 accepted" };
        }
        if (assertDuckDbVersion("v2.0.1 8d78114") !== "2.0.1") {
          return { ok: false, reason: "expected v2.0.1 accepted" };
        }
        return { ok: true, detail: "min=" + MIN_DUCKDB_VERSION };
      },
    },
    {
      name: "argv-enforces-safe-mode-and-dash-c",
      run: async () => {
        const args = buildSafeQueryArgs({ dbPath: "/tmp/demo.duckdb", sql: "SELECT 1", memoryLimit: "256MB" });
        const initIdx = args.findIndex((a) => typeof a === "string" && a.includes("SET memory_limit = '256MB'"));
        const safeIdx = args.indexOf(".safe_mode");
        const cIdx = args.indexOf("-c");
        if (initIdx < 0 || safeIdx < 0 || cIdx < 0 || !(initIdx < safeIdx && safeIdx < cIdx) || !args.includes("-readonly") || !args.includes("-no-init")) {
          return { ok: false, reason: "missing required safe-mode/memory-limit args: " + JSON.stringify(args) };
        }
        return { ok: true };
      },
    },
    {
      name: "host-duckdb-live-query",
      run: async () => {
        const probeRes = await runSubprocess(duckdbBin, ["--version"], { timeoutMs: 5000, maxOutputBytes: 65536 });
        if (probeRes.spawnError === "ENOENT") {
          return { skipped: "host_binary_missing", reason: "duckdb binary not found on PATH" };
        }
        const live = await runDuckDbQuery({ sql: "SELECT 42 AS answer", duckdbBin });
        if (!live.ok || live.rows?.[0]?.answer !== 42) {
          return { ok: false, reason: "unexpected live query result" };
        }
        return { ok: true, detail: "duckdb=" + live.duckdb_version };
      },
    },
  ];
}

export async function runDuckDbCli(argv = process.argv.slice(2), opts = {}) {
  let binHint = "duckdb";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--duckdb-bin" && argv[i + 1]) binHint = argv[i + 1];
    else if (argv[i].startsWith("--duckdb-bin=")) binHint = argv[i].slice("--duckdb-bin=".length);
  }
  return runCli({
    skill: SKILL,
    prefix: "DUCKDB",
    argv,
    usage: USAGE,
    spec: {
      sql: { type: "string" },
      "sql-file": { type: "string" },
      input: { type: "multi", default: [] },
      db: { type: "string" },
      "max-rows": { type: "number", default: DEFAULT_MAX_ROWS },
      "timeout-ms": { type: "number", default: DEFAULT_TIMEOUT_MS },
      "memory-limit": { type: "string", default: DEFAULT_MEMORY_LIMIT },
      "max-output-bytes": { type: "number", default: DEFAULT_MAX_OUTPUT_BYTES },
      "max-input-bytes": { type: "number", default: DEFAULT_MAX_INPUT_BYTES },
      "duckdb-bin": { type: "string", default: "duckdb" },
      out: { type: "string" },
    },
    selftest: buildSelftestCases(binHint),
    stdout: opts.stdout,
    stderr: opts.stderr,
    traceDir: opts.traceDir,
    main: async ({ flags, positionals }) => {
      let queryText = flags.sql;
      if (flags["sql-file"]) {
        if (queryText) {
          throw duckdbError("USAGE", "Pass either --sql or --sql-file, not both.", {
            fix: "Remove one of --sql or --sql-file and rerun.",
          });
        }
        const absSqlFile = resolve(flags["sql-file"]);
        try {
          const realSqlFile = realpathSync(absSqlFile);
          const sst = lstatSync(realSqlFile);
          if (!sst.isFile()) {
            throw duckdbError("USAGE", "--sql-file must point to a regular file: " + flags["sql-file"], {
              fix: "Pass a regular .sql file path to --sql-file.",
              context: { path: absSqlFile },
            });
          }
          if (sst.size > MAX_SQL_FILE_BYTES) {
            throw duckdbError("INPUT_TOO_LARGE", "--sql-file exceeds " + MAX_SQL_FILE_BYTES + "-byte safety cap.", {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Keep SQL query files under 1 MiB.",
              context: { path: absSqlFile, bytes: sst.size, max_bytes: MAX_SQL_FILE_BYTES },
            });
          }
          queryText = readFileSync(realSqlFile, "utf8");
        } catch (err) {
          if (err instanceof SkillError) throw err;
          throw duckdbError("SQL_FILE_NOT_FOUND", "Could not read --sql-file: " + flags["sql-file"], {
            fix: "Verify the SQL file path exists and rerun.",
            context: { path: absSqlFile, code: err?.code },
          });
        }
      } else if (!queryText && positionals.length === 1) {
        queryText = positionals[0];
      }

      const result = await runDuckDbQuery({
        sql: queryText,
        db: flags.db,
        inputs: flags.input,
        duckdbBin: flags["duckdb-bin"],
        maxRows: flags["max-rows"],
        timeoutMs: flags["timeout-ms"],
        memoryLimit: flags["memory-limit"],
        maxOutputBytes: flags["max-output-bytes"],
        maxInputBytes: flags["max-input-bytes"],
      });

      if (flags.out) {
        writeJsonAtomic(flags.out, result, { force: flags.force, skill: SKILL, prefix: "DUCKDB" });
      }
      return { data: result, text: formatHumanTable(result), exitCode: EXIT_CODES.OK };
    },
  });
}

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runDuckDbCli();
  process.exit(code);
}
