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
});
