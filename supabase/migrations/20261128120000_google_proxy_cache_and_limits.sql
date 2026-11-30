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
-- The edge function reads and writes the cache directly (not through a function): grant that
-- explicitly rather than relying on the project's default privileges.
grant select, insert, update, delete on public.google_cache to service_role;

-- Counters: one row per (IP hash, minute) and one per UTC day for billed Google calls.
create table if not exists public.google_counters (
    bucket text primary key,
    count integer not null default 0,
    expires_at timestamptz not null,
    alerted boolean not null default false -- day rows: the 50% alert has been sent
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
-- one IP hash (p_ip_budget) and for everyone (p_budget).
-- Returns '<verdict>:<YYYYMMDD>': 'ok', or 'half' for the first reservation of the day that takes
-- spend past half of p_budget (sent once a day, so the function can log an alert), or 'ip' /
-- 'daily' with nothing reserved. The day is returned so a refund goes back to the same day.
-- Rows are always locked IP row first, then the day row (here and in google_release_daily), and
-- each conditional update is atomic, so concurrent callers can't overshoot or deadlock.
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
begin
    insert into public.google_counters (bucket, count, expires_at)
    values (v_ip, 0, v_expires), (v_day, 0, v_expires)
    on conflict (bucket) do nothing;

    update public.google_counters set count = count + p_mills
    where bucket = v_ip and count + p_mills <= p_ip_budget;
    if not found then
        return 'ip:' || v_suffix;
    end if;

    update public.google_counters set count = count + p_mills
    where bucket = v_day and count + p_mills <= p_budget;
    if not found then
        update public.google_counters set count = count - p_mills where bucket = v_ip;
        return 'daily:' || v_suffix;
    end if;

    update public.google_counters set alerted = true
    where bucket = v_day and not alerted and count * 2 >= p_budget;
    if found then
        return 'half:' || v_suffix;
    end if;
    return 'ok:' || v_suffix;
end;
$$;

-- Gives back a reservation for a call Google answered with an error (not billed). p_day is the
-- day google_reserve_daily returned, so a refund after UTC midnight goes to the right day.
-- Same lock order as google_reserve_daily: IP row, then day row.
create or replace function public.google_release_daily(p_ip_hash text, p_mills integer, p_day text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    if p_day !~ '^[0-9]{8}$' then
        raise exception 'bad day %', p_day;
    end if;
    update public.google_counters set count = greatest(0, count - p_mills) where bucket = 'ipday:' || p_ip_hash || ':' || p_day;
    update public.google_counters set count = greatest(0, count - p_mills) where bucket = 'day:' || p_day;
end;
$$;

-- Read-only: would p_mills more still fit today's budget for this IP hash and for everyone?
-- 'ok', 'ip' or 'daily'. Reserves nothing and takes no locks, so a check before a free Text
-- Search never holds budget another call could use.
create or replace function public.google_budget_fits(p_ip_hash text, p_mills integer, p_ip_budget integer, p_budget integer)
returns text
language sql
stable
security definer
set search_path = ''
as $$
    select case
        when coalesce((select count from public.google_counters
                       where bucket = 'ipday:' || p_ip_hash || ':' || to_char(now() at time zone 'utc', 'YYYYMMDD')), 0) + p_mills > p_ip_budget then 'ip'
        when coalesce((select count from public.google_counters
                       where bucket = 'day:' || to_char(now() at time zone 'utc', 'YYYYMMDD')), 0) + p_mills > p_budget then 'daily'
        else 'ok'
    end;
$$;

revoke all on function public.google_take_ip(text, integer) from public, anon, authenticated;
revoke all on function public.google_budget_fits(text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.google_budget_fits(text, integer, integer, integer) to service_role;
revoke all on function public.google_reserve_daily(text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.google_release_daily(text, integer, text) from public, anon, authenticated;
grant execute on function public.google_take_ip(text, integer) to service_role;
grant execute on function public.google_reserve_daily(text, integer, integer, integer) to service_role;
grant execute on function public.google_release_daily(text, integer, text) to service_role;
