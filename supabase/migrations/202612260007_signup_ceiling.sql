-- Accounts created in the last hour, for a ceiling on sign-ups from everyone
-- together (SIGNUP_HOURLY_LIMIT). Counts accounts, not attempts, so refused
-- sign-ups cannot use it up.
create or replace function public.recent_signups()
returns bigint language sql stable security definer set search_path = '' as $$
  select count(*) from auth.users u where u.created_at > now() - interval '1 hour';
$$;
revoke all on function public.recent_signups() from public, anon, authenticated;
grant execute on function public.recent_signups() to service_role;
