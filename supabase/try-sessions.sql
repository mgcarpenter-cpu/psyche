-- The chat session test page (/chat-session): every test session, saved after every turn.
-- Run once in Supabase → SQL Editor.
-- Only the server function api/try.js reads or writes this, with the service-role key,
-- so row level security is on with no policies: the browser can't reach it.

create table if not exists public.try_sessions (
  id          uuid primary key,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  first_name  text not null default '',
  stage       int not null default 0,          -- 0 start, 1 Describe, 2 Understand, 3 The hold, 4 Practise, 5 finished
  step        text not null default '',        -- where they are, or where they stopped
  finished    boolean not null default false,
  shared      boolean not null default false,  -- they ticked "Mark can read this chat"
  feedback    jsonb,                           -- the four answers
  state       jsonb not null                   -- the whole session: transcript with stage and step per turn,
                                               -- every box, both scores, parked questions and gaps
);
alter table public.try_sessions enable row level security;
