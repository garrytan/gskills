---
name: analysis-pdf-replication-appendix
version: 1.0.0
description: |
  Every document whose conclusions rest on data queries (an analysis memo, a
  PDF of findings, a brain page with tables of counts or rates) ends with a
  Replication Appendix that lets someone else regenerate every number: what
  access and snapshot date it needs, the field or threshold choice that
  mattered and how the answer moves without it, the exact queries, the
  arithmetic with its assumptions as named constants, the rebuild command, and
  drift and known gaps. Appends it when authoring or revising formal
  query-derived deliverables and checks it before delivery. Not for plain PDF
  rendering without query derivations (render-pdf), exporting an already-approved
  pack unchanged (compendium-export), or prose claim verification (fact-check,
  citation-gate).
triggers:
  - "replication appendix"
  - "make this analysis reproducible"
  - "add the queries to the memo"
  - "how would someone rebuild these numbers"
tools:
  - exec
  - read
  - write
mutating: true
proactive: event
---

# Replication appendix for data analysis

Any document whose conclusions rest on data ends with a working recipe, not a
citation list. The test: someone with an agent and the same data access can
regenerate the document end to end from the appendix alone, without asking the
author anything. If a reader would have to ask "which column?", "pulled when?"
or "how do I rebuild the PDF?", the appendix has failed.

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness). Requires Node.js 20.11+ only to run the bundled validator script.

## When it applies

Append it when authoring or revising formal deliverables whose conclusions rest
on queries: analysis memos built on database, spreadsheet, or API queries; PDFs
of quantitative findings going to other people; and formal analytical reports
with tables of counts, rates, percentiles, or trends.

Skip it for narrative writing, meeting notes, personal scratch notes, and
export-only requests on an already-approved document (preserve an existing
appendix unchanged during `compendium-export`).

Confirm with the user before replacing an existing method section, editing a
document someone else owns, or appending a full appendix to a lightweight quick
note.

## The six parts

Place the appendix after the method section (or confirm before replacing a thin
one). Use one heading level below the appendix heading (for example `###` under
`## Replication appendix`) so the automated checker locates every part.

### 1. Header: what you can do with it

```markdown
## Replication appendix

Every number in this document can be regenerated from this appendix.

**Access required:** read access to the `orders` table in the shop database
(read-only role), and Python 3.11 with pandas.
**Snapshot date:** 2026-03-31. Live data will not reproduce exactly after this
date; see Drift and limits.
```

### 2. Definitions, and the choice that mattered

Most analyses turn on one column, filter or threshold. Name it, name the
alternatives, and say what happens to the headline if someone picks differently.

```markdown
### Definitions

| Field | What it is | Why chosen or rejected |
|---|---|---|
| `orders.completed_at` | when payment cleared | **Used.** Matches revenue reporting. |
| `orders.created_at` | when the cart was opened | Rejected; counts abandoned carts. |
| `customers.first_order_id` | first purchase marker | Used to split new and returning. |

**Outcome sensitivity:** counting by `created_at` instead raises March
orders from 4,210 to 5,930 and turns the month-on-month change from -3% to +12%.
A replication that changes the date column will not match.
```

Always include an **Outcome sensitivity** line.

### 3. The exact queries

Include every query that produced a number, copy-pasteable, in the order the
findings appear, each labelled by the finding it supports. Never paraphrase a
query and never write "similar to the above". Add schema notes a replicator
would get wrong (enum meanings, non-obvious joins, missing columns).

````markdown
### Queries

```sql
-- Finding 1: completed orders by month
SELECT date_trunc('month', completed_at) AS month, count(*) AS orders
FROM orders
WHERE completed_at >= '2025-10-01' AND status = 'paid'
GROUP BY 1 ORDER BY 1;
```
````

Log each query as it runs—never retype from memory. Strip secrets: never put a
connection string, password, token, or signed link in the appendix. Name the
database and role in the Access line, and parameterize private filters
(`WHERE customer_id = :customer_id`) while keeping real values in private notes.

### 4. The arithmetic

Queries give raw counts; documents contain derived figures. Show the
derivation, with every assumption as a named constant a reader can change. Make
sure the constant matches the operation (use arithmetic mean—or sum actual order
totals—to reconstruct revenue; if you intentionally substitute a median, label
the output a scenario estimate).

````markdown
### Arithmetic

```text
MEAN_ORDER_VALUE  = 38.50     # March arithmetic mean over paid orders, query 2
RETURN_RATE       = 0.06      # 2025 average, query 4
GROWTH_SCENARIO   = 0.05..0.10

net_revenue  = orders * MEAN_ORDER_VALUE * (1 - RETURN_RATE)
next_quarter = net_revenue * 3 * (1 + GROWTH_SCENARIO)
```
````

Say which constant, if changed, changes the recommendation and not just the
number.

### 5. Rebuild command

Record the exact source of record (the Markdown file or note) and the literal
command using whichever renderer produced the deliverable (for example
`pandoc --pdf-engine=typst`, `weasyprint`, Quarto, or your project's build script):

````markdown
### Rebuild command

Source of record: `analysis/march-orders.md` (the PDF is a rendered output,
never the original).

```bash
pandoc analysis/march-orders.md --from=gfm --standalone --pdf-engine=typst -o out/march-orders.pdf
```
````

### 6. Drift and limits

What changes on a re-run and what the analysis cannot see:

```markdown
### Drift and limits

- **Open periods move.** March was still settling refunds at the snapshot;
  re-running after 2026-04-15 gives slightly different counts.
- **Coverage gaps.** `first_order_id` is only filled from 2025-06 onward, so
  the new-versus-returning split starts there.
- **What this cannot see.** Orders placed through the marketplace partner are
  not in this table.
- **Withdrawn claims.** Anything retracted between versions, and why.
```

## Check it before delivery

Resolve the bundled validator relative to this skill's installed directory
(never assume the repository root is your working directory):

```bash
node "<this-skill-dir>/scripts/check-appendix.mjs" analysis/march-orders.md
```

Contract checked under `## Replication appendix` (with credential scanning across the header and every subsection):
- Header (before the first sub-heading): an `Access` line and a calendar-valid `Snapshot date` (ISO `YYYY-MM-DD`, `D Mon YYYY`, `Mon D, YYYY`, or `M/D/YYYY`)
- Definitions: heading matching `definition`, `signal`, or `field` + an `Outcome sensitivity` line
- Queries: heading matching `quer` + at least one non-empty fenced code block with executable content and no elided placeholders or credentials
- Arithmetic: heading matching `arithmetic`, `derivation`, `pseudocode`, or `calculation` + fenced block (warns if no `UPPER_CASE = value` constant)
- Rebuild: heading matching `rebuild`, `regenerat`, or `render` + non-empty fenced block with a literal command (no placeholders or credentials)
- Drift: heading matching `drift`, `limit`, or `gap`

Exit codes: `0` complete; `3` missing parts or detected credentials/placeholders;
`2` usage error; `1` file read error. The script is strictly read-only.

## On revision

Update the appendix in the same edit as the finding it supports. An appendix
that describes a superseded method is worse than none.

## Quality bar

- Could someone re-run this without asking anything?
- Does every headline number trace to a pasted query?
- Is the key definition named, with alternatives and their effect?
- Are derived figures shown as valid arithmetic over named constants?
- Is the rebuild command present and does it match the actual renderer used?
- Are drift, gaps and retractions stated, with zero leaked secrets or PII?
