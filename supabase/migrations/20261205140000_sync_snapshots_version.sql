-- sync_snapshots: a database-issued `version`, and nothing else. Safe to apply before any app
-- changes: no write is refused, so iOS and Android keep working exactly as they do.
--
-- - `version` is 1 on insert and +1 on every update that changes the row (a client-sent value is
--   ignored); an update that changes nothing keeps it.
-- - The web app (from this branch) reads it and writes conditionally on it
--   (`where version = <the version it reconciled>`), so a write based on an older copy updates no
--   row whatever the clocks say, and is merged and sent again. The web build needs this migration
--   applied first: it selects the column.
--
-- Refusing stale and future-dated writes (40001/23514) is a separate, later step, once the mobile
-- apps handle it: supabase/after-mobile/20261205150000_sync_snapshots_newest_wins.sql.

alter table public.sync_snapshots add column if not exists version bigint not null default 1;

create or replace function public.sync_snapshots_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if tg_op = 'INSERT' then
        new.version := 1;
    elsif new.favorites is not distinct from old.favorites and new.recents is not distinct from old.recents
          and new.updated_at is not distinct from old.updated_at then
        new.version := old.version;
    else
        new.version := old.version + 1;
    end if;
    return new;
end;
$$;

drop trigger if exists sync_snapshots_version on public.sync_snapshots;
create trigger sync_snapshots_version
    before insert or update on public.sync_snapshots
    for each row execute function public.sync_snapshots_version();
