import { describe, it, expect, beforeEach } from "vitest";
import {
  sanitizeText, sanitizeLine, sanitizeSearchTerm, escapeLike, isUuid, assertUuidList,
  validateEmail, validatePassword, validateUsername, validateAge, validateNumber,
  safeHttpUrl, safeImageSrc, validateImageFile, checkRateLimit, resetRateLimits, RateLimitError, ValidationError,
} from "./security";

const UUID = "123e4567-e89b-42d3-a456-426614174000";

describe("sanitizeText", () => {
  it("strips control, zero-width and bidi characters and caps length", () => {
    expect(sanitizeText("a\u0000b​c‮d")).toBe("abcd");
    expect(sanitizeText("x".repeat(50), { max: 10 })).toHaveLength(10);
  });
  it("does not HTML-encode (React escapes on render)", () => {
    expect(sanitizeText("<b>&</b>")).toBe("<b>&</b>");
  });
  it("collapses newlines for single-line fields", () => {
    expect(sanitizeLine("a\nb")).toBe("a b");
  });
});

describe("PostgREST filter injection", () => {
  it("accepts UUIDs and rejects filter-breaking values", () => {
    expect(isUuid(UUID)).toBe(true);
    expect(() => assertUuidList([UUID, "x,user_id.neq.0"])).toThrow(ValidationError);
    expect(() => assertUuidList([UUID, `${UUID}),or(id.neq.0`])).toThrow(ValidationError);
  });
  it("escapes LIKE wildcards in search", () => {
    expect(escapeLike("100%_x")).toBe("100\\%\\_x");
    expect(sanitizeSearchTerm("a%,b(c)")).not.toMatch(/[,()]/);
  });
});

describe("validators", () => {
  it("email", () => {
    expect(validateEmail("  A@B.com ")).toBe("a@b.com");
    expect(() => validateEmail("nope")).toThrow();
    expect(() => validateEmail("a@b.com<script>")).toThrow();
  });
  it("password policy", () => {
    expect(() => validatePassword("short1")).toThrow();
    expect(() => validatePassword("allletters")).toThrow();
    expect(validatePassword("goodpass123")).toBe("goodpass123");
  });
  it("username / age", () => {
    expect(validateUsername("edge_hunter23")).toBe("edge_hunter23");
    expect(() => validateUsername("a b")).toThrow();
    expect(() => validateUsername("<x>")).toThrow();
    expect(() => validateAge(17)).toThrow();
    expect(validateAge("30")).toBe(30);
  });
  it("numbers", () => {
    expect(() => validateNumber("abc")).toThrow();
    expect(() => validateNumber(Infinity)).toThrow();
    expect(() => validateNumber(5, { max: 1 })).toThrow();
    expect(validateNumber("", { allowNull: true })).toBeNull();
  });
});

describe("URLs", () => {
  it("blocks non-http schemes and credentials", () => {
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,x")).toBeNull();
    expect(safeHttpUrl("https://u:p@evil.com")).toBeNull();
    expect(safeHttpUrl("https://x.supabase.co/a.png")).toBeTruthy();
  });
  it("enforces host allow-lists", () => {
    expect(safeHttpUrl("https://nowpayments.io/pay", { allowedHosts: ["nowpayments.io"] })).toBeTruthy();
    expect(safeHttpUrl("https://evilnowpayments.io", { allowedHosts: ["nowpayments.io"] })).toBeNull();
  });
  it("image src allows raster data URIs only", () => {
    expect(safeImageSrc("data:image/png;base64,AAAA")).toBeTruthy();
    expect(safeImageSrc("data:image/svg+xml;base64,AAAA")).toBeNull();
  });
});

describe("validateImageFile", () => {
  const mk = (bytes, type, name = "f") => new File([new Uint8Array(bytes)], name, { type });
  it("accepts a real PNG and derives the extension from content", async () => {
    const f = mk([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0], "image/png", "evil.php");
    expect(await validateImageFile(f)).toEqual({ ext: "png", type: "image/png" });
  });
  it("rejects a spoofed MIME type", async () => {
    await expect(validateImageFile(mk([0x3c, 0x73, 0x76, 0x67, 0, 0, 0, 0, 0, 0, 0, 0], "image/png"))).rejects.toThrow(ValidationError);
  });
  it("rejects wrong types and oversize files", async () => {
    await expect(validateImageFile(mk([1, 2, 3], "image/svg+xml"))).rejects.toThrow();
    await expect(validateImageFile(mk([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0], "image/png"), { maxBytes: 4 })).rejects.toThrow();
  });
});

describe("rate limiter", () => {
  beforeEach(resetRateLimits);
  it("blocks after the limit and reports retry time", () => {
    const p = { limit: 2, windowMs: 60_000 };
    checkRateLimit("k", p); checkRateLimit("k", p);
    expect(() => checkRateLimit("k", p)).toThrow(RateLimitError);
  });
  it("keys are independent", () => {
    const p = { limit: 1, windowMs: 60_000 };
    checkRateLimit("a", p);
    expect(() => checkRateLimit("b", p)).not.toThrow();
  });
});
