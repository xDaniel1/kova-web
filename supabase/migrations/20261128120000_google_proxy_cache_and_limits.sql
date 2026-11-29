-- Google proxy (supabase/functions/google): server-side cache and spend limits.
-- NOT applied automatically. See docs/google-cost.md for the apply-then-deploy order.
--
-- Both tables are for the edge function's service role only: row-level security is on with no
-- policies, and anon/authenticated have no grants, so the public web key can't read or write them.

-- Cache keyed by a SHA-256 of the request. Holds only what Google's terms allow to be kept
-- (today: the query → place id step of /places/search). See CACHE_TTL_SECONDS in policy.ts.
create table if not exists public.google_cache (
    key text primary key check (key ~ '^[0-9a-f]{64}$'),
    route text not null,
    body jsonb not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null
);
create index if not exists google_cache_expires_idx on public.google_cache (expires_at);
alter table public.google_cache enable row level security;
revoke all on public.google_cache from anon, authenticated;

-- Counters: one row per (IP hash, minute) and one per UTC day for billed Google calls.
create table if not exists public.google_counters (
    bucket text primary key,
    count integer not null default 0,
    expires_at timestamptz not null
);
create index if not exists google_counters_expires_idx on public.google_counters (expires_at);
alter table public.google_counters enable row level security;
revoke all on public.google_counters from anon, authenticated;

-- Counts one request for an IP hash this minute. False when that takes it over p_limit.
create or replace function public.google_take_ip(p_ip_hash text, p_limit integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_count integer;
begin
    insert into public.google_counters as c (bucket, count, expires_at)
    values ('ip:' || p_ip_hash || ':' || to_char(v_now at time zone 'utc', 'YYYYMMDDHH24MI'), 1, v_now + interval '2 minutes')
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

-- Reserves p_mills (thousandths of a dollar, Google list price) of today's (UTC) spend, both for
-- one IP hash (p_ip_budget) and for everyone (p_budget). Returns 'ok' ('half' for the one
-- reservation that takes the day past half of p_budget, so the function can log an alert), or
-- 'ip' / 'daily' with nothing reserved when either budget would be passed. Each conditional update is atomic per
-- row, so concurrent callers can't overshoot; the IP share is given back if the global one fails.
create or replace function public.google_reserve_daily(p_ip_hash text, p_mills integer, p_ip_budget integer, p_budget integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_suffix text := to_char(v_now at time zone 'utc', 'YYYYMMDD');
    v_expires timestamptz := (date_trunc('day', v_now at time zone 'utc') + interval '2 days') at time zone 'utc';
    v_ip text := 'ipday:' || p_ip_hash || ':' || v_suffix;
    v_day text := 'day:' || v_suffix;
    v_total integer;
begin
    insert into public.google_counters (bucket, count, expires_at)
    values (v_ip, 0, v_expires), (v_day, 0, v_expires)
    on conflict (bucket) do nothing;

    update public.google_counters set count = count + p_mills
    where bucket = v_ip and count + p_mills <= p_ip_budget;
    if not found then
        return 'ip';
    end if;

    update public.google_counters set count = count + p_mills
    where bucket = v_day and count + p_mills <= p_budget
    returning count into v_total;
    if not found then
        update public.google_counters set count = count - p_mills where bucket = v_ip;
        return 'daily';
    end if;
    if v_total * 2 >= p_budget and (v_total - p_mills) * 2 < p_budget then
        return 'half';
    end if;
    return 'ok';
end;
$$;

-- Gives back a reservation for a call Google didn't bill (it failed or never answered).
create or replace function public.google_release_daily(p_ip_hash text, p_mills integer)
returns void
language sql
security definer
set search_path = ''
as $$
    update public.google_counters set count = greatest(0, count - p_mills)
    where bucket in ('ipday:' || p_ip_hash || ':' || to_char(now() at time zone 'utc', 'YYYYMMDD'),
                     'day:' || to_char(now() at time zone 'utc', 'YYYYMMDD'));
$$;

revoke all on function public.google_take_ip(text, integer) from public, anon, authenticated;
revoke all on function public.google_reserve_daily(text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.google_release_daily(text, integer) from public, anon, authenticated;
grant execute on function public.google_take_ip(text, integer) to service_role;
grant execute on function public.google_reserve_daily(text, integer, integer, integer) to service_role;
grant execute on function public.google_release_daily(text, integer) to service_role;
