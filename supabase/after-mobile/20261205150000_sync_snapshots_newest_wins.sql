-- sync_snapshots: the newest write wins in the database too, not only in the apps.
--
-- NOT in supabase/migrations on purpose: `supabase db push` must not apply it before the iOS and
-- Android builds that follow the contract below are live, or their saves start failing. Move it
-- into supabase/migrations (or run it in the SQL editor) at that point (docs/google-cost.md →
-- Rollout). It needs 20261205140000_sync_snapshots_version.sql first, and replaces that trigger:
-- this one issues versions the same way.
--
-- - A write whose updated_at is older than the stored row's is refused with SQLSTATE 40001
--   (serialization_failure, "stale snapshot"): the row keeps the newer data and the client is told,
--   so it can fetch the newer copy and merge instead of believing its write landed.
-- - A write whose updated_at is more than 5 minutes ahead of the database clock is refused with
--   SQLSTATE 23514 (check_violation): a device with a fast clock could otherwise stamp a snapshot
--   that no correct device could replace until that time had passed.
-- - Equal times are allowed only for the same favorites and recents (a retry of a write that
--   landed): the row is left as it is. Equal times with different data are refused with 40001, so
--   two devices that stamp the same millisecond can't silently replace each other.
-- - `version` is issued by the database: 1 on insert, +1 on every update that changes the row
--   (whatever the client sends is ignored). The web app writes conditionally on it
--   (`where version = <the version it reconciled>`), so a write based on an older copy updates no
--   row, even when two devices' clocks disagree.
-- - The 23514 error's DETAIL is `server_time=<ISO time>`, so a client can stamp its retry from the
--   database clock instead of its own.
--
-- Contract for every client (web 1.0.12+; iOS and Android must ship it BEFORE this migration is
-- applied, docs/google-cost.md → Rollout):
-- - 40001: fetch the server copy, apply this device's unsent edits to it (never replace it), and
--   push again.
-- - Stamp a push with max(now, server copy's updated_at + 1 ms). That stays within the 5-minute
--   bound because the server copy's time is itself within it.
-- - 23514: retry once stamped max(server_time, server copy's updated_at + 1 ms); if it fails
--   again, keep the change pending and tell the user to check the device clock.
-- - Optional: read `version` and write conditionally on it (the web does).

alter table public.sync_snapshots add column if not exists version bigint not null default 1;
drop trigger if exists sync_snapshots_version on public.sync_snapshots;

create or replace function public.sync_snapshots_newest_wins()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if new.updated_at is null then
        raise exception 'sync_snapshots.updated_at is required' using errcode = '23502';
    end if;
    if new.updated_at > now() + interval '5 minutes' then
        raise exception 'sync_snapshots.updated_at is in the future (check the device clock)'
            using errcode = '23514', detail = 'server_time=' || to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    end if;
    if tg_op = 'INSERT' then
        new.version := 1;
        return new;
    end if;
    if old.updated_at is not null and new.updated_at < old.updated_at then
        raise exception 'stale snapshot: the stored copy is newer' using errcode = '40001';
    end if;
    if old.updated_at is not null and new.updated_at = old.updated_at then
        if new.favorites is distinct from old.favorites or new.recents is distinct from old.recents then
            raise exception 'stale snapshot: a different copy has the same time' using errcode = '40001';
        end if;
        new.version := old.version; -- the same write again: nothing changes
        return new;
    end if;
    new.version := old.version + 1;
    return new;
end;
$$;

drop trigger if exists sync_snapshots_newest_wins on public.sync_snapshots;
-- Tower 0027's sync_snapshots_touch clamps updated_at to now() and runs after this trigger (name
-- order), so a write this trigger accepted (up to 5 minutes ahead) would commit with a different
-- time than the client validated. This trigger already bounds the time, so the clamp goes.
drop trigger if exists sync_snapshots_touch on public.sync_snapshots;
-- Rows already stamped in the future (by a fast clock before this check existed) are brought back
-- to now, or no correct device could write until then. Done with the trigger off (it would refuse
-- moving a row's time back); the whole migration runs as one transaction in the SQL editor.
-- The version moves too, so a device holding the old (version, time) pair sees the change.
update public.sync_snapshots set updated_at = now(), version = version + 1 where updated_at > now() + interval '5 minutes';
create trigger sync_snapshots_newest_wins
    before insert or update on public.sync_snapshots
    for each row execute function public.sync_snapshots_newest_wins();
