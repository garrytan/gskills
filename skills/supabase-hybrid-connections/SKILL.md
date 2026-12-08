---
name: supabase-hybrid-connections
version: 1.0.0
description: |
  Diagnose and budget Supabase PostgreSQL connection pools across direct
  (:5432), Supavisor session pooler (:5432), and transaction pooler (:6543)
  lanes when GBrain or Postgres workers hit pool timeouts, max_connections
  exhaustion, expired locks, or stalled health checks. Counts every process
  pool and role multiplier against real limits and proves routing under load
  before raising concurrency.
triggers:
  - "supabase connection pool timeouts"
  - "supabase max_connections pooler exhausted"
  - "gbrain supabase pooler 6543 vs direct 5432"
  - "size gbrain supabase connection pools"
  - "supavisor 6543 vs 5432 connection budget"
  - "supabase pooler client limit exhausted"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
audience: owner
credentials:
  - provider: supabase_postgres
    kind: api_key
    scopes:
      - db:inspect
    mutating: false
    offline_capable: false
    via: direct
    env_fallback:
      - DATABASE_URL
      - GBRAIN_DIRECT_DATABASE_URL
---

# Supabase hybrid connections

Supabase exposes four endpoints across three lane behaviors:

- **Direct** (`db.<project>.supabase.co:5432`): a real Postgres session per
  connection. Session features work (advisory locks, `SET`, `LISTEN`,
  temporary tables). Each connection uses one of `max_connections`.
- **Session pooler** (`*.pooler.supabase.com:5432`): one server connection per
  client session; the fallback when the host cannot reach IPv6-only direct.
- **Transaction pooler — shared** (`*.pooler.supabase.com:6543`) and
  **dedicated PgBouncer** (`db.<project>.supabase.co:6543`): lends a server
  connection per transaction so high client counts share compact server slots. Session
  state does not survive between transactions and named prepared statements
  must be disabled (GBrain does this on port 6543). Note: dedicated pooler
  limits are set separately from shared Supavisor limits—use the actual active
  pooler's `pooler_pool_size` and `pooler_client_limit` in Step 3.

The usual design for long-running workers is hybrid: ordinary bursty queries
through the transaction pooler, plus a small, capped direct (or session-pool)
lane for control work that must never wait behind bursts—lock renewals, queue
claims, worker heartbeats, and migrations. A bigger database raises the ceiling
but will not stop an ordinary-query burst from starving a lock renewal.

GBrain implements this split: an ordinary pool (`GBRAIN_POOL_SIZE`, default
10, never below 6 for long-running GBrain processes such as `gbrain serve`,
`gbrain autopilot`, or `gbrain jobs work`) plus a direct pool
(`GBRAIN_DIRECT_DATABASE_URL`, `GBRAIN_DIRECT_POOL_SIZE`: up to 3 for
long-running commands, 1 for write/lease commands like `sync`/`put`/`import`,
none for read-only ones). **Important:** GBrain's HTTP health endpoint
(`/health?deep=1`) runs on the **ordinary pool** (so its latency detects
transaction-pooler pressure), whereas lock renewals and worker heartbeats use
the **small direct lane**. When no direct URL is set and the main URL uses a
Supabase pooler host, GBrain derives the direct route on the pooler's session
port (5432), counting against the pooler rather than direct `max_connections`.
See the GBrain repository's `docs/ENGINES.md` for reference defaults; this
skill is the operational procedure. (For query-plan tuning or host CPU limits rather than connection-pool
starvation, address those before changing pool routing.)

## Prerequisites

- **Node 20.11+ (or Bun):** `<this skill's folder>/scripts/budget.mjs` is
  self-contained (Node built-ins only) and runs standalone for any Postgres
  inventory from any working directory. Catalog metadata marks
  `brain_mode: required` because Steps 1 and 6 include GBrain CLI health checks.
- **GBrain CLI** (for GBrain deployments: `gbrain engine status`, `gbrain jobs`)
  and **`psql`** on the runtime host for Step 2 probes.
- **Owner-only (`audience: owner`):** changing live DB routing or restarting
  services requires the deployment owner's explicit approval.

## 1. Inventory, read only

Collect without ever printing a password or raw connection string:

- **Discover the effective GBrain route first** (GBrain honors
  `GBRAIN_DATABASE_URL` ahead of `DATABASE_URL`, ignores cwd `.env` for
  `DATABASE_URL`, and otherwise reads `database_url` from
  `~/.gbrain/config.json`): run `gbrain engine status --json` (or
  `gbrain doctor`, which redact secrets; never dump raw service environments —
  inspect systemd/launchd unit env **names only**, e.g.
  `systemctl show -p Environment <unit> | tr ' ' '\n' | cut -d= -f1`) and
  redact DSNs by **variable name only** (never pass expanded URLs):

```bash
node "<this skill's folder>/scripts/budget.mjs" --redact-env GBRAIN_DATABASE_URL DATABASE_URL GBRAIN_DIRECT_DATABASE_URL
```

- Collect compute tier's `max_connections`, active pooler `pooler_pool_size`
  (or separate `session_pooler_pool_size` and `transaction_pooler_pool_size`
  when session and transaction poolers are configured independently),
  **`pooler_roles`** (exact number of active database roles sharing the pooler
  — never leave implicit because Supavisor allocates `pooler_pool_size` per
  role), `pooler_client_limit`, and Supabase `reserved` count from Database
  settings.
- List every process that opens a pool and peak simultaneous copies (including
  overlapping deploys, cron jobs, secondary machines, and `--workers` on
  imports), plus each process's ordinary pool, direct pool, and lane.
- List any work requiring session state (`LISTEN`, `SET`, temp tables, session
  advisory locks, `COPY`, DDL).

## 2. Prove each address works from the runtime host

From the actual machine or container where workers run, verify DNS, TLS/login,
`max_connections`, and `select 1` latency using `budget.mjs --probe-env` or
`--probe-config`. **Never** run an unguarded inline `new URL(raw)` (Node's
uncaught `ERR_INVALID_URL` prints `input: "<raw DSN with password>"` to
stderr) and never put a password-bearing DSN in `psql` argv. `budget.mjs`
uses its fail-closed parser, strips IPv6 brackets from `PGHOST`, omits ORM
query parameters, passes credentials only through `PG*` env vars, and prints
the redacted lane plus `latency_ms`:

```bash
# Probe a named env var (exits 2 cleanly without echoing any URL/password on parse failure):
node "<this skill's folder>/scripts/budget.mjs" --probe-env GBRAIN_DATABASE_URL

# Probe ~/.gbrain/config.json database_url directly when no env var is set:
node "<this skill's folder>/scripts/budget.mjs" --probe-config
```

Re-run `--probe-env` with `DATABASE_URL` or `GBRAIN_DIRECT_DATABASE_URL` as
applicable.
Do not assume "direct doesn't work here"—test it. If direct IPv6 truly fails,
route the small control lane over the session pooler
(`"direct_lane": "session-pool"`), never over `transaction-pool`.

## 3. Run the connection budget

Write a JSON inventory and check it with `budget.mjs`. Each `import_workers`
entry adds **2 ordinary-lane connections** per worker (so total ordinary-lane
connections for a row are `count * (pool + import_workers * 2)`):

```json
{
  "max_connections": 60,
  "pooler_client_limit": 200,
  "pooler_pool_size": 15,
  "pooler_roles": 1,
  "reserved": 10,
  "target_share": 0.7,
  "processes": [
    { "name": "gbrain serve", "count": 1, "pool": 10, "lane": "transaction-pool", "direct": 3, "direct_lane": "direct" },
    { "name": "gbrain jobs work", "count": 2, "pool": 6, "lane": "transaction-pool", "direct": 3, "direct_lane": "session-pool" },
    { "name": "nightly sync", "count": 1, "pool": 2, "lane": "transaction-pool", "direct": 1, "import_workers": 4 }
  ]
}
```

```bash
node "<this skill's folder>/scripts/budget.mjs" inventory.json   # exit 0 = fits, exit 1 = over budget / invalid design, exit 2 = unreadable/bad CLI
```

`budget.mjs` enforces strict nonnegative whole integers (rejecting arrays,
objects, booleans, and fractional counts), requires `processes`, `reserved`,
`max_connections`, and pooler limits whenever a pooler lane is used, rejects
`direct_lane: "transaction-pool"` when `direct > 0`, rejects blank strings, enforces an unbypassable `pool >= 6` floor on
long-running GBrain processes (`min_pool` cannot lower it; non-GBrain Postgres
workers with `"gbrain": false` or non-GBrain names are not forced to 6), flags
direct pools over 3, counts `pooler_roles`, and catches session-pool +
transaction-pool starvation. Use peak-hour counts, not one quiet `pg_stat_activity` read.

## 4. Route by what the work needs

| Work | Lane | Why |
|---|---|---|
| Reads, writes, search, short queue updates, HTTP `/health?deep=1`, bursty traffic | transaction pooler (6543) | short transactions, no session state, shares few connections; health latency surfaces pool pressure |
| Lock renewals, queue claims, worker heartbeats | direct (5432) or session pooler (5432), capped at `<= 3`/process | must never wait behind a burst |
| Migrations, DDL, `COPY`, bulk maintenance | direct (5432), one at a time | needs session + long timeout |
| `LISTEN`, `SET`, temp tables, session advisory locks | direct or session pooler (5432) | breaks on transaction pooler |

## 5. Propose the smallest change (ask before changing live config or restarting)

Editing service files, platform env vars, or Supabase pooler settings persists
and can immediately trigger a managed-platform redeploy. **Show the exact ordered changes with each undo step first, and wait for the
deployment owner's explicit approval (`audience: owner`) before editing any
live deployment setting or restarting any service:**

1. Remove a stale override blocking a verified working direct lane
   (`GBRAIN_DISABLE_DIRECT_POOL=1`).
2. Use the project's own pooler address rather than a shared one.
3. Route only session/control work onto the small direct/session lane.
4. Lower `GBRAIN_POOL_SIZE` on one-shot commands (never below 6 on a
   long-running GBrain process); if still over budget, consolidate long-running
   processes (one shared `gbrain serve --http`) or raise limits.
   `GBRAIN_MAX_CONNECTIONS` caps a sync's workers.
5. Keep worker concurrency unchanged for the first test; change one variable at
   a time.

## 6. Prove it under load before raising concurrency

Observe an hour of normal peak first (zero extra cost). Because synthetic jobs
against production can write data and call paid models, ask before running
synthetic load, prefer staging, and cap at ~100 jobs. Record before, during,
and after using concrete queries (passing credentials via env as in Step 2):

- **Connections by client & oldest open transaction (SQL):**
  `select application_name, state, count(*) from pg_stat_activity group by 1, 2 order by 3 desc;`
  and `select pid, application_name, now() - xact_start as age, state from pg_stat_activity where xact_start is not null order by age desc limit 10;`
- **Queue depth & job throughput (GBrain):** `gbrain jobs status --json` (or `gbrain jobs list --json`) for jobs/min, waiting, failed, stuck jobs, and lock renewal failures.
- **Ordinary-pool health latency (GBrain):** `curl -fsS -w ' time=%{time_total}s\n' "http://127.0.0.1:<port>/health?deep=1"` (inspecting pool diagnostic codes and p50/p95 latency).

Raise concurrency only one step at a time after all metrics hold cleanly below
budget.

## Symptoms

| You see | Usually | Check | Fix |
|---|---|---|---|
| worker alive, claims nothing, pool timeouts | control work queues behind ordinary work | pool wait time, renewal failures | give control work the small direct lane |
| direct works by hand, service never uses it | stale env override disables it | effective service env | remove override where defined (on approval) |
| connections near limit | `pool * copies` wasn't summed | Step 3 | smaller pools or fewer copies |
| fine at concurrency 1, stalls at 2 | long transactions hold pool | oldest `xact_start`, wait time | shorten transactions, pace fan-out |
| odd bugs only via pooler | session features over 6543 | Step 4 table | move session work to 5432 |

## Report

1. Recommended routing in one paragraph.
2. Evidence: verified redacted addresses, `max_connections`, peak use, `budget.mjs` output.
3. Routing table (work, lane, pool cap, reason).
4. Exact ordered changes, each with its undo step.
5. Load test and result.
6. What remains uncertain.

Never print a password or full connection string.
