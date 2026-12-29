-- Run this once if you set up the site before December 30, 2026. Newer setups already
-- have it. It works whether or not you ran the earlier 2 AM update.
--   1. Every game counts, whatever day it's on. Thursdays used to be skipped.
--   2. Lines freeze, and picks open, Thursday at 2:05 AM Eastern, or earlier in a week
--      with an earlier game.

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

alter table public.seasons add column if not exists freeze_after interval not null default '26 hours 5 minutes';
alter table public.seasons drop column if exists freeze_time;

create or replace function private.freeze_for(p_week bigint) returns timestamptz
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

create or replace function private.next_week(p_now timestamptz)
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

create or replace function private.sync_due(p_now timestamptz) returns text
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

create or replace function private.save_schedule(p_events jsonb) returns void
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

create or replace function private.save_lines(p_events jsonb, p_odds jsonb) returns void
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

revoke all on function private.freeze_for from public, anon, authenticated, service_role;

-- Count every day, and put the rule change in the public log
alter table public.leagues alter column settings set default
  '{"skip_weekdays": [], "skip_before_freeze": true, "final_tiebreak": "earliest_saved"}';
select private.write_admin_log(id, 'rule changed', 'Games on every day of the week now count, including Thursday', null)
from public.leagues where settings -> 'skip_weekdays' <> '[]';
update public.leagues set settings = settings || '{"skip_weekdays": []}';

-- Move the freeze for the week that's already loaded
update public.weeks set freeze_at = greatest(private.freeze_for(id), clock_timestamp())
where freeze_at > clock_timestamp() and freeze_at <> private.freeze_for(id);

commit;

select 'Week ' || w.number || ' freezes ' || to_char(w.freeze_at at time zone 'America/New_York', 'Dy Mon DD HH12:MI AM')
  || ', ' || count(g.id) || ' games count, first one '
  || to_char(min(g.kickoff) at time zone 'America/New_York', 'Dy Mon DD HH12:MI AM') as result
from public.weeks w left join public.league_games g on g.week_id = w.id
group by w.id order by w.freeze_at desc limit 1;
