# Traveler approval

When an AI agent sends a booking request, the traveler is asked to approve it
themselves on the private booking page, with their own device unlock (a passkey:
face, fingerprint or passcode). It is asked for but **not required yet**: the
owners can approve and take payment as before.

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

- `lib/approval.ts`: the rules and checks
- `app/api/approval/route.ts`: the endpoint
- `app/booking/status/[id]/ApproveOnPhone.tsx`: the buttons and QR code
- `traveler_passkeys`: public halves of passkeys, no names. Faces and
  fingerprints never leave the phone.
- `approval_challenges`: one-time challenges, cleared daily

Passkeys belong to the site's address. If the site moves to another domain,
travelers have to set up again.

## Setup

Run `supabase/migrations/20261223_traveler_approval.sql` before deploying. No
new settings.
