-- Objects that deleted files leave in Storage. The rows are written by the same
-- transaction that deletes the file, whatever deletes it, so a failed or
-- interrupted Storage deletion is retried by the daily cleanup. Only the
-- functions below can reach the table.
create table if not exists public.storage_deletions (
  object_name text primary key,
  file_id uuid not null,
  tried_at timestamptz
);
create index if not exists storage_deletions_by_file on public.storage_deletions(file_id);
create index if not exists storage_deletions_due on public.storage_deletions(tried_at nulls first, object_name);
alter table public.storage_deletions enable row level security;
revoke all on public.storage_deletions from public, anon, authenticated, service_role;

-- Before the deletion, while the file's chunk records still exist.
create or replace function public.record_storage_deletion()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.storage_deletions (object_name, file_id)
    select old.object_path, old.id
    union select 'pending/' || old.id::text, old.id
    union select 'sealed/' || old.id::text, old.id
    union select c.object_path, old.id from public.file_upload_chunks c where c.file_id = old.id
    on conflict do nothing;
  return old;
end;
$$;
drop trigger if exists record_storage_deletion on public.files;
create trigger record_storage_deletion before delete on public.files
  for each row execute function public.record_storage_deletion();

-- The next objects to delete, of these files or (null) of all, that were not tried since p_before.
create or replace function public.due_storage_deletions(p_files uuid[], p_before timestamptz, p_limit integer)
returns setof text language sql stable security definer set search_path = '' as $$
  select d.object_name from public.storage_deletions d
  where (p_files is null or d.file_id = any(p_files)) and (d.tried_at is null or d.tried_at < p_before)
  order by d.tried_at nulls first, d.object_name limit p_limit;
$$;

-- Forgets objects that are gone, and marks ones that could not be deleted as tried.
create or replace function public.settle_storage_deletions(p_names text[], p_removed boolean, p_tried_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_removed then
    delete from public.storage_deletions where object_name = any(p_names);
  else
    update public.storage_deletions set tried_at = p_tried_at where object_name = any(p_names);
  end if;
end;
$$;

revoke all on function public.record_storage_deletion(), public.due_storage_deletions(uuid[], timestamptz, integer),
  public.settle_storage_deletions(text[], boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_storage_deletion(), public.due_storage_deletions(uuid[], timestamptz, integer),
  public.settle_storage_deletions(text[], boolean, timestamptz)
  to service_role;
