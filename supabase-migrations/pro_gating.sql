-- Server-side Pro gating. Run in the Supabase SQL editor (after
-- security_hardening.sql). Makes the database the source of truth for plan
-- checks, so editing the React app in DevTools cannot unlock Pro features.
--
-- 1. Users can no longer write plan / plan_expires_at themselves
--    (only the service role -- the NOWPayments webhook --, an admin from the
--    admin panel, or the SQL editor).
-- 2. public.is_pro() mirrors src/lib/plan.js isProPlan().
-- 3. Free accounts: max 1 trading account; no writes to Pro-only tables.
--    Reads stay open so a lapsed subscriber never loses access to their data.

-- ---------- 1. protect plan columns ----------
create or replace function public.protect_plan_columns()
returns trigger language plpgsql as $$
begin
  -- current_user is 'authenticated'/'anon' for browser requests and
  -- 'service_role'/'postgres' for the webhook and SQL editor.
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.plan := 'free';
      new.plan_expires_at := null;
    elsif (new.plan is distinct from old.plan
       or new.plan_expires_at is distinct from old.plan_expires_at)
       -- admins may comp plans from the admin panel (setUserPlan in db.js)
       and not coalesce((select is_admin from public.profiles where id = auth.uid()), false) then
      raise exception 'Plan can only be changed by the billing system.' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_protect_plan_columns on public.profiles;
create trigger trg_protect_plan_columns
  before insert or update on public.profiles
  for each row execute function public.protect_plan_columns();

-- ---------- 2. is_pro ----------
create or replace function public.is_pro(uid uuid default auth.uid())
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((
    select (p.plan = 'pro' and (p.plan_expires_at is null or p.plan_expires_at > now()))
        or coalesce(p.is_admin, false)
    from public.profiles p where p.id = uid
  ), false);
$$;
revoke all on function public.is_pro(uuid) from public, anon;
grant execute on function public.is_pro(uuid) to authenticated, service_role;

-- ---------- 3. enforcement triggers ----------
create or replace function public.require_pro_write()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if current_user in ('authenticated', 'anon') and not public.is_pro(auth.uid()) then
    raise exception 'This feature requires a Pro plan.' using errcode = 'P0402';
  end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['daily_reviews', 'journal_entries', 'market_plans', 'broker_connections']
  loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists trg_require_pro_write on public.%I', t);
      execute format('create trigger trg_require_pro_write before insert or update on public.%I
                      for each row execute function public.require_pro_write()', t);
    end if;
  end loop;
end $$;

-- Free plan: one trading account.
create or replace function public.enforce_free_account_limit()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if current_user in ('authenticated', 'anon') and not public.is_pro(new.user_id) then
    if (select count(*) from public.trading_accounts where user_id = new.user_id) >= 1 then
      raise exception 'Free plan is limited to 1 trading account. Upgrade to Pro for more.' using errcode = 'P0402';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_free_account_limit on public.trading_accounts;
create trigger trg_free_account_limit
  before insert on public.trading_accounts
  for each row execute function public.enforce_free_account_limit();
