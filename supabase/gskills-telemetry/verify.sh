#!/usr/bin/env bash
# Checks the deployed backend: the public key and a signed-in user are refused
# everything, a test event is stored, a name off the list is dropped, and forget
# answers. It stores two rows marked test and deletes one of them.
#
#   GSKILLS_TELEMETRY_URL=https://<project>.supabase.co \
#   GSKILLS_TELEMETRY_KEY=<the project's publishable key> \
#   GSKILLS_VERIFY_AUTH_JWT=<a signed-in user's JWT, optional> \
#   bash supabase/gskills-telemetry/verify.sh
#
# Without the JWT the signed-in checks are skipped and it ends INCOMPLETE with
# exit 2. curl reads the key and the JWT from a file only you can read, so
# neither is printed or shows in a process list.
set -uo pipefail

URL="${GSKILLS_TELEMETRY_URL:-}"
KEY="${GSKILLS_TELEMETRY_KEY:-}"
JWT="${GSKILLS_VERIFY_AUTH_JWT:-}"
if [ -z "$URL" ] || [ -z "$KEY" ]; then
  echo "verify.sh: set GSKILLS_TELEMETRY_URL and GSKILLS_TELEMETRY_KEY (the publishable key)" >&2
  exit 2
fi
FN="$URL/functions/v1/gskills-telemetry-ingest"

umask 077
DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT
printf 'apikey: %s\nAuthorization: Bearer %s\n' "$KEY" "$KEY" > "$DIR/anon"
[ -n "$JWT" ] && printf 'apikey: %s\nAuthorization: Bearer %s\n' "$KEY" "$JWT" > "$DIR/authenticated"
PASS=0; FAIL=0

check() { # <label> <text the answer must hold> <curl arguments...>
  local label="$1" want="$2" got; shift 2
  got="$(curl -s --max-time 15 -H 'Content-Type: application/json' "$@" 2>/dev/null || true)"
  if printf '%s' "$got" | grep -qF -- "$want"; then echo "PASS $label"; PASS=$((PASS + 1))
  else echo "FAIL $label: $(printf '%s' "$got" | head -c 200)"; FAIL=$((FAIL + 1)); fi
}

NOBODY=00000000-0000-4000-8000-000000000000
refused() { # <role>
  local h="@$DIR/$1" t
  for t in gskills_telemetry_events gskills_telemetry_daily; do
    check "$1 select $t" '"42501"' -H "$h" "$URL/rest/v1/$t?limit=1"
    check "$1 insert $t" '"42501"' -H "$h" -d '{"day":"2000-01-01"}' "$URL/rest/v1/$t"
    check "$1 update $t" '"42501"' -H "$h" -X PATCH -d '{"day":"2000-01-01"}' "$URL/rest/v1/$t?day=eq.1999-01-01"
    check "$1 delete $t" '"42501"' -H "$h" -X DELETE "$URL/rest/v1/$t?day=eq.1999-01-01"
  done
  check "$1 call ingest" '"42501"' -H "$h" -d '{"p_rows":[],"p_max_requests":0,"p_max_rows":0}' "$URL/rest/v1/rpc/gskills_telemetry_ingest"
  check "$1 call forget" '"42501"' -H "$h" -d "{\"p_installation_id\":\"$NOBODY\"}" "$URL/rest/v1/rpc/gskills_telemetry_forget"
  check "$1 call prune" '"42501"' -H "$h" -d '{}' "$URL/rest/v1/rpc/gskills_telemetry_prune"
}

refused anon
[ -n "$JWT" ] && refused authenticated

# gskills sends no key at all, so these don't either.
TODAY="$(date -u +%Y-%m-%d)"
check "a test event is stored, without a key" '"accepted":1' -d "{\"v\":1,\"test\":true,\"tier\":\"anonymous\",\"os\":\"other\",\"arch\":\"other\",\"events\":[{\"day\":\"$TODAY\",\"version\":null,\"event\":\"install\",\"ok\":true}]}" "$FN"
check "a skill name off the list is dropped" '"accepted":0' -d "{\"v\":1,\"test\":true,\"tier\":\"anonymous\",\"events\":[{\"day\":\"$TODAY\",\"version\":null,\"event\":\"skills\",\"counts\":{\"not-a-gskills-skill\":1}}]}" "$FN"
check "a row with an ID is stored" '"accepted":1' -d "{\"v\":1,\"test\":true,\"tier\":\"community\",\"id\":\"$NOBODY\",\"os\":\"other\",\"arch\":\"other\",\"events\":[{\"day\":\"$TODAY\",\"version\":null,\"event\":\"install\",\"ok\":true}]}" "$FN"
check "forget deletes it" '"forgotten":true' -d "{\"forget\":\"$NOBODY\"}" "$FN"

if [ "$FAIL" -gt 0 ]; then echo "VERDICT: FAIL pass=$PASS fail=$FAIL"; exit 1; fi
if [ -z "$JWT" ]; then echo "VERDICT: INCOMPLETE pass=$PASS (signed-in checks skipped)"; exit 2; fi
echo "VERDICT: PASS pass=$PASS"
