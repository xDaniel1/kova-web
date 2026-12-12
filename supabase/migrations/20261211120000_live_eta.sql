-- RPC-only access. A share ID is an owner handle, never a viewer credential.
create table public.eta_shares (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  secret_hash bytea unique not null,
  arrival_at timestamptz not null,
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null,
  stopped boolean not null default false
);
create index eta_shares_owner on public.eta_shares(owner_id, expires_at);
alter table public.eta_shares enable row level security;
revoke all on public.eta_shares from public, anon, authenticated;

create function public.create_eta(p_arrival timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  secret text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  share public.eta_shares;
begin
  if uid is null or p_arrival is null or p_arrival <= now() or p_arrival > now() + interval '12 hours' then
    raise exception 'Invalid ETA' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(uid::text, 0));
  delete from public.eta_shares where owner_id = uid and expires_at < now() - interval '1 day';
  if (select count(*) from public.eta_shares where owner_id = uid and expires_at > now()) >= 30 then
    raise exception 'Share limit reached' using errcode = '22023';
  end if;
  insert into public.eta_shares(owner_id, secret_hash, arrival_at, expires_at)
    values (uid, sha256(convert_to(secret, 'UTF8')), p_arrival, p_arrival + interval '1 hour')
    returning * into share;
  return jsonb_build_object('id', share.id, 'token', secret, 'expires_at', share.expires_at);
end;
$$;

-- A null arrival explicitly stops sharing. No update can extend or reopen a link.
create function public.update_eta(p_id uuid, p_arrival timestamptz) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  update public.eta_shares
    set stopped = p_arrival is null, arrival_at = coalesce(p_arrival, arrival_at), updated_at = now()
    where id = p_id and owner_id = auth.uid() and not stopped and expires_at > now()
      and (p_arrival is null or (p_arrival > now() and p_arrival < expires_at));
  return found;
end;
$$;

create function public.read_eta(p_token text) returns jsonb
language sql volatile security definer set search_path = '' as $$
  select coalesce((
    select case
      when expires_at <= now() then '{"state":"expired"}'::jsonb
      when stopped then '{"state":"stopped"}'::jsonb
      else jsonb_build_object(
        'state', case when updated_at <= now() - interval '2 minutes' or arrival_at <= now()
                      then 'stale' else 'live' end,
        'arrival_at', arrival_at, 'updated_at', updated_at, 'expires_at', expires_at, 'server_at', now())
      end
    from public.eta_shares
    where length(p_token) = 64 and secret_hash = sha256(convert_to(p_token, 'UTF8'))
  ), '{"state":"invalid"}'::jsonb);
$$;

revoke all on function public.create_eta(timestamptz), public.update_eta(uuid,timestamptz),
  public.read_eta(text) from public, anon, authenticated;
grant execute on function public.create_eta(timestamptz), public.update_eta(uuid,timestamptz) to authenticated;
grant execute on function public.read_eta(text) to anon;
