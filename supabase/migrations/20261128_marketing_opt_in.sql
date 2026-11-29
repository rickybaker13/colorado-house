-- Guest opted in to hear about open dates and direct-booking offers.
alter table public.bookings add column if not exists marketing_opt_in boolean not null default false;
