-- Whether an agent may issue share links. The owner decides per agent; links it
-- already issued keep working, and it can still list and revoke them.
alter table public.agents add column if not exists can_share boolean not null default true;

create or replace function public.require_sharing_agent()
returns trigger language plpgsql set search_path = '' as $$
begin
  -- require_active_owner runs first, for this insert and for changes to agents alike. Its
  -- lock makes the switch wait for links in progress, and links see the switch once it is set.
  if not exists (select 1 from public.agents a where a.id = new.creator_agent_id and a.owner_id = new.owner_id and a.can_share) then
    raise exception using errcode = 'RL403', message = 'sharing disabled';
  end if;
  return new;
end;
$$;
drop trigger if exists require_sharing_agent on public.shares;
create trigger require_sharing_agent before insert on public.shares
  for each row when (new.creator_agent_id is not null) execute function public.require_sharing_agent();
revoke all on function public.require_sharing_agent() from public, anon, authenticated;
grant execute on function public.require_sharing_agent() to service_role;

-- As before, and the result says whether the agent may share.
drop function if exists public.create_owner_agent(uuid, bigint, text, text);
create function public.create_owner_agent(p_owner_id uuid, p_limit bigint, p_handle text, p_display_name text)
returns table(id uuid, handle text, display_name text, active boolean, can_share boolean, created_at timestamptz)
language plpgsql set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('owner write:' || p_owner_id::text, 0));
  if (select count(*) from public.agents a where a.owner_id = p_owner_id) >= p_limit then return; end if;
  return query
    insert into public.agents as a (owner_id, handle, display_name) values (p_owner_id, p_handle, p_display_name)
    returning a.id, a.handle, a.display_name, a.active, a.can_share, a.created_at;
end;
$$;
revoke all on function public.create_owner_agent(uuid, bigint, text, text) from public, anon, authenticated;
grant execute on function public.create_owner_agent(uuid, bigint, text, text) to service_role;
