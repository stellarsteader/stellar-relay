-- Shared, editable notes: to-dos, reminders (date only, no notifications) and memos.
-- The owner and every active agent may read and edit them. Server-only access.
-- Deliveries gain edited_at: only the owner may change a delivery's title/body.
-- Safe to run more than once.
begin;
create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('todo', 'reminder', 'memo')),
  title text not null check (length(title) between 1 and 200),
  body text not null default '' check (length(body) <= 50000),
  done boolean not null default false,
  due_at timestamptz,
  author_agent_id uuid references public.agents(id) on delete set null,
  author_owner_id uuid references auth.users(id) on delete set null,
  version integer not null default 1 check (version >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (kind <> 'reminder' or due_at is not null),
  check (kind <> 'memo' or (due_at is null and not done))
);
create index if not exists notes_by_update on public.notes(kind, updated_at desc, id desc);
create index if not exists notes_by_due on public.notes(kind, due_at, id);
alter table public.notes enable row level security;
revoke all on public.notes from public, anon, authenticated;
grant all on public.notes to service_role;

alter table public.deliveries add column if not exists edited_at timestamptz;
commit;
