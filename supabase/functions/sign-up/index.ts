// Creates an account, or sets a new password from a reset link.
// This runs on Supabase, not in the browser, because only the secret key can do either.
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

// "(555) 555-0100" becomes "+15555550100". A number with no country code is American.
function cleanPhone(text: string) {
  const digits = text.replace(/\D/g, "");
  if (text.trim().startsWith("+")) return "+" + digits;
  return digits.length === 10 ? "+1" + digits : "+" + digits;
}

async function resetPassword(token: string, password: string) {
  const { data: userId, error } = await admin.rpc("reset_user", { p_token: token });
  if (error) {
    console.error(error);
    return reply(500, { error: "Couldn't check that link. Please try again." });
  }
  if (!userId) {
    return reply(403, { error: "That link has expired or was already used. Ask for a new one." });
  }
  const { error: saveError } = await admin.auth.admin.updateUserById(userId, { password });
  if (saveError?.code === "weak_password") return reply(400, { error: "Please pick a stronger password." });
  if (saveError) {
    console.error(saveError);
    return reply(500, { error: "Couldn't save the new password. Please try again." });
  }
  const { error: finishError } = await admin.rpc("finish_reset", { p_user: userId });
  if (finishError) console.error(finishError); // the link still expires by itself
  return reply(200, { ok: true });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });

  const body = await request.json().catch(() => null);
  const password = String(body?.password ?? "");
  if (password.length < 8) {
    return reply(400, { error: "Passwords need at least 8 characters." });
  }
  if (body?.reset) return await resetPassword(String(body.reset), password);

  const username = String(body?.username ?? "").trim();
  const email = String(body?.email ?? "").trim();
  const phone = cleanPhone(String(body?.phone ?? ""));
  if (!/^[A-Za-z0-9_-]{3,20}$/.test(username)) {
    return reply(400, { error: "Usernames are 3 to 20 letters, numbers, dashes or underscores." });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) {
    return reply(400, { error: "Please check your email address." });
  }
  if (!/^\+\d{10,15}$/.test(phone)) {
    return reply(400, { error: "Please check your phone number, including the area code." });
  }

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

  const { error: profileError } = await admin.from("profiles")
    .insert({ user_id: data.user.id, username, email, phone });
  if (profileError) {
    // Free the username so they can try again
    await admin.auth.admin.deleteUser(data.user.id);
    if (profileError.code === "23505") {
      return reply(409, { error: "There's already an account with that email. Try Forgot password." });
    }
    console.error(profileError);
    return reply(500, { error: "Couldn't create the account. Please try again." });
  }
  return reply(200, { ok: true });
});
