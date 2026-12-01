-- Lets marketing instructions be scheduled ahead of time (e.g. event hashtags).
alter table public.agent_instructions add column if not exists starts_at timestamptz;
