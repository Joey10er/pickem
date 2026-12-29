-- Run this once in the SQL Editor, after schema.sql and after the sync function
-- is deployed (see SETUP.md). Running it a second time fails and changes nothing.
--
-- It adds: grading and standings, automatic lines and scores, and score corrections.
-- The last part clears the practice weeks, so the first automatic pull starts clean.

begin;

-- ---------- Settings for automatic pulls ----------

-- One row per season. Add next season's row each summer.
create table public.seasons (
  season int primary key,
  first_wednesday date not null,          -- the Wednesday of week 1
  last_week int not null default 18,      -- raise this to play through the playoffs
  -- When lines freeze, counted from the start of Wednesday, US Eastern: Thursday at 2:05 AM.
  -- A game before that moves its week's freeze earlier (private.freeze_for).
  freeze_after interval not null default '26 hours 5 minutes',
  sportsbooks text[] not null default '{draftkings,fanduel}' -- first choice first
);
insert into public.seasons (season, first_wednesday) values (2026, '2026-09-09');

-- When each kind of pull last ran, so the page can say how fresh things are
create table public.sync_status (
  task text primary key check (task in ('lines', 'scores', 'schedule')),
  last_attempt timestamptz,
  last_success timestamptz,
  last_error text
);
insert into public.sync_status (task) values ('lines'), ('scores'), ('schedule');

create function private.team_code(p_name text) returns text
language sql immutable set search_path = '' as $$
  select coalesce('{
    "Arizona Cardinals": "ARI", "Atlanta Falcons": "ATL", "Baltimore Ravens": "BAL",
    "Buffalo Bills": "BUF", "Carolina Panthers": "CAR", "Chicago Bears": "CHI",
    "Cincinnati Bengals": "CIN", "Cleveland Browns": "CLE", "Dallas Cowboys": "DAL",
    "Denver Broncos": "DEN", "Detroit Lions": "DET", "Green Bay Packers": "GB",
    "Houston Texans": "HOU", "Indianapolis Colts": "IND", "Jacksonville Jaguars": "JAX",
    "Kansas City Chiefs": "KC", "Las Vegas Raiders": "LV", "Los Angeles Chargers": "LAC",
    "Los Angeles Rams": "LAR", "Miami Dolphins": "MIA", "Minnesota Vikings": "MIN",
    "New England Patriots": "NE", "New Orleans Saints": "NO", "New York Giants": "NYG",
    "New York Jets": "NYJ", "Philadelphia Eagles": "PHI", "Pittsburgh Steelers": "PIT",
    "San Francisco 49ers": "SF", "Seattle Seahawks": "SEA", "Tampa Bay Buccaneers": "TB",
    "Tennessee Titans": "TEN", "Washington Commanders": "WAS"
  }'::jsonb ->> p_name, p_name);
$$;

-- When a week should freeze: the usual time (freeze_after), or earlier if a game
-- comes first, such as a Wednesday game on Thanksgiving or Christmas week. That is
-- the last 2:05 AM Eastern that leaves at least 6 hours to pick before the kickoff.
create function private.freeze_for(p_week bigint) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select least(
    s.first_wednesday + (w.number - 1) * 7 + s.freeze_after,
    (select (min(g.kickoff) at time zone 'America/New_York' - interval '8 hours 5 minutes')::date + interval '2 hours 5 minutes'
      from public.games g
      where g.week_id = w.id and g.status = 'scheduled' and g.kickoff > clock_timestamp())
  ) at time zone 'America/New_York'
  from public.weeks w join public.seasons s on s.season = w.season
  where w.id = p_week;
$$;

-- The next week to freeze. A week runs from Wednesday to Tuesday, US Eastern.
-- Until a week's games are loaded, this assumes the usual freeze time.
create function private.next_week(p_now timestamptz)
returns table (season int, number int, wednesday date, freeze_at timestamptz, sportsbooks text[])
language sql stable security definer set search_path = '' as $$
  select s.season, n.number, n.wednesday, n.freeze_at, s.sportsbooks
  from public.seasons s
  cross join lateral (
    select i as number, s.first_wednesday + (i - 1) * 7 as wednesday,
      coalesce(w.freeze_at,
        (s.first_wednesday + (i - 1) * 7 + s.freeze_after) at time zone 'America/New_York') as freeze_at
    from generate_series(1, s.last_week) i
    left join public.weeks w on w.season = s.season and w.number = i
  ) n
  where n.freeze_at > p_now
    and (p_now at time zone 'America/New_York')::date >= s.first_wednesday - 7
  order by s.season, n.number limit 1;
$$;

-- Decides what to pull right now, or nothing. The free plan has 500 credits a
-- month. Lines and scores cost 2 each, and the schedule is free.
create function private.sync_due(p_now timestamptz) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  w record;
  s record;
begin
  -- Lines: two days before the freeze, 12 hours before, 6 hours before, then
  -- 5 minutes before. If one fails, try again in 5 minutes (or 1 near the freeze).
  select * into w from private.next_week(p_now);
  if found then
    select * into s from public.sync_status where task = 'lines';
    if exists (
      select 1 from unnest(array['48 hours', '12 hours', '6 hours', '5 minutes']::interval[]) as early
      where p_now >= w.freeze_at - early
        and coalesce(s.last_success, '-infinity') < w.freeze_at - early
    ) and coalesce(s.last_attempt, '-infinity') <= p_now
        - (case when p_now > w.freeze_at - interval '10 minutes' then interval '50 seconds' else interval '5 minutes' end)
    then
      return 'lines';
    end if;
  end if;

  -- Scores: from 3 hours after a kickoff, every 20 minutes at first, then every 3 hours.
  -- The API only goes back 3 days. After that, enter the score by hand.
  select * into s from public.sync_status where task = 'scores';
  if exists (
    select 1 from public.games g
    where g.status = 'scheduled'
      and g.kickoff between p_now - interval '3 days' and p_now - interval '3 hours'
      and coalesce(s.last_attempt, '-infinity') <= p_now
        - case when g.kickoff > p_now - interval '6 hours' then interval '20 minutes' else interval '3 hours' end
  ) then
    return 'scores';
  end if;

  -- Schedule: hourly, in case a kickoff moves after the freeze
  select * into s from public.sync_status where task = 'schedule';
  if coalesce(s.last_attempt, '-infinity') <= p_now - interval '1 hour' and exists (
    select 1 from public.games g join public.weeks wk on wk.id = g.week_id
    where g.status = 'scheduled' and g.kickoff > p_now and wk.freeze_at <= p_now
  ) then
    return 'schedule';
  end if;
  return null;
end;
$$;


-- ---------- Saving what was pulled ----------
-- Only the sync function can call these three. It asks what's due, fetches it,
-- and hands back the raw reply. If nothing is due it does nothing, so a stranger
-- calling the function can't use up the credits.

create function public.sync_claim() returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_task text;
begin
  perform pg_advisory_xact_lock(hashtext('pickem sync')); -- one at a time
  v_task := private.sync_due(clock_timestamp());
  update public.sync_status set last_attempt = clock_timestamp() where task = v_task;
  return v_task;
end;
$$;

create function public.sync_fail(p_task text, p_error text) returns void
language sql security definer set search_path = '' as $$
  update public.sync_status set last_error = left(p_error, 300) where task = p_task;
$$;

-- Kickoffs are rounded down to 5 minutes, because the API sometimes lists the
-- moment the ball is kicked, which is a little after the scheduled time.
create function private.kickoff_of(p_event jsonb) returns timestamptz
language sql immutable set search_path = '' as $$
  select date_bin('5 minutes', (p_event ->> 'commence_time')::timestamptz, '2000-01-01 00:00Z');
$$;

-- Moves games whose kickoff changed. A game that left its week is postponed.
create function private.save_schedule(p_events jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  for r in
    select g.id, private.kickoff_of(e) as kickoff,
      -- The week ends when the next one's Wednesday starts
      private.kickoff_of(e) < (s.first_wednesday + w.number * 7)::timestamp
        at time zone 'America/New_York' as same_week
    from jsonb_array_elements(p_events) e
    join public.games g on g.odds_api_id = e ->> 'id'
    join public.weeks w on w.id = g.week_id
    join public.seasons s on s.season = w.season
    where g.status in ('scheduled', 'postponed') and g.kickoff > clock_timestamp()
  loop
    if r.same_week then
      update public.games set kickoff = r.kickoff, status = 'scheduled'
      where id = r.id and (kickoff, status) is distinct from (r.kickoff, 'scheduled');
    else
      update public.games set status = 'postponed' where id = r.id and status <> 'postponed';
    end if;
  end loop;
end;
$$;

create function private.save_lines(p_events jsonb, p_odds jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  w record;
  e jsonb;
  book jsonb;
  v_week bigint;
  v_kickoff timestamptz;
  v_spread numeric;
  v_total numeric;
  v_saved int := 0;
begin
  select * into w from private.next_week(clock_timestamp());
  if not found then
    return;
  end if;
  insert into public.weeks (season, number, freeze_at) values (w.season, w.number, w.freeze_at)
  on conflict (season, number) do nothing;
  select id into v_week from public.weeks
  where season = w.season and number = w.number and freeze_at > clock_timestamp();
  if not found then
    return; -- this week was already frozen by hand
  end if;

  perform private.save_schedule(p_events);
  for e in select * from jsonb_array_elements(p_events) loop
    v_kickoff := private.kickoff_of(e);
    continue when (v_kickoff at time zone 'America/New_York')::date not between w.wednesday and w.wednesday + 6
      or exists (select 1 from public.games where odds_api_id = e ->> 'id');
    insert into public.games (week_id, away, home, kickoff, odds_api_id)
    values (v_week, private.team_code(e ->> 'away_team'), private.team_code(e ->> 'home_team'), v_kickoff, e ->> 'id')
    on conflict (week_id, away, home) do update
      set kickoff = excluded.kickoff, odds_api_id = excluded.odds_api_id;
  end loop;

  for e in select * from jsonb_array_elements(p_odds) loop
    -- The first sportsbook on the list that has both numbers
    for book in
      select b from jsonb_array_elements(e -> 'bookmakers') b
      where b ->> 'key' = any (w.sportsbooks) order by array_position(w.sportsbooks, b ->> 'key')
    loop
      select (o ->> 'point')::numeric into v_spread
      from jsonb_array_elements(book -> 'markets') m, jsonb_array_elements(m -> 'outcomes') o
      where m ->> 'key' = 'spreads' and o ->> 'name' = e ->> 'home_team';
      select (o ->> 'point')::numeric into v_total
      from jsonb_array_elements(book -> 'markets') m, jsonb_array_elements(m -> 'outcomes') o
      where m ->> 'key' = 'totals' and o ->> 'name' = 'Over';
      if v_spread is not null and v_total is not null then
        update public.games set home_spread = v_spread, total = v_total, sportsbook = book ->> 'title'
        where odds_api_id = e ->> 'id' and week_id = v_week;
        if found then
          v_saved := v_saved + 1;
        end if;
        exit;
      end if;
    end loop;
  end loop;
  if v_saved = 0 then
    raise exception 'The reply had no lines for this week.';
  end if;

  -- This comes last, because it can freeze the week right away
  update public.weeks set freeze_at = greatest(private.freeze_for(v_week), clock_timestamp())
  where id = v_week and freeze_at <> private.freeze_for(v_week);
end;
$$;

create function private.save_scores(p_scores jsonb) returns void
language sql security definer set search_path = '' as $$
  update public.games g set away_score = s.away, home_score = s.home, status = 'final'
  from (
    select e ->> 'id' as id,
      max((x ->> 'score')::int) filter (where x ->> 'name' = e ->> 'away_team') as away,
      max((x ->> 'score')::int) filter (where x ->> 'name' = e ->> 'home_team') as home
    from jsonb_array_elements(p_scores) e, jsonb_array_elements(e -> 'scores') x
    where (e ->> 'completed')::boolean and jsonb_typeof(e -> 'scores') = 'array'
    group by 1
  ) s
  where g.odds_api_id = s.id and g.status = 'scheduled' and g.kickoff <= now()
    and s.away is not null and s.home is not null;
$$;

create function public.sync_save(p_task text, p_reply jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_task = 'lines' then
    perform private.save_lines(p_reply -> 'events', p_reply -> 'odds');
  elsif p_task = 'schedule' then
    perform private.save_schedule(p_reply -> 'events');
  elsif p_task = 'scores' then
    perform private.save_scores(p_reply -> 'scores');
  end if;
  update public.sync_status set last_success = clock_timestamp(), last_error = null where task = p_task;
end;
$$;


-- ---------- Final scores ----------

create function private.guard_score() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := nullif(current_setting('pickem.reason', true), '');
  v_name text := old.away || ' at ' || old.home;
begin
  if new.status = 'final' and
      (new.away_score is null or new.home_score is null or new.kickoff > clock_timestamp()) then
    raise exception 'A game needs to have started, and to have both scores, before it''s final.';
  end if;
  if new.status = 'final' and old.status <> 'final' and v_reason is not null then
    perform private.write_admin_log(null, 'score entered by hand',
      format('%s: %s-%s', v_name, new.away_score, new.home_score), v_reason);
  end if;
  if (new.status = 'postponed') <> (old.status = 'postponed') then
    perform private.write_admin_log(null,
      case when new.status = 'postponed' then 'game postponed' else 'game back on' end, v_name, v_reason);
  end if;
  return new;
end;
$$;
create trigger guard_score before update on public.games
  for each row execute function private.guard_score();

-- Enters or corrects a final score by hand
create function public.correct_score(p_game bigint, p_away_score int, p_home_score int, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if session_user <> 'postgres' and not exists (
    select 1 from public.members
    where user_id = auth.uid() and role = 'commissioner' and removed_at is null
  ) then
    raise exception 'Only the commissioner can enter a score.';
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


-- ---------- Grading and standings ----------
-- Everything here is worked out from picks and final scores each time it's asked
-- for. No totals are stored.

-- w, l or p (push) for one pick
create function private.grade(p_choice text, p_away int, p_home int, p_spread numeric, p_total numeric)
returns text language sql immutable set search_path = '' as $$
  select case sign(case p_choice
      when 'h' then p_home + p_spread - p_away
      when 'a' then p_away - p_home - p_spread
      when 'o' then p_away + p_home - p_total
      when 'u' then p_total - p_away - p_home
    end) when 1 then 'w' when -1 then 'l' when 0 then 'p' end;
$$;

-- How each of the four options came out in every final game. The page uses this
-- to mark picks, so it never grades anything itself.
create view public.option_results with (security_invoker = true) as
  select g.week_id, g.id as game_id, c.choice,
    private.grade(c.choice, g.away_score, g.home_score, g.home_spread, g.total) as outcome
  from public.games g cross join (values ('a'), ('h'), ('o'), ('u')) c (choice)
  where g.status = 'final';

-- One row per player per final game. No pick is a loss.
-- kind: f favorite, d underdog, o over, u under. An even spread is neither f nor d.
create view private.results as
  select m.league_id, w.season, g.week_id, g.id as game_id, m.user_id,
    case
      when p.choice in ('o', 'u') then p.choice
      when p.choice is null or g.home_spread = 0 then null
      when (g.home_spread < 0) = (p.choice = 'h') then 'f' else 'd'
    end as kind,
    case when p.choice is null then 'l'
      else private.grade(p.choice, g.away_score, g.home_score, g.home_spread, g.total) end as outcome
  from public.games g
  join public.weeks w on w.id = g.week_id
  cross join public.members m
  left join public.picks p
    on p.league_id = m.league_id and p.user_id = m.user_id and p.game_id = g.id
  where g.status = 'final' and m.removed_at is null and private.game_counts(m.league_id, g.id);

-- One week's table. "won" is set for exactly one player, once every game is final:
-- most wins, closest tiebreaker, earliest saved tiebreaker, then earliest last pick.
create function private.week_rows(p_league uuid, p_week bigint)
returns table (user_id uuid, wins bigint, losses bigint, pushes bigint, miss numeric, place bigint, won boolean)
language sql stable security definer set search_path = '' as $$
  with counted as (
    select status from public.games g
    where g.week_id = p_week and private.game_counts(p_league, g.id)
  ), done as (
    select bool_or(status = 'final') and not bool_or(status = 'scheduled') as yes from counted
  ), players as (
    select m.user_id, m.joined_at,
      count(*) filter (where r.outcome = 'w') as wins,
      count(*) filter (where r.outcome = 'l') as losses,
      count(*) filter (where r.outcome = 'p') as pushes
    from public.members m
    left join private.results r
      on r.league_id = m.league_id and r.user_id = m.user_id and r.week_id = p_week
    where m.league_id = p_league and m.removed_at is null
    group by m.user_id, m.joined_at
  ), ranked as (
    select p.*, abs(t.guess - g.away_score - g.home_score)::numeric as miss, t.saved_at as guessed_at,
      (select max(k.saved_at) from public.picks k join public.games kg on kg.id = k.game_id
        where k.league_id = p_league and k.user_id = p.user_id and kg.week_id = p_week) as last_pick
    from players p
    left join public.tiebreaks t
      on t.league_id = p_league and t.user_id = p.user_id and t.week_id = p_week
    left join public.games g on g.id = t.game_id and g.status = 'final'
  )
  select r.user_id, r.wins, r.losses, r.pushes, r.miss,
    rank() over (order by r.wins desc, r.miss nulls last),
    coalesce(done.yes, false) and 1 = row_number() over (
      order by r.wins desc, r.miss nulls last, r.guessed_at nulls last, r.last_pick nulls last,
        r.joined_at, r.user_id)
  from ranked r cross join done;
$$;

create function public.week_table(p_league uuid, p_week bigint)
returns table (user_id uuid, display_name text, wins bigint, losses bigint, pushes bigint,
  miss numeric, place bigint, won boolean)
language sql stable security definer set search_path = '' as $$
  select r.user_id, m.display_name, r.wins, r.losses, r.pushes, r.miss, r.place, r.won
  from private.week_rows(p_league, p_week) r
  join public.members m on m.league_id = p_league and m.user_id = r.user_id
  where private.is_member(p_league)
  order by r.won desc, r.place, lower(m.display_name);
$$;

-- The season table, including records from before the site (season_start).
-- splits looks like {"f": [wins, losses, pushes], "d": ..., "o": ..., "u": ...}
create function public.season_table(p_league uuid, p_season int)
returns table (user_id uuid, display_name text, wins bigint, losses bigint, pushes bigint,
  weeks_won bigint, splits jsonb, place bigint)
language sql stable security definer set search_path = '' as $$
  with r as materialized (
    select * from private.results where league_id = p_league and season = p_season
  ), won as (
    select x.user_id, count(*) as weeks
    from public.weeks w cross join lateral private.week_rows(p_league, w.id) x
    where w.season = p_season and w.number > 0 and x.won
    group by x.user_id
  ), totals as (
    select m.user_id, m.display_name,
      coalesce(s.wins, 0) + (select count(*) from r where r.user_id = m.user_id and outcome = 'w') as wins,
      coalesce(s.losses, 0) + (select count(*) from r where r.user_id = m.user_id and outcome = 'l') as losses,
      coalesce(s.pushes, 0) + (select count(*) from r where r.user_id = m.user_id and outcome = 'p') as pushes,
      coalesce(s.weeks_won, 0) + coalesce(won.weeks, 0) as weeks_won,
      (select jsonb_object_agg(k, jsonb_build_array(
          coalesce((s.splits -> k ->> 0)::int, 0) + (select count(*) from r where r.user_id = m.user_id and kind = k and outcome = 'w'),
          coalesce((s.splits -> k ->> 1)::int, 0) + (select count(*) from r where r.user_id = m.user_id and kind = k and outcome = 'l'),
          coalesce((s.splits -> k ->> 2)::int, 0) + (select count(*) from r where r.user_id = m.user_id and kind = k and outcome = 'p')))
        from unnest(array['f', 'd', 'o', 'u']) k) as splits
    from public.members m
    left join public.season_start s
      on s.league_id = m.league_id and s.user_id = m.user_id and s.season = p_season
    left join won on won.user_id = m.user_id
    where m.league_id = p_league and m.removed_at is null and private.is_member(p_league)
  )
  select t.*, rank() over (order by t.wins desc) from totals t
  order by t.wins desc, lower(t.display_name);
$$;

-- How many players took each side, only for games that have kicked off
create function public.pick_totals(p_league uuid, p_week bigint)
returns table (game_id bigint, choice text, picked bigint)
language sql stable security definer set search_path = '' as $$
  select g.id, p.choice, count(*)
  from public.games g join public.picks p on p.game_id = g.id
  where g.week_id = p_week and p.league_id = p_league
    and private.has_kicked_off(g.id) and private.is_member(p_league)
  group by g.id, p.choice;
$$;


-- ---------- Who can do what ----------

revoke all on public.seasons, public.sync_status, public.option_results, private.results
  from public, anon, authenticated, service_role;
alter table public.seasons enable row level security;
alter table public.sync_status enable row level security;
grant select on public.seasons, public.sync_status, public.option_results to authenticated;
create policy "Players read seasons" on public.seasons for select to authenticated using (true);
create policy "Players read sync status" on public.sync_status for select to authenticated using (true);

revoke all on function public.sync_claim, public.sync_fail, public.sync_save, public.correct_score,
  public.week_table, public.season_table, public.pick_totals,
  private.team_code, private.freeze_for, private.next_week, private.sync_due, private.kickoff_of, private.save_schedule,
  private.save_lines, private.save_scores, private.guard_score, private.grade, private.week_rows
  from public, anon, authenticated, service_role;
grant execute on function public.sync_claim, public.sync_fail, public.sync_save to service_role;
grant execute on function public.correct_score, public.week_table, public.season_table, public.pick_totals,
  private.grade to authenticated;


-- ---------- Clear the practice weeks ----------
-- Removes the pretend week, and week 17 as entered by hand, with their picks.

alter table public.picks disable trigger user;
alter table public.tiebreaks disable trigger user;
alter table public.games disable trigger user;
delete from public.pick_log where game_id in (select id from public.games where week_id in
  (select id from public.weeks where number = 0 or (season = 2026 and number = 17)));
delete from public.picks where game_id in (select id from public.games where week_id in
  (select id from public.weeks where number = 0 or (season = 2026 and number = 17)));
delete from public.tiebreaks where week_id in (select id from public.weeks where number = 0 or (season = 2026 and number = 17));
delete from public.games where week_id in (select id from public.weeks where number = 0 or (season = 2026 and number = 17));
delete from public.weeks where number = 0 or (season = 2026 and number = 17);
alter table public.picks enable trigger user;
alter table public.tiebreaks enable trigger user;
alter table public.games enable trigger user;


-- ---------- Schedule ----------
-- Every minute the database checks whether a pull is due. It only calls the
-- function when one is. If you copy this project, change the address below.

create extension if not exists pg_cron;
create extension if not exists pg_net;

create function private.run_sync() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if private.sync_due(clock_timestamp()) is not null then
    perform net.http_post(
      url := 'https://kmxlhcthcxdtoazjjmfv.supabase.co/functions/v1/sync',
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
    );
  end if;
end;
$$;
revoke all on function private.run_sync from public, anon, authenticated, service_role;

select cron.schedule('pickem-sync', '* * * * *', 'select private.run_sync()');
select cron.schedule('pickem-cron-cleanup', '0 9 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '3 days'$$);

commit;
