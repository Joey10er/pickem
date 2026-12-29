-- Run this once in Supabase: SQL Editor > New query > paste > Run.
--
-- Every fairness rule lives in this file, so the database enforces it no
-- matter what the page does:
--   1. Hidden picks       the "read" policies on picks, tiebreaks and pick_log
--   2. Closed at kickoff  private.guard_pick and private.guard_tiebreak
--   3. Frozen lines       private.guard_game and correct_line
--   4. Public log         pick_log and admin_log, filled only by triggers
--   5. No special powers  no rule gives the commissioner extra access to picks

begin;

-- Helpers live here. The Supabase API only serves the public schema, so
-- nobody can call them from outside.
create schema private;
revoke all on schema private from public;


-- ---------- Tables ----------

create table public.leagues (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  -- skip_weekdays: days that don't count, if any. 1 is Monday, 7 is Sunday (US Eastern dates)
  -- final_tiebreak: who wins a week tied on wins AND on the tiebreaker (phase 2)
  settings jsonb not null default
    '{"skip_weekdays": [], "final_tiebreak": "earliest_saved"}',
  created_at timestamptz not null default now()
);

create table public.members (
  league_id uuid not null references public.leagues (id),
  user_id uuid not null references auth.users (id),
  display_name text not null check (char_length(display_name) between 1 and 40),
  role text not null default 'player' check (role in ('player', 'commissioner')),
  joined_at timestamptz not null default now(),
  removed_at timestamptz, -- set when a player is removed; their history stays
  primary key (league_id, user_id)
);

create table public.weeks (
  id bigint generated always as identity primary key,
  season int not null,
  number int not null check (number between 0 and 22), -- 0 is the test week
  freeze_at timestamptz not null, -- when its first game freezes, kept up to date by a trigger
  status text not null default 'open' check (status in ('open', 'final')),
  unique (season, number)
);

create table public.games (
  id bigint generated always as identity primary key,
  week_id bigint not null references public.weeks (id),
  away text not null,
  home text not null,
  kickoff timestamptz not null,
  freeze_at timestamptz not null, -- its line freezes and its picks open. Filled in by a trigger
  home_spread numeric(4,1) check (home_spread * 2 = trunc(home_spread * 2)),
  total numeric(4,1) check (total > 0 and total * 2 = trunc(total * 2)),
  sportsbook text, -- where this line came from
  away_score int check (away_score >= 0),
  home_score int check (home_score >= 0),
  status text not null default 'scheduled' check (status in ('scheduled', 'final', 'postponed')),
  odds_api_id text unique,
  unique (week_id, away, home),
  unique (id, week_id)
);

create table public.picks (
  league_id uuid not null,
  user_id uuid not null default auth.uid(),
  game_id bigint not null references public.games (id),
  choice text not null check (choice in ('a', 'h', 'o', 'u')), -- away, home, over, under
  saved_at timestamptz not null default now(),
  primary key (league_id, user_id, game_id),
  foreign key (league_id, user_id) references public.members (league_id, user_id)
);
create index picks_by_game on public.picks (game_id);

create table public.tiebreaks (
  league_id uuid not null,
  user_id uuid not null default auth.uid(),
  week_id bigint not null,
  game_id bigint not null,
  guess int not null check (guess between 0 and 200),
  saved_at timestamptz not null default now(),
  primary key (league_id, user_id, week_id),
  foreign key (league_id, user_id) references public.members (league_id, user_id),
  foreign key (game_id, week_id) references public.games (id, week_id)
);

-- Records from before the site launched. Filled in during phase 2.
create table public.season_start (
  league_id uuid not null,
  user_id uuid not null,
  season int not null,
  wins int not null default 0,
  losses int not null default 0,
  pushes int not null default 0,
  weeks_won int not null default 0,
  splits jsonb not null default '{}', -- favorites, underdogs, overs, unders, where known
  primary key (league_id, user_id, season),
  foreign key (league_id, user_id) references public.members (league_id, user_id)
);

create table public.pick_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  league_id uuid not null,
  user_id uuid not null,      -- whose pick it is
  changed_by uuid,            -- empty means someone changed it directly in the database
  kind text not null check (kind in ('pick', 'tiebreak')),
  action text not null check (action in ('insert', 'update', 'delete')),
  game_id bigint not null references public.games (id),
  choice text,
  guess int
);
create index pick_log_by_game on public.pick_log (game_id);

create table public.admin_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  league_id uuid, -- empty when it applies to everyone, such as a line
  actor uuid,     -- empty means someone did it directly in the database
  action text not null,
  details text not null,
  reason text
);


-- ---------- Helpers ----------

create function private.is_member(p_league uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.members
    where league_id = p_league and user_id = auth.uid() and removed_at is null
  );
$$;

create function private.is_commissioner(p_league uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.members
    where league_id = p_league and user_id = auth.uid()
      and removed_at is null and role = 'commissioner'
  );
$$;

create function private.has_kicked_off(p_game bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.games where id = p_game and kickoff <= now());
$$;

-- False for games on a skipped weekday. Uses US Eastern dates,
-- because a night game falls on the next day in UTC.
create function private.game_counts(p_league uuid, p_game bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.games g
    join public.leagues l on l.id = p_league
    where g.id = p_game
      and not l.settings -> 'skip_weekdays'
        @> to_jsonb(extract(isodow from g.kickoff at time zone 'America/New_York')::int)
  );
$$;

-- When a game's line freezes and its picks open: 48 hours before kickoff, or right
-- away if that has passed. To change how long players get, change it here.
create function private.freeze_for(p_kickoff timestamptz) returns timestamptz
language sql volatile set search_path = '' as $$
  select greatest(p_kickoff - interval '48 hours', clock_timestamp());
$$;

create function private.write_admin_log(p_league uuid, p_action text, p_details text, p_reason text)
returns void language sql security definer set search_path = '' as $$
  insert into public.admin_log (league_id, actor, action, details, reason)
  values (p_league, auth.uid(), p_action, p_details, p_reason);
$$;


-- ---------- Rule 2: picks close at kickoff ----------
-- clock_timestamp() is the real time right now, by the database's clock.

-- Stops with an error unless this game can be picked at this moment
create function private.check_game_open(p_league uuid, p_game bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  g record;
begin
  select kickoff, status, freeze_at into g from public.games where id = p_game;

  if not found or not private.game_counts(p_league, p_game) then
    raise exception 'That game isn''t part of this league''s picks.';
  end if;
  if clock_timestamp() >= g.kickoff then
    raise exception 'That game has already kicked off.';
  end if;
  if clock_timestamp() < g.freeze_at then
    raise exception 'Picks for that game aren''t open yet.';
  end if;
  if g.status <> 'scheduled' then
    raise exception 'That game isn''t open for picks.';
  end if;
end;
$$;

create function private.guard_pick() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    perform private.check_game_open(old.league_id, old.game_id);
    return old;
  end if;
  if tg_op = 'UPDATE' and (new.league_id, new.user_id, new.game_id)
      is distinct from (old.league_id, old.user_id, old.game_id) then
    raise exception 'Only the choice can change on a saved pick.';
  end if;

  perform private.check_game_open(new.league_id, new.game_id);
  if exists (
    select 1 from public.games where id = new.game_id
      and case when new.choice in ('a', 'h') then home_spread else total end is null
  ) then
    raise exception 'That game doesn''t have a line yet.';
  end if;

  -- Ignore any time the browser sends
  new.saved_at := clock_timestamp();
  if tg_op = 'UPDATE' and new.choice = old.choice then
    new.saved_at := old.saved_at;
  end if;
  return new;
end;
$$;
create trigger guard_pick before insert or update or delete on public.picks
  for each row execute function private.guard_pick();

create function private.guard_tiebreak() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- The game being left must not have started, and neither must the new one
  if tg_op in ('UPDATE', 'DELETE') then
    perform private.check_game_open(old.league_id, old.game_id);
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if tg_op = 'UPDATE' and (new.league_id, new.user_id, new.week_id)
      is distinct from (old.league_id, old.user_id, old.week_id) then
    raise exception 'Only the game and guess can change on a tiebreaker.';
  end if;
  perform private.check_game_open(new.league_id, new.game_id);

  -- Changing the game or the guess resets the time. Saving the same thing doesn't.
  new.saved_at := clock_timestamp();
  if tg_op = 'UPDATE' and (new.game_id, new.guess) = (old.game_id, old.guess) then
    new.saved_at := old.saved_at;
  end if;
  return new;
end;
$$;
create trigger guard_tiebreak before insert or update or delete on public.tiebreaks
  for each row execute function private.guard_tiebreak();


-- ---------- Rule 4: every pick change is logged ----------

create function private.log_pick() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  if tg_op = 'UPDATE' and new is not distinct from old then
    return null;
  end if;
  if tg_op = 'DELETE' then r := old; else r := new; end if;

  if tg_table_name = 'picks' then
    insert into public.pick_log (league_id, user_id, changed_by, kind, action, game_id, choice)
    values (r.league_id, r.user_id, auth.uid(), 'pick', lower(tg_op), r.game_id, r.choice);
  else
    insert into public.pick_log (league_id, user_id, changed_by, kind, action, game_id, guess)
    values (r.league_id, r.user_id, auth.uid(), 'tiebreak', lower(tg_op), r.game_id, r.guess);
  end if;
  return null;
end;
$$;
create trigger log_pick after insert or update or delete on public.picks
  for each row execute function private.log_pick();
create trigger log_tiebreak after insert or update or delete on public.tiebreaks
  for each row execute function private.log_pick();


-- ---------- Rule 3: each line freezes 48 hours before its kickoff ----------

-- correct_line passes its reason to this trigger through the 'pickem.reason'
-- setting. The API has no way to set it any other way.
create function private.guard_game() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := nullif(current_setting('pickem.reason', true), '');
  v_frozen boolean;
  v_name text;
  v_line_changed boolean;
begin
  if tg_op = 'INSERT' then
    new.freeze_at := coalesce(new.freeze_at, private.freeze_for(new.kickoff));
    if clock_timestamp() >= new.freeze_at then
      perform private.write_admin_log(null, 'game added after the freeze',
        format('%s at %s: spread %s, total %s', new.away, new.home, new.home_spread, new.total), v_reason);
    end if;
    return new;
  end if;

  v_frozen := clock_timestamp() >= old.freeze_at;
  v_name := old.away || ' at ' || old.home;

  if tg_op = 'DELETE' then
    if v_frozen then
      raise exception 'A game can''t be deleted after it freezes.';
    end if;
    return old;
  end if;

  if v_frozen and (new.week_id, new.away, new.home) is distinct from (old.week_id, old.away, old.home) then
    raise exception 'A game''s teams and week can''t change after the freeze.';
  end if;

  if v_frozen and new.freeze_at is distinct from old.freeze_at then
    raise exception 'This game is already frozen.';
  end if;

  v_line_changed := (new.home_spread, new.total, new.sportsbook)
    is distinct from (old.home_spread, old.total, old.sportsbook);
  if v_line_changed and v_frozen and v_reason is null then
    -- If there was no line at the freeze, the first one to arrive counts, so the
    -- game can still be picked. Everyone can see that it came late.
    if old.home_spread is not null or old.total is not null then
      raise exception 'Lines are frozen. Use correct_line, which needs a reason.';
    end if;
    perform private.write_admin_log(null, 'line added after the freeze',
      format('%s: spread %s, total %s', v_name, new.home_spread, new.total), null);
  end if;
  if v_line_changed and v_reason is not null then
    perform private.write_admin_log(null, 'line corrected',
      format('%s: spread %s to %s, total %s to %s', v_name,
        old.home_spread, new.home_spread, old.total, new.total), v_reason);
  end if;

  -- Moving a started game's kickoff would reopen picks that everyone can see
  if new.kickoff <> old.kickoff then
    if clock_timestamp() >= old.kickoff then
      raise exception 'Kickoff can''t change after the game has started.';
    end if;
    if not v_frozen and new.freeze_at = old.freeze_at then
      new.freeze_at := private.freeze_for(new.kickoff);
    end if;
    if v_frozen then
      perform private.write_admin_log(null, 'kickoff changed',
        format('%s: %s to %s Eastern', v_name,
          to_char(old.kickoff at time zone 'America/New_York', 'Mon DD HH12:MI AM'),
          to_char(new.kickoff at time zone 'America/New_York', 'Mon DD HH12:MI AM')), v_reason);
    end if;
  end if;

  -- The first final score is normal. Changing it afterward needs a reason.
  if old.status = 'final' and (new.away_score, new.home_score, new.status)
      is distinct from (old.away_score, old.home_score, old.status) then
    if v_reason is null then
      raise exception 'A final score can only be corrected with a reason.';
    end if;
    perform private.write_admin_log(null, 'score corrected',
      format('%s: %s-%s to %s-%s', v_name,
        old.away_score, old.home_score, new.away_score, new.home_score), v_reason);
  end if;
  return new;
end;
$$;
create trigger guard_game before insert or update or delete on public.games
  for each row execute function private.guard_game();

-- A week opens when its first game does
create function private.open_week() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.weeks w set freeze_at = f.first
  from (select min(freeze_at) as first from public.games
    where week_id = new.week_id and status <> 'postponed') f
  where w.id = new.week_id and w.freeze_at <> f.first;
  return null;
end;
$$;
create trigger open_week after insert or update on public.games
  for each row execute function private.open_week();


-- ---------- Rule 5: what the commissioner can do ----------
-- Each action needs a reason and lands in admin_log.
-- They also work from the SQL Editor, where they are logged with no actor.

create function public.correct_line(p_game bigint, p_home_spread numeric, p_total numeric, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if session_user <> 'postgres' and not exists (
    select 1 from public.members
    where user_id = auth.uid() and role = 'commissioner' and removed_at is null
  ) then
    raise exception 'Only the commissioner can correct a line.';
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

create function public.remove_player(p_league uuid, p_user uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if session_user <> 'postgres' and not private.is_commissioner(p_league) then
    raise exception 'Only the commissioner can remove a player.';
  end if;
  if coalesce(trim(p_reason), '') = '' then
    raise exception 'Removing a player needs a reason.';
  end if;
  perform set_config('pickem.reason', trim(p_reason), true);
  update public.members set removed_at = now()
  where league_id = p_league and user_id = p_user and removed_at is null;
  if not found then
    raise exception 'That player isn''t in the league.';
  end if;
  perform set_config('pickem.reason', '', true);
end;
$$;

-- Joining, being removed and role changes are all public
create function private.log_member() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := nullif(current_setting('pickem.reason', true), '');
begin
  if tg_op = 'INSERT' then
    perform private.write_admin_log(new.league_id, 'player joined',
      new.display_name || ' as ' || new.role, v_reason);
    return null;
  end if;
  if new.role <> old.role then
    perform private.write_admin_log(new.league_id, 'role changed',
      format('%s: %s to %s', new.display_name, old.role, new.role), v_reason);
  end if;
  if new.display_name <> old.display_name then
    perform private.write_admin_log(new.league_id, 'name changed',
      old.display_name || ' to ' || new.display_name, v_reason);
  end if;
  if new.removed_at is distinct from old.removed_at then
    perform private.write_admin_log(new.league_id,
      case when new.removed_at is null then 'player restored' else 'player removed' end,
      new.display_name, v_reason);
  end if;
  return null;
end;
$$;
create trigger log_member after insert or update on public.members
  for each row execute function private.log_member();

-- A password reset lets the owner into an account, so every one is logged
create function private.log_password_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.admin_log (league_id, actor, action, details)
  select league_id, auth.uid(), 'password changed', display_name
  from public.members where user_id = new.id;
  return null;
end;
$$;
create trigger log_password_change after update of encrypted_password on auth.users
  for each row when (old.encrypted_password is distinct from new.encrypted_password)
  execute function private.log_password_change();


-- ---------- What the page reads ----------

-- The games that count in each league. The page also uses server_time, so a
-- phone with the wrong clock still shows the right games as closed.
create view public.league_games with (security_invoker = true) as
  select l.id as league_id, g.*, now() as server_time
  from public.games g
  cross join public.leagues l
  where private.game_counts(l.id, g.id);

-- How many picks each player has in. This is all others can see before kickoff.
create function public.pick_counts(p_league uuid, p_week bigint)
returns table (user_id uuid, display_name text, picked bigint)
language sql stable security definer set search_path = '' as $$
  select m.user_id, m.display_name, count(g.id)
  from public.members m
  left join public.picks p on p.league_id = m.league_id and p.user_id = m.user_id
  left join public.games g on g.id = p.game_id and g.week_id = p_week
  where m.league_id = p_league and m.removed_at is null and private.is_member(p_league)
  group by m.user_id, m.display_name
  order by lower(m.display_name);
$$;


-- ---------- Who can do what ----------
-- Start from nothing, then allow only what's needed. This covers the secret
-- key (service_role) too, so even that can't read picks through the API.

revoke all on all tables in schema public from public, anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;
revoke all on all functions in schema private from public, anon, authenticated, service_role;

grant usage on schema public to authenticated, service_role;
grant select on public.leagues, public.members, public.weeks, public.games, public.league_games,
  public.picks, public.tiebreaks, public.season_start, public.pick_log, public.admin_log
  to authenticated;
grant insert, update, delete on public.picks, public.tiebreaks to authenticated;
grant execute on function public.pick_counts, public.correct_line, public.remove_player
  to authenticated;

-- The security rules below run as the player, so they need these helpers
grant usage on schema private to authenticated;
grant execute on function private.is_member, private.has_kicked_off, private.game_counts
  to authenticated;

-- The sign-up function adds new players, and nothing else
grant select on public.leagues to service_role;
grant select, insert on public.members to service_role;

alter table public.leagues enable row level security;
alter table public.members enable row level security;
alter table public.weeks enable row level security;
alter table public.games enable row level security;
alter table public.picks enable row level security;
alter table public.tiebreaks enable row level security;
alter table public.season_start enable row level security;
alter table public.pick_log enable row level security;
alter table public.admin_log enable row level security;

create policy "Members read their league" on public.leagues for select to authenticated
  using (private.is_member(id));
create policy "Members read the member list" on public.members for select to authenticated
  using (private.is_member(league_id));
create policy "Players read weeks" on public.weeks for select to authenticated using (true);
create policy "Players read games" on public.games for select to authenticated using (true);
create policy "Members read starting records" on public.season_start for select to authenticated
  using (private.is_member(league_id));
create policy "Members read the admin log" on public.admin_log for select to authenticated
  using (league_id is null or private.is_member(league_id));

-- Rule 1: your own picks any time, everyone else's only after kickoff
create policy "Read picks" on public.picks for select to authenticated
  using (private.is_member(league_id)
    and (user_id = (select auth.uid()) or private.has_kicked_off(game_id)));
create policy "Read tiebreakers" on public.tiebreaks for select to authenticated
  using (private.is_member(league_id)
    and (user_id = (select auth.uid()) or private.has_kicked_off(game_id)));
create policy "Read the pick log" on public.pick_log for select to authenticated
  using (private.is_member(league_id)
    and (user_id = (select auth.uid()) or private.has_kicked_off(game_id)));

-- You can only write your own. The triggers above check the time.
create policy "Add own picks" on public.picks for insert to authenticated
  with check (user_id = (select auth.uid()) and private.is_member(league_id));
create policy "Change own picks" on public.picks for update to authenticated
  using (user_id = (select auth.uid()) and private.is_member(league_id))
  with check (user_id = (select auth.uid()) and private.is_member(league_id));
create policy "Remove own picks" on public.picks for delete to authenticated
  using (user_id = (select auth.uid()) and private.is_member(league_id));
create policy "Add own tiebreaker" on public.tiebreaks for insert to authenticated
  with check (user_id = (select auth.uid()) and private.is_member(league_id));
create policy "Change own tiebreaker" on public.tiebreaks for update to authenticated
  using (user_id = (select auth.uid()) and private.is_member(league_id))
  with check (user_id = (select auth.uid()) and private.is_member(league_id));
create policy "Remove own tiebreaker" on public.tiebreaks for delete to authenticated
  using (user_id = (select auth.uid()) and private.is_member(league_id));


-- ---------- The league ----------

insert into public.leagues (name) values ('NFL pick''em league');

commit;
