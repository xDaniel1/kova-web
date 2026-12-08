#!/usr/bin/env bash
# Checks the bucket migration (per-user/install/IP/global spend) and the client_errors hardening
# against a throwaway local Postgres (needs initdb, pg_ctl and psql on PATH). Nothing touches the
# Supabase project. Run: bash scripts/test-google-buckets-sql.sh
set -euo pipefail
export LC_ALL=C LANG=C
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="$ROOT/supabase/migrations/20261128120000_google_proxy_cache_and_limits.sql"
BUCKETS="$ROOT/supabase/migrations/20261205120000_google_proxy_buckets.sql"
ERRORS="$ROOT/supabase/migrations/20261205130000_client_errors_hardening.sql"
HELPERS="$ROOT/supabase/migrations/20261205160000_google_row_helpers_revoke.sql"
DIR="$(mktemp -d)"
PORT="${PGTEST_PORT:-55440}"
trap 'pg_ctl -D "$DIR/db" stop -m immediate >/dev/null 2>&1 || true; [ -n "${KEEP:-}" ] || rm -rf "$DIR"' EXIT
initdb -D "$DIR/db" -U postgres -A trust >/dev/null 2>&1
pg_ctl -D "$DIR/db" -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -l "$DIR/log" -w start >/dev/null || { cat "$DIR/log"; exit 1; }
P() { psql -h 127.0.0.1 -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
fail() { echo "FAIL: $*"; exit 1; }
check() { [ "$2" = "$3" ] || fail "$1: expected '$3', got '$2'"; echo "ok - $1"; }
H() { printf '%s' "$1" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64; } # a 64-hex id, like the function's HMACs
IP1="ip:$(H a)"; IP2="ip:$(H b)"; U1="user:$(H u1)"; I1="install:$(H i1)"; X1="anonx:$(H a)"
keys() { local IFS=,; echo "array['$(echo "$*" | sed "s/,/','/g")']"; }
# google_reserve verdict without the day
R() { echo "split_part(google_reserve($1), ':', 1)"; }
# Today's spend in a bucket, read from the row google_row maps it to ('global' and 'ip:' share the
# previous version's 'day:'/'ipday:' rows).
spend() { P -c "select coalesce((select count from google_counters where bucket = google_row('$1', to_char(now() at time zone 'utc', 'YYYYMMDD'))), 0);"; }
CLEAR() { P -c "delete from google_counters where bucket like 'spend:%' or bucket like 'day:%' or bucket like 'ipday:%';"; }

P -c "create role anon; create role authenticated; create role service_role bypassrls; grant usage on schema public to service_role, anon, authenticated;"
P -f "$BASE" >/dev/null
# One ledger: the previous version (google_reserve_daily, still serving until every old instance has
# drained) and this one reserve against the same 'day:'/'ipday:' rows, so neither reopens budget the
# other already spent, and no point-in-time copy is needed.
TODAY0="$(P -c "select to_char(now() at time zone 'utc', 'YYYYMMDD');")"
P -c "insert into google_counters (bucket, count, expires_at, alerted) values ('day:$TODAY0', 600, now() + interval '1 day', true), ('ipday:$(H a):$TODAY0', 250, now() + interval '1 day', false);"
P -f "$BUCKETS" >/dev/null
P -f "$HELPERS" >/dev/null
check "the bucket helpers are not callable by API roles" "$(P -c "select string_agg(has_function_privilege(r, f, 'execute')::text, ',' order by r, f) from unnest(array['anon','authenticated']) r, unnest(array['public.google_row(text,text)','public.google_row_rank(text)']) f;")" "false,false,false,false"
check "  ...while the bucket functions that use them still work for service_role" "$(P -c "set role service_role; select split_part(google_fits(array['spend:helpers-check'], array[1000], 1)::text, ':', 1);")" "0"
check "the previous version's spend today is this version's spend (no copy)" "$(spend global),$(spend "$IP1"),$(P -c "select count(*) from google_counters where bucket like 'spend:%';")" "600,250,0"
check "  ...and the 50% alert it already sent is not sent again" "$(P -c "select $(R "$(keys global "$IP1"), array[1000,1000], 10, 1000");")" "ok"
check "a new reservation lands in the old rows" "$(P -c "select count from google_counters where bucket = 'day:$TODAY0';"),$(P -c "select count from google_counters where bucket = 'ipday:$(H a):$TODAY0';")" "610,260"
check "the old version sees new spend: it refuses what no longer fits" "$(P -c "select split_part(google_reserve_daily('$(H a)', 400, 1000, 1000), ':', 1);")" "daily"
check "  ...and the new version sees old spend" "$(P -c "select split_part(google_reserve_daily('$(H a)', 300, 1000, 1000), ':', 1)")$(P -c "select ','||$(R "$(keys global "$IP1"), array[1000,1000], 100, 1000");")" "ok,over1"
check "old and new together stop at the one budget" "$(spend global)" "910"
check "a release by either version gives back to the same rows" "$(P -c "select google_release_daily('$(H a)', 300, '$TODAY0');" >/dev/null; P -c "select google_release(array['global','$IP1'], 10, '$TODAY0');" >/dev/null; spend global),$(spend "$IP1")" "600,250"
# Lock contention: old and new callers on the same network, interleaved, 9 mills each, global 450.
# Both lock the 'ipday:' row before the 'day:' row, so none deadlocks (Postgres would abort one with
# 40P01) and together they never pass the budget.
CLEAR
for i in $(seq 1 60); do
  if [ $((i % 2)) = 0 ]; then P -c "select google_reserve_daily('$(H m)', 9, 100000, 450);" 2>&1 &
  else P -c "select google_reserve(array['user:$(H "m$i")','global','ip:$(H m)'], array[100000,450,100000], 9, 450);" 2>&1 & fi
done > "$DIR/mixed"; wait
check "mixed old/new callers never deadlock" "$(grep -c 'deadlock\|ERROR' "$DIR/mixed" || true)" "0"
check "  ...and never overshoot the shared budget" "$(spend global),$(spend "ip:$(H m)")" "450,450"
check "  ...and exactly 50 got through" "$(grep -c '^ok\|^half' "$DIR/mixed")" "50"
check "the one-time copy of an earlier draft is gone" "$(P -c "select count(*) from pg_proc where proname = 'google_carry_legacy_spend';")" "0"
P -f "$BUCKETS" >/dev/null 2>&1 || fail "bucket migration is not re-runnable"
check "  ...and re-running the migration changes no spend" "$(spend global)" "450"
CLEAR
P -f "$BUCKETS" >/dev/null 2>&1 || fail "bucket migration is not re-runnable"
echo "ok - bucket migration applies twice"
TODAY="$(P -c "select to_char(now() at time zone 'utc', 'YYYYMMDD');")"

check "per-minute limit per key" "$(P -c "select string_agg(google_take_minute('$IP1', 2)::text, ',') from generate_series(1,3);")" "true,true,false"
check "users have their own minute count" "$(P -c "select google_take_minute('$U1', 2)::text;")" "true"
P -c "select google_take_minute('ip:raw-address', 2);" >/dev/null 2>&1 && fail "take_minute accepted a raw key"
echo "ok - take_minute refuses a key that isn't kind:hmac"
V1="ipv:$(H a)"
check "Auth lookups have their own minute quota" "$(P -c "select string_agg(google_take_minute('$V1', 2)::text, ',') from generate_series(1,3);")" "true,true,false"

check "a reservation reports its UTC day" "$(P -c "select google_reserve($(keys global "$IP1"), array[100,50], 10, 100);")" "ok:$TODAY"
check "  ...and is counted in every bucket" "$(spend global),$(spend "$IP1")" "10,10"
CLEAR

check "a full Gemini reservation can exceed one dollar without clipping" "$(P -c "select $(R "$(keys global "$U1"), array[2000,2000], 1600, 2000");"),$(spend global)" "half,1600"
CLEAR

# Order: global, anon, ip, user/install, anonx (the handler order). Budgets: 100, 60, 100, 40.
B="$(keys global anon "$IP1" "$X1"), array[100,60,100,40]"
check "the smallest bucket refuses first and names its position (anonx = 4)" \
  "$(P -c "select concat_ws(',', $(R "$B, 20, 100"), $(R "$B, 20, 100"), $(R "$B, 20, 100"));")" "ok,ok,over4"
check "  ...and a refused call reserves nothing anywhere" "$(spend global),$(spend anon),$(spend "$IP1"),$(spend "$X1")" "40,40,40,40"
check "a refused call with a fresh install id creates no counter row" \
  "$(P -c "select google_reserve(array['global','install:$(H fresh)'], array[40,100], 1, 1000) like 'over1:%', (select count(*) from google_counters where bucket like 'spend:install:%');")" "t|0"
check "another network's anonx bucket is separate" "$(P -c "select $(R "$(keys global anon "$IP2" "anonx:$(H b)"), array[100,60,50,40], 20, 1000");")" "ok"
check "the anonymous share stops anonymous callers (anon = 2)" "$(P -c "select $(R "$(keys global anon "ip:$(H c)"), array[100,60,50], 10, 1000");")" "over2"
check "  ...while a signed-in caller (no anon bucket) still fits" "$(P -c "select $(R "$(keys global "ip:$(H c)" "$U1"), array[100,50,40], 10, 1000");")" "ok"
CLEAR

check "the 50% alert is sent once a day" "$(P -c "select concat_ws(',', $(R "$(keys global "$IP1"), array[100,100], 30, 100"), $(R "$(keys global "$IP1"), array[100,100], 30, 100"), $(R "$(keys global "$IP1"), array[100,100], 30, 100"));")" "ok,half,ok"
P -c "select google_release($(keys global "$IP1"), 30, '$TODAY');" >/dev/null
check "a release gives spend back to every bucket" "$(spend global),$(spend "$IP1")" "60,60"
P -c "select google_release($(keys global "$IP1"), 999, '$TODAY');" >/dev/null
check "a release never goes below zero" "$(spend global),$(spend "$IP1")" "0,0"
P -c "select google_release($(keys global), 1, 'x; drop table google_counters');" >/dev/null 2>&1 && fail "release accepted a malformed day"
echo "ok - release refuses a malformed day"

CLEAR
UI1="ipu:$(H a)"
check "signed-in users' network bucket (ipu) is accepted and separate from the anonymous one" \
  "$(P -c "select $(R "$(keys global "$UI1" "$U1"), array[100,100,100], 10, 1000");"),$(spend "$UI1"),$(spend "$IP1")" "ok,10,0"
P -c "select google_charge($(keys global "$UI1" "$U1"), 95, '$TODAY');" >/dev/null
check "a charge records real spend, even past a budget" "$(spend global),$(spend "$UI1"),$(spend "$U1")" "105,105,105"
check "  ...and later reservations see it" "$(P -c "select $(R "$(keys global "$UI1" "$U1"), array[100,1000,1000], 1, 1000");")" "over1"
P -c "select google_release($(keys global), 4, '$TODAY');" >/dev/null
check "  ...and releasing another call's unused reservation can't bring it back under the cap" "$(P -c "select $(R "$(keys global "$UI1" "$U1"), array[100,1000,1000], 1, 1000");")" "over1"
P -c "select google_charge($(keys "ip:raw"), 1, '$TODAY');" >/dev/null 2>&1 && fail "charge accepted a raw key"
P -c "select google_charge($(keys global), 0, '$TODAY');" >/dev/null 2>&1 && fail "charge accepted zero"
P -c "select google_charge($(keys global), 1, 'bad');" >/dev/null 2>&1 && fail "charge accepted a malformed day"
P -c "select google_charge($(keys global global), 1, '$TODAY');" >/dev/null 2>&1 && fail "charge accepted a repeated key"
echo "ok - google_charge refuses raw keys, zero, malformed days and repeated keys"
check "only the service role may charge" "$(P -c "select has_function_privilege('anon', 'google_charge(text[], integer, text)', 'execute')::text || ',' || has_function_privilege('service_role', 'google_charge(text[], integer, text)', 'execute')::text;")" "false,true"
CLEAR

check "fits: 0 when everything fits" "$(P -c "select google_fits($(keys global "$IP1"), array[100,50], 50);")" "0"
P -c "select google_reserve($(keys global "$IP1"), array[100,50], 40, 100);" >/dev/null
check "fits: names the first full bucket" "$(P -c "select google_fits($(keys global "$IP1"), array[100,50], 11);")" "2"
check "fits reserves nothing" "$(spend global)" "40"

for bad in "array['global','global'], array[1,1], 1, 1" "array['global'], array[1,2], 1, 1" "array['ip:x'], array[1], 1, 1" "array['global'], array[1], 0, 1" "array['global'], array[1], 100001, 1" "array[]::text[], array[]::int[], 1, 1"; do
  P -c "select google_reserve($bad);" >/dev/null 2>&1 && fail "google_reserve accepted ($bad)"
done
echo "ok - google_reserve refuses duplicate, mismatched, raw or out-of-range input"

CLEAR
# 40 concurrent callers over 8 IPs, 7 mills each, global 175: exactly 25 fit, never more.
for i in $(seq 1 40); do P -c "select google_reserve(array['global','ip:$(H "c$((i % 8))")'], array[175,1000], 7, 175);" & done > "$DIR/concurrent"; wait
check "concurrent callers never overshoot the global budget" "$(spend global)" "175"
check "  ...and exactly 25 got through" "$(grep -c '^ok\|^half' "$DIR/concurrent")" "25"

for f in "google_take_minute('$IP1',1)" "google_reserve(array['global'],array[1],1,1)" "google_release(array['global'],1,'$TODAY')" "google_fits(array['global'],array[1],1)"; do
  P -c "set role anon; select $f;" >/dev/null 2>&1 && fail "anon can call $f"
  P -c "set role authenticated; select $f;" >/dev/null 2>&1 && fail "authenticated can call $f"
done
echo "ok - only service_role can call the bucket functions"

# ── client_errors ──────────────────────────────────────────────────────────────────────────────
P <<'SQL' >/dev/null
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to anon, authenticated;
create function public.is_admin() returns boolean language sql stable as $$ select false $$;
insert into auth.users values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222');
SQL
P -f "$ROOT/supabase/client_errors.sql" >/dev/null 2>&1 || true # the reference shape (policies may already exist)
P -c "drop table public.client_errors cascade;"
# The table as first created by hand, then the hardening migration on top.
P <<'SQL' >/dev/null
create table public.client_errors (
    id bigint generated always as identity primary key, app text not null default 'web', message text not null,
    stack text, url text, user_agent text, user_id uuid references auth.users (id) on delete set null,
    created_at timestamptz not null default now());
alter table public.client_errors enable row level security;
create policy "Anyone can file an error report" on public.client_errors for insert to anon, authenticated
    with check (length(message) <= 2000 and (stack is null or length(stack) <= 8000));
grant insert on public.client_errors to anon, authenticated;
insert into public.client_errors (app, message, user_id) values ('legacy-app', repeat('x', 3000), '22222222-2222-2222-2222-222222222222');
SQL
P -f "$ERRORS" >/dev/null
P -f "$ERRORS" >/dev/null 2>&1 || fail "client_errors migration is not re-runnable"
COUNTED="$ROOT/supabase/migrations/20261205170000_client_errors_count_accepted.sql"
P -f "$COUNTED" >/dev/null
P -f "$COUNTED" >/dev/null 2>&1 || fail "client_errors count-accepted migration is not re-runnable"
echo "ok - client_errors migration applies over old rows, twice"
AS() { echo "set role $1; select set_config('request.jwt.claim.sub', '$2', false);"; }
ins() { P -c "$(AS "$1" "$2") insert into public.client_errors ($3) values ($4);" >/dev/null 2>&1; }
ins anon "" "app, message" "'web', 'boom'" || fail "anon can't file a plain report"
ins authenticated 11111111-1111-1111-1111-111111111111 "app, message, user_id" "'ios', 'boom', '11111111-1111-1111-1111-111111111111'" || fail "a user can't file as themselves"
ins authenticated 11111111-1111-1111-1111-111111111111 "app, message, user_id" "'web', 'boom', null" || fail "a user can't file without an id"
echo "ok - reports as yourself (or nobody) are accepted"
ins authenticated 11111111-1111-1111-1111-111111111111 "app, message, user_id" "'web', 'boom', '22222222-2222-2222-2222-222222222222'" && fail "a user filed as someone else"
ins anon "" "app, message, user_id" "'web', 'boom', '11111111-1111-1111-1111-111111111111'" && fail "anon filed as a user"
ins anon "" "app, message" "'evil', 'boom'" && fail "an unknown app was accepted"
ins anon "" "app, message" "'web', ''" && fail "an empty message was accepted"
ins anon "" "app, message" "'web', repeat('x', 2001)" && fail "a 2001-character message was accepted"
ins anon "" "app, message, url" "'web', 'x', repeat('u', 2049)" && fail "a long url was accepted"
ins anon "" "app, message, user_agent" "'web', 'x', repeat('a', 513)" && fail "a long user agent was accepted"
ins anon "" "app, message, created_at" "'web', 'x', '2000-01-01'" && fail "a caller set created_at"
P -c "$(AS anon '') select count(*) from public.client_errors;" >/dev/null 2>&1 && fail "anon can read reports"
check "old rows were brought within the limits" "$(P -c "select app || ':' || length(message) from public.client_errors where user_id = '22222222-2222-2222-2222-222222222222';")" "other:2000"
P -c "delete from auth.users where id = '22222222-2222-2222-2222-222222222222';" >/dev/null || fail "deleting a user who filed an old report failed"
echo "ok - deleting a user who filed an old (normalized) report works"
echo "ok - other ids, unknown apps, oversize text, extra columns and reads are refused"
# Ingestion quota.
U3=33333333-3333-3333-3333-333333333333; P -c "insert into auth.users values ('$U3');"
# Summed over every row, so a run that crosses a UTC minute (or day) boundary still adds up. Each
# insert loop below is one statement, so one transaction with one now(): it counts in one minute.
CDAY() { P -c "select coalesce(sum(count), 0) from google_counters where bucket like 'cerr:day:%';"; }
CMIN() { P -c "select coalesce(sum(count), 0) from google_counters where bucket like 'cerr:min:%';"; }
DAY0="$(CDAY)"; MIN0="$(CMIN)"
P -c "$(AS authenticated $U3) do \$\$ begin for i in 1..25 loop insert into public.client_errors (app, message, user_id) values ('web', 'loop', '$U3'); end loop; end \$\$;" >/dev/null
check "a signed-in user's reports stop at 20 a minute (the rest are dropped, not errors)" "$(P -c "select count(*) from public.client_errors where user_id = '$U3';")" "20"
check "  ...and only the 20 accepted count toward the shared minute and day quotas" "$(( $(CMIN) - MIN0 )),$(( $(CDAY) - DAY0 )),$(P -c "select count from google_counters where bucket like 'cerr:user:$U3:%';")" "20,20,20"
P -c "$(AS anon '') do \$\$ begin for i in 1..150 loop insert into public.client_errors (app, message) values ('web', 'flood'); end loop; end \$\$;" >/dev/null
check "everyone together stops at 120 reports a minute" "$(P -c "select (select max(count) from google_counters where bucket like 'cerr:min:%') = 120 and (select count(*) from public.client_errors where message = 'flood') between 1 and 120;")" "t"
check "  ...and the day quota counts only the accepted ones" "$(( $(CDAY) - DAY0 ))" "$(( $(CMIN) - MIN0 ))"
# Fill and insert in ONE transaction: now() (and so the day the trigger counts in) is the same for
# both, so a run across UTC midnight can't put the report in a fresh day's row.
P -c "begin; insert into google_counters (bucket, count, expires_at) values ('cerr:day:' || to_char(now() at time zone 'utc', 'YYYYMMDD'), 20000, now() + interval '2 days') on conflict (bucket) do update set count = 20000; delete from google_counters where bucket like 'cerr:min:%'; $(AS anon '') insert into public.client_errors (app, message) values ('web', 'after the daily cap'); commit;" >/dev/null
check "  ...and 20,000 a day" "$(P -c "select count(*) from public.client_errors where message = 'after the daily cap';")" "0"
check "callers can't run the quota function or read its counters" "$(P -c "select has_function_privilege('anon', 'public.client_errors_quota()', 'execute')::text;")" "false"
# ── sync_snapshots: newest write wins ─────────────────────────────────────────────────────────
P -c "create table public.sync_snapshots (user_id uuid primary key, favorites jsonb not null default '[]', recents jsonb not null default '[]', updated_at timestamptz not null);"
VERSIONS="$ROOT/supabase/migrations/20261205140000_sync_snapshots_version.sql"
ENFORCE="$ROOT/supabase/after-mobile/20261205150000_sync_snapshots_newest_wins.sql"
U1ID=11111111-1111-1111-1111-111111111111
# Step 1 (with the web): versions only, nothing refused, so today's mobile apps keep working.
P -f "$VERSIONS" >/dev/null
P -f "$VERSIONS" >/dev/null 2>&1 || fail "sync_snapshots version migration is not re-runnable"
V() { P -c "select coalesce((select version || ':' || (favorites->>0) from public.sync_snapshots where user_id = '$U1ID'), 'none');"; }
P -c "insert into public.sync_snapshots (user_id, favorites, updated_at) values ('$U1ID', '[\"a\"]', now());"
check "versions only: an insert is version 1" "$(V)" "1:a"
P -c "update public.sync_snapshots set favorites = '[\"older\"]', updated_at = now() - interval '1 day', version = 50 where user_id = '$U1ID';"
check "  ...an older (mobile) upsert is still accepted, and counts a version (client value ignored)" "$(V)" "2:older"
P -c "update public.sync_snapshots set updated_at = now() + interval '1 hour', favorites = '[\"future\"]' where user_id = '$U1ID';"
check "  ...a fast clock is still accepted" "$(V)" "3:future"
P -c "update public.sync_snapshots set favorites = favorites where user_id = '$U1ID';"
check "  ...an update that changes nothing keeps the version" "$(V)" "3:future"
check "  ...and a web write conditional on an older version updates no row" "$(P -c "with u as (update public.sync_snapshots set favorites = '[\"web\"]' where user_id = '$U1ID' and version = 2 returning 1) select count(*) from u;")" "0"
P -c "delete from public.sync_snapshots;"
# Step 2 (after the mobile apps ship): stale and future writes are refused.
P -f "$ENFORCE" >/dev/null
P -f "$ENFORCE" >/dev/null 2>&1 || fail "sync_snapshots enforcement migration is not re-runnable"
check "enforcement replaces the versions-only trigger (one trigger)" "$(P -c "select string_agg(tgname, ',') from pg_trigger where tgrelid = 'public.sync_snapshots'::regclass and not tgisinternal;")" "sync_snapshots_newest_wins"

# Upsert at now() + $2 (an interval); prints the SQLSTATE of a refusal, or "ok".
STATE() { local out; out="$("$@" 2>&1)" && { echo ok; return; }; printf '%s' "$out" | grep -oE 'ERROR: +[0-9A-Z]{5}' | grep -oE '[0-9A-Z]{5}$' | head -1; }
UP() { STATE P -v VERBOSITY=verbose -c "insert into public.sync_snapshots (user_id, favorites, updated_at) values ('$U1ID', '[\"$1\"]', now() + interval '$2') on conflict (user_id) do update set favorites = excluded.favorites, updated_at = excluded.updated_at;"; }
FAV() { P -c "select favorites->>0 from public.sync_snapshots where user_id = '$U1ID';"; }
check "a first write is accepted" "$(UP new '-1 hour')" "ok"
check "an older upsert is refused as stale (40001), not silently skipped" "$(UP old '-2 hours'),$(FAV)" "40001,new"
check "a newer upsert replaces it" "$(UP newer '-30 minutes'),$(FAV)" "ok,newer"
VER() { P -c "select version from public.sync_snapshots where user_id = '$U1ID';"; }
check "the database issues the version: 1, then +1 per change (a client-sent one is ignored)" "$(UP v1 '-20 minutes' >/dev/null; VER),$(P -c "update public.sync_snapshots set version = 99, favorites = '[\"v2\"]', updated_at = now() - interval '19 minutes' where user_id = '$U1ID';" >/dev/null; VER)" "3,4"
check "the same time and data again (a retry) is accepted and changes nothing" "$(STATE P -v VERBOSITY=verbose -c "update public.sync_snapshots set favorites = '[\"v2\"]' where user_id = '$U1ID';"),$(VER),$(FAV)" "ok,4,v2"
check "the same time with different data is refused (40001)" "$(STATE P -v VERBOSITY=verbose -c "update public.sync_snapshots set favorites = '[\"other\"]' where user_id = '$U1ID';"),$(FAV)" "40001,v2"
check "a write conditional on an older version updates no row" "$(P -c "with u as (update public.sync_snapshots set favorites = '[\"web\"]', updated_at = now() where user_id = '$U1ID' and version = 3 returning 1) select count(*) from u;"),$(FAV)" "0,v2"
check "  ...and on the current version it does" "$(P -c "with u as (update public.sync_snapshots set favorites = '[\"retry\"]', updated_at = now() - interval '18 minutes' where user_id = '$U1ID' and version = 4 returning version) select version from u;"),$(FAV)" "5,retry"
check "a fast clock's refusal names the database time" "$(P -v VERBOSITY=verbose -c "update public.sync_snapshots set updated_at = now() + interval '1 hour' where user_id = '$U1ID';" 2>&1 | grep -oE 'server_time=[0-9-]+T[0-9:.]+Z' | sed 's/[0-9]/9/g')" "server_time=9999-99-99T99:99:99.999Z"
check "a time more than 5 minutes ahead is refused (23514)" "$(UP future '10 minutes'),$(FAV)" "23514,retry"
check "  ...also for a first insert" "$(STATE P -v VERBOSITY=verbose -c "insert into public.sync_snapshots (user_id, updated_at) values ('22222222-2222-2222-2222-222222222222', now() + interval '1 day');")" "23514"
check "a time within 5 minutes ahead (a slightly fast clock) is accepted" "$(UP soon '2 minutes'),$(FAV)" "ok,soon"
# The web client's conditional update: matches only the version it reconciled.
check "a conditional update on a stale version touches no row" "$(P -c "with u as (update public.sync_snapshots set favorites = '[\"web\"]', updated_at = now() where user_id = '$U1ID' and updated_at = now() - interval '1 day' returning 1) select count(*) from u;")" "0"
# Rows a fast clock stamped in the future before the check existed are brought back by the migration.
P -c "alter table public.sync_snapshots disable trigger sync_snapshots_newest_wins; update public.sync_snapshots set updated_at = now() + interval '3 days'; alter table public.sync_snapshots enable trigger sync_snapshots_newest_wins;"
FUTURE_VERSION="$(P -c "select version from public.sync_snapshots where user_id = '$U1ID';")"
P -f "$ENFORCE" >/dev/null 2>&1
check "the migration clamps future rows to now" "$(P -c "select (updated_at <= now() + interval '5 minutes')::text from public.sync_snapshots where user_id = '$U1ID';")" "true"
check "  ...and moves their version on (a device holding the old pair sees the change)" "$(P -c "select (version = $FUTURE_VERSION + 1)::text from public.sync_snapshots where user_id = '$U1ID';")" "true"
check "  ...so a correct device can write again" "$(UP fixed '1 minute'),$(FAV)" "ok,fixed"
# Bus Time's daily allowance is its own bucket kind.
check "bus allowance buckets are accepted by google_reserve" "$(P -c "select split_part(google_reserve(array['bus:$(H a)'], array[1], 1, 100), ':', 1) || ',' || split_part(google_reserve(array['bus:$(H a)'], array[1], 1, 100), ':', 1);")" "ok,over1"
echo "all bucket, client_errors and sync_snapshots checks passed"
