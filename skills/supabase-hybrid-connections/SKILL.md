---
name: supabase-hybrid-connections
version: 1.0.0
description: |
  Fix GBrain or agent workers that stall on a Supabase database: pool
  timeouts, "too many clients", locks that expire, health checks that hang
  while Postgres looks fine. Counts every connection every process can open
  against the real limits, sends ordinary queries through the transaction
  pooler and keeps a small direct lane for locks, migrations and health
  checks, then proves the change with a load test before raising
  concurrency.
triggers:
  - "supabase connection pool timeouts"
  - "too many clients on supabase"
  - "gbrain workers stall on the database"
  - "should gbrain use the direct connection or the pooler"
  - "size the gbrain connection pools"
  - "supavisor 6543 or 5432"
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

Supabase gives you three ways in, and they behave differently:

- **Direct** (`db.<project>.supabase.co:5432`): a real Postgres session per
  connection. Session features work (advisory locks, `SET`, `LISTEN`,
  temporary tables). Each connection uses one of `max_connections`.
- **Session pooler** (`*.pooler.supabase.com:5432`): also one server
  connection per client session; the fallback when the machine can't reach
  the direct address (it is IPv6-only on most plans).
- **Transaction pooler** (`*.pooler.supabase.com:6543`): a server connection
  is lent for one transaction at a time, so many clients share few
  connections. Session state does not survive between transactions, and
  named prepared statements need turning off (GBrain does this on port 6543).

The usual answer for a long-running agent is both: ordinary, bursty queries
through the transaction pooler, and a small, capped direct lane for the
work that must never wait behind them: lock renewals, queue claims, health
checks, migrations. A bigger database raises the ceiling but doesn't stop a
burst of ordinary queries from starving the lock that keeps a worker alive.

GBrain already works this way: an ordinary pool (`GBRAIN_POOL_SIZE`, 10 by
default, and never below 6 for a long-running process such as `gbrain
serve`, `gbrain autopilot` or `gbrain jobs work`) plus a direct pool
(`GBRAIN_DIRECT_DATABASE_URL`, `GBRAIN_DIRECT_POOL_SIZE`) whose size follows
the command: up to 3 for long-running commands, 1 for a command that owns
writes or takes a lease (`sync`, `put`, `import`, …), none for the rest.
When no direct URL is set and the main URL is a Supabase pooler address,
GBrain derives the direct route on the pooler's session port (5432), so that
lane counts against the pooler, not the database. Its pool-sizing
section in `docs/ENGINES.md` is the reference; this skill is the procedure
for applying it to a real deployment.

## 1. Inventory, read only

Write down, without printing any password:

- The plan's compute size and `max_connections` (`show max_connections;`),
  and the pooler's pool size and client limit (Database settings page).
- Every URL in use, reduced to its lane. Pass the variable's name, never its
  value, so the address stays out of command lines and logs:
  `node <this skill's folder>/scripts/budget.mjs --redact-env DATABASE_URL GBRAIN_DIRECT_DATABASE_URL`
  prints scheme, host, port and database with the password and project id
  removed, and the lane.
- Every process that opens a pool, and how many copies can run at once:
  `gbrain serve`, `gbrain jobs work`, `gbrain autopilot`, `gbrain sync
  --watch`, cron jobs, one-off imports (and their `--workers`), a second
  machine, a deploy that overlaps the old one.
- Each one's pool size, direct pool size and which lane each uses, after
  GBrain's defaults (above) are applied.
- Any work that needs a session: advisory session locks, `LISTEN`, `SET`
  outside a transaction, temporary tables, `COPY`, DDL.

## 2. Prove each address works from where the process runs

From the same machine or container, with a short timeout: DNS, connect,
log in, `select 1` and its latency. An old belief that "direct doesn't
work here" is not evidence; test it. If direct really can't be reached, the
session pooler carries the small lane instead.

## 3. Count the budget

Put the inventory in a JSON file and run the calculator:

```json
{
  "max_connections": 60, "pooler_client_limit": 200, "pooler_pool_size": 15, "reserved": 10,
  "processes": [
    { "name": "gbrain serve", "count": 1, "pool": 10, "lane": "transaction-pool", "direct": 3 },
    { "name": "gbrain jobs work", "count": 2, "pool": 6, "lane": "transaction-pool", "direct": 3 },
    { "name": "nightly sync", "count": 1, "pool": 2, "lane": "transaction-pool", "direct": 1, "import_workers": 4 }
  ]
}
```

```bash
node <this skill's folder>/scripts/budget.mjs inventory.json   # exit 1 when it doesn't fit
```

It multiplies each pool by the number of copies (plus two per import
worker), adds the pooler's own server connections (the pool size applies to
each database role that connects through the pooler, so set
`"pooler_roles"` when more than one does) and the connections
Supabase keeps for itself (`reserved`), and keeps the three lanes apart. It
flags a plan above 70% of `max_connections`, session-pooler sessions over
the pooler's pool size (each holds a server connection), pooler clients over
the client limit, a long-running process with a pool under 6, a direct pool
bigger than the small lane needs, and any missing limit or value that isn't a
number, so a gap never reads as "fits". Set `"long_running": true` on a
process whose name doesn't say so. One quiet snapshot of
`pg_stat_activity` is not the peak; use the busiest hour you can see.

## 4. Route by what the work needs

| Work | Lane | Why |
|---|---|---|
| Reads, writes, search, short queue updates, bursty agent traffic | transaction pooler | short transactions, no session state, shares few connections |
| Lock renewals, queue claims, worker heartbeats | direct (or session pooler), capped at about 3 per process | must never wait behind a burst |
| Migrations, DDL, `COPY`, bulk maintenance | direct, one at a time | needs a session and a long timeout |
| Anything using `LISTEN`, `SET`, temporary tables, session advisory locks | direct or session pooler | breaks on a transaction pooler |

Direct is not where heavy work goes to be fast. Keep it small and paced.

## 5. Make the smallest change

1. Remove a stale setting that turns off a direct lane that now works
   (`GBRAIN_DISABLE_DIRECT_POOL=1`, an old override in a launcher script).
2. Use the project's own pooler address rather than a shared one.
3. Move only the session and control work to the small lane.
4. Lower `GBRAIN_POOL_SIZE` on one-shot commands, never below 6 on a
   long-running process; if it still doesn't fit, run fewer long-running
   processes (one shared `gbrain serve --http` instead of one per agent
   session) or raise the pooler's limit. `GBRAIN_MAX_CONNECTIONS` caps a
   sync's workers.
5. Leave worker concurrency where it is for the first test, and change one
   thing at a time.

Change settings where the deployment really reads them (its service file,
its platform's environment settings), say which restart applies them, and
ask before restarting anything.

## 6. Prove it under load before raising concurrency

Watch an hour of normal peak first; that costs nothing extra. Sending
synthetic jobs to production writes data and can call paid model providers,
so ask before doing it, prefer a staging copy, and keep it to the smallest
batch that shows the effect (about 100 jobs). Before,
during and after, record: jobs finished per minute; waiting, failed and
stuck jobs; lock renewal failures; health check latency; connections per
process (`pg_stat_activity` by `application_name`); pool wait timeouts;
query latency at p50 and p95; the oldest open transaction.

GBrain's HTTP health endpoint runs on the ordinary pool, so its latency
shows ordinary-pool pressure; lock renewals and heartbeats show the direct
lane. It passes when work keeps flowing, lock renewals and health checks stay
healthy during bursts, the connection count levels off below the budget,
and everything returns to normal afterwards. Only then raise concurrency,
one step at a time, repeating the same test.

## Symptoms

| You see | Usually | Check | Fix |
|---|---|---|---|
| worker alive, claims nothing, pool timeouts | control work queues behind ordinary work | pool wait time, renewal failures | give control work the small direct lane |
| direct works by hand, the service never uses it | an old setting disables it | the service's effective environment | remove the setting where it is defined |
| connections near the limit | pool size times copies was never counted | step 3 | smaller pools or fewer copies |
| fine at concurrency 1, stalls at 2 | long transactions hold the pool | oldest transaction, wait time | shorten them, pace the fan-out |
| odd bugs only through the pooler | session features over 6543 | the table in step 4 | move that work to a session lane |

## Report

1. The recommended routing in one paragraph.
2. Evidence: which addresses work, `max_connections`, peak use, the
   calculator's output.
3. A routing table: work, lane, pool cap, reason.
4. The exact changes, in order, each with how to undo it.
5. The load test and its result.
6. What is still uncertain.

Never print a password or a full connection string.

## Hardening notes

- **Fail-closed live probing without secret leaks:** Use `node <this skill's folder>/scripts/budget.mjs --probe-env DATABASE_URL GBRAIN_DIRECT_DATABASE_URL` (or `--probe-config <path>`) to test DNS, TCP/TLS connect, login, and `select 1` latency without placing connection strings on command lines; malformed-DSN errors redact credentials before printing to stderr.
- **Role multipliers and audience guard:** Account for per-role Supavisor pool multipliers and keep owner-only infrastructure diagnostics out of shared channels.
