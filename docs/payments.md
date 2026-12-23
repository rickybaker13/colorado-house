# Payments

## How a booking is paid

| Step | Card | Bitcoin, stablecoin, Venmo, Cash App, Zelle |
|---|---|---|
| Guest sends a request | A **hold** for the 50% deposit is placed on the card. Nothing is charged. | Nothing is collected. |
| Owner taps **Approve** in Telegram | The hold is **charged**. Booking is confirmed. | Status becomes "approved, deposit due". Telegram shows the guest's private booking page link; email it to them. |
| Guest pays | (done) | The booking page shows where to send the deposit (and lets them pay by card instead). Tap **💰 Deposit received** in Telegram when it arrives. |
| Owner taps **Deny** | The hold is **released**. The guest was never charged. | Nothing to undo. |

- Square keeps a card hold for **7 days**. If you approve after that, the hold has
  lapsed; the guest gets a booking page link to pay by card again.
- All prices are calculated on the server from the pricing settings. The browser's
  numbers are never used for what is charged.
- Before any card hold, and again on Approve, dates are re-checked against a fresh
  read of the Airbnb calendar.
- Balance (the other 50%) is due 30 days before check-in. It is collected manually.

## Turning methods on

Set these in Vercel (Project → Settings → Environment Variables), then redeploy.
A method appears on the booking page and to agents **only** when its setting is
filled in. Addresses and handles are shown to a guest only after you approve
their request.

| Method | Variable(s) | Example |
|---|---|---|
| Card | `SQUARE_ACCESS_TOKEN`, `SQUARE_LOCATION_ID`, `NEXT_PUBLIC_SQUARE_APP_ID`, `NEXT_PUBLIC_SQUARE_LOCATION_ID`, `SQUARE_ENVIRONMENT=production` | (already set) |
| Bitcoin (on-chain) | `PAY_BITCOIN_ADDRESS` (optional `PAY_BITCOIN_LIGHTNING` shows a Lightning address as text) | `bc1q…` |
| Lightning + L402 | `PAY_LIGHTNING_NWC_URL`: a **receive-only** Nostr Wallet Connect secret (create invoices, look up invoices, read node info; no send permission) | `nostr+walletconnect://…` |
| USDC over x402 (agents) | `X402_PAY_TO` (a wallet address that receives USDC on Base), `X402_NETWORK` (`base-sepolia` for test USDC, the default, or `base` for real USDC), and for `base`: `CDP_API_KEY_ID` + `CDP_API_KEY_SECRET` from portal.cdp.coinbase.com | `0x…` |
| Stablecoin | `PAY_STABLECOIN_EVM_ADDRESS` (one address works on all EVM chains), optional `PAY_STABLECOIN_EVM_CHAINS` (default `Base,Ethereum,Arbitrum`), and/or `PAY_STABLECOIN_SOLANA_ADDRESS` | `0x…` |
| Venmo | `PAY_VENMO_HANDLE` | `@Your-Handle` |
| Cash App | `PAY_CASHAPP_TAG` | `$YourTag` |
| Zelle | `PAY_ZELLE` (email or phone), optional `PAY_ZELLE_NAME` | `you@example.com` |
| Booking links | `BOOKING_LINK_SECRET` (any long random string; falls back to the Supabase service key) | |

Bitcoin gets the discount in `btc_discount_percent` (site settings, currently 15%).
The booking page shows the guest an approximate BTC amount at the current rate.

**Bitcoin privacy:** a single fixed address means every guest payment lands on the
same address, visible on-chain. A BTCPay Server (which can run on an Umbrel) gives
each guest a fresh address; it can be added later without changing the rest of
this flow.

## Lightning and L402

With `PAY_LIGHTNING_NWC_URL` set (e.g. an Alby Hub connection on the Umbrel):

- **Booking page:** for an approved Bitcoin booking, "Show Lightning invoice" makes a
  15-minute invoice for the deposit at the current BTC/USD rate. The page polls and
  confirms the booking itself when it's paid (Telegram gets "⚡ DEPOSIT RECEIVED").
- **L402 for agents:** `GET /api/l402/deposit/<bookingId>?t=<token>` returns
  `402 Payment Required` with `WWW-Authenticate: L402 macaroon="…", invoice="…"`.
  After paying, the agent retries with `Authorization: L402 <macaroon>:<preimage>`;
  the server checks the preimage against the payment hash, confirms the amount
  with the wallet, and confirms the booking. The "macaroon" is an HMAC-signed
  token committing to the booking, payment hash, amount and expiry (opaque to
  clients). `townhouse_request_booking` returns this URL as
  `lightning_l402_deposit_url`. Before approval it returns 409.
- The wallet connection can only create and look up invoices, never spend.

## x402 (USDC paid by AI agents)

`/api/x402/deposit/<bookingId>?t=<token>` answers HTTP 402 with the 50% deposit
priced in USDC. An agent with an x402 wallet pays it and retries; Coinbase's
facilitator settles the payment on-chain, and only then is the deposit recorded,
the booking confirmed and a Telegram alert sent. Nothing is held by Coinbase:
the USDC lands in `X402_PAY_TO`.

- **Testing:** leave `X402_NETWORK` unset (Base Sepolia). The public test
  facilitator needs no keys. The MCP server does not advertise the URL yet.
- **Going live:** set `X402_NETWORK=base`, a mainnet `X402_PAY_TO` (Coinbase
  account USDC deposit address on Base, or a self-custody wallet), and the CDP
  keys, then redeploy. The booking-request response then includes
  `usdc_x402_deposit_url` for agents.

## If Square or Telegram has a problem

- **Telegram is down:** the payment is saved and goes on the receipt anyway. You
  just don't get the message. The Bookings page in admin has the current status.
- **"⏳ NOT FINISHED" after tapping Approve:** Square didn't give a clear answer.
  Tap Approve again in a minute. The deposit is never charged twice.
- **"⏳ NO CLEAR ANSWER" or "⏳ PAYMENT NOT CONFIRMED":** check the Square
  dashboard before asking the guest to pay again. The next try, by the guest or
  the daily job, first looks in Square for the earlier payment and uses it.
- Every booking payment in Square carries a reference: `dep-` (deposit), `bal-`
  (balance) or `dmg-` (damage deposit), followed by the booking ID. The first
  deposit hold from the website form has none.

## Practice run with Square's test cards

`npm run practice:square` runs the site's payment code against Square's test
system and prints PASS or FAIL for each step. It asks for the **Sandbox** access
token from Square's developer dashboard. No real cards or money are involved, and
the database and Telegram are stand-ins. It doesn't cover the card form itself.
