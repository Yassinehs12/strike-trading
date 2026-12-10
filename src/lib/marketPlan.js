// Pure logic for the Daily Market Plan page (no React, no network) so the
// parsing rules and the save/race handling can be unit-tested.
//
// Storage contract (unchanged): a plan's text lives in ONE string on disk,
// written as five labelled chunks ("Label:\n...text...") joined by blank
// lines. The numeric max daily loss lives in its own nullable column,
// market_plans.max_daily_loss_pct (NULL = not set, 0 = an explicit 0%).

export const SECTION_DEFS = [
  { key: "bias", label: "Bias for today", legacy: [] },
  { key: "levels", label: "Key levels to watch", legacy: [] },
  { key: "setups", label: "Setups I'm looking for", legacy: [] },
  { key: "maxloss", label: "Max loss for the day", legacy: [] },
  // Renamed from "Anything that would keep me out of the market today".
  // Old plans on disk still use the old label, so both are accepted when
  // reading; new saves always write the new label.
  { key: "avoid", label: "No-trade conditions", legacy: ["Anything that would keep me out of the market today"] },
];

const labelsOf = (def) => [def.label, ...def.legacy];

function findLabel(content, def, from = 0) {
  let best = -1;
  let len = 0;
  for (const l of labelsOf(def)) {
    const i = content.indexOf(`${l}:`, from);
    if (i !== -1 && (best === -1 || i < best)) { best = i; len = l.length + 1; }
  }
  return { index: best, len };
}

export function getSectionChunk(content, sectionKey) {
  if (!content) return "";
  const idx = SECTION_DEFS.findIndex((s) => s.key === sectionKey);
  const def = SECTION_DEFS[idx];
  const start = findLabel(content, def);
  if (start.index === -1) return "";
  const from = start.index + start.len;
  // The chunk ends where the nearest LATER section begins (so a missing
  // middle section can't swallow the ones after it).
  let end = -1;
  for (const next of SECTION_DEFS.slice(idx + 1)) {
    const n = findLabel(content, next, from);
    if (n.index !== -1 && (end === -1 || n.index < end)) end = n.index;
  }
  const chunk = end === -1 ? content.slice(from) : content.slice(from, end);
  // Drop exactly one leading newline (the one right after "Label:") and
  // trailing blank lines; keep everything else so typed text round-trips.
  return chunk.replace(/^\n/, "").replace(/\n+$/, "");
}

export function parseChunks(content) {
  const c = {};
  SECTION_DEFS.forEach((s) => { c[s.key] = getSectionChunk(content, s.key); });
  return c;
}

export function buildContent(chunks) {
  return SECTION_DEFS.map((s) => `${s.label}:\n${chunks[s.key] || ""}`.replace(/\n+$/, "\n")).join("\n\n");
}

/* ---------------- max daily loss ---------------- */

// Typed input -> { ok, text, value }. Accepts "0.5", "0,5", ".5", "1", "". At
// most 3 integer digits and 2 decimals, 0-100. `text` is what to show in the
// field; `value` is the number (or null when empty).
export function parsePctInput(raw) {
  let text = String(raw ?? "").replace(",", ".").replace(/\s+/g, "");
  if (text === "") return { ok: true, text: "", value: null };
  if (!/^\d{0,3}(\.\d{0,2})?$/.test(text)) return { ok: false, text, value: null };
  if (text === ".") return { ok: true, text, value: null };
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0 || value > 100) return { ok: false, text, value: null };
  return { ok: true, text, value };
}

// 0.5 -> "0.5%", 1 -> "1%", 0 -> "0%", null -> null (empty is NOT 0).
export function formatPct(value) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return `${Number(Number(value).toFixed(3))}%`;
}

export function pctToInputText(value) {
  return value == null ? "" : String(Number(Number(value).toFixed(3)));
}

// Reads a number out of an OLD free-text risk entry, but only when it is
// unambiguous: exactly one percentage, not a range ("1-2%", "1% to 2%"), not
// a per-trade figure ("0.5% per trade"), and within 0-100. Anything else
// returns null and the text is simply kept as a note.
export function legacyPct(text) {
  const t = String(text || "");
  const matches = [...t.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g)];
  if (matches.length !== 1) return null;
  if (/\d\s*(?:-|–|—|to)\s*\d/i.test(t)) return null;
  if (/(per|each|every|a)\s+trade|\/\s*trade/i.test(t)) return null;
  const n = Number(matches[0][1].replace(",", "."));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

/* ---------------- summary helpers ---------------- */

// A section counts as complete when it has text; Max loss also counts when
// the numeric field is set (including an explicit 0%). Old plans with a
// free-text risk note therefore keep their completion status.
export function sectionFilled(key, chunks, pct) {
  if (key === "maxloss" && pct != null) return true;
  return !!chunks[key]?.trim();
}

export function fillCount(chunks, pct) {
  return SECTION_DEFS.reduce((n, s) => n + (sectionFilled(s.key, chunks, pct) ? 1 : 0), 0);
}

// Only the bias TAG the picker writes at the start of the text. Words like
// "short" later in the sentence describe a setup, not the daily bias.
export function detectBias(text) {
  const m = (text || "").trim().match(/^(bullish|bearish|neutral)\b/i);
  if (!m) return null;
  const w = m[1].toLowerCase();
  return w[0].toUpperCase() + w.slice(1);
}

export function countSetupLines(text) {
  if (!text?.trim()) return 0;
  return text.split("\n").filter((l) => l.trim()).length;
}

// Resolves a stored plan row into editor state. A saved numeric value always
// wins. Without one, an unambiguous legacy percentage in the note is used to
// prefill the field (the note itself is untouched).
export function resolvePlan(plan) {
  const content = plan?.content || "";
  const saved = plan?.maxDailyLossPct ?? null;
  if (saved != null) return { content, pct: Number(saved), prefilled: false };
  const guess = legacyPct(getSectionChunk(content, "maxloss"));
  return { content, pct: guess, prefilled: guess != null };
}

/* ---------------- autosave coordinator ---------------- */

// Debounced, serialized saves that are always tied to the plan date they
// were made for. Guarantees:
//  - a pending save for date A is flushed to A (never written to B) when the
//    user navigates or edits another date;
//  - saves run one at a time, in order, so a slow earlier response can't
//    overwrite a later one;
//  - a failed save is kept (getUnsaved) so navigating away and back does not
//    lose what was typed, and can be retried.
// States: idle | dirty | saving | saved | error.
export function createPlanSaver({ save, delay = 700, onState }) {
  let timer = null;
  let pending = null; // { key, payload }
  let failed = null;  // { key, payload }
  let inflight = 0;
  let chain = Promise.resolve();
  let state = { status: "idle", error: null };

  const emit = (patch) => {
    state = { ...state, ...patch };
    onState?.(state);
  };

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!pending) return chain;
    const job = pending;
    pending = null;
    inflight += 1;
    emit({ status: "saving", error: null });
    chain = chain
      .then(() => save(job.key, job.payload))
      .then(
        () => {
          if (failed && failed.key === job.key) failed = null;
          inflight -= 1;
          if (!pending && inflight === 0 && !failed) emit({ status: "saved", error: null });
        },
        (err) => {
          failed = job;
          inflight -= 1;
          emit({ status: "error", error: err });
        },
      );
    return chain;
  }

  function schedule(key, payload) {
    if (pending && pending.key !== key) flush(); // never retarget a pending save
    if (failed && failed.key === key) failed = null; // newer edit supersedes it
    pending = { key, payload };
    emit({ status: "dirty", error: null });
    clearTimeout(timer);
    timer = setTimeout(flush, delay);
  }

  function retry() {
    if (!failed) return chain;
    if (!pending) pending = failed;
    failed = null;
    return flush();
  }

  return {
    schedule,
    flush,
    retry,
    // Unsaved edits for a given date (pending or failed), if any.
    getUnsaved: (key) => (pending?.key === key ? pending.payload : failed?.key === key ? failed.payload : null),
    hasUnsaved: () => !!pending || !!failed || inflight > 0,
    getState: () => state,
    reset: () => { clearTimeout(timer); timer = null; pending = null; failed = null; emit({ status: "idle", error: null }); },
  };
}
