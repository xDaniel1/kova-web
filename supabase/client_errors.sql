-- Applied to Kova Tower on 2026-11-09 via the Management API. Kept here for reference; the
-- hardening in migrations/20261205130000_client_errors_hardening.sql brings it to the shape below.
-- Browser and app error reports. Insert-only for everyone, as themselves; only admins (is_admin()) read.
create table if not exists public.client_errors (
    id bigint generated always as identity primary key,
    app text not null default 'web' check (app in ('web', 'ios', 'android', 'tower', 'other')), -- 'other': rows from before the check
    message text not null,
    stack text,
    url text,
    user_agent text,
    user_id uuid references auth.users (id) on delete set null,
    created_at timestamptz not null default now(),
    constraint client_errors_lengths_check check (
        length(message) between 1 and 2000
        and (stack is null or length(stack) <= 8000)
        and (url is null or length(url) <= 2048)
        and (user_agent is null or length(user_agent) <= 512)
    )
);
alter table public.client_errors enable row level security;
create policy "Anyone can file an error report" on public.client_errors for insert to anon, authenticated
    with check (
        app in ('web', 'ios', 'android', 'tower')
        and length(message) between 1 and 2000
        and (stack is null or length(stack) <= 8000)
        and (url is null or length(url) <= 2048)
        and (user_agent is null or length(user_agent) <= 512)
        and (user_id is null or user_id = (select auth.uid()))
    );
create policy "Admins read error reports" on public.client_errors for select to authenticated using (public.is_admin());
revoke insert on public.client_errors from anon, authenticated;
grant insert (app, message, stack, url, user_agent, user_id) on public.client_errors to anon, authenticated;
create index if not exists client_errors_created_idx on public.client_errors (created_at desc);
