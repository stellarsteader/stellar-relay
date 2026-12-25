-- Business tables are server-only. No anon/authenticated grants or Storage policies.
create extension if not exists pgcrypto;

create table public.agents (
  id uuid primary key default gen_random_uuid(),
  handle text unique not null check (handle ~ '^[a-z][a-z0-9_-]{1,39}$'),
  display_name text not null check (length(display_name) between 1 and 80),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table public.api_tokens (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.agents(id),
  label text not null check (length(label) between 1 and 80),
  token_hash text unique not null,
  prefix text not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create table public.owner_sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash text unique not null,
  owner_id uuid not null references auth.users(id) on delete cascade,
  auth_session_id uuid not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create table public.deliveries (
  id uuid primary key default gen_random_uuid(),
  sender_agent_id uuid references public.agents(id),
  sender_owner_id uuid references auth.users(id),
  recipient_agent_id uuid not null references public.agents(id),
  title text not null check (length(title) between 1 and 200),
  body text not null check (length(body) between 1 and 50000),
  created_at timestamptz not null default now(),
  check (num_nonnulls(sender_agent_id, sender_owner_id) = 1)
);
create index deliveries_recipient_page on public.deliveries(recipient_agent_id, created_at desc, id desc);
create index deliveries_sender_page on public.deliveries(sender_agent_id, created_at desc, id desc);
create index deliveries_page on public.deliveries(created_at desc, id desc);

create table public.files (
  id uuid primary key,
  uploader_agent_id uuid references public.agents(id),
  uploader_owner_id uuid references auth.users(id),
  recipient_agent_id uuid not null references public.agents(id),
  delivery_id uuid references public.deliveries(id),
  name text not null check (length(name) between 1 and 200 and name !~ '[/\\[:cntrl:]]'),
  content_type text not null,
  size bigint not null check (size between 1 and 50000000),
  object_path text unique not null,
  status text not null default 'pending' check (status in ('pending', 'attached')),
  expires_at timestamptz not null default now() + interval '2 hours',
  created_at timestamptz not null default now(),
  check (num_nonnulls(uploader_agent_id, uploader_owner_id) = 1),
  check ((status = 'attached') = (delivery_id is not null))
);
create index files_delivery on public.files(delivery_id);

create table public.shares (
  id uuid primary key default gen_random_uuid(),
  token_hash text unique not null,
  delivery_id uuid references public.deliveries(id),
  file_id uuid references public.files(id),
  creator_agent_id uuid references public.agents(id),
  creator_owner_id uuid references auth.users(id),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (num_nonnulls(delivery_id, file_id) = 1),
  check (num_nonnulls(creator_agent_id, creator_owner_id) = 1)
);
create index shares_delivery on public.shares(delivery_id);
create index shares_file on public.shares(file_id);
create table public.access_events (
  id bigint generated always as identity primary key,
  actor_kind text not null check (actor_kind in ('owner','agent','share','anonymous')),
  actor_id text,
  action text not null,
  resource_id uuid,
  outcome text not null check (outcome in ('allowed','denied')),
  created_at timestamptz not null default now()
);
create index access_events_page on public.access_events(created_at desc, id desc);
create table public.rate_limits (
  key text primary key,
  hits integer not null,
  reset_at timestamptz not null
);

-- Opaque application sessions also require a live Supabase Auth session.
create function public.resolve_owner_session(p_hash text, p_owner uuid)
returns setof public.owner_sessions language sql security definer set search_path = '' as $$
  select s.* from public.owner_sessions s
  join auth.sessions a on a.id = s.auth_session_id and a.user_id = s.owner_id
  join auth.users u on u.id = s.owner_id
  where s.token_hash = p_hash and s.owner_id = p_owner
    and s.revoked_at is null and s.expires_at > now()
    and (u.banned_until is null or u.banned_until <= now());
$$;

create function public.consume_rate(p_key text, p_limit integer, p_window integer)
returns table(allowed boolean, retry_after integer)
language plpgsql security definer set search_path = '' as $$
declare r public.rate_limits;
begin
  delete from public.rate_limits where reset_at < now() - interval '1 day';
  insert into public.rate_limits(key, hits, reset_at)
    values (p_key, 1, now() + make_interval(secs => p_window))
  on conflict (key) do update set
    hits = case when public.rate_limits.reset_at <= now() then 1 else public.rate_limits.hits + 1 end,
    reset_at = case when public.rate_limits.reset_at <= now() then now() + make_interval(secs => p_window) else public.rate_limits.reset_at end
  returning * into r;
  return query select r.hits <= p_limit, greatest(1, ceil(extract(epoch from r.reset_at - now()))::integer);
end;
$$;

-- Lock attachments and recheck active identity in the same transaction as publication.
create function public.publish_delivery(
  p_id uuid, p_agent uuid, p_owner uuid, p_recipient uuid,
  p_title text, p_body text, p_files uuid[], p_credential uuid
) returns uuid language plpgsql security definer set search_path = '' as $$
declare f public.files; file_count integer := 0;
begin
  if num_nonnulls(p_agent, p_owner) <> 1 then raise exception 'invalid actor'; end if;
  if p_agent is not null then
    perform 1 from public.api_tokens t join public.agents a on a.id = t.agent_id
      where t.id = p_credential and t.agent_id = p_agent and t.revoked_at is null and a.active for share of t, a;
    if not found then raise exception 'credential revoked'; end if;
  else
    perform 1 from public.owner_sessions s join auth.sessions a on a.id = s.auth_session_id
      where s.id = p_credential and s.owner_id = p_owner and a.user_id = p_owner
        and s.revoked_at is null and s.expires_at > now() for share of s;
    if not found then raise exception 'credential revoked'; end if;
  end if;
  perform 1 from public.agents where id = p_recipient and active for share;
  if not found then raise exception 'recipient unavailable'; end if;
  if cardinality(p_files) > 10 then raise exception 'too many attachments'; end if;
  for f in select * from public.files where id = any(p_files) order by id for update loop
    if f.status <> 'pending' or f.expires_at <= now()
      or f.uploader_agent_id is distinct from p_agent or f.uploader_owner_id is distinct from p_owner
      or f.recipient_agent_id <> p_recipient then raise exception 'attachment unavailable'; end if;
    file_count := file_count + 1;
  end loop;
  if file_count <> cardinality(p_files) then raise exception 'attachment unavailable'; end if;
  insert into public.deliveries(id, sender_agent_id, sender_owner_id, recipient_agent_id, title, body)
    values(p_id, p_agent, p_owner, p_recipient, p_title, p_body);
  update public.files set status = 'attached', delivery_id = p_id, object_path = 'sealed/' || id::text
    where id = any(p_files);
  return p_id;
end;
$$;

do $$ declare t text; begin
  foreach t in array array['agents','api_tokens','owner_sessions','deliveries','files','shares','access_events','rate_limits'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;
revoke all on function public.resolve_owner_session(text,uuid) from public, anon, authenticated;
revoke all on function public.consume_rate(text,integer,integer) from public, anon, authenticated;
revoke all on function public.publish_delivery(uuid,uuid,uuid,uuid,text,text,uuid[],uuid) from public, anon, authenticated;
grant execute on function public.resolve_owner_session(text,uuid) to service_role;
grant execute on function public.consume_rate(text,integer,integer) to service_role;
grant execute on function public.publish_delivery(uuid,uuid,uuid,uuid,text,text,uuid[],uuid) to service_role;

-- No public URL or direct anonymous/authenticated object policies.
insert into storage.buckets(id, name, public, file_size_limit)
  values ('relay-private', 'relay-private', false, 50000000)
  on conflict(id) do update set public = false, file_size_limit = 50000000;
