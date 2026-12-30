// A throwaway Postgres database on this computer, set up like a new Supabase
// project: the same roles, the same auth.uid(), and wide-open default grants
// (so the tests prove schema.sql closes them).
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

export const sqlFile = (name) => readFileSync(new URL(`../supabase/${name}`, import.meta.url), "utf8");

// The last part of this file needs extensions that only Supabase has
export const automationSql = () =>
  sqlFile("automation-and-standings.sql").split("-- ---------- Schedule ----------")[0] + "commit;";

export async function newDatabase() {
  const db = await PGlite.create();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create role authenticator noinherit login;
    grant anon, authenticated, service_role to authenticator;
    create schema auth;
    grant usage on schema auth to anon, authenticated, service_role;
    create table auth.users (
      id uuid primary key default gen_random_uuid(), email text unique, encrypted_password text,
      created_at timestamptz default now()
    );
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  await db.exec(sqlFile("schema.sql"));
  await db.exec(automationSql());
  await db.exec(sqlFile("photos.sql"));
  await db.exec(sqlFile("leagues.sql"));
  // A league from before any test's games
  await db.exec("insert into leagues (name, created_at) values ('Test league', now() - interval '1 year')");
  return db;
}

// Runs one query the way the Supabase API would for this user and role
export async function asUser(db, userId, sql, params = [], role = "authenticated") {
  await db.exec(`set session authorization authenticator; set role ${role};`);
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? ""]);
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec("reset role; set session authorization postgres; select set_config('request.jwt.claim.sub', '', false);");
  }
}
