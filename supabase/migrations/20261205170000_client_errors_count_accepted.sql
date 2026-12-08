-- client_errors quota (20261205130000): a dropped report no longer counts. Before, every report
-- added 1 to the user, minute and day counters even when one of them refused it, so one client
-- flooding past its per-user minute limit still used up the shared daily quota for everyone.
-- Now the counters are taken in the same order (user, minute, day; no deadlocks); if any is over,
-- the ones already taken are given back in the same transaction (their rows are still locked by
-- it) and the row is dropped. A new migration rather than an edit, so it is right whether or not
-- 20261205130000 has already been applied.
create or replace function public.client_errors_quota()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_now timestamptz := now();
    v_minute text := to_char(v_now at time zone 'utc', 'YYYYMMDDHH24MI');
    v_day text := to_char(v_now at time zone 'utc', 'YYYYMMDD');
    v_uid uuid := (select auth.uid());
    v_taken text[] := '{}';
    v_count integer;
begin
    if coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_setting('role', true)) not in ('anon', 'authenticated') then
        return new;
    end if;
    if v_uid is not null then
        insert into public.google_counters as c (bucket, count, expires_at)
        values ('cerr:user:' || v_uid || ':' || v_minute, 1, v_now + interval '2 minutes')
        on conflict (bucket) do update set count = c.count + 1
        returning c.count into v_count;
        v_taken := v_taken || ('cerr:user:' || v_uid || ':' || v_minute);
        if v_count > 20 then
            update public.google_counters set count = count - 1 where bucket = any (v_taken);
            return null;
        end if;
    end if;
    insert into public.google_counters as c (bucket, count, expires_at)
    values ('cerr:min:' || v_minute, 1, v_now + interval '2 minutes')
    on conflict (bucket) do update set count = c.count + 1
    returning c.count into v_count;
    v_taken := v_taken || ('cerr:min:' || v_minute);
    if v_count > 120 then
        update public.google_counters set count = count - 1 where bucket = any (v_taken);
        return null;
    end if;
    insert into public.google_counters as c (bucket, count, expires_at)
    values ('cerr:day:' || v_day, 1, v_now + interval '2 days')
    on conflict (bucket) do update set count = c.count + 1
    returning c.count into v_count;
    v_taken := v_taken || ('cerr:day:' || v_day);
    if v_count > 20000 then
        update public.google_counters set count = count - 1 where bucket = any (v_taken);
        return null;
    end if;
    return new;
end;
$$;
revoke all on function public.client_errors_quota() from public, anon, authenticated;
