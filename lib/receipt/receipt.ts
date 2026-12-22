// An agent receipt: an ordered, signed record of one deal.
//
// Each entry carries the hash of the entry before it and the house's
// signature. Changing, removing or reordering an entry shows when checked.
//
// The signature says "the house recorded this, and it hasn't changed since".
// It does not say the statement inside is true. That is what `proof` is for.
import { createHash, randomBytes } from 'node:crypto';
import { canonicalize, type Json } from './canonical';
import { keyIdFor, verifySignature, type PublicJwk, type Signer } from './keys';

export const RECEIPT_VERSION = 'agent-receipt/1';

export const ENTRY_TYPES = ['offer', 'request', 'traveler_approval', 'decision', 'payment', 'change', 'cancellation', 'outcome'] as const;
export const ACTORS = ['house_owner', 'house_agent', 'house_system', 'traveler', 'traveler_agent'] as const;
/**
 * How well the statement inside was checked:
 * - claimed: someone said so
 * - confirmed: a source the person making the claim doesn't control agrees
 * - signed: signed by the party making the statement
 */
export const PROOFS = ['claimed', 'confirmed', 'signed'] as const;

export type EntryType = (typeof ENTRY_TYPES)[number];
export type Actor = (typeof ACTORS)[number];
export type Proof = (typeof PROOFS)[number];
export type Body = { [key: string]: Json | undefined };

export interface NewEntry {
  type: EntryType;
  actor: Actor;
  proof: Proof;
  body: Body;
}

export interface Entry extends NewEntry {
  version: typeof RECEIPT_VERSION;
  receipt_id: string;
  seq: number;
  at: string;
  prev_hash: string | null;
  key_id: string;
  hash: string;
  signature: string;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('base64url');

/** What gets hashed: everything except the hash and the signature. */
function entryHash(entry: Omit<Entry, 'hash' | 'signature'> & Partial<Pick<Entry, 'hash' | 'signature'>>): string {
  const content: Record<string, unknown> = { ...entry };
  delete content.hash;
  delete content.signature;
  return sha256(canonicalize(content as Body));
}

// The version prefix keeps a receipt signature from being passed off as
// a signature on something else.
const signedBytes = (hash: string) => Buffer.from(`${RECEIPT_VERSION}\n${hash}`, 'utf8');

export function appendEntry(
  previous: Entry | null,
  receiptId: string,
  input: NewEntry,
  signer: Signer,
  now: Date = new Date(),
): Entry {
  if (previous && previous.receipt_id !== receiptId) throw new Error('The previous entry belongs to another receipt.');
  const content = {
    version: RECEIPT_VERSION,
    receipt_id: receiptId,
    seq: previous ? previous.seq + 1 : 1,
    type: input.type,
    at: now.toISOString(),
    actor: input.actor,
    proof: input.proof,
    // Round-trip, so what we return is exactly what a reader of the file sees.
    body: JSON.parse(canonicalize(input.body)) as Body,
    prev_hash: previous ? previous.hash : null,
    key_id: signer.keyId,
  } satisfies Omit<Entry, 'hash' | 'signature'>;
  const hash = entryHash(content);
  return { ...content, hash, signature: signer.sign(signedBytes(hash)) };
}

export type Verification =
  | { ok: true; entries: number; lastHash: string }
  | { ok: false; seq: number | null; problem: string };

/**
 * Check a whole receipt with only the entries and the house's public keys.
 *
 * One limit: if the newest entries are cut off the end, what remains is still
 * a valid, shorter receipt. Compare `lastHash` with the other side's copy to
 * catch that.
 */
export function verifyReceipt(entries: Entry[], publicKeys: PublicJwk[]): Verification {
  if (!Array.isArray(entries) || !entries.length) return { ok: false, seq: null, problem: 'The receipt has no entries.' };
  let previous: Entry | null = null;
  for (const [i, e] of entries.entries()) {
    const fail = (problem: string): Verification => ({ ok: false, seq: i + 1, problem });
    if (!e || typeof e !== 'object') return fail('This entry is not readable.');
    if (e.version !== RECEIPT_VERSION) return fail('This entry uses a version we cannot check.');
    if (e.seq !== i + 1) return fail('Entries are missing or out of order.');
    if (e.receipt_id !== entries[0].receipt_id) return fail('This entry belongs to another receipt.');
    if (e.prev_hash !== (previous ? previous.hash : null)) return fail('This entry does not follow the one before it.');
    if (!ENTRY_TYPES.includes(e.type) || !ACTORS.includes(e.actor) || !PROOFS.includes(e.proof)) {
      return fail('This entry has a type, actor or proof we do not know.');
    }
    let hash: string;
    try {
      hash = entryHash(e);
    } catch {
      return fail('This entry is not readable.');
    }
    if (hash !== e.hash) return fail('This entry was changed after it was signed.');
    const jwk = publicKeys.find((k) => k.kid === e.key_id && keyIdFor(k.x) === k.kid);
    if (!jwk) return fail('This entry was signed with a key we do not know.');
    if (!verifySignature(jwk, signedBytes(e.hash), e.signature)) return fail('The signature on this entry is not valid.');
    previous = e;
  }
  return { ok: true, entries: entries.length, lastHash: previous!.hash };
}

// ── Personal details ─────────────────────────────────────────────────────────
// Names and contact details stay out of the signed entry. The entry holds only
// a salted hash of them, so they can be erased later without breaking the
// receipt, and nobody can guess them from the hash.

export interface SealedDetails {
  salt: string;
  details: { [key: string]: string | null };
}

export function sealDetails(details: SealedDetails['details']): { sealed: SealedDetails; hash: string } {
  const sealed = { salt: randomBytes(32).toString('base64url'), details };
  return { sealed, hash: detailsHash(sealed) };
}

export function detailsHash(sealed: SealedDetails): string {
  return sha256(canonicalize({ salt: sealed.salt, details: sealed.details }));
}
