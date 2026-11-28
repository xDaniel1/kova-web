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

-- Counts one request. Returns 'ip' when the caller is over p_ip_limit this minute, 'daily' when
-- the p_billed Google calls would take today's total over p_daily_cap, otherwise 'ok'.
-- A request refused for either reason does not add to the daily total.
create or replace function public.google_take(p_ip_hash text, p_ip_limit integer, p_billed integer, p_daily_cap integer)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
    v_now timestamptz := now();
    v_minute text := 'ip:' || p_ip_hash || ':' || to_char(v_now at time zone 'utc', 'YYYYMMDDHH24MI');
    v_day text := 'day:' || to_char(v_now at time zone 'utc', 'YYYYMMDD');
    v_count integer;
begin
    insert into google_counters as c (bucket, count, expires_at)
    values (v_minute, 1, v_now + interval '2 minutes')
    on conflict (bucket) do update set count = c.count + 1
    returning c.count into v_count;
    if v_count > p_ip_limit then
        return 'ip';
    end if;

    if p_billed > 0 then
        insert into google_counters as c (bucket, count, expires_at)
        values (v_day, 0, date_trunc('day', v_now at time zone 'utc') at time zone 'utc' + interval '2 days')
        on conflict (bucket) do nothing;
        update google_counters set count = count + p_billed
        where bucket = v_day and count + p_billed <= p_daily_cap
        returning count into v_count;
        if not found then
            return 'daily';
        end if;
    end if;

    -- Light housekeeping: about one request in a hundred clears expired rows.
    if random() < 0.01 then
        delete from google_counters where expires_at < v_now;
        delete from google_cache where expires_at < v_now;
    end if;
    return 'ok';
end;
$$;

revoke all on function public.google_take(text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.google_take(text, integer, integer, integer) to service_role;
