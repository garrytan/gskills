# gskills telemetry backend

The [usage counts](../../docs/telemetry.md) of people who turned them on land here: one Supabase edge function and the SQL behind it, in the Supabase project gskills shares with gstack and gbrain. Everything here is `gskills_`-prefixed, and nothing here reads or changes an object of theirs.

| File | What it is |
|---|---|
| [lib/install/telemetry-lists.json](../../lib/install/telemetry-lists.json) | Every fixed list a field is checked against, with the names of gskills' own skills. The client, the function and the SQL use the same lists; `node tools/telemetry/build.mjs` writes the copies, and [test/telemetry](../../test/telemetry/backend.test.mjs) fails when they differ. |
| `migrations/S001_gskills_telemetry.sql` | Two tables, and the functions that store a request, forget an install and delete old rows. |
| `functions/gskills-telemetry-ingest/` | The only way in. `validate.ts` holds every check and the whole request handler; `index.ts` connects it to the database. |
| `verify.sh` | Checks the deployed backend. |

## Who can do what

- The project's public key and signed-in users can't read or write either table or call any function here: row level security is on with no policy, and every privilege is revoked.
- Only `service_role`, which the function holds in its own environment, reads and writes.
- gskills sends no key. Anyone can send the function a made-up report, so treat the counts as a lead to check, not as proof.
- The function stores no address of the sender and logs nothing. The day a row arrived is the only time in it.

## The daily ceiling

The function takes 20,000 requests and 200,000 rows a UTC day, for all senders together, and answers 429 above that. An install sends at most one request a day. The ceiling caps what is stored, not what someone sends: Supabase counts a call before this code runs. Refused requests are counted in `gskills_telemetry_daily.refused`, so a full day doesn't look like a quiet one. Forget requests aren't under the ceiling.

## Applying it

1. Run `migrations/S001_gskills_telemetry.sql` as the project owner, with psql or in the dashboard's SQL editor. It is one transaction and safe to run twice.
2. Deploy the function with JWT verification off: `supabase functions deploy gskills-telemetry-ingest --no-verify-jwt`. In the dashboard editor, include both `index.ts` and `validate.ts`, and turn "Enforce JWT verification" off. With it on, every report is refused, because gskills sends no key.
3. Run `verify.sh` with a signed-in user's JWT and keep its `VERDICT:` line. Without the JWT it ends `INCOMPLETE` with exit 2.
4. Check that old rows go. As the project owner:

```sql
INSERT INTO public.gskills_telemetry_events (received_on, day, tier, event, os, arch, ok, test)
VALUES ((now() AT TIME ZONE 'utc')::date - 91, '2000-01-01', 'anonymous', 'install', 'other', 'other', true, true);
SELECT public.gskills_telemetry_prune();
SELECT count(*) FROM public.gskills_telemetry_events WHERE day = '2000-01-01';
SELECT jobname, schedule FROM cron.job WHERE jobname = 'gskills-telemetry-prune';
```

The count must be 0. The last line works only where pg_cron is on. Without pg_cron, the first report of each day deletes old rows, so also run `SELECT public.gskills_telemetry_prune();` by hand if reports ever stop.

To take the backend away again, delete the function, unschedule `gskills-telemetry-prune` and drop the two tables and three functions. Clients then keep their counts at most a week, and nothing else changes for them.

## Reading it

```sql
SELECT version, count(*) FILTER (WHERE ok) AS worked, count(*) FILTER (WHERE NOT ok) AS failed
FROM public.gskills_telemetry_events WHERE event = 'update' AND NOT test GROUP BY version ORDER BY version;

SELECT s.key AS skill, sum(s.value::int) AS uses
FROM public.gskills_telemetry_events, jsonb_each_text(skill_counts) AS s WHERE NOT test GROUP BY 1 ORDER BY 2 DESC;
```

## Changing it

A new field or list value is a new `S00N` file plus the same change in the lists. A new skill needs only `node tools/telemetry/build.mjs`: no SQL, and no deployment. When a report names a skill the function doesn't have, it reads the names in [lib/install/telemetry-lists.json](../../lib/install/telemetry-lists.json) from this repository's public `main`, at most once an hour. Nothing else comes from there, each name's shape and length are checked, and more than 1,000 names are refused. When GitHub is slow or its answer is odd, the function goes on after a second with the names it was deployed with. Deploy the SQL first, then the function, then the client.
