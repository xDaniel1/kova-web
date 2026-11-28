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
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_count integer;
begin
    insert into google_counters as c (bucket, count, expires_at)
    values ('ip:' || p_ip_hash || ':' || to_char(v_now at time zone 'utc', 'YYYYMMDDHH24MI'), 1, v_now + interval '2 minutes')
    on conflict (bucket) do update set count = c.count + 1
    returning c.count into v_count;

    -- Light housekeeping: about one request in a hundred clears expired rows.
    if random() < 0.01 then
        delete from google_counters where expires_at < v_now;
        delete from google_cache where expires_at < v_now;
    end if;
    return v_count <= p_limit;
end;
$$;

-- Reserves p_calls billed Google calls from today's (UTC) total. False, and nothing reserved,
-- when that would take the total over p_cap. The conditional update is atomic per row, so
-- concurrent callers can't overshoot the cap.
create or replace function public.google_reserve_daily(p_calls integer, p_cap integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_day text := 'day:' || to_char(v_now at time zone 'utc', 'YYYYMMDD');
begin
    insert into google_counters (bucket, count, expires_at)
    values (v_day, 0, (date_trunc('day', v_now at time zone 'utc') + interval '2 days') at time zone 'utc')
    on conflict (bucket) do nothing;
    update google_counters set count = count + p_calls
    where bucket = v_day and count + p_calls <= p_cap;
    return found;
end;
$$;

revoke all on function public.google_take_ip(text, integer) from public, anon, authenticated;
revoke all on function public.google_reserve_daily(integer, integer) from public, anon, authenticated;
grant execute on function public.google_take_ip(text, integer) to service_role;
grant execute on function public.google_reserve_daily(integer, integer) to service_role;
