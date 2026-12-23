-- Controlled Home: rooms, room devices and queued commands.
-- Connects computers to a room code instead of a local website server.
-- Safe to run more than once in the Supabase SQL Editor.

begin;

create extension if not exists pgcrypto with schema extensions;

-- ---------- tables ----------

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique,
  label text,
  created_at timestamptz not null default now(),
  last_active_at timestamptz not null default now()
);

create table if not exists public.room_devices (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  name text not null,
  hostname text not null,
  platform text not null,
  os_version text,
  agent_version text,
  token_hash text not null,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists room_devices_room_idx on public.room_devices(room_id, last_seen_at desc);

create table if not exists public.room_commands (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  device_id uuid not null references public.room_devices(id) on delete cascade,
  kind text not null check (kind in ('shell', 'run_file', 'list_dir')),
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed', 'expired')),
  output text,
  exit_code integer,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index if not exists room_commands_device_idx on public.room_commands(device_id, created_at desc);

alter table public.rooms enable row level security;
alter table public.room_devices enable row level security;
alter table public.room_commands enable row level security;

revoke all on public.rooms, public.room_devices, public.room_commands from anon, authenticated;
grant all on public.rooms, public.room_devices, public.room_commands to service_role;

-- ---------- helpers (not callable by browser or agent) ----------

create or replace function public._room_code_hash(p_code text)
returns text
language plpgsql
immutable
security definer
set search_path = ''
as $$
declare
  v_norm text := upper(regexp_replace(coalesce(p_code, ''), '[^0-9A-Za-z]', '', 'g'));
begin
  if length(v_norm) < 8 or length(v_norm) > 32 then
    return null;
  end if;
  return encode(extensions.digest(convert_to(v_norm, 'UTF8'), 'sha256'), 'hex');
end;
$$;

create or replace function public._room_id_for_code(p_code text)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_hash text := public._room_code_hash(p_code);
  v_id uuid;
begin
  if v_hash is null then
    return null;
  end if;
  select id into v_id from public.rooms where code_hash = v_hash;
  return v_id;
end;
$$;

revoke all on function public._room_code_hash(text) from public, anon, authenticated;
revoke all on function public._room_id_for_code(text) from public, anon, authenticated;

-- ---------- website functions ----------

-- Creates a new room and returns its one-time-visible code (XXXX-XXXX-XXXX).
create or replace function public.create_room(p_label text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := extensions.gen_random_bytes(12);
  v_code text := '';
  v_room_id uuid;
  v_hash text;
  i integer;
begin
  for i in 0..11 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % length(v_alphabet)) + 1, 1);
  end loop;
  v_hash := public._room_code_hash(v_code);
  insert into public.rooms (code_hash, label)
  values (v_hash, left(nullif(trim(coalesce(p_label, '')), ''), 80))
  returning id into v_room_id;
  return jsonb_build_object(
    'ok', true,
    'room_id', v_room_id,
    'code', substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4) || '-' || substr(v_code, 9, 4)
  );
end;
$$;

-- Lists the computers in a room. The room code is the access key.
create or replace function public.room_list_devices(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid := public._room_id_for_code(p_code);
  v_devices jsonb;
begin
  if v_room_id is null then
    raise exception 'invalid_room_code' using errcode = '22023';
  end if;

  update public.rooms set last_active_at = now() where id = v_room_id;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', d.id,
      'name', d.name,
      'hostname', d.hostname,
      'platform', d.platform,
      'os_version', d.os_version,
      'agent_version', d.agent_version,
      'last_seen_at', d.last_seen_at,
      'online', (d.last_seen_at is not null and d.last_seen_at > now() - interval '15 seconds'),
      'created_at', d.created_at
    ) order by d.created_at), '[]'::jsonb)
    into v_devices
    from public.room_devices d
   where d.room_id = v_room_id;

  return jsonb_build_object('ok', true, 'devices', v_devices, 'server_time', now());
end;
$$;

-- Queues a command for one computer in the room.
create or replace function public.room_create_command(
  p_code text,
  p_device_id uuid,
  p_kind text,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid := public._room_id_for_code(p_code);
  v_kind text := lower(trim(coalesce(p_kind, '')));
  v_payload jsonb := case when jsonb_typeof(coalesce(p_payload, '{}'::jsonb)) = 'object' then coalesce(p_payload, '{}'::jsonb) else '{}'::jsonb end;
  v_cmd_id uuid;
  v_open integer;
begin
  if v_room_id is null then
    raise exception 'invalid_room_code' using errcode = '22023';
  end if;

  if not exists (select 1 from public.room_devices where id = p_device_id and room_id = v_room_id) then
    raise exception 'device_not_found' using errcode = '22023';
  end if;

  if v_kind not in ('shell', 'run_file', 'list_dir') then
    raise exception 'invalid_command_kind' using errcode = '22023';
  end if;

  if v_kind = 'shell' then
    if length(trim(coalesce(v_payload ->> 'command', ''))) = 0 then
      raise exception 'empty_command' using errcode = '22023';
    end if;
    if length(v_payload ->> 'command') > 8000 then
      raise exception 'command_too_long' using errcode = '22023';
    end if;
  end if;

  if v_kind = 'run_file' and length(trim(coalesce(v_payload ->> 'path', ''))) = 0 then
    raise exception 'missing_path' using errcode = '22023';
  end if;

  select count(*) into v_open
    from public.room_commands
   where device_id = p_device_id
     and status in ('pending', 'running');
  if v_open >= 40 then
    raise exception 'too_many_commands' using errcode = '54000';
  end if;

  insert into public.room_commands (room_id, device_id, kind, payload)
  values (v_room_id, p_device_id, v_kind, v_payload)
  returning id into v_cmd_id;

  return jsonb_build_object('ok', true, 'command_id', v_cmd_id);
end;
$$;

-- Returns recent commands with their results for one computer in the room.
create or replace function public.room_list_commands(
  p_code text,
  p_device_id uuid,
  p_limit integer default 40
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid := public._room_id_for_code(p_code);
  v_limit integer := greatest(1, least(coalesce(p_limit, 40), 100));
  v_commands jsonb;
begin
  if v_room_id is null then
    raise exception 'invalid_room_code' using errcode = '22023';
  end if;

  if not exists (select 1 from public.room_devices where id = p_device_id and room_id = v_room_id) then
    raise exception 'device_not_found' using errcode = '22023';
  end if;

  update public.room_commands
     set status = 'expired', finished_at = coalesce(finished_at, now())
   where device_id = p_device_id
     and ((status = 'pending' and created_at < now() - interval '5 minutes')
          or (status = 'running' and started_at < now() - interval '15 minutes'));

  select coalesce(jsonb_agg(item order by item_created desc), '[]'::jsonb)
    into v_commands
    from (
      select c.created_at as item_created,
             jsonb_build_object(
               'id', c.id,
               'kind', c.kind,
               'payload', c.payload,
               'status', c.status,
               'output', c.output,
               'exit_code', c.exit_code,
               'created_at', c.created_at,
               'started_at', c.started_at,
               'finished_at', c.finished_at
             ) as item
        from public.room_commands c
       where c.device_id = p_device_id
       order by c.created_at desc
       limit v_limit
    ) sub;

  return jsonb_build_object('ok', true, 'commands', v_commands, 'server_time', now());
end;
$$;

-- Removes a computer (and its commands) from the room.
create or replace function public.room_delete_device(p_code text, p_device_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid := public._room_id_for_code(p_code);
begin
  if v_room_id is null then
    raise exception 'invalid_room_code' using errcode = '22023';
  end if;
  delete from public.room_devices where id = p_device_id and room_id = v_room_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------- agent functions ----------

-- The desktop agent joins a room with the room code and gets its own device token.
create or replace function public.agent_join_room(
  p_code text,
  p_hostname text,
  p_name text default null,
  p_platform text default null,
  p_os_version text default null,
  p_agent_version text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid := public._room_id_for_code(p_code);
  v_hostname text := left(coalesce(nullif(trim(coalesce(p_hostname, '')), ''), 'Unbekannter Computer'), 120);
  v_name text := left(coalesce(nullif(trim(coalesce(p_name, '')), ''), v_hostname), 80);
  v_platform text := left(coalesce(nullif(lower(trim(coalesce(p_platform, ''))), ''), 'unknown'), 30);
  v_os text := left(nullif(trim(coalesce(p_os_version, '')), ''), 120);
  v_agent text := left(nullif(trim(coalesce(p_agent_version, '')), ''), 40);
  v_device_id uuid;
  v_token text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  if v_room_id is null then
    raise exception 'invalid_room_code' using errcode = '22023';
  end if;

  insert into public.room_devices (room_id, name, hostname, platform, os_version, agent_version, token_hash, last_seen_at)
  values (
    v_room_id, v_name, v_hostname, v_platform, v_os, v_agent,
    encode(extensions.digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex'),
    now()
  )
  returning id into v_device_id;

  update public.rooms set last_active_at = now() where id = v_room_id;

  return jsonb_build_object('ok', true, 'device_id', v_device_id, 'token', v_token, 'name', v_name);
end;
$$;

-- The agent reports that it is online and receives pending commands.
create or replace function public.agent_poll(
  p_device_id uuid,
  p_token text,
  p_agent_version text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype;
  v_agent text := left(nullif(trim(coalesce(p_agent_version, '')), ''), 40);
  v_commands jsonb;
begin
  if p_device_id is null or p_token is null or length(p_token) < 32 then
    raise exception 'invalid_credentials' using errcode = '28P01';
  end if;

  select * into v_dev from public.room_devices where id = p_device_id;
  if not found
     or v_dev.token_hash <> encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex') then
    raise exception 'invalid_credentials' using errcode = '28P01';
  end if;

  update public.room_devices
     set last_seen_at = now(),
         updated_at = now(),
         agent_version = coalesce(v_agent, agent_version)
   where id = p_device_id;

  update public.rooms set last_active_at = now() where id = v_dev.room_id;

  update public.room_commands
     set status = 'expired', finished_at = now()
   where device_id = p_device_id
     and status = 'pending'
     and created_at < now() - interval '5 minutes';

  with picked as (
    select c.id
      from public.room_commands c
     where c.device_id = p_device_id
       and c.status = 'pending'
     order by c.created_at asc
     limit 3
     for update skip locked
  ),
  updated as (
    update public.room_commands c
       set status = 'running', started_at = now()
      from picked
     where c.id = picked.id
    returning c.id, c.kind, c.payload, c.created_at
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', id, 'kind', kind, 'payload', payload, 'created_at', created_at
         ) order by created_at), '[]'::jsonb)
    into v_commands
    from updated;

  return jsonb_build_object('ok', true, 'commands', v_commands, 'server_time', now());
end;
$$;

-- The agent sends back the exit code and output of a command.
create or replace function public.agent_complete(
  p_device_id uuid,
  p_token text,
  p_command_id uuid,
  p_exit_code integer,
  p_output text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype;
  v_rows integer;
begin
  if p_device_id is null or p_token is null or length(p_token) < 32 or p_command_id is null then
    raise exception 'invalid_credentials' using errcode = '28P01';
  end if;

  select * into v_dev from public.room_devices where id = p_device_id;
  if not found
     or v_dev.token_hash <> encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex') then
    raise exception 'invalid_credentials' using errcode = '28P01';
  end if;

  update public.room_commands
     set status = case when coalesce(p_exit_code, 1) = 0 then 'done' else 'failed' end,
         exit_code = coalesce(p_exit_code, 1),
         output = left(coalesce(p_output, ''), 60000),
         finished_at = now()
   where id = p_command_id
     and device_id = p_device_id
     and status = 'running';

  get diagnostics v_rows = row_count;
  return jsonb_build_object('ok', v_rows > 0);
end;
$$;

-- ---------- grants ----------

revoke all on function public.create_room(text) from public;
grant execute on function public.create_room(text) to anon, authenticated;

revoke all on function public.room_list_devices(text) from public;
grant execute on function public.room_list_devices(text) to anon, authenticated;

revoke all on function public.room_create_command(text, uuid, text, jsonb) from public;
grant execute on function public.room_create_command(text, uuid, text, jsonb) to anon, authenticated;

revoke all on function public.room_list_commands(text, uuid, integer) from public;
grant execute on function public.room_list_commands(text, uuid, integer) to anon, authenticated;

revoke all on function public.room_delete_device(text, uuid) from public;
grant execute on function public.room_delete_device(text, uuid) to anon, authenticated;

revoke all on function public.agent_join_room(text, text, text, text, text, text) from public;
grant execute on function public.agent_join_room(text, text, text, text, text, text) to anon, authenticated;

revoke all on function public.agent_poll(uuid, text, text) from public;
grant execute on function public.agent_poll(uuid, text, text) to anon, authenticated;

revoke all on function public.agent_complete(uuid, text, uuid, integer, text) from public;
grant execute on function public.agent_complete(uuid, text, uuid, integer, text) to anon, authenticated;

notify pgrst, 'reload schema';

commit;
