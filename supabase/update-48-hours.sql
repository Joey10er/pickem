-- Run this once if you set up the site before December 30, 2026. Newer setups already
-- have it. It works whether or not you ran either earlier update.
--   1. Each game's line freezes, and its picks open, 48 hours before that game's kickoff.
--      It used to be one time for the whole week.
--   2. Every game counts, whatever day it's on. Thursdays used to be skipped.
-- A game that's already frozen stays frozen, and picks already made are kept.

begin;

do $$
begin
  if exists (
    select 1 from public.leagues l cross join public.games g
    where l.settings -> 'skip_weekdays' @> '4' and g.kickoff <= clock_timestamp()
      and extract(isodow from g.kickoff at time zone 'America/New_York') = 4
  ) then
    raise exception 'A Thursday game has already started, so counting it now would give everyone a loss. Nothing was changed.';
  end if;
end;
$$;

-- Give every game its own freeze time
alter table public.games add column freeze_at timestamptz;
alter table public.games disable trigger user;
update public.games g set freeze_at = case when w.freeze_at <= clock_timestamp() then w.freeze_at
  else greatest(g.kickoff - interval '48 hours', clock_timestamp()) end
from public.weeks w where w.id = g.week_id;
alter table public.games enable trigger user;
alter table public.games alter column freeze_at set not null;

drop trigger guard_week on public.weeks;
drop function private.guard_week();
drop function if exists private.freeze_for(bigint);
drop function private.next_week(timestamptz);
alter table public.seasons drop column if exists freeze_time, drop column if exists freeze_after;

create or replace function private.freeze_for(p_kickoff timestamptz) returns timestamptz
language sql volatile set search_path = '' as $$
  select greatest(p_kickoff - interval '48 hours', clock_timestamp());
$$;

create or replace function private.game_counts(p_league uuid, p_game bigint) returns boolean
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

create or replace function private.check_game_open(p_league uuid, p_game bigint) returns void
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

create or replace function private.guard_game() returns trigger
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

create or replace function private.open_week() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.weeks w set freeze_at = f.first
  from (select min(freeze_at) as first from public.games
    where week_id = new.week_id and status <> 'postponed') f
  where w.id = new.week_id and w.freeze_at <> f.first;
  return null;
end;
$$;

create or replace function private.sync_due(p_now timestamptz) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  s record;
begin
  -- Lines: once a day, and 5 minutes before each game freezes. A failed pull is
  -- tried again every hour, or every minute in those last 5. A game that froze
  -- without a line is checked every 3 hours.
  select * into s from public.sync_status where task = 'lines';
  if exists (
    select 1 from public.games g
    where g.status = 'scheduled' and g.odds_api_id is not null and g.kickoff > p_now
      and case
        when p_now >= g.freeze_at then g.home_spread is null
          and coalesce(s.last_attempt, '-infinity') <= p_now - interval '3 hours'
        when p_now >= g.freeze_at - interval '5 minutes' then
          coalesce(s.last_success, '-infinity') < g.freeze_at - interval '5 minutes'
          and coalesce(s.last_attempt, '-infinity') <= p_now - interval '50 seconds'
        else coalesce(s.last_success, '-infinity') <= p_now - interval '1 day'
          and coalesce(s.last_attempt, '-infinity') <= p_now - interval '1 hour'
      end
  ) then
    return 'lines';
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

  -- Schedule: hourly during the season, to add new games and catch moved kickoffs
  select * into s from public.sync_status where task = 'schedule';
  if coalesce(s.last_attempt, '-infinity') <= p_now - interval '1 hour' and exists (
    select 1 from public.seasons n
    where (p_now at time zone 'America/New_York')::date
      between n.first_wednesday - 8 and n.first_wednesday + n.last_week * 7
  ) then
    return 'schedule';
  end if;
  return null;
end;
$$;

create or replace function private.save_schedule(p_events jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  v_week bigint;
begin
  for r in
    select g.id, private.kickoff_of(e) as kickoff,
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

  for r in
    select s.season, 1 + (e.day - s.first_wednesday) / 7 as number, e.*
    from (
      select x ->> 'id' as id, private.kickoff_of(x) as kickoff,
        (private.kickoff_of(x) at time zone 'America/New_York')::date as day,
        private.team_code(x ->> 'away_team') as away, private.team_code(x ->> 'home_team') as home
      from jsonb_array_elements(p_events) x
    ) e
    join public.seasons s on e.day >= s.first_wednesday and e.day < s.first_wednesday + s.last_week * 7
    where e.kickoff > clock_timestamp() and e.kickoff < clock_timestamp() + interval '8 days'
      and not exists (select 1 from public.games where odds_api_id = e.id)
    order by e.kickoff
  loop
    insert into public.weeks (season, number, freeze_at)
    values (r.season, r.number, private.freeze_for(r.kickoff)) on conflict (season, number) do nothing;
    select id into v_week from public.weeks where season = r.season and number = r.number;
    insert into public.games as g (week_id, away, home, kickoff, odds_api_id)
    values (v_week, r.away, r.home, r.kickoff, r.id)
    on conflict (week_id, away, home) do update
      set kickoff = excluded.kickoff, odds_api_id = excluded.odds_api_id
      where g.kickoff > clock_timestamp();
  end loop;
end;
$$;

create or replace function private.save_lines(p_events jsonb, p_odds jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  e jsonb;
  book jsonb;
  v_books text[];
  v_spread numeric;
  v_total numeric;
  v_saved int := 0;
begin
  perform private.save_schedule(p_events);
  for e in select * from jsonb_array_elements(p_odds) loop
    select s.sportsbooks into v_books
    from public.games g join public.weeks w on w.id = g.week_id join public.seasons s on s.season = w.season
    where g.odds_api_id = e ->> 'id';
    continue when not found;
    -- The first sportsbook on the list that has both numbers
    for book in
      select b from jsonb_array_elements(e -> 'bookmakers') b
      where b ->> 'key' = any (v_books) order by array_position(v_books, b ->> 'key')
    loop
      select (o ->> 'point')::numeric into v_spread
      from jsonb_array_elements(book -> 'markets') m, jsonb_array_elements(m -> 'outcomes') o
      where m ->> 'key' = 'spreads' and o ->> 'name' = e ->> 'home_team';
      select (o ->> 'point')::numeric into v_total
      from jsonb_array_elements(book -> 'markets') m, jsonb_array_elements(m -> 'outcomes') o
      where m ->> 'key' = 'totals' and o ->> 'name' = 'Over';
      if v_spread is not null and v_total is not null then
        update public.games set home_spread = v_spread, total = v_total, sportsbook = book ->> 'title'
        where odds_api_id = e ->> 'id' and status = 'scheduled' and kickoff > clock_timestamp()
          and (freeze_at > clock_timestamp() or (home_spread is null and total is null));
        if found then
          v_saved := v_saved + 1;
        end if;
        exit;
      end if;
    end loop;
  end loop;
  if v_saved = 0 then
    raise exception 'The reply had no lines for the games that need one.';
  end if;
end;
$$;

create trigger open_week after insert or update on public.games
  for each row execute function private.open_week();
revoke all on function private.freeze_for, private.open_week from public, anon, authenticated, service_role;

update public.weeks w set freeze_at = f.first
from (select week_id, min(freeze_at) as first from public.games where status <> 'postponed' group by week_id) f
where f.week_id = w.id and w.freeze_at <> f.first;

-- The page reads each game's freeze time from here
drop view public.league_games;
create view public.league_games with (security_invoker = true) as
  select l.id as league_id, g.*, now() as server_time
  from public.games g
  cross join public.leagues l
  where private.game_counts(l.id, g.id);
revoke all on public.league_games from public, anon, authenticated, service_role;
grant select on public.league_games to authenticated;

-- Count every day, and put the changes in the public log
alter table public.leagues alter column settings set default
  '{"skip_weekdays": [], "final_tiebreak": "earliest_saved"}';
select private.write_admin_log(id, 'rule changed', 'Games on every day of the week now count, including Thursday', null)
from public.leagues where settings -> 'skip_weekdays' <> '[]';
select private.write_admin_log(id, 'rule changed',
  'Each game''s line now freezes, and its picks open, 48 hours before its own kickoff', null)
from public.leagues;
update public.leagues set settings = settings - 'skip_before_freeze' || '{"skip_weekdays": []}';

commit;

select g.away || ' at ' || g.home as game,
  to_char(g.freeze_at at time zone 'America/New_York', 'Dy Mon DD HH12:MI AM') as picks_open,
  to_char(g.kickoff at time zone 'America/New_York', 'Dy Mon DD HH12:MI AM') as kickoff
from public.league_games g where g.kickoff > now() order by g.kickoff, g.id;
