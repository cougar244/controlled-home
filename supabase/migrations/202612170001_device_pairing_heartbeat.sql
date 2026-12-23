-- Controlled Home: pairing and heartbeat functions for the desktop agent.
-- Safe to run more than once in the Supabase SQL Editor.

begin;

create extension if not exists pgcrypto with schema extensions;

-- Authenticated website user creates a short-lived pairing code (10 minutes).
create or replace function public.create_pairing_code(p_platform text default 'windows')
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_platform text := lower(coalesce(nullif(trim(p_platform), ''), 'windows'));
  v_code text;
  v_hash text;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if v_platform not in ('windows', 'linux') then
    raise exception 'invalid_platform' using errcode = '22023';
  end if;

  -- Only one active code per user. Older unused codes become invalid.
  update public.device_pairing_codes
     set consumed_at = now()
   where owner_id = v_uid
     and consumed_at is null;

  v_code := upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8));
  v_hash := encode(extensions.digest(convert_to(v_code, 'UTF8'), 'sha256'), 'hex');

  insert into public.device_pairing_codes (owner_id, code_hash, platform, expires_at)
  values (v_uid, v_hash, v_platform, now() + interval '10 minutes');

  return substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4);
end;
$$;

-- The desktop agent exchanges a valid pairing code for a device entry and a device token.
create or replace function public.claim_pairing_code(
  p_code text,
  p_hostname text,
  p_platform text,
  p_os_version text default null,
  p_agent_version text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_norm text;
  v_hash text;
  v_row public.device_pairing_codes%rowtype;
  v_device_id uuid;
  v_token text;
  v_hostname text := left(coalesce(nullif(trim(p_hostname), ''), 'Unbekannter Computer'), 120);
  v_os text := left(nullif(trim(coalesce(p_os_version, '')), ''), 120);
  v_agent text := left(nullif(trim(coalesce(p_agent_version, '')), ''), 40);
begin
  v_norm := upper(regexp_replace(coalesce(p_code, ''), '[^0-9A-Fa-f]', '', 'g'));
  if length(v_norm) <> 8 then
    raise exception 'invalid_pairing_code' using errcode = '22023';
  end if;

  v_hash := encode(extensions.digest(convert_to(v_norm, 'UTF8'), 'sha256'), 'hex');

  select * into v_row
    from public.device_pairing_codes
   where code_hash = v_hash
     and consumed_at is null
     and expires_at > now()
   for update skip locked;

  if not found then
    raise exception 'invalid_pairing_code' using errcode = '22023';
  end if;

  update public.device_pairing_codes
     set consumed_at = now()
   where id = v_row.id;

  insert into public.devices (owner_id, hostname, platform, os_version, agent_version, last_seen_at)
  values (v_row.owner_id, v_hostname, v_row.platform, v_os, v_agent, now())
  returning id into v_device_id;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');

  insert into public.device_credentials (device_id, token_hash)
  values (v_device_id, encode(extensions.digest(convert_to(v_token, 'UTF8'), 'sha256'), 'hex'));

  insert into public.device_heartbeats (device_id, message_id, agent_version)
  values (v_device_id, gen_random_uuid(), v_agent)
  on conflict do nothing;

  return jsonb_build_object(
    'device_id', v_device_id,
    'token', v_token,
    'hostname', v_hostname,
    'platform', v_row.platform
  );
end;
$$;

-- The desktop agent reports that it is online. Requires the device token from pairing.
create or replace function public.agent_heartbeat(
  p_device_id uuid,
  p_token text,
  p_message_id uuid,
  p_agent_version text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cred public.device_credentials%rowtype;
  v_agent text := left(nullif(trim(coalesce(p_agent_version, '')), ''), 40);
  v_hash text;
begin
  if p_device_id is null or p_message_id is null or p_token is null or length(p_token) < 32 then
    raise exception 'invalid_request' using errcode = '22023';
  end if;

  select * into v_cred
    from public.device_credentials
   where device_id = p_device_id
     and revoked_at is null;

  v_hash := encode(extensions.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex');

  if not found or v_cred.token_hash <> v_hash then
    raise exception 'invalid_credentials' using errcode = '28P01';
  end if;

  update public.devices
     set last_seen_at = now(),
         updated_at = now(),
         agent_version = coalesce(v_agent, agent_version)
   where id = p_device_id;

  insert into public.device_heartbeats (device_id, message_id, agent_version)
  values (p_device_id, p_message_id, v_agent)
  on conflict (device_id, message_id) do nothing;

  return jsonb_build_object('ok', true, 'server_time', now());
end;
$$;

revoke all on function public.create_pairing_code(text) from public, anon;
grant execute on function public.create_pairing_code(text) to authenticated;

revoke all on function public.claim_pairing_code(text, text, text, text, text) from public;
grant execute on function public.claim_pairing_code(text, text, text, text, text) to anon, authenticated;

revoke all on function public.agent_heartbeat(uuid, text, uuid, text) from public;
grant execute on function public.agent_heartbeat(uuid, text, uuid, text) to anon, authenticated;

notify pgrst, 'reload schema';

commit;
