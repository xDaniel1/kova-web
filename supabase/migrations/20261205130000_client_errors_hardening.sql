-- client_errors: caps on every text column, a fixed set of apps, and no reports filed in someone
-- else's name. NOT applied automatically (the table was created by hand; see supabase/client_errors.sql).
--
-- Constraints are added NOT VALID so rows filed before this aren't checked; every new row is.

alter table public.client_errors drop constraint if exists client_errors_app_check;
alter table public.client_errors add constraint client_errors_app_check
    check (app in ('web', 'ios', 'android', 'tower')) not valid;

alter table public.client_errors drop constraint if exists client_errors_lengths_check;
alter table public.client_errors add constraint client_errors_lengths_check check (
    length(message) between 1 and 2000
    and (stack is null or length(stack) <= 8000)
    and (url is null or length(url) <= 2048)
    and (user_agent is null or length(user_agent) <= 512)
) not valid;

-- Anyone may file a report, but only as themselves: anonymous callers with no user, signed-in
-- users with no user or their own id. The table's defaults (id, created_at) can't be set by callers.
drop policy if exists "Anyone can file an error report" on public.client_errors;
create policy "Anyone can file an error report" on public.client_errors for insert to anon, authenticated
    with check (
        app in ('web', 'ios', 'android', 'tower')
        and length(message) between 1 and 2000
        and (stack is null or length(stack) <= 8000)
        and (url is null or length(url) <= 2048)
        and (user_agent is null or length(user_agent) <= 512)
        and (user_id is null or user_id = (select auth.uid()))
    );

-- Callers may write only the report columns.
revoke insert on public.client_errors from anon, authenticated;
grant insert (app, message, stack, url, user_agent, user_id) on public.client_errors to anon, authenticated;
