import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getSectionChunk, buildContent, parseChunks, parsePctInput, formatPct, legacyPct,
  fillCount, resolvePlan, createPlanSaver,
} from "./marketPlan";

const OLD = [
  "Bias for today:\nBullish. Long gold",
  "Key levels to watch:\n2,015 FVG",
  "Setups I'm looking for:\n1H FVG",
  "Max loss for the day:\n0.5% Today",
  "Anything that would keep me out of the market today:\nNFP at 13:30",
].join("\n\n");

describe("section parsing", () => {
  it("reads old plans, including the legacy last label", () => {
    const c = parseChunks(OLD);
    expect(c.bias).toBe("Bullish. Long gold");
    expect(c.maxloss).toBe("0.5% Today");
    expect(c.avoid).toBe("NFP at 13:30");
  });
  it("round-trips and writes the new label", () => {
    const out = buildContent(parseChunks(OLD));
    expect(out).toContain("No-trade conditions:\nNFP at 13:30");
    expect(out).not.toContain("Anything that would keep me out");
    expect(parseChunks(out)).toEqual(parseChunks(OLD));
  });
  it("preserves multiline text and a missing middle section doesn't swallow later ones", () => {
    const c = { bias: "", levels: "a\nb\n\nc", setups: "", maxloss: "", avoid: "x" };
    expect(parseChunks(buildContent(c)).levels).toBe("a\nb\n\nc");
    expect(getSectionChunk("Bias for today:\nUp\n\nNo-trade conditions:\nNews", "avoid")).toBe("News");
    expect(getSectionChunk("Bias for today:\nUp\n\nNo-trade conditions:\nNews", "bias")).toBe("Up");
  });
});

describe("max daily loss", () => {
  it("parses typed input, decimals and comma", () => {
    expect(parsePctInput("0.5")).toMatchObject({ ok: true, value: 0.5 });
    expect(parsePctInput("0,5").value).toBe(0.5);
    expect(parsePctInput("0.").value).toBe(0);
    expect(parsePctInput("").value).toBeNull();
    expect(parsePctInput("abc").ok).toBe(false);
    expect(parsePctInput("101").ok).toBe(false);
    expect(parsePctInput("1.234").ok).toBe(false);
  });
  it("distinguishes empty from 0%", () => {
    expect(formatPct(0.5)).toBe("0.5%");
    expect(formatPct(1)).toBe("1%");
    expect(formatPct(0)).toBe("0%");
    expect(formatPct(null)).toBeNull();
  });
  it("derives a legacy value only when unambiguous", () => {
    expect(legacyPct("0.5% Today")).toBe(0.5);
    expect(legacyPct("1% of account ($500) - two red trades and I'm done")).toBe(1);
    expect(legacyPct("1% or 2%")).toBeNull();
    expect(legacyPct("1-2%")).toBeNull();
    expect(legacyPct("0.5% per trade")).toBeNull();
    expect(legacyPct("$500")).toBeNull();
    expect(legacyPct("")).toBeNull();
  });
  it("resolves saved values over legacy text, and keeps note", () => {
    const row = { content: OLD, maxDailyLossPct: null };
    expect(resolvePlan(row)).toMatchObject({ pct: 0.5, prefilled: true });
    expect(resolvePlan({ ...row, maxDailyLossPct: 0 })).toMatchObject({ pct: 0, prefilled: false });
    expect(resolvePlan({ content: buildContent({ maxloss: "see rules" }), maxDailyLossPct: null }).pct).toBeNull();
  });
  it("keeps completion for legacy notes and counts a numeric-only value", () => {
    expect(fillCount(parseChunks(OLD), null)).toBe(5);
    const c = parseChunks(buildContent({ bias: "Bullish" }));
    expect(fillCount(c, null)).toBe(1);
    expect(fillCount(c, 0)).toBe(2);
  });
});

describe("autosave coordinator", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces and saves once with the latest payload", async () => {
    const save = vi.fn().mockResolvedValue();
    const s = createPlanSaver({ save, delay: 700 });
    s.schedule("2026-12-10", { content: "a" });
    s.schedule("2026-12-10", { content: "ab" });
    await vi.advanceTimersByTimeAsync(700);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("2026-12-10", { content: "ab" });
    expect(s.getState().status).toBe("saved");
  });
  it("flushes a pending save to its own date when navigating", async () => {
    const save = vi.fn().mockResolvedValue();
    const s = createPlanSaver({ save });
    s.schedule("2026-12-10", { content: "today text" });
    await s.flush(); // user clicks a past plan before the debounce fires
    s.schedule("2026-12-09", { content: "edit on other date" });
    await vi.advanceTimersByTimeAsync(700);
    expect(save.mock.calls).toEqual([
      ["2026-12-10", { content: "today text" }],
      ["2026-12-09", { content: "edit on other date" }],
    ]);
  });
  it("never retargets a pending save when another date is scheduled", async () => {
    const save = vi.fn().mockResolvedValue();
    const s = createPlanSaver({ save });
    s.schedule("A", { content: "1" });
    s.schedule("B", { content: "2" });
    await vi.advanceTimersByTimeAsync(700);
    expect(save.mock.calls.map((c) => c[0])).toEqual(["A", "B"]);
  });
  it("runs saves in order even when the first is slow", async () => {
    const order = [];
    const save = vi.fn((k, p) => new Promise((r) => setTimeout(() => { order.push(p.content); r(); }, k === "A" ? 500 : 10)));
    const s = createPlanSaver({ save });
    s.schedule("A", { content: "first" });
    s.schedule("B", { content: "second" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(order).toEqual(["first", "second"]);
  });
  it("keeps a failed save for recovery and retry", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("network")).mockResolvedValue();
    const s = createPlanSaver({ save });
    s.schedule("A", { content: "x" });
    await vi.advanceTimersByTimeAsync(700);
    expect(s.getState().status).toBe("error");
    expect(s.getUnsaved("A")).toEqual({ content: "x" });
    await s.retry();
    expect(save).toHaveBeenCalledTimes(2);
    expect(s.getState().status).toBe("saved");
    expect(s.getUnsaved("A")).toBeNull();
  });
});
