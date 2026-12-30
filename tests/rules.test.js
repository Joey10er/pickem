// Checks the fairness rules in supabase/schema.sql. See README.md to run it.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newDatabase, asUser, sqlFile } from "./fake-supabase.js";

let db, league, ann, bob, boss, owner, week, game, laterGame;

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const pick = (user, gameId, choice = "h") =>
  asUser(db, user, "insert into picks (league_id, user_id, game_id, choice) values ($1, $2, $3, $4)",
    [league, user, gameId, choice]);
const guess = (user, gameId, points) =>
  asUser(db, user, `insert into tiebreaks (league_id, user_id, week_id, game_id, guess)
    values ($1, $2, $3, $4, $5) on conflict (league_id, user_id, week_id)
    do update set game_id = excluded.game_id, guess = excluded.guess`,
    [league, user, week, gameId, points]);

// Moves a kickoff without the guards, to stand in for time passing
async function setKickoff(gameId, wait) {
  await db.exec("alter table games disable trigger user");
  await db.query("update games set kickoff = clock_timestamp() + $2::interval where id = $1", [gameId, wait]);
  await db.exec("alter table games enable trigger user");
}

async function addPlayer(name, role = "player") {
  const { id } = await one("insert into auth.users (email, encrypted_password) values ($1, 'x') returning id",
    [name + "@pickem.invalid"]);
  await db.query("insert into members (league_id, user_id, display_name, role) values ($1, $2, $3, $4)",
    [league, id, name, role]);
  await db.query("insert into profiles (user_id, username, email, phone) values ($1, $2, $3, '+15555550100')", [id, name, name + "@example.com"]);
  return id;
}

before(async () => {
  db = await newDatabase();
  league = (await one("select id from leagues")).id;
  ann = await addPlayer("Ann");
  bob = await addPlayer("Bob");
  boss = await addPlayer("Boss", "commissioner");
  owner = await addPlayer("Owner");
  await db.query("update profiles set is_owner = true where user_id = $1", [owner]);
});

// Every test starts with two games that haven't started. Both are less than 48
// hours away, so they're already frozen and open for picks.
let number = 0;
beforeEach(async () => {
  number++;
  week = (await one(`insert into weeks (season, number, freeze_at)
    values ($1, 1, clock_timestamp() + interval '1 hour') returning id`, [3000 + number])).id;
  const add = `insert into games (week_id, away, home, kickoff, home_spread, total)
    values ($1, $2, 'DAL', clock_timestamp() + $3::interval, -3, 45.5) returning id`;
  game = (await one(add, [week, "NYG", "2 hours"])).id;
  laterGame = (await one(add, [week, "PHI", "5 hours"])).id;
});

test("a pick is hidden from other players and the commissioner until kickoff", async () => {
  await pick(ann, game);
  await guess(ann, game, 41);
  const read = (user, table) => asUser(db, user, `select * from ${table} where game_id = $1`, [game]);

  for (const table of ["picks", "tiebreaks", "pick_log"]) {
    assert.ok((await read(ann, table)).length > 0, `Ann sees her own ${table}`);
    assert.equal((await read(bob, table)).length, 0, `Bob can't see ${table}`);
    assert.equal((await read(boss, table)).length, 0, `the commissioner can't see ${table}`);
  }
  await setKickoff(game, "-1 second");
  for (const table of ["picks", "tiebreaks", "pick_log"]) {
    assert.ok((await read(bob, table)).length > 0, `Bob sees ${table} after kickoff`);
  }
});

test("before kickoff, others see only how many picks someone has in", async () => {
  await pick(ann, game);
  await pick(ann, laterGame);
  const counts = await asUser(db, bob, "select * from pick_counts($1, $2)", [league, week]);
  assert.deepEqual(counts.map((c) => [c.display_name, Number(c.picked)]), [["Ann", 2], ["Bob", 0], ["Boss", 0], ["Owner", 0]]);
});

test("someone without an account, or outside the league, sees nothing", async () => {
  await pick(ann, game);
  await setKickoff(game, "-1 second");
  for (const table of ["picks", "members", "games", "league_games", "pick_log", "admin_log"]) {
    await assert.rejects(asUser(db, null, `select * from ${table}`, [], "anon"), /permission denied/);
  }
  const { id } = await one("insert into auth.users (email) values ($1) returning id", ["out" + number]);
  assert.equal((await asUser(db, id, "select * from picks")).length, 0);
  assert.equal((await asUser(db, id, "select * from members")).length, 0);
  assert.equal((await asUser(db, id, "select * from pick_counts($1, $2)", [league, week])).length, 0);
  await assert.rejects(pick(id, laterGame));
});

test("even the secret key can't read picks through the API", async () => {
  await assert.rejects(asUser(db, null, "select * from picks", [], "service_role"), /permission denied/);
  await assert.rejects(asUser(db, null, "delete from pick_log", [], "service_role"), /permission denied/);
});

test("one second after kickoff, a pick can't be added, changed or removed", async () => {
  await pick(ann, game);
  await setKickoff(game, "-1 second");
  const closed = /already kicked off/;
  await assert.rejects(pick(bob, game), closed);
  await assert.rejects(asUser(db, ann, "update picks set choice = 'a' where game_id = $1", [game]), closed);
  await assert.rejects(asUser(db, ann, "delete from picks where game_id = $1", [game]), closed);
  await pick(ann, laterGame); // other games stay open
});

test("picks can't be saved before the freeze", async () => {
  const early = (await one(`insert into weeks (season, number, freeze_at)
    values ($1, 2, clock_timestamp() + interval '1 hour') returning id`, [3000 + number])).id;
  const { id } = await one(`insert into games (week_id, away, home, kickoff, home_spread, total)
    values ($1, 'KC', 'LV', clock_timestamp() + interval '49 hours', 3, 44) returning id`, [early]);
  await assert.rejects(pick(ann, id), /aren't open yet/);
  await assert.rejects(asUser(db, ann, `insert into tiebreaks (league_id, user_id, week_id, game_id, guess)
    values ($1, $2, $3, $4, 40)`, [league, ann, early, id]), /aren't open yet/);

  // Moving the game to 47 hours away freezes it, and opens it. Its week opens too.
  await db.query("update games set kickoff = kickoff - interval '2 hours' where id = $1", [id]);
  await pick(ann, id);
  assert.ok((await one("select freeze_at <= clock_timestamp() as open from weeks where id = $1", [early])).open);
});

test("nobody can write a pick for someone else, including the commissioner", async () => {
  await pick(ann, game);
  for (const user of [bob, boss]) {
    await assert.rejects(asUser(db, user,
      "insert into picks (league_id, user_id, game_id, choice) values ($1, $2, $3, 'o')",
      [league, ann, laterGame]), /row-level security/);
    await asUser(db, user, "update picks set choice = 'u' where user_id = $1", [ann]);
    await asUser(db, user, "delete from picks where user_id = $1", [ann]);
  }
  const row = await one("select choice from picks where user_id = $1 and game_id = $2", [ann, game]);
  assert.equal(row.choice, "h");
});

test("the database sets the save time, not the browser", async () => {
  await asUser(db, ann, `insert into picks (league_id, user_id, game_id, choice, saved_at)
    values ($1, $2, $3, 'h', '2000-01-01')`, [league, ann, game]);
  const row = await one("select saved_at > now() - interval '1 minute' as recent from picks where user_id = $1 and game_id = $2", [ann, game]);
  assert.ok(row.recent);
});

test("every pick change is logged, and the logs can't be edited", async () => {
  await pick(ann, game);
  await asUser(db, ann, "update picks set choice = 'o' where game_id = $1", [game]);
  await asUser(db, ann, "delete from picks where game_id = $1", [game]);
  const { rows } = await db.query("select action, choice, changed_by from pick_log where game_id = $1 order by id", [game]);
  assert.deepEqual(rows.map((r) => [r.action, r.choice]), [["insert", "h"], ["update", "o"], ["delete", "o"]]);
  assert.ok(rows.every((r) => r.changed_by === ann));

  for (const user of [ann, boss]) {
    for (const table of ["pick_log", "admin_log"]) {
      await assert.rejects(asUser(db, user, `delete from ${table}`), /permission denied/);
      await assert.rejects(asUser(db, user, `update ${table} set at = now()`), /permission denied/);
    }
    await assert.rejects(asUser(db, user, "insert into admin_log (action, details) values ('x', 'x')"), /permission denied/);
  }
});

test("a tiebreaker can't be saved for, or switched away from, a started game", async () => {
  await guess(ann, game, 41);
  await guess(ann, laterGame, 44); // switching is fine before kickoff
  await guess(ann, game, 41);
  await setKickoff(game, "-1 second");
  const closed = /already kicked off/;
  await assert.rejects(guess(ann, laterGame, 44), closed);
  await assert.rejects(guess(ann, game, 42), closed);
  await assert.rejects(asUser(db, ann, "delete from tiebreaks where week_id = $1", [week]), closed);
  await assert.rejects(guess(bob, game, 40), closed);
  await guess(bob, laterGame, 40);
});

test("changing a tiebreaker resets its time, and saving the same one doesn't", async () => {
  const savedAt = async () => (await one("select saved_at::text from tiebreaks where user_id = $1 and week_id = $2", [ann, week])).saved_at;
  await guess(ann, game, 41);
  const first = await savedAt();
  await guess(ann, game, 41);
  assert.equal(await savedAt(), first);
  await guess(ann, game, 42);
  assert.notEqual(await savedAt(), first);
});

test("a frozen line can't be changed without a logged reason", async () => {
  await assert.rejects(db.query("update games set home_spread = -7 where id = $1", [game]), /Lines are frozen/);
  await assert.rejects(db.query("update games set freeze_at = now() + interval '1 day' where id = $1", [game]), /already frozen/);
  await assert.rejects(db.query("delete from games where id = $1", [game]), /can't be deleted/);

  const correct = (user, reason) =>
    asUser(db, user, "select correct_line($1, -7, 45.5, $2)", [game, reason]);
  // Lines are shared by every league, so a commissioner can't change them either
  await assert.rejects(correct(ann, "typo"), /Only the site owner/);
  await assert.rejects(correct(boss, "typo"), /Only the site owner/);
  await assert.rejects(correct(owner, "  "), /needs a reason/);
  await assert.rejects(asUser(db, boss, "update games set home_spread = -7"), /permission denied/);
  await correct(owner, "Typed the wrong number");

  const log = await asUser(db, bob, "select * from admin_log where action = 'line corrected'");
  assert.equal(log.length, 1);
  assert.equal(log[0].reason, "Typed the wrong number");
  assert.equal(log[0].actor, owner);
  await assert.rejects(db.query("update games set home_spread = -9 where id = $1", [game]), /Lines are frozen/);

  // Moving the kickoff after the freeze doesn't unfreeze it
  await db.query("update games set kickoff = kickoff + interval '4 days' where id = $1", [game]);
  await assert.rejects(db.query("update games set home_spread = -9 where id = $1", [game]), /Lines are frozen/);
});

test("a started game's kickoff can't move, which would reopen its picks", async () => {
  await db.query("update games set kickoff = kickoff + interval '1 hour' where id = $1", [game]);
  assert.ok(await one("select 1 from admin_log where action = 'kickoff changed'"));
  await setKickoff(game, "-1 second");
  await assert.rejects(db.query("update games set kickoff = now() + interval '1 hour' where id = $1", [game]), /after the game has started/);
});

test("every day counts, unless the league skips it", async () => {
  const w = (await one("insert into weeks (season, number, freeze_at) values ($1, 3, '2030-01-02 12:00 America/New_York') returning id", [3000 + number])).id;
  for (const [away, kickoff] of [
    ["WED", "2030-01-02 11:00"],
    ["THU", "2030-01-03 20:15"], // Thursday night, which is Friday in UTC
    ["FRI", "2030-01-04 15:00"],
    ["SAT", "2030-01-05 16:30"],
    ["MON", "2030-01-07 20:15"], // Monday night, which is Tuesday in UTC
  ]) {
    await db.query("insert into games (week_id, away, home, kickoff, home_spread, total) values ($1, $2, 'DAL', $3::timestamptz, 1, 40)",
      [w, away, kickoff + " America/New_York"]);
  }
  const shown = async () => (await asUser(db, ann, "select away from league_games where week_id = $1 order by kickoff", [w])).map((g) => g.away);
  assert.deepEqual(await shown(), ["WED", "THU", "FRI", "SAT", "MON"]);
  await db.exec(`update leagues set settings = settings || '{"skip_weekdays": [4]}'`);
  assert.deepEqual(await shown(), ["WED", "FRI", "SAT", "MON"]);
  const thursday = await one("select id from games where week_id = $1 and away = 'THU'", [w]);
  await assert.rejects(pick(ann, thursday.id), /isn't part of/);
  await db.exec(`update leagues set settings = settings || '{"skip_weekdays": []}'`);
});

test("a removed player loses access, and it's logged", async () => {
  const cat = await addPlayer("Cat");
  const remove = (user) => asUser(db, user, "select remove_player($1, $2, 'Left the league')", [league, cat]);
  await assert.rejects(remove(ann), /Only the commissioner/);
  await remove(boss);
  await assert.rejects(pick(cat, game), /row-level security/);
  assert.equal((await asUser(db, cat, "select * from picks")).length, 0);
  assert.ok(await one("select 1 from admin_log where action = 'player removed' and reason = 'Left the league'"));
});

test("players can't promote themselves, and password changes are logged", async () => {
  await assert.rejects(asUser(db, ann, "update members set role = 'commissioner'"), /permission denied/);
  await db.query("update auth.users set encrypted_password = 'y' where id = $1", [ann]);
  assert.ok(await one("select 1 from admin_log where action = 'password changed' and details = 'Ann'"));
});

test("the test week loads, and cleans up after itself", async () => {
  const count = async () => Number((await one(
    "select count(*) as n from league_games g join weeks w on w.id = g.week_id where w.number = 0")).n);
  await db.exec(sqlFile("test-week.sql"));
  assert.equal(await count(), 4);
  const first = await one("select g.id from games g join weeks w on w.id = g.week_id where w.number = 0 order by kickoff limit 1");
  await pick(ann, first.id);
  await setKickoff(first.id, "-1 second");
  await db.exec(sqlFile("remove-test-week.sql"));
  assert.equal(await count(), 0);
  await setKickoff(game, "-1 second");
  await assert.rejects(pick(ann, game), /already kicked off/); // the guards are back on
});

test("a player can only see, add and change their own photo, and it has to be a small picture", async () => {
  const image = "data:image/jpeg;base64,/9j/4AAQ";
  const add = (user, owner, value = image) => asUser(db, user, "insert into photos (user_id, image) values ($1, $2)", [owner, value]);
  await add(ann, ann);
  await assert.rejects(add(bob, ann), /row-level security/);
  for (const bad of ["https://example.com/a.jpg", 'data:image/jpeg;base64,AA"><b>', "data:image/svg+xml;base64,AAAA", image + "A".repeat(200000)]) {
    await assert.rejects(add(bob, bob, bad), /check constraint/);
  }
  assert.equal((await asUser(db, bob, "select * from photos")).length, 0);
  await asUser(db, boss, "delete from photos");
  await asUser(db, bob, "update photos set image = $1", [image + "AAAA"]);
  assert.deepEqual((await asUser(db, ann, "select image from photos")), [{ image }]);
  await assert.rejects(asUser(db, null, "select * from photos", [], "anon"), /permission denied/);
});
