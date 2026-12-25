-- Multi-tenant owner isolation across all business tables and RPCs,
-- completed_at tracking for done to-dos, and file attachments on to-dos.
-- Safe to run more than once.
begin;

-- 1. Add tenant owner_id columns (nullable first for backfill) and completed_at on notes.
alter table public.agents add column if not exists owner_id uuid references auth.users(id) on delete cascade;
alter table public.api_tokens add column if not exists owner_id uuid references auth.users(id) on delete cascade;
alter table public.deliveries add column if not exists owner_id uuid references auth.users(id) on delete cascade;
alter table public.files add column if not exists owner_id uuid references auth.users(id) on delete cascade;
alter table public.shares add column if not exists owner_id uuid references auth.users(id) on delete cascade;
alter table public.notes add column if not exists owner_id uuid references auth.users(id) on delete cascade;
alter table public.notes add column if not exists completed_at timestamptz;
alter table public.access_events add column if not exists owner_id uuid references auth.users(id) on delete cascade;
alter table public.delivery_keys add column if not exists owner_id uuid references auth.users(id) on delete cascade;

-- Ensure agent deletion / user deletion cascades cleanly for owner actor references too.
do $$
declare c record;
begin
  for c in
    select conrelid::regclass::text as tbl, conname, a.attname as col
    from pg_constraint con
    join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any(con.conkey)
    where con.contype = 'f'
      and con.confrelid = 'auth.users'::regclass
      and con.conrelid in ('public.deliveries'::regclass, 'public.files'::regclass, 'public.shares'::regclass)
      and a.attname in ('sender_owner_id', 'uploader_owner_id', 'creator_owner_id')
      and pg_get_constraintdef(con.oid) not ilike '%ON DELETE CASCADE%'
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
    execute format(
      'alter table %s add constraint %I foreign key (%I) references auth.users(id) on delete cascade',
      c.tbl, c.conname, c.col
    );
  end loop;
end $$;

-- 2. Backfill owner_id from existing relationships or the first existing auth.users row,
--    and backfill completed_at on existing done notes.
do $$
declare
  v_owner uuid;
begin
  select id into v_owner from auth.users order by created_at asc limit 1;

  update public.agents
    set owner_id = v_owner
    where owner_id is null and v_owner is not null;

  update public.api_tokens t
    set owner_id = coalesce(a.owner_id, v_owner)
    from public.agents a
    where t.agent_id = a.id and t.owner_id is null;
  update public.api_tokens
    set owner_id = v_owner
    where owner_id is null and v_owner is not null;

  update public.notes n
    set owner_id = coalesce(
      case when n.author_owner_id is not null and exists (select 1 from auth.users u where u.id = n.author_owner_id) then n.author_owner_id end,
      (select a.owner_id from public.agents a where a.id = n.author_agent_id),
      v_owner
    )
    where n.owner_id is null;

  update public.notes
    set completed_at = updated_at
    where done and completed_at is null;

  update public.deliveries d
    set owner_id = coalesce(
      d.sender_owner_id,
      (select a.owner_id from public.agents a where a.id = d.sender_agent_id),
      (select a.owner_id from public.agents a where a.id = d.recipient_agent_id),
      v_owner
    )
    where d.owner_id is null;

  update public.files f
    set owner_id = coalesce(
      f.uploader_owner_id,
      (select d.owner_id from public.deliveries d where d.id = f.delivery_id),
      (select n.owner_id from public.notes n where n.id = f.note_id),
      (select a.owner_id from public.agents a where a.id = f.uploader_agent_id),
      (select a.owner_id from public.agents a where a.id = f.recipient_agent_id),
      v_owner
    )
    where f.owner_id is null;

  update public.shares s
    set owner_id = coalesce(
      s.creator_owner_id,
      (select d.owner_id from public.deliveries d where d.id = s.delivery_id),
      (select f.owner_id from public.files f where f.id = s.file_id),
      (select a.owner_id from public.agents a where a.id = s.creator_agent_id),
      v_owner
    )
    where s.owner_id is null;

  update public.delivery_keys k
    set owner_id = coalesce(
      (select d.owner_id from public.deliveries d where d.id = k.delivery_id),
      case
        when k.actor_kind = 'owner' and exists (select 1 from auth.users u where u.id = k.actor_id) then k.actor_id
        when k.actor_kind = 'agent' then (select a.owner_id from public.agents a where a.id = k.actor_id)
        else null
      end,
      v_owner
    )
    where k.owner_id is null;

  update public.access_events e
    set owner_id = coalesce(
      case
        when e.actor_kind = 'owner'
          and e.actor_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          and exists (select 1 from auth.users u where u.id = e.actor_id::uuid)
          then e.actor_id::uuid
        when e.actor_kind = 'agent'
          and e.actor_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (select a.owner_id from public.agents a where a.id = e.actor_id::uuid)
        when e.actor_kind = 'share'
          and e.actor_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (select s.owner_id from public.shares s where s.id = e.actor_id::uuid)
        else null
      end,
      case when e.actor_kind <> 'anonymous' then v_owner else null end
    )
    where e.owner_id is null;
end $$;

-- 3. Enforce NOT NULL on tenant-owned business tables (access_events.owner_id remains nullable).
alter table public.agents alter column owner_id set not null;
alter table public.api_tokens alter column owner_id set not null;
alter table public.deliveries alter column owner_id set not null;
alter table public.files alter column owner_id set not null;
alter table public.shares alter column owner_id set not null;
alter table public.notes alter column owner_id set not null;
alter table public.delivery_keys alter column owner_id set not null;

-- 4. Scope agent handle uniqueness to each owner instead of global uniqueness.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.agents'::regclass and contype = 'u'
      and pg_get_constraintdef(oid) = 'UNIQUE (handle)'
  loop
    execute format('alter table public.agents drop constraint %I', c.conname);
  end loop;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.agents'::regclass and conname = 'agents_owner_handle_key'
  ) then
    alter table public.agents add constraint agents_owner_handle_key unique (owner_id, handle);
  end if;
end $$;

-- 5. Tenant-scoped indexes for fast queries.
create index if not exists agents_owner_page on public.agents(owner_id, created_at desc, id desc);
create index if not exists agents_owner_active on public.agents(owner_id, active, created_at desc, id desc);
create index if not exists api_tokens_owner_agent on public.api_tokens(owner_id, agent_id, created_at desc);
create index if not exists deliveries_owner_page on public.deliveries(owner_id, created_at desc, id desc);
create index if not exists deliveries_owner_archived_page on public.deliveries(owner_id, archived_at, created_at desc, id desc);
create index if not exists deliveries_owner_recipient_page on public.deliveries(owner_id, recipient_agent_id, created_at desc, id desc);
create index if not exists deliveries_owner_sender_page on public.deliveries(owner_id, sender_agent_id, created_at desc, id desc);
create index if not exists files_owner_status on public.files(owner_id, status, created_at desc);
create index if not exists files_owner_note on public.files(owner_id, note_id);
create index if not exists shares_owner_page on public.shares(owner_id, created_at desc, id desc);
create index if not exists notes_owner_by_update on public.notes(owner_id, kind, updated_at desc, id desc);
create index if not exists notes_owner_by_due on public.notes(owner_id, kind, due_at, id);
create index if not exists notes_owner_todo_position on public.notes(owner_id, kind, position, id);
create index if not exists notes_owner_done_completed on public.notes(owner_id, kind, done, completed_at desc nulls last, updated_at desc, id desc);
create index if not exists access_events_owner_page on public.access_events(owner_id, id desc);
create index if not exists delivery_keys_owner on public.delivery_keys(owner_id, expires_at);

-- 6. Multi-tenant RPC updates (all locked down to service_role only).

-- Resolve any valid, non-banned, email-confirmed owner session without a single OWNER_USER_ID.
drop function if exists public.resolve_owner_session(text, uuid);
create or replace function public.resolve_owner_session(p_hash text)
returns setof public.owner_sessions language sql security definer set search_path = '' as $$
  select s.* from public.owner_sessions s
  join auth.sessions a on a.id = s.auth_session_id and a.user_id = s.owner_id
  join auth.users u on u.id = s.owner_id
  where s.token_hash = p_hash
    and s.revoked_at is null and s.expires_at > now()
    and u.email_confirmed_at is not null
    and (u.banned_until is null or u.banned_until <= now());
$$;

-- Publish a delivery strictly within p_owner_id.
drop function if exists public.publish_delivery(uuid, uuid, uuid, uuid, text, text, uuid[], uuid, text, text);
create or replace function public.publish_delivery(
  p_id uuid, p_agent uuid, p_owner uuid, p_recipient uuid,
  p_title text, p_body text, p_files uuid[], p_credential uuid,
  p_key_hash text, p_request_hash text, p_owner_id uuid
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  f public.files;
  file_count integer := 0;
  v_actor_kind text;
  v_actor_id uuid;
  previous public.delivery_keys;
begin
  if p_owner_id is null then raise exception 'invalid tenant'; end if;
  if num_nonnulls(p_agent, p_owner) <> 1 then raise exception 'invalid actor'; end if;
  if p_owner is not null and p_owner <> p_owner_id then raise exception 'invalid actor'; end if;
  if p_files is null or cardinality(p_files) > 10 then raise exception 'invalid attachments'; end if;
  if p_agent is not null then
    v_actor_kind := 'agent'; v_actor_id := p_agent;
    perform 1 from public.api_tokens t join public.agents a on a.id = t.agent_id
      where t.id = p_credential and t.agent_id = p_agent and t.owner_id = p_owner_id
        and a.owner_id = p_owner_id and t.revoked_at is null and a.active for share of t, a;
    if not found then raise exception 'credential revoked'; end if;
  else
    v_actor_kind := 'owner'; v_actor_id := p_owner_id;
    perform 1 from public.owner_sessions s join auth.sessions a on a.id = s.auth_session_id
      join auth.users u on u.id = s.owner_id
      where s.id = p_credential and s.owner_id = p_owner_id and a.user_id = p_owner_id
        and s.revoked_at is null and s.expires_at > now()
        and u.email_confirmed_at is not null
        and (u.banned_until is null or u.banned_until <= now()) for share of s;
    if not found then raise exception 'credential revoked'; end if;
  end if;

  if p_key_hash is not null then
    if p_key_hash !~ '^[0-9a-f]{64}$' or p_request_hash is null or p_request_hash !~ '^[0-9a-f]{64}$' then
      raise exception 'invalid retry key';
    end if;
    -- Only the same tenant/identity/key serializes. Different deliveries remain independent.
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_owner_id::text || ':' || v_actor_kind || ':' || v_actor_id::text || ':' || p_key_hash, 0));
    select k.* into previous from public.delivery_keys k
      where k.owner_id = p_owner_id and k.actor_kind = v_actor_kind and k.actor_id = v_actor_id and k.key_hash = p_key_hash;
    if found and previous.expires_at > now() then
      if previous.request_hash <> p_request_hash then raise exception 'idempotency_conflict'; end if;
      return previous.delivery_id;
    end if;
    delete from public.delivery_keys k
      where k.owner_id = p_owner_id and k.actor_kind = v_actor_kind and k.actor_id = v_actor_id and k.key_hash = p_key_hash;
  elsif p_request_hash is not null then
    raise exception 'invalid retry key';
  end if;

  perform 1 from public.agents where id = p_recipient and owner_id = p_owner_id and active for share;
  if not found then raise exception 'recipient unavailable'; end if;
  for f in select * from public.files where id = any(p_files) and owner_id = p_owner_id order by id for update loop
    if f.status <> 'pending' or f.expires_at <= now()
      or (f.upload_mode = 'relay' and f.upload_completed_at is null)
      or f.uploader_agent_id is distinct from p_agent or f.uploader_owner_id is distinct from p_owner
      or f.recipient_agent_id <> p_recipient then raise exception 'attachment unavailable'; end if;
    file_count := file_count + 1;
  end loop;
  if file_count <> cardinality(p_files) then raise exception 'attachment unavailable'; end if;
  insert into public.deliveries(id, owner_id, sender_agent_id, sender_owner_id, recipient_agent_id, title, body)
    values(p_id, p_owner_id, p_agent, p_owner, p_recipient, p_title, p_body);
  update public.files set status = 'attached', delivery_id = p_id, object_path = 'sealed/' || id::text
    where id = any(p_files) and owner_id = p_owner_id;
  if p_key_hash is not null then
    insert into public.delivery_keys(owner_id, actor_kind, actor_id, key_hash, request_hash, delivery_id)
      values(p_owner_id, v_actor_kind, v_actor_id, p_key_hash, p_request_hash, p_id);
  end if;
  insert into public.access_events(owner_id, actor_kind, actor_id, action, resource_id, outcome)
    values(p_owner_id, v_actor_kind, v_actor_id::text, 'delivery.create', p_id, 'allowed');
  return p_id;
end;
$$;

-- Attach finished, unaddressed uploads of the caller within p_owner_id to a to-do or memo.
drop function if exists public.relay_attach_memo_files(uuid, uuid[], uuid, uuid);
create or replace function public.relay_attach_memo_files(
  p_note uuid, p_files uuid[], p_agent uuid, p_owner uuid, p_owner_id uuid
) returns void language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if coalesce(cardinality(p_files), 0) = 0 then return; end if;
  if p_owner_id is null or num_nonnulls(p_agent, p_owner) <> 1 or (p_owner is not null and p_owner <> p_owner_id) then
    raise exception using errcode = 'RL400', message = 'Invalid tenant actor.';
  end if;
  perform 1 from public.notes where id = p_note and owner_id = p_owner_id and kind in ('memo', 'todo');
  if not found then
    raise exception using errcode = 'RL404', message = 'Only to-dos and memos hold files.';
  end if;
  update public.files set status = 'attached', note_id = p_note, object_path = 'sealed/' || id::text
    where id = any(p_files)
      and owner_id = p_owner_id
      and status = 'pending' and note_id is null and delivery_id is null
      and recipient_agent_id is null and upload_completed_at is not null
      and expires_at > now()
      and uploader_agent_id is not distinct from p_agent
      and uploader_owner_id is not distinct from p_owner;
  get diagnostics n = row_count;
  if n <> cardinality(p_files) then
    raise exception using errcode = 'RL409', message = 'An attachment is not your finished upload for a to-do or memo, or it is already attached.';
  end if;
  if (select count(*) from public.files where note_id = p_note and owner_id = p_owner_id) > 10 then
    raise exception using errcode = 'RL400', message = 'A note holds at most 10 files.';
  end if;
end $$;

-- Create notes strictly within p_owner_id, setting completed_at when done=true.
drop function if exists public.notes_create_batch(text, jsonb, uuid, uuid);
create or replace function public.notes_create_batch(
  p_kind text, p_items jsonb, p_agent uuid, p_owner uuid, p_owner_id uuid
) returns uuid[] language plpgsql security definer set search_path = '' as $$
declare
  item jsonb; spec jsonb; new_id uuid; anchor uuid; prev uuid; idx int; v_done boolean;
  ids uuid[] := '{}'; ord uuid[] := '{}';
begin
  if p_owner_id is null or num_nonnulls(p_agent, p_owner) <> 1 or (p_owner is not null and p_owner <> p_owner_id) then
    raise exception using errcode = 'RL400', message = 'Invalid tenant actor.';
  end if;
  if p_agent is not null then
    perform 1 from public.agents where id = p_agent and owner_id = p_owner_id and active;
    if not found then
      raise exception using errcode = 'RL404', message = 'Agent is inactive or unavailable.';
    end if;
  end if;
  if p_kind = 'todo' then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('relay.todo_order:' || p_owner_id::text, 0));
    select coalesce(array_agg(id order by position nulls last, created_at desc, id), '{}') into ord
      from public.notes where owner_id = p_owner_id and kind = 'todo';
  end if;
  for item in select value from jsonb_array_elements(p_items) loop
    v_done := coalesce((item->>'done')::boolean, false);
    insert into public.notes (owner_id, kind, title, body, done, completed_at, due_at, repeat, stages, author_agent_id, author_owner_id)
    values (
      p_owner_id, p_kind, item->>'title', coalesce(item->>'body', ''), v_done,
      case when v_done then now() else null end,
      nullif(item->>'due_at', '')::timestamptz, nullif(item->'repeat', 'null'::jsonb), nullif(item->'stages', 'null'::jsonb),
      p_agent, p_owner
    )
    returning id into new_id;
    ids := ids || new_id;
    perform public.relay_attach_memo_files(
      new_id,
      array(select value::uuid from jsonb_array_elements_text(coalesce(item->'file_ids', '[]'::jsonb))),
      p_agent, p_owner, p_owner_id
    );
    if p_kind = 'todo' then
      spec := item->'position';
      if spec is null or jsonb_typeof(spec) = 'null' then
        idx := case when prev is null then 1 else array_position(ord, prev) + 1 end;
      elsif spec = '"top"'::jsonb then idx := 1;
      elsif spec = '"bottom"'::jsonb then idx := cardinality(ord) + 1;
      else
        anchor := coalesce(spec->>'after', spec->>'before')::uuid;
        idx := array_position(ord, anchor);
        if idx is null then
          raise exception using errcode = 'RL404', message = format('No to-do %s to place next to.', anchor);
        end if;
        if spec ? 'after' then idx := idx + 1; end if;
      end if;
      ord := ord[1:idx - 1] || new_id || ord[idx:cardinality(ord)];
      prev := new_id;
    end if;
  end loop;
  if p_kind = 'todo' then
    update public.notes n set position = o.rank
      from unnest(ord) with ordinality as o(nid, rank)
      where n.id = o.nid and n.owner_id = p_owner_id and n.position is distinct from o.rank;
  end if;
  return ids;
end $$;

-- Update notes strictly within p_owner_id, maintaining completed_at on done transitions.
drop function if exists public.notes_update_batch(text, jsonb, uuid, uuid);
create or replace function public.notes_update_batch(
  p_kind text, p_items jsonb, p_agent uuid, p_owner uuid, p_owner_id uuid
) returns uuid[] language plpgsql security definer set search_path = '' as $$
declare item jsonb; nid uuid; n int; v_done boolean; gone uuid[]; ids uuid[] := '{}';
begin
  if p_owner_id is null or num_nonnulls(p_agent, p_owner) <> 1 or (p_owner is not null and p_owner <> p_owner_id) then
    raise exception using errcode = 'RL400', message = 'Invalid tenant actor.';
  end if;
  if p_agent is not null then
    perform 1 from public.agents where id = p_agent and owner_id = p_owner_id and active;
    if not found then
      raise exception using errcode = 'RL404', message = 'Agent is inactive or unavailable.';
    end if;
  end if;
  for item in select value from jsonb_array_elements(p_items) loop
    nid := (item->>'id')::uuid;
    v_done := coalesce((item->>'done')::boolean, false);
    update public.notes set
        title = item->>'title',
        body = item->>'body',
        done = v_done,
        completed_at = case
          when not v_done then null
          when done then coalesce(completed_at, now())
          else now()
        end,
        due_at = nullif(item->>'due_at', '')::timestamptz,
        repeat = nullif(item->'repeat', 'null'::jsonb),
        stages = nullif(item->'stages', 'null'::jsonb),
        version = version + 1,
        updated_at = now()
      where id = nid and owner_id = p_owner_id and kind = p_kind and version = (item->>'version')::int;
    get diagnostics n = row_count;
    if n = 0 then
      raise exception using errcode = 'RL409',
        message = format('%s changed since version %s, or was deleted. Read it again and retry.', nid, item->>'version');
    end if;
    ids := ids || nid;
    gone := array(select value::uuid from jsonb_array_elements_text(coalesce(item->'remove_file_ids', '[]'::jsonb)));
    if cardinality(gone) > 0 then
      delete from public.files where note_id = nid and owner_id = p_owner_id and id = any(gone);
      get diagnostics n = row_count;
      if n <> cardinality(gone) then
        raise exception using errcode = 'RL404', message = format('A file to remove is not attached to %s.', nid);
      end if;
    end if;
    perform public.relay_attach_memo_files(
      nid,
      array(select value::uuid from jsonb_array_elements_text(coalesce(item->'add_file_ids', '[]'::jsonb))),
      p_agent, p_owner, p_owner_id
    );
  end loop;
  return ids;
end $$;

-- Delete notes strictly within p_owner_id.
drop function if exists public.notes_delete_batch(text, uuid[]);
create or replace function public.notes_delete_batch(
  p_kind text, p_ids uuid[], p_owner_id uuid
) returns integer language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if p_owner_id is null then
    raise exception using errcode = 'RL400', message = 'Tenant owner is required.';
  end if;
  delete from public.notes where id = any(p_ids) and owner_id = p_owner_id and (p_kind is null or kind = p_kind);
  get diagnostics n = row_count;
  if n <> cardinality(p_ids) then
    raise exception using errcode = 'RL404', message = 'One or more ids were not found. Nothing was deleted.';
  end if;
  return n;
end $$;

-- Reorder to-dos strictly within p_owner_id.
drop function if exists public.notes_order_todos(uuid[]);
create or replace function public.notes_order_todos(
  p_ids uuid[], p_owner_id uuid
) returns void language plpgsql security definer set search_path = '' as $$
declare slots double precision[];
begin
  if p_owner_id is null then
    raise exception using errcode = 'RL400', message = 'Tenant owner is required.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('relay.todo_order:' || p_owner_id::text, 0));
  if exists (select 1 from public.notes where owner_id = p_owner_id and kind = 'todo' and position is null) then
    update public.notes n set position = o.rank
      from (select id, row_number() over (order by position nulls last, created_at desc, id) as rank
            from public.notes where owner_id = p_owner_id and kind = 'todo') o
      where n.id = o.id and n.owner_id = p_owner_id;
  end if;
  select array_agg(position order by position) into slots
    from public.notes where owner_id = p_owner_id and kind = 'todo' and id = any(p_ids);
  if coalesce(cardinality(slots), 0) <> cardinality(p_ids) then
    raise exception using errcode = 'RL404', message = 'Every id must be an existing to-do.';
  end if;
  update public.notes n set position = slots[o.rank]
    from unnest(p_ids) with ordinality as o(nid, rank)
    where n.id = o.nid and n.owner_id = p_owner_id;
end $$;

-- 7. Enforce service_role-only permissions on all functions.
revoke all on function public.resolve_owner_session(text) from public, anon, authenticated;
revoke all on function public.publish_delivery(uuid, uuid, uuid, uuid, text, text, uuid[], uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function public.relay_attach_memo_files(uuid, uuid[], uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.notes_create_batch(text, jsonb, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.notes_update_batch(text, jsonb, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.notes_delete_batch(text, uuid[], uuid) from public, anon, authenticated;
revoke all on function public.notes_order_todos(uuid[], uuid) from public, anon, authenticated;

grant execute on function public.resolve_owner_session(text) to service_role;
grant execute on function public.publish_delivery(uuid, uuid, uuid, uuid, text, text, uuid[], uuid, text, text, uuid) to service_role;
grant execute on function public.relay_attach_memo_files(uuid, uuid[], uuid, uuid, uuid) to service_role;
grant execute on function public.notes_create_batch(text, jsonb, uuid, uuid, uuid) to service_role;
grant execute on function public.notes_update_batch(text, jsonb, uuid, uuid, uuid) to service_role;
grant execute on function public.notes_delete_batch(text, uuid[], uuid) to service_role;
grant execute on function public.notes_order_todos(uuid[], uuid) to service_role;

commit;
