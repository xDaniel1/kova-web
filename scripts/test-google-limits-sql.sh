#!/usr/bin/env bash
# Checks the Google proxy migration against a throwaway local Postgres (needs initdb, pg_ctl and
# psql on PATH). Nothing touches the Supabase project. Run: bash scripts/test-google-limits-sql.sh
set -euo pipefail
export LC_ALL=C LANG=C  # macOS: Postgres refuses to start without a valid locale
MIGRATION="$(cd "$(dirname "$0")/.." && pwd)/supabase/migrations/20261128120000_google_proxy_cache_and_limits.sql"
DIR="$(mktemp -d)"
PORT="${PGTEST_PORT:-55439}"
trap 'pg_ctl -D "$DIR/db" stop -m immediate >/dev/null 2>&1 || true; [ -n "${KEEP:-}" ] || rm -rf "$DIR"' EXIT
initdb -D "$DIR/db" -U postgres -A trust >/dev/null 2>&1
pg_ctl -D "$DIR/db" -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -l "$DIR/log" -w start >/dev/null || { cat "$DIR/log"; exit 1; }
P() { psql -h 127.0.0.1 -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
fail() { echo "FAIL: $*"; exit 1; }
check() { [ "$2" = "$3" ] || fail "$1: expected '$3', got '$2'"; echo "ok - $1"; }
# The verdict part of google_reserve_daily's '<verdict>:<YYYYMMDD>'.
R() { echo "split_part(google_reserve_daily($1), ':', 1)"; }
counts() { P -c "select string_agg(count::text, ',' order by bucket) from google_counters where bucket like '$1';"; }

# Roles as on Supabase: service_role bypasses row-level security; no default table grants.
P -c "create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to service_role, anon, authenticated;"
P -f "$MIGRATION" >/dev/null
P -f "$MIGRATION" >/dev/null 2>&1 || fail "migration is not re-runnable"
echo "ok - migration applies twice"
TODAY="$(P -c "select to_char(now() at time zone 'utc', 'YYYYMMDD');")"

check "per-minute IP limit" "$(P -c "select string_agg(google_take_ip('a', 2)::text, ',') from generate_series(1,3);")" "true,true,false"
check "reservations report their UTC day" "$(P -c "select google_reserve_daily('d', 1, 10, 10);")" "ok:$TODAY"
P -c "delete from google_counters;"
# The read-only budget check: right at the edge, and it never writes.
P -c "select google_reserve_daily('f', 75, 100, 1000);" >/dev/null
check "budget check: fits exactly at the IP budget" "$(P -c "select google_budget_fits('f', 25, 100, 1000);")" "ok"
check "budget check: one mill over the IP budget" "$(P -c "select google_budget_fits('f', 26, 100, 1000);")" "ip"
check "budget check: over the global budget" "$(P -c "select google_budget_fits('g', 26, 1000, 100);")" "daily"
check "budget check: a new caller with no row yet" "$(P -c "select google_budget_fits('new', 25, 100, 1000);")" "ok"
check "budget check reserves nothing" "$(P -c "select string_agg(count::text, ',' order by bucket) from google_counters where bucket like '%day%';")" "75,75"
P -c "set role anon; select google_budget_fits('a',1,1,1);" >/dev/null 2>&1 && fail "anon can call google_budget_fits"
P -c "delete from google_counters;"
check "IP and global budgets" \
  "$(P -c "select concat_ws(',', $(R "'x',25,50,100"), $(R "'x',25,50,100"), $(R "'x',25,50,100"), $(R "'y',25,50,100"), $(R "'y',25,50,100"), $(R "'z',25,50,100"));")" \
  "ok,half,ip,ok,ok,daily"
check "a refused reservation gives the IP share back" "$(counts 'ipday:z:%')" "0"

P -c "delete from google_counters;"
check "the 50% alert is sent once a day, even after a refund and a second crossing" \
  "$(P -c "select concat_ws(',', $(R "'h',30,1000,100"), $(R "'h',30,1000,100"));")" "ok,half"
P -c "select google_release_daily('h', 30, '$TODAY');" >/dev/null
check "a release gives spend back to the IP and the day" "$(counts '%day%')" "30,30"
check "  ...and crossing half again sends no second alert" "$(P -c "select $(R "'h',30,1000,100");")" "ok"
P -c "select google_release_daily('h', 500, '$TODAY');" >/dev/null
check "a release never goes below zero" "$(counts '%day%')" "0,0"
P -c "select google_release_daily('h', 1, 'x; drop table google_counters');" >/dev/null 2>&1 && fail "release accepted a malformed day"
echo "ok - release refuses a malformed day"

P -c "delete from google_counters;"
P -c "insert into google_counters (bucket, count, expires_at) values ('day:20000101', 100, now() + interval '1 day'), ('ipday:r:20000101', 100, now() + interval '1 day'), ('day:$TODAY', 70, now() + interval '1 day'), ('ipday:r:$TODAY', 70, now() + interval '1 day');"
P -c "select google_release_daily('r', 25, '20000101');" >/dev/null
check "a refund after UTC midnight goes to the reservation's day, not today" "$(counts '%day%')" "75,70,75,70" # day:old, day:today, ipday:old, ipday:today

P -c "delete from google_counters;"
for i in $(seq 1 40); do P -c "select $(R "'ip$((i % 8))', 7, 1000, 175");" & done > "$DIR/concurrent"; wait
check "40 concurrent reservations against a 25-call budget" "$(sed "s/half/ok/" "$DIR/concurrent" | sort | uniq -c | awk '{print $2"="$1}' | sort | paste -sd, -)" "daily=15,ok=25"
check "IP shares match the global total" "$(P -c "select (select sum(count) from google_counters where bucket like 'ipday:%') = (select count from google_counters where bucket like 'day:%');")" "t"

# Reservations and refunds at once, on the same rows: must neither deadlock nor drift.
P -c "delete from google_counters;"
P -c "insert into google_counters (bucket, count, expires_at) values ('ipday:m:$TODAY', 500, now() + interval '1 day'), ('day:$TODAY', 500, now() + interval '1 day');"
pids=()
for i in $(seq 1 30); do
  P -c "select google_reserve_daily('m', 5, 100000, 100000);" >/dev/null 2>>"$DIR/mixed.err" & pids+=($!)
  P -c "select google_release_daily('m', 5, '$TODAY');" >/dev/null 2>>"$DIR/mixed.err" & pids+=($!)
done
failed=0
for p in "${pids[@]}"; do wait "$p" || failed=$((failed + 1)); done
[ -s "$DIR/mixed.err" ] && cat "$DIR/mixed.err"
[ "$failed" -eq 0 ] || fail "$failed concurrent reserve/release calls failed (deadlock?)"
grep -q "deadlock detected" "$DIR/log" && fail "Postgres logged a deadlock"
check "60 concurrent reserves and releases leave both rows equal and unchanged" "$(counts '%day%')" "500,500"

P -c "set role anon; select google_reserve_daily('a',1,1,1);" >/dev/null 2>&1 && fail "anon can call google_reserve_daily"
P -c "set role anon; select google_release_daily('a',1,'$TODAY');" >/dev/null 2>&1 && fail "anon can call google_release_daily"
P -c "set role anon; select * from google_cache;" >/dev/null 2>&1 && fail "anon can read google_cache"
P -c "set role authenticated; select * from google_counters;" >/dev/null 2>&1 && fail "authenticated can read google_counters"
echo "ok - anon and authenticated are refused"
check "service_role can call the limits" "$(P -c "set role service_role; select google_take_ip('s', 5);")" "t"
# The edge function uses the cache table directly, as service_role, with no default privileges.
P -c "set role service_role; insert into google_cache (key, route, body, expires_at) values (repeat('a', 64), 'search', '{\"id\": \"x\"}', now() + interval '1 day');
      update google_cache set body = '{\"id\": \"y\"}' where key = repeat('a', 64);" >/dev/null || fail "service_role can't write google_cache"
check "service_role can read the cache" "$(P -c "set role service_role; select body->>'id' from google_cache where key = repeat('a', 64) and expires_at > now();")" "y"
P -c "set role service_role; delete from google_cache where key = repeat('a', 64);" >/dev/null || fail "service_role can't delete from google_cache"
echo "all checks passed"
