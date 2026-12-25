-- Manual order for to-dos. Lower position = higher in the list. Other note
-- kinds keep their own order (reminders by date, memos by last change).
-- Safe to run more than once.
begin;
alter table public.notes add column if not exists position double precision;
update public.notes n set position = r.rn
  from (select id, row_number() over (order by updated_at desc, id desc) as rn
        from public.notes where kind = 'todo') r
  where n.id = r.id and n.position is null;
create index if not exists notes_todo_position on public.notes(kind, position, id);
commit;
