-- security_hardening.sql
-- Server-side half of the OWASP hardening. The browser can be bypassed (anyone can
-- call the REST API directly with the public anon key), so limits that matter are
-- enforced HERE, not only in the React code.
--
-- Safe to re-run. Existing rows are NOT re-validated (constraints are NOT VALID);
-- run  ALTER TABLE ... VALIDATE CONSTRAINT ...  later once you have cleaned old data.

-- ---------------------------------------------------------------------------
-- 1. Rate-limit counter (used by edge functions AND by insert triggers below)
-- ---------------------------------------------------------------------------
create table if not exists public.api_rate_limits (
  key          text        not null,
  window_start timestamptz not null,
  hits         integer     not null default 0,
  primary key (key, window_start)
);
alter table public.api_rate_limits enable row level security;
-- No policies on purpose: nobody can read/write it through the API, only the
-- SECURITY DEFINER function below (and the service role).

-- Fixed-window counter. Returns 0 when allowed, otherwise seconds until the window resets.
create or replace function public.check_rate_limit(p_key text, p_limit int, p_window_seconds int)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_start timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_hits  int;
begin
  insert into api_rate_limits as r (key, window_start, hits)
  values (p_key, v_start, 1)
  on conflict (key, window_start) do update set hits = r.hits + 1
  returning hits into v_hits;

  if v_hits > p_limit then
    return greatest(1, ceil(extract(epoch from (v_start + make_interval(secs => p_window_seconds) - now())))::int);
  end if;
  return 0;
end;
$$;
revoke all on function public.check_rate_limit(text, int, int) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, int, int) to service_role;

-- Housekeeping: call from a Supabase scheduled job / pg_cron, e.g. hourly.
create or replace function public.purge_rate_limits() returns void
language sql security definer set search_path = public as
$$ delete from api_rate_limits where window_start < now() - interval '1 day' $$;
revoke all on function public.purge_rate_limits() from public, anon, authenticated;
grant execute on function public.purge_rate_limits() to service_role;

-- ---------------------------------------------------------------------------
-- 2. Insert-rate triggers: stop scripted spam straight against the REST API
--    usage: trigger enforce_rate_limit('<action>', <max inserts>, <window seconds>)
-- ---------------------------------------------------------------------------
create or replace function public.enforce_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_retry int;
begin
  if v_uid is null then return new; end if;            -- service role / internal jobs
  v_retry := public.check_rate_limit(
    TG_ARGV[0] || ':' || v_uid::text, TG_ARGV[1]::int, TG_ARGV[2]::int);
  if v_retry > 0 then
    raise exception 'Rate limit exceeded. Try again in % seconds.', v_retry using errcode = 'P0001';
  end if;
  return new;
end;
$$;

do $$
declare
  r record;
begin
  for r in select * from (values
    ('forum_posts',        'post',     10, 600),
    ('forum_replies',      'reply',    30, 600),
    ('chat_messages',      'chat',     30, 60),
    ('direct_messages',    'dm',       40, 60),
    ('support_messages',   'support',  20, 300),
    ('reports',            'report',   10, 600),
    ('friendships',        'friend',   30, 600),
    ('reactions',          'reaction', 60, 60),
    ('notifications',      'notify',   120, 60),
    ('trades',             'trade',    300, 60),
    ('notebook_notes',     'note',     60, 60)
  ) as t(tbl, act, lim, win)
  loop
    if to_regclass('public.' || r.tbl) is not null then
      execute format('drop trigger if exists trg_rate_limit on public.%I', r.tbl);
      execute format(
        'create trigger trg_rate_limit before insert on public.%I
           for each row execute function public.enforce_rate_limit(%L, %L, %L)',
        r.tbl, r.act, r.lim, r.win);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Length / format constraints (mirror LIMITS in src/lib/security.js)
-- ---------------------------------------------------------------------------
create or replace function pg_temp.add_len_check(p_table text, p_col text, p_max int)
returns void language plpgsql as $$
declare v_name text := format('chk_%s_%s_len', p_table, p_col);
begin
  if to_regclass('public.' || p_table) is null then return; end if;
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = p_table and column_name = p_col) then return; end if;
  if exists (select 1 from pg_constraint where conname = v_name) then return; end if;
  execute format('alter table public.%I add constraint %I check (char_length(%I) <= %s) not valid',
                 p_table, v_name, p_col, p_max);
end $$;

select pg_temp.add_len_check('forum_posts',      'title',       200);
select pg_temp.add_len_check('forum_posts',      'body',        10000);
select pg_temp.add_len_check('forum_replies',    'body',        5000);
select pg_temp.add_len_check('chat_messages',    'body',        1000);
select pg_temp.add_len_check('direct_messages',  'body',        4000);
select pg_temp.add_len_check('support_messages', 'body',        4000);
select pg_temp.add_len_check('reports',          'reason',      1000);
select pg_temp.add_len_check('profiles',         'bio',         500);
select pg_temp.add_len_check('profiles',         'username',    20);
select pg_temp.add_len_check('trades',           'notes',       20000);
select pg_temp.add_len_check('notebook_notes',   'title',       200);
select pg_temp.add_len_check('notebook_notes',   'content',     20000);
select pg_temp.add_len_check('goals',            'title',       200);
select pg_temp.add_len_check('goals',            'notes',       20000);

-- Usernames: letters, digits, underscore only (blocks spoofing / markup / mention tricks).
do $$
begin
  if to_regclass('public.profiles') is not null
     and not exists (select 1 from pg_constraint where conname = 'chk_profiles_username_format') then
    alter table public.profiles add constraint chk_profiles_username_format
      check (username ~ '^[A-Za-z0-9_]{3,20}$') not valid;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Storage: size + MIME allow-list enforced by Supabase itself
-- ---------------------------------------------------------------------------
update storage.buckets
   set file_size_limit = 8 * 1024 * 1024,
       allowed_mime_types = array['image/png','image/jpeg','image/webp','image/gif']
 where id in ('avatars', 'dm-attachments', 'forum-images');
