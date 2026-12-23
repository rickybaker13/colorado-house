// x402 (USDC over HTTP 402) deposit endpoint for AI agents.
//
//   GET /api/x402/deposit/<bookingId>?t=<booking token>
//     -> 402 with a PAYMENT-REQUIRED header: pay the 50% deposit in USDC on Base
//   Retry with the signed payment in the PAYMENT-SIGNATURE (or X-PAYMENT) header
//     -> the payment settles on-chain, the booking is confirmed, 200 + PAYMENT-RESPONSE
//
// Works for a booking the owner has approved that is still awaiting its deposit.
// The deposit is recorded only after the facilitator reports a successful settlement.
import { getServiceClient } from '@/lib/supabase';
import { DEPOSIT_BLOCKED, depositBlocked } from '@/lib/approval';
import { verifyBookingToken } from '@/lib/payments/link';
import { confirmDeposit } from '@/lib/payments/settle';
import { sendTelegramText } from '@/lib/notify';
import { getX402Server, requestContext, setDepositPrice, x402Enabled, x402NetworkInfo } from '@/lib/payments/x402';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

async function handle(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const url = new URL(request.url);
  if (!x402Enabled()) return json({ error: 'USDC (x402) payments are not enabled.' }, 503);
  if (!verifyBookingToken(id, url.searchParams.get('t'))) return json({ error: 'Invalid booking link.' }, 403);

  const supabase = getServiceClient();
  const { data: b } = await supabase
    .from('bookings')
    .select('*')
    .eq('id', id)
    .single();
  if (!b) return json({ error: 'Booking not found.' }, 404);
  if (b.payment_status === 'deposit_paid') return json({ status: 'confirmed', message: 'The deposit is already paid.' }, 200);
  if (b.status === 'pending_approval') {
    return json({ status: 'pending_owner_approval', message: 'The owner has not approved this request yet. Try again after approval.' }, 409);
  }
  if (b.status !== 'requested' || b.payment_status !== 'pending') {
    return json({ status: b.status, message: 'This booking is not awaiting a deposit.' }, 409);
  }
  if (depositBlocked(b)) return json(DEPOSIT_BLOCKED, 409);

  const usd = Math.round(Number(b.final_total) * 50) / 100;
  const net = x402NetworkInfo();
  setDepositPrice(id, usd);

  let server;
  try {
    server = await getX402Server();
  } catch (err) {
    console.error('x402 init error:', err);
    return json({ error: 'USDC payments are unavailable right now. Try again shortly.' }, 503);
  }

  const context = requestContext(request);
  let result;
  try {
    result = await server.processHTTPRequest(context);
  } catch (err) {
    console.error('x402 verify error:', err);
    return json({ error: 'Could not verify the payment right now. Try again shortly.' }, 502);
  }

  if (result.type === 'payment-error') {
    const r = result.response;
    // No payment yet (or an invalid one): the 402 challenge, plus a readable summary.
    const body =
      r.status === 402 && !context.paymentHeader
        ? {
            status: 'payment_required',
            amount_usd: usd,
            asset: 'USDC',
            network: net.label,
            how_to_pay:
              'Pay with any x402 client: read the PAYMENT-REQUIRED header, sign the USDC payment, and repeat this request with the PAYMENT-SIGNATURE header.',
            ...(typeof r.body === 'object' && r.body ? (r.body as object) : {}),
          }
        : r.body ?? {};
    return json(body, r.status, r.headers);
  }
  if (result.type !== 'payment-verified') return json({ error: 'Payment required.' }, 402);

  // Re-check right before moving money, in case it was paid another way meanwhile.
  const { data: fresh } = await supabase.from('bookings').select('*').eq('id', id).single();
  if (!fresh || fresh.status !== 'requested' || fresh.payment_status !== 'pending' || depositBlocked(fresh)) {
    await result.cancellationDispatcher.cancel({ reason: 'handler_failed', responseStatus: 409 }).catch(() => {});
    return json({ error: 'This booking is no longer awaiting a deposit. No payment was taken.' }, 409);
  }

  let settled;
  try {
    settled = await server.processSettlement(result.paymentPayload, result.paymentRequirements, result.declaredExtensions, {
      request: context,
    });
  } catch (err) {
    console.error('x402 settle error:', err);
    return json({ error: 'The payment could not be settled. No deposit was recorded.' }, 502);
  }
  if (!settled.success) {
    return json(settled.response.body ?? { error: settled.errorReason }, settled.response.status, settled.response.headers);
  }

  const tx = settled.transaction;
  const outcome = await confirmDeposit(id, { via: `USDC on ${net.label} (x402)`, reference: `${net.explorer}${tx}` });
  if (outcome === 'not_payable') {
    // Money moved but the booking changed state in the meantime: tell the owner to refund.
    await sendTelegramText(
      `⚠️ x402 USDC payment of $${usd} settled for booking ${id.slice(0, 8)}, but the booking was no longer awaiting a deposit. Check it and refund if needed.\nTx: ${net.explorer}${tx}`
    ).catch(() => {});
    return json(
      {
        status: 'received_needs_review',
        transaction: tx,
        message: 'The payment arrived, but this booking had changed before it could be applied. The owner has been alerted and will follow up, including a refund if needed.',
      },
      200,
      settled.headers
    );
  }
  return json(
    {
      status: 'confirmed',
      booking_id: id,
      check_in: b.check_in,
      check_out: b.check_out,
      deposit_paid_usd: usd,
      asset: 'USDC',
      network: net.label,
      transaction: tx,
      message: 'Deposit received. The booking is confirmed; the remaining 50% is due 30 days before check-in.',
    },
    200,
    settled.headers
  );
}

export const GET = handle;
export const POST = handle;
