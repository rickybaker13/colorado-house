// Rules for an owner changing a booking's status on the admin screen, when an
// AI agent sent the request. Website bookings pass straight through.
import { checkStay } from '@/lib/agent/availability';
import { approvalState } from '@/lib/approval';
import { ownerVouched, type BookingEvent } from '@/lib/booking-receipt';
import { holdExpired, newHoldEnd, requireApproval } from '@/lib/holds';

type Result =
  | { refuse: { error: string; needsVouch?: true } }
  /** Extra columns to save with the status, and receipt entries to add before it. */
  | { fields: Record<string, unknown>; events: BookingEvent[] };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function adminStatusRules(before: any, status: string, vouched: boolean): Promise<Result> {
  const none = { fields: {}, events: [] };
  if (!before || (status !== 'confirmed' && status !== 'pending_approval')) return none;

  const waiting = requireApproval() && approvalState(before) === 'waiting';
  if (status === 'confirmed' && waiting && !vouched) {
    return { refuse: { needsVouch: true, error: "The traveler hasn't approved this stay yet." } };
  }
  // Its hold ran out, so someone else may have the dates by now.
  if (before.status === 'expired' || holdExpired(before)) {
    const check = await checkStay(before.check_in, before.check_out, { excludeBookingId: before.id, reviving: true });
    if (check.conflicts.length) return { refuse: { error: `These dates are no longer open. ${check.conflicts.join('; ')}` } };
    if (!check.airbnbChecked) return { refuse: { error: "The Airbnb calendar couldn't be read just now. Please try again in a minute." } };
  }
  if (!waiting) return none;
  return status === 'confirmed'
    ? { fields: { traveler_vouched_at: new Date().toISOString(), hold_expires_at: null }, events: [ownerVouched({ via: 'admin' })] }
    : { fields: { hold_expires_at: newHoldEnd() }, events: [] };
}
