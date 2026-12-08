// supabase/functions/snaptrade-disconnect/index.ts
//
// Two modes, chosen by what's in the request body:
//   { accountId: "<snaptrade_accounts.id>" } -> removes just that account
//     row locally. SnapTrade has no per-account delete; the underlying
//     brokerage authorization stays live on their side until the user
//     fully disconnects, so this is a "hide it in our UI" operation.
//   { fullDisconnect: true } -> calls SnapTrade's deleteUser, which
//     revokes every brokerage authorization for this user and wipes
//     their data on SnapTrade's side, then removes our local rows.
//
// Deploy with:
//   supabase functions deploy snaptrade-disconnect

import { createClient } from "npm:@supabase/supabase-js@2";
import { snapTradeRequest, corsHeadersFor, json as jsonBase } from "../_shared/snaptrade.ts";
import { rateLimit, clientIp, readJson, str, optionalUuid, isUuid, errorResponse, HttpError } from "../_shared/security.ts";

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  const json = (body: unknown, status = 200) => jsonBase(body, status, cors);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    await rateLimit("st-disc-ip", clientIp(req), 20, 60);
    const authHeader = req.headers.get("Authorization") ?? "";
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return json({ error: "Not authenticated." }, 401);

    // snaptrade_users has NO row-level-security policies (it holds a
    // bearer credential for the SnapTrade API) — only the service role
    // can read/write it, never a user's own JWT.
    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    await rateLimit("st-disc-user", user.id, 10, 300);

    const body = await readJson(req, 1024).catch(() => ({} as Record<string, unknown>));
    const fullDisconnect = body.fullDisconnect === true;
    const accountId = body.accountId == null ? undefined : (isUuid(body.accountId) ? body.accountId : (() => { throw new HttpError(400, "accountId is invalid."); })());

    if (fullDisconnect) {
      const { data: snapUser, error: fetchError } = await supabaseAdmin
        .from("snaptrade_users")
        .select("snaptrade_user_id")
        .eq("user_id", user.id)
        .maybeSingle();
      if (fetchError) { console.error(fetchError); return json({ error: "Lookup failed." }, 500); }

      if (snapUser) {
        await snapTradeRequest("DELETE", "/snapTrade/deleteUser", {
          query: { userId: snapUser.snaptrade_user_id },
        });
      }

      await supabase.from("snaptrade_accounts").delete().eq("user_id", user.id);
      const { error: deleteUserRowError } = await supabaseAdmin.from("snaptrade_users").delete().eq("user_id", user.id);
      if (deleteUserRowError) { console.error(deleteUserRowError); return json({ error: "Could not remove the connection." }, 500); }

      return json({ ok: true });
    }

    if (!accountId) return json({ error: "accountId or fullDisconnect is required." }, 400);

    const { error: deleteError } = await supabase
      .from("snaptrade_accounts")
      .delete()
      .eq("id", accountId)
      .eq("user_id", user.id);
    if (deleteError) { console.error(deleteError); return json({ error: "Could not remove the account." }, 500); }

    return json({ ok: true });
  } catch (err) {
    return errorResponse(err, cors);
  }
});
