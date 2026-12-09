// supabase/functions/_shared/security.ts
//
// Shared hardening for every edge function (OWASP A03/A04/A05/A09):
//   - rate limiting (DB-backed via check_rate_limit(), per-isolate memory fallback)
//   - bounded JSON body parsing
//   - input validators
//   - generic error responses (details are logged, never returned)
//
// Requires supabase-migrations/security_hardening.sql (creates check_rate_limit).

import { createClient } from "npm:@supabase/supabase-js@2";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export class HttpError extends Error {
  constructor(public status: number, message: string, public headers: Record<string, string> = {}) {
    super(message);
  }
}

/** Trimmed string within [min,max] with control characters removed, or throws 400. */
export function str(v: unknown, label: string, { min = 1, max = 200, pattern }: { min?: number; max?: number; pattern?: RegExp } = {}): string {
  if (typeof v !== "string") throw new HttpError(400, `${label} is required.`);
  // deno-lint-ignore no-control-regex
  const s = v.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (s.length < min || s.length > max) throw new HttpError(400, `${label} must be ${min}-${max} characters.`);
  if (pattern && !pattern.test(s)) throw new HttpError(400, `${label} contains invalid characters.`);
  return s;
}

export function optionalUuid(v: unknown, label: string): string | null {
  if (v == null || v === "") return null;
  if (!isUuid(v)) throw new HttpError(400, `${label} is invalid.`);
  return v;
}

/** Reads a JSON object body, rejecting oversized or non-object payloads. */
export async function readJson(req: Request, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new HttpError(413, "Request body too large.");
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "Request body too large.");
  if (!text) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new HttpError(400, "Invalid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "Body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

export function clientIp(req: Request): string {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-real-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown"
  );
}

/* ---------- rate limiting ---------- */
const mem = new Map<string, number[]>();

function memLimit(key: string, limit: number, windowSec: number): number {
  const now = Date.now();
  const hits = (mem.get(key) ?? []).filter((t) => now - t < windowSec * 1000);
  if (mem.size > 5000) mem.clear(); // bound memory
  if (hits.length >= limit) { mem.set(key, hits); return Math.ceil((windowSec * 1000 - (now - hits[0])) / 1000); }
  hits.push(now); mem.set(key, hits);
  return 0;
}

let admin: ReturnType<typeof createClient> | null = null;

/**
 * Throws HttpError(429) when `key` exceeds `limit` hits per `windowSec`.
 * Uses the shared database counter so the limit holds across isolates; if the
 * database is unreachable it degrades to a per-isolate in-memory limit
 * (still limited, never fails open).
 */
export async function rateLimit(name: string, id: string, limit: number, windowSec: number): Promise<void> {
  const key = `${name}:${id}`;
  let retry = memLimit(key, limit, windowSec);
  if (retry === 0) {
    try {
      admin ??= createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
      const { data, error } = await admin.rpc("check_rate_limit", { p_key: key, p_limit: limit, p_window_seconds: windowSec });
      if (!error && typeof data === "number") retry = data; // 0 = allowed, >0 = seconds to wait
    } catch (_) { /* memory limit already applied */ }
  }
  if (retry > 0) throw new HttpError(429, "Too many requests. Please slow down.", { "Retry-After": String(retry) });
}

/** Turns any thrown value into a safe response; logs internals server-side only. */
export function errorResponse(err: unknown, cors: Record<string, string>): Response {
  const h = { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (err instanceof HttpError) {
    return new Response(JSON.stringify({ error: err.message }), { status: err.status, headers: { ...h, ...err.headers } });
  }
  const status = (err as { status?: number })?.status;
  console.error("edge-function error:", err);
  return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }), {
    status: status && status >= 400 && status < 500 ? status : 500,
    headers: h,
  });
}

/**
 * Server-side Pro gate. Calls public.is_pro() as the signed-in user (so it
 * cannot be spoofed by the request body) and throws 402 for free accounts.
 * Requires supabase-migrations/pro_gating.sql.
 */
export async function requirePro(
  supabase: { rpc: (fn: string) => PromiseLike<{ data: unknown; error: unknown }> },
): Promise<void> {
  const { data, error } = await supabase.rpc("is_pro");
  if (error) { console.error("is_pro check failed:", error); throw new HttpError(500, "Could not verify your plan. Please try again."); }
  if (data !== true) throw new HttpError(402, "This feature requires a Pro plan.");
}
