/* ------------------------------------------------------------------ *
 * security.js — one place for input sanitisation, validation and
 * client-side throttling (OWASP A03 Injection, A04 Insecure Design,
 * A05 Misconfiguration, A07 Auth failures).
 *
 * IMPORTANT: everything in here is defence in depth. The browser is
 * attacker-controlled, so none of it replaces the server-side checks
 * (RLS policies, CHECK constraints and rate-limit triggers in
 * supabase-migrations/security_hardening.sql, and the edge-function
 * checks in supabase/functions/_shared/security.ts).
 * ------------------------------------------------------------------ */

/* ---------- limits (keep in sync with security_hardening.sql) ---------- */
export const LIMITS = Object.freeze({
  username: { min: 3, max: 20 },
  email: 254,
  passwordMin: 8,
  passwordMax: 128,
  bio: 500,
  title: 200,
  postBody: 10000,
  replyBody: 5000,
  chatBody: 1000,
  dmBody: 4000,
  note: 20000,
  shortText: 200,
  reportReason: 1000,
  searchQuery: 40,
  maxImageBytes: 5 * 1024 * 1024,
});

/* ---------- text sanitisation ---------- */

// C0/C1 control chars except TAB/LF/CR, plus zero-width and bidi-override
// characters (used for spoofed usernames / "Trojan Source" style tricks).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const INVISIBLE_CHARS = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/**
 * Normalises and cleans free text. React already escapes on render, so we
 * deliberately do NOT HTML-encode here (that would double-escape and
 * corrupt stored data) — we remove characters that have no legitimate use
 * in user text, cap the length, and trim.
 */
export function sanitizeText(input, { max = LIMITS.postBody, multiline = true } = {}) {
  if (input == null) return "";
  let s = String(input);
  try { s = s.normalize("NFC"); } catch { /* ignore invalid surrogates */ }
  s = s.replace(CONTROL_CHARS, "").replace(INVISIBLE_CHARS, "");
  s = multiline ? s.replace(/\r\n?/g, "\n") : s.replace(/[\r\n\t]+/g, " ");
  s = s.trim();
  return s.length > max ? s.slice(0, max) : s;
}

export const sanitizeLine = (input, max = LIMITS.shortText) => sanitizeText(input, { max, multiline: false });

// Returns null instead of "" so optional DB columns stay NULL.
export const sanitizeOptional = (input, opts) => {
  const s = sanitizeText(input, opts);
  return s === "" ? null : s;
};

/* ---------- identifiers & query-string safety ---------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (v) => typeof v === "string" && UUID_RE.test(v);

export function assertUuid(v, label = "id") {
  if (!isUuid(v)) throw new ValidationError(`Invalid ${label}.`);
  return v;
}

/**
 * Supabase's `.or()` / `.in()` take a raw PostgREST filter *string*. Anything
 * interpolated into it must be proven to be a UUID, otherwise a value like
 * `x,user_id.neq.0` can rewrite the filter. Throws on anything else.
 */
export const assertUuidList = (list, label = "id") => list.map((v) => assertUuid(v, label));

/** Escapes LIKE/ILIKE wildcards so user text is matched literally. */
export const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

/** Username search terms: letters/digits/underscore only, then LIKE-escaped. */
export function sanitizeSearchTerm(q, max = LIMITS.searchQuery) {
  const cleaned = sanitizeLine(q, max).replace(/[^\p{L}\p{N}_ .-]/gu, "");
  return escapeLike(cleaned);
}

/* ---------- field validators ---------- */

export class ValidationError extends Error {
  constructor(message) { super(message); this.name = "ValidationError"; }
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,}$/;

export function validateEmail(raw) {
  const email = sanitizeLine(raw, LIMITS.email).toLowerCase();
  if (!email || email.length > LIMITS.email || !EMAIL_RE.test(email)) {
    throw new ValidationError("Enter a valid email address.");
  }
  return email;
}

export function validatePassword(pw) {
  const s = String(pw ?? "");
  if (s.length < LIMITS.passwordMin) throw new ValidationError(`Password must be at least ${LIMITS.passwordMin} characters.`);
  if (s.length > LIMITS.passwordMax) throw new ValidationError(`Password must be at most ${LIMITS.passwordMax} characters.`);
  if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) throw new ValidationError("Password must include at least one letter and one number.");
  return s; // never trimmed/modified — whitespace may be intentional
}

const USERNAME_RE = /^[A-Za-z0-9_]+$/;
export function validateUsername(raw) {
  const u = sanitizeLine(raw, LIMITS.username.max + 1);
  if (u.length < LIMITS.username.min || u.length > LIMITS.username.max || !USERNAME_RE.test(u)) {
    throw new ValidationError(`Username must be ${LIMITS.username.min}-${LIMITS.username.max} characters: letters, numbers and underscores only.`);
  }
  return u;
}

export function validateAge(raw, min = 18, max = 120) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ValidationError(`You must enter a valid age, ${min} or older, to use Strike Journal.`);
  }
  return n;
}

/** Finite number within [min, max]; throws otherwise. */
export function validateNumber(raw, { min = -1e12, max = 1e12, label = "Value", allowNull = false } = {}) {
  if (allowNull && (raw === "" || raw == null)) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) throw new ValidationError(`${label} must be a number.`);
  if (n < min || n > max) throw new ValidationError(`${label} must be between ${min} and ${max}.`);
  return n;
}

export function validateEnum(raw, allowed, label = "Value") {
  if (!allowed.includes(raw)) throw new ValidationError(`${label} is not valid.`);
  return raw;
}

/** YYYY-MM-DD (optionally with a time part) that parses to a real date. */
export function validateDateString(raw, label = "Date") {
  const s = String(raw ?? "");
  if (!/^\d{4}-\d{2}-\d{2}([T ][\d:.+\-Z]+)?$/.test(s) || Number.isNaN(Date.parse(s))) {
    throw new ValidationError(`${label} is not a valid date.`);
  }
  return s;
}

/* ---------- URLs ---------- */

/**
 * Returns the URL only if it is http(s) (and, if given, on an allowed host).
 * Blocks javascript:, data:, vbscript:, file: etc. Returns null otherwise.
 */
export function safeHttpUrl(raw, { allowedHosts = null } = {}) {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  if (allowedHosts && !allowedHosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) return null;
  return u.toString();
}

/** For <img src>: https/http URLs, or inline raster data URIs (screenshots). */
export function safeImageSrc(raw) {
  if (typeof raw !== "string") return null;
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(raw)) return raw;
  return safeHttpUrl(raw);
}

/** Only allow same-site relative paths for in-app redirects. */
export const safeRelativePath = (p) =>
  typeof p === "string" && /^\/(?!\/)[\w\-./?=&%#]*$/.test(p) ? p : "/";

/** Decodes a URL path segment without throwing, then validates it as a slug. */
export function safePathSegment(raw, { max = 64 } = {}) {
  let s = "";
  try { s = decodeURIComponent(String(raw ?? "")); } catch { return ""; }
  return /^[A-Za-z0-9_-]+$/.test(s) && s.length <= max ? s : "";
}

/* ---------- file uploads ---------- */

const IMAGE_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

async function sniffImageType(file) {
  const buf = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const hex = (...i) => i.map((n) => buf[n]);
  if (hex(0, 1, 2, 3).join() === "137,80,78,71") return "image/png";
  if (hex(0, 1, 2).join() === "255,216,255") return "image/jpeg";
  if (String.fromCharCode(...buf.slice(0, 4)) === "GIF8") return "image/gif";
  if (String.fromCharCode(...buf.slice(0, 4)) === "RIFF" && String.fromCharCode(...buf.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

/**
 * Validates an image upload by declared type, size AND magic bytes (the
 * file name / MIME type are attacker-controlled). Returns a server-safe
 * extension derived from the sniffed type — never from the file name.
 */
export async function validateImageFile(file, { maxBytes = LIMITS.maxImageBytes } = {}) {
  if (!file || typeof file.size !== "number") throw new ValidationError("No file selected.");
  if (file.size === 0) throw new ValidationError("That file is empty.");
  if (file.size > maxBytes) throw new ValidationError(`Image must be smaller than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  if (!IMAGE_TYPES[file.type]) throw new ValidationError("Only PNG, JPEG, WebP or GIF images are allowed.");
  const sniffed = await sniffImageType(file);
  if (!sniffed || sniffed !== file.type) throw new ValidationError("That file doesn't look like a valid image.");
  return { ext: IMAGE_TYPES[sniffed], type: sniffed };
}

/* ---------- client-side rate limiting ---------- */
// Sliding-window limiter per action key. This is UX protection and a first
// speed bump against scripted abuse from one tab; the authoritative limits
// live in the database / edge functions.

export class RateLimitError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.name = "RateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

const buckets = new Map();

export function checkRateLimit(key, { limit, windowMs }) {
  const now = Date.now();
  const hits = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    const retryAfterMs = windowMs - (now - hits[0]);
    buckets.set(key, hits);
    throw new RateLimitError(`You're doing that too quickly. Try again in ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s.`, retryAfterMs);
  }
  hits.push(now);
  buckets.set(key, hits);
}

export const resetRateLimits = () => buckets.clear();

// Named policies so limits are tuned in one place.
export const RATE = Object.freeze({
  auth:      { limit: 5,  windowMs: 60_000 },
  post:      { limit: 5,  windowMs: 60_000 },
  reply:     { limit: 10, windowMs: 60_000 },
  message:   { limit: 20, windowMs: 60_000 },
  chat:      { limit: 15, windowMs: 30_000 },
  upload:    { limit: 10, windowMs: 60_000 },
  search:    { limit: 20, windowMs: 10_000 },
  report:    { limit: 5,  windowMs: 60_000 },
  social:    { limit: 20, windowMs: 60_000 },
  edge:      { limit: 10, windowMs: 60_000 },
  write:     { limit: 60, windowMs: 60_000 },
});

export const throttle = (action, policy) => checkRateLimit(action, policy);

/** Validates (type, size, magic bytes) then reads an image as a data URL. */
export async function readImageAsDataUrl(file, opts) {
  await validateImageFile(file, { maxBytes: 3 * 1024 * 1024, ...opts });
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new ValidationError("Could not read that image."));
    r.readAsDataURL(file);
  });
}
