-- Run this once if you ran automation-and-standings.sql before the freeze moved from
-- Wednesday 11:59 PM to Thursday 2:05 AM Eastern (December 29, 2026). Newer setups
-- already have it. The last lines pull is now at 2:00 AM.

begin;

alter table public.seasons add column freeze_after interval not null default '26 hours 5 minutes';

create or replace function private.next_week(p_now timestamptz)
returns table (season int, number int, wednesday date, freeze_at timestamptz, sportsbooks text[])
language sql stable security definer set search_path = '' as $$
  select s.season, 1 + (d.day - s.first_wednesday) / 7, d.day,
    (d.day + s.freeze_after) at time zone 'America/New_York', s.sportsbooks
  from public.seasons s
  cross join lateral (
    select day::date from generate_series(s.first_wednesday,
      s.first_wednesday + (s.last_week - 1) * 7, interval '7 days') as day
    where (day::date + s.freeze_after) at time zone 'America/New_York' > p_now
    order by day limit 1
  ) d
  where (p_now at time zone 'America/New_York')::date >= s.first_wednesday - 7
  order by s.season limit 1;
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
      -- 12 hours before the freeze is always the week's Wednesday
      private.kickoff_of(e) < ((w.freeze_at at time zone 'America/New_York' - interval '12 hours')::date + 7)::timestamp
        at time zone 'America/New_York' as same_week
    from jsonb_array_elements(p_events) e
    join public.games g on g.odds_api_id = e ->> 'id'
    join public.weeks w on w.id = g.week_id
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

alter table public.seasons drop column freeze_time;

-- Move the freeze for the week that's already loaded
update public.weeks w set freeze_at = n.freeze_at
from private.next_week(clock_timestamp()) n
where w.season = n.season and w.number = n.number and w.freeze_at > clock_timestamp();

commit;

select 'Week ' || number || ' freezes ' || to_char(freeze_at at time zone 'America/New_York', 'Dy Mon DD HH12:MI AM') as result
from public.weeks order by freeze_at desc limit 1;
