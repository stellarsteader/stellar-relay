-- One lock order for everything that writes several notes or files, so that no two
-- calls wait for each other: the account's to-do order, then notes by id, then
-- files by id, then the account's write lock (require_active_owner takes it when a
-- file row changes).

create or replace function public.lock_files(p_owner_id uuid, p_ids uuid[])
returns void language sql security definer set search_path = '' as $$
  select 1 from public.files where owner_id = p_owner_id and id = any(p_ids) order by id for update;
$$;

-- As before, with the to-dos locked first.
create or replace function public.notes_order_todos(p_ids uuid[], p_owner_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare slots double precision[];
begin
  if p_owner_id is null then
    raise exception using errcode = 'RL400', message = 'Tenant owner is required.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('relay.todo_order:' || p_owner_id::text, 0));
  if exists (select 1 from public.notes where owner_id = p_owner_id and kind = 'todo' and position is null) then
    perform public.notes_renumber_todos(p_owner_id);
  end if;
  perform 1 from public.notes
    where owner_id = p_owner_id and kind = 'todo' and id = any(p_ids) order by id for update;
  select array_agg(position order by position) into slots
    from public.notes where owner_id = p_owner_id and kind = 'todo' and id = any(p_ids);
  if coalesce(cardinality(slots), 0) <> cardinality(p_ids) then
    raise exception using errcode = 'RL404', message = 'Every id must be an existing to-do.';
  end if;
  update public.notes n set position = slots[o.rank]
    from unnest(p_ids) with ordinality as o(nid, rank)
    where n.id = o.nid and n.owner_id = p_owner_id;
end $$;

-- As before, with the notes and their files locked first.
create or replace function public.notes_delete_batch(p_kind text, p_ids uuid[], p_owner_id uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if p_owner_id is null then
    raise exception using errcode = 'RL400', message = 'Tenant owner is required.';
  end if;
  perform 1 from public.notes
    where owner_id = p_owner_id and id = any(p_ids) and (p_kind is null or kind = p_kind) order by id for update;
  perform public.lock_files(p_owner_id, array(
    select f.id from public.files f where f.owner_id = p_owner_id and f.note_id = any(p_ids)));
  delete from public.notes where id = any(p_ids) and owner_id = p_owner_id and (p_kind is null or kind = p_kind);
  get diagnostics n = row_count;
  if n <> cardinality(p_ids) then
    raise exception using errcode = 'RL404', message = 'One or more ids were not found. Nothing was deleted.';
  end if;
  return n;
end $$;

-- As before, with the files of the whole batch locked before the first is attached.
create or replace function public.notes_create_batch(
  p_kind text, p_items jsonb, p_agent uuid, p_owner uuid, p_owner_id uuid, p_limit bigint default null
) returns uuid[] language plpgsql security definer set search_path = '' as $$
declare
  item jsonb; new_id uuid; missing text; v_done boolean; v_count bigint; crowded boolean;
  positions double precision[]; ids uuid[] := '{}';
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
  -- One lock per account for creating notes of any kind and for the to-do order.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('relay.todo_order:' || p_owner_id::text, 0));
  if p_limit is not null then
    select count(*) into v_count from public.notes where owner_id = p_owner_id;
    if v_count + jsonb_array_length(p_items) > p_limit then
      raise exception using errcode = 'RLN09',
        message = format('This account can have at most %s to-dos, reminders and memos together, done and archived ones included, and has %s. Delete some before creating %s more.',
          p_limit, v_count, jsonb_array_length(p_items));
    end if;
  end if;

  if p_kind = 'todo' then
    select coalesce(i.value->'position'->>'after', i.value->'position'->>'before') into missing
      from jsonb_array_elements(p_items) with ordinality i(value, ord)
      where jsonb_typeof(i.value->'position') = 'object' and not exists (
        select 1 from public.notes n where n.owner_id = p_owner_id and n.kind = 'todo'
          and n.id = coalesce(i.value->'position'->>'after', i.value->'position'->>'before')::uuid)
      order by i.ord limit 1;
    if found then
      raise exception using errcode = 'RL404', message = format('No to-do %s to place next to.', missing);
    end if;
    if exists (select 1 from public.notes where owner_id = p_owner_id and kind = 'todo' and position is null) then
      perform public.notes_renumber_todos(p_owner_id);
    end if;
    loop
      with items as (
        select i.ord, nullif(i.value->'position', 'null'::jsonb) as spec
        from jsonb_array_elements(p_items) with ordinality i(value, ord)
      ), runs as (
        select ord, spec, count(*) filter (where spec is not null or ord = 1) over (order by ord) as run from items
      ), gaps as (
        select r.run,
          case when r.spec = '"bottom"'::jsonb or r.spec ? 'before' then r.run else -r.run end as turn,
          -- The positions on either side; null at an end of the list.
          case
            when r.spec = '"bottom"'::jsonb then
              (select max(t.position) from public.notes t where t.owner_id = p_owner_id and t.kind = 'todo')
            when r.spec ? 'after' then a.position
            when r.spec ? 'before' then
              (select max(t.position) from public.notes t where t.owner_id = p_owner_id and t.kind = 'todo'
                and t.position <= a.position and t.id <> a.id)
          end as low,
          case
            when r.spec = '"bottom"'::jsonb then null
            when r.spec ? 'after' then
              (select min(t.position) from public.notes t where t.owner_id = p_owner_id and t.kind = 'todo'
                and t.position >= a.position and t.id <> a.id)
            when r.spec ? 'before' then a.position
            else (select min(t.position) from public.notes t where t.owner_id = p_owner_id and t.kind = 'todo')
          end as high
        from runs r
        left join public.notes a on a.owner_id = p_owner_id and a.kind = 'todo'
          and a.id = coalesce(r.spec->>'after', r.spec->>'before')::uuid
        where r.spec is not null or r.ord = 1
      ), placed as (
        select r.ord, g.low, g.high, count(*) over (partition by g.low) as size,
          row_number() over (partition by g.low order by g.turn, r.ord) as rank
        from runs r join gaps g using (run)
      )
      select array_agg(
          case
            when low is null and high is null then rank
            when low is null then high - (size - rank + 1)
            when high is null then low + rank
            else low + (high - low) * rank / (size + 1)
          end order by ord),
        coalesce(bool_or((high - low) / (size + 1) < 1e-6), false)
        into positions, crowded from placed;
      exit when not crowded;
      perform public.notes_renumber_todos(p_owner_id);
    end loop;
  end if;

  perform public.lock_files(p_owner_id, array(
    select f.value::uuid from jsonb_array_elements(p_items) i,
      jsonb_array_elements_text(coalesce(i.value->'file_ids', '[]'::jsonb)) f));
  for item in select value from jsonb_array_elements(p_items) loop
    v_done := coalesce((item->>'done')::boolean, false);
    insert into public.notes (owner_id, kind, title, body, done, completed_at, due_at, repeat, stages, position, author_agent_id, author_owner_id)
    values (
      p_owner_id, p_kind, item->>'title', coalesce(item->>'body', ''), v_done,
      case when v_done then now() else null end,
      nullif(item->>'due_at', '')::timestamptz, nullif(item->'repeat', 'null'::jsonb), nullif(item->'stages', 'null'::jsonb),
      positions[cardinality(ids) + 1], p_agent, p_owner
    )
    returning id into new_id;
    ids := ids || new_id;
    perform public.relay_attach_memo_files(
      new_id,
      array(select value::uuid from jsonb_array_elements_text(coalesce(item->'file_ids', '[]'::jsonb))),
      p_agent, p_owner, p_owner_id
    );
  end loop;
  return ids;
end $$;

-- As before, with the files of the whole batch locked before the first is attached or removed.
create or replace function public.notes_update_batch(
  p_kind text, p_items jsonb, p_agent uuid, p_owner uuid, p_owner_id uuid
) returns uuid[] language plpgsql security definer set search_path = '' as $$
declare
  item jsonb; nid uuid; n int; v_done boolean; gone uuid[]; ids uuid[] := '{}';
  v_archived_at timestamptz; v_archive_version int; v_want boolean;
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
  perform 1 from public.notes
    where owner_id = p_owner_id and kind = p_kind
      and id = any(array(select (value->>'id')::uuid from jsonb_array_elements(p_items)))
    order by id
    for update;
  perform public.lock_files(p_owner_id, array(
    select f.value::uuid from jsonb_array_elements(p_items) i, jsonb_array_elements_text(
      coalesce(i.value->'add_file_ids', '[]'::jsonb) || coalesce(i.value->'remove_file_ids', '[]'::jsonb)) f));
  for item in select value from jsonb_array_elements(p_items) loop
    nid := (item->>'id')::uuid;
    select archived_at, archive_version into v_archived_at, v_archive_version
      from public.notes where id = nid and owner_id = p_owner_id and kind = p_kind;
    if not found then
      raise exception using errcode = 'RL409',
        message = format('%s changed since version %s, or was deleted. Read it again and retry.', nid, item->>'version');
    end if;
    if (item ? 'archived' or item ? 'if_archive_version') and p_kind <> 'memo' then
      raise exception using errcode = 'RL400', message = 'Only memos can be archived.';
    end if;
    if item ? 'if_archive_version' and (item->>'if_archive_version')::int <> v_archive_version then
      raise exception using errcode = 'RLA09',
        message = format('The archive state of %s changed since archive_version %s (now %s). Read it again and retry.', nid, item->>'if_archive_version', v_archive_version);
    end if;

    if item ? 'title' then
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
          updated_at = now(),
          editor_kind = case when p_agent is null then 'owner' else 'agent' end,
          editor_agent_id = p_agent
        where id = nid and owner_id = p_owner_id and kind = p_kind and version = (item->>'version')::int;
      get diagnostics n = row_count;
      if n = 0 then
        raise exception using errcode = 'RL409',
          message = format('%s changed since version %s, or was deleted. Read it again and retry.', nid, item->>'version');
      end if;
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
    end if;

    if item ? 'archived' then
      v_want := (item->>'archived')::boolean;
      if v_want and v_archived_at is null then
        update public.notes set archived_at = now(), archive_version = archive_version + 1
          where id = nid and owner_id = p_owner_id and kind = p_kind;
      elsif not v_want and v_archived_at is not null then
        update public.notes set archived_at = null, archive_version = archive_version + 1
          where id = nid and owner_id = p_owner_id and kind = p_kind;
      end if;
    end if;
    ids := ids || nid;
  end loop;
  return ids;
end $$;

-- Deletes an agent that nothing but notes and their files still names. Those keep
-- their row and lose the name, which locks them in no particular order.
create or replace function public.delete_owner_agent(p_owner_id uuid, p_agent uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.notes
    where owner_id = p_owner_id and (author_agent_id = p_agent or editor_agent_id = p_agent) order by id for update;
  perform public.lock_files(p_owner_id, array(
    select f.id from public.files f where f.owner_id = p_owner_id and f.uploader_agent_id = p_agent));
  delete from public.agents where id = p_agent and owner_id = p_owner_id;
end $$;

-- As before, but like consume_rates it never waits for a counter that a request holds.
create or replace function public.purge_expired(p_limit integer)
returns table(sessions bigint, rate_limits bigint, delivery_keys bigint, known_networks bigint)
language sql security definer set search_path = '' as $$
  with s as (
    delete from public.owner_sessions where id in
      (select x.id from public.owner_sessions x where x.expires_at < now() limit p_limit) returning 1
  ), r as (
    delete from public.rate_limits where key in
      (select x.key from public.rate_limits x where x.reset_at < now() limit p_limit for update skip locked) and reset_at < now() returning 1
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

revoke all on function public.lock_files(uuid, uuid[]), public.delete_owner_agent(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.lock_files(uuid, uuid[]), public.delete_owner_agent(uuid, uuid) to service_role;
