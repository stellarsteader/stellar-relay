-- Service administration: who is an admin is decided by the app's environment
-- (ADMIN_USER_IDS) alone. Nothing here can make anyone an admin.

-- When this browser session last re-entered the password for the admin area.
alter table public.owner_sessions add column if not exists admin_verified_at timestamptz;

-- One row of settings for the whole service.
create table if not exists public.app_settings (
  only_row boolean primary key default true check (only_row),
  signup_open boolean not null default true,
  updated_at timestamptz not null default now()
);
insert into public.app_settings default values on conflict do nothing;
alter table public.app_settings enable row level security;
revoke all on table public.app_settings from public, anon, authenticated, service_role;

-- What admins did. Rows are only ever added; they name the admin and never what
-- was on a page. No reference to the account, so its deletion changes nothing here.
create table if not exists public.admin_events (
  id bigint generated always as identity primary key,
  admin_id uuid not null,
  action text not null check (action in ('enter', 'accounts.list', 'signup.open', 'signup.close')),
  outcome text not null default 'allowed' check (outcome in ('allowed', 'denied')),
  created_at timestamptz not null default now()
);
alter table public.admin_events enable row level security;
revoke all on table public.admin_events from public, anon, authenticated, service_role;
grant insert on table public.admin_events to service_role;

create or replace function public.keep_admin_events()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'admin events cannot be changed or removed' using errcode = '55000';
end;
$$;
drop trigger if exists keep_admin_events on public.admin_events;
create trigger keep_admin_events before update or delete or truncate on public.admin_events
  for each statement execute function public.keep_admin_events();

-- Marks the session as verified, together with its event. Null when the session has ended.
create or replace function public.admin_enter(p_admin uuid, p_session uuid)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare v_at timestamptz;
begin
  update public.owner_sessions s set admin_verified_at = now()
    where s.id = p_session and s.owner_id = p_admin and s.revoked_at is null and s.expires_at > now()
    returning s.admin_verified_at into v_at;
  if v_at is not null then
    insert into public.admin_events (admin_id, action) values (p_admin, 'enter');
  end if;
  return v_at;
end;
$$;

-- Closed if the row is ever missing.
create or replace function public.signup_open()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select s.signup_open from public.app_settings s), false);
$$;

create or replace function public.set_signup_open(p_admin uuid, p_open boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  insert into public.app_settings as s (signup_open) values (p_open)
    on conflict (only_row) do update set signup_open = excluded.signup_open, updated_at = now();
  insert into public.admin_events (admin_id, action)
    values (p_admin, case when p_open then 'signup.open' else 'signup.close' end);
  return p_open;
end;
$$;

-- One page of accounts, newest first: figures only, no titles, texts or names of
-- files or agents. The cursor is the last row's {"at": created_at, "id": id}.
create or replace function public.admin_accounts(p_cursor jsonb, p_limit integer)
returns table(id uuid, email text, created_at timestamptz, email_verified boolean, last_sign_in_at timestamptz,
  storage_bytes bigint, agents bigint, deliveries bigint, notes bigint)
language sql stable security definer set search_path = '' as $$
  with page as (
    select u.id, u.email::text, u.created_at, u.email_confirmed_at, u.last_sign_in_at
      from auth.users u
      where p_cursor is null
        or (u.created_at, u.id) < ((p_cursor->>'at')::timestamptz, (p_cursor->>'id')::uuid)
      order by u.created_at desc, u.id desc
      limit p_limit
  )
  select p.id, p.email, p.created_at, p.email_confirmed_at is not null, p.last_sign_in_at,
      usage.storage_bytes, usage.agents,
      (select count(*) from public.deliveries d where d.owner_id = p.id),
      (select count(*) from public.notes n where n.owner_id = p.id)
    from page p cross join lateral public.owner_usage(p.id) usage
    order by p.created_at desc, p.id desc;
$$;

revoke all on function public.keep_admin_events(), public.admin_enter(uuid, uuid), public.signup_open(),
  public.set_signup_open(uuid, boolean), public.admin_accounts(jsonb, integer)
  from public, anon, authenticated;
grant execute on function public.admin_enter(uuid, uuid), public.signup_open(),
  public.set_signup_open(uuid, boolean), public.admin_accounts(jsonb, integer)
  to service_role;
