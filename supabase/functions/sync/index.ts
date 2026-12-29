// Pulls NFL lines, schedule changes and final scores from The Odds API.
// The database decides what's due and saves the reply (automation-and-standings.sql).
// It answers "nothing" unless a pull is due, so it's safe for anyone to call.
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  secretKeys.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

// Errors never include the web address, because the key is in it
async function odds(path: string, settings: Record<string, string> = {}) {
  const key = Deno.env.get("ODDS_API_KEY")?.trim();
  if (!key) throw new Error("The ODDS_API_KEY secret isn't set.");
  const query = new URLSearchParams({ ...settings, apiKey: key });
  const response = await fetch(
    `https://api.the-odds-api.com/v4/sports/americanfootball_nfl/${path}?${query}`,
    { signal: AbortSignal.timeout(20000) },
  ).catch(() => {
    throw new Error(`Couldn't reach The Odds API for ${path}.`);
  });
  if (!response.ok) throw new Error(`The Odds API answered ${response.status} for ${path}.`);
  return await response.json();
}

async function pull(task: string) {
  if (task === "scores") return { scores: await odds("scores", { daysFrom: "3" }) };
  if (task === "schedule") return { events: await odds("events") };
  return {
    events: await odds("events"),
    odds: await odds("odds", { regions: "us", markets: "spreads,totals", oddsFormat: "american" }),
  };
}

Deno.serve(async () => {
  const { data: task, error } = await admin.rpc("sync_claim");
  if (error) {
    console.error(error);
    return Response.json({ error: "Couldn't ask the database what's due." }, { status: 500 });
  }
  if (!task) return Response.json({ task: "nothing" });

  try {
    const { error } = await admin.rpc("sync_save", { p_task: task, p_reply: await pull(task) });
    if (error) throw new Error(error.message);
    return Response.json({ task, ok: true });
  } catch (error) {
    const message = (error as Error).message;
    console.error(task, message);
    await admin.rpc("sync_fail", { p_task: task, p_error: message });
    return Response.json({ task, error: message }, { status: 502 });
  }
});
