// The traveler's phone approval of an AI agent's booking request.
// POST { bookingId, token, step, ... } from the private booking page.
import { ApprovalError, approveOptions, canApprove, finishApproval, finishSetup, setupOptions } from '@/lib/approval';
import { verifyBookingToken } from '@/lib/payments/link';
import { getServiceClient } from '@/lib/supabase';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const id = String(body?.bookingId ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(id) || !verifyBookingToken(id, body.token)) return json({ error: 'This booking link is not valid.' }, 403);
    const { data: booking } = await getServiceClient().from('bookings').select('*').eq('id', id).single();
    if (!booking) return json({ error: 'Booking not found.' }, 404);
    if (!canApprove(booking)) return json({ error: "This booking doesn't need your approval. Reload the page to see where it stands." }, 409);

    switch (body.step) {
      case 'setup-options': return json(await setupOptions(booking, request, body.termsHash));
      case 'setup': return json(await finishSetup(booking, request, body.challengeId, body.response));
      case 'approve-options': return json(await approveOptions(booking, request, body.termsHash, body.passkeyId));
      case 'approve': return json(await finishApproval(booking, request, body.challengeId, body.response));
      default: return json({ error: 'Unknown step.' }, 400);
    }
  } catch (err) {
    if (err instanceof ApprovalError) return json({ error: err.message }, err.status);
    console.error('Traveler approval failed:', err);
    return json({ error: 'Something went wrong on our side. Please try again in a minute.' }, 500);
  }
}
