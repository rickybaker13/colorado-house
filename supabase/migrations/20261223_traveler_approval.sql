-- Traveler approval by phone unlock (see docs/traveler-approval.md).
-- Safe to run before the code is deployed, and safe to run twice.

alter table public.bookings
  -- The Telegram request message, so it can be updated when the traveler approves.
  add column if not exists telegram_message_id bigint,
  add column if not exists traveler_approved_at timestamptz,
  -- Hash of the dates, guests and prices approved. If those change, the approval stops counting.
  add column if not exists traveler_approved_deal text,
  -- 'new' or 'seen' (the device also approved an earlier booking the owner confirmed).
  add column if not exists traveler_device text,
  add column if not exists traveler_passkey_id text;

-- Public halves of travelers' passkeys. No names, faces or fingerprints: those never leave the phone.
create table if not exists public.traveler_passkeys (
  id text primary key,
  created_at timestamptz not null default now(),
  public_key text not null,
  counter bigint not null default 0
);

-- One-time questions the phone signs.
create table if not exists public.approval_challenges (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  booking_id uuid not null,
  kind text not null check (kind in ('setup', 'approve')),
  challenge text not null,
  terms_hash text not null,
  nonce text,
  expires_at timestamptz not null,
  used_at timestamptz
);
create index if not exists approval_challenges_booking_idx on public.approval_challenges (booking_id, created_at);

-- RLS on with no policies: only the server (service role) can read or write.
alter table public.traveler_passkeys enable row level security;
alter table public.approval_challenges enable row level security;
revoke all on public.traveler_passkeys, public.approval_challenges from anon, authenticated;
