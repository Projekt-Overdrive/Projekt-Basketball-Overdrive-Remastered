-- Run this once in your Supabase Dashboard -> SQL Editor
-- Enables real Username + Password accounts (no emails required!) with bcrypt password hashing,
-- hashed session tokens, strict RLS, and cloud save sync.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.bor_accounts (
  id uuid primary key default gen_random_uuid(),
  username text unique not null check (username ~ '^[a-z0-9_]{3,20}$'),
  display_name text not null check (char_length(display_name) between 2 and 20),
  password_hash text not null,
  bor_save jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.bor_sessions (
  token_hash text primary key,
  account_id uuid not null references public.bor_accounts(id) on delete cascade,
  expires_at timestamptz not null default (now() + interval '30 days')
);

-- Lock down direct table access completely; clients only interact through the RPCs below.
alter table public.bor_accounts enable row level security;
alter table public.bor_sessions enable row level security;

revoke all on public.bor_accounts from anon, authenticated;
revoke all on public.bor_sessions from anon, authenticated;

create or replace function public.bor_signup(p_username text, p_password text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_raw text := btrim(coalesce(p_username, ''));
  v_user text := lower(v_raw);
  v_id uuid;
  v_token text;
  v_hash text;
  v_save jsonb := '{}'::jsonb;
begin
  if v_user !~ '^[a-z0-9_]{3,20}$' then
    raise exception 'Username must be 3-20 letters, numbers, or underscores';
  end if;
  if char_length(coalesce(p_password, '')) < 6 then
    raise exception 'Password must be at least 6 characters';
  end if;
  if exists (select 1 from public.bor_accounts where username = v_user) then
    raise exception 'That username is already taken';
  end if;

  insert into public.bor_accounts (username, display_name, password_hash)
  values (v_user, v_raw, extensions.crypt(p_password, extensions.gen_salt('bf')))
  returning id into v_id;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');
  insert into public.bor_sessions (token_hash, account_id) values (v_hash, v_id);

  return jsonb_build_object(
    'token', v_token,
    'user', jsonb_build_object(
      'id', v_id,
      'username', v_user,
      'display_name', v_raw,
      'bor_save', v_save
    )
  );
end;
$$;

create or replace function public.bor_signin(p_username text, p_password text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_user text := lower(btrim(coalesce(p_username, '')));
  v_acc public.bor_accounts%rowtype;
  v_token text;
  v_hash text;
begin
  select * into v_acc from public.bor_accounts where username = v_user;
  if not found or v_acc.password_hash <> extensions.crypt(coalesce(p_password, ''), v_acc.password_hash) then
    raise exception 'Wrong username or password';
  end if;

  delete from public.bor_sessions where account_id = v_acc.id and expires_at <= now();

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_hash := encode(extensions.digest(v_token, 'sha256'), 'hex');
  insert into public.bor_sessions (token_hash, account_id) values (v_hash, v_acc.id);

  return jsonb_build_object(
    'token', v_token,
    'user', jsonb_build_object(
      'id', v_acc.id,
      'username', v_acc.username,
      'display_name', v_acc.display_name,
      'bor_save', v_acc.bor_save
    )
  );
end;
$$;

create or replace function public.bor_update_profile(
  p_token text,
  p_display_name text default null,
  p_save jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hash text := encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
  v_acc_id uuid;
  v_acc public.bor_accounts%rowtype;
  v_name text;
begin
  select account_id into v_acc_id
  from public.bor_sessions
  where token_hash = v_hash and expires_at > now();

  if v_acc_id is null then
    raise exception 'Session expired — please sign in again';
  end if;

  if p_display_name is not null then
    v_name := btrim(p_display_name);
    if char_length(v_name) < 2 or char_length(v_name) > 20 then
      raise exception 'Name must be 2-20 characters';
    end if;
    update public.bor_accounts set display_name = v_name where id = v_acc_id;
  end if;

  if p_save is not null and jsonb_typeof(p_save) = 'object' then
    update public.bor_accounts set bor_save = p_save where id = v_acc_id;
  end if;

  select * into v_acc from public.bor_accounts where id = v_acc_id;
  return jsonb_build_object(
    'id', v_acc.id,
    'username', v_acc.username,
    'display_name', v_acc.display_name,
    'bor_save', v_acc.bor_save
  );
end;
$$;

create or replace function public.bor_signout(p_token text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hash text := encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
begin
  delete from public.bor_sessions where token_hash = v_hash;
end;
$$;

revoke all on function public.bor_signup(text, text) from public;
revoke all on function public.bor_signin(text, text) from public;
revoke all on function public.bor_update_profile(text, text, jsonb) from public;
revoke all on function public.bor_signout(text) from public;

grant execute on function public.bor_signup(text, text) to anon, authenticated;
grant execute on function public.bor_signin(text, text) to anon, authenticated;
grant execute on function public.bor_update_profile(text, text, jsonb) to anon, authenticated;
grant execute on function public.bor_signout(text) to anon, authenticated;
