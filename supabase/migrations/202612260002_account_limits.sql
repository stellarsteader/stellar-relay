-- Caps on notes per account and tokens per agent, one request limit for all of
-- an account's credentials, and to-do placement that no longer rewrites the list.

-- Counts one request against each limit in turn, in one call. A limit that
-- refuses it leaves the later ones uncounted, so refused requests of one
-- credential do not use up its account's limit.
create or replace function public.consume_rates(p_keys text[], p_limits bigint[], p_window integer)
returns table(allowed boolean, retry_after integer)
language plpgsql security definer set search_path = '' as $$
declare r public.rate_limits;
begin
  for i in 1..cardinality(p_keys) loop
    insert into public.rate_limits as l (key, hits, reset_at)
      values (p_keys[i], 1, now() + make_interval(secs => p_window))
    on conflict (key) do update set
      hits = case when l.reset_at <= now() then 1 else l.hits + 1 end,
      reset_at = case when l.reset_at <= now() then now() + make_interval(secs => p_window) else l.reset_at end
    returning * into r;
    allowed := r.hits <= p_limits[i];
    retry_after := greatest(1, ceil(extract(epoch from r.reset_at - now()))::integer);
    exit when not allowed;
  end loop;
  -- Never waits for another request's rows, while this one holds its own.
  delete from public.rate_limits where key in (
    select x.key from public.rate_limits x where x.reset_at < now() - interval '1 day' limit 100 for update skip locked
  );
  return next;
end;
$$;

-- Issues a token while the agent has fewer than p_limit that are not revoked,
-- and the owner's session is still valid.
create or replace function public.create_agent_token(
  p_owner_id uuid, p_session uuid, p_agent uuid, p_limit bigint, p_label text, p_hash text, p_prefix text
) returns table(id uuid, agent_id uuid, label text, prefix text, created_at timestamptz, revoked_at timestamptz)
language plpgsql set search_path = '' as $$
declare v_count bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('owner write:' || p_owner_id::text, 0));
  perform 1 from public.owner_sessions s where s.id = p_session and s.owner_id = p_owner_id and s.revoked_at is null;
  if not found then raise exception using errcode = 'RL401', message = 'credential revoked'; end if;
  perform 1 from public.agents a where a.id = p_agent and a.owner_id = p_owner_id and a.active;
  if not found then raise exception using errcode = 'RL404', message = 'Active agent not found.'; end if;
  select count(*) into v_count from public.api_tokens t
    where t.owner_id = p_owner_id and t.agent_id = p_agent and t.revoked_at is null;
  if v_count >= p_limit then
    raise exception using errcode = 'RLT09',
      message = format('An agent can have at most %s active tokens, and this one has %s. Revoke one before issuing another.', p_limit, v_count);
  end if;
  return query
    insert into public.api_tokens as t (owner_id, agent_id, label, token_hash, prefix)
      values (p_owner_id, p_agent, p_label, p_hash, p_prefix)
      returning t.id, t.agent_id, t.label, t.prefix, t.created_at, t.revoked_at;
end;
$$;

-- Renumbers every to-do 1..n in its current order, when gaps get too small.
create or replace function public.notes_renumber_todos(p_owner_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('relay.todo_order:' || p_owner_id::text, 0));
  -- Locked in id order, like notes_update_batch, so the two cannot deadlock.
  perform 1 from public.notes where owner_id = p_owner_id and kind = 'todo' order by id for update;
  update public.notes n set position = o.rank
    from (select id, row_number() over (order by position nulls last, created_at desc, id) as rank
          from public.notes where owner_id = p_owner_id and kind = 'todo') o
    where n.id = o.id and n.owner_id = p_owner_id and n.position is distinct from o.rank;
end;
$$;

-- Creates notes as before, within p_limit notes per account (null, as an older
-- app calls it: no limit). A to-do is now placed by a position between its two
-- neighbours, so the others keep theirs; the resulting order is the same:
--   "top", and a first item without a position: before every to-do.
--   "bottom": after every to-do. {after|before: id}: right next to that one.
--   No position: right after the previous item of the batch.
-- Items that follow another one form a run with it, which stays together. In
-- one gap, runs placed at its start ("top", after) end up newest first, then
-- come the runs placed at its end ("bottom", before), oldest first.
drop function if exists public.notes_create_batch(text, jsonb, uuid, uuid, uuid);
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

revoke all on function public.consume_rates(text[], bigint[], integer),
  public.create_agent_token(uuid, uuid, uuid, bigint, text, text, text), public.notes_renumber_todos(uuid),
  public.notes_create_batch(text, jsonb, uuid, uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.consume_rates(text[], bigint[], integer),
  public.create_agent_token(uuid, uuid, uuid, bigint, text, text, text), public.notes_renumber_todos(uuid),
  public.notes_create_batch(text, jsonb, uuid, uuid, uuid, bigint)
  to service_role;
