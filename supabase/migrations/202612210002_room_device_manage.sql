-- Controlled Home: pairing, editing and removing computers in a room.
-- The room code on the website only connects website and program.
-- To connect a computer, the website creates a pairing code ("Gerät hinzufügen").
-- The user enters that pairing code when starting the agent on the computer.
-- Run after 202612210001_rooms_and_commands.sql.
-- Safe to run more than once in the Supabase SQL Editor.

begin;

-- Clean up functions/columns from older versions of this migration.
drop function if exists public.room_pair_device(text, text, text);
drop function if exists public.agent_join_room(text, text, text, text, text, text);
drop function if exists public.room_add_device(text, text, text, text);
drop function if exists public._room_device_json(public.room_devices);
alter table public.room_devices drop column if exists paired_at;
alter table public.room_devices drop column if exists pairing_code_hash;
alter table public.room_devices drop column if exists pairing_expires_at;

-- ---------- pairing codes ----------

create table if not exists public.room_pairing_codes (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  code_hash text not null unique,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists room_pairing_codes_room_idx on public.room_pairing_codes(room_id, expires_at desc);

alter table public.room_pairing_codes enable row level security;
revoke all on public.room_pairing_codes from anon, authenticated;
grant all on public.room_pairing_codes to service_role;

-- Website: creates a short-lived pairing code for a room (15 minutes, single use).
create or replace function public.room_create_pairing_code(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_room_id uuid := public._room_id_for_code(p_code);
  v_bytes bytea;
  v_code text := '';
  v_expires timestamptz := now() + interval '15 minutes';
  i integer;
begin
  if v_room_id is null then
    raise exception 'invalid_room_code' using errcode = '22023';
  end if;

  -- Only the newest code of a room stays valid.
  update public.room_pairing_codes
     set consumed_at = now()
   where room_id = v_room_id
     and consumed_at is null;

  v_bytes := extensions.gen_random_bytes(8);
  for i in 0..7 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % length(v_alphabet)) + 1, 1);
  end loop;

  insert into public.room_pairing_codes (room_id, code_hash, expires_at)
  values (
    v_room_id,
    encode(extensions.digest(convert_to(v_code, 'UTF8'), 'sha256'), 'hex'),
    v_expires
  );

  update public.rooms set last_active_at = now() where id = v_room_id;

  return jsonb_build_object(
    'ok', true,
    'code', substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4),
    'expires_at', v_expires
  );
end;
$$;

-- Agent: exchanges a pairing code from the website for a device token in the room.
create or replace function public.agent_claim_pairing_code(
  p_pairing_code text,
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
  v_norm text := upper(regexp_replace(coalesce(p_pairing_code, ''), '[^0-9A-Za-z]', '', 'g'));
  v_hash text;
  v_pair public.room_pairing_codes%rowtype;
  v_hostname text := left(coalesce(nullif(trim(coalesce(p_hostname, '')), ''), 'Unbekannter Computer'), 120);
  v_name text := left(coalesce(nullif(trim(coalesce(p_name, '')), ''), v_hostname), 80);
  v_platform text := left(coalesce(nullif(lower(trim(coalesce(p_platform, ''))), ''), 'unknown'), 30);
  v_os text := left(nullif(trim(coalesce(p_os_version, '')), ''), 120);
  v_agent text := left(nullif(trim(coalesce(p_agent_version, '')), ''), 40);
  v_token text := encode(extensions.gen_random_bytes(32), 'hex');
  v_device_id uuid;
begin
  if length(v_norm) <> 8 then
    raise exception 'invalid_pairing_code' using errcode = '22023';
  end if;

  v_hash := encode(extensions.digest(convert_to(v_norm, 'UTF8'), 'sha256'), 'hex');

  select * into v_pair
    from public.room_pairing_codes
   where code_hash = v_hash
     and consumed_at is null
     and expires_at > now()
   for update skip locked;

  if not found then
    raise exception 'invalid_pairing_code' using errcode = '22023';
  end if;

  update public.room_pairing_codes
     set consumed_at = now()
   where id = v_pair.id;

  insert into public.room_devices (room_id, name, hostname, platform, os_version, agent_version, token_hash, last_seen_at)
  values (
    v_pair.room_id, v_name, v_hostname, v_platform, v_os, v_agent,
    encode(extensions.digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex'),
    now()
  )
  returning id into v_device_id;

  update public.rooms set last_active_at = now() where id = v_pair.room_id;

  return jsonb_build_object(
    'ok', true,
    'device_id', v_device_id,
    'token', v_token,
    'name', v_name
  );
end;
$$;

-- ---------- token helpers for the agent dashboard ----------

create or replace function public._agent_device(p_device_id uuid, p_token text)
returns public.room_devices
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype;
begin
  if p_device_id is null or p_token is null or length(p_token) < 32 then
    raise exception 'invalid_credentials' using errcode = '28P01';
  end if;

  select * into v_dev from public.room_devices where id = p_device_id;
  if not found
     or v_dev.token_hash <> encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex') then
    raise exception 'invalid_credentials' using errcode = '28P01';
  end if;

  return v_dev;
end;
$$;

revoke all on function public._agent_device(uuid, text) from public, anon, authenticated;

-- The agent lists the computers in its room (same room as the website).
create or replace function public.agent_list_room_devices(
  p_device_id uuid,
  p_token text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype := public._agent_device(p_device_id, p_token);
  v_devices jsonb;
begin
  update public.room_devices
     set last_seen_at = now(), updated_at = now()
   where id = v_dev.id;
  update public.rooms set last_active_at = now() where id = v_dev.room_id;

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
   where d.room_id = v_dev.room_id;

  return jsonb_build_object('ok', true, 'devices', v_devices, 'server_time', now());
end;
$$;

-- The agent lists recent commands of a computer in its room.
create or replace function public.agent_list_room_commands(
  p_device_id uuid,
  p_token text,
  p_target_device_id uuid,
  p_limit integer default 40
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype := public._agent_device(p_device_id, p_token);
  v_limit integer := greatest(1, least(coalesce(p_limit, 40), 100));
  v_commands jsonb;
begin
  if not exists (
    select 1 from public.room_devices
     where id = p_target_device_id and room_id = v_dev.room_id
  ) then
    raise exception 'device_not_found' using errcode = '22023';
  end if;

  update public.room_commands
     set status = 'expired', finished_at = coalesce(finished_at, now())
   where device_id = p_target_device_id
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
       where c.device_id = p_target_device_id
       order by c.created_at desc
       limit v_limit
    ) sub;

  return jsonb_build_object('ok', true, 'commands', v_commands, 'server_time', now());
end;
$$;

-- The agent queues a command for a computer in its room.
create or replace function public.agent_create_room_command(
  p_device_id uuid,
  p_token text,
  p_target_device_id uuid,
  p_kind text,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype := public._agent_device(p_device_id, p_token);
  v_kind text := lower(trim(coalesce(p_kind, '')));
  v_payload jsonb := case when jsonb_typeof(coalesce(p_payload, '{}'::jsonb)) = 'object' then coalesce(p_payload, '{}'::jsonb) else '{}'::jsonb end;
  v_cmd_id uuid;
  v_open integer;
begin
  if not exists (
    select 1 from public.room_devices
     where id = p_target_device_id and room_id = v_dev.room_id
  ) then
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
   where device_id = p_target_device_id
     and status in ('pending', 'running');
  if v_open >= 40 then
    raise exception 'too_many_commands' using errcode = '54000';
  end if;

  insert into public.room_commands (room_id, device_id, kind, payload)
  values (v_dev.room_id, p_target_device_id, v_kind, v_payload)
  returning id into v_cmd_id;

  return jsonb_build_object('ok', true, 'command_id', v_cmd_id);
end;
$$;

-- The agent edits name, hostname and platform of a computer in its room.
create or replace function public.agent_update_room_device(
  p_device_id uuid,
  p_token text,
  p_target_device_id uuid,
  p_name text default null,
  p_hostname text default null,
  p_platform text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype := public._agent_device(p_device_id, p_token);
  v_target public.room_devices%rowtype;
  v_name text;
  v_hostname text;
  v_platform text;
begin
  select * into v_target
    from public.room_devices
   where id = p_target_device_id
     and room_id = v_dev.room_id
   for update;

  if not found then
    raise exception 'device_not_found' using errcode = '22023';
  end if;

  v_name := left(nullif(trim(coalesce(p_name, '')), ''), 80);
  if v_name is null then
    raise exception 'empty_device_name' using errcode = '22023';
  end if;

  v_hostname := left(coalesce(nullif(trim(coalesce(p_hostname, '')), ''), v_target.hostname), 120);

  v_platform := lower(nullif(trim(coalesce(p_platform, '')), ''));
  if v_platform is null then
    v_platform := v_target.platform;
  end if;
  if v_platform not in ('windows', 'linux', 'macos', 'other', 'unknown') then
    raise exception 'invalid_platform' using errcode = '22023';
  end if;

  update public.room_devices
     set name = v_name,
         hostname = v_hostname,
         platform = v_platform,
         updated_at = now()
   where id = v_target.id
  returning * into v_target;

  return jsonb_build_object(
    'ok', true,
    'device', jsonb_build_object(
      'id', v_target.id,
      'name', v_target.name,
      'hostname', v_target.hostname,
      'platform', v_target.platform,
      'os_version', v_target.os_version,
      'agent_version', v_target.agent_version,
      'last_seen_at', v_target.last_seen_at,
      'online', (v_target.last_seen_at is not null and v_target.last_seen_at > now() - interval '15 seconds'),
      'created_at', v_target.created_at
    )
  );
end;
$$;

-- The agent removes a computer from its room.
create or replace function public.agent_delete_room_device(
  p_device_id uuid,
  p_token text,
  p_target_device_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev public.room_devices%rowtype := public._agent_device(p_device_id, p_token);
begin
  delete from public.room_devices
   where id = p_target_device_id
     and room_id = v_dev.room_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------- website functions ----------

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

-- Edits name, hostname and platform of a computer in the room.
create or replace function public.room_update_device(
  p_code text,
  p_device_id uuid,
  p_name text default null,
  p_hostname text default null,
  p_platform text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid := public._room_id_for_code(p_code);
  v_dev public.room_devices%rowtype;
  v_name text;
  v_hostname text;
  v_platform text;
begin
  if v_room_id is null then
    raise exception 'invalid_room_code' using errcode = '22023';
  end if;

  select * into v_dev
    from public.room_devices
   where id = p_device_id
     and room_id = v_room_id
   for update;

  if not found then
    raise exception 'device_not_found' using errcode = '22023';
  end if;

  v_name := left(nullif(trim(coalesce(p_name, '')), ''), 80);
  if v_name is null then
    raise exception 'empty_device_name' using errcode = '22023';
  end if;

  v_hostname := left(coalesce(nullif(trim(coalesce(p_hostname, '')), ''), v_dev.hostname), 120);

  v_platform := lower(nullif(trim(coalesce(p_platform, '')), ''));
  if v_platform is null then
    v_platform := v_dev.platform;
  end if;
  if v_platform not in ('windows', 'linux', 'macos', 'other', 'unknown') then
    raise exception 'invalid_platform' using errcode = '22023';
  end if;

  update public.room_devices
     set name = v_name,
         hostname = v_hostname,
         platform = v_platform,
         updated_at = now()
   where id = v_dev.id
  returning * into v_dev;

  return jsonb_build_object(
    'ok', true,
    'device', jsonb_build_object(
      'id', v_dev.id,
      'name', v_dev.name,
      'hostname', v_dev.hostname,
      'platform', v_dev.platform,
      'os_version', v_dev.os_version,
      'agent_version', v_dev.agent_version,
      'last_seen_at', v_dev.last_seen_at,
      'online', (v_dev.last_seen_at is not null and v_dev.last_seen_at > now() - interval '15 seconds'),
      'created_at', v_dev.created_at
    )
  );
end;
$$;

-- ---------- grants ----------

revoke all on function public.room_create_pairing_code(text) from public;
grant execute on function public.room_create_pairing_code(text) to anon, authenticated;

revoke all on function public.agent_claim_pairing_code(text, text, text, text, text, text) from public;
grant execute on function public.agent_claim_pairing_code(text, text, text, text, text, text) to anon, authenticated;

revoke all on function public.agent_list_room_devices(uuid, text) from public;
grant execute on function public.agent_list_room_devices(uuid, text) to anon, authenticated;

revoke all on function public.agent_list_room_commands(uuid, text, uuid, integer) from public;
grant execute on function public.agent_list_room_commands(uuid, text, uuid, integer) to anon, authenticated;

revoke all on function public.agent_create_room_command(uuid, text, uuid, text, jsonb) from public;
grant execute on function public.agent_create_room_command(uuid, text, uuid, text, jsonb) to anon, authenticated;

revoke all on function public.agent_update_room_device(uuid, text, uuid, text, text, text) from public;
grant execute on function public.agent_update_room_device(uuid, text, uuid, text, text, text) to anon, authenticated;

revoke all on function public.agent_delete_room_device(uuid, text, uuid) from public;
grant execute on function public.agent_delete_room_device(uuid, text, uuid) to anon, authenticated;

revoke all on function public.room_list_devices(text) from public;
grant execute on function public.room_list_devices(text) to anon, authenticated;

revoke all on function public.room_update_device(text, uuid, text, text, text) from public;
grant execute on function public.room_update_device(text, uuid, text, text, text) to anon, authenticated;

notify pgrst, 'reload schema';

commit;
