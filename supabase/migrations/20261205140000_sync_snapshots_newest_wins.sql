-- sync_snapshots: the newest write wins in the database too, not only in the apps. A write whose
-- updated_at is older than the stored row's is skipped (the row keeps the newer data), so a slow
-- or out-of-order push from any device can't replace a newer snapshot. NOT applied automatically.
-- Every app already sends updated_at as the time of the change (last writer wins), so nothing in
-- their behaviour changes except that a stale push no longer lands.

create or replace function public.sync_snapshots_newest_wins()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if new.updated_at is null or (old.updated_at is not null and new.updated_at < old.updated_at) then
        return null; -- skip this update; the stored row is newer
    end if;
    return new;
end;
$$;

drop trigger if exists sync_snapshots_newest_wins on public.sync_snapshots;
create trigger sync_snapshots_newest_wins
    before update on public.sync_snapshots
    for each row execute function public.sync_snapshots_newest_wins();
