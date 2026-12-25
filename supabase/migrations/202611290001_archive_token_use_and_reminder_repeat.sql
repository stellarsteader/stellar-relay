-- Shared delivery archive, API token use for the access log, and repeat
-- rules / stages on reminders (stored as given; agents decide when to alert).
-- Compatible with the code already deployed. Safe to run more than once.
begin;

-- Archiving is shared: once set, the delivery leaves everyone's default list.
alter table public.deliveries add column if not exists archived_at timestamptz;
create index if not exists deliveries_archived on public.deliveries(archived_at);

-- When an API token was last used (refreshed at most once a minute).
alter table public.api_tokens add column if not exists last_used_at timestamptz;

-- Reminders only: {"every":"day"|"week"|"30m", "on":[...], "until":...} and
-- [{"from":"2h","every":"20m"}, ...]. Times follow due_at in Asia/Seoul.
alter table public.notes add column if not exists repeat jsonb;
alter table public.notes add column if not exists stages jsonb;
alter table public.notes drop constraint if exists notes_reminder_rules;
alter table public.notes add constraint notes_reminder_rules check (
  kind = 'reminder' or (repeat is null and stages is null)
);
alter table public.notes drop constraint if exists notes_rule_shapes;
alter table public.notes add constraint notes_rule_shapes check (
  (repeat is null or jsonb_typeof(repeat) = 'object') and (stages is null or jsonb_typeof(stages) = 'array')
);

-- The batch functions now carry repeat and stages.
-- Creates notes in order. To-dos: an item's "position" is "top", "bottom",
-- {"after": id} or {"before": id}; an item without one goes right after the
-- previous item of this call (the first defaults to the top).
create or replace function public.notes_create_batch(p_kind text, p_items jsonb, p_agent uuid, p_owner uuid)
returns uuid[] language plpgsql set search_path = public as $$
declare
  item jsonb; spec jsonb; new_id uuid; anchor uuid; prev uuid; idx int;
  ids uuid[] := '{}'; ord uuid[] := '{}';
begin
  if p_kind = 'todo' then
    perform pg_advisory_xact_lock(hashtext('relay.todo_order'));
    select coalesce(array_agg(id order by position nulls last, created_at desc, id), '{}') into ord
      from notes where kind = 'todo';
  end if;
  for item in select value from jsonb_array_elements(p_items) loop
    insert into notes (kind, title, body, done, due_at, repeat, stages, author_agent_id, author_owner_id)
    values (p_kind, item->>'title', coalesce(item->>'body', ''), coalesce((item->>'done')::boolean, false),
            nullif(item->>'due_at', '')::timestamptz, nullif(item->'repeat', 'null'::jsonb), nullif(item->'stages', 'null'::jsonb),
            p_agent, p_owner)
    returning id into new_id;
    ids := ids || new_id;
    perform relay_attach_memo_files(new_id,
      array(select value::uuid from jsonb_array_elements_text(coalesce(item->'file_ids', '[]'::jsonb))), p_agent, p_owner);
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
    update notes n set position = o.rank
      from unnest(ord) with ordinality as o(nid, rank)
      where n.id = o.nid and n.position is distinct from o.rank;
  end if;
  return ids;
end $$;

-- Applies full new values to notes read at "version"; any changed or missing
-- note rejects the whole call. Memos may add and remove files.
create or replace function public.notes_update_batch(p_kind text, p_items jsonb, p_agent uuid, p_owner uuid)
returns uuid[] language plpgsql set search_path = public as $$
declare item jsonb; nid uuid; n int; gone uuid[]; ids uuid[] := '{}';
begin
  for item in select value from jsonb_array_elements(p_items) loop
    nid := (item->>'id')::uuid;
    update notes set title = item->>'title', body = item->>'body', done = (item->>'done')::boolean,
        due_at = nullif(item->>'due_at', '')::timestamptz,
        repeat = nullif(item->'repeat', 'null'::jsonb), stages = nullif(item->'stages', 'null'::jsonb),
        version = version + 1, updated_at = now()
      where id = nid and kind = p_kind and version = (item->>'version')::int;
    get diagnostics n = row_count;
    if n = 0 then
      raise exception using errcode = 'RL409',
        message = format('%s changed since version %s, or was deleted. Read it again and retry.', nid, item->>'version');
    end if;
    ids := ids || nid;
    gone := array(select value::uuid from jsonb_array_elements_text(coalesce(item->'remove_file_ids', '[]'::jsonb)));
    if cardinality(gone) > 0 then
      delete from files where note_id = nid and id = any(gone);
      get diagnostics n = row_count;
      if n <> cardinality(gone) then
        raise exception using errcode = 'RL404', message = format('A file to remove is not attached to %s.', nid);
      end if;
    end if;
    perform relay_attach_memo_files(nid,
      array(select value::uuid from jsonb_array_elements_text(coalesce(item->'add_file_ids', '[]'::jsonb))), p_agent, p_owner);
  end loop;
  return ids;
end $$;

commit;
