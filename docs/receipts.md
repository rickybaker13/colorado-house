# Booking receipts

Every direct booking gets a receipt: an ordered, signed record of the offer, the
request, the owner's decision and the payments. For now it is written silently.
Guests and agents don't see it yet.

- `lib/receipt/`: the format, signing and checking. See its README.
- `lib/booking-receipt.ts`: turns site events into receipt entries.
- `receipt_entries` table: entries can't be changed or deleted. The one
  exception is `private_details` (name, email, phone), which can be cleared.
- `/.well-known/receipt-keys.json`: the public key anyone can check a receipt with.

A receipt never blocks a booking or a payment. If an entry can't be saved, the
booking goes ahead and Telegram gets a 🧾 alert.

## Setup

1. Run `supabase/migrations/20261222_receipt_entries.sql`.
2. Run `node scripts/generate-receipt-key.mjs` and put the secret value in Vercel
   as `RECEIPT_SIGNING_KEY`. Without it, receipts are off.

If the key is ever replaced, add the old **public** half to `RECEIPT_RETIRED_KEYS`
(comma-separated), or older receipts can no longer be checked.

## Erasing a guest's details

Deleting a booking in admin also clears the guest's details from its receipt.
The receipt itself stays, and still checks out.

## Not recorded yet

Damage deposits and how the stay went. Those come with the step that shows
receipts to guests.

## Tests

`npm test`. They use stand-ins for the database, Telegram and Airbnb.
