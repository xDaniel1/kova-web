-- sync_snapshots: the newest write wins in the database too, not only in the apps. NOT applied
-- automatically (docs/google-cost.md → Rollout).
--
-- - A write whose updated_at is older than the stored row's is refused with SQLSTATE 40001
--   (serialization_failure, "stale snapshot"): the row keeps the newer data and the client is told,
--   so it can fetch the newer copy and merge instead of believing its write landed.
-- - A write whose updated_at is more than 5 minutes ahead of the database clock is refused with
--   SQLSTATE 23514 (check_violation): a device with a fast clock could otherwise stamp a snapshot
--   that no correct device could replace until that time had passed.
-- - Equal times are allowed (a retry of the same write).
--
-- Effect on the apps:
-- - Web (1.0.12+): pushes are conditional (`updated_at` must still be the version it reconciled)
--   and send max(now, its last edit, server copy + 1 ms), so it never hits 40001 in normal use; a
--   40001 is handled like any other conflict (fetch, merge, push again).
-- - iOS and Android: their plain upserts keep working. A stale upsert, which used to replace newer
--   data (and briefly, before this version of the migration, was silently skipped), now fails with
--   40001; they should treat it as "fetch the server copy, merge, push again". A device whose clock
--   is more than 5 minutes fast gets 23514 until its clock is corrected.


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
        raise exception 'sync_snapshots.updated_at is in the future (check the device clock)' using errcode = '23514';
    end if;
    if tg_op = 'UPDATE' and old.updated_at is not null and new.updated_at < old.updated_at then
        raise exception 'stale snapshot: the stored copy is newer' using errcode = '40001';
    end if;
    return new;
end;
$$;

drop trigger if exists sync_snapshots_newest_wins on public.sync_snapshots;
-- Rows already stamped in the future (by a fast clock before this check existed) are brought back
-- to now, or no correct device could write until then. Done with the trigger off (it would refuse
-- moving a row's time back); the whole migration runs as one transaction in the SQL editor.
update public.sync_snapshots set updated_at = now() where updated_at > now() + interval '5 minutes';
create trigger sync_snapshots_newest_wins
    before insert or update on public.sync_snapshots
    for each row execute function public.sync_snapshots_newest_wins();
