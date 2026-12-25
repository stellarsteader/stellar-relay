-- Daily cleanup (src/lib/cleanup.ts): what it has left to do, read from what
-- Storage and these tables really hold. Storage objects are only read here;
-- they are deleted through the Storage API.
create index if not exists files_pending_expiry on public.files(expires_at) where status = 'pending';
create index if not exists owner_sessions_expiry on public.owner_sessions(expires_at);

-- An upload counts until its row is deleted, which happens only after its objects are gone.
create or replace function public.owner_usage(p_owner_id uuid)
returns table(storage_bytes bigint, agents bigint)
language sql stable set search_path = '' as $$
  select
    (select coalesce(sum(f.size), 0)::bigint from public.files f where f.owner_id = p_owner_id),
    (select count(*) from public.agents a where a.owner_id = p_owner_id);
$$;

-- Every object stored for these uploads, registered as a chunk or not.
create or replace function public.upload_objects(p_bucket text, p_files uuid[], p_limit integer)
returns setof text language sql stable security definer set search_path = '' as $$
  select o.name from storage.objects o
  where o.bucket_id = p_bucket
    and (o.name like 'pending/%' or o.name like 'chunks/%' or o.name = any(array(select 'sealed/' || id::text from pg_catalog.unnest(p_files) id)))
    and pg_catalog.split_part(o.name, '/', 2) = any(p_files::text[])
  limit p_limit;
$$;

-- Staging copies and chunk records of files that are already attached. Their sealed objects are never listed.
create or replace function public.staging_leftovers(p_bucket text, p_limit integer)
returns table(file_id uuid, object_name text) language sql stable security definer set search_path = '' as $$
  select f.id, o.name from storage.objects o
    join public.files f on f.id::text = pg_catalog.split_part(o.name, '/', 2)
    where o.bucket_id = p_bucket and (o.name like 'pending/%' or o.name like 'chunks/%')
      and f.status = 'attached' and o.name <> f.object_path
  union
  select f.id, c.object_path from public.file_upload_chunks c
    join public.files f on f.id = c.file_id
    where f.status = 'attached' and c.object_path <> f.object_path
  limit p_limit;
$$;

-- Deletes up to p_limit expired rows of each kind.
create or replace function public.purge_expired(p_limit integer)
returns table(sessions bigint, rate_limits bigint, delivery_keys bigint)
language sql set search_path = '' as $$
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
  )
  select (select count(*) from s), (select count(*) from r), (select count(*) from k);
$$;

revoke all on function public.owner_usage(uuid), public.upload_objects(text, uuid[], integer),
  public.staging_leftovers(text, integer), public.purge_expired(integer)
  from public, anon, authenticated;
grant execute on function public.owner_usage(uuid), public.upload_objects(text, uuid[], integer),
  public.staging_leftovers(text, integer), public.purge_expired(integer)
  to service_role;
