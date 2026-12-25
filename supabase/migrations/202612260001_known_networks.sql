-- Networks an owner signed in from in the last 90 days, at most 20 each. A
-- sign-in or reset attempt from one is not held up by attempts made elsewhere.
-- network_hash is a keyed hash of the email and the network, so this table
-- names neither. Only the functions below can reach it.
create table if not exists public.owner_known_networks (
  network_hash text not null check (network_hash ~ '^[0-9a-f]{64}$'),
  owner_id uuid not null references auth.users(id) on delete cascade,
  signed_in_at timestamptz not null default now(),
  primary key (network_hash, owner_id)
);
create index if not exists owner_known_networks_by_owner on public.owner_known_networks(owner_id, signed_in_at desc);
create index if not exists owner_known_networks_expiry on public.owner_known_networks(signed_in_at);
alter table public.owner_known_networks enable row level security;
revoke all on public.owner_known_networks from public, anon, authenticated, service_role;

create or replace function public.owner_network_known(p_hash text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.owner_known_networks
    where network_hash = p_hash and signed_in_at > now() - interval '90 days'
  );
$$;

-- A password change or reset ends the sign-in's auth session before it forgets
-- the networks. The lock and the session check keep a sign-in that was already
-- under way from adding its network back.
create or replace function public.remember_owner_network(p_owner_id uuid, p_session_id uuid, p_hash text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('known networks:' || p_owner_id::text, 0));
  insert into public.owner_known_networks as k (network_hash, owner_id, signed_in_at)
    select p_hash, p_owner_id, clock_timestamp()
    where exists (select 1 from auth.sessions s where s.id = p_session_id and s.user_id = p_owner_id)
    on conflict (network_hash, owner_id) do update set signed_in_at = excluded.signed_in_at;
  delete from public.owner_known_networks
    where owner_id = p_owner_id and network_hash not in (
      select n.network_hash from public.owner_known_networks n
      where n.owner_id = p_owner_id order by n.signed_in_at desc, n.network_hash limit 20
    );
end;
$$;

create or replace function public.forget_owner_networks(p_owner_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('known networks:' || p_owner_id::text, 0));
  delete from public.owner_known_networks where owner_id = p_owner_id;
end;
$$;

-- Deletes up to p_limit expired rows of each kind; known networks are new here.
drop function if exists public.purge_expired(integer);
create function public.purge_expired(p_limit integer)
returns table(sessions bigint, rate_limits bigint, delivery_keys bigint, known_networks bigint)
language sql security definer set search_path = '' as $$
  with s as (
    delete from public.owner_sessions where id in
      (select x.id from public.owner_sessions x where x.expires_at < now() limit p_limit) returning 1
  ), r as (
    delete from public.rate_limits where key in
      (select x.key from public.rate_limits x where x.reset_at < now() limit p_limit) and reset_at < now() returning 1
  ), k as (
    delete from public.delivery_keys where (actor_kind, actor_id, key_hash) in
      (select x.actor_kind, x.actor_id, x.key_hash from public.delivery_keys x where x.expires_at < now() limit p_limit)
      and expires_at < now() returning 1
  ), n as (
    delete from public.owner_known_networks where (network_hash, owner_id) in
      (select x.network_hash, x.owner_id from public.owner_known_networks x where x.signed_in_at < now() - interval '90 days' limit p_limit)
      and signed_in_at < now() - interval '90 days' returning 1
  )
  select (select count(*) from s), (select count(*) from r), (select count(*) from k), (select count(*) from n);
$$;

revoke all on function public.owner_network_known(text), public.remember_owner_network(uuid, uuid, text),
  public.forget_owner_networks(uuid), public.purge_expired(integer)
  from public, anon, authenticated;
grant execute on function public.owner_network_known(text), public.remember_owner_network(uuid, uuid, text),
  public.forget_owner_networks(uuid), public.purge_expired(integer)
  to service_role;
