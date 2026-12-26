-- gskills' own telemetry tables, in the Supabase project it shares with gstack
-- and gbrain. The S prefix keeps this file apart from their numbered files.
--
-- Rules this file keeps:
--   * Every object is gskills_-prefixed. Nothing here reads or changes an
--     object of gstack or gbrain.
--   * The public key and signed-in users get nothing: row level security is on
--     with no policy, and every privilege is revoked. Only service_role, which
--     the gskills-telemetry-ingest function holds, reads or writes.
--   * No free text. Every column is a fixed choice, a release number, a day, a
--     yes or no, or counts whose names the function checked against a list.
--   * Only the day a row arrived is stored, and no address of the sender.
--   * Rows are deleted after 90 days.
--
-- Apply it as the project owner. It is one transaction and safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS public.gskills_telemetry_events (
  row_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  received_on DATE NOT NULL DEFAULT (now() AT TIME ZONE 'utc')::date,
  day DATE NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('anonymous', 'community')),
  installation_id UUID CHECK ((tier = 'community') = (installation_id IS NOT NULL)),
  event TEXT NOT NULL CHECK (event IN ('install', 'update', 'doctor', 'skills')),
  version TEXT CHECK (version ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$'),
  os TEXT NOT NULL CHECK (os IN ('linux', 'darwin', 'win32', 'freebsd', 'other')),
  arch TEXT NOT NULL CHECK (arch IN ('x64', 'arm64', 'other')),
  ok BOOLEAN CHECK ((event IN ('install', 'update')) = (ok IS NOT NULL)),
  from_version TEXT CHECK (from_version IS NULL OR (event = 'update' AND from_version ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$')),
  to_version TEXT CHECK (to_version IS NULL OR (event = 'update' AND to_version ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$')),
  result TEXT CHECK (result IN ('pass', 'warn', 'fail')),
  skill_counts JSONB CHECK (jsonb_typeof(skill_counts) = 'object'),
  test BOOLEAN NOT NULL DEFAULT false,
  CHECK ((event = 'doctor') = (result IS NOT NULL)),
  CHECK ((event = 'skills') = (skill_counts IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS gskills_telemetry_events_received_idx ON public.gskills_telemetry_events (received_on);
CREATE INDEX IF NOT EXISTS gskills_telemetry_events_installation_idx ON public.gskills_telemetry_events (installation_id) WHERE installation_id IS NOT NULL;

-- Accepted requests and rows per UTC day, and the requests turned away.
CREATE TABLE IF NOT EXISTS public.gskills_telemetry_daily (
  day DATE PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  rows_accepted INTEGER NOT NULL DEFAULT 0,
  refused INTEGER NOT NULL DEFAULT 0
);

CREATE OR REPLACE FUNCTION public.gskills_telemetry_prune()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  n INTEGER;
BEGIN
  DELETE FROM public.gskills_telemetry_events WHERE received_on < (now() AT TIME ZONE 'utc')::date - 90;
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM public.gskills_telemetry_daily WHERE day < (now() AT TIME ZONE 'utc')::date - 90;
  RETURN n;
END
$$;

-- Stores one request, or returns -1 and stores nothing when today's ceiling is
-- reached. The first accepted request of a day also deletes rows over 90 days
-- old, so they go even where pg_cron is off.
CREATE OR REPLACE FUNCTION public.gskills_telemetry_ingest(p_rows JSONB, p_max_requests INTEGER, p_max_rows INTEGER)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  today DATE := (now() AT TIME ZONE 'utc')::date;
  n INTEGER := jsonb_array_length(p_rows);
  sent_today INTEGER;
BEGIN
  INSERT INTO public.gskills_telemetry_daily (day) VALUES (today) ON CONFLICT (day) DO NOTHING;
  UPDATE public.gskills_telemetry_daily
     SET requests = requests + 1, rows_accepted = rows_accepted + n
   WHERE day = today AND requests < p_max_requests AND rows_accepted + n <= p_max_rows
  RETURNING requests INTO sent_today;
  IF sent_today IS NULL THEN
    UPDATE public.gskills_telemetry_daily SET refused = refused + 1 WHERE day = today;
    RETURN -1;
  END IF;
  INSERT INTO public.gskills_telemetry_events
    (day, tier, installation_id, event, version, os, arch, ok, from_version, to_version, result, skill_counts, test)
  SELECT r.day, r.tier, r.installation_id, r.event, r.version, r.os, r.arch, r.ok, r.from_version, r.to_version, r.result, r.skill_counts, coalesce(r.test, false)
    FROM jsonb_populate_recordset(NULL::public.gskills_telemetry_events, p_rows) AS r;
  IF sent_today = 1 THEN PERFORM public.gskills_telemetry_prune(); END IF;
  RETURN n;
END
$$;

-- gskills telemetry forget: deletes every row of one community install.
CREATE OR REPLACE FUNCTION public.gskills_telemetry_forget(p_installation_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  n INTEGER;
BEGIN
  DELETE FROM public.gskills_telemetry_events WHERE installation_id = p_installation_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

ALTER TABLE public.gskills_telemetry_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gskills_telemetry_daily ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.gskills_telemetry_events, public.gskills_telemetry_daily FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.gskills_telemetry_events_row_id_seq FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.gskills_telemetry_prune(), public.gskills_telemetry_ingest(JSONB, INTEGER, INTEGER), public.gskills_telemetry_forget(UUID) FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.gskills_telemetry_events, public.gskills_telemetry_daily TO service_role;
GRANT EXECUTE ON FUNCTION public.gskills_telemetry_prune(), public.gskills_telemetry_ingest(JSONB, INTEGER, INTEGER), public.gskills_telemetry_forget(UUID) TO service_role;

-- The daily deletion, where the project has pg_cron. Scheduling the same name
-- again replaces the job.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('gskills-telemetry-prune', '23 4 * * *', 'SELECT public.gskills_telemetry_prune()');
  END IF;
END
$$;

COMMIT;
