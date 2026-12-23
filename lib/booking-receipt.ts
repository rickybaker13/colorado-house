// Writes the site's booking events onto each booking's receipt.
//
// A receipt must never get in the way of a booking or a payment: nothing here
// throws. A failed write is logged, and the owners get one Telegram alert.
// Without RECEIPT_SIGNING_KEY, receipts are off.
import { appendEntry, loadSigner, publicJwkFromX, sealDetails, type Entry, type NewEntry, type PublicJwk, type SealedDetails, type Signer } from '@/lib/receipt';
import { addDays, nightsBetween } from '@/lib/agent/dates';
import { HOST_NAME, PROPERTY } from '@/lib/agent/property';
import type { Quote } from '@/lib/agent/pricing';
import { getServiceClient } from '@/lib/supabase';
import { sendTelegramText } from '@/lib/notify';

/** A slow database must not hold up a booking or a payment. */
const TIMEOUT_MS = 4000;
const MAX_TRIES = 5;

export interface BookingEvent extends NewEntry {
  /** Names, contact details and IDs. Stored beside the entry, never in it. */
  private?: Record<string, unknown>;
}

// ── Keys ─────────────────────────────────────────────────────────────────────

let cached: { from: string; signer: Signer } | null = null;

function getSigner(): Signer | null {
  const raw = process.env.RECEIPT_SIGNING_KEY;
  if (!raw) return null;
  if (cached?.from !== raw) cached = { from: raw, signer: loadSigner(raw) };
  return cached.signer;
}

/** The current key, plus any retired ones (RECEIPT_RETIRED_KEYS, public halves, comma-separated). */
export function receiptPublicKeys(): PublicJwk[] {
  const keys: PublicJwk[] = [];
  try {
    const signer = getSigner();
    if (signer) keys.push(signer.publicJwk);
  } catch (err) {
    console.error('Receipt key:', err);
  }
  for (const x of (process.env.RECEIPT_RETIRED_KEYS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) keys.push(publicJwkFromX(x));
  return keys;
}

// ── Storage ──────────────────────────────────────────────────────────────────

export interface ReceiptStore {
  load(bookingId: string): Promise<Entry[]>;
  /** Resolves to false if another request took this place in the receipt first. */
  insert(rows: { entry: Entry; private_details: Record<string, unknown> | null }[]): Promise<boolean>;
}

const supabaseStore = (signal: AbortSignal): ReceiptStore => ({
  async load(bookingId) {
    const { data, error } = await getServiceClient()
      .from('receipt_entries')
      .select('entry')
      .eq('booking_id', bookingId)
      .order('seq', { ascending: true })
      .abortSignal(signal);
    if (error) throw new Error(`Receipt read failed: ${error.message}`);
    return (data ?? []).map((r) => r.entry as Entry);
  },
  async insert(rows) {
    const { error } = await getServiceClient()
      .from('receipt_entries')
      .insert(rows.map(({ entry, private_details }) => ({ booking_id: entry.receipt_id, seq: entry.seq, type: entry.type, entry, private_details })))
      .abortSignal(signal);
    if (error?.code === '23505') return false;
    if (error) throw new Error(`Receipt write failed: ${error.message}`);
    return true;
  },
});

/** The same payment reported twice (a double click, a retry) is one entry. */
const sameEvent = (e: Entry, n: BookingEvent) =>
  n.body.reference != null && e.type === n.type && e.body.event === n.body.event && e.body.reference === n.body.reference;

export async function writeEntries(store: ReceiptStore, signer: Signer, bookingId: string, events: BookingEvent[]): Promise<Entry[]> {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const existing = await store.load(bookingId);
    const fresh = events.filter((n) => !existing.some((e) => sameEvent(e, n)));
    if (!fresh.length) return [];

    let last = existing.at(-1) ?? null;
    const rows: { entry: Entry; private_details: Record<string, unknown> | null }[] = [];
    const add = (n: BookingEvent) => {
      last = appendEntry(last, bookingId, n, signer);
      rows.push({ entry: last, private_details: n.private ?? null });
    };
    // A booking from before receipts existed, or whose first write failed.
    // Say so, rather than make up the missing part.
    if (!last && fresh[0].type !== 'offer') {
      add({ type: 'change', actor: 'house_system', proof: 'signed', body: { event: 'receipt_opened_late', note: 'Earlier steps of this booking are not on this receipt.' } });
    }
    fresh.forEach(add);
    if (await store.insert(rows)) return rows.map((r) => r.entry);
  }
  throw new Error('Receipt was busy; gave up after several tries.');
}

/** Add events to a booking's receipt. Never throws. */
export async function recordEvents(bookingId: string, events: BookingEvent[]): Promise<void> {
  try {
    const signer = getSigner();
    if (!signer) {
      console.warn('RECEIPT_SIGNING_KEY is not set; skipping the booking receipt.');
      return;
    }
    await writeEntries(supabaseStore(AbortSignal.timeout(TIMEOUT_MS)), signer, bookingId, events);
  } catch (err) {
    console.error('Receipt not written for booking', bookingId, err);
    await sendTelegramText(
      `🧾 A receipt entry (${events.map((e) => e.type).join(', ')}) could not be saved for booking ${bookingId.slice(0, 8)}. The booking itself is fine.`,
    ).catch(() => {});
  }
}

// ── Events ───────────────────────────────────────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100;
const tidy = (s: unknown, max = 100) => String(s ?? '').toWellFormed().replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max).toWellFormed();

export interface RequestedBooking {
  id: string;
  guest_name: string;
  guest_email: string;
  guest_phone?: string | null;
  payment_method: string;
  btc_discount: number;
  final_total: number;
  damage_deposit: number;
  deposit_held?: { amount: number; reference: string } | null;
}

export function requestEvents(b: RequestedBooking, quote: Quote, from: { source: 'website' } | { source: 'agent'; agentName: string }): BookingEvent[] {
  const deposit = round2(b.final_total * 0.5);
  const { sealed, hash }: { sealed: SealedDetails; hash: string } = sealDetails({
    name: String(b.guest_name).toWellFormed(),
    email: String(b.guest_email).toWellFormed(),
    phone: b.guest_phone ? String(b.guest_phone).toWellFormed() : null,
  });
  const p = PROPERTY.policies;
  const events: BookingEvent[] = [
    {
      type: 'offer',
      actor: 'house_system',
      proof: 'signed',
      body: {
        property: PROPERTY.name,
        website: PROPERTY.website,
        stay: { check_in: quote.check_in, check_out: quote.check_out, nights: quote.nights, guests: quote.guests, pets: quote.pets },
        price: {
          currency: quote.currency,
          nightly_breakdown: quote.nightly_breakdown.map((n) => ({ ...n })),
          nightly_total: quote.nightly_total,
          cleaning_fee: quote.cleaning_fee,
          pet_fee: quote.pet_fee,
          bitcoin_discount: b.btc_discount,
          total: b.final_total,
          deposit,
          balance: round2(b.final_total - deposit),
          balance_due_date: addDays(quote.check_in, -30),
          refundable_damage_deposit: b.damage_deposit,
          note: 'Lodging taxes are not itemized.',
        },
        terms: {
          check_in: p.check_in,
          check_out: p.check_out,
          cancellation_policy: p.cancellation_policy,
          damage_deposit: p.damage_deposit,
          pets: p.pets,
          house_rules: [...p.house_rules],
        },
      },
    },
    {
      type: 'request',
      actor: from.source === 'agent' ? 'traveler_agent' : 'traveler',
      // Nobody has checked who is asking yet, so this is only a claim.
      proof: 'claimed',
      body: {
        source: from.source,
        payment_method: b.payment_method,
        traveler_details_hash: hash,
        ...(from.source === 'agent' ? { agent_name_given: tidy(from.agentName), agent_says_traveler_approved: true } : {}),
      },
      private: { ...sealed },
    },
  ];
  if (b.deposit_held) events.push(payment('deposit_held', { amount: b.deposit_held.amount, method: 'credit_card', reference: b.deposit_held.reference }));
  return events;
}

type PaymentEvent =
  | 'deposit_held' | 'deposit_hold_released' | 'deposit_charge_failed' | 'deposit_paid'
  | 'balance_paid' | 'balance_charge_failed' | 'refund_sent' | 'refund_due_by_hand' | 'refund_failed';

/**
 * A payment step. `ownerSaysSo` marks money the site can't see (Venmo, Cash
 * App), where the only source is the owner tapping a button.
 */
export function payment(event: PaymentEvent, d: { amount: number; method: string; reference?: string | null; note?: string; ownerSaysSo?: boolean }): BookingEvent {
  return {
    type: 'payment',
    actor: d.ownerSaysSo ? 'house_owner' : 'house_system',
    proof: d.ownerSaysSo ? 'claimed' : 'confirmed',
    body: { event, amount: round2(d.amount), currency: 'USD', method: tidy(d.method), reference: d.reference ? tidy(d.reference, 300) : undefined, note: d.note },
  };
}

type Via = { via: 'telegram'; from?: { id?: number | string } } | { via: 'admin' };

/** The owner's yes or no. Guests can see receipts, so this uses the name guests know. Which owner tapped stays in the private part. */
export function decision(result: 'approved' | 'denied', by: Via): BookingEvent {
  const from = by.via === 'telegram' ? by.from : undefined;
  return {
    type: 'decision',
    actor: 'house_owner',
    proof: 'signed',
    body: { result, decided_by: HOST_NAME, via: by.via },
    ...(from?.id != null ? { private: { telegram_user_id: String(from.id) } } : {}),
  };
}

/**
 * The traveler approved the exact terms with a device unlock. The phone's
 * signature is kept beside the entry, with its hash inside, because a passkey
 * could otherwise link one person's bookings together forever.
 */
export function travelerApproval(d: { device: 'new' | 'seen'; termsHash: string; nonce: string; signed: Record<string, string> }): BookingEvent {
  const { sealed, hash } = sealDetails(d.signed);
  return {
    type: 'traveler_approval',
    actor: 'traveler',
    proof: 'confirmed',
    body: {
      event: 'approved_with_device_unlock',
      device: d.device,
      terms_hash: d.termsHash,
      nonce: d.nonce,
      signature_details_hash: hash,
      note: 'A device unlock approved these terms. It does not prove who the person is.',
    },
    private: { ...sealed },
  };
}

/** The owner says they confirmed with the guest themselves. It's their word, so it's only a claim. */
export function ownerVouched(by: Via): BookingEvent {
  const from = by.via === 'telegram' ? by.from : undefined;
  return {
    type: 'traveler_approval',
    actor: 'house_owner',
    proof: 'claimed',
    body: {
      event: 'owner_confirmed_with_guest',
      confirmed_by: HOST_NAME,
      via: by.via,
      note: 'The owner says they confirmed this booking with the guest directly. The guest did not approve it on a device.',
    },
    ...(from?.id != null ? { private: { telegram_user_id: String(from.id) } } : {}),
  };
}

export function holdExpiry(endedAt: string): BookingEvent {
  return {
    type: 'change',
    actor: 'house_system',
    proof: 'signed',
    body: { event: 'request_expired', hold_ended_at: new Date(endedAt).toISOString(), note: 'The traveler did not approve in time, so the dates were released.' },
  };
}

export function cancellation(d: { rule?: string; check_in: string; today: string }): BookingEvent {
  return {
    type: 'cancellation',
    actor: 'house_owner',
    proof: 'signed',
    body: { rule: d.rule, days_before_check_in: nightsBetween(d.today, d.check_in) },
  };
}

export function statusChange(from: string, to: string): BookingEvent {
  return { type: 'change', actor: 'house_owner', proof: 'signed', body: { event: 'status_changed', from, to, via: 'admin' } };
}

/** Start a booking's receipt and note which door it came through. Never throws. */
export async function recordRequest(b: RequestedBooking, quote: Quote, from: Parameters<typeof requestEvents>[2]): Promise<void> {
  let events: BookingEvent[];
  try {
    events = requestEvents(b, quote, from);
    // Separate from the booking insert, so a missing column can't lose a booking.
    const { error } = await getServiceClient().from('bookings').update({ source: from.source }).eq('id', b.id).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
    if (error) console.error('Could not set booking source:', error.message);
  } catch (err) {
    console.error('Receipt could not be prepared for booking', b.id, err);
    return;
  }
  await recordEvents(b.id, events);
}

/** Erase names and contact details from a booking's receipt. The receipt stays valid. Never throws. */
export async function eraseReceiptDetails(bookingId: string): Promise<boolean> {
  try {
    const { error } = await getServiceClient().from('receipt_entries').update({ private_details: null }).eq('booking_id', bookingId).not('private_details', 'is', null);
    // Undefined table: receipts were never set up, so there is nothing to erase.
    if (error && error.code !== 'PGRST205' && error.code !== '42P01') throw new Error(error.message);
    return true;
  } catch (err) {
    console.error('Could not erase receipt details for booking', bookingId, err);
    return false;
  }
}
