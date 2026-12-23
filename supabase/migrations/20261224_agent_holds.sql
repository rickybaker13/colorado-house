-- Holds for AI agent requests (see docs/traveler-approval.md).
-- Run this BEFORE deploying the code. Safe to run twice.
alter table public.bookings
  -- When an unconfirmed agent request stops holding its dates. Empty for everything else.
  add column if not exists hold_expires_at timestamptz,
  -- When an owner said "I spoke with the guest" instead of the device approval.
  add column if not exists traveler_vouched_at timestamptz;
