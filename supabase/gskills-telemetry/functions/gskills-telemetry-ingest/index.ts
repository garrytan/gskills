// gskills-telemetry-ingest: the only way into gskills' telemetry tables. It
// checks every field in validate.ts, then writes with the service role from
// its own environment. Deploy it with JWT verification off: gskills sends no
// key. See ../../README.md.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { handle, skillsOnMain } from "./validate.ts";

const supabase = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");

const moreSkills = skillsOnMain();

Deno.serve((req) => handle(req, async (name, args) => await supabase.rpc(name, args), Date.now(), moreSkills));
