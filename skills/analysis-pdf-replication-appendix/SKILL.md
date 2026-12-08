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
  drift and known gaps. Appends it by default and checks it before delivery.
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

## When it applies

Append it without being asked to: analysis memos built on database, spreadsheet
or API queries; any PDF of findings going to other people; brain pages that
present counts, rates, percentiles or trends.

Skip it for narrative writing, meeting notes, personal memos and anything with
no data behind it.

This adds a section to a document the user asked you to write, so it needs no
permission. Editing a document someone else owns is different: propose the
appendix there instead.

## The six parts

Put them after the document's method section, or replace a thin one.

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

Every query that produced a number, copy-pasteable, in the order the findings
appear, each labelled by the finding it supports. Never paraphrase a query and
never write "similar to the above". Add the schema notes a replicator would get
wrong: what an enum value means, a join that is not the obvious one, a column
that does not exist although it sounds like it should.

```sql
-- Finding 1: completed orders by month
SELECT date_trunc('month', completed_at) AS month, count(*) AS orders
FROM orders
WHERE completed_at >= '2025-10-01' AND status = 'paid'
GROUP BY 1 ORDER BY 1;
```

Keep each query as it ran, from the start: log them while you work, because a
query retyped from memory is how appendices go wrong. Exact does not mean
secret: a connection string, password, token or signed link never goes in the
appendix. Name the database and role in the Access line, and where a query
filters on something private (a customer's email, an account number), show the
parameter (`WHERE customer_id = :customer_id`) and keep the real value in the
user's private notes.

### 4. The arithmetic

Queries give raw counts; documents contain derived figures. Show the
derivation, with every assumption as a named constant a reader can change.

```text
AVG_ORDER_VALUE   = 38.50     # March median, query 2
RETURN_RATE       = 0.06      # 2025 average, query 4
GROWTH_SCENARIO   = 0.05..0.10

net_revenue  = orders * AVG_ORDER_VALUE * (1 - RETURN_RATE)
next_quarter = net_revenue * 3 * (1 + GROWTH_SCENARIO)
```

Say which constant, if changed, changes the recommendation and not just the
number.

### 5. Rebuild command

The literal commands from source to a checked file:

```bash
node skills/render-pdf/scripts/render-pdf.mjs analysis/march-orders.md out/march-orders.pdf
```

Name the source of record (the Markdown file or brain page): the PDF is a
rendering of it, never the original.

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

```bash
node skills/analysis-pdf-replication-appendix/scripts/check-appendix.mjs analysis/march-orders.md
```

It finds the appendix and reports which of the six parts are missing, whether
there is an Outcome sensitivity line, at least one query block, a derivation
block, a rebuild command and a real snapshot date (not "TBD"), and counts a
query block that contains a placeholder like "..." or "similar to the above" as
missing. Exit 0 when complete,
3 when something is missing. It reads the file and changes nothing.

## On revision

Update the appendix in the same edit as the finding it supports. An appendix
that describes a superseded method is worse than none.

## Quality bar

- Could someone re-run this without asking anything?
- Does every headline number trace to a pasted query?
- Is the key definition named, with alternatives and their effect?
- Are derived figures shown as arithmetic over named constants?
- Is the rebuild command present and does it run?
- Are drift, gaps and retractions stated?
## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+). Use only for verifying or adding a structured replication appendix on an analytical PDF/report; not for full compendium export (`compendium-export`) or general prose redlines (`redline-diff`).
- **Structure & snapshot-date labels:** `node <this skill's folder>/scripts/check-appendix.mjs` checks required appendix sections, pasted SQL/methodology blocks, placeholder absence, and snapshot-date labels against the appendix header (rejecting symlinks or out-of-root paths); run the pasted queries to verify arithmetic and figure agreement.
- **No fabricated provenance:** Every reported statistic must cite an exact table/figure, script or query, input snapshot date, and verification command; mark unverifiable figures as unverified rather than estimating.
