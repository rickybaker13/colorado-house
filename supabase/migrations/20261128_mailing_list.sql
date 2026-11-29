-- Guests who asked to hear about open dates and direct-booking offers
-- (the /direct page behind the in-house "book direct" card).
create table if not exists public.mailing_list (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  email text not null unique,
  name text,
  source text not null default 'direct-page',
  unsubscribed_at timestamptz
);
alter table public.mailing_list enable row level security;
