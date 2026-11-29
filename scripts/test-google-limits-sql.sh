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

P -c "create role anon; create role authenticated; create role service_role; grant usage on schema public to service_role;"
P -f "$MIGRATION" >/dev/null
P -f "$MIGRATION" >/dev/null 2>&1 || fail "migration is not re-runnable"
echo "ok - migration applies twice"

check "per-minute IP limit" "$(P -c "select string_agg(google_take_ip('a', 2)::text, ',') from generate_series(1,3);")" "true,true,false"
check "IP and global budgets" \
  "$(P -c "select concat_ws(',', google_reserve_daily('x',25,50,100), google_reserve_daily('x',25,50,100), google_reserve_daily('x',25,50,100), google_reserve_daily('y',25,50,100), google_reserve_daily('y',25,50,100), google_reserve_daily('z',25,50,100));")" \
  "ok,half,ip,ok,ok,daily"
check "a refused reservation gives the IP share back" "$(P -c "select count from google_counters where bucket like 'ipday:z:%';")" "0"

P -c "delete from google_counters;"
check "the reservation crossing half the budget says so" "$(P -c "select concat_ws(',', google_reserve_daily('h',30,1000,100), google_reserve_daily('h',30,1000,100), google_reserve_daily('h',30,1000,100));")" "ok,half,ok"
P -c "select google_release_daily('h', 30);" >/dev/null
check "a release gives spend back to the IP and the day" "$(P -c "select string_agg(count::text, ',' order by bucket) from google_counters where bucket like '%day%';")" "60,60"
P -c "select google_release_daily('h', 500);" >/dev/null
check "a release never goes below zero" "$(P -c "select string_agg(count::text, ',' order by bucket) from google_counters where bucket like '%day%';")" "0,0"
P -c "delete from google_counters;"
for i in $(seq 1 40); do P -c "select google_reserve_daily('ip$((i % 8))', 7, 1000, 175);" & done > "$DIR/concurrent"; wait
check "40 concurrent reservations against a 25-call budget" "$(sed "s/half/ok/" "$DIR/concurrent" | sort | uniq -c | awk '{print $2"="$1}' | sort | paste -sd, -)" "daily=15,ok=25"
check "IP shares match the global total" "$(P -c "select (select sum(count) from google_counters where bucket like 'ipday:%') = (select count from google_counters where bucket like 'day:%');")" "t"

P -c "set role anon; select google_reserve_daily('a',1,1,1);" >/dev/null 2>&1 && fail "anon can call google_reserve_daily"
P -c "set role anon; select google_release_daily('a',1);" >/dev/null 2>&1 && fail "anon can call google_release_daily"
P -c "set role anon; select * from google_cache;" >/dev/null 2>&1 && fail "anon can read google_cache"
P -c "set role authenticated; select * from google_counters;" >/dev/null 2>&1 && fail "authenticated can read google_counters"
echo "ok - anon and authenticated are refused"
check "service_role can call the limits" "$(P -c "set role service_role; select google_take_ip('s', 5);")" "t"
echo "all checks passed"
