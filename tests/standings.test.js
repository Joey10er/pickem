// Checks grading, standings and automatic pulls. See README.md to run it.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newDatabase, asUser } from "./fake-supabase.js";

let db, league, players;
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const all = async (sql, params) => (await db.query(sql, params)).rows;

// Turns the guards off to set up the past, then back on
async function unguarded(work) {
  for (const t of ["picks", "tiebreaks", "games", "weeks"]) await db.exec(`alter table ${t} disable trigger user`);
  await work();
  for (const t of ["picks", "tiebreaks", "games", "weeks"]) await db.exec(`alter table ${t} enable trigger user`);
}

before(async () => { db = await newDatabase(); });
beforeEach(async () => {
  await db.exec(`truncate picks, tiebreaks, pick_log, admin_log, season_start, games, weeks, members, auth.users cascade;
    update sync_status set last_attempt = null, last_success = null, last_error = null`);
  league = (await one("select id from leagues")).id;
  players = {};
  for (const name of ["Ann", "Bob", "Cat"]) {
    const { id } = await one("insert into auth.users (email) values ($1) returning id", [name]);
    await db.query("insert into members (league_id, user_id, display_name, role) values ($1, $2, $3, $4)",
      [league, id, name, name === "Cat" ? "commissioner" : "player"]);
    players[name] = id;
  }
});

// A finished week. games: [away score, home score, home spread, total] or "open".
// picks: { Ann: "ho" } is one letter per game, "-" for none. guesses: { Ann: [game, points, minutes ago] }
async function week(number, games, picks, guesses = {}) {
  const w = (await one("insert into weeks (season, number, freeze_at) values (2026, $1, now() - interval '3 days') returning id", [number])).id;
  const ids = [];
  await unguarded(async () => {
    for (const [i, g] of games.entries()) {
      const [a, h, spread, total] = g === "open" ? [null, null, -3, 40] : g;
      ids.push((await one(`insert into games (week_id, away, home, kickoff, away_score, home_score, home_spread, total, status)
        values ($1, $2, 'DAL', now() - interval '5 hours', $3, $4, $5, $6, $7) returning id`,
        [w, "T" + i, a, h, spread, total, g === "open" ? "scheduled" : "final"])).id);
    }
    for (const [name, choices] of Object.entries(picks)) {
      for (const [i, choice] of [...choices].entries()) {
        if (choice !== "-") await db.query("insert into picks (league_id, user_id, game_id, choice, saved_at) values ($1, $2, $3, $4, now() - $5::interval)",
          [league, players[name], ids[i], choice, { Ann: "3 hours", Bob: "2 hours", Cat: "1 hour" }[name]]);
      }
    }
    for (const [name, [i, points, minutes]] of Object.entries(guesses)) {
      await db.query("insert into tiebreaks (league_id, user_id, week_id, game_id, guess, saved_at) values ($1, $2, $3, $4, $5, now() - $6 * interval '1 minute')",
        [league, players[name], w, ids[i], points, minutes]);
    }
  });
  return { id: w, games: ids };
}
const weekTable = (w) => asUser(db, players.Ann, "select * from week_table($1, $2)", [league, w.id]);
const winners = async (w) => (await weekTable(w)).filter((r) => r.won).map((r) => r.display_name);

test("grading is right for a win, a loss and a push on all four options", async () => {
  const grade = async (choice, away, home) =>
    (await one("select private.grade($1, $2, $3, -3, 40) as g", [choice, away, home])).g;
  // The home team is favored by 3 and the total is 40
  for (const [choice, win, loss, push] of [
    ["h", [10, 14], [10, 12], [10, 13]],
    ["a", [10, 12], [10, 14], [10, 13]],
    ["o", [20, 21], [20, 19], [20, 20]],
    ["u", [20, 19], [20, 21], [20, 20]],
  ]) {
    assert.equal(await grade(choice, ...win), "w", choice + " win");
    assert.equal(await grade(choice, ...loss), "l", choice + " loss");
    assert.equal(await grade(choice, ...push), "p", choice + " push");
  }
});

test("a missing pick is a loss, and splits land in the right place", async () => {
  // DAL -3 wins by 10 for 50 points; then T1 is favored by 6 and wins by 1
  await week(1, [[20, 30, -3, 40], [21, 20, 6, 41]], { Ann: "ho", Bob: "ah", Cat: "-u" });
  const rows = await asUser(db, players.Ann, "select * from season_table($1, 2026)", [league]);
  const row = (name) => rows.find((r) => r.display_name === name);
  const record = (r) => [r.wins, r.losses, r.pushes].map(Number);
  assert.deepEqual(record(row("Ann")), [1, 0, 1]);
  assert.deepEqual(row("Ann").splits, { f: [1, 0, 0], d: [0, 0, 0], o: [0, 0, 1], u: [0, 0, 0] });
  assert.deepEqual(record(row("Bob")), [1, 1, 0]);
  assert.deepEqual(row("Bob").splits.d, [1, 1, 0]);
  assert.deepEqual(record(row("Cat")), [0, 1, 1]);
  assert.deepEqual(rows.map((r) => Number(r.place)), [1, 1, 3]); // equal wins share a rank
});

test("records from before the site are added in", async () => {
  await week(1, [[20, 30, -3, 40]], { Ann: "h", Bob: "h", Cat: "a" });
  await db.query(`insert into season_start (league_id, user_id, season, wins, losses, pushes, weeks_won, splits)
    values ($1, $2, 2026, 72, 67, 1, 2, '{"f": [21, 19, 0]}')`, [league, players.Bob]);
  const [bob] = await asUser(db, players.Ann, "select * from season_table($1, 2026)", [league]);
  assert.equal(bob.display_name, "Bob");
  assert.deepEqual([bob.wins, bob.losses, bob.pushes, bob.weeks_won].map(Number), [73, 67, 1, 2]);
  assert.deepEqual(bob.splits.f, [22, 19, 0]);
});

test("every graded week has exactly one winner", async () => {
  const g = [[20, 30, -3, 40], [10, 10, -3, 45]]; // totals of 50 and 20
  // Most wins beats a better guess
  assert.deepEqual(await winners(await week(1, g, { Ann: "hu", Bob: "h-" }, { Bob: [0, 50, 9] })), ["Ann"]);
  // Then the closest guess, over or under, on any game
  assert.deepEqual(await winners(await week(2, g, { Ann: "hu", Bob: "hu" }, { Ann: [0, 47, 9], Bob: [1, 22, 1] })), ["Bob"]);
  // Equally close: whoever saved it first
  assert.deepEqual(await winners(await week(3, g, { Ann: "hu", Bob: "hu" }, { Ann: [0, 48, 1], Bob: [0, 52, 9] })), ["Bob"]);
  // Any guess beats no guess
  assert.deepEqual(await winners(await week(4, g, { Ann: "hu", Bob: "hu" }, { Bob: [0, 150, 1] })), ["Bob"]);
  // No guesses: earliest last pick
  assert.deepEqual(await winners(await week(5, g, { Cat: "hu", Bob: "hu" })), ["Bob"]);
  // Nobody did anything
  assert.equal((await winners(await week(6, g, {}))).length, 1);
  const rows = await asUser(db, players.Ann, "select * from season_table($1, 2026)", [league]);
  assert.equal(rows.reduce((sum, r) => sum + Number(r.weeks_won), 0), 6);
});

test("no winner until every game is final, and a postponed game doesn't hold it up", async () => {
  const w = await week(1, [[20, 30, -3, 40], "open"], { Ann: "hu", Bob: "a-" });
  assert.deepEqual(await winners(w), []);
  await db.query("update games set status = 'postponed' where id = $1", [w.games[1]]);
  assert.deepEqual(await winners(w), ["Ann"]);
});

test("standings and pick totals don't give away a hidden pick", async () => {
  const w = await week(1, [[20, 30, -3, 40], "open"], { Ann: "hu", Bob: "hu" });
  await unguarded(() => db.query("update games set kickoff = now() + interval '1 hour' where id = $1", [w.games[1]]));
  const totals = await asUser(db, players.Cat, "select * from pick_totals($1, $2)", [league, w.id]);
  assert.deepEqual(totals.map((t) => [t.game_id, t.choice, Number(t.picked)]), [[w.games[0], "h", 2]]);
  const { id } = await one("insert into auth.users (email) values ('out') returning id");
  for (const call of ["week_table($1, $2)", "pick_totals($1, $2)"]) {
    assert.equal((await asUser(db, id, "select * from " + call, [league, w.id])).length, 0);
  }
  assert.equal((await asUser(db, id, "select * from season_table($1, 2026)", [league])).length, 0);
});

test("scores by hand need the commissioner, a started game and a reason, and are logged", async () => {
  const w = await week(1, ["open", "open"], { Ann: "hh" });
  await unguarded(() => db.query("update games set kickoff = now() + interval '1 hour' where id = $1", [w.games[1]]));
  const score = (who, game, reason = "The pull failed", home = 30) =>
    asUser(db, players[who], "select correct_score($1, 20, $3, $2)", [game, reason, home]);
  await assert.rejects(score("Ann", w.games[0]), /Only the commissioner/);
  await assert.rejects(score("Cat", w.games[0], ""), /needs a reason/);
  await assert.rejects(score("Cat", w.games[1]), /needs to have started/);
  await score("Cat", w.games[0]);
  await score("Cat", w.games[0], "Stat correction", 27);
  await assert.rejects(db.query("update games set home_score = 3 where id = $1", [w.games[0]]), /corrected with a reason/);
  assert.deepEqual((await all("select action from admin_log where action like 'score%' order by id")).map((r) => r.action),
    ["score entered by hand", "score corrected"]);
});

// ---------- Automatic pulls ----------

const nameOf = { NYG: "New York Giants", DAL: "Dallas Cowboys", KC: "Kansas City Chiefs", LAC: "Los Angeles Chargers", PHI: "Philadelphia Eagles", SF: "San Francisco 49ers" };
const event = (id, away, home, time) => ({ id, away_team: nameOf[away], home_team: nameOf[home], commence_time: time });
const book = (key, home, spread, total) => ({
  key, title: { draftkings: "DraftKings", fanduel: "FanDuel" }[key] ?? key,
  markets: [
    ...(spread === null ? [] : [{ key: "spreads", outcomes: [{ name: nameOf[home], point: spread }, { name: "x", point: -spread }] }]),
    { key: "totals", outcomes: [{ name: "Over", point: total }, { name: "Under", point: total }] },
  ],
});
const save = (task, reply) => asUser(db, null, "select sync_save($1, $2)", [task, reply], "service_role");

// The coming Wednesday, as the database sees it, plus some days and hours (Eastern)
async function useThisWeek() {
  await db.exec(`update seasons set first_wednesday = (
    select d::date from generate_series(current_date - 13, current_date, interval '1 day') d
    where extract(isodow from d) = 3 order by d limit 1)`);
  return async (days, time) => (await one(`select to_char(((wednesday + $1::int) + $2::time) at time zone 'America/New_York' at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS"Z"') as t from private.next_week(clock_timestamp())`, [days, time])).t;
}

test("a lines pull loads the right games, sportsbook and freeze time", async () => {
  const at = await useThisWeek();
  const events = [
    event("thu", "NYG", "SF", await at(1, "20:15")),
    event("sun", "NYG", "DAL", await at(4, "13:02")), // the API lists the actual kick
    event("mon", "KC", "LAC", await at(5, "20:15")),
    event("next", "PHI", "SF", await at(8, "20:15")),
  ];
  await save("lines", { events, odds: [
    { ...events[0], bookmakers: [book("draftkings", "SF", -2, 41)] },
    { ...events[1], bookmakers: [book("fanduel", "DAL", -4, 50), book("betmgm", "DAL", -9, 60), book("draftkings", "DAL", -3.5, 48.5)] },
    { ...events[2], bookmakers: [book("draftkings", "LAC", null, 44), book("fanduel", "LAC", 7, 43.5)] },
  ] });
  const shown = await asUser(db, players.Ann, `select away, home_spread::float as spread, total::float, sportsbook,
    to_char(kickoff at time zone 'America/New_York', 'Dy HH24:MI') as at from league_games order by kickoff`);
  assert.deepEqual(shown, [
    { away: "NYG", spread: -2, total: 41, sportsbook: "DraftKings", at: "Thu 20:15" },
    { away: "NYG", spread: -3.5, total: 48.5, sportsbook: "DraftKings", at: "Sun 13:00" },
    { away: "KC", spread: 7, total: 43.5, sportsbook: "FanDuel", at: "Mon 20:15" },
  ]);
  assert.equal((await one("select to_char(freeze_at at time zone 'America/New_York', 'Dy HH24:MI') as f from weeks")).f, "Thu 02:05");
  assert.equal((await one("select last_error from sync_status where task = 'lines'")).last_error, null);

  // The next pull updates the line. An empty reply keeps the old one.
  await save("lines", { events, odds: [{ ...events[1], bookmakers: [book("draftkings", "DAL", -5, 49)] }] });
  await assert.rejects(save("lines", { events, odds: [] }), /no lines/);
  assert.equal((await one("select home_spread::float as s from games where odds_api_id = 'sun'")).s, -5);

  // Once frozen, a late pull can't change it
  await db.exec("update weeks set freeze_at = clock_timestamp()");
  await assert.rejects(save("lines", { events, odds: [{ ...events[1], bookmakers: [book("draftkings", "DAL", -9, 60)] }] }), /no lines/);
  assert.equal((await one("select home_spread::float as s from games where odds_api_id = 'sun'")).s, -5);
});

test("kickoff changes are saved, and a game that leaves its week is postponed", async () => {
  const at = await useThisWeek();
  const events = [event("a", "NYG", "DAL", await at(4, "13:00")), event("b", "KC", "LAC", await at(4, "13:00"))];
  await save("lines", { events, odds: events.map((e) => ({ ...e, bookmakers: [book("draftkings", e.id === "a" ? "DAL" : "LAC", 3, 40)] })) });
  await save("schedule", { events: [event("a", "NYG", "DAL", await at(4, "16:25")), event("b", "KC", "LAC", await at(7, "13:00"))] });
  const rows = await all("select status, to_char(kickoff at time zone 'America/New_York', 'HH24:MI') as at from games order by odds_api_id");
  assert.deepEqual(rows, [{ status: "scheduled", at: "16:25" }, { status: "postponed", at: "13:00" }]);
});

// Fixed dates, far enough ahead that nothing has started: July 3, 2030 is a Wednesday
test("the freeze follows the week's first game, so every game can be picked", async () => {
  const eastern = (time) => new Date(time + "-04:00").toISOString();
  const pull = async (...times) => {
    await db.exec("truncate games, weeks cascade; update seasons set first_wednesday = '2030-07-03'");
    return repull(...times);
  };
  const repull = async (...times) => {
    const events = times.map((time, i) => event("e" + i, ["NYG", "KC", "PHI"][i], ["DAL", "LAC", "SF"][i], eastern(time)));
    // Stands in for the week being near: next_week ignores weeks more than 7 days away
    const v = await one(`insert into weeks (season, number, freeze_at) values (2026, 1, '2030-07-04 02:05-04')
      on conflict (season, number) do update set number = 1 returning id`);
    await unguarded(async () => {
      for (const e of events) await db.query(`insert into games (week_id, away, home, kickoff, odds_api_id) values ($1, $2, $3, $4, $5)
        on conflict (odds_api_id) do update set kickoff = excluded.kickoff`, [v.id, e.away_team, e.home_team, e.commence_time, e.id]);
    });
    return (await one("select to_char(private.freeze_for($1) at time zone 'America/New_York', 'Dy HH24:MI') as f", [v.id])).f;
  };
  assert.equal(await pull("2030-07-04T20:15", "2030-07-07T13:00"), "Thu 02:05"); // a normal week
  assert.equal(await pull("2030-07-04T12:30", "2030-07-04T20:15"), "Thu 02:05"); // Thanksgiving
  assert.equal(await pull("2030-07-05T15:00", "2030-07-07T09:30"), "Thu 02:05"); // Christmas Friday, London Sunday
  assert.equal(await pull("2030-07-06T16:30"), "Thu 02:05");                     // nothing until Saturday
  assert.equal(await pull("2030-07-03T20:00", "2030-07-04T12:30"), "Wed 02:05"); // a Wednesday game
  assert.equal(await repull("2030-07-04T20:00", "2030-07-04T12:30"), "Thu 02:05"); // it moved to Thursday
  assert.equal(await pull("2030-07-04T07:00"), "Wed 02:05");                     // too early to leave 6 hours
});

test("a pull moves the freeze for a Wednesday game, then goes on to the next week", async () => {
  // Start the week two days from now, whatever day that is, so the game is always ahead
  await db.exec("update seasons set first_wednesday = (now() at time zone 'America/New_York')::date + 2");
  const at = async (days, time) => (await one(`select to_char(((first_wednesday + $1::int) + $2::time) at time zone 'America/New_York' at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS"Z"') as t from seasons`, [days, time])).t;
  const events = [event("wed", "NYG", "DAL", await at(0, "20:00")), event("sun", "KC", "LAC", await at(4, "13:00"))];
  const odds = [{ ...events[0], bookmakers: [book("draftkings", "DAL", -3, 44)] }, { ...events[1], bookmakers: [book("draftkings", "LAC", 2, 41)] }];
  await save("lines", { events, odds });
  const freeze = () => one(`select w.freeze_at = (s.first_wednesday + time '02:05') at time zone 'America/New_York' as ok,
    w.freeze_at from weeks w join seasons s using (season)`);
  assert.equal((await freeze()).ok, true);
  await save("lines", { events, odds }); // pulling again changes nothing
  assert.equal((await freeze()).ok, true);
  assert.equal((await asUser(db, players.Ann, "select * from league_games")).length, 2);

  // The last pull is 5 minutes before the new freeze, and none follow it
  const { freeze_at } = await freeze();
  const due = async (minutes) => (await one("select private.sync_due($1::timestamptz + $2 * interval '1 minute') as t", [freeze_at, minutes])).t;
  await db.query("update sync_status set last_attempt = $1::timestamptz - interval '6 hours', last_success = $1::timestamptz - interval '6 hours' where task = 'lines'", [freeze_at]);
  assert.equal(await due(-6), null);
  assert.equal(await due(-5), "lines");
  await db.query("update sync_status set last_attempt = $1::timestamptz - interval '5 minutes', last_success = $1::timestamptz - interval '5 minutes' where task = 'lines'", [freeze_at]);
  assert.notEqual(await due(1), "lines");
  assert.equal((await one("select number from private.next_week($1::timestamptz + interval '1 minute')", [freeze_at])).number, 2);

  // The week still ends on Tuesday night
  await save("schedule", { events: [{ ...events[1], commence_time: await at(6, "20:15") }] });
  assert.equal((await one("select status from games where odds_api_id = 'sun'")).status, "scheduled");
  await save("schedule", { events: [{ ...events[1], commence_time: await at(7, "20:15") }] });
  assert.equal((await one("select status from games where odds_api_id = 'sun'")).status, "postponed");
});

test("a scores pull finishes only completed games, and never overwrites a final", async () => {
  const w = await week(1, ["open", "open", [7, 3, 3, 40]], { Ann: "hhh" });
  await unguarded(async () => {
    for (const [i, id] of w.games.entries()) await db.query("update games set odds_api_id = $1 where id = $2", ["g" + i, id]);
  });
  const reply = (id, completed) => ({ ...event(id, "NYG", "DAL", "2026-01-01T00:00:00Z"), completed,
    scores: [{ name: nameOf.DAL, score: "24" }, { name: nameOf.NYG, score: "17" }] });
  await save("scores", { scores: [reply("g0", true), reply("g1", false), reply("g2", true), { ...reply("zz", false), scores: null }] });
  const rows = await all("select status, away_score as a, home_score as h from games order by id");
  assert.deepEqual(rows, [{ status: "final", a: 17, h: 24 }, { status: "scheduled", a: null, h: null }, { status: "final", a: 7, h: 3 }]);
});

test("the schedule pulls at the right times, on both sides of daylight saving", async () => {
  await db.exec("update seasons set first_wednesday = '2026-09-09'");
  const due = async (time) => (await one("select private.sync_due($1::timestamptz) as t", [time + " America/New_York"])).t;
  const ran = (time) => db.query("update sync_status set last_attempt = $1::timestamptz, last_success = $1::timestamptz where task = 'lines'", [time + " America/New_York"]);
  assert.equal(await due("2026-12-29 12:00"), "lines");
  await ran("2026-12-29 12:00");
  assert.equal(await due("2026-12-30 14:04"), null);
  assert.equal(await due("2026-12-30 14:05"), "lines");
  await ran("2026-12-30 20:05");
  assert.equal(await due("2026-12-31 01:59"), null);
  assert.equal(await due("2026-12-31 02:00"), "lines");
  await ran("2026-12-31 02:00");
  assert.equal(await due("2026-12-31 02:01"), null);
  assert.equal(await due("2027-01-02 12:00"), null); // nothing more until next week
  assert.equal(await due("2027-01-05 12:00"), "lines");

  const week = async (time) => one("select number, freeze_at = ($2 || ' 02:05 America/New_York')::timestamptz as ok from private.next_week(($1 || ' America/New_York')::timestamptz)", time);
  assert.deepEqual(await week(["2026-10-27 12:00", "2026-10-29"]), { number: 8, ok: true });
  assert.deepEqual(await week(["2026-11-03 12:00", "2026-11-05"]), { number: 9, ok: true });
  assert.deepEqual(await week(["2026-12-31 01:00", "2026-12-31"]), { number: 17, ok: true });
  assert.equal(await week(["2027-01-07 12:00", "2027-01-13"]), undefined); // the season is over
});

test("only the sync function can save results, and players can't", async () => {
  for (const call of ["sync_claim()", "sync_save('scores', '{}')", "sync_fail('scores', 'x')"]) {
    await assert.rejects(asUser(db, players.Cat, "select " + call), /permission denied/);
    await assert.rejects(asUser(db, null, "select " + call, [], "anon"), /permission denied/);
  }
});

test("a pull is claimed once, so calling the function repeatedly wastes nothing", async () => {
  await week(1, ["open"], {});
  await db.exec("update seasons set first_wednesday = '2000-01-05'");
  const claim = async () => (await asUser(db, null, "select sync_claim() as t", [], "service_role"))[0].t;
  assert.equal(await claim(), "scores");
  assert.equal(await claim(), null);
});
