-- Completed delivery retry records only. No queue, task runner, or workflow state.
create table public.delivery_keys (
  actor_kind text not null check (actor_kind in ('agent','owner')),
  actor_id uuid not null,
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  delivery_id uuid not null references public.deliveries(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  primary key(actor_kind, actor_id, key_hash)
);
create index delivery_keys_expiry on public.delivery_keys(expires_at);
alter table public.delivery_keys enable row level security;
revoke all on public.delivery_keys from public, anon, authenticated;
grant all on public.delivery_keys to service_role;

drop function public.publish_delivery(uuid,uuid,uuid,uuid,text,text,uuid[],uuid);
create function public.publish_delivery(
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
    if not found then raise exception 'credential revoked'; end if;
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
