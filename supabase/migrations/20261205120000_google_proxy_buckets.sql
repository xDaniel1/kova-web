-- Google proxy: per-user, per-install, per-IP and global daily spend buckets, and per-key minute
-- limits (supabase/functions/google/README.md, docs/google-cost.md). NOT applied automatically: apply it before
-- deploying the function version that calls these (the older functions stay for the old version).
--
-- Bucket keys come from the edge function: 'global', 'anon', or '<kind>:<64 hex>' where the hex is
-- an HMAC of an IP bucket, user id or install id. Raw ids are never stored. Kinds: ip (anonymous
-- callers from a network), ipu (signed-in users from a network), ipv (Auth lookups from a network, minute counts only), user, install, anonx.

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
                    where c.bucket = 'spend:' || t.k || ':' || to_char(now() at time zone 'utc', 'YYYYMMDD')), 0)::bigint + p_mills > t.b;
$$;

-- Reserves p_mills (thousandths of a dollar, Google list price) of today's (UTC) spend in every
-- bucket, or in none. Returns '<verdict>:<YYYYMMDD>': 'ok'; 'half' for the first reservation of
-- the day that takes the global bucket past half of p_alert_budget; or 'over<n>' with nothing
-- reserved, n being the 1-based position in p_keys of a bucket that was full.
-- Rows are locked in key order (here and in google_release), so concurrent callers can't deadlock,
-- and each conditional update is atomic, so they can't overshoot.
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
       or exists (select 1 from unnest(p_keys) k where k !~ '^(global|anon|(ip|ipu|user|install|anonx|bus):[0-9a-f]{64})$')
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
    select 'spend:' || k || ':' || v_day, 0, v_expires from unnest(p_keys) k order by 1
    on conflict (bucket) do nothing;

    for r in select t.k, t.b, t.i from unnest(p_keys, p_budgets) with ordinality as t(k, b, i) order by t.k loop
        update public.google_counters set count = count + p_mills
        where bucket = 'spend:' || r.k || ':' || v_day and count::bigint + p_mills <= r.b;
        if not found then
            update public.google_counters set count = greatest(0, count - p_mills)
            where bucket in (select 'spend:' || d || ':' || v_day from unnest(v_done) d);
            return 'over' || r.i || ':' || v_day;
        end if;
        v_done := v_done || r.k;
    end loop;

    if 'global' = any (p_keys) then
        update public.google_counters set alerted = true
        where bucket = 'spend:global:' || v_day and not alerted and count * 2 >= p_alert_budget;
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
    for k in select x from unnest(p_keys) x order by x loop
        if k !~ '^(global|anon|(ip|ipu|user|install|anonx|bus):[0-9a-f]{64})$' then
            raise exception 'bad key';
        end if;
        update public.google_counters set count = greatest(0, count - p_mills) where bucket = 'spend:' || k || ':' || p_day;
    end loop;
end;
$$;

-- Adds spend a call used beyond its reservation (a Gemini reply whose usage passed the estimate).
-- The counts are real spend, so this is added whatever the budgets say: a bucket it takes past its
-- budget refuses every later call that day, and a later release of another call's unused
-- reservation can't hide it. (The proxy sends Google hard token limits that the reservation
-- covers, so this only happens if Google bills beyond them.) Rows are created if missing and
-- locked in key order, like google_reserve.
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
    for k in select x from unnest(p_keys) x order by x loop
        if k !~ '^(global|anon|(ip|ipu|user|install|anonx|bus):[0-9a-f]{64})$' then
            raise exception 'bad key';
        end if;
        insert into public.google_counters as c (bucket, count, expires_at)
        values ('spend:' || k || ':' || p_day, p_mills, v_expires)
        on conflict (bucket) do update set count = least(c.count::bigint + p_mills, 2147483647)::integer;
    end loop;
end;
$$;

-- Carry today's spend over from the counters the previous function version used ('day:' and
-- 'ipday:<ip hash>:' rows; the IP hashes are the same HMACs), so switching versions mid-day doesn't
-- reopen spent budget. The old version keeps counting until every instance has been replaced, so
-- this is a function, run here and again after the deploy (docs/google-cost.md → Rollout). Each run
-- adds only what the old version spent since the last run ('carried:<old bucket>' rows remember
-- how much was carried), so re-running never counts the same spend twice. Returns the number of
-- old counters that had something new.
create or replace function public.google_carry_legacy_spend()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
    r record;
    v_prev integer;
    v_delta integer;
    v_changed integer := 0;
begin
    for r in
        select bucket, count, expires_at, alerted from public.google_counters
        where bucket ~ '^day:[0-9]{8}$' or bucket ~ '^ipday:[0-9a-f]{64}:[0-9]{8}$'
        order by bucket
        for update
    loop
        select count into v_prev from public.google_counters where bucket = 'carried:' || r.bucket for update;
        v_delta := r.count - coalesce(v_prev, 0);
        continue when v_delta <= 0;
        insert into public.google_counters as c (bucket, count, expires_at, alerted)
        values (
            case when r.bucket like 'day:%' then 'spend:global:' || substr(r.bucket, 5) else 'spend:ip:' || substr(r.bucket, 7) end,
            v_delta, r.expires_at, r.bucket like 'day:%' and r.alerted
        )
        on conflict (bucket) do update set count = least(c.count::bigint + v_delta, 2147483647)::integer,
            alerted = c.alerted or excluded.alerted;
        insert into public.google_counters as c (bucket, count, expires_at)
        values ('carried:' || r.bucket, r.count, r.expires_at)
        on conflict (bucket) do update set count = excluded.count;
        v_changed := v_changed + 1;
    end loop;
    return v_changed;
end;
$$;

select public.google_carry_legacy_spend();

revoke all on function public.google_take_minute(text, integer) from public, anon, authenticated;
revoke all on function public.google_reserve(text[], integer[], integer, integer) from public, anon, authenticated;
revoke all on function public.google_release(text[], integer, text) from public, anon, authenticated;
revoke all on function public.google_fits(text[], integer[], integer) from public, anon, authenticated;
revoke all on function public.google_charge(text[], integer, text) from public, anon, authenticated;
revoke all on function public.google_carry_legacy_spend() from public, anon, authenticated;
grant execute on function public.google_take_minute(text, integer) to service_role;
grant execute on function public.google_reserve(text[], integer[], integer, integer) to service_role;
grant execute on function public.google_release(text[], integer, text) to service_role;
grant execute on function public.google_fits(text[], integer[], integer) to service_role;
grant execute on function public.google_charge(text[], integer, text) to service_role;
grant execute on function public.google_carry_legacy_spend() to service_role;
