-- Memo archive: shared by the owner and every agent of the same account.
-- Additive: new columns have defaults, so existing rows read as active and an
-- older app (which never sends archived) keeps working unchanged.

alter table public.notes add column if not exists archived_at timestamptz;
-- Counts real archive/restore switches only (0 = never switched), so a client
-- can undo exactly the switch it made (if_archive_version).
alter table public.notes add column if not exists archive_version integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'notes_archive_memo_only' and conrelid = 'public.notes'::regclass) then
    alter table public.notes add constraint notes_archive_memo_only
      check (archive_version >= 0 and (kind = 'memo' or (archived_at is null and archive_version = 0)));
  end if;
end $$;

-- Default memo list (not archived, most recently changed first) and the
-- archived list (most recently archived first).
create index if not exists notes_owner_active_by_update on public.notes(owner_id, kind, updated_at desc, id desc) where archived_at is null;
create index if not exists notes_owner_archived on public.notes(owner_id, kind, archived_at desc, id desc) where archived_at is not null;

-- Same signature and grants as before. Additions, per item:
--   archived (memos only): switch the archive state; repeating it is a no-op.
--   if_archive_version (memos only): refuse the whole batch (RLA09) unless
--     the memo's archive_version still matches.
--   title present: the content edit, exactly as before (version check, new
--     version and updated_at). Items without it (archive only) leave content,
--     version, updated_at and files untouched. Older apps always send title.
-- All rows are locked first, in id order, so concurrent batches cannot
-- deadlock and an edit and an archive change of one memo never overwrite each
-- other: each writes only its own columns. Any error undoes the whole batch.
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
          updated_at = now()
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
