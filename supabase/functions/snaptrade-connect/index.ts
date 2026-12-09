// supabase/functions/snaptrade-connect/index.ts
//
// Returns a redirect URL to SnapTrade's hosted Connection Portal, where
// the user logs into their real brokerage directly (OAuth-style) — we
// never see or touch their brokerage credentials.
//
// First call for a given user registers them with SnapTrade (one-time;
// the returned `userSecret` is stored in `snaptrade_users` and reused for
// every future request), then every call generates a fresh login link.
//
// Deploy with:
//   supabase functions deploy snaptrade-connect
// Secrets (from your SnapTrade dashboard, dashboard.snaptrade.com):
//   supabase secrets set SNAPTRADE_CLIENT_ID=your-client-id
//   supabase secrets set SNAPTRADE_CONSUMER_KEY=your-consumer-key
//
// This is a STUB with the real control flow in place, but response shapes
// should be checked against current docs (https://docs.snaptrade.com)
// before going live — confirm `registerUser` and `login` still return
// `userSecret` / `redirectURI` under those exact keys.

import { createClient } from "npm:@supabase/supabase-js@2";
import { snapTradeRequest, corsHeadersFor, json as jsonBase } from "../_shared/snaptrade.ts";
import { rateLimit, clientIp, readJson, str, optionalUuid, isUuid, errorResponse, requirePro } from "../_shared/security.ts";

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  const json = (body: unknown, status = 200) => jsonBase(body, status, cors);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    await rateLimit("st-connect-ip", clientIp(req), 20, 60);
    const authHeader = req.headers.get("Authorization") ?? "";
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return json({ error: "Not authenticated." }, 401);

    // snaptrade_users has NO row-level-security policies at all, by
    // design (see supabase-migrations/snaptrade.sql) — it holds a bearer
    // credential for the SnapTrade API and must never be reachable with
    // a user's own JWT, only from trusted server-side code using the
    // service role key, which bypasses RLS entirely.
    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    await rateLimit("st-connect-user", user.id, 10, 300);
    await requirePro(supabase);

    const body = await readJson(req, 2048).catch(() => ({} as Record<string, unknown>));
    const broker = body.broker == null || body.broker === "" ? undefined : str(body.broker, "broker", { max: 50, pattern: /^[A-Za-z0-9_-]+$/ });
    const reconnectAuthorizationId = body.reconnectAuthorizationId == null || body.reconnectAuthorizationId === ""
      ? undefined : str(body.reconnectAuthorizationId, "reconnectAuthorizationId", { max: 64, pattern: /^[A-Za-z0-9_-]+$/ });

    // 1) Look up (or create) this user's SnapTrade registration. The
    //    SnapTrade userId is our Supabase user id — SnapTrade just needs
    //    something unique and stable per user, it doesn't have to be an
    //    email.
    const { data: existing, error: fetchError } = await supabaseAdmin
      .from("snaptrade_users")
      .select("snaptrade_user_id, snaptrade_user_secret")
      .eq("user_id", user.id)
      .maybeSingle();
    if (fetchError) { console.error(fetchError); return json({ error: "Lookup failed." }, 500); }

    let snaptradeUserId = existing?.snaptrade_user_id;
    let snaptradeUserSecret = existing?.snaptrade_user_secret;

    if (!snaptradeUserId || !snaptradeUserSecret) {
      snaptradeUserId = user.id;
      let registerRes: { userId: string; userSecret: string };
      try {
        registerRes = await snapTradeRequest("POST", "/snapTrade/registerUser", {
          body: { userId: snaptradeUserId },
        }) as { userId: string; userSecret: string };
      } catch (registerErr) {
        // This happens if a previous attempt registered the user with
        // SnapTrade but crashed/errored before the userSecret was saved
        // to our own table — SnapTrade then refuses to re-register the
        // same userId, and we have no way to recover the original
        // secret (it's only ever returned once, at creation). The only
        // way out is to delete the orphaned SnapTrade user and recreate
        // it, which also means any brokerage connections made under
        // that orphaned registration are lost and must be reconnected.
        const message = (registerErr as Error).message || "";
        if (!/already exist/i.test(message)) throw registerErr;

        await snapTradeRequest("DELETE", "/snapTrade/deleteUser", {
          query: { userId: snaptradeUserId },
        });
        registerRes = await snapTradeRequest("POST", "/snapTrade/registerUser", {
          body: { userId: snaptradeUserId },
        }) as { userId: string; userSecret: string };
      }

      snaptradeUserSecret = registerRes.userSecret;

      const { error: insertError } = await supabaseAdmin.from("snaptrade_users").upsert({
        user_id: user.id,
        snaptrade_user_id: snaptradeUserId,
        snaptrade_user_secret: snaptradeUserSecret,
      });
      if (insertError) { console.error(insertError); return json({ error: "Could not save the registration." }, 500); }
    }

    // 2) Generate a fresh Connection Portal login link. Each link is
    //    single-use and short-lived, so this is always called on demand
    //    rather than cached.
    const loginRes = await snapTradeRequest("POST", "/snapTrade/login", {
      body: {
        userId: snaptradeUserId,
        userSecret: snaptradeUserSecret,
        broker: broker || undefined,
        reconnect: reconnectAuthorizationId || undefined,
        customRedirect: Deno.env.get("SNAPTRADE_REDIRECT_URL") || undefined,
      },
    }) as { redirectURI: string };

    return json({ redirectURI: loginRes.redirectURI });
  } catch (err) {
    return errorResponse(err, cors);
  }
});
