-- Google proxy: per-user, per-install, per-IP and global daily spend buckets, and per-key minute
-- limits (supabase/functions/google/README.md, docs/google-cost.md). NOT applied automatically: apply it before
-- deploying the function version that calls these (the older functions stay for the old version).
--
-- Bucket keys come from the edge function: 'global', 'anon', or '<kind>:<64 hex>' where the hex is
-- an HMAC of an IP bucket, user id or install id. Raw ids are never stored. Kinds: ip (anonymous
-- callers from a network), ipu (signed-in users from a network), ipv (Auth lookups from a network, minute counts only), user, install, anonx,
-- bus (MTA Bus Time requests from a network); 'busup' is Bus Time's upstream calls from all networks.

-- Counts one request for a key this minute. False when that takes it over p_limit.
create or replace function public.google_take_minute(p_key text, p_limit integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_count integer;
begin
    if p_key !~ '^(ip|ipu|ipv|user):[0-9a-f]{64}$' then
        raise exception 'bad key';
    end if;
    insert into public.google_counters as c (bucket, count, expires_at)
    values ('min:' || p_key || ':' || to_char(v_now at time zone 'utc', 'YYYYMMDDHH24MI'), 1, v_now + interval '2 minutes')
    on conflict (bucket) do update set count = c.count + 1
    returning c.count into v_count;

    -- Light housekeeping: about one request in a hundred clears expired rows.
    if random() < 0.01 then
        delete from public.google_counters where expires_at < v_now;
        delete from public.google_cache where expires_at < v_now;
    end if;
    return v_count <= p_limit;
end;
$$;

-- The counter row a bucket's spend for a UTC day lives in. 'global' and 'ip:<hash>' use the rows the
-- previous function version reserves against ('day:<day>' and 'ipday:<hash>:<day>', from
-- 20261128120000), so while old and new instances overlap during a deploy both versions spend from
-- one ledger and neither can reopen budget the other spent (no point-in-time copy needed). Every
-- other bucket is new: 'spend:<key>:<day>'.
create or replace function public.google_row(p_key text, p_day text)
returns text
language sql
immutable
set search_path = ''
as $$
    select case
        when p_key = 'global' then 'day:' || p_day
        when p_key like 'ip:%' then 'ipday:' || substr(p_key, 4) || ':' || p_day
        else 'spend:' || p_key || ':' || p_day
    end;
$$;

-- Lock order for counter rows, the same in every function here and compatible with the previous
-- version (google_reserve_daily locks its 'ipday:' row, then its 'day:' row): 'ipday:' rows first,
-- then 'day:' rows, then the rest by name. Two transactions never wait on each other in a cycle.
create or replace function public.google_row_rank(p_row text)
returns integer
language sql
immutable
set search_path = ''
as $$
    select case when p_row like 'ipday:%' then 0 when p_row like 'day:%' then 1 else 2 end;
$$;

-- Read-only: the 1-based position of the first bucket p_mills more would pass today, or 0 when
-- all fit. Reserves nothing and takes no locks.
create or replace function public.google_fits(p_keys text[], p_budgets integer[], p_mills integer)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
    select coalesce(min(t.i), 0)::integer
    from unnest(p_keys, p_budgets) with ordinality as t(k, b, i)
    where coalesce((select c.count from public.google_counters c
                    where c.bucket = public.google_row(t.k, to_char(now() at time zone 'utc', 'YYYYMMDD'))), 0)::bigint + p_mills > t.b;
$$;

-- Reserves p_mills (thousandths of a dollar, Google list price) of today's (UTC) spend in every
-- bucket, or in none. Returns '<verdict>:<YYYYMMDD>': 'ok'; 'half' for the first reservation of
-- the day that takes the global bucket past half of p_alert_budget; or 'over<n>' with nothing
-- reserved, n being the 1-based position in p_keys of a bucket that was full.
-- Rows are locked in google_row_rank order (here, in google_release and google_charge, and in the
-- previous version's functions), so concurrent callers can't deadlock, and each conditional update
-- is atomic, so they can't overshoot.
create or replace function public.google_reserve(p_keys text[], p_budgets integer[], p_mills integer, p_alert_budget integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_day text := to_char(v_now at time zone 'utc', 'YYYYMMDD');
    v_expires timestamptz := (date_trunc('day', v_now at time zone 'utc') + interval '2 days') at time zone 'utc';
    v_done text[] := '{}';
    v_over integer;
    r record;
begin
    if p_mills is null or p_mills <= 0 or p_mills > 100000
       or coalesce(array_length(p_keys, 1), 0) not between 1 and 8
       or array_length(p_keys, 1) is distinct from array_length(p_budgets, 1)
       or (select count(distinct k) from unnest(p_keys) k) <> array_length(p_keys, 1)
       or exists (select 1 from unnest(p_keys) k where k !~ '^(global|anon|busup|(ip|ipu|user|install|anonx|bus):[0-9a-f]{64})$')
       or exists (select 1 from unnest(p_budgets) b where b is null or b < 0) then
        raise exception 'bad buckets';
    end if;

    -- A read-only check first: a call that can't fit creates no rows (so refused calls, e.g. with
    -- a fresh install id each time, can't grow the table). The conditional updates below still
    -- decide under concurrency.
    v_over := public.google_fits(p_keys, p_budgets, p_mills);
    if v_over > 0 then
        return 'over' || v_over || ':' || v_day;
    end if;

    insert into public.google_counters (bucket, count, expires_at)
    select x.row, 0, v_expires from (select public.google_row(k, v_day) as row from unnest(p_keys) k) x
    order by public.google_row_rank(x.row), x.row
    on conflict (bucket) do nothing;

    for r in
        select t.k, t.b, t.i, public.google_row(t.k, v_day) as row
        from unnest(p_keys, p_budgets) with ordinality as t(k, b, i)
        order by public.google_row_rank(public.google_row(t.k, v_day)), public.google_row(t.k, v_day)
    loop
        update public.google_counters set count = count + p_mills
        where bucket = r.row and count::bigint + p_mills <= r.b;
        if not found then
            update public.google_counters set count = greatest(0, count - p_mills)
            where bucket = any (v_done);
            return 'over' || r.i || ':' || v_day;
        end if;
        v_done := v_done || r.row;
    end loop;

    if 'global' = any (p_keys) then
        update public.google_counters set alerted = true
        where bucket = public.google_row('global', v_day) and not alerted and count * 2 >= p_alert_budget;
        if found then
            return 'half:' || v_day;
        end if;
    end if;
    return 'ok:' || v_day;
end;
$$;

-- Gives back a reservation for a call Google answered with an error (not billed). p_day is the
-- day google_reserve returned, so a refund after UTC midnight goes to the right day.
create or replace function public.google_release(p_keys text[], p_mills integer, p_day text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    k text;
begin
    if p_day !~ '^[0-9]{8}$' or p_mills is null or p_mills <= 0 or p_mills > 100000
       or coalesce(array_length(p_keys, 1), 0) not between 1 and 8 then
        raise exception 'bad release';
    end if;
    for k in select x from unnest(p_keys) x order by public.google_row_rank(public.google_row(x, p_day)), public.google_row(x, p_day) loop
        if k !~ '^(global|anon|busup|(ip|ipu|user|install|anonx|bus):[0-9a-f]{64})$' then
            raise exception 'bad key';
        end if;
        update public.google_counters set count = greatest(0, count - p_mills) where bucket = public.google_row(k, p_day);
    end loop;
end;
$$;

-- Adds spend a call used beyond its reservation (a Gemini reply whose usage passed the estimate).
-- The counts are real spend, so this is added whatever the budgets say: a bucket it takes past its
-- budget refuses every later call that day, and a later release of another call's unused
-- reservation can't hide it. (The proxy sends Google hard token limits that the reservation
-- covers, so this only happens if Google bills beyond them.) Rows are created if missing and
-- locked in google_row_rank order, like google_reserve.
create or replace function public.google_charge(p_keys text[], p_mills integer, p_day text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
    k text;
    v_expires timestamptz := (to_date(p_day, 'YYYYMMDD') + interval '2 days')::timestamp at time zone 'utc';
begin
    if p_day !~ '^[0-9]{8}$' or p_mills is null or p_mills <= 0 or coalesce(array_length(p_keys, 1), 0) not between 1 and 8
       or (select count(distinct x) from unnest(p_keys) x) <> array_length(p_keys, 1) then
        raise exception 'bad charge';
    end if;
    for k in select x from unnest(p_keys) x order by public.google_row_rank(public.google_row(x, p_day)), public.google_row(x, p_day) loop
        if k !~ '^(global|anon|busup|(ip|ipu|user|install|anonx|bus):[0-9a-f]{64})$' then
            raise exception 'bad key';
        end if;
        insert into public.google_counters as c (bucket, count, expires_at)
        values (public.google_row(k, p_day), p_mills, v_expires)
        on conflict (bucket) do update set count = least(c.count::bigint + p_mills, 2147483647)::integer;
    end loop;
end;
$$;

-- An earlier draft of this migration copied the old counters once (google_carry_legacy_spend). The
-- shared ledger above replaces it: the old version's spend is in the same rows, live.
drop function if exists public.google_carry_legacy_spend();

revoke all on function public.google_take_minute(text, integer) from public, anon, authenticated;
revoke all on function public.google_reserve(text[], integer[], integer, integer) from public, anon, authenticated;
revoke all on function public.google_release(text[], integer, text) from public, anon, authenticated;
revoke all on function public.google_fits(text[], integer[], integer) from public, anon, authenticated;
revoke all on function public.google_charge(text[], integer, text) from public, anon, authenticated;
grant execute on function public.google_take_minute(text, integer) to service_role;
grant execute on function public.google_reserve(text[], integer[], integer, integer) to service_role;
grant execute on function public.google_release(text[], integer, text) to service_role;
grant execute on function public.google_fits(text[], integer[], integer) to service_role;
grant execute on function public.google_charge(text[], integer, text) to service_role;
