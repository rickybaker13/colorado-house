// Which bookings hold their dates.
//
// A request from an AI agent holds the dates for 24 hours. If the traveler
// hasn't approved it by then, the dates are free again. This is worked out each
// time bookings are read, so it doesn't depend on the once-a-day job. Every
// other booking holds its dates for as long as its status says so.

/** Statuses that can hold dates. Check holdsDates() too: an agent's hold may have run out. */
export const HOLDING_STATUSES = ['confirmed', 'requested', 'pending_approval'];

export const HOLD_HOURS = 24;
/** An agent can invent email addresses, so this caps what unconfirmed requests can tie up. */
export const MAX_UNCONFIRMED_HOLDS = 3;

export type Hold = {
  status: string;
  hold_expires_at?: string | null;
  traveler_approved_at?: string | null;
  traveler_vouched_at?: string | null;
};

/** On unless REQUIRE_TRAVELER_APPROVAL is "off". */
export const requireApproval = () => process.env.REQUIRE_TRAVELER_APPROVAL?.trim().toLowerCase() !== 'off';

export const newHoldEnd = (now = Date.now()) => new Date(now + HOLD_HOURS * 3600_000).toISOString();

/** The time an unconfirmed agent request lets go of its dates, or null if it has no time limit. */
export function holdEnd(b: Hold): Date | null {
  if (!requireApproval() || !b.hold_expires_at || !['pending_approval', 'requested'].includes(b.status)) return null;
  // Approving clears the time limit. Check the approval as well, so no mix-up can drop an approved booking.
  if (b.traveler_approved_at || b.traveler_vouched_at) return null;
  return new Date(b.hold_expires_at);
}

export function holdExpired(b: Hold, now = Date.now()): boolean {
  const end = holdEnd(b);
  return end !== null && now >= end.getTime();
}

export const holdsDates = (b: Hold, now = Date.now()): boolean => HOLDING_STATUSES.includes(b.status) && !holdExpired(b, now);

/** For people, in the property's time zone: "Thu, Dec 24, 7:32 AM Mountain time". */
export const holdEndText = (end: Date | string) =>
  `${new Date(end).toLocaleString('en-US', { timeZone: 'America/Denver', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} Mountain time`;
