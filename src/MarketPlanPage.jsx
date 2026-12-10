import React, { useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect } from "react";
import {
  CalendarDays, Loader2, CheckCircle2, ChevronLeft, ChevronRight, History,
  Compass, MapPin, Crosshair, ShieldAlert, Ban, TrendingUp, TrendingDown, Minus,
  Check, AlertTriangle, RotateCcw,
} from "lucide-react";
import { fetchMarketPlan, fetchMarketPlanHistory, saveMarketPlan } from "./db";
import { todayISO, shiftDateStr } from "./lib/format";
import { Drawer, EmptyState, ListSkeleton } from "./components/ui/Primitives";
import {
  SECTION_DEFS, getSectionChunk, parseChunks, buildContent, parsePctInput, formatPct,
  pctToInputText, fillCount, sectionFilled, detectBias, countSetupLines, resolvePlan,
  createPlanSaver,
} from "./lib/marketPlan";

// The five sections, in the same order as PRE_MARKET_CHECKLIST_ITEMS in
// constants.js. Parsing/serialising lives in lib/marketPlan.js; this file is
// the UI. Plan text is still ONE string on disk; the numeric max daily loss
// is its own column (market_plans.max_daily_loss_pct).
const SECTION_UI = {
  bias: {
    icon: Compass,
    prompt: "What's your directional thesis today?",
    placeholder: "e.g. Bullish above 2,015 while price holds the daily FVG…",
  },
  levels: {
    icon: MapPin,
    prompt: "Zones, liquidity, order blocks, FVGs, highs & lows.",
    placeholder: "2,015 — daily FVG\n2,032 — prior day high / liquidity\n1,998 — weekly OB",
  },
  setups: {
    icon: Crosshair,
    prompt: "What exact setup are you waiting for?",
    placeholder: "5m CHoCH off the FVG, confirm with displacement, enter on retest…",
  },
  maxloss: {
    icon: ShieldAlert,
    prompt: "Your hard stop for the day. Non-negotiable.",
    placeholder: "Optional note, e.g. two red trades and I'm done.",
  },
  avoid: {
    icon: Ban,
    prompt: "What would make you sit out today?",
    placeholder: "High-impact news in the first hour, choppy pre-market, no clean HTF level nearby…",
  },
};
const SECTIONS = SECTION_DEFS.map((d) => ({ ...d, ...SECTION_UI[d.key] }));
const TOTAL = SECTIONS.length;

function formatDateLabel(dateStr, todayStr) {
  if (dateStr === todayStr) return "Today";
  if (dateStr === shiftDateStr(todayStr, -1)) return "Yesterday";
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function formatFullDate(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
}

const BIAS_META = {
  Bullish: { icon: TrendingUp, color: "text-emerald-400", bg: "bg-emerald-500/10", border: "border-emerald-400/70" },
  Bearish: { icon: TrendingDown, color: "text-rose-400", bg: "bg-rose-500/10", border: "border-rose-400/70" },
  Neutral: { icon: Minus, color: "text-amber-400", bg: "bg-amber-500/10", border: "border-amber-400/70" },
};

// Shared look for small toggle chips (bias / setup chips).
const chipBase = "flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]";
const chipIdle = "bg-white/[0.03] border-white/[0.16] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:border-white/30";

/* ---------------- small building blocks ---------------- */

// Grows with its content (one line for "1H FVG", more for longer notes) and
// keeps line breaks. Re-measures when the value changes or the width does
// (e.g. rotating a phone), so wrapped text never gets clipped.
function useAutoGrow(ref, value) {
  const measure = useCallback(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  }, [ref]);
  useLayoutEffect(measure, [value, measure]);
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);
}

function GrowTextarea({ value, onChange, readOnly, placeholder, autoFocus, ariaLabel, className = "" }) {
  const ref = useRef(null);
  useAutoGrow(ref, value);
  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      readOnly={readOnly}
      autoFocus={autoFocus}
      aria-label={ariaLabel}
      placeholder={readOnly ? "Nothing written here." : placeholder}
      rows={1}
      className={`block w-full bg-transparent outline-none focus-visible:outline-none resize-none px-3 py-2 text-sm leading-6 text-[var(--text-primary)] placeholder:text-[var(--text-muted)] ${className}`}
    />
  );
}

function BiasPicker({ value, onPick, disabled }) {
  return (
    <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Bias">
      {["Bullish", "Neutral", "Bearish"].map((opt) => {
        const meta = BIAS_META[opt];
        const Icon = meta.icon;
        const active = value === opt;
        return (
          <button
            key={opt}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            onClick={() => onPick(opt)}
            className={`${chipBase} ${active ? `${meta.bg} ${meta.border} ${meta.color} border-2 pl-[9px] pr-[9px] py-[5px]` : chipIdle} ${disabled ? "opacity-50 pointer-events-none" : ""}`}
          >
            {active ? <Check size={12} strokeWidth={3} /> : <Icon size={12} />}
            {opt}
          </button>
        );
      })}
    </div>
  );
}

// Quick-insert chips for setups from the trader's Setups library. Appends the
// name rather than replacing, since a plan can reference several setups.
function SetupChips({ options, value, onPick, disabled }) {
  if (!options?.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 mb-2">
      {options.map((s) => {
        const already = new RegExp(`(^|\\W)${s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\W|$)`, "i").test(value || "");
        return (
          <button
            key={s.id}
            type="button"
            disabled={disabled}
            aria-pressed={already}
            onClick={() => {
              const trimmed = (value || "").trim();
              onPick(trimmed ? `${trimmed}, ${s.name}` : s.name);
            }}
            className={`${chipBase} ${already ? "bg-[var(--accent)]/10 border-[var(--accent)]/60 text-[var(--accent-hover)]" : chipIdle} ${disabled ? "opacity-50 pointer-events-none" : ""}`}
          >
            <Crosshair size={11} />
            {s.name}
          </button>
        );
      })}
    </div>
  );
}

function SectionEditor({ section, value, onChange, filled, readOnly, autoFocus, setupOptions, pct }) {
  const Icon = section.icon;
  const isRisk = section.key === "maxloss";
  const isAvoid = section.key === "avoid";
  const emphasised = isRisk || isAvoid;
  const bias = section.key === "bias" ? detectBias(value) : null;
  const [focused, setFocused] = useState(false);
  const accent = isRisk ? "amber" : "rose";

  const applyBias = (label) => {
    if (readOnly) return;
    // Only strip a LEADING bias tag (the one this picker writes).
    const stripped = value.trim().replace(/^(bullish|bearish|neutral)\b[\s.,:-]*/i, "");
    onChange(stripped ? `${label}. ${stripped}` : label);
  };

  return (
    <section className="py-3.5 first:pt-1 last:pb-3" aria-labelledby={`mp-${section.key}`}>
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 border transition-colors ${
              isRisk ? "bg-amber-500/10 border-amber-500/30 text-amber-400"
              : isAvoid ? "bg-rose-500/10 border-rose-500/30 text-rose-400"
              : filled ? "bg-[var(--accent)]/10 border-[var(--accent)]/30 text-[var(--accent)]"
              : "bg-white/[0.04] border-white/[0.14] text-[var(--text-tertiary)]"}`}
          >
            <Icon size={13} />
          </div>
          <div className="min-w-0">
            <h3 id={`mp-${section.key}`} className="text-sm font-semibold text-[var(--text-primary)] leading-tight">{section.label}</h3>
            <p className="text-xs text-[var(--text-tertiary)] mt-0.5 leading-snug">{section.prompt}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0 pt-0.5">
          {isRisk && pct != null && (
            <span className="tj-mono text-xs font-bold text-amber-400 bg-amber-500/10 border border-amber-500/30 px-2 py-0.5 rounded-md">
              {formatPct(pct)}
            </span>
          )}
          {filled ? (
            <CheckCircle2 size={14} className="text-[var(--accent)]" aria-label="Complete" />
          ) : (
            <span className="w-3.5 h-3.5 rounded-full border border-dashed border-white/30" aria-label="Not filled yet" />
          )}
        </div>
      </div>

      {section.key === "bias" && (
        <div className="mb-2">
          <BiasPicker value={bias} onPick={applyBias} disabled={readOnly} />
        </div>
      )}
      {section.key === "setups" && setupOptions?.length > 0 && (
        <SetupChips options={setupOptions} value={value} onPick={onChange} disabled={readOnly} />
      )}

      <div
        onFocusCapture={() => setFocused(true)}
        onBlurCapture={() => setFocused(false)}
        className={`rounded-lg border transition-colors duration-150 ${
          focused ? "border-[var(--accent)]/70 ring-2 ring-[var(--accent)]/30 bg-white/[0.02]" : "border-white/[0.14] bg-white/[0.015] hover:border-white/25"
        } ${emphasised ? `border-l-[3px] ${accent === "amber" ? "border-l-amber-400/70" : "border-l-rose-400/70"}` : ""}`}
      >
        <GrowTextarea
          value={value}
          onChange={onChange}
          readOnly={readOnly}
          autoFocus={autoFocus}
          ariaLabel={isRisk ? "Max daily loss note (optional)" : section.label}
          placeholder={section.placeholder}
        />
      </div>
    </section>
  );
}

// Max loss gets a numeric % field (the source of truth for the summary) next
// to the optional free-text note.
function MaxLossEditor({ section, note, onNote, pctText, onPct, pct, prefilled, readOnly }) {
  const Icon = section.icon;
  const filled = pct != null || !!note.trim();
  const [focused, setFocused] = useState(false);
  return (
    <section className="py-3.5" aria-labelledby="mp-maxloss">
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 border bg-amber-500/10 border-amber-500/30 text-amber-400">
            <Icon size={13} />
          </div>
          <div className="min-w-0">
            <h3 id="mp-maxloss" className="text-sm font-semibold text-[var(--text-primary)] leading-tight">{section.label}</h3>
            <p className="text-xs text-[var(--text-tertiary)] mt-0.5 leading-snug">{section.prompt}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0 pt-0.5">
          {pct != null && (
            <span className="tj-mono text-xs font-bold text-amber-400 bg-amber-500/10 border border-amber-500/30 px-2 py-0.5 rounded-md">
              {formatPct(pct)}
            </span>
          )}
          {filled ? <CheckCircle2 size={14} className="text-[var(--accent)]" aria-label="Complete" /> : <span className="w-3.5 h-3.5 rounded-full border border-dashed border-white/30" aria-label="Not filled yet" />}
        </div>
      </div>

      <div className="flex flex-col sm:flex-row gap-2 sm:items-start">
        <label className="shrink-0">
          <span className="sr-only">Max daily loss, percent</span>
          <span
            className={`flex items-center w-full sm:w-32 rounded-lg border border-l-[3px] border-l-amber-400/70 transition-colors ${
              focused ? "border-[var(--accent)]/70 ring-2 ring-[var(--accent)]/30 bg-white/[0.02]" : "border-white/[0.14] bg-white/[0.015] hover:border-white/25"}`}
          >
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={pctText}
              onChange={(e) => onPct(e.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              readOnly={readOnly}
              placeholder="0.5"
              aria-describedby="mp-pct-hint"
              className="tj-mono flex-1 min-w-0 bg-transparent outline-none focus-visible:outline-none px-3 py-2 text-sm leading-6 text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <span className="pr-3 text-sm font-semibold text-[var(--text-tertiary)]" aria-hidden="true">%</span>
          </span>
        </label>
        <div
          className="flex-1 min-w-0 rounded-lg border border-white/[0.14] bg-white/[0.015] hover:border-white/25 focus-within:border-[var(--accent)]/70 focus-within:ring-2 focus-within:ring-[var(--accent)]/30 focus-within:bg-white/[0.02] transition-colors"
        >
          <GrowTextarea value={note} onChange={onNote} readOnly={readOnly} ariaLabel="Max daily loss note (optional)" placeholder={section.placeholder} />
        </div>
      </div>
      <p id="mp-pct-hint" className="text-xs text-[var(--text-muted)] mt-1.5">
        {prefilled ? "Filled in from your earlier note. Edit it to confirm." : "Percent of your account. Leave empty if you don't set one."}
      </p>
    </section>
  );
}

function GlanceItem({ label, children }) {
  return (
    <div className="min-w-0 px-3 first:pl-0">
      <div className="text-[11px] font-medium uppercase tracking-wide text-[var(--text-tertiary)]">{label}</div>
      <div className="text-sm mt-0.5 truncate">{children}</div>
    </div>
  );
}

function SaveStatus({ state, editable, onRetry }) {
  if (!editable) {
    return <span className="text-xs font-medium text-[var(--text-secondary)] bg-white/[0.06] border border-white/15 px-2.5 py-1 rounded-full">Read-only</span>;
  }
  const { status, error } = state;
  return (
    <div className="min-h-6 flex items-center justify-end" role="status" aria-live="polite">
      {status === "saving" && (
        <span className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]"><Loader2 size={12} className="animate-spin" /> Saving…</span>
      )}
      {status === "dirty" && <span className="text-xs text-[var(--text-secondary)]">Unsaved changes</span>}
      {status === "saved" && (
        <span className="flex items-center gap-1.5 text-xs text-emerald-400"><CheckCircle2 size={13} /> Saved</span>
      )}
      {status === "idle" && <span className="text-xs text-[var(--text-tertiary)]">Autosave on</span>}
      {status === "error" && (
        <span className="flex items-center gap-2 text-xs text-rose-300">
          <AlertTriangle size={13} className="shrink-0" />
          <span className="max-w-[220px] truncate" title={error?.message}>Couldn't save{error?.message ? `: ${error.message}` : ""}</span>
          <button onClick={onRetry} className="flex items-center gap-1 font-semibold underline underline-offset-2 hover:text-rose-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] rounded">
            <RotateCcw size={11} /> Retry
          </button>
        </span>
      )}
    </div>
  );
}

function HistoryList({ history, loading, viewDate, today, onSelect }) {
  if (loading) return <ListSkeleton rows={5} />;
  if (history.length === 0) {
    return (
      <EmptyState compact icon={CalendarDays} title="No plans logged yet" sub="Your daily plans will build a timeline here as you write them." />
    );
  }
  return (
    <div className="relative py-2">
      <div className="absolute left-[26px] top-2 bottom-2 w-px bg-white/[0.12]" aria-hidden="true" />
      <ul>
        {history.map((p) => {
          const active = p.planDate === viewDate;
          const chunks = parseChunks(p.content || "");
          const pPct = p.maxDailyLossPct;
          const planFilled = fillCount(chunks, pPct);
          const planComplete = planFilled === TOTAL;
          const planBias = detectBias(chunks.bias);
          const preview = SECTIONS.map((s) => chunks[s.key]).find((v) => v?.trim()) || (pPct != null ? `Max daily loss ${formatPct(pPct)}` : "No content written");
          return (
            <li key={p.id}>
              <button
                onClick={() => onSelect(p.planDate)}
                aria-current={active ? "date" : undefined}
                className={`relative w-full text-left pl-[52px] pr-4 py-3 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)] ${
                  active ? "bg-[var(--accent)]/15 shadow-[inset_3px_0_0_var(--accent)]" : "hover:bg-white/[0.05]"
                }`}
              >
                <span
                  className={`absolute left-[22px] top-4 w-2.5 h-2.5 rounded-full border-2 transition-colors ${
                    active ? "bg-[var(--accent)] border-[var(--accent)]"
                    : planFilled > 0 ? "bg-[var(--bg-secondary)] border-[var(--accent)]/70"
                    : "bg-[var(--bg-secondary)] border-white/30"}`}
                />
                <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                  <span className={`text-xs font-semibold ${active ? "text-[var(--accent-hover)]" : "text-[var(--text-primary)]"}`}>
                    {formatDateLabel(p.planDate, today)}
                  </span>
                  {planBias && (
                    <span className={`flex items-center gap-0.5 text-[11px] font-semibold uppercase ${BIAS_META[planBias].color}`}>
                      {React.createElement(BIAS_META[planBias].icon, { size: 10 })}
                      {planBias}
                    </span>
                  )}
                  <span
                    className={`ml-auto text-[11px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-full ${
                      planComplete ? "bg-emerald-500/15 text-emerald-400"
                      : planFilled > 0 ? "bg-amber-500/15 text-amber-400"
                      : "bg-white/[0.07] text-[var(--text-tertiary)]"}`}
                  >
                    {planComplete ? "Done" : planFilled > 0 ? `${planFilled}/${TOTAL}` : "Empty"}
                  </span>
                </div>
                <p className="text-xs text-[var(--text-tertiary)] line-clamp-2 leading-relaxed">{preview}</p>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/* ---------------- main page ---------------- */

export default function MarketPlanPage({ session, toast, setups = [] }) {
  const userId = session.user.id;
  const activeSetupOptions = setups.filter((s) => s.status !== "archived");
  const today = todayISO();
  const [viewDate, setViewDate] = useState(today);
  const [content, setContent] = useState("");
  const [pct, setPct] = useState(null);          // number | null (null = not set, 0 = explicit 0%)
  const [pctText, setPctText] = useState("");    // what's typed in the field ("0." while typing)
  const [prefilled, setPrefilled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saveState, setSaveState] = useState({ status: "idle", error: null });
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);

  const notifyRef = useRef(toast);
  notifyRef.current = toast;
  const notify = (msg, type) => notifyRef.current?.(msg, type);

  const loadHistory = useCallback(() => {
    fetchMarketPlanHistory(userId)
      .then(setHistory)
      .catch(() => {})
      .finally(() => setHistoryLoading(false));
  }, [userId]);

  // One saver per mounted page. Every save is bound to the date it was made
  // for, and runs in order (see lib/marketPlan.js).
  const saver = useMemo(
    () => createPlanSaver({
      save: async (date, payload) => {
        await saveMarketPlan(userId, date, payload.content, payload.pct);
        loadHistory();
      },
      onState: setSaveState,
    }),
    [userId, loadHistory],
  );

  useEffect(() => { loadHistory(); }, [loadHistory]);

  // Don't lose a pending edit when the tab is hidden, the page is closed or the
  // user leaves this page.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") saver.flush(); };
    const onUnload = (e) => {
      if (saver.hasUnsaved()) { saver.flush(); e.preventDefault(); e.returnValue = ""; }
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("beforeunload", onUnload);
      saver.flush();
    };
  }, [saver]);

  // Load the plan for the selected date. Any pending save is flushed first
  // (to ITS OWN date) so we never read stale data, and a stale response from
  // a date the user already left is ignored.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        await saver.flush();
        const plan = await fetchMarketPlan(userId, viewDate);
        if (cancelled) return;
        const unsaved = saver.getUnsaved(viewDate); // failed save for this date wins over the server copy
        const resolved = unsaved
          ? { content: unsaved.content, pct: unsaved.pct, prefilled: false }
          : resolvePlan(plan);
        setContent(resolved.content);
        setPct(resolved.pct);
        setPctText(pctToInputText(resolved.pct));
        setPrefilled(resolved.prefilled);
      } catch (err) {
        if (!cancelled) notify(err.message || "Failed to load plan.", "error");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewDate, userId, saver]);

  const editable = viewDate === today; // past days are read-only
  const chunks = useMemo(() => parseChunks(content), [content]);
  const filled = fillCount(chunks, pct);
  const bias = detectBias(chunks.bias);
  const setupCount = countSetupLines(chunks.setups);
  const riskLabel = formatPct(pct);

  const commit = (nextContent, nextPct) => {
    if (!editable) return;
    saver.schedule(viewDate, { content: nextContent, pct: nextPct });
  };

  const handleSectionChange = (key, value) => {
    const nextContent = buildContent({ ...chunks, [key]: value });
    setContent(nextContent);
    commit(nextContent, pct);
  };

  const handlePctChange = (raw) => {
    const r = parsePctInput(raw);
    if (!r.ok) return; // ignore keystrokes that aren't a valid 0-100 number
    setPctText(r.text);
    setPct(r.value);
    setPrefilled(false);
    commit(content, r.value);
  };

  const goToPrevDay = () => setViewDate(shiftDateStr(viewDate, -1));
  const goToNextDay = () => { if (viewDate < today) setViewDate(shiftDateStr(viewDate, 1)); };
  const selectPastPlan = (date) => { setViewDate(date); setHistoryOpen(false); };

  useEffect(() => {
    if (!historyOpen) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setHistoryOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [historyOpen]);

  const navBtn = "w-8 h-8 rounded-lg flex items-center justify-center text-[var(--text-secondary)] border border-white/[0.14] hover:text-[var(--text-primary)] hover:bg-white/[0.06] hover:border-white/30 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-30 disabled:pointer-events-none";

  return (
    <div className="flex flex-col lg:flex-row h-[calc(100dvh-64px)] md:h-[calc(100dvh-72px)] w-full max-w-full overflow-x-hidden">
      {/* ---------- main editor ---------- */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        <div className="px-4 sm:px-6 lg:px-7 pt-4 pb-3 border-b border-white/[0.12] shrink-0">
          {/* date navigation + save state (the page title lives in the top bar) */}
          <div className="flex items-center justify-between gap-x-3 gap-y-2 flex-wrap">
            <div className="flex items-center gap-2 min-w-0">
              <button onClick={goToPrevDay} aria-label="Previous day" className={navBtn}><ChevronLeft size={15} /></button>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-[var(--text-primary)] leading-tight truncate">
                  {formatDateLabel(viewDate, today)}
                </div>
                <div className="text-xs text-[var(--text-secondary)] leading-tight truncate">{formatFullDate(viewDate)}</div>
              </div>
              <button onClick={goToNextDay} disabled={viewDate >= today} aria-label="Next day" className={navBtn}><ChevronRight size={15} /></button>
              {viewDate !== today && (
                <button onClick={() => setViewDate(today)} className="text-xs font-semibold text-[var(--accent-hover)] hover:underline underline-offset-2 px-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]">
                  Jump to today
                </button>
              )}
            </div>

            <div className="flex items-center gap-2.5 ml-auto">
              <button
                onClick={() => setHistoryOpen(true)}
                aria-haspopup="dialog"
                className="lg:hidden flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)] px-3 h-8 rounded-lg border border-white/[0.18] bg-white/[0.04] hover:bg-white/[0.08] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              >
                <History size={13} className="text-[var(--accent)]" /> Past plans
                {history.length > 0 && <span className="tj-mono text-[11px] text-[var(--text-tertiary)]">{history.length}</span>}
              </button>
              <SaveStatus state={saveState} editable={editable} onRetry={() => saver.retry()} />
            </div>
          </div>

          {/* one completion indicator */}
          <div className="flex items-center gap-3 mt-3">
            <div className="flex-1 h-1.5 rounded-full bg-white/[0.1] overflow-hidden max-w-xs" role="progressbar" aria-valuemin={0} aria-valuemax={TOTAL} aria-valuenow={filled} aria-label="Sections complete">
              <div className="h-full tj-gradient-bg transition-all duration-500 rounded-full" style={{ width: `${(filled / TOTAL) * 100}%` }} />
            </div>
            <span className="text-xs font-medium text-[var(--text-secondary)] whitespace-nowrap">{filled}/{TOTAL} sections complete</span>
          </div>

          {/* at a glance */}
          <div className="mt-3 grid grid-cols-3 divide-x divide-white/[0.12] rounded-lg border border-white/[0.12] bg-white/[0.02] px-3 py-2" aria-label="At a glance">
            <GlanceItem label="Bias">
              {bias ? (
                <span className={`inline-flex items-center gap-1 font-semibold ${BIAS_META[bias].color}`}>
                  {React.createElement(BIAS_META[bias].icon, { size: 12 })}{bias}
                </span>
              ) : <span className="text-[var(--text-muted)]">—</span>}
            </GlanceItem>
            <GlanceItem label="Max daily loss">
              <span className={riskLabel ? "text-amber-400 font-semibold tj-mono" : "text-[var(--text-muted)]"}>{riskLabel || "—"}</span>
            </GlanceItem>
            <GlanceItem label="Setups">
              <span className="text-[var(--text-primary)] font-medium tj-mono">{setupCount || "—"}</span>
            </GlanceItem>
          </div>
        </div>

        {/* editor body */}
        {loading ? (
          <div className="flex-1 min-h-0 px-4 sm:px-6 lg:px-7 py-4"><ListSkeleton rows={5} className="max-w-2xl mx-auto" /></div>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden tj-scrollbar px-4 sm:px-6 lg:px-7 py-1">
            <div className="max-w-2xl mx-auto divide-y divide-white/[0.1] min-w-0">
              {SECTIONS.map((s, i) =>
                s.key === "maxloss" ? (
                  <MaxLossEditor
                    key={s.key}
                    section={s}
                    note={chunks.maxloss}
                    onNote={(v) => handleSectionChange("maxloss", v)}
                    pctText={pctText}
                    onPct={handlePctChange}
                    pct={pct}
                    prefilled={prefilled}
                    readOnly={!editable}
                  />
                ) : (
                  <SectionEditor
                    key={s.key}
                    section={s}
                    value={chunks[s.key]}
                    onChange={(v) => handleSectionChange(s.key, v)}
                    filled={sectionFilled(s.key, chunks, pct)}
                    readOnly={!editable}
                    autoFocus={editable && i === 0 && !chunks[s.key]}
                    setupOptions={s.key === "setups" ? activeSetupOptions : undefined}
                    pct={pct}
                  />
                ),
              )}
              <div className="h-4" />
            </div>
          </div>
        )}
      </div>

      {/* ---------- wide screens: history timeline rail ---------- */}
      <aside className="hidden lg:flex w-80 shrink-0 border-l border-white/[0.12] flex-col bg-white/[0.02]" aria-label="Past plans">
        <div className="flex items-center gap-1.5 px-5 py-3.5 border-b border-white/[0.12] shrink-0">
          <History size={13} className="text-[var(--accent)]" />
          <h2 className="text-xs font-semibold uppercase tracking-wide text-[var(--text-secondary)]">Past plans</h2>
          {!historyLoading && history.length > 0 && <span className="ml-auto text-xs tj-mono text-[var(--text-tertiary)]">{history.length}</span>}
        </div>
        <div className="flex-1 overflow-y-auto tj-scrollbar">
          <HistoryList history={history} loading={historyLoading} viewDate={viewDate} today={today} onSelect={selectPastPlan} />
        </div>
      </aside>

      {/* ---------- narrower screens: same list in the shared drawer ---------- */}
      <Drawer open={historyOpen} onClose={() => setHistoryOpen(false)} title="Past plans">
        <div className="-m-5">
          <HistoryList history={history} loading={historyLoading} viewDate={viewDate} today={today} onSelect={selectPastPlan} />
        </div>
      </Drawer>
    </div>
  );
}
