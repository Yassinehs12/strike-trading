-- Numeric "Max daily loss" for the Daily Market Plan.
-- NULL = not set; 0 = an explicit 0%. Additive and safe to re-run: existing
-- rows keep working (their free-text risk note stays in `content`).
-- Run this in the Supabase SQL editor BEFORE deploying the matching frontend.

alter table public.market_plans
  add column if not exists max_daily_loss_pct numeric(6, 3);

alter table public.market_plans
  drop constraint if exists market_plans_max_daily_loss_pct_range;
alter table public.market_plans
  add constraint market_plans_max_daily_loss_pct_range
  check (max_daily_loss_pct is null or (max_daily_loss_pct >= 0 and max_daily_loss_pct <= 100));
