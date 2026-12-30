// Checks accounts, joining leagues and password resets. See README.md to run it.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { newDatabase, asUser, sqlFile } from "./fake-supabase.js";

let db, ann, bob, owner;
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const call = async (user, sql, params, role) => Object.values((await asUser(db, user, "select " + sql, params, role))[0] ?? {})[0];

async function addAccount(name) {
  const { id } = await one("insert into auth.users (email, encrypted_password) values ($1, 'x') returning id", [name.toLowerCase() + "@pickem.invalid"]);
  await asUser(db, null, "insert into profiles (user_id, username, email, phone) values ($1, $2, $3, '+15555550100')",
    [id, name, name + "@example.com"], "service_role");
  return id;
}

before(async () => {
  db = await newDatabase();
  [ann, bob, owner] = [await addAccount("Ann"), await addAccount("Bob"), await addAccount("Owner")];
  await db.query("update profiles set is_owner = true where user_id = $1", [owner]);
});

test("a league is joined with its code, and only its commissioner sees the code", async () => {
  const id = await call(ann, "create_league('  Friends ')");
  const code = await call(ann, "league_code($1)", [id]);
  assert.match(code, /^[0-9A-F]{10}$/);
  assert.equal((await asUser(db, bob, "select * from leagues")).length, 0); // Bob can't see it yet
  await assert.rejects(call(bob, "league_code($1)", [id]), /Only the commissioner/);
  await assert.rejects(call(owner, "league_code($1)", [id]), /Only the commissioner/);
  await assert.rejects(call(bob, "join_league('WRONG')"), /isn't right/);
  assert.equal(await call(bob, "join_league($1)", [` ${code.slice(0, 5).toLowerCase()}-${code.slice(5)}`]), id);
  assert.equal(await call(bob, "join_league($1)", [code]), id); // joining twice does nothing
  const rows = await asUser(db, bob, "select display_name, role from members where league_id = $1 order by joined_at", [id]);
  assert.deepEqual(rows, [{ display_name: "Ann", role: "commissioner" }, { display_name: "Bob", role: "player" }]);

  await assert.rejects(call(bob, "new_league_code($1)", [id]), /Only the commissioner/);
  const newer = await call(ann, "new_league_code($1)", [id]);
  await assert.rejects(call(owner, "join_league($1)", [code]), /isn't right/);
  await asUser(db, ann, "select remove_player($1, $2, 'test')", [id, bob]);
  await assert.rejects(call(bob, "join_league($1)", [newer]), /removed from that league/);
});

test("without a league there are no games to pick, and nobody can add themselves", async () => {
  const { id: w } = await one("insert into weeks (season, number, freeze_at) values (2026, 5, now()) returning id");
  const { id: game } = await one(`insert into games (week_id, away, home, kickoff, home_spread, total)
    values ($1, 'NYG', 'DAL', now() + interval '5 hours', -3, 40) returning id`, [w]);
  const id = await call(ann, "create_league('Private')");
  assert.equal((await asUser(db, owner, "select * from league_games")).length, 0);
  await assert.rejects(asUser(db, owner, "insert into picks (league_id, user_id, game_id, choice) values ($1, $2, $3, 'h')", [id, owner, game]), /row-level security/);
  await assert.rejects(asUser(db, owner, "insert into members (league_id, user_id, display_name) values ($1, $2, 'x')", [id, owner]), /permission denied/);

  // One person can pick differently in two leagues, and each only sees its own
  const second = await call(ann, "create_league('Second')");
  for (const [league, choice] of [[id, "h"], [second, "a"]]) {
    await asUser(db, ann, "insert into picks (league_id, user_id, game_id, choice) values ($1, $2, $3, $4)", [league, ann, game, choice]);
  }
  assert.equal((await asUser(db, ann, "select * from picks where game_id = $1", [game])).length, 2);
});

test("bad league names and too many leagues are refused", async () => {
  await assert.rejects(call(bob, "create_league('ab')"), /3 to 40/);
  await assert.rejects(call(bob, "create_league(null)"), /3 to 40/);
  for (let i = 0; i < 5; i++) await call(bob, "create_league('League')");
  await assert.rejects(call(bob, "create_league('League')"), /up to 5/);
  await assert.rejects(call(null, "create_league('League')", [], "anon"), /permission denied/);
});

test("contact details stay private, and nobody can make themselves the owner", async () => {
  assert.deepEqual((await asUser(db, bob, "select username from profiles")).map((r) => r.username), ["Bob"]);
  assert.equal((await asUser(db, owner, "select * from profiles")).length, 1);
  await assert.rejects(asUser(db, null, "select * from profiles", [], "anon"), /permission denied/);
  await assert.rejects(asUser(db, bob, "update profiles set is_owner = true"), /permission denied/);
  await assert.rejects(addAccount("ANN2").then(() => asUser(db, null, "insert into profiles (user_id, username, email) values (gen_random_uuid(), 'x', 'ann@EXAMPLE.com')", [], "service_role")), /one_account_per_email/);
});

test("a password reset takes a request, the owner's link, and works once", async () => {
  await call(null, "request_reset('nobody')", [], "anon"); // no hint that it doesn't exist
  await call(null, "request_reset(' BOB@example.com ')", [], "anon");
  await call(null, "request_reset('bob')", [], "anon");
  assert.equal((await asUser(db, ann, "select * from open_resets()")).length, 0);
  const open = await asUser(db, owner, "select username, email, phone from open_resets()");
  assert.deepEqual(open, [{ username: "Bob", email: "Bob@example.com", phone: "+15555550100" }]);

  await assert.rejects(call(ann, "make_reset($1)", [bob]), /Only the site owner/);
  await assert.rejects(call(owner, "make_reset($1)", [ann]), /hasn't asked/);
  const token = await call(owner, "make_reset($1)", [bob]);
  assert.ok(await one("select 1 from admin_log where action = 'password reset link made' and details = 'Bob'"));
  assert.ok(!(await one("select 1 from private.password_resets where token_hash = $1", [token])));

  const check = (value) => call(null, "reset_user($1)", [value], "service_role");
  assert.equal(await check(token), bob);
  assert.equal(await check("wrong") ?? null, null);
  for (const [user, role] of [[ann, "authenticated"], [null, "anon"]]) {
    await assert.rejects(call(user, "reset_user($1)", [token], role), /permission denied/);
    await assert.rejects(call(user, "finish_reset($1)", [bob], role), /permission denied/);
  }
  await db.exec("update private.password_resets set expires_at = now() - interval '1 second'");
  assert.equal(await check(token) ?? null, null);
  await db.exec("update private.password_resets set expires_at = now() + interval '1 hour'");
  await call(null, "finish_reset($1)", [bob], "service_role");
  assert.equal(await check(token) ?? null, null);
});

test("removing all players leaves the games, but refuses once a picked game has started", async () => {
  await db.exec("alter table games disable trigger user; update games set kickoff = now() - interval '1 minute'; alter table games enable trigger user");
  await assert.rejects(db.exec(sqlFile("remove-all-players.sql")), /Nothing was deleted/);
  await db.exec("rollback; alter table games disable trigger user; update games set kickoff = now() + interval '1 hour'; alter table games enable trigger user");
  await db.exec(sqlFile("remove-all-players.sql"));
  for (const table of ["auth.users", "members", "leagues", "picks", "profiles", "pick_log", "private.league_codes"]) {
    assert.equal(Number((await one(`select count(*) as n from ${table}`)).n), 0, table);
  }
  assert.equal(Number((await one("select count(*) as n from games")).n), 1);
  const again = await addAccount("Ann"); // the name is free, and everything still works
  await call(again, "create_league('Fresh start')");
});
