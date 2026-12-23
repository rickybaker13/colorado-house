import { createHash } from 'crypto';
import { SquareClient, SquareEnvironment, SquareError, SquareTimeoutError, type Square } from 'square';

export const squareClient = new SquareClient({
  token: process.env.SQUARE_ACCESS_TOKEN || '',
  environment: process.env.SQUARE_ENVIRONMENT === 'production' ? SquareEnvironment.Production : SquareEnvironment.Sandbox,
});

export function squareLocationId(): string {
  return process.env.SQUARE_LOCATION_ID || process.env.NEXT_PUBLIC_SQUARE_LOCATION_ID || '';
}

/** Turn a Square SDK error into a guest-friendly message. */
export function squareErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'errors' in err) {
    const first = (err as { errors?: Array<{ detail?: string }> }).errors?.[0];
    if (first?.detail) return first.detail;
  }
  return fallback;
}

/**
 * True when an error doesn't say whether Square took the money: a timeout, a
 * lost reply, or trouble on Square's side. Never ask the guest to pay again on
 * one of these. A decline is a clear answer, so it returns false.
 */
export function outcomeUnknown(err: unknown): boolean {
  if (err instanceof SquareTimeoutError) return true;
  if (!(err instanceof SquareError)) return false;
  return err.statusCode === undefined || err.statusCode >= 500 || err.statusCode === 408 || err.statusCode === 429;
}

export type CaptureResult = 'charged' | 'not_charged' | 'still_held' | 'unknown';

/**
 * Charge a card hold. If that gives anything but a clear yes, ask Square what
 * really happened, so a lost reply is never mistaken for an unpaid deposit.
 * Safe to call again for a hold that was already charged.
 */
export async function captureHold(paymentId: string): Promise<CaptureResult> {
  try {
    const { payment } = await squareClient.payments.complete({ paymentId });
    if (payment?.status === 'COMPLETED') return 'charged';
  } catch (err) {
    console.error('Square capture error, checking the payment:', paymentId, err);
  }
  try {
    const { payment } = await squareClient.payments.get({ paymentId });
    if (payment?.status === 'COMPLETED') return 'charged';
    if (payment?.status === 'CANCELED' || payment?.status === 'FAILED') return 'not_charged';
    if (payment?.status === 'APPROVED') return 'still_held';
  } catch (err) {
    console.error('Square payment lookup failed:', paymentId, err);
  }
  return 'unknown';
}

/** We can't tell yet whether the guest was charged, or couldn't save that they were. */
export class PaymentUnclearError extends Error {}

export const PAYMENT_UNCLEAR_MESSAGE =
  "We couldn't confirm your payment yet, and it may have gone through. Please don't pay again now. Wait a few minutes, then reload this page. We've let the owners know.";

/** Marks each Square payment with what it's for. Square allows 40 characters. */
export const paymentTag = (kind: 'dep' | 'bal' | 'dmg', bookingId: string) => `${kind}-${bookingId}`;

async function findPayment(tag: string, amount: bigint): Promise<Square.Payment | undefined> {
  // sortField must be set: Square's library sends it blank otherwise, and Square refuses that.
  for await (const p of await squareClient.payments.list({ locationId: squareLocationId(), total: amount, sortField: 'CREATED_AT', sortOrder: 'DESC' })) {
    const live = p.status === 'COMPLETED' || p.status === 'APPROVED';
    const refunded = (p.refundedMoney?.amount ?? BigInt(0)) >= amount;
    if (p.referenceId === tag && live && !refunded) return p;
  }
}

/** A new payment can take a few seconds to show up in Square's list. */
export const lookupDelay = { ms: 6000 };

const keyReused = (err: unknown) => err instanceof SquareError && err.errors?.some((e) => e.code === 'IDEMPOTENCY_KEY_REUSED');

/**
 * Take a payment that must only happen once for a booking. First look for one
 * Square already has, for example when an earlier reply was lost, and use that.
 * Throws PaymentUnclearError if nobody can say whether the money was taken.
 */
export async function payOnce(
  tag: string,
  request: Omit<Square.CreatePaymentRequest, 'idempotencyKey' | 'referenceId'> & { amountMoney: { amount: bigint; currency: 'USD' } },
): Promise<Square.Payment | undefined> {
  const amount = request.amountMoney.amount;
  const create = async (idempotencyKey: string) => (await squareClient.payments.create({ ...request, idempotencyKey, referenceId: tag })).payment;
  const lookAgain = async () => {
    await new Promise((done) => setTimeout(done, lookupDelay.ms));
    return findPayment(tag, amount);
  };

  try {
    const earlier = await findPayment(tag, amount);
    if (earlier) return earlier;
  } catch (err) {
    console.error('Square lookup failed, so not charging:', tag, err);
    throw new PaymentUnclearError(`Could not check for an earlier payment ${tag}`);
  }

  try {
    try {
      return await create(tag); // Square refuses to use the same key for a second payment
    } catch (err) {
      if (!keyReused(err)) throw err;
      // There was an earlier try with another card. Once we're sure it took no
      // money (a decline), this card gets its own key. Square allows 45 characters.
      const earlier = await lookAgain().catch(() => {
        throw new PaymentUnclearError(`Could not check the earlier try ${tag}`);
      });
      return earlier ?? (await create(`${tag}-${createHash('sha256').update(request.sourceId).digest('hex').slice(0, 4)}`));
    }
  } catch (err) {
    if (!outcomeUnknown(err)) throw err;
    console.error('No clear answer from Square, looking for the payment:', tag, err);
    const found = await lookAgain().catch(() => undefined);
    if (found) return found;
    throw new PaymentUnclearError(`No clear answer from Square for ${tag}`);
  }
}
