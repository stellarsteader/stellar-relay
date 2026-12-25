-- Agent browser identities use Supabase Auth; no public signup or owner access.
begin;
alter table public.agents
  add column auth_user_id uuid unique references auth.users(id) on delete set null,
  add column web_login_enabled boolean not null default false,
  add column web_auth_version integer not null default 0;

create table public.agent_web_sessions (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.agents(id) on delete cascade,
  token_hash text unique not null check (token_hash ~ '^[0-9a-f]{64}$'),
  auth_session_id uuid not null,
  auth_version integer not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index agent_web_sessions_agent on public.agent_web_sessions(agent_id);
alter table public.agent_web_sessions enable row level security;
revoke all on public.agent_web_sessions from public, anon, authenticated;
grant all on public.agent_web_sessions to service_role;

create function public.resolve_agent_web_session(p_hash text)
returns table(id uuid, agent_id uuid, handle text)
language sql security definer set search_path = '' as $$
  select s.id, g.id, g.handle from public.agent_web_sessions s
  join public.agents g on g.id = s.agent_id
  join auth.sessions a on a.id = s.auth_session_id and a.user_id = g.auth_user_id
  join auth.users u on u.id = g.auth_user_id
  where s.token_hash = p_hash and s.revoked_at is null and s.expires_at > now()
    and g.active and g.web_login_enabled and s.auth_version = g.web_auth_version
    and (u.banned_until is null or u.banned_until <= now());
$$;
revoke all on function public.resolve_agent_web_session(text) from public, anon, authenticated;
grant execute on function public.resolve_agent_web_session(text) to service_role;

create function public.set_agent_web_access(p_agent uuid, p_user uuid, p_enabled boolean)
returns public.agents language plpgsql security definer set search_path = '' as $$
declare result public.agents;
begin
  update public.agents set auth_user_id = p_user, web_login_enabled = p_enabled,
    web_auth_version = web_auth_version + 1 where id = p_agent returning * into result;
  if not found then raise exception 'agent unavailable'; end if;
  update public.agent_web_sessions set revoked_at = now()
    where agent_id = p_agent and revoked_at is null;
  return result;
end;
$$;
revoke all on function public.set_agent_web_access(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function public.set_agent_web_access(uuid,uuid,boolean) to service_role;

-- Existing uploads retain their legacy transport. New reservations use Relay.
alter table public.files
  add column upload_mode text not null default 'direct' check (upload_mode in ('direct','relay')),
  add column upload_completed_at timestamptz;
create table public.file_upload_chunks (
  file_id uuid not null references public.files(id) on delete cascade,
  part_index integer not null check (part_index between 0 and 16),
  size integer not null check (size between 1 and 3000000),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  object_path text not null unique,
  created_at timestamptz not null default now(),
  primary key(file_id,part_index)
);
alter table public.file_upload_chunks enable row level security;
revoke all on public.file_upload_chunks from public, anon, authenticated;
grant all on public.file_upload_chunks to service_role;

create or replace function public.publish_delivery(
  p_id uuid, p_agent uuid, p_owner uuid, p_recipient uuid,
  p_title text, p_body text, p_files uuid[], p_credential uuid,
  p_key_hash text, p_request_hash text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  f public.files;
  file_count integer := 0;
  v_actor_kind text;
  v_actor_id uuid;
  previous public.delivery_keys;
begin
  if num_nonnulls(p_agent, p_owner) <> 1 then raise exception 'invalid actor'; end if;
  if p_files is null or cardinality(p_files) > 10 then raise exception 'invalid attachments'; end if;
  if p_agent is not null then
    v_actor_kind := 'agent'; v_actor_id := p_agent;
    perform 1 from public.api_tokens t join public.agents a on a.id = t.agent_id
      where t.id = p_credential and t.agent_id = p_agent and t.revoked_at is null and a.active for share of t, a;
    if not found then
      perform 1 from public.agent_web_sessions s
        join public.agents g on g.id = s.agent_id
        join auth.sessions a on a.id = s.auth_session_id and a.user_id = g.auth_user_id
        join auth.users u on u.id = g.auth_user_id
        where s.id = p_credential and s.agent_id = p_agent and g.active
          and g.web_login_enabled and s.auth_version = g.web_auth_version
          and s.revoked_at is null and s.expires_at > now()
          and (u.banned_until is null or u.banned_until <= now()) for share of s, g;
      if not found then raise exception 'credential revoked'; end if;
    end if;
  else
    v_actor_kind := 'owner'; v_actor_id := p_owner;
    perform 1 from public.owner_sessions s join auth.sessions a on a.id = s.auth_session_id
      join auth.users u on u.id = s.owner_id
      where s.id = p_credential and s.owner_id = p_owner and a.user_id = p_owner
        and s.revoked_at is null and s.expires_at > now()
        and (u.banned_until is null or u.banned_until <= now()) for share of s;
    if not found then raise exception 'credential revoked'; end if;
  end if;

  if p_key_hash is not null then
    if p_key_hash !~ '^[0-9a-f]{64}$' or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$' then
      raise exception 'invalid retry key';
    end if;
    -- Only the same identity/key serializes. Different deliveries remain independent.
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_actor_kind || ':' || v_actor_id::text || ':' || p_key_hash, 0));
    select k.* into previous from public.delivery_keys k
      where k.actor_kind = v_actor_kind and k.actor_id = v_actor_id and k.key_hash = p_key_hash;
    if found and previous.expires_at > now() then
      if previous.request_hash <> p_request_hash then raise exception 'idempotency_conflict'; end if;
      return previous.delivery_id;
    end if;
    delete from public.delivery_keys k where k.actor_kind = v_actor_kind and k.actor_id = v_actor_id and k.key_hash = p_key_hash;
  elsif p_request_hash is not null then
    raise exception 'invalid retry key';
  end if;

  perform 1 from public.agents where id = p_recipient and active for share;
  if not found then raise exception 'recipient unavailable'; end if;
  for f in select * from public.files where id = any(p_files) order by id for update loop
    if f.status <> 'pending' or f.expires_at <= now()
      or (f.upload_mode = 'relay' and f.upload_completed_at is null)
      or f.uploader_agent_id is distinct from p_agent or f.uploader_owner_id is distinct from p_owner
      or f.recipient_agent_id <> p_recipient then raise exception 'attachment unavailable'; end if;
    file_count := file_count + 1;
  end loop;
  if file_count <> cardinality(p_files) then raise exception 'attachment unavailable'; end if;
  insert into public.deliveries(id, sender_agent_id, sender_owner_id, recipient_agent_id, title, body)
    values(p_id, p_agent, p_owner, p_recipient, p_title, p_body);
  update public.files set status = 'attached', delivery_id = p_id, object_path = 'sealed/' || id::text
    where id = any(p_files);
  if p_key_hash is not null then
    insert into public.delivery_keys(actor_kind, actor_id, key_hash, request_hash, delivery_id)
      values(v_actor_kind, v_actor_id, p_key_hash, p_request_hash, p_id);
  end if;
  insert into public.access_events(actor_kind, actor_id, action, resource_id, outcome)
    values(v_actor_kind, v_actor_id::text, 'delivery.create', p_id, 'allowed');
  return p_id;
end;
$$;
revoke all on function public.publish_delivery(uuid,uuid,uuid,uuid,text,text,uuid[],uuid,text,text) from public, anon, authenticated;
grant execute on function public.publish_delivery(uuid,uuid,uuid,uuid,text,text,uuid[],uuid,text,text) to service_role;

commit;
