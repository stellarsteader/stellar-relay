-- Who last changed a note's content: its title, text, files, done, due time or
-- rules. Reordering and archiving are not content and leave it alone, like
-- version and updated_at. Empty until the first change after creation.
-- A deleted agent leaves editor_kind = 'agent' without an id.
alter table public.notes
  add column if not exists editor_kind text,
  add column if not exists editor_agent_id uuid references public.agents(id) on delete set null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'notes_editor' and conrelid = 'public.notes'::regclass) then
    alter table public.notes add constraint notes_editor check (
      (editor_kind is null or editor_kind in ('owner', 'agent'))
      and (editor_agent_id is null or editor_kind is not distinct from 'agent')
    );
  end if;
end $$;

-- Notes changed before now: the access record of the last change, written right
-- after it, says who made it. Where that record is gone the editor stays unknown (empty).
update public.notes n
  set editor_kind = e.actor_kind,
      editor_agent_id = (select a.id from public.agents a where a.id::text = e.actor_id and a.owner_id = n.owner_id and e.actor_kind = 'agent')
  from (
    select distinct on (resource_id) resource_id, owner_id, actor_kind, actor_id, created_at
      from public.access_events
      where action = 'note.update' and outcome = 'allowed' and actor_kind in ('owner', 'agent')
      order by resource_id, id desc
  ) e
  where n.version > 1 and n.editor_kind is null
    and e.resource_id = n.id and e.owner_id = n.owner_id and e.created_at >= n.updated_at;

-- As before, and a content change also records its editor.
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

revoke all on function public.notes_update_batch(text, jsonb, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.notes_update_batch(text, jsonb, uuid, uuid, uuid) to service_role;
