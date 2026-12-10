import { supabase } from "./supabaseClient";
import { EMOTION_RATINGS_KEY } from "./lib/dailyReview";
import {
  LIMITS, RATE, throttle, ValidationError,
  sanitizeText, sanitizeLine, sanitizeOptional, sanitizeSearchTerm,
  assertUuid, assertUuidList, isUuid,
  validateNumber, validateEnum, validateDateString, validateUsername, validateAge,
  safeImageSrc, safeHttpUrl, validateImageFile,
} from "./lib/security";

/* ---------- input hardening helpers (OWASP A03/A04) ----------
   Every write below goes through these so malformed or oversized input is
   rejected BEFORE it reaches the API. The database enforces the same limits
   (supabase-migrations/security_hardening.sql) because the browser can be
   bypassed. Free text is cleaned (control/invisible chars, length) but not
   HTML-encoded: React escapes on render, and encoding here would corrupt data. */
const requireText = (v, label, max) => {
  const t = sanitizeText(v, { max });
  if (!t) throw new ValidationError(`${label} can't be empty.`);
  return t;
};
const strArray = (arr, { maxItems = 50, maxLen = 100 } = {}) =>
  (Array.isArray(arr) ? arr : []).slice(0, maxItems).map((x) => sanitizeLine(x, maxLen)).filter(Boolean);
const imageList = (arr, max = 10) =>
  (Array.isArray(arr) ? arr : []).slice(0, max).map(safeImageSrc).filter(Boolean);

/* ---------- mapping: DB (snake_case) <-> app (camelCase) ---------- */
const tradeFromDB = (r) => ({
  id: r.id,
  date: r.date,
  asset: r.asset,
  direction: r.direction,
  entry: Number(r.entry),
  exit: Number(r.exit),
  lots: Number(r.lots),
  fees: Number(r.fees),
  setup: r.setup,
  session: r.session,
  status: r.status,
  pnl: Number(r.pnl),
  riskAmount: r.risk_amount == null ? null : Number(r.risk_amount),
  holdingMinutes: r.holding_minutes ?? 0,
  challengeId: r.challenge_id,
  accountId: r.account_id,
  screenshot: r.screenshot,
  screenshots: (r.screenshots && r.screenshots.length ? r.screenshots : (r.screenshot ? [r.screenshot] : [])),
  notes: r.notes ?? "",
  emotion: r.emotion || "Neutral",
  setupGrade: r.setup_grade || "A",
  checklist: {
    setupConfirmed: !!r.checklist_setup_confirmed,
    riskSized: !!r.checklist_risk_sized,
    newsChecked: !!r.checklist_news_checked,
  },
});

const tradeToDB = (t, userId) => {
  assertUuid(userId, "user id");
  const shots = imageList(t.screenshots?.length ? t.screenshots : (t.screenshot ? [t.screenshot] : []), 6);
  const money = (v, label) => validateNumber(v, { min: -1e9, max: 1e9, label });
  return {
    user_id: userId,
    date: validateDateString(t.date, "Trade date"),
    asset: requireText(t.asset, "Asset", 30),
    direction: validateEnum(t.direction, ["Long", "Short"], "Direction"),
    entry: money(t.entry, "Entry"),
    exit: money(t.exit, "Exit"),
    lots: validateNumber(t.lots, { min: 0, max: 1e7, label: "Lots" }),
    fees: money(t.fees ?? 0, "Fees"),
    setup: sanitizeLine(t.setup, 60),
    session: sanitizeLine(t.session, 30),
    status: validateEnum(t.status, ["Win", "Loss", "BE"], "Status"),
    pnl: money(t.pnl, "P&L"),
    risk_amount: validateNumber(t.riskAmount, { min: 0, max: 1e9, label: "Risk amount", allowNull: true }),
    holding_minutes: validateNumber(t.holdingMinutes || 0, { min: 0, max: 5_000_000, label: "Holding time" }),
    challenge_id: t.challengeId ? assertUuid(t.challengeId, "challenge id") : null,
    account_id: t.accountId ? assertUuid(t.accountId, "account id") : null,
    screenshot: shots[0] || null,
    screenshots: shots,
    notes: sanitizeText(t.notes, { max: LIMITS.note }),
    emotion: sanitizeLine(t.emotion || "Neutral", 30),
    setup_grade: sanitizeLine(t.setupGrade || "A", 5),
    checklist_setup_confirmed: !!t.checklist?.setupConfirmed,
    checklist_risk_sized: !!t.checklist?.riskSized,
    checklist_news_checked: !!t.checklist?.newsChecked,
  };
};

const challengeFromDB = (r) => ({
  id: r.id,
  firm: r.firm,
  phase: r.phase,
  stage: r.stage,
  accountSize: Number(r.account_size),
  profitTargetPct: Number(r.profit_target_pct),
  maxDailyLossPct: Number(r.max_daily_loss_pct),
  maxTotalLossPct: Number(r.max_total_loss_pct),
  minTradingDays: r.min_trading_days,
  startDate: r.start_date,
  profitSplitPct: r.profit_split_pct != null ? Number(r.profit_split_pct) : undefined,
  lastPayoutNetProfit: r.last_payout_net_profit != null ? Number(r.last_payout_net_profit) : undefined,
  payoutHistory: r.payout_history || [],
});

const challengeToDB = (c, userId) => {
  assertUuid(userId, "user id");
  const pct = (v, label) => validateNumber(v, { min: 0, max: 1000, label });
  return {
    user_id: userId,
    firm: requireText(c.firm, "Firm", 80),
    phase: sanitizeLine(c.phase, 40),
    stage: sanitizeLine(c.stage, 40),
    account_size: validateNumber(c.accountSize, { min: 0, max: 1e10, label: "Account size" }),
    profit_target_pct: pct(c.profitTargetPct, "Profit target"),
    max_daily_loss_pct: pct(c.maxDailyLossPct, "Max daily loss"),
    max_total_loss_pct: pct(c.maxTotalLossPct, "Max total loss"),
    min_trading_days: validateNumber(c.minTradingDays ?? 0, { min: 0, max: 3650, label: "Minimum trading days" }),
    duration_days: 0,
    start_date: validateDateString(c.startDate, "Start date"),
    profit_split_pct: validateNumber(c.profitSplitPct ?? null, { min: 0, max: 100, label: "Profit split", allowNull: true }),
    last_payout_net_profit: validateNumber(c.lastPayoutNetProfit ?? null, { min: -1e10, max: 1e10, label: "Last payout", allowNull: true }),
    payout_history: Array.isArray(c.payoutHistory) ? c.payoutHistory.slice(0, 500) : [],
  };
};

/* ---------- economic calendar (Forex Factory, via edge function proxy) ---------- */
export async function fetchEconomicEvents() {
  const { data, error } = await supabase.functions.invoke("econ-calendar", { method: "GET" });
  if (error) throw error;
  return { events: data?.events || [], failedUrls: data?.failedUrls || [] };
}

/* ---------- macro & sentiment (COT positioning, FRED macro series, MyFxBook retail sentiment) ---------- */

// supabase.functions.invoke() collapses any non-2xx response into a
// generic "Edge Function returned a non-2xx status code" error and
// discards the actual JSON body our functions return (which includes the
// real, useful message — e.g. "FRED_API_KEY is not configured..."). This
// pulls that real body back out via the error's `context` (the raw
// Response), falling back to the generic message only if that fails.
async function unwrapFunctionError(error) {
  try {
    const body = await error?.context?.json?.();
    if (body?.error) return new Error(body.error);
  } catch {}
  return error;
}

export async function fetchCotPositioning() {
  const { data, error } = await supabase.functions.invoke("cot-positioning", { method: "GET" });
  if (error) throw await unwrapFunctionError(error);
  return { instruments: data?.instruments || [], cachedAt: data?.cachedAt || null, failedIds: data?.failedIds || [] };
}

export async function fetchMacroIndicators() {
  const { data, error } = await supabase.functions.invoke("macro-indicators", { method: "GET" });
  if (error) throw await unwrapFunctionError(error);
  return { series: data?.series || [], cachedAt: data?.cachedAt || null, failedIds: data?.failedIds || [] };
}

export async function fetchRetailSentiment() {
  const { data, error } = await supabase.functions.invoke("retail-sentiment", { method: "GET" });
  if (error) throw await unwrapFunctionError(error);
  return { symbols: data?.symbols || [], cachedAt: data?.cachedAt || null };
}

// Month-end closes for one pair (ECB reference rates, via the fx-seasonality
// edge function). Responses are cached per pair for 30 minutes in memory —
// the underlying data only changes once per working day — and the server
// caches the full history for 6h. Pass { force: true } to bypass.
const FX_CACHE_TTL_MS = 30 * 60 * 1000;
const fxSeasonalityCache = new Map();

export async function fetchFxSeasonality(pair, { force = false } = {}) {
  const hit = fxSeasonalityCache.get(pair);
  if (!force && hit && Date.now() - hit.at < FX_CACHE_TTL_MS) return hit.data;
  const { data, error } = await supabase.functions.invoke(`fx-seasonality?pair=${encodeURIComponent(pair)}`, { method: "GET" });
  if (error) {
    const err = await unwrapFunctionError(error);
    if (/failed to send a request/i.test(err?.message || "")) {
      throw new Error("Couldn't reach the fx-seasonality function. It may not be deployed yet (run: supabase functions deploy fx-seasonality) or the request was blocked by the network.");
    }
    throw err;
  }
  if (data?.error) throw new Error(data.error);
  if (!data || !Array.isArray(data.closes) || data.closes.length === 0) {
    throw new Error("The data provider returned no history for this pair.");
  }
  fxSeasonalityCache.set(pair, { at: Date.now(), data });
  return data;
}

/* ---------- pre-market checklist (synced across devices) ---------- */
const ALL_ACCOUNTS_CHECKLIST_ID = "00000000-0000-0000-0000-000000000000";

export async function fetchChecklistState(userId, accountId, dateISO) {
  const { data, error } = await supabase
    .from("checklist_completions")
    .select("checked_items")
    .eq("user_id", userId)
    .eq("account_id", accountId || ALL_ACCOUNTS_CHECKLIST_ID)
    .eq("checklist_date", dateISO)
    .maybeSingle();
  if (error) throw error;
  return data?.checked_items || {};
}

export async function saveChecklistState(userId, accountId, dateISO, checkedItems) {
  const { error } = await supabase
    .from("checklist_completions")
    .upsert(
      {
        user_id: userId,
        account_id: accountId || ALL_ACCOUNTS_CHECKLIST_ID,
        checklist_date: dateISO,
        checked_items: checkedItems,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id,account_id,checklist_date" }
    );
  if (error) throw error;
}

/* ---------- trades ---------- */
export async function fetchTrades() {
  const { data, error } = await supabase.from("trades").select("*").order("date", { ascending: false });
  if (error) throw error;
  return data.map(tradeFromDB);
}

export async function insertTrade(trade, userId) {
  const { data, error } = await supabase.from("trades").insert(tradeToDB(trade, userId)).select().single();
  if (error) throw error;
  return tradeFromDB(data);
}

export async function updateTradeDB(trade, userId) {
  const { data, error } = await supabase.from("trades").update(tradeToDB(trade, userId)).eq("id", trade.id).select().single();
  if (error) throw error;
  return tradeFromDB(data);
}

export async function deleteTradeDB(id) {
  const { error } = await supabase.from("trades").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- challenges ---------- */
export async function fetchChallenges() {
  const { data, error } = await supabase.from("challenges").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data.map(challengeFromDB);
}

export async function insertChallenge(challenge, userId) {
  const { data, error } = await supabase.from("challenges").insert(challengeToDB(challenge, userId)).select().single();
  if (error) throw error;
  return challengeFromDB(data);
}

export async function updateChallengeDB(challenge, userId) {
  const { data, error } = await supabase.from("challenges").update(challengeToDB(challenge, userId)).eq("id", challenge.id).select().single();
  if (error) throw error;
  return challengeFromDB(data);
}

export async function deleteChallengeDB(id) {
  const { error } = await supabase.from("challenges").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- profile (username + age, set once during onboarding) ---------- */
export async function fetchProfile(userId) {
  const { data, error } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
  if (error) throw error;
  return data; // null if no profile yet -> triggers onboarding
}

export async function createProfile(userId, username, age) {
  assertUuid(userId, "user id");
  const { data, error } = await supabase.from("profiles").insert({ id: userId, username: validateUsername(username), age: validateAge(age) }).select().single();
  if (error) throw error;
  return data;
}

export async function updateProfileUsername(userId, username) {
  assertUuid(userId, "user id");
  const { data, error } = await supabase.from("profiles").update({ username: validateUsername(username) }).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

export async function fetchProfileById(userId) {
  const { data, error } = await supabase.from("profiles").select("*").eq("id", userId).maybeSingle();
  if (error) throw error;
  return data;
}

// Bulk lookup used to attach current avatars/usernames to chat messages and
// forum posts, which only store a denormalized username snapshot at send
// time — not a live-updating avatar reference.
export async function fetchProfilesByIds(userIds) {
  const ids = [...new Set(userIds)].filter(Boolean);
  if (ids.length === 0) return {};
  const { data, error } = await supabase.from("profiles").select("id, username, avatar_url, is_admin").in("id", ids);
  if (error) throw error;
  return Object.fromEntries(data.map((p) => [p.id, p]));
}

export async function updateProfileDetails(userId, { bio, avatarUrl }) {
  assertUuid(userId, "user id");
  throttle("profile:update", RATE.write);
  const patch = {};
  if (bio !== undefined) patch.bio = sanitizeText(bio, { max: LIMITS.bio });
  if (avatarUrl !== undefined) {
    const url = avatarUrl === null ? null : safeHttpUrl(avatarUrl);
    if (avatarUrl !== null && !url) throw new ValidationError("Invalid avatar URL.");
    patch.avatar_url = url;
  }
  const { data, error } = await supabase.from("profiles").update(patch).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

export async function uploadAvatar(file, userId) {
  assertUuid(userId, "user id");
  throttle("upload", RATE.upload);
  const { ext, type } = await validateImageFile(file, { maxBytes: 5 * 1024 * 1024 });
  const path = `${userId}/${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from("avatars").upload(path, file, { upsert: true, contentType: type });
  if (error) throw error;
  const { data } = supabase.storage.from("avatars").getPublicUrl(path);
  return data.publicUrl;
}

export async function fetchPublicPostCount(userId) {
  const { count, error } = await supabase.from("forum_posts").select("id", { count: "exact", head: true }).eq("user_id", userId);
  if (error) throw error;
  return count || 0;
}

export async function fetchOwnStats(userId) {
  const [tradesRes, postsRes] = await Promise.all([
    supabase.from("trades").select("id", { count: "exact", head: true }).eq("user_id", userId),
    supabase.from("forum_posts").select("id", { count: "exact", head: true }).eq("user_id", userId),
  ]);
  if (tradesRes.error) throw tradesRes.error;
  if (postsRes.error) throw postsRes.error;
  return { tradeCount: tradesRes.count || 0, postCount: postsRes.count || 0 };
}

/* ---------- friendships ---------- */
export async function fetchFriendship(userId, otherId) {
  assertUuidList([userId, otherId]); // interpolated into a raw .or() filter below
  const { data, error } = await supabase
    .from("friendships")
    .select("*")
    .or(`and(requester_id.eq.${userId},addressee_id.eq.${otherId}),and(requester_id.eq.${otherId},addressee_id.eq.${userId})`)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function sendFriendRequest(userId, otherId) {
  assertUuidList([userId, otherId]);
  throttle("friend:request", RATE.social);
  const { data, error } = await supabase
    .from("friendships")
    .insert({ requester_id: userId, addressee_id: otherId, status: "pending" })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function acceptFriendRequest(id, accepterUsername) {
  const { data, error } = await supabase.from("friendships").update({ status: "accepted" }).eq("id", id).select().single();
  if (error) throw error;
  if (accepterUsername) {
    createNotification(data.requester_id, "friend_accepted", data.addressee_id, accepterUsername, {}).catch(() => {});
  }
  return data;
}

export async function removeFriendship(id) {
  const { error } = await supabase.from("friendships").delete().eq("id", id);
  if (error) throw error;
}

// All accepted friendships this user is part of (either side), with the
// other person's profile attached — powers the Friends page list.
export async function fetchFriends(userId) {
  assertUuid(userId, "user id");
  const { data, error } = await supabase
    .from("friendships")
    .select("*")
    .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`)
    .eq("status", "accepted")
    .order("created_at", { ascending: false });
  if (error) throw error;
  const withProfiles = await Promise.all(
    data.map(async (f) => {
      const otherId = f.requester_id === userId ? f.addressee_id : f.requester_id;
      const { data: p } = await supabase.from("profiles").select("*").eq("id", otherId).maybeSingle();
      return { friendshipId: f.id, since: f.created_at, otherId, profile: p };
    })
  );
  return withProfiles.filter((f) => f.profile);
}

// Incoming pending friend requests, with the requester's profile attached.
export async function fetchPendingFriendRequests(userId) {
  const { data, error } = await supabase
    .from("friendships")
    .select("*")
    .eq("addressee_id", userId)
    .eq("status", "pending")
    .order("created_at", { ascending: false });
  if (error) throw error;
  const withProfiles = await Promise.all(
    data.map(async (r) => {
      const { data: p } = await supabase.from("profiles").select("username, avatar_url").eq("id", r.requester_id).maybeSingle();
      return { ...r, requester: p };
    })
  );
  return withProfiles;
}

// Subscribes to new incoming friend requests for this user. Returns an unsubscribe function.
export function subscribeToFriendRequests(userId, onInsert) {
  const channel = supabase
    .channel(`friend_requests_${userId}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "friendships", filter: `addressee_id=eq.${userId}` },
      (payload) => onInsert(payload.new)
    )
    .subscribe();
  return () => supabase.removeChannel(channel);
}

/* ---------- direct messages ---------- */
export async function fetchDirectMessages(userId, otherId) {
  assertUuidList([userId, otherId]);
  const { data, error } = await supabase
    .from("direct_messages")
    .select("*")
    .or(`and(sender_id.eq.${userId},recipient_id.eq.${otherId}),and(sender_id.eq.${otherId},recipient_id.eq.${userId})`)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data;
}

export async function sendDirectMessage(senderId, recipientId, body, senderUsername, imageUrl = null) {
  assertUuidList([senderId, recipientId]);
  throttle("dm:send", RATE.message);
  body = sanitizeOptional(body, { max: LIMITS.dmBody });
  imageUrl = imageUrl ? safeHttpUrl(imageUrl) : null;
  if (!body && !imageUrl) throw new ValidationError("Message can't be empty.");
  const { data, error } = await supabase
    .from("direct_messages")
    .insert({ sender_id: senderId, recipient_id: recipientId, body, image_url: imageUrl })
    .select()
    .single();
  if (error) throw error;
  if (senderUsername) {
    createNotification(recipientId, "message", senderId, senderUsername, { body: (body || "Sent a photo").slice(0, 140) }).catch(() => {});
  }
  return data;
}

export async function uploadDmImage(file, senderId) {
  assertUuid(senderId, "user id");
  throttle("upload", RATE.upload);
  const { ext, type } = await validateImageFile(file, { maxBytes: 8 * 1024 * 1024 });
  const path = `${senderId}/${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from("dm-attachments").upload(path, file, { contentType: type });
  if (error) throw error;
  const { data } = supabase.storage.from("dm-attachments").getPublicUrl(path);
  return data.publicUrl;
}

// Soft-deletes a message so both sides see "Message deleted" instead of the content.
export async function deleteDirectMessage(messageId, senderId) {
  const { data, error } = await supabase
    .from("direct_messages")
    .update({ deleted: true, body: null, image_url: null })
    .eq("id", messageId)
    .eq("sender_id", senderId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

// Subscribes to incoming direct messages for this user. Returns an unsubscribe function.
//
// tag distinguishes concurrent subscribers (e.g. the sidebar's unread badge
// and an open MessageThread both listen for this user's incoming DMs at the
// same time). Supabase Realtime channels are singletons keyed by name —
// reusing one name for two independent .subscribe() calls throws "cannot
// add postgres_changes callbacks... after subscribe()", so each caller
// needs its own channel name even though they're watching the same table.
export function subscribeToDirectMessages(userId, onInsert, tag = "default") {
  const channel = supabase
    .channel(`dm_inbox_${userId}_${tag}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "direct_messages", filter: `recipient_id=eq.${userId}` },
      (payload) => onInsert(payload.new)
    )
    .subscribe();
  return () => supabase.removeChannel(channel);
}

// Distinct list of people this user has exchanged messages with, most recent first.
export async function fetchConversations(userId) {
  assertUuid(userId, "user id");
  const { data, error } = await supabase
    .from("direct_messages")
    .select("*")
    .or(`sender_id.eq.${userId},recipient_id.eq.${userId}`)
    .order("created_at", { ascending: false });
  if (error) throw error;
  const seen = new Map();
  for (const m of data) {
    const otherId = m.sender_id === userId ? m.recipient_id : m.sender_id;
    if (!seen.has(otherId)) seen.set(otherId, m);
  }
  return Array.from(seen.entries()).map(([otherId, lastMessage]) => ({ otherId, lastMessage }));
}

// Total unread DMs across every conversation — powers the sidebar badge.
export async function fetchUnreadMessageCount(userId) {
  const { count, error } = await supabase
    .from("direct_messages")
    .select("id", { count: "exact", head: true })
    .eq("recipient_id", userId)
    .is("read_at", null);
  if (error) throw error;
  return count || 0;
}

// Marks every unread message from one specific person as read — called
// when the user opens that conversation.
export async function markConversationRead(userId, otherId) {
  const { data, error } = await supabase
    .from("direct_messages")
    .update({ read_at: new Date().toISOString() })
    .eq("recipient_id", userId)
    .eq("sender_id", otherId)
    .is("read_at", null)
    .select("id");
  if (error) throw error;
  // Supabase doesn't error when RLS filters out every row a policy doesn't
  // cover — it just updates zero rows. That's indistinguishable from
  // "nothing was unread" unless we check, so surface it loudly in dev
  // rather than let the badge silently never clear again.
  if (import.meta.env.DEV && (!data || data.length === 0)) {
    console.warn(
      `markConversationRead: 0 rows updated for recipient=${userId} sender=${otherId}. ` +
      `If unread messages actually existed, check the direct_messages RLS UPDATE policy allows recipient_id = auth.uid().`
    );
  }
  return data || [];
}
export async function fetchForumPosts() {
  const { data, error } = await supabase.from("forum_posts").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data;
}

export async function insertForumPost(userId, username, title, body, imageUrl = null) {
  assertUuid(userId, "user id");
  throttle("forum:post", RATE.post);
  const row = {
    user_id: userId,
    username: sanitizeLine(username, LIMITS.username.max),
    title: requireText(title, "Title", LIMITS.title),
    body: requireText(body, "Post", LIMITS.postBody),
    image_url: imageUrl ? safeHttpUrl(imageUrl) : null,
  };
  const { data, error } = await supabase.from("forum_posts").insert(row).select().single();
  if (error) throw error;
  return data;
}

// Uploads an image file to the "forum-images" storage bucket and returns its public URL.
export async function uploadForumImage(file, userId) {
  assertUuid(userId, "user id");
  throttle("upload", RATE.upload);
  const { ext, type } = await validateImageFile(file, { maxBytes: 5 * 1024 * 1024 });
  const path = `${userId}/${Date.now()}-${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage.from("forum-images").upload(path, file, { contentType: type });
  if (error) throw error;
  const { data } = supabase.storage.from("forum-images").getPublicUrl(path);
  return data.publicUrl;
}

export async function deleteForumPost(id) {
  const { error } = await supabase.from("forum_posts").delete().eq("id", id);
  if (error) throw error;
}

export async function updateForumPost(id, title, body) {
  assertUuid(id, "post id");
  throttle("forum:edit", RATE.reply);
  const { data, error } = await supabase.from("forum_posts").update({ title: requireText(title, "Title", LIMITS.title), body: requireText(body, "Post", LIMITS.postBody), edited_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

export async function fetchForumReplies(postId) {
  const { data, error } = await supabase.from("forum_replies").select("*").eq("post_id", postId).order("created_at", { ascending: true });
  if (error) throw error;
  return data;
}

export async function insertForumReply(postId, userId, username, body, postOwnerId) {
  assertUuid(userId, "user id");
  throttle("forum:reply", RATE.reply);
  body = requireText(body, "Reply", LIMITS.replyBody);
  username = sanitizeLine(username, LIMITS.username.max);
  const { data, error } = await supabase.from("forum_replies").insert({ post_id: postId, user_id: userId, username, body }).select().single();
  if (error) throw error;
  if (postOwnerId && postOwnerId !== userId) {
    createNotification(postOwnerId, "reply", userId, username, { postId, body: body.slice(0, 140) }).catch(() => {});
  }
  return data;
}

export async function updateForumReply(id, body) {
  throttle("forum:edit", RATE.reply);
  body = requireText(body, "Reply", LIMITS.replyBody);
  const { data, error } = await supabase.from("forum_replies").update({ body, edited_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return data;
}

export async function deleteForumReply(id) {
  const { error } = await supabase.from("forum_replies").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- blocking & reporting ---------- */
export async function fetchBlockedUserIds(userId) {
  const { data, error } = await supabase.from("blocks").select("blocked_id").eq("blocker_id", userId);
  if (error) throw error;
  return data.map((r) => r.blocked_id);
}

export async function blockUser(blockerId, blockedId) {
  const { error } = await supabase.from("blocks").insert({ blocker_id: blockerId, blocked_id: blockedId });
  if (error) throw error;
}

export async function unblockUser(blockerId, blockedId) {
  const { error } = await supabase.from("blocks").delete().eq("blocker_id", blockerId).eq("blocked_id", blockedId);
  if (error) throw error;
}

export async function isUserBlocked(blockerId, blockedId) {
  const { data, error } = await supabase.from("blocks").select("blocker_id").eq("blocker_id", blockerId).eq("blocked_id", blockedId).maybeSingle();
  if (error) throw error;
  return !!data;
}

export async function submitReport(reporterId, targetType, targetId, reason) {
  assertUuid(reporterId, "user id");
  throttle("report", RATE.report);
  targetType = sanitizeLine(targetType, 30);
  reason = sanitizeText(reason, { max: LIMITS.reportReason });
  const { error } = await supabase.from("reports").insert({ reporter_id: reporterId, target_type: targetType, target_id: targetId, reason });
  if (error) throw error;
}

/* ---------- notifications (replies & messages) ---------- */
export async function createNotification(userId, type, fromUserId, fromUsername, extra = {}) {
  assertUuid(userId, "user id");
  throttle("notify", { limit: 60, windowMs: 60_000 });
  const { error } = await supabase.from("notifications").insert({
    user_id: userId, type: sanitizeLine(type, 30), from_user_id: fromUserId, from_username: sanitizeLine(fromUsername, LIMITS.username.max),
    post_id: extra.postId || null, body: sanitizeOptional(extra.body, { max: 300 }),
  });
  if (error) throw error;
}

export async function fetchNotifications(userId) {
  const { data, error } = await supabase.from("notifications").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(30);
  if (error) throw error;
  return data;
}

export async function markNotificationRead(id) {
  const { error } = await supabase.from("notifications").update({ read: true }).eq("id", id);
  if (error) throw error;
}

export async function markAllNotificationsRead(userId) {
  const { error } = await supabase.from("notifications").update({ read: true }).eq("user_id", userId).eq("read", false);
  if (error) throw error;
}

export function subscribeToNotifications(userId, onInsert) {
  const channel = supabase
    .channel(`notifications_${userId}`)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "notifications", filter: `user_id=eq.${userId}` }, (payload) => onInsert(payload.new))
    .subscribe();
  return () => supabase.removeChannel(channel);
}

/* ---------- live chat ---------- */
export async function fetchChatMessages() {
  const { data, error } = await supabase
    .from("chat_messages")
    .select("*")
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) throw error;
  return data;
}

export async function insertChatMessage(userId, username, body) {
  assertUuid(userId, "user id");
  throttle("chat:send", RATE.chat);
  body = requireText(body, "Message", LIMITS.chatBody);
  username = sanitizeLine(username, LIMITS.username.max);
  const { data, error } = await supabase
    .from("chat_messages")
    .insert({ user_id: userId, username, body })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// Subscribes to new chat messages in realtime. Returns an unsubscribe function.
export function subscribeToChatMessages(onInsert, onUpdate) {
  const channel = supabase
    .channel("chat_messages_realtime")
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "chat_messages" },
      (payload) => onInsert(payload.new)
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "chat_messages" },
      (payload) => onUpdate?.(payload.new)
    )
    .subscribe();
  return () => supabase.removeChannel(channel);
}

// Authors may edit within CHAT_EDIT_WINDOW_MS of posting. The database
// (RLS policy in supabase-migrations/chat_message_edit.sql) enforces this too.
export const CHAT_EDIT_WINDOW_MS = 3 * 60 * 1000;

export async function updateChatMessage(id, body) {
  throttle("chat:edit", RATE.chat);
  body = requireText(body, "Message", LIMITS.chatBody);
  const { data, error } = await supabase
    .from("chat_messages")
    .update({ body })
    .eq("id", id)
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Edit window has closed — messages can only be edited for 3 minutes.");
  return data;
}

export async function deleteChatMessage(id) {
  const { error } = await supabase.from("chat_messages").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- admin / moderation ---------- */

// IDs of every profile currently flagged as admin — used to show the admin badge next to a username.
export async function fetchAdminUserIds() {
  const { data, error } = await supabase.from("profiles").select("id").eq("is_admin", true);
  if (error) throw error;
  return data.map((r) => r.id);
}

// IDs of every profile currently flagged as a supporter.
export async function fetchSupporterUserIds() {
  const { data, error } = await supabase.from("profiles").select("id").eq("is_supporter", true);
  if (error) throw error;
  return data.map((r) => r.id);
}

// Whether the signed-in user is the app owner — the only account that can
// remove an admin or supporter role once granted. Enforced server-side too.
export async function amIOwner() {
  const { data, error } = await supabase.rpc("am_i_owner");
  if (error) throw error;
  return !!data;
}

// Full user list for the admin panel, most recently joined first.
export async function fetchAllProfilesAdmin() {
  const { data, error } = await supabase
    .from("profiles")
    .select("id, username, avatar_url, is_admin, is_supporter, plan, is_banned, ban_reason, timeout_until, created_at")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data;
}

export async function setUserAdmin(userId, isAdmin) {
  const { data, error } = await supabase.from("profiles").update({ is_admin: isAdmin }).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

export async function setUserPlan(userId, plan) {
  const { data, error } = await supabase.from("profiles").update({ plan }).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

export async function setUserSupporter(userId, isSupporter) {
  const { data, error } = await supabase.from("profiles").update({ is_supporter: isSupporter }).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

export async function banUser(userId, reason = "") {
  const { data, error } = await supabase
    .from("profiles")
    .update({ is_banned: true, ban_reason: reason || null, timeout_until: null })
    .eq("id", userId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function unbanUser(userId) {
  const { data, error } = await supabase
    .from("profiles")
    .update({ is_banned: false, ban_reason: null })
    .eq("id", userId)
    .select()
    .single();
  if (error) throw error;
  return data;
}

// durationMs = null clears an active timeout.
export async function timeoutUser(userId, durationMs) {
  const timeoutUntil = durationMs ? new Date(Date.now() + durationMs).toISOString() : null;
  const { data, error } = await supabase.from("profiles").update({ timeout_until: timeoutUntil }).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

export async function adminDeleteForumPost(id) {
  return deleteForumPost(id);
}

export async function adminDeleteForumReply(id) {
  return deleteForumReply(id);
}

export async function adminDeleteChatMessage(id) {
  return deleteChatMessage(id);
}

/* ---------- mentions ---------- */
const MENTION_REGEX = /@([a-zA-Z0-9_]{3,20})/g;

// Distinct @usernames referenced in a piece of text (order of first appearance).
export function extractMentions(text) {
  const matches = (text || "").match(MENTION_REGEX) || [];
  return [...new Set(matches.map((m) => m.slice(1)))];
}

export async function searchProfilesByUsername(query, limit = 8) {
  throttle("search:users", RATE.search);
  const q = sanitizeSearchTerm(query);
  if (!q) return [];
  limit = Math.min(Math.max(Number(limit) || 8, 1), 25);
  const { data, error } = await supabase
    .from("profiles")
    .select("id, username, avatar_url")
    .ilike("username", `%${q}%`)
    .limit(limit);
  if (error) throw error;
  return data;
}

export async function fetchProfilesByUsernames(usernames) {
  const names = (usernames || []).filter((u) => /^[A-Za-z0-9_]{3,20}$/.test(u)).slice(0, 25);
  if (!names.length) return [];
  const { data, error } = await supabase.from("profiles").select("id, username").in("username", names);
  if (error) throw error;
  return data;
}

// Looks for @username mentions in `text` and creates a "mention" notification
// for each matching, real user — skipping the author and anyone in excludeUserIds
// (e.g. the post owner, who already gets a separate "reply" notification).
export async function notifyMentions({ text, fromUserId, fromUsername, postId, excludeUserIds = [] }) {
  const usernames = extractMentions(text);
  if (!usernames.length) return;
  const matches = await fetchProfilesByUsernames(usernames).catch(() => []);
  const targets = matches.filter((p) => p.id !== fromUserId && !excludeUserIds.includes(p.id));
  await Promise.all(
    targets.map((p) =>
      createNotification(p.id, "mention", fromUserId, fromUsername, { postId: postId || null, body: (text || "").slice(0, 140) }).catch(() => {})
    )
  );
}

/* ---------- leaderboard (opt-in) ---------- */
export async function fetchLeaderboard(period = "week") {
  const { data, error } = await supabase.rpc("get_leaderboard", { period });
  if (error) throw error;
  return data || [];
}

export async function setLeaderboardOptIn(userId, optIn) {
  const { data, error } = await supabase.from("profiles").update({ leaderboard_opt_in: optIn }).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

/* ---------- reactions (👍 / 🔥 on posts & replies) ---------- */
export async function fetchReactions({ postIds = [], replyIds = [] }) {
  if (!postIds.length && !replyIds.length) return [];
  // IDs are interpolated into a raw PostgREST filter: accept only UUIDs or plain integers.
  const safeId = (v) => (isUuid(String(v)) || /^\d{1,18}$/.test(String(v)) ? String(v) : null);
  const pIds = postIds.map(safeId).filter(Boolean);
  const rIds = replyIds.map(safeId).filter(Boolean);
  if (!pIds.length && !rIds.length) return [];
  const clauses = [];
  if (pIds.length) clauses.push(`post_id.in.(${pIds.join(",")})`);
  if (rIds.length) clauses.push(`reply_id.in.(${rIds.join(",")})`);
  const { data, error } = await supabase.from("reactions").select("*").or(clauses.join(","));
  if (error) throw error;
  return data;
}

// Toggles the given emoji reaction for this user on a post or reply. Returns { action: "added" | "removed" }.
export async function toggleReaction({ postId = null, replyId = null, userId, emoji }) {
  assertUuid(userId, "user id");
  throttle("reaction", RATE.social);
  emoji = validateEnum(emoji, ["👍", "🔥"], "Reaction");
  let existingQuery = supabase.from("reactions").select("id").eq("user_id", userId).eq("emoji", emoji);
  existingQuery = postId ? existingQuery.eq("post_id", postId) : existingQuery.eq("reply_id", replyId);
  const { data: found, error: findErr } = await existingQuery.maybeSingle();
  if (findErr) throw findErr;
  if (found) {
    const { error } = await supabase.from("reactions").delete().eq("id", found.id);
    if (error) throw error;
    return { action: "removed" };
  }
  const { error } = await supabase.from("reactions").insert({ post_id: postId, reply_id: replyId, user_id: userId, emoji });
  if (error) throw error;
  return { action: "added" };
}

/* ---------- trade of the week spotlight ---------- */
export async function submitTradeSpotlight(trade, userId, username) {
  const { data, error } = await supabase.from("trade_spotlights").insert({
    user_id: userId,
    username,
    asset: trade.asset,
    direction: trade.direction,
    entry: trade.entry,
    exit: trade.exit,
    pnl: trade.pnl,
    notes: trade.notes || "",
    screenshot: trade.screenshot || null,
  }).select().single();
  if (error) throw error;
  return data;
}

export async function fetchActiveSpotlight() {
  const { data, error } = await supabase
    .from("trade_spotlights")
    .select("*")
    .eq("is_active", true)
    .eq("status", "approved")
    .order("reviewed_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function fetchPendingSpotlights() {
  const { data, error } = await supabase.from("trade_spotlights").select("*").eq("status", "pending").order("submitted_at", { ascending: false });
  if (error) throw error;
  return data;
}

export async function approveSpotlight(id, adminId) {
  await supabase.from("trade_spotlights").update({ is_active: false }).eq("is_active", true);
  const { data, error } = await supabase
    .from("trade_spotlights")
    .update({ status: "approved", is_active: true, reviewed_at: new Date().toISOString(), reviewed_by: adminId })
    .eq("id", id).select().single();
  if (error) throw error;
  return data;
}

export async function rejectSpotlight(id, adminId) {
  const { data, error } = await supabase
    .from("trade_spotlights")
    .update({ status: "rejected", reviewed_at: new Date().toISOString(), reviewed_by: adminId })
    .eq("id", id).select().single();
  if (error) throw error;
  return data;
}

// Removes the currently-pinned Trade of the Week without approving a
// replacement — the forum simply has no spotlight until another one is approved.
export async function unpinSpotlight(id) {
  const { error } = await supabase.from("trade_spotlights").update({ is_active: false }).eq("id", id);
  if (error) throw error;
}

/* ---------- badges (computed server-side so PnL/trade details never leave the DB) ---------- */
export async function fetchPublicBadgeStats(userId) {
  const { data, error } = await supabase.rpc("get_public_badges", { target_user_id: userId });
  if (error) throw error;
  return data?.[0] || { trade_count: 0, is_funded: false, streak_days: 0 };
}

/* ---------- public trading resume (win rate, favorite asset) ---------- */
export async function fetchPublicTradingStats(userId) {
  const { data, error } = await supabase.rpc("get_public_trading_stats", { target_user_id: userId });
  if (error) throw error;
  return data?.[0] || { win_rate: null, total_closed_trades: 0, favorite_asset: null };
}

export async function setShowPublicStats(userId, show) {
  const { data, error } = await supabase.from("profiles").update({ show_public_stats: show }).eq("id", userId).select().single();
  if (error) throw error;
  return data;
}

/* ---------- referral tracking ---------- */
export async function fetchMyInviteInfo(userId) {
  const { data, error } = await supabase.from("profiles").select("invite_code, referral_count").eq("id", userId).single();
  if (error) throw error;
  return data;
}

export async function applyReferralCode(newUserId, code) {
  assertUuid(newUserId, "user id");
  code = sanitizeLine(code, 32);
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(code)) throw new ValidationError("Invalid referral code.");
  if (!code) return;
  const { error } = await supabase.rpc("apply_referral_code", { new_user_id: newUserId, code });
  if (error) throw error;
}

/* ---------- admin broadcast notifications ---------- */
export async function broadcastNotification(type, fromUsername, extra = {}) {
  const { error } = await supabase.rpc("notify_all_members", { notif_type: type, from_username: fromUsername, extra });
  if (error) throw error;
}

/* ---------- admin-assignable member badges ---------- */
export async function fetchMemberBadges(userId) {
  const { data, error } = await supabase.rpc("get_member_badges", { target_user_id: userId });
  if (error) throw error;
  return data || [];
}

export async function grantMemberBadge(userId, badgeKey) {
  const { error } = await supabase.rpc("grant_member_badge", { target_user_id: userId, key: badgeKey });
  if (error) throw error;
}

export async function revokeMemberBadge(userId, badgeKey) {
  const { error } = await supabase.rpc("revoke_member_badge", { target_user_id: userId, key: badgeKey });
  if (error) throw error;
}

/* ---------- weekly / monthly journaling (reflections, separate from trade logs) ---------- */
const journalEntryFromDB = (r) => ({
  id: r.id,
  periodType: r.period_type, // "weekly" | "monthly"
  periodStart: r.period_start,
  rating: r.rating,
  wentWell: r.went_well ?? "",
  improve: r.improve ?? "",
  lessons: r.lessons ?? "",
  goalsNext: r.goals_next ?? "",
  updatedAt: r.updated_at,
});

export async function fetchJournalEntries(userId) {
  const { data, error } = await supabase.from("journal_entries").select("*").eq("user_id", userId).order("period_start", { ascending: false });
  if (error) throw error;
  return data.map(journalEntryFromDB);
}

// Upserts on (user_id, period_type, period_start) — one entry per person per week/month.
export async function upsertJournalEntry(entry, userId) {
  const payload = {
    user_id: userId,
    period_type: validateEnum(entry.periodType, ["weekly", "monthly"], "Period"),
    period_start: validateDateString(entry.periodStart, "Period start"),
    rating: validateNumber(entry.rating ?? null, { min: 1, max: 5, label: "Rating", allowNull: true }),
    went_well: sanitizeText(entry.wentWell, { max: LIMITS.note }),
    improve: sanitizeText(entry.improve, { max: LIMITS.note }),
    lessons: sanitizeText(entry.lessons, { max: LIMITS.note }),
    goals_next: sanitizeText(entry.goalsNext, { max: LIMITS.note }),
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase
    .from("journal_entries")
    .upsert(payload, { onConflict: "user_id,period_type,period_start" })
    .select()
    .single();
  if (error) throw error;
  return journalEntryFromDB(data);
}

export async function deleteJournalEntry(id) {
  const { error } = await supabase.from("journal_entries").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- daily post-market review (one per user per trading day) ---------- */
const dailyReviewFromDB = (r) => ({
  id: r.id,
  reviewDate: r.review_date,
  status: r.status, // "draft" | "completed"
  marketStructure: r.market_structure,
  marketBias: r.market_bias,
  newsImpact: r.news_impact,
  marketNotes: r.market_notes ?? "",
  execution: r.execution || {},
  executionNotes: r.execution_notes ?? "",
  emotions: r.emotions || [],
  feelingNotes: r.feeling_notes ?? "",
  selfExecution: r.self_execution,
  selfDiscipline: r.self_discipline,
  selfPsychology: r.self_psychology,
  didWell: r.did_well ?? "",
  didPoorly: r.did_poorly ?? "",
  improveTomorrow: r.improve_tomorrow ?? "",
  completedAt: r.completed_at,
  updatedAt: r.updated_at,
});

export async function fetchDailyReview(userId, dateStr) {
  const { data, error } = await supabase
    .from("daily_reviews").select("*")
    .eq("user_id", userId).eq("review_date", dateStr)
    .maybeSingle();
  if (error) throw error;
  return data ? dailyReviewFromDB(data) : null;
}

// Lightweight index (date + status only) for the "recent days" strip.
export async function fetchDailyReviewIndex(userId, limit = 60) {
  const { data, error } = await supabase
    .from("daily_reviews").select("review_date, status")
    .eq("user_id", userId).order("review_date", { ascending: false }).limit(limit);
  if (error) throw error;
  return data.map((r) => ({ reviewDate: r.review_date, status: r.status }));
}

// Upserts on (user_id, review_date) — saving again edits the day's review, never duplicates it.
export async function upsertDailyReview(userId, dateStr, form, status, existingCompletedAt = null) {
  const payload = {
    user_id: userId,
    review_date: validateDateString(dateStr, "Review date"),
    status: validateEnum(status, ["draft", "completed"], "Status"),
    market_structure: form.marketStructure || null,
    market_bias: form.marketBias || null,
    news_impact: typeof form.newsImpact === "boolean" ? form.newsImpact : null,
    market_notes: sanitizeText(form.marketNotes, { max: LIMITS.note }),
    execution: {
      ...(form.execution || {}),
      [EMOTION_RATINGS_KEY]: Object.fromEntries((form.emotions || []).filter((e) => form.emotionRatings?.[e]).map((e) => [e, form.emotionRatings[e]])),
    },
    execution_notes: sanitizeText(form.executionNotes, { max: LIMITS.note }),
    emotions: strArray(form.emotions, { maxItems: 20, maxLen: 40 }),
    feeling_notes: sanitizeText(form.feelingNotes, { max: LIMITS.note }),
    self_execution: form.selfExecution ?? null,
    self_discipline: form.selfDiscipline ?? null,
    self_psychology: form.selfPsychology ?? null,
    did_well: sanitizeText(form.didWell, { max: LIMITS.note }),
    did_poorly: sanitizeText(form.didPoorly, { max: LIMITS.note }),
    improve_tomorrow: sanitizeText(form.improveTomorrow, { max: LIMITS.note }),
    completed_at: status === "completed" ? (existingCompletedAt || new Date().toISOString()) : null,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase
    .from("daily_reviews")
    .upsert(payload, { onConflict: "user_id,review_date" })
    .select()
    .single();
  if (error) throw error;
  return dailyReviewFromDB(data);
}

/* ---------- notebook (freeform notes — playbooks, psychology, mistakes to avoid, etc.) ---------- */
const notebookNoteFromDB = (r) => ({
  id: r.id,
  title: r.title ?? "Untitled note",
  content: r.content ?? "",
  tags: r.tags ?? [],
  pinned: !!r.pinned,
  color: r.color ?? "default",
  category: r.category ?? "general",
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function fetchNotebookNotes(userId) {
  const { data, error } = await supabase
    .from("notebook_notes")
    .select("*")
    .eq("user_id", userId)
    .order("pinned", { ascending: false })
    .order("updated_at", { ascending: false });
  if (error) throw error;
  return data.map(notebookNoteFromDB);
}

export async function createNotebookNote(note, userId) {
  const payload = {
    user_id: userId,
    title: sanitizeLine(note.title, LIMITS.title) || "Untitled note",
    content: sanitizeText(note.content, { max: LIMITS.note }),
    tags: strArray(note.tags, { maxItems: 20, maxLen: 40 }),
    pinned: !!note.pinned,
    color: sanitizeLine(note.color, 20) || "default",
    category: sanitizeLine(note.category, 40) || "general",
  };
  throttle("notebook:write", RATE.write);
  const { data, error } = await supabase.from("notebook_notes").insert(payload).select().single();
  if (error) throw error;
  return notebookNoteFromDB(data);
}

export async function updateNotebookNote(id, patch) {
  const payload = { updated_at: new Date().toISOString() };
  assertUuid(id, "note id");
  if (patch.title !== undefined) payload.title = sanitizeLine(patch.title, LIMITS.title) || "Untitled note";
  if (patch.content !== undefined) payload.content = sanitizeText(patch.content, { max: LIMITS.note });
  if (patch.tags !== undefined) payload.tags = strArray(patch.tags, { maxItems: 20, maxLen: 40 });
  if (patch.pinned !== undefined) payload.pinned = !!patch.pinned;
  if (patch.color !== undefined) payload.color = sanitizeLine(patch.color, 20) || "default";
  if (patch.category !== undefined) payload.category = sanitizeLine(patch.category, 40) || "general";
  const { data, error } = await supabase.from("notebook_notes").update(payload).eq("id", id).select().single();
  if (error) throw error;
  return notebookNoteFromDB(data);
}

export async function deleteNotebookNote(id) {
  const { error } = await supabase.from("notebook_notes").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- daily market plan ---------- */
// One row per user per calendar day (unique on user_id + plan_date). The
// page always asks for *today's* date specifically, so a new day simply
// has no row yet — nothing needs to be reset or archived by the app.

const marketPlanFromDB = (r) => ({
  id: r.id,
  planDate: r.plan_date,
  content: r.content,
  // NULL (not set) stays null; 0 is a real "0%" value.
  maxDailyLossPct: r.max_daily_loss_pct == null ? null : Number(r.max_daily_loss_pct),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export async function fetchMarketPlan(userId, dateStr) {
  const { data, error } = await supabase
    .from("market_plans")
    .select("*")
    .eq("user_id", userId)
    .eq("plan_date", dateStr)
    .maybeSingle();
  if (error) throw error;
  return data ? marketPlanFromDB(data) : null;
}

export async function fetchMarketPlanHistory(userId, limit = 30) {
  const { data, error } = await supabase
    .from("market_plans")
    .select("*")
    .eq("user_id", userId)
    .order("plan_date", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data.map(marketPlanFromDB);
}

// Upsert on (user_id, plan_date) — first save of the day creates the row,
// every save after that just updates the same one.
export async function saveMarketPlan(userId, dateStr, content, maxDailyLossPct = null) {
  const row = {
    user_id: userId,
    plan_date: validateDateString(dateStr, "Plan date").slice(0, 10),
    content: sanitizeText(content, { max: LIMITS.note }),
    max_daily_loss_pct: validateNumber(maxDailyLossPct, { min: 0, max: 100, label: "Max daily loss", allowNull: true }),
    updated_at: new Date().toISOString(),
  };
  if (row.max_daily_loss_pct != null) row.max_daily_loss_pct = Math.round(row.max_daily_loss_pct * 1000) / 1000;
  const { data, error } = await supabase
    .from("market_plans")
    .upsert(row, { onConflict: "user_id,plan_date" })
    .select()
    .single();
  if (error) {
    // Frontend deployed before supabase-migrations/market_plan_max_loss.sql.
    if (error.code === "PGRST204" || /max_daily_loss_pct/.test(error.message || "")) {
      throw new Error("Database update needed: run market_plan_max_loss.sql in Supabase.");
    }
    throw error;
  }
  return marketPlanFromDB(data);
}

/* ---------- personal goals ---------- */
const goalFromDB = (r) => ({
  id: r.id,
  title: r.title,
  metric: r.metric, // "profit" | "win_rate" | "trade_count" | "custom"
  targetValue: r.target_value != null ? Number(r.target_value) : null,
  startDate: r.start_date,
  endDate: r.end_date,
  notes: r.notes ?? "",
  status: r.status, // "active" | "completed" | "abandoned"
  createdAt: r.created_at,
});

const goalToDB = (g, userId) => {
  assertUuid(userId, "user id");
  return {
    user_id: userId,
    title: requireText(g.title, "Goal title", LIMITS.title),
    metric: sanitizeLine(g.metric, 30),
    target_value: validateNumber(g.targetValue ?? null, { min: -1e12, max: 1e12, label: "Target", allowNull: true }),
    start_date: validateDateString(g.startDate, "Start date"),
    end_date: g.endDate ? validateDateString(g.endDate, "End date") : null,
    notes: sanitizeText(g.notes, { max: LIMITS.note }),
    status: validateEnum(g.status || "active", ["active", "completed", "abandoned"], "Status"),
  };
};

export async function fetchGoals(userId) {
  const { data, error } = await supabase.from("goals").select("*").eq("user_id", userId).order("created_at", { ascending: false });
  if (error) throw error;
  return data.map(goalFromDB);
}

export async function insertGoal(goal, userId) {
  const { data, error } = await supabase.from("goals").insert(goalToDB(goal, userId)).select().single();
  if (error) throw error;
  return goalFromDB(data);
}

export async function updateGoalDB(goal, userId) {
  const { data, error } = await supabase.from("goals").update(goalToDB(goal, userId)).eq("id", goal.id).select().single();
  if (error) throw error;
  return goalFromDB(data);
}

export async function deleteGoalDB(id) {
  const { error } = await supabase.from("goals").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- trading setups (personal setup library) ---------- */
const setupFromDB = (r) => ({
  id: r.id,
  name: r.name,
  description: r.description ?? "",
  markets: r.markets || [],
  direction: r.direction || "neutral",
  htfTimeframe: r.htf_timeframe || "",
  entryTimeframe: r.entry_timeframe || "",
  entryRules: r.entry_rules || [],
  invalidationRules: r.invalidation_rules || [],
  typicalRiskPct: r.typical_risk_pct != null ? Number(r.typical_risk_pct) : null,
  minRR: r.min_rr || "",
  stopLossMethod: r.stop_loss_method || "",
  takeProfitMethod: r.take_profit_method || "",
  maxEntries: r.max_entries != null ? Number(r.max_entries) : null,
  notes: r.notes ?? "",
  examples: r.examples || [],
  status: r.status || "active",
  createdAt: r.created_at,
});

const setupToDB = (s, userId) => ({
  user_id: assertUuid(userId, "user id"),
  name: requireText(s.name, "Setup name", 100),
  description: sanitizeText(s.description, { max: 2000 }),
  markets: strArray(s.markets, { maxItems: 30, maxLen: 30 }),
  direction: sanitizeLine(s.direction || "neutral", 20),
  htf_timeframe: sanitizeLine(s.htfTimeframe, 20),
  entry_timeframe: sanitizeLine(s.entryTimeframe, 20),
  entry_rules: strArray(s.entryRules, { maxItems: 30, maxLen: 300 }),
  invalidation_rules: strArray(s.invalidationRules, { maxItems: 30, maxLen: 300 }),
  typical_risk_pct: validateNumber(s.typicalRiskPct, { min: 0, max: 100, label: "Typical risk", allowNull: true }),
  min_rr: sanitizeLine(s.minRR, 20),
  stop_loss_method: sanitizeLine(s.stopLossMethod, 200),
  take_profit_method: sanitizeLine(s.takeProfitMethod, 200),
  max_entries: validateNumber(s.maxEntries, { min: 0, max: 1000, label: "Max entries", allowNull: true }),
  notes: sanitizeText(s.notes, { max: LIMITS.note }),
  examples: imageList(s.examples, 10),
  status: sanitizeLine(s.status || "active", 20),
});

export async function fetchSetups(userId) {
  const { data, error } = await supabase.from("trading_setups").select("*").eq("user_id", userId).order("created_at", { ascending: false });
  if (error) throw error;
  return data.map(setupFromDB);
}

export async function insertSetup(setup, userId) {
  const { data, error } = await supabase.from("trading_setups").insert(setupToDB(setup, userId)).select().single();
  if (error) throw error;
  return setupFromDB(data);
}

export async function updateSetupDB(setup, userId) {
  const { data, error } = await supabase.from("trading_setups").update(setupToDB(setup, userId)).eq("id", setup.id).select().single();
  if (error) throw error;
  return setupFromDB(data);
}

export async function deleteSetupDB(id) {
  const { error } = await supabase.from("trading_setups").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- audit log (admin/moderation actions) ----------
   Best-effort: callers should .catch(() => {}) so a logging hiccup
   never blocks the underlying admin action from completing. */
export async function logAuditEvent(actorId, actorUsername, action, targetType = null, targetId = null, details = {}) {
  const { error } = await supabase.from("audit_log").insert({
    actor_id: actorId,
    actor_username: actorUsername,
    action,
    target_type: targetType,
    target_id: targetId != null ? String(targetId) : null,
    details,
  });
  if (error) throw error;
}

export async function fetchAuditLog({ limit = 200, action = null, actorId = null } = {}) {
  let query = supabase.from("audit_log").select("*").order("created_at", { ascending: false }).limit(limit);
  if (action) query = query.eq("action", action);
  if (actorId) query = query.eq("actor_id", actorId);
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

/* ---------- broker connections (MT4/MT5 investor-password sync) ---------- */
// The investor password itself never touches these functions or this
// table — it's sent once, straight from the UI to the connect-broker Edge
// Function, which hands it to MetaApi and returns only a connection
// reference. See supabase/functions/connect-broker and
// supabase-migrations/broker_connections.sql for the full flow.

export async function fetchBrokerConnections(userId) {
  const { data, error } = await supabase
    .from("broker_connections")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data;
}

// Calls the connect-broker Edge Function. `investorPassword` is sent over
// HTTPS in this single request and is never persisted client-side or
// written to any table by this app.
export async function connectBrokerAccount({ platform, server, login, investorPassword, challengeId }) {
  throttle("edge:broker", RATE.edge);
  platform = validateEnum(platform, ["mt4", "mt5"], "Platform");
  server = requireText(server, "Server", 100);
  login = requireText(login, "Login", 40);
  if (!/^[A-Za-z0-9._ -]+$/.test(server)) throw new ValidationError("Server name contains invalid characters.");
  if (!/^\d{1,20}$/.test(login)) throw new ValidationError("Login must be numeric.");
  if (typeof investorPassword !== "string" || !investorPassword || investorPassword.length > 128) throw new ValidationError("Enter a valid investor password.");
  if (challengeId) assertUuid(challengeId, "challenge id");
  const { data, error } = await supabase.functions.invoke("connect-broker", {
    body: { platform, server, login, investorPassword, challengeId },
  });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data.connection;
}

export async function disconnectBrokerAccount(id) {
  const { error } = await supabase
    .from("broker_connections")
    .update({ status: "disconnected", updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}

export async function deleteBrokerConnection(id) {
  const { error } = await supabase.from("broker_connections").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- SnapTrade (real brokerage sync) ---------- */
// Brokerage credentials never touch this app — the user authenticates
// directly with their broker inside SnapTrade's hosted Connection Portal.
// See supabase/functions/snaptrade-connect, snaptrade-sync,
// snaptrade-disconnect, and supabase-migrations/snaptrade.sql.

export async function fetchSnapTradeAccounts(userId) {
  const { data, error } = await supabase
    .from("snaptrade_accounts")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data;
}

// Returns a SnapTrade Connection Portal URL — open it in a new tab so the
// user can log into their brokerage. Pass a broker slug to jump straight
// to that broker's login instead of SnapTrade's picker.
export async function getSnapTradeConnectUrl({ broker, reconnectAuthorizationId } = {}) {
  const { data, error } = await supabase.functions.invoke("snaptrade-connect", {
    body: { broker, reconnectAuthorizationId },
  });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data.redirectURI;
}

// Pulls fresh balances for connected accounts and imports any newly
// closed trades into the journal (source: 'snaptrade'). Safe to call
// repeatedly — already-imported trades are de-duplicated server-side.
export async function syncSnapTradeAccounts() {
  const { data, error } = await supabase.functions.invoke("snaptrade-sync", { body: {} });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data; // { accountsSynced, tradesInserted }
}

export async function disconnectSnapTradeAccount(accountId) {
  const { data, error } = await supabase.functions.invoke("snaptrade-disconnect", {
    body: { accountId },
  });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
}

// Fully revokes SnapTrade's access to every connected brokerage for this
// user and deletes their SnapTrade registration entirely.
export async function disconnectAllSnapTrade() {
  const { data, error } = await supabase.functions.invoke("snaptrade-disconnect", {
    body: { fullDisconnect: true },
  });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
}


// Best-effort public counts for the landing page's social-proof section.
// Each count is fetched independently so one failing (e.g. RLS blocking an
// anonymous read) doesn't break the others.
export async function fetchLandingStats() {
  const safeCount = async (table) => {
    try {
      const { count, error } = await supabase.from(table).select("id", { count: "exact", head: true });
      if (error) throw error;
      return count || 0;
    } catch {
      return null;
    }
  };
  const [traders, trades, posts] = await Promise.all([
    safeCount("profiles"),
    safeCount("trades"),
    safeCount("forum_posts"),
  ]);
  return { traders, trades, posts };
}

/* ---------- public report card (opt-in, read-only, no auth required) ---------- */
export async function fetchPublicProfileByUsername(username) {
  if (!/^[A-Za-z0-9_]{3,20}$/.test(String(username ?? ""))) return null;
  const { data, error } = await supabase.rpc("get_public_profile", { target_username: username });
  if (error) throw error;
  return data?.[0] || null; // null means not found OR not opted in — both look the same to the visitor
}

export async function fetchPublicReportCard(userId) {
  const [badges, stats] = await Promise.all([
    fetchPublicBadgeStats(userId),
    fetchPublicTradingStats(userId),
  ]);
  return { ...badges, ...stats };
}

/* ---------- trading accounts (multi-account journaling) ---------- */
const accountFromDB = (r) => ({
  id: r.id,
  name: r.name,
  broker: r.broker,
  accountType: r.account_type,
  startingBalance: r.starting_balance != null ? Number(r.starting_balance) : null,
  isActive: r.is_active,
  createdAt: r.created_at,
});

const accountToDB = (a, userId) => ({
  user_id: userId,
  name: a.name,
  broker: a.broker || null,
  account_type: a.accountType || "live",
  starting_balance: a.startingBalance === "" || a.startingBalance == null ? null : Number(a.startingBalance),
  is_active: a.isActive !== undefined ? a.isActive : true,
});

export async function fetchTradingAccounts(userId) {
  const { data, error } = await supabase
    .from("trading_accounts")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data || []).map(accountFromDB);
}

export async function insertTradingAccount(account, userId) {
  const { data, error } = await supabase
    .from("trading_accounts")
    .insert(accountToDB(account, userId))
    .select()
    .single();
  if (error) throw error;
  return accountFromDB(data);
}

export async function updateTradingAccount(id, account, userId) {
  const { data, error } = await supabase
    .from("trading_accounts")
    .update(accountToDB(account, userId))
    .eq("id", id)
    .select()
    .single();
  if (error) throw error;
  return accountFromDB(data);
}

export async function deleteTradingAccount(id) {
  const { error } = await supabase.from("trading_accounts").delete().eq("id", id);
  if (error) throw error;
}

/* ---------- support chat (in-app live chat with the Strike Journal team) ---------- */

// Gets the user's existing support conversation, or creates one on first
// message. One conversation per user — kept simple, like a support inbox
// thread rather than a multi-thread ticket system.
export async function getOrCreateSupportConversation(userId) {
  const { data: existing, error: fetchErr } = await supabase
    .from("support_conversations")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (fetchErr) throw fetchErr;
  if (existing) return existing;

  const { data: created, error: insertErr } = await supabase
    .from("support_conversations")
    .insert({ user_id: userId })
    .select()
    .single();
  if (insertErr) throw insertErr;
  return created;
}

export async function fetchSupportMessages(conversationId) {
  const { data, error } = await supabase
    .from("support_messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data;
}

export async function sendSupportMessage(conversationId, senderId, senderRole, body) {
  throttle("support:send", RATE.message);
  senderRole = validateEnum(senderRole, ["user", "admin"], "Role");
  body = requireText(body, "Message", LIMITS.dmBody);
  const { data, error } = await supabase
    .from("support_messages")
    .insert({ conversation_id: conversationId, sender_id: senderId, sender_role: senderRole, body })
    .select()
    .single();
  if (error) throw error;

  await supabase
    .from("support_conversations")
    .update({
      last_message_at: new Date().toISOString(),
      // A message from the user flags it unread for admins, and vice versa.
      unread_by_admin: senderRole === "user",
      unread_by_user: senderRole === "admin",
      status: "open",
    })
    .eq("id", conversationId);

  return data;
}

export async function markSupportConversationRead(conversationId, asRole) {
  const patch = asRole === "admin" ? { unread_by_admin: false } : { unread_by_user: false };
  const { error } = await supabase.from("support_conversations").update(patch).eq("id", conversationId);
  if (error) throw error;
}

// Realtime: new messages arriving on a specific conversation (used by
// whichever side — user or admin — currently has that thread open).
export function subscribeToSupportMessages(conversationId, onInsert) {
  // Unique suffix per call — without this, calling this function twice in
  // quick succession for the same conversation (e.g. React re-mounting the
  // effect in development) can hand back the SAME underlying channel before
  // the first one finishes unsubscribing, and Supabase throws "cannot add
  // postgres_changes callbacks after subscribe()" when that happens.
  const uniqueId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const channel = supabase
    .channel(`support_messages_${conversationId}_${uniqueId}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "support_messages", filter: `conversation_id=eq.${conversationId}` },
      (payload) => onInsert(payload.new)
    )
    .subscribe();
  return () => supabase.removeChannel(channel);
}

/* ---------- admin: support inbox across all users ---------- */
export async function fetchAllSupportConversations() {
  const { data: convos, error } = await supabase
    .from("support_conversations")
    .select("*")
    .order("last_message_at", { ascending: false });
  if (error) throw error;
  if (!convos.length) return [];

  // Joined manually rather than via PostgREST's automatic embedding —
  // support_conversations.user_id references auth.users, not
  // public.profiles, so there's no FK relationship for Supabase to
  // auto-detect. This works regardless of what any FK constraint is named.
  const userIds = [...new Set(convos.map((c) => c.user_id))];
  const { data: profiles, error: profileErr } = await supabase
    .from("profiles")
    .select("id, username, avatar_url")
    .in("id", userIds);
  if (profileErr) throw profileErr;

  const profileById = Object.fromEntries((profiles || []).map((p) => [p.id, p]));
  return convos.map((c) => ({ ...c, profiles: profileById[c.user_id] || null }));
}

// Realtime: any new message across any conversation, so the admin inbox
// can bump unread counts / reorder threads without a manual refresh.
export function subscribeToAllSupportMessages(onInsert) {
  const uniqueId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const channel = supabase
    .channel(`support_messages_admin_inbox_${uniqueId}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "support_messages" },
      (payload) => onInsert(payload.new)
    )
    .subscribe();
  return () => supabase.removeChannel(channel);
}
