-- Each account's settings. The time zone is an IANA name, checked by the app;
-- an owner without a row (every account from before this) uses Asia/Seoul.
create table if not exists public.owner_settings (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  time_zone text not null default 'Asia/Seoul' check (char_length(time_zone) between 1 and 64)
);
alter table public.owner_settings enable row level security;
revoke all on public.owner_settings from public, anon, authenticated;
grant select, insert, update on public.owner_settings to service_role;

create or replace function public.owner_time_zone(p_owner_id uuid)
returns text language sql stable set search_path = '' as $$
  select coalesce((select s.time_zone from public.owner_settings s where s.owner_id = p_owner_id), 'Asia/Seoul');
$$;

-- Both credentials now come with the account's zone, so reading it takes no further query.
drop function if exists public.resolve_agent_token(text);
create function public.resolve_agent_token(p_hash text)
returns table(id uuid, agent_id uuid, owner_id uuid, last_used_at timestamptz, handle text, time_zone text)
language sql stable set search_path = '' as $$
  select t.id, t.agent_id, t.owner_id, t.last_used_at, a.handle, public.owner_time_zone(t.owner_id)
  from public.api_tokens t join public.agents a on a.id = t.agent_id and a.owner_id = t.owner_id
  where t.token_hash = p_hash and t.revoked_at is null and a.active
    and not exists (select 1 from public.owner_deletions d where d.owner_id = t.owner_id);
$$;

drop function if exists public.resolve_owner_session(text, boolean);
create function public.resolve_owner_session(p_hash text, p_allow_deleting boolean default false)
returns table(id uuid, owner_id uuid, time_zone text)
language sql stable security definer set search_path = '' as $$
  select s.id, s.owner_id, public.owner_time_zone(s.owner_id) from public.owner_sessions s
  join auth.sessions a on a.id = s.auth_session_id and a.user_id = s.owner_id
  join auth.users u on u.id = s.owner_id
  where s.token_hash = p_hash
    and s.revoked_at is null and s.expires_at > now()
    and u.email_confirmed_at is not null
    and (u.banned_until is null or u.banned_until <= now())
    and (p_allow_deleting or not exists (select 1 from public.owner_deletions d where d.owner_id = s.owner_id));
$$;

revoke all on function public.owner_time_zone(uuid), public.resolve_agent_token(text), public.resolve_owner_session(text, boolean)
  from public, anon, authenticated;
grant execute on function public.owner_time_zone(uuid), public.resolve_agent_token(text), public.resolve_owner_session(text, boolean)
  to service_role;
