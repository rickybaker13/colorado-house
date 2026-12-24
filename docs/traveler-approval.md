# Traveler approval

When an AI agent sends a booking request, the traveler is asked to approve it
themselves on the private booking page, with their own device unlock (a passkey:
face, fingerprint or passcode). It is required before any deposit. Bookings made
on the website are not affected.

## The rules

- **24-hour hold.** An agent's request holds the dates for 24 hours. If the
  traveler hasn't approved by then, the dates are free. If the owners approve
  first, the 24 hours start again from that moment. Once the traveler approves,
  there is no time limit.
- **Three at a time.** At most three unconfirmed agent requests can hold dates.
- **No deposit first.** Card, Lightning, L402 and USDC payments are refused, and
  "Deposit received" is blocked, until the traveler approves.
- **The owner's word.** After approving, an owner can tap "I spoke with the guest
  myself" and then confirm it (or confirm on the admin screen). That allows the deposit, and the
  receipt says it was the owner's word, not the traveler's approval.
- **Ended requests** can be brought back for another 24 hours if the dates are
  still open.

The site works out whether a hold has ended each time it reads the calendar, so
the dates open up on time. The daily job only marks ended requests as expired and
tells the owners. Airbnb re-reads the site's calendar on its own schedule, so an
ended hold can stay blocked there, and be copied back to the site's calendar, for
a few hours.

**To switch this off,** set `REQUIRE_TRAVELER_APPROVAL` to `off` in Vercel and
redeploy. Travelers are still asked to approve, but there is no time limit and
deposits aren't blocked.

## What it shows, and what it doesn't

It shows that someone unlocked a device and approved these exact dates, prices
and terms. It does not show who they are. Never call it identity verification.

- **New device:** the first time we've seen it. An agent that controls its own
  browser could make a passkey in software.
- **Device used on an earlier confirmed booking:** it also approved an earlier
  booking that the owners confirmed.

## How it works

1. The page shows the stay, price, cancellation terms and house rules.
2. The phone makes a passkey (first time only), then signs a one-time challenge
   built from the booking and those terms. A challenge lasts 5 minutes.
3. The booking stores the approval, the receipt gets a `traveler_approval`
   entry, and the Telegram request changes to "✅ Traveler approved".

If the dates, guests or price change later, the approval stops counting and the
page asks again. Editing the wording of the house rules doesn't undo earlier
approvals; the receipt keeps a hash of the terms each traveler saw.

## Where things live

- `lib/approval.ts`: the approval and its checks
- `lib/holds.ts`: which bookings hold their dates
- `lib/admin-status.ts`: the same rules for the admin screen
- `app/api/approval/route.ts`: the endpoint
- `app/booking/status/[id]/ApproveOnPhone.tsx`: the buttons and QR code
- `traveler_passkeys`: public halves of passkeys, no names. Faces and
  fingerprints never leave the phone.
- `approval_challenges`: one-time challenges, cleared daily

Passkeys belong to the site's address. If the site moves to another domain,
travelers have to set up again.

## Setup

Run `supabase/migrations/20261223_traveler_approval.sql` and
`supabase/migrations/20261224_agent_holds.sql` before deploying.
