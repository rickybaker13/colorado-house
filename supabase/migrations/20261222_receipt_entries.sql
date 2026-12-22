-- Booking receipts: an ordered, signed record of each deal (see lib/receipt).
-- Safe to run before the code is deployed, and safe to run twice.

-- Which door a booking came through. Empty on older rows, which means website.
alter table public.bookings add column if not exists source text;

create table if not exists public.receipt_entries (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  -- No foreign key on purpose: a receipt outlives a deleted booking.
  booking_id uuid not null,
  seq integer not null check (seq > 0),
  type text not null,
  entry jsonb not null,
  -- Names and contact details. The only column that can be cleared later.
  private_details jsonb,
  unique (booking_id, seq)
);

-- RLS on with no policies: only the server (service role) can read or write.
alter table public.receipt_entries enable row level security;
revoke all on public.receipt_entries from anon, authenticated;

-- Entries can't be changed or deleted, not even by the server. Private details
-- can be erased, but not edited.
create or replace function public.receipt_entries_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
     and new.private_details is null
     and (to_jsonb(new) - 'private_details') = (to_jsonb(old) - 'private_details') then
    return new;
  end if;
  raise exception 'Receipt entries cannot be changed or deleted';
end;
$$;

drop trigger if exists receipt_entries_guard_row on public.receipt_entries;
create trigger receipt_entries_guard_row
  before update or delete on public.receipt_entries
  for each row execute function public.receipt_entries_guard();

drop trigger if exists receipt_entries_guard_truncate on public.receipt_entries;
create trigger receipt_entries_guard_truncate
  before truncate on public.receipt_entries
  for each statement execute function public.receipt_entries_guard();
