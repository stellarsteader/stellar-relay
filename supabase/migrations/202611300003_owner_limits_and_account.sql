-- Owner limits, retryable account deletion and tenant-scoped chunk metadata.
delete from public.access_events where owner_id is null;

create table if not exists public.owner_deletions (
  owner_id uuid primary key references auth.users(id) on delete cascade
);
alter table public.owner_deletions add column if not exists last_file_id uuid not null
  default '00000000-0000-0000-0000-000000000000';
alter table public.owner_deletions enable row level security;
revoke all on public.owner_deletions from public, anon, authenticated;
grant select, update (last_file_id) on public.owner_deletions to service_role;

alter table public.file_upload_chunks add column if not exists owner_id uuid;
update public.file_upload_chunks c set owner_id = f.owner_id
from public.files f where f.id = c.file_id and c.owner_id is null;
alter table public.file_upload_chunks alter column owner_id set not null;
create unique index if not exists files_owner_and_id on public.files(owner_id, id);
do $$
begin
  if not exists (select 1 from pg_catalog.pg_constraint where conrelid = 'public.file_upload_chunks'::regclass and conname = 'file_upload_chunks_owner_file_fkey') then
    alter table public.file_upload_chunks add constraint file_upload_chunks_owner_file_fkey
      foreign key (owner_id, file_id) references public.files(owner_id, id) on delete cascade;
  end if;
end;
$$;

create or replace function public.owner_usage(p_owner_id uuid)
returns table(storage_bytes bigint, agents bigint)
language sql stable set search_path = '' as $$
  select
    (select coalesce(sum(f.size), 0)::bigint from public.files f
     where f.owner_id = p_owner_id and (f.status = 'attached' or (f.status = 'pending' and f.expires_at > statement_timestamp()))),
    (select count(*) from public.agents a where a.owner_id = p_owner_id);
$$;

create or replace function public.reserve_owner_upload(
  p_owner_id uuid, p_limit bigint, p_id uuid, p_agent uuid, p_recipient uuid,
  p_name text, p_size bigint, p_content_type text
) returns table(reserved boolean, storage_bytes bigint)
language plpgsql set search_path = '' as $$
declare v_used bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('owner write:' || p_owner_id::text, 0));
  select u.storage_bytes into v_used from public.owner_usage(p_owner_id) u;
  if p_size > p_limit - v_used then return query select false, v_used; return; end if;
  insert into public.files (id, owner_id, uploader_agent_id, uploader_owner_id, recipient_agent_id, name, size, content_type, object_path, upload_mode)
    values (p_id, p_owner_id, p_agent, case when p_agent is null then p_owner_id end, p_recipient, p_name, p_size, p_content_type, 'pending/' || p_id::text, 'relay');
  return query select true, v_used + p_size;
end;
$$;

create or replace function public.create_owner_agent(p_owner_id uuid, p_limit bigint, p_handle text, p_display_name text)
returns table(id uuid, handle text, display_name text, active boolean, created_at timestamptz)
language plpgsql set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('owner write:' || p_owner_id::text, 0));
  if (select count(*) from public.agents a where a.owner_id = p_owner_id) >= p_limit then return; end if;
  return query
    insert into public.agents as a (owner_id, handle, display_name) values (p_owner_id, p_handle, p_display_name)
    returning a.id, a.handle, a.display_name, a.active, a.created_at;
end;
$$;

-- The deletion marker survives a Storage or Auth failure. Keep owner sessions
-- available for the password-verified retry while cutting off other API access.
create or replace function public.start_owner_deletion(p_owner_id uuid)
returns void language plpgsql set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('owner write:' || p_owner_id::text, 0));
  insert into public.owner_deletions (owner_id) values (p_owner_id) on conflict do nothing;
end;
$$;

-- Drain database writes that were already in progress when deletion started.
-- In-flight Storage writers also recheck the file after writing.
create or replace function public.require_active_owner()
returns trigger language plpgsql set search_path = '' as $$
begin
  -- An older app instance can finish chunk writes during a rolling deploy.
  if TG_TABLE_NAME = 'file_upload_chunks' and new.owner_id is null then
    select f.owner_id into new.owner_id from public.files f where f.id = new.file_id;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('owner write:' || new.owner_id::text, 0));
  if exists (select 1 from public.owner_deletions where owner_id = new.owner_id) then
    raise exception 'owner deletion in progress' using errcode = '55000';
  end if;
  if TG_TABLE_NAME = 'files' and TG_OP = 'UPDATE' then
    if old.status = 'pending' and new.status = 'attached' and old.expires_at <= clock_timestamp() then
      raise exception using errcode = 'RL409', message = 'attachment unavailable';
    end if;
  end if;
  return new;
end;
$$;

do $$
declare tenant_table text;
begin
  foreach tenant_table in array array['agents', 'files', 'file_upload_chunks'] loop
    execute format('drop trigger if exists require_active_owner on public.%I', tenant_table);
    execute format('create trigger require_active_owner before insert or update on public.%I for each row execute function public.require_active_owner()', tenant_table);
  end loop;
  foreach tenant_table in array array['api_tokens', 'shares'] loop
    execute format('drop trigger if exists require_active_owner on public.%I', tenant_table);
    execute format('create trigger require_active_owner before insert on public.%I for each row execute function public.require_active_owner()', tenant_table);
  end loop;
end;
$$;

-- A credential hash is a trusted tenant selector before the actor exists.
create or replace function public.resolve_agent_token(p_hash text)
returns table(id uuid, agent_id uuid, owner_id uuid, last_used_at timestamptz, handle text)
language sql stable set search_path = '' as $$
  select t.id, t.agent_id, t.owner_id, t.last_used_at, a.handle
  from public.api_tokens t join public.agents a on a.id = t.agent_id and a.owner_id = t.owner_id
  where t.token_hash = p_hash and t.revoked_at is null and a.active
    and not exists (select 1 from public.owner_deletions d where d.owner_id = t.owner_id);
$$;

create or replace function public.resolve_share(p_hash text)
returns setof public.shares language sql stable set search_path = '' as $$
  select s.* from public.shares s where s.token_hash = p_hash
    and not exists (select 1 from public.owner_deletions d where d.owner_id = s.owner_id);
$$;

create or replace function public.owner_auth_session_active(p_owner_id uuid, p_session_id uuid)
returns boolean language sql security definer set search_path = '' as $$
  select exists (
    select 1 from auth.sessions where id = p_session_id and user_id = p_owner_id
  );
$$;

revoke all on function public.owner_usage(uuid),
  public.reserve_owner_upload(uuid, bigint, uuid, uuid, uuid, text, bigint, text),
  public.create_owner_agent(uuid, bigint, text, text), public.start_owner_deletion(uuid),
  public.require_active_owner(), public.owner_auth_session_active(uuid, uuid),
  public.resolve_agent_token(text), public.resolve_share(text)
  from public, anon, authenticated;
grant execute on function public.owner_usage(uuid),
  public.reserve_owner_upload(uuid, bigint, uuid, uuid, uuid, text, bigint, text),
  public.create_owner_agent(uuid, bigint, text, text), public.start_owner_deletion(uuid),
  public.require_active_owner(), public.owner_auth_session_active(uuid, uuid),
  public.resolve_agent_token(text), public.resolve_share(text)
  to service_role;

drop function if exists public.resolve_owner_session(text);
create or replace function public.resolve_owner_session(p_hash text, p_allow_deleting boolean default false)
returns setof public.owner_sessions language sql stable security definer set search_path = '' as $$
  select s.* from public.owner_sessions s
  join auth.sessions a on a.id = s.auth_session_id and a.user_id = s.owner_id
  join auth.users u on u.id = s.owner_id
  where s.token_hash = p_hash
    and s.revoked_at is null and s.expires_at > now()
    and u.email_confirmed_at is not null
    and (u.banned_until is null or u.banned_until <= now())
    and (p_allow_deleting or not exists (select 1 from public.owner_deletions d where d.owner_id = s.owner_id));
$$;
revoke all on function public.resolve_owner_session(text, boolean) from public, anon, authenticated;
grant execute on function public.resolve_owner_session(text, boolean) to service_role;
