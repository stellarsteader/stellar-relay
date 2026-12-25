-- Ends every way into an account except one browser session (or none): the other
-- sessions, all agent tokens and all share links, together with its access record.
create or replace function public.revoke_owner_access(p_owner_id uuid, p_keep_session uuid)
returns table(sessions bigint, tokens bigint, share_links bigint)
language plpgsql set search_path = '' as $$
begin
  -- New tokens and links wait for this lock too.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('owner write:' || p_owner_id::text, 0));
  select count(*) into share_links from public.shares s
    where s.owner_id = p_owner_id and s.revoked_at is null and s.expires_at > now();
  update public.owner_sessions s set revoked_at = now()
    where s.owner_id = p_owner_id and s.revoked_at is null and s.id is distinct from p_keep_session;
  get diagnostics sessions = row_count;
  -- Tokens before links, the order in which revoking a single token locks them.
  update public.api_tokens t set revoked_at = now() where t.owner_id = p_owner_id and t.revoked_at is null;
  get diagnostics tokens = row_count;
  update public.shares s set revoked_at = now() where s.owner_id = p_owner_id and s.revoked_at is null;
  insert into public.access_events (owner_id, actor_kind, actor_id, action, outcome)
    values (p_owner_id, 'owner', p_owner_id::text, 'owner.access.revoke_all', 'allowed');
  return next;
end;
$$;
revoke all on function public.revoke_owner_access(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revoke_owner_access(uuid, uuid) to service_role;
