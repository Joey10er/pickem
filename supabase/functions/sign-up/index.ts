// Creates an account from a username, password and invite code, and joins the league.
// This runs on Supabase, not in the browser, so the invite code stays secret.
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*, authorization, x-client-info, apikey, content-type",
};

function reply(status: number, body: unknown) {
  return Response.json(body, { status, headers: cors });
}

const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  secretKeys.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });

  const body = await request.json().catch(() => null);
  const username = String(body?.username ?? "").trim();
  const password = String(body?.password ?? "");

  const inviteCode = Deno.env.get("INVITE_CODE");
  if (!inviteCode) return reply(500, { error: "Sign-ups aren't set up yet." });
  if (body?.invite !== inviteCode) return reply(403, { error: "That invite code isn't right." });
  if (!/^[A-Za-z0-9_-]{3,20}$/.test(username)) {
    return reply(400, { error: "Usernames are 3 to 20 letters, numbers, dashes or underscores." });
  }
  if (password.length < 8) {
    return reply(400, { error: "Passwords need at least 8 characters." });
  }

  // One league for now. When there are more, the invite code will pick the league.
  const { data: league } = await admin
    .from("leagues").select("id").order("created_at").limit(1).maybeSingle();
  if (!league) return reply(500, { error: "The league isn't set up yet." });

  const { data, error } = await admin.auth.admin.createUser({
    email: username.toLowerCase() + "@pickem.invalid", // must match app.js
    password,
    email_confirm: true, // it isn't a real address, so there's nothing to confirm
    user_metadata: { username },
  });
  if (error?.code === "email_exists") return reply(409, { error: "That username is taken." });
  if (error?.code === "weak_password") {
    return reply(400, { error: "Please pick a stronger password." });
  }
  if (error) {
    console.error(error);
    return reply(500, { error: "Couldn't create the account. Please try again." });
  }

  const { error: joinError } = await admin.from("members").insert({
    league_id: league.id,
    user_id: data.user.id,
    display_name: username,
  });
  if (joinError) {
    console.error(joinError);
    // Free the username so they can try again
    await admin.auth.admin.deleteUser(data.user.id);
    return reply(500, { error: "Couldn't join the league. Please try again." });
  }
  return reply(200, { ok: true });
});
