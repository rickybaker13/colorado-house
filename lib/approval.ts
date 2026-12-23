// The traveler approves an AI agent's booking request with their own phone
// unlock (a passkey). Clicking a link isn't proof of a person, because the agent
// has the link too.
//
// What this proves: someone unlocked a device and approved these exact terms.
// What it doesn't: who they are. An agent that controls its own browser could
// make a passkey in software, so a first-time device is labeled "new device".
import { createHash, randomBytes } from 'crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { addDays, todayAtProperty } from '@/lib/agent/dates';
import { PROPERTY, SITE_URL } from '@/lib/agent/property';
import { holdExpiry, ownerVouched, recordEvents, travelerApproval } from '@/lib/booking-receipt';
import { holdEnd, holdEndText, holdExpired, requireApproval } from '@/lib/holds';
import { editTelegramNotification, sendTelegramText } from '@/lib/notify';
import { canonicalize, type Json } from '@/lib/receipt';
import { getServiceClient } from '@/lib/supabase';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Booking = any;

const CHALLENGE_MINUTES = 5;
const MAX_CHALLENGES_PER_HOUR = 20;

/** A problem the traveler can be told about. */
export class ApprovalError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const sha256 = (v: Json) => createHash('sha256').update(canonicalize(v), 'utf8').digest('base64url');
const cents = (n: unknown) => Math.round(Number(n) * 100) / 100;

// ── What is being approved ───────────────────────────────────────────────────

/** The parts that belong to this booking alone. If one changes, the approval stops counting. */
function dealOf(b: Booking) {
  const total = cents(b.final_total);
  const deposit = Math.round(total * 50) / 100;
  return {
    booking_id: String(b.id),
    check_in: String(b.check_in),
    check_out: String(b.check_out),
    guests: Number(b.num_guests),
    pets: Number(b.num_pets ?? 0),
    currency: 'USD',
    total,
    deposit,
    balance: cents(total - deposit),
    balance_due_date: addDays(b.check_in, -30),
    refundable_damage_deposit: cents(b.damage_deposit ?? 0),
  };
}

export function approvalTerms(b: Booking) {
  const p = PROPERTY.policies;
  const terms = {
    property: PROPERTY.name,
    deal: dealOf(b),
    check_in: p.check_in,
    check_out: p.check_out,
    cancellation_policy: p.cancellation_policy,
    damage_deposit: p.damage_deposit,
    pets: p.pets,
    house_rules: [...p.house_rules],
  };
  return { terms, termsHash: sha256(terms) };
}

export type ApprovalState = 'not_needed' | 'waiting' | 'approved' | 'vouched';

/** Website guests book in person, so only agent requests need this. */
export function approvalState(b: Booking): ApprovalState {
  if (b.source !== 'agent') return 'not_needed';
  if (b.traveler_approved_at && b.traveler_approved_deal === sha256(dealOf(b))) return 'approved';
  return b.traveler_vouched_at ? 'vouched' : 'waiting';
}

/**
 * True while a deposit must not be taken: an agent sent the request and nobody
 * has confirmed there's a traveler behind it. Check this BEFORE taking money,
 * and pass the whole booking row, since a missing column could look like "fine".
 */
export function depositBlocked(b: Booking): boolean {
  if (!('source' in b)) throw new Error('depositBlocked needs the whole booking');
  return requireApproval() && approvalState(b) === 'waiting';
}

export const DEPOSIT_BLOCKED = {
  status: 'waiting_for_traveler_approval',
  message:
    'The traveler has not approved this stay yet, so no deposit can be taken. They approve it on the booking page with their own device unlock (face, fingerprint or passcode). Only the traveler can do this.',
};

/** One line for the owners in Telegram. Empty for website bookings. */
export function approvalLabel(b: Booking): string {
  const state = approvalState(b);
  if (state === 'not_needed') return '';
  if (state === 'vouched') return '🤝 You confirmed this with the guest yourself';
  if (state === 'waiting') {
    const end = holdEnd(b);
    return `⚠️ Traveler not confirmed yet${end ? `. ${holdExpired(b) ? 'The hold on the dates has ended' : `Dates held until ${holdEndText(end)}`}` : ''}`;
  }
  return `✅ Traveler approved with their device unlock (${b.traveler_device === 'seen' ? 'device used on an earlier confirmed booking' : 'new device'})`;
}

export const canApprove = (b: Booking) =>
  approvalState(b) === 'waiting' && !holdExpired(b) && ['pending_approval', 'requested', 'confirmed'].includes(b.status) && b.check_out >= todayAtProperty();

// ── Challenges ───────────────────────────────────────────────────────────────

/** Passkeys belong to one site address. On the live site it's fixed; previews and local runs use their own. */
function site(request: Request): { origin: string; rpID: string } {
  let origin = SITE_URL;
  if (process.env.VERCEL_ENV !== 'production') {
    const url = new URL(request.url);
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? url.host;
    const proto = request.headers.get('x-forwarded-proto')?.split(',')[0] ?? url.protocol.replace(':', '');
    origin = `${proto}://${host}`;
  }
  return { origin, rpID: new URL(origin).hostname };
}

/**
 * The question the phone signs. It is built from the booking and the exact
 * terms, so the signature can't be used for anything else.
 */
export const challengeFor = (bookingId: string, termsHash: string, nonce: string): Buffer =>
  createHash('sha256').update(`traveler-approval/1\n${bookingId}\n${termsHash}\n${nonce}`, 'utf8').digest();

async function newChallenge(b: Booking, kind: 'setup' | 'approve', termsHash: string) {
  const db = getServiceClient();
  const { data: recent, error: readError } = await db
    .from('approval_challenges')
    .select('id')
    .eq('booking_id', b.id)
    .gte('created_at', new Date(Date.now() - 3600_000).toISOString());
  if (readError) throw new Error(`Challenge read failed: ${readError.message}`);
  if ((recent?.length ?? 0) >= MAX_CHALLENGES_PER_HOUR) throw new ApprovalError('Too many tries. Please wait an hour and try again.', 429);

  const nonce = randomBytes(32).toString('base64url');
  const bytes = challengeFor(b.id, termsHash, nonce);
  const { data, error } = await db
    .from('approval_challenges')
    .insert({
      booking_id: b.id,
      kind,
      challenge: bytes.toString('base64url'),
      terms_hash: termsHash,
      nonce,
      expires_at: new Date(Date.now() + CHALLENGE_MINUTES * 60_000).toISOString(),
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`Challenge insert failed: ${error?.message}`);
  return { id: data.id as string, bytes: new Uint8Array(bytes) };
}

/** Take a challenge out of use before checking the answer, so it can only ever be tried once. */
async function takeChallenge(b: Booking, kind: 'setup' | 'approve', id: unknown) {
  const { data, error } = await getServiceClient()
    .from('approval_challenges')
    .update({ used_at: new Date().toISOString() })
    .eq('id', String(id))
    .eq('booking_id', b.id)
    .eq('kind', kind)
    .is('used_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('*');
  if (error) throw new Error(`Challenge update failed: ${error.message}`);
  if (!data?.length) throw new ApprovalError('That took too long or was already used. Please try again.', 409);
  return data[0] as { challenge: string; terms_hash: string; nonce: string };
}

function requireSameTerms(b: Booking, hash: unknown): string {
  const { termsHash } = approvalTerms(b);
  if (hash !== termsHash) throw new ApprovalError('The booking details changed. Reload the page to see the current ones.', 409);
  return termsHash;
}

// ── The four steps ───────────────────────────────────────────────────────────

/** 1. Ask the phone to make a passkey. */
export async function setupOptions(b: Booking, request: Request, termsHash: unknown) {
  const challenge = await newChallenge(b, 'setup', requireSameTerms(b, termsHash));
  const label = `Townhouse stay ${b.check_in}`;
  const options = await generateRegistrationOptions({
    rpName: PROPERTY.name,
    rpID: site(request).rpID,
    userName: label,
    userDisplayName: label,
    // The same for each try on one booking, so a second try replaces the first passkey.
    userID: new Uint8Array(createHash('sha256').update(`passkey:${b.id}`).digest()),
    challenge: challenge.bytes,
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  return { challengeId: challenge.id, options };
}

/** 2. Keep the passkey's public half. This alone approves nothing. */
export async function finishSetup(b: Booking, request: Request, challengeId: unknown, response: RegistrationResponseJSON) {
  const challenge = await takeChallenge(b, 'setup', challengeId);
  const { origin, rpID } = site(request);
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  }).catch((err) => {
    console.error('Passkey setup refused:', err);
    return null;
  });
  if (!result?.verified) throw new ApprovalError("Your phone's answer couldn't be checked. Please try again.");
  const { credential } = result.registrationInfo;
  const { error } = await getServiceClient()
    .from('traveler_passkeys')
    .insert({ id: credential.id, public_key: Buffer.from(credential.publicKey).toString('base64url'), counter: credential.counter });
  if (error) throw new Error(`Passkey insert failed: ${error.message}`);
  return { passkeyId: credential.id };
}

/** 3. Ask the phone to sign these exact terms. Without a passkey ID, the phone offers any it has for this site. */
export async function approveOptions(b: Booking, request: Request, termsHash: unknown, passkeyId?: unknown) {
  const challenge = await newChallenge(b, 'approve', requireSameTerms(b, termsHash));
  const options = await generateAuthenticationOptions({
    rpID: site(request).rpID,
    challenge: challenge.bytes,
    userVerification: 'required',
    ...(typeof passkeyId === 'string' ? { allowCredentials: [{ id: passkeyId }] } : {}),
  });
  return { challengeId: challenge.id, options };
}

/** 4. Check the signature and record the approval. */
export async function finishApproval(b: Booking, request: Request, challengeId: unknown, response: AuthenticationResponseJSON) {
  const db = getServiceClient();
  const challenge = await takeChallenge(b, 'approve', challengeId);
  requireSameTerms(b, challenge.terms_hash);

  const { data: passkeys, error: readError } = await db.from('traveler_passkeys').select('*').eq('id', String(response?.id));
  if (readError) throw new Error(`Passkey read failed: ${readError.message}`);
  const passkey = passkeys?.[0];
  if (!passkey) throw new ApprovalError("We don't recognize that passkey. Please set this phone up first.");

  const { origin, rpID } = site(request);
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: { id: passkey.id, publicKey: new Uint8Array(Buffer.from(passkey.public_key, 'base64url')), counter: Number(passkey.counter) },
  }).catch((err) => {
    console.error('Approval refused:', err);
    return null;
  });
  if (!result?.verified) throw new ApprovalError("Your phone's answer couldn't be checked. Please try again.");

  // "Seen" only counts if the owner went on to confirm that earlier booking.
  // Otherwise an agent could vouch for itself by making two requests.
  const { data: earlier } = await db.from('bookings').select('id').eq('traveler_passkey_id', passkey.id).eq('status', 'confirmed').neq('id', b.id).limit(1);
  const device = earlier?.length ? 'seen' : 'new';

  const approval = {
    traveler_approved_at: new Date().toISOString(),
    traveler_approved_deal: sha256(dealOf(b)),
    traveler_device: device,
    traveler_passkey_id: passkey.id,
    hold_expires_at: null, // the dates are theirs until the owners decide or the booking ends
  };
  const { data: saved, error } = await db.from('bookings').update(approval).eq('id', b.id).eq('status', b.status).select('*');
  if (error) throw new Error(`Approval not saved: ${error.message}`);
  if (!saved?.length) throw new ApprovalError('This booking just changed. Reload the page to see where it stands.', 409);
  const booking = saved[0];

  const { error: counterError } = await db.from('traveler_passkeys').update({ counter: result.authenticationInfo.newCounter }).eq('id', passkey.id);
  if (counterError) console.error('Passkey counter not saved:', counterError.message);

  await recordEvents(b.id, [
    travelerApproval({
      device,
      termsHash: challenge.terms_hash,
      nonce: challenge.nonce,
      signed: {
        origin,
        passkey_id: passkey.id,
        public_key: passkey.public_key,
        authenticator_data: response.response.authenticatorData,
        client_data: response.response.clientDataJSON,
        signature: response.response.signature,
      },
    }),
  ]);

  // The owner may have tapped Approve already, and that message has new buttons.
  // Only the original request message is safe to rewrite.
  if (booking.status === 'pending_approval' && booking.telegram_message_id) {
    await editTelegramNotification({ ...booking, source_label: 'AI agent', approval_label: approvalLabel(booking) }, booking.telegram_message_id);
  }
  // Telegram doesn't alert anyone to an edited message, so say it as well.
  await sendTelegramText(
    `${approvalLabel(booking)}\n${booking.guest_name}, ${booking.check_in} → ${booking.check_out}` +
      (booking.status === 'pending_approval'
        ? '\nThe request is still waiting for your Approve or Deny.'
        : booking.status === 'requested' ? '\nThey can pay the deposit now.' : ''),
    booking.status === 'requested' ? { inline_keyboard: [[{ text: '💰 Deposit received', callback_data: `paid:${b.id}` }]] } : undefined,
  );
  return { approved: true, device };
}

// ── The owner's word, and running out of time ────────────────────────────────

/**
 * The owner says they confirmed the booking with the guest themselves, for
 * example by phone. Goes on the receipt as the owner's word, not the traveler's.
 * Returns the updated booking, or null if it was no longer waiting.
 */
export async function vouchForTraveler(b: Booking, by: Parameters<typeof ownerVouched>[0]): Promise<Booking | null> {
  if (approvalState(b) !== 'waiting' || holdExpired(b)) return null;
  const { data, error } = await getServiceClient()
    .from('bookings')
    .update({ traveler_vouched_at: new Date().toISOString(), hold_expires_at: null })
    .eq('id', b.id)
    .eq('status', b.status)
    .is('traveler_vouched_at', null)
    .select('*');
  if (error) throw new Error(`Could not save the owner's word: ${error.message}`);
  if (!data?.length) return null;
  await recordEvents(b.id, [ownerVouched(by)]);
  return data[0];
}

/**
 * Daily job: mark requests whose hold has run out, and tell the owners. The
 * dates were already free from the moment the hold ended; this is bookkeeping.
 */
export async function closeExpiredHolds(): Promise<string[]> {
  if (!requireApproval()) return [];
  const db = getServiceClient();
  const now = new Date().toISOString();
  const { data, error } = await db.from('bookings').select('*').in('status', ['pending_approval', 'requested']).lte('hold_expires_at', now);
  if (error) {
    console.error('Could not look for ended holds:', error.message);
    return [];
  }
  const log: string[] = [];
  for (const b of (data ?? []).filter((x: Booking) => holdExpired(x))) {
    // Only if nothing changed meanwhile: the traveler or an owner may have just acted.
    const { data: closed, error: closeError } = await db
      .from('bookings')
      .update({ status: 'expired' })
      .eq('id', b.id)
      .eq('status', b.status)
      .lte('hold_expires_at', now)
      .is('traveler_approved_at', null)
      .is('traveler_vouched_at', null)
      .select('id');
    if (closeError) console.error('Could not close an ended hold:', b.id, closeError.message);
    if (!closed?.length) continue;
    await recordEvents(b.id, [holdExpiry(b.hold_expires_at)]);
    await sendTelegramText(
      `⌛ REQUEST EXPIRED\n${b.guest_name}, ${b.check_in} → ${b.check_out}\n` +
        `An AI agent asked for this stay, but the traveler never approved it. The hold on the dates ended ${holdEndText(b.hold_expires_at)}. Nothing was charged, and there's nothing you need to do.\n` +
        'If you know this guest, you can bring it back for another 24 hours, as long as the dates are still open.',
      { inline_keyboard: [[{ text: '↩️ Bring it back', callback_data: `approve:${b.id}` }]] },
    );
    log.push(`${b.id}: hold ended`);
  }
  return log;
}

// ── Clean-up. Neither of these throws. ───────────────────────────────────────

/** When a booking is deleted, drop its passkey too, unless another booking uses it. */
export async function forgetApproval(b: Booking): Promise<void> {
  const db = getServiceClient();
  try {
    await db.from('approval_challenges').delete().eq('booking_id', b.id);
    if (!b.traveler_passkey_id) return;
    const { data, error } = await db.from('bookings').select('id').eq('traveler_passkey_id', b.traveler_passkey_id).neq('id', b.id).limit(1);
    if (!error && !data?.length) await db.from('traveler_passkeys').delete().eq('id', b.traveler_passkey_id);
  } catch (err) {
    console.error('Could not clear approval data for booking', b.id, err);
  }
}

/** Daily job: old one-time challenges are no use to anyone. */
export async function clearOldChallenges(): Promise<void> {
  const { error } = await getServiceClient().from('approval_challenges').delete().lt('created_at', new Date(Date.now() - 86_400_000).toISOString());
  if (error) console.error('Could not clear old approval challenges:', error.message);
}
