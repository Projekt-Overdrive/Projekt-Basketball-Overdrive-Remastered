-- Run this once in your Supabase Dashboard -> SQL Editor (after username_auth.sql).
-- Enables live auto-syncing of the published AI Bot champion across every player & device
-- without needing GitHub tokens or manual commits.
-- Only the signed-in account with username "admin" can publish/update the bot.

create table if not exists public.bor_ai_bot (
  id text primary key check (id = 'champion'),
  bot jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.bor_accounts(id) on delete set null
);

alter table public.bor_ai_bot enable row level security;
revoke all on public.bor_ai_bot from anon, authenticated;

create or replace function public.bor_get_ai_bot()
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_row public.bor_ai_bot%rowtype;
begin
  select * into v_row from public.bor_ai_bot where id = 'champion';
  if not found or v_row.bot is null or v_row.bot = '{}'::jsonb then
    return jsonb_build_object('bot', null, 'updated_at', null);
  end if;
  return jsonb_build_object('bot', v_row.bot, 'updated_at', v_row.updated_at);
end;
$$;

create or replace function public.bor_publish_ai_bot(p_token text, p_bot jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hash text := encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
  v_acc_id uuid;
  v_acc public.bor_accounts%rowtype;
  v_updated timestamptz;
begin
  select account_id into v_acc_id
  from public.bor_sessions
  where token_hash = v_hash and expires_at > now();

  if v_acc_id is null then
    raise exception 'Session expired — please sign in again';
  end if;

  select * into v_acc from public.bor_accounts where id = v_acc_id;
  if not found or lower(btrim(coalesce(v_acc.username, ''))) <> 'admin' then
    raise exception 'Only the admin account can publish the AI bot';
  end if;

  if p_bot is null or jsonb_typeof(p_bot) <> 'object' then
    raise exception 'Invalid AI bot payload';
  end if;

  if pg_column_size(p_bot) > 131072 then
    raise exception 'AI bot payload exceeds maximum allowed size';
  end if;

  insert into public.bor_ai_bot (id, bot, updated_at, updated_by)
  values ('champion', p_bot, now(), v_acc_id)
  on conflict (id) do update
    set bot = excluded.bot,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
  returning updated_at into v_updated;

  return jsonb_build_object('ok', true, 'updated_at', v_updated);
end;
$$;

revoke all on function public.bor_get_ai_bot() from public;
revoke all on function public.bor_publish_ai_bot(text, jsonb) from public;

grant execute on function public.bor_get_ai_bot() to anon, authenticated;
grant execute on function public.bor_publish_ai_bot(text, jsonb) to anon, authenticated;
