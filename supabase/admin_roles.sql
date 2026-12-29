-- Admin roles (master / admin) with 4-digit PINs, enforced inside the database.
-- Run this ONCE in the Supabase SQL Editor, AFTER schema.sql. It is safe to re-run.
--
-- Result:
--   * Everyone can READ the data (and get live updates), like before.
--   * Nobody can WRITE app_state directly with the public key any more.
--   * Admins save through admin_save(), which checks their PIN in the database.
--   * Anyone can still cast an MVP vote / add a spectator (narrow functions that only touch that bit).
--   * Only the master can add, change or remove admins.
--   * PINs are stored hashed (bcrypt) in the "admins" table, which the public key cannot read.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- 1. Admins table (not readable/writable by the public key)
-- ---------------------------------------------------------------------------
create table if not exists admins (
  player_id       text primary key,
  role            text not null check (role in ('master', 'admin')),
  pin_hash        text not null,
  failed_attempts integer not null default 0,
  locked_until    timestamptz
);

create unique index if not exists admins_single_master on admins (role) where role = 'master';

alter table admins enable row level security;
revoke all on admins from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Turn off direct writes to app_state (reads and realtime keep working)
-- ---------------------------------------------------------------------------
drop policy if exists "app_state_insert_anon" on app_state;
drop policy if exists "app_state_update_anon" on app_state;
revoke insert, update, delete on public.app_state from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. PIN check (internal). Returns 'invalid', 'locked', 'forbidden' or the role ('master'/'admin').
--    After 5 wrong PINs the admin is locked for 5 minutes.
-- ---------------------------------------------------------------------------
create or replace function _check_admin(p_player_id text, p_pin text, p_need_master boolean)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  a admins%rowtype;
begin
  select * into a from admins where player_id = p_player_id for update;
  if not found then
    return 'invalid';
  end if;

  if a.locked_until is not null and a.locked_until > now() then
    return 'locked';
  end if;

  if p_pin is null or a.pin_hash <> crypt(p_pin, a.pin_hash) then
    if a.failed_attempts + 1 >= 5 then
      update admins set failed_attempts = 0, locked_until = now() + interval '5 minutes'
      where player_id = p_player_id;
    else
      update admins set failed_attempts = a.failed_attempts + 1
      where player_id = p_player_id;
    end if;
    return 'invalid';
  end if;

  if a.failed_attempts <> 0 or a.locked_until is not null then
    update admins set failed_attempts = 0, locked_until = null where player_id = p_player_id;
  end if;

  if p_need_master and a.role <> 'master' then
    return 'forbidden';
  end if;

  return a.role;
end;
$$;

revoke execute on function _check_admin(text, text, boolean) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Functions the app calls
-- ---------------------------------------------------------------------------

-- Log in: returns {"ok": true, "role": "master"|"admin"} or {"ok": false, "reason": ...}
create or replace function admin_login(p_player_id text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  res text := _check_admin(p_player_id, p_pin, false);
begin
  if res in ('invalid', 'locked', 'forbidden') then
    return jsonb_build_object('ok', false, 'reason', res);
  end if;
  return jsonb_build_object('ok', true, 'role', res);
end;
$$;

-- Save all data (admins only)
create or replace function admin_save(p_player_id text, p_pin text, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  res text := _check_admin(p_player_id, p_pin, false);
begin
  if res in ('invalid', 'locked', 'forbidden') then
    return jsonb_build_object('ok', false, 'reason', res);
  end if;

  if jsonb_typeof(p_data -> 'players') is distinct from 'array'
     or jsonb_typeof(p_data -> 'games') is distinct from 'array' then
    return jsonb_build_object('ok', false, 'reason', 'bad_data');
  end if;

  insert into app_state (id, data) values (1, p_data)
  on conflict (id) do update set data = excluded.data;

  return jsonb_build_object('ok', true);
end;
$$;

-- List admins (master only)
create or replace function admin_list(p_player_id text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  res text := _check_admin(p_player_id, p_pin, true);
begin
  if res in ('invalid', 'locked', 'forbidden') then
    return jsonb_build_object('ok', false, 'reason', res);
  end if;
  return jsonb_build_object(
    'ok', true,
    'admins', coalesce(
      (select jsonb_agg(jsonb_build_object('player_id', player_id, 'role', role) order by role, player_id) from admins),
      '[]'::jsonb
    )
  );
end;
$$;

-- Add an admin, or change an admin's PIN (master only). Never changes anyone's role.
create or replace function admin_set(p_player_id text, p_pin text, p_target text, p_new_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  res text := _check_admin(p_player_id, p_pin, true);
begin
  if res in ('invalid', 'locked', 'forbidden') then
    return jsonb_build_object('ok', false, 'reason', res);
  end if;

  if p_new_pin is null or p_new_pin !~ '^[0-9]{4}$' then
    return jsonb_build_object('ok', false, 'reason', 'bad_pin');
  end if;

  if not exists (
    select 1 from app_state, jsonb_array_elements(data -> 'players') p
    where app_state.id = 1 and p ->> 'id' = p_target
  ) then
    return jsonb_build_object('ok', false, 'reason', 'unknown_player');
  end if;

  insert into admins (player_id, role, pin_hash)
  values (p_target, 'admin', crypt(p_new_pin, gen_salt('bf')))
  on conflict (player_id) do update
    set pin_hash = excluded.pin_hash, failed_attempts = 0, locked_until = null;

  return jsonb_build_object('ok', true);
end;
$$;

-- Remove an admin (master only; the master cannot be removed)
create or replace function admin_remove(p_player_id text, p_pin text, p_target text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  res text := _check_admin(p_player_id, p_pin, true);
begin
  if res in ('invalid', 'locked', 'forbidden') then
    return jsonb_build_object('ok', false, 'reason', res);
  end if;

  if exists (select 1 from admins where player_id = p_target and role = 'master') then
    return jsonb_build_object('ok', false, 'reason', 'cannot_remove_master');
  end if;

  delete from admins where player_id = p_target;
  return jsonb_build_object('ok', true);
end;
$$;

-- Cast an MVP vote (anyone). Only touches that game's votes.
create or replace function cast_vote(p_game_id text, p_voter_id text, p_voted_for_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  cur jsonb;
  game jsonb;
  idx integer;
  new_votes jsonb;
begin
  select data into cur from app_state where id = 1 for update;
  if cur is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  select (t.ord - 1)::integer, t.gm into idx, game
  from jsonb_array_elements(cur -> 'games') with ordinality as t(gm, ord)
  where t.gm ->> 'id' = p_game_id;

  if game is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if game ->> 'status' <> 'votacao'
     or (game ->> 'votingDeadline' is not null and (game ->> 'votingDeadline')::timestamptz <= now()) then
    return jsonb_build_object('ok', false, 'reason', 'closed');
  end if;

  if not (jsonb_exists(game -> 'convocados', p_voter_id)
          or jsonb_exists(coalesce(game -> 'spectators', '[]'::jsonb), p_voter_id)) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;

  if p_voted_for_id = p_voter_id or not jsonb_exists(game -> 'convocados', p_voted_for_id) then
    return jsonb_build_object('ok', false, 'reason', 'bad_vote');
  end if;

  if exists (
    select 1 from jsonb_array_elements(coalesce(game -> 'mvpVotes', '[]'::jsonb)) v
    where v ->> 'voterId' = p_voter_id
  ) then
    return jsonb_build_object('ok', false, 'reason', 'already_voted');
  end if;

  new_votes := coalesce(game -> 'mvpVotes', '[]'::jsonb)
    || jsonb_build_array(jsonb_build_object('voterId', p_voter_id, 'votedForId', p_voted_for_id));

  cur := jsonb_set(cur, array['games', idx::text, 'mvpVotes'], new_votes);
  update app_state set data = cur where id = 1;

  return jsonb_build_object('ok', true);
end;
$$;

-- Add a spectator to a game that is in the voting phase (anyone)
create or replace function add_spectator(p_game_id text, p_player_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  cur jsonb;
  game jsonb;
  idx integer;
begin
  select data into cur from app_state where id = 1 for update;
  if cur is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  select (t.ord - 1)::integer, t.gm into idx, game
  from jsonb_array_elements(cur -> 'games') with ordinality as t(gm, ord)
  where t.gm ->> 'id' = p_game_id;

  if game is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if game ->> 'status' <> 'votacao' then
    return jsonb_build_object('ok', false, 'reason', 'closed');
  end if;

  if not exists (select 1 from jsonb_array_elements(cur -> 'players') p where p ->> 'id' = p_player_id) then
    return jsonb_build_object('ok', false, 'reason', 'unknown_player');
  end if;

  if jsonb_exists(game -> 'convocados', p_player_id)
     or jsonb_exists(coalesce(game -> 'spectators', '[]'::jsonb), p_player_id) then
    return jsonb_build_object('ok', true);
  end if;

  cur := jsonb_set(
    cur,
    array['games', idx::text, 'spectators'],
    coalesce(game -> 'spectators', '[]'::jsonb) || to_jsonb(p_player_id)
  );
  update app_state set data = cur where id = 1;

  return jsonb_build_object('ok', true);
end;
$$;

-- Close any voting whose 24h deadline has passed (anyone can trigger it; it only does that).
-- Returns true if something changed.
create or replace function close_expired_votings()
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  cur jsonb;
  nxt jsonb;
begin
  select data into cur from app_state where id = 1 for update;
  if cur is null or jsonb_typeof(cur -> 'games') is distinct from 'array' then
    return false;
  end if;

  select jsonb_set(
    cur,
    '{games}',
    coalesce(
      jsonb_agg(
        case
          when t.gm ->> 'status' = 'votacao'
               and t.gm ->> 'votingDeadline' is not null
               and (t.gm ->> 'votingDeadline')::timestamptz <= now()
          then jsonb_set(t.gm, '{status}', '"finalizado"')
          else t.gm
        end
        order by t.ord
      ),
      '[]'::jsonb
    )
  )
  into nxt
  from jsonb_array_elements(cur -> 'games') with ordinality as t(gm, ord);

  if nxt is distinct from cur then
    update app_state set data = nxt where id = 1;
    return true;
  end if;
  return false;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Who may call what
-- ---------------------------------------------------------------------------
grant execute on function admin_login(text, text) to anon, authenticated;
grant execute on function admin_save(text, text, jsonb) to anon, authenticated;
grant execute on function admin_list(text, text) to anon, authenticated;
grant execute on function admin_set(text, text, text, text) to anon, authenticated;
grant execute on function admin_remove(text, text, text) to anon, authenticated;
grant execute on function cast_vote(text, text, text) to anon, authenticated;
grant execute on function add_spectator(text, text) to anon, authenticated;
grant execute on function close_expired_votings() to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Create / replace the master. Only usable from the SQL Editor (not callable from the app).
--    Usage (see the step-by-step guide):  select admin_bootstrap_master('PLAYER_ID', '1234');
-- ---------------------------------------------------------------------------
create or replace function admin_bootstrap_master(p_player_id text, p_pin text)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_pin is null or p_pin !~ '^[0-9]{4}$' then
    raise exception 'The PIN must be exactly 4 digits';
  end if;
  if not exists (
    select 1 from app_state, jsonb_array_elements(data -> 'players') p
    where app_state.id = 1 and p ->> 'id' = p_player_id
  ) then
    raise exception 'No player with id % was found', p_player_id;
  end if;

  delete from admins where role = 'master' and player_id <> p_player_id;

  insert into admins (player_id, role, pin_hash)
  values (p_player_id, 'master', crypt(p_pin, gen_salt('bf')))
  on conflict (player_id) do update
    set role = 'master', pin_hash = excluded.pin_hash, failed_attempts = 0, locked_until = null;

  return 'Master admin set for player ' || p_player_id;
end;
$$;

revoke execute on function admin_bootstrap_master(text, text) from public, anon, authenticated;
