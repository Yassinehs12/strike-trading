import React, { useState } from "react";
import { Check, Wallet, Plus, ShieldCheck, Upload, X, Sparkles, ArrowRight } from "lucide-react";
import { Card } from "./Primitives";

const key = (userId) => `strike_onboarding_dismissed_${userId || "anon"}`;
const readDismissed = (userId) => { try { return localStorage.getItem(key(userId)) === "1"; } catch { return false; } };

// First-run checklist for the dashboard. Progress is derived purely from the
// user's real data (accounts / trades / challenges) so there is no extra
// table or state to keep in sync: it can't get out of date or be "gamed".
// Hidden once everything is done, dismissed, or the user is clearly
// established (10+ trades).
export const OnboardingChecklist = ({ userId, accounts = [], trades = [], challenges = [], onLogTrade, setActive, username }) => {
  const [dismissed, setDismissed] = useState(() => readDismissed(userId));

  const steps = [
    { id: "account", icon: Wallet, title: "Add a trading account", sub: "Live, demo or a prop firm evaluation.", done: accounts.length > 0, cta: "Add account", run: () => setActive && setActive("journal") },
    { id: "trade", icon: Plus, title: "Log your first trade", sub: "Enter one by hand or import a CSV from MT4/MT5.", done: trades.length > 0, cta: "Log trade", run: () => onLogTrade && onLogTrade(), alt: { icon: Upload, label: "Import CSV", run: () => setActive && setActive("journal") } },
    { id: "challenge", icon: ShieldCheck, title: "Track a challenge or goal", sub: "Follow drawdown and profit targets automatically.", done: challenges.length > 0, cta: "Set up", run: () => setActive && setActive("challenges") },
  ];
  const doneCount = steps.filter((s) => s.done).length;

  if (dismissed || doneCount === steps.length || trades.length >= 10) return null;

  const dismiss = () => {
    try { localStorage.setItem(key(userId), "1"); } catch { /* storage unavailable */ }
    setDismissed(true);
  };
  const next = steps.find((s) => !s.done);

  return (
    <Card className="p-5 md:p-6 relative overflow-hidden">
      <div className="absolute inset-0 opacity-[0.07] pointer-events-none" style={{ backgroundImage: "radial-gradient(circle at 12% 0%, var(--accent), transparent 55%)" }} />
      <button onClick={dismiss} aria-label="Dismiss getting started" className="absolute top-3 right-3 text-[var(--text-muted)] hover:text-[var(--text-primary)] p-1"><X size={15} /></button>
      <div className="relative">
        <div className="flex items-center gap-3 mb-4 pr-6">
          <div className="w-10 h-10 rounded-xl tj-gradient-bg flex items-center justify-center shrink-0"><Sparkles size={18} className="text-white" /></div>
          <div className="min-w-0 flex-1">
            <h3 className="font-bold text-[var(--text-primary)] leading-tight">Welcome{username ? `, ${username}` : ""}. Let's get you set up</h3>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">{doneCount} of {steps.length} done. It takes about two minutes.</p>
          </div>
        </div>
        <div className="h-1.5 rounded-full bg-[var(--bg-tertiary)] overflow-hidden mb-4" role="progressbar" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={doneCount}>
          <div className="h-full tj-gradient-bg transition-all duration-500" style={{ width: `${(doneCount / steps.length) * 100}%` }} />
        </div>
        <ul className="grid md:grid-cols-3 gap-3">
          {steps.map((s) => {
            const Icon = s.icon;
            const isNext = next?.id === s.id;
            return (
              <li key={s.id} className={`rounded-xl border p-3.5 flex flex-col gap-2 ${isNext ? "border-[var(--accent)]/50 bg-[var(--accent-soft)]" : "border-[var(--card-border)]"} ${s.done ? "opacity-70" : ""}`}>
                <div className="flex items-start gap-2.5">
                  <span className={`w-6 h-6 rounded-full flex items-center justify-center shrink-0 ${s.done ? "bg-emerald-500/20 text-emerald-400" : "bg-[var(--bg-tertiary)] text-[var(--text-muted)]"}`}>
                    {s.done ? <Check size={13} strokeWidth={3} /> : <Icon size={12} />}
                  </span>
                  <div className="min-w-0">
                    <div className={`text-sm font-semibold text-[var(--text-primary)] leading-tight ${s.done ? "line-through decoration-[var(--text-faint)]" : ""}`}>{s.title}</div>
                    <div className="text-xs text-[var(--text-muted)] mt-0.5 leading-snug">{s.sub}</div>
                  </div>
                </div>
                {!s.done && (
                  <div className="flex items-center gap-2 mt-auto pt-1">
                    <button onClick={s.run} className={`flex items-center gap-1 text-xs font-semibold px-3 py-1.5 rounded-lg transition-all active:scale-95 ${isNext ? "tj-gradient-bg text-white hover:opacity-90" : "bg-[var(--bg-tertiary)] hover:bg-[var(--bg-quaternary)] text-[var(--text-primary)]"}`}>
                      {s.cta} <ArrowRight size={12} />
                    </button>
                    {s.alt && (
                      <button onClick={s.alt.run} className="flex items-center gap-1 text-xs font-medium text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition-colors">
                        <s.alt.icon size={12} /> {s.alt.label}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Card>
  );
};
