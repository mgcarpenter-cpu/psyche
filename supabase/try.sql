-- The private test page (/try): feedback from Mark's friends, and the daily message count.
-- Run once in Supabase → SQL Editor.
-- Only the server function api/try.js reads or writes these, with the service-role key,
-- so row level security is on with no policies: the browser can't reach them.

create table if not exists public.try_feedback (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  first_name  text not null default '',
  clearer     int check (clearer between 1 and 5),       -- 1 "Not at all" … 5 "Much clearer"
  useful      text not null default '',                  -- the most useful moment
  off_moment  text not null default '',                  -- a moment it felt off, robotic or annoying
  again       text check (again in ('Yes', 'Maybe', 'No')),
  messages    int not null default 0,                    -- how many messages the person sent
  shared      boolean not null default false,            -- they ticked "Mark can read this chat"
  chat        jsonb                                      -- the conversation, only when shared; otherwise null
);
alter table public.try_feedback enable row level security;

-- One row per day (New Zealand time): how many messages the whole test page has answered.
create table if not exists public.try_daily (
  day  date primary key,
  n    int not null default 0
);
alter table public.try_daily enable row level security;

-- Counts one message for today. Gives back true if it is within the day's limit, false if the limit is reached.
create or replace function public.try_count(lim int)
returns boolean language plpgsql security definer set search_path = public as $$
declare d date := (now() at time zone 'Pacific/Auckland')::date; got int;
begin
  insert into public.try_daily (day, n) values (d, 1)
  on conflict (day) do update set n = public.try_daily.n + 1 where public.try_daily.n < lim
  returning n into got;
  return got is not null;
end $$;
revoke all on function public.try_count(int) from public, anon, authenticated;
grant execute on function public.try_count(int) to service_role;
