begin;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  display_name text,
  hostname text not null,
  platform text not null check (platform in ('windows', 'linux')),
  os_version text,
  agent_version text,
  last_seen_at timestamptz,
  paired_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index devices_owner_last_seen_idx on public.devices(owner_id, last_seen_at desc);

create table public.device_pairing_codes (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  code_hash text not null unique,
  platform text not null check (platform in ('windows', 'linux')),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index device_pairing_codes_owner_idx on public.device_pairing_codes(owner_id, expires_at);

create table public.device_credentials (
  device_id uuid primary key references public.devices(id) on delete cascade,
  token_hash text not null unique,
  token_version integer not null default 1 check (token_version > 0),
  rotated_at timestamptz not null default now(),
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.device_heartbeats (
  id bigint generated always as identity primary key,
  device_id uuid not null references public.devices(id) on delete cascade,
  received_at timestamptz not null default now(),
  message_id uuid not null,
  agent_version text,
  unique (device_id, message_id)
);
create index device_heartbeats_device_time_idx on public.device_heartbeats(device_id, received_at desc);

alter table public.profiles enable row level security;
alter table public.devices enable row level security;
alter table public.device_pairing_codes enable row level security;
alter table public.device_credentials enable row level security;
alter table public.device_heartbeats enable row level security;

revoke all on public.profiles, public.devices, public.device_pairing_codes, public.device_credentials, public.device_heartbeats from anon, authenticated;
grant select, insert, update, delete on public.profiles to authenticated;
grant select on public.devices to authenticated;
grant update (display_name) on public.devices to authenticated;
grant select on public.device_heartbeats to authenticated;
grant all on public.profiles, public.devices, public.device_pairing_codes, public.device_credentials, public.device_heartbeats to service_role;
grant usage, select on sequence public.device_heartbeats_id_seq to service_role;

create policy profiles_select_own on public.profiles for select to authenticated using (id = (select auth.uid()));
create policy profiles_insert_own on public.profiles for insert to authenticated with check (id = (select auth.uid()));
create policy profiles_update_own on public.profiles for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));
create policy profiles_delete_own on public.profiles for delete to authenticated using (id = (select auth.uid()));
create policy devices_select_own on public.devices for select to authenticated using (owner_id = (select auth.uid()));
create policy devices_rename_own on public.devices for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy heartbeats_select_own on public.device_heartbeats for select to authenticated using (
  exists (select 1 from public.devices d where d.id = device_id and d.owner_id = (select auth.uid()))
);

create function public.create_profile_for_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, nullif(new.raw_user_meta_data ->> 'display_name', ''))
  on conflict (id) do nothing;
  return new;
end;
$$;
revoke all on function public.create_profile_for_new_user() from public, anon, authenticated;
create trigger controlled_home_profile_on_signup
after insert on auth.users for each row execute function public.create_profile_for_new_user();

commit;
