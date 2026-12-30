-- Run this once in the SQL Editor, after the other setup files. If the site was set up
-- before December 30, 2026, run update-48-hours.sql first.
--
-- It adds: accounts with an email and phone, leagues that players create and join
-- with a code, a site owner, and password resets.

begin;

do $$
begin
  if not exists (select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'games' and column_name = 'freeze_at') then
    raise exception 'Run update-48-hours.sql first, then run this again. Nothing was changed.';
  end if;
end;
$$;

-- ---------- Accounts ----------

-- Players can read only their own row. The site owner sees the email and phone of
-- someone who asks for a password reset, and nobody else's.
create table public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  username text not null,
  email text check (email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$' and length(email) <= 254),
  phone text check (phone ~ '^[+][0-9]{8,15}$'),
  is_owner boolean not null default false -- runs the site. Set in the SQL Editor only
);
create unique index one_account_per_email on public.profiles (lower(email));

insert into public.profiles (user_id, username)
select distinct on (user_id) user_id, display_name from public.members order by user_id, joined_at;

create function private.is_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where user_id = auth.uid() and is_owner);
$$;


-- ---------- Joining and creating leagues ----------

-- Codes live here because the API doesn't serve this schema
create table private.league_codes (
  league_id uuid primary key references public.leagues (id) on delete cascade,
  code text not null unique
);

-- 10 random characters, such as 4F0A91C2B7
create function private.random_code() returns text
language sql volatile set search_path = '' as $$
  select upper(right(gen_random_uuid()::text, 10));
$$;

create function public.create_league(p_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := trim(p_name);
  v_username text;
  v_league uuid;
begin
  select username into v_username from public.profiles where user_id = auth.uid();
  if not found then
    raise exception 'Log in to create a league.';
  end if;
  if v_name is null or char_length(v_name) not between 3 and 40 then
    raise exception 'League names are 3 to 40 characters.';
  end if;
  if (select count(*) from public.members where user_id = auth.uid() and role = 'commissioner') >= 5 then
    raise exception 'You can run up to 5 leagues.';
  end if;
  insert into public.leagues (name) values (v_name) returning id into v_league;
  insert into private.league_codes values (v_league, private.random_code());
  insert into public.members (league_id, user_id, display_name, role)
  values (v_league, auth.uid(), v_username, 'commissioner');
  return v_league;
end;
$$;

create function public.join_league(p_code text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_username text;
  v_league uuid;
begin
  select username into v_username from public.profiles where user_id = auth.uid();
  if not found then
    raise exception 'Log in to join a league.';
  end if;
  select league_id into v_league from private.league_codes
  where code = upper(regexp_replace(p_code, '[^A-Za-z0-9]', '', 'g'));
  if not found then
    raise exception 'That league code isn''t right.';
  end if;
  if exists (select 1 from public.members
    where league_id = v_league and user_id = auth.uid() and removed_at is not null) then
    raise exception 'You were removed from that league. Ask its commissioner.';
  end if;
  insert into public.members (league_id, user_id, display_name)
  values (v_league, auth.uid(), v_username) on conflict do nothing;
  return v_league;
end;
$$;

-- Only a league's commissioner can see its code, or replace it if it gets out
create function public.league_code(p_league uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_commissioner(p_league) then
    raise exception 'Only the commissioner can see the league code.';
  end if;
  return (select code from private.league_codes where league_id = p_league);
end;
$$;

create function public.new_league_code(p_league uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_code text := private.random_code();
begin
  if not private.is_commissioner(p_league) then
    raise exception 'Only the commissioner can change the league code.';
  end if;
  update private.league_codes set code = v_code where league_id = p_league;
  return v_code;
end;
$$;

-- schema.sql starts with an empty league. Leagues are now created on the site.
delete from public.leagues l where not exists (select 1 from public.members where league_id = l.id);
insert into private.league_codes select id, private.random_code() from public.leagues;

-- False for games on a skipped weekday, and for games that kicked off before the
-- league was created, so a new league doesn't start with losses. Uses US Eastern
-- dates, because a night game falls on the next day in UTC.
create or replace function private.game_counts(p_league uuid, p_game bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.games g
    join public.leagues l on l.id = p_league
    where g.id = p_game and g.kickoff >= l.created_at
      and not l.settings -> 'skip_weekdays'
        @> to_jsonb(extract(isodow from g.kickoff at time zone 'America/New_York')::int)
  );
$$;


-- ---------- Lines and scores belong to the site owner ----------
-- Every league shares them, so one league's commissioner can't change them.

create or replace function public.correct_line(p_game bigint, p_home_spread numeric, p_total numeric, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if session_user <> 'postgres' and not private.is_owner() then
    raise exception 'Only the site owner can correct a line.';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'A correction needs a reason.';
  end if;
  perform set_config('pickem.reason', trim(p_reason), true);
  update public.games set home_spread = p_home_spread, total = p_total where id = p_game;
  if not found then
    raise exception 'No game has that id.';
  end if;
  perform set_config('pickem.reason', '', true);
end;
$$;

create or replace function public.correct_score(p_game bigint, p_away_score int, p_home_score int, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if session_user <> 'postgres' and not private.is_owner() then
    raise exception 'Only the site owner can enter a score.';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'A score entered by hand needs a reason.';
  end if;
  perform set_config('pickem.reason', trim(p_reason), true);
  update public.games set away_score = p_away_score, home_score = p_home_score, status = 'final'
  where id = p_game;
  if not found then
    raise exception 'No game has that id.';
  end if;
  perform set_config('pickem.reason', '', true);
end;
$$;


-- ---------- Password resets ----------
-- A player asks for one. The site owner makes a link and sends it. The link works
-- once, for 24 hours, and only a scrambled copy of it is kept here. The owner never
-- sees a password.

create table private.password_resets (
  user_id uuid primary key references auth.users (id) on delete cascade,
  requested_at timestamptz not null default now(),
  token_hash text,
  expires_at timestamptz
);

-- Says nothing about whether the account exists
create function public.request_reset(p_name text) returns void
language sql security definer set search_path = '' as $$
  insert into private.password_resets (user_id)
  select user_id from public.profiles
  where lower(trim(p_name)) in (lower(username), lower(email))
  on conflict (user_id) do update set requested_at = now();
$$;

create function public.open_resets()
returns table (user_id uuid, username text, email text, phone text, requested_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select p.user_id, p.username, p.email, p.phone, r.requested_at
  from private.password_resets r join public.profiles p on p.user_id = r.user_id
  where private.is_owner()
  order by r.requested_at;
$$;

create function public.make_reset(p_user uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if not private.is_owner() then
    raise exception 'Only the site owner can reset a password.';
  end if;
  update private.password_resets
  set token_hash = encode(sha256(convert_to(v_token, 'utf8')), 'hex'), expires_at = now() + interval '24 hours'
  where user_id = p_user;
  if not found then
    raise exception 'That player hasn''t asked for a reset.';
  end if;
  -- Whoever holds the link can get into the account, so each player's leagues see this
  insert into public.admin_log (league_id, actor, action, details)
  select league_id, auth.uid(), 'password reset link made', display_name
  from public.members where user_id = p_user;
  return v_token;
end;
$$;

-- Only the sign-up function can call these two
create function public.reset_user(p_token text) returns uuid
language sql stable security definer set search_path = '' as $$
  select user_id from private.password_resets
  where token_hash = encode(sha256(convert_to(p_token, 'utf8')), 'hex') and expires_at > now();
$$;

create function public.finish_reset(p_user uuid) returns void
language sql security definer set search_path = '' as $$
  delete from private.password_resets where user_id = p_user;
$$;


-- ---------- Who can do what ----------

revoke all on public.profiles, private.league_codes, private.password_resets
  from public, anon, authenticated, service_role;
alter table public.profiles enable row level security;
alter table private.league_codes enable row level security;
alter table private.password_resets enable row level security;
grant select on public.profiles to authenticated;
create policy "Your own profile" on public.profiles for select to authenticated
  using (user_id = (select auth.uid()));

revoke all on function private.is_owner, private.random_code, public.create_league, public.join_league,
  public.league_code, public.new_league_code, public.request_reset, public.open_resets, public.make_reset,
  public.reset_user, public.finish_reset from public, anon, authenticated, service_role;
grant execute on function public.create_league, public.join_league, public.league_code,
  public.new_league_code, public.open_resets, public.make_reset to authenticated;
grant usage on schema public to anon;
grant execute on function public.request_reset to anon, authenticated;

-- The sign-up function creates accounts. Joining a league happens on the site.
grant insert on public.profiles to service_role;
grant execute on function public.reset_user, public.finish_reset to service_role;
revoke all on public.leagues, public.members from service_role;

commit;

select 'Leagues, accounts and password resets are on' as result;
