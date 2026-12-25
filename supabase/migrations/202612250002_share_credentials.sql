-- A share link never outlives the credential that made it: revoking a token
-- revokes its links, and an inactive agent's links stop working until it is
-- active again. Links made before this migration have no token recorded, so
-- only the agent rule covers them.
alter table public.shares add column if not exists created_by_token_id uuid references public.api_tokens(id) on delete cascade;
create index if not exists shares_created_by_token on public.shares(created_by_token_id) where created_by_token_id is not null;

-- The lock settles a race with revocation: either this link is refused, or it
-- is committed before the revocation looks for links to revoke.
create or replace function public.require_live_share_token()
returns trigger language plpgsql set search_path = '' as $$
begin
  perform 1 from public.api_tokens t
    where t.id = new.created_by_token_id and t.owner_id = new.owner_id
      and t.agent_id = new.creator_agent_id and t.revoked_at is null for share;
  if not found then raise exception using errcode = 'RL401', message = 'credential revoked'; end if;
  return new;
end;
$$;
drop trigger if exists require_live_share_token on public.shares;
create trigger require_live_share_token before insert on public.shares
  for each row when (new.created_by_token_id is not null) execute function public.require_live_share_token();

-- A trigger, so that every way of revoking a token takes its links along in the same transaction.
create or replace function public.revoke_token_shares()
returns trigger language plpgsql set search_path = '' as $$
begin
  update public.shares s set revoked_at = new.revoked_at
    where s.created_by_token_id = new.id and s.revoked_at is null;
  return null;
end;
$$;
drop trigger if exists revoke_token_shares on public.api_tokens;
create trigger revoke_token_shares after update of revoked_at on public.api_tokens
  for each row when (old.revoked_at is null and new.revoked_at is not null) execute function public.revoke_token_shares();

create or replace function public.resolve_share(p_hash text)
returns setof public.shares language sql stable set search_path = '' as $$
  select s.* from public.shares s where s.token_hash = p_hash
    and (s.creator_agent_id is null
      or exists (select 1 from public.agents a where a.id = s.creator_agent_id and a.owner_id = s.owner_id and a.active))
    and not exists (select 1 from public.owner_deletions d where d.owner_id = s.owner_id);
$$;

revoke all on function public.require_live_share_token(), public.revoke_token_shares(), public.resolve_share(text)
  from public, anon, authenticated;
grant execute on function public.require_live_share_token(), public.revoke_token_shares(), public.resolve_share(text)
  to service_role;
