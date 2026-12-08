import { describe, expect, test } from "bun:test";
import { checkAppendix } from "../../../skills/analysis-pdf-replication-appendix/scripts/check-appendix.mjs";

const F = "\u0060\u0060\u0060";
const full = [
  "# March orders", "Orders fell 3%.", "",
  "## Replication appendix", "Every number can be regenerated.", "**Access required:** read-only role on orders.", "**Snapshot date:** 2026-03-31.", "",
  "### Definitions", "| Field | What |", "|---|---|", "| completed_at | paid |", "**Outcome sensitivity:** created_at gives +12%.", "",
  "### Queries", F + "sql", "SELECT count(*) FROM orders WHERE status = 'paid';", F, "",
  "### Arithmetic", F + "text", "AVG_ORDER_VALUE = 38.5", "net = orders * AVG_ORDER_VALUE", F, "",
  "### Rebuild command", F + "bash", "node render-pdf.mjs a.md a.pdf", F, "",
  "### Drift and limits", "- March still settling.", "",
  "## Next section", "not part of it",
].join("\n");

describe("analysis-pdf-replication-appendix", () => {
  test("a complete appendix passes", () => {
    expect(checkAppendix(full)).toEqual({ ok: true, complete: true, missing: [], warnings: [] });
  });

  test("no appendix at all", () => {
    expect(checkAppendix("# Memo\nNumbers.").missing).toEqual(["the Replication appendix heading"]);
  });

  test("names each missing part", () => {
    const r = checkAppendix(full.replace("**Outcome sensitivity:** created_at gives +12%.", "").replace(/### Drift and limits[\s\S]*?## Next/, "## Next"));
    expect(r.complete).toBe(false);
    expect(r.missing).toContain("an Outcome sensitivity line under definitions");
    expect(r.missing).toContain("a section for drift and limits");
  });

  test("an elided query is missing, and missing constants are a warning", () => {
    const elided = checkAppendix(full.replace("SELECT count(*) FROM orders WHERE status = 'paid';", "SELECT ... -- similar to the above"));
    expect(elided.complete).toBe(false);
    expect(elided.missing[0]).toStartWith("query block 1 exactly as it ran");
    const r = checkAppendix(full.replace("AVG_ORDER_VALUE = 38.5", "avg = 38.5"));
    expect(r.complete).toBe(true);
    expect(r.warnings.length).toBe(1);
  });

  test("the snapshot date must be a real date", () => {
    expect(checkAppendix(full.replace("2026-03-31", "TBD")).missing[0]).toStartWith("a snapshot date");
    expect(checkAppendix(full.replace("2026-03-31", "March 31, 2026")).complete).toBe(true);
    expect(checkAppendix(full.replace("2026-03-31", "31 Mar 2026")).complete).toBe(true);
  });

  test("a query section without a code block is missing its query", () => {
    expect(checkAppendix(full.replace(/### Queries[\s\S]*?### Arithmetic/, "### Queries\nWe counted orders.\n\n### Arithmetic")).missing).toContain("at least one query in a code block");
  });

  test("hash comments inside fenced python/bash blocks do not truncate the appendix", () => {
    const py = full
      .replace("SELECT count(*) FROM orders WHERE status = 'paid';", "# Finding 1: paid orders\ndf.loc[..., \"orders\"].sum()")
      .replace("node render-pdf.mjs a.md a.pdf", "# render the PDF\nnode render-pdf.mjs a.md a.pdf");
    expect(checkAppendix(py)).toEqual({ ok: true, complete: true, missing: [], warnings: [] });
  });

  test("snapshot date validates the named Snapshot date line and calendar validity", () => {
    const tbdWithOtherDate = full.replace(
      "**Access required:** read-only role on orders.\n**Snapshot date:** 2026-03-31.",
      "**Access required:** read-only role granted 2026-01-15.\n**Snapshot date:** TBD."
    );
    expect(checkAppendix(tbdWithOtherDate).complete).toBe(false);
    expect(checkAppendix(full.replace("2026-03-31", "2026-02-31")).complete).toBe(false);
  });

  test("flags login URLs or hardcoded credentials inside query or rebuild blocks without echoing them", () => {
    const secret = ["pass", "word123"].join("");
    const withCred = full.replace("SELECT count(*) FROM orders WHERE status = 'paid';", "curl https://user:" + secret + "@db.example.com/q");
    const r = checkAppendix(withCred);
    expect(r.complete).toBe(false);
    expect(r.missing.some((m) => m.includes("credentials"))).toBe(true);
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  test("allows real todo table names, rejects empty/placeholder blocks, and scans header/prose for secrets", () => {
    const todoQuery = full.replace("SELECT count(*) FROM orders WHERE status = 'paid';", "SELECT count(*) FROM todo WHERE done = true;");
    expect(checkAppendix(todoQuery)).toEqual({ ok: true, complete: true, missing: [], warnings: [] });

    const emptyQuery = full.replace("SELECT count(*) FROM orders WHERE status = 'paid';", "-- just a comment");
    const rEmpty = checkAppendix(emptyQuery);
    expect(rEmpty.ok).toBe(false);
    expect(rEmpty.complete).toBe(false);

    const placeholderRebuild = full.replace("node render-pdf.mjs a.md a.pdf", "<renderer-cmd> a.md a.pdf");
    const rRebuild = checkAppendix(placeholderRebuild);
    expect(rRebuild.ok).toBe(false);
    expect(rRebuild.complete).toBe(false);

    const secret = ["super", "secret99"].join("");
    const headerCred = full.replace("read-only role on orders.", "postgres://admin:" + secret + "@db.example.com:5432/prod");
    const rHdr = checkAppendix(headerCred);
    expect(rHdr.ok).toBe(false);
    expect(rHdr.complete).toBe(false);
    expect(JSON.stringify(rHdr)).not.toContain(secret);

    // Secrets in subsection headings are flagged without echoing raw heading text
    const headingSecret = ["signed", "heading", "tok88"].join("");
    const withHeadingCred = full.replace("## Next section", "### Source https://s3.example.com/d?X-Amz-Signature=" + headingSecret + "\nNotes only.\n\n## Next section");
    const rSubHdr = checkAppendix(withHeadingCred);
    expect(rSubHdr.ok).toBe(false);
    expect(rSubHdr.missing.some((m) => m.includes("appendix heading at line"))).toBe(true);
    expect(JSON.stringify(rSubHdr)).not.toContain(headingSecret);
  });
});
