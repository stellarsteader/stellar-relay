-- Batch writes for to-dos, reminders and memos (each call is all or nothing),
-- one call to reorder to-dos, and files attached to memos.
-- Compatible with the code already deployed. Safe to run more than once.
begin;

-- ---- Files: a file belongs to a delivery or to a memo ----------------------
-- Memo files have no recipient. When an agent is deleted, files it attached to
-- memos stay with the memo (uploader becomes empty, like a memo's author).
alter table public.files add column if not exists note_id uuid references public.notes(id) on delete cascade;
alter table public.files alter column recipient_agent_id drop not null;
create index if not exists files_note on public.files(note_id);

do $$
declare c record;
begin
  -- Replace the unnamed checks "attached = has delivery" and "exactly one uploader".
  for c in
    select conname from pg_constraint
    where conrelid = 'public.files'::regclass and contype = 'c'
      and conname not in ('files_attached_target', 'files_one_uploader')
      and (pg_get_constraintdef(oid) ilike '%delivery_id IS NOT NULL%'
           or pg_get_constraintdef(oid) ilike '%num_nonnulls(uploader_agent_id, uploader_owner_id) = 1%')
  loop
    execute format('alter table public.files drop constraint %I', c.conname);
  end loop;
  -- Let a deleted agent's memo files keep existing without an uploader.
  for c in
    select conname from pg_constraint
    where conrelid = 'public.files'::regclass and contype = 'f'
      and pg_get_constraintdef(oid) ilike 'FOREIGN KEY (uploader_agent_id)%'
      and pg_get_constraintdef(oid) not ilike '%ON DELETE SET NULL%'
  loop
    execute format('alter table public.files drop constraint %I', c.conname);
    alter table public.files add constraint files_uploader_agent_id_fkey
      foreign key (uploader_agent_id) references public.agents(id) on delete set null;
  end loop;
end $$;
alter table public.files drop constraint if exists files_attached_target;
alter table public.files add constraint files_attached_target check (
  num_nonnulls(delivery_id, note_id) <= 1
  and (status = 'attached') = (num_nonnulls(delivery_id, note_id) = 1)
);
alter table public.files drop constraint if exists files_one_uploader;
alter table public.files add constraint files_one_uploader check (
  num_nonnulls(uploader_agent_id, uploader_owner_id) = 1
  or (num_nonnulls(uploader_agent_id, uploader_owner_id) = 0 and note_id is not null)
);

-- ---- Batch functions ---------------------------------------------------------
-- The app validates every item first; these functions only write, inside one
-- transaction, and raise RL404 / RL409 / RL400 so nothing is half-applied.

-- Attaches finished, unaddressed uploads of the caller to a memo.
create or replace function public.relay_attach_memo_files(p_note uuid, p_files uuid[], p_agent uuid, p_owner uuid)
returns void language plpgsql set search_path = public as $$
declare n int;
begin
  if coalesce(cardinality(p_files), 0) = 0 then return; end if;
  update files set status = 'attached', note_id = p_note, object_path = 'sealed/' || id::text
    where id = any(p_files) and status = 'pending' and note_id is null and delivery_id is null
      and recipient_agent_id is null and upload_completed_at is not null
      and uploader_agent_id is not distinct from p_agent and uploader_owner_id is not distinct from p_owner;
  get diagnostics n = row_count;
  if n <> cardinality(p_files) then
    raise exception using errcode = 'RL409', message = 'An attachment is not your finished upload for a memo, or it is already attached.';
  end if;
  if (select count(*) from files where note_id = p_note) > 10 then
    raise exception using errcode = 'RL400', message = 'A memo holds at most 10 files.';
  end if;
end $$;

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
    insert into notes (kind, title, body, done, due_at, author_agent_id, author_owner_id)
    values (p_kind, item->>'title', coalesce(item->>'body', ''), coalesce((item->>'done')::boolean, false),
            nullif(item->>'due_at', '')::timestamptz, p_agent, p_owner)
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
        due_at = nullif(item->>'due_at', '')::timestamptz, version = version + 1, updated_at = now()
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

-- Deletes notes (of one kind, or any kind when p_kind is null). Their files
-- go with them. Every id must exist, or nothing is deleted.
create or replace function public.notes_delete_batch(p_kind text, p_ids uuid[])
returns integer language plpgsql set search_path = public as $$
declare n int;
begin
  delete from notes where id = any(p_ids) and (p_kind is null or kind = p_kind);
  get diagnostics n = row_count;
  if n <> cardinality(p_ids) then
    raise exception using errcode = 'RL404', message = 'One or more ids were not found. Nothing was deleted.';
  end if;
  return n;
end $$;

-- Puts the given to-dos in the given order, using the places they already
-- hold; to-dos not listed stay where they are. Not an edit: versions stay.
create or replace function public.notes_order_todos(p_ids uuid[])
returns void language plpgsql set search_path = public as $$
declare slots double precision[];
begin
  perform pg_advisory_xact_lock(hashtext('relay.todo_order'));
  if exists (select 1 from notes where kind = 'todo' and position is null) then
    update notes n set position = o.rank
      from (select id, row_number() over (order by position nulls last, created_at desc, id) as rank
            from notes where kind = 'todo') o
      where n.id = o.id;
  end if;
  select array_agg(position order by position) into slots from notes where kind = 'todo' and id = any(p_ids);
  if coalesce(cardinality(slots), 0) <> cardinality(p_ids) then
    raise exception using errcode = 'RL404', message = 'Every id must be an existing to-do.';
  end if;
  update notes n set position = slots[o.rank]
    from unnest(p_ids) with ordinality as o(nid, rank)
    where n.id = o.nid;
end $$;

revoke all on function public.relay_attach_memo_files(uuid, uuid[], uuid, uuid) from public, anon, authenticated;
revoke all on function public.notes_create_batch(text, jsonb, uuid, uuid) from public, anon, authenticated;
revoke all on function public.notes_update_batch(text, jsonb, uuid, uuid) from public, anon, authenticated;
revoke all on function public.notes_delete_batch(text, uuid[]) from public, anon, authenticated;
revoke all on function public.notes_order_todos(uuid[]) from public, anon, authenticated;
grant execute on function public.relay_attach_memo_files(uuid, uuid[], uuid, uuid) to service_role;
grant execute on function public.notes_create_batch(text, jsonb, uuid, uuid) to service_role;
grant execute on function public.notes_update_batch(text, jsonb, uuid, uuid) to service_role;
grant execute on function public.notes_delete_batch(text, uuid[]) to service_role;
grant execute on function public.notes_order_todos(uuid[]) to service_role;
commit;
