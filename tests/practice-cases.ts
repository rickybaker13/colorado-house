// The practice run: real booking and payment code, with a pretend database and
// Telegram. scripts/practice-square.ts runs it against Square's test system,
// and practice-square.test.ts runs it against the stand-in.
import assert from 'node:assert/strict';
import type { NextRequest } from 'next/server';
import { db, failing, reset, square } from './fake-services';
import { generatePrivateKey } from '@/lib/receipt';
import { addDays, todayAtProperty } from '@/lib/agent/dates';
import { bookingToken } from '@/lib/payments/link';
import { squareClient, squareLocationId } from '@/lib/payments/square';
import { runDailyPayments } from '@/lib/payments/stay';
import { POST as payRoute } from '@/app/api/payments/route';
import { POST as telegramWebhook } from '@/app/api/telegram/webhook/route';

// Square's published test cards.
const GOOD = 'cnon:card-nonce-ok';
const DECLINED = 'cnon:card-nonce-declined';

type Purpose = 'deposit' | 'balance' | 'damage';
const booking = () => db.bookings[0];
const squareStatus = async (paymentId: unknown) => (await squareClient.payments.get({ paymentId: String(paymentId) })).payment?.status;

export async function practice(report: (name: string, error?: unknown) => void, settleMs: number) {
  /** Payments that must exist exactly once in Square when it's all over. */
  const once: { tag: string; cents: number }[] = [];

  const seed = (over: Record<string, unknown> = {}, daysAway = 60) => {
    const { payments } = square;
    reset();
    square.payments = payments; // needed for the final count
    process.env.RECEIPT_SIGNING_KEY = generatePrivateKey();
    const check_in = addDays(todayAtProperty(), daysAway);
    db.bookings.push({
      id: crypto.randomUUID(), created_at: new Date().toISOString(), guest_name: 'Practice Guest', guest_email: 'practice@example.com',
      check_in, check_out: addDays(check_in, 3), num_guests: 2, num_pets: 0, final_total: 2000, deposit_amount: 1000,
      payment_method: 'credit_card', status: 'confirmed', payment_status: 'deposit_paid', balance_status: 'due',
      damage_deposit: 500, damage_status: 'due', ...over,
    });
  };
  const post = async (body: Record<string, unknown>) => {
    const res = await payRoute(new Request('https://site.test/api/payments', { method: 'POST', body: JSON.stringify(body) }));
    const { error, paymentId, depositAmount } = (await res.json()) as { error?: string; paymentId?: string; depositAmount?: number };
    return { status: res.status, error, paymentId, depositAmount };
  };
  const pay = (purpose: Purpose, sourceId = GOOD) => post({ sourceId, bookingId: booking().id, token: bookingToken(String(booking().id)), purpose });
  const mustPay = async (purpose: Purpose) => {
    const res = await pay(purpose);
    assert.equal(res.status, 200, res.error);
  };
  const tap = (action: string) =>
    telegramWebhook(new Request('https://site.test/api/telegram/webhook', {
      method: 'POST',
      body: JSON.stringify({ callback_query: { id: '1', data: `${action}:${booking().id}`, from: { id: 1, first_name: 'Owner' }, message: { message_id: 5, chat: { id: 42 } } } }),
    }) as NextRequest);
  const expectOnce = (kind: 'dep' | 'bal' | 'dmg', cents: number) => once.push({ tag: `${kind}-${booking().id}`, cents });
  /** A new website request with a card hold, waiting for the owner. */
  const newHold = async () => {
    seed();
    const request = db.bookings.pop()!;
    const { check_in, check_out } = request;
    const res = await post({ sourceId: GOOD, checkIn: check_in, checkOut: check_out, guests: 2, pets: 0, guestName: 'Practice Guest', guestEmail: 'practice@example.com' });
    assert.equal(res.status, 200, res.error);
    db.bookings.push({ ...request, status: 'pending_approval', payment_status: 'deposit_held', square_payment_id: res.paymentId, deposit_amount: res.depositAmount, final_total: res.depositAmount! * 2 });
    assert.equal(await squareStatus(res.paymentId), 'APPROVED');
  };
  const unpaidDeposit = () => seed({ status: 'requested', payment_status: 'pending', deposit_amount: 0 });

  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      report(name);
    } catch (err) {
      report(name, err);
    } finally {
      square.mode = 'ok';
    }
  };

  let savedCard: Record<string, unknown> | undefined;
  await step('A new request holds the deposit, and two taps on Approve charge it once', async () => {
    await newHold();
    await Promise.all([tap('approve'), tap('approve')]);
    assert.deepEqual([booking().status, booking().payment_status], ['confirmed', 'deposit_paid']);
    assert.equal(await squareStatus(booking().square_payment_id), 'COMPLETED');
    savedCard = { square_card_id: booking().square_card_id, square_customer_id: booking().square_customer_id };
  });
  await step('Deny lets go of the hold', async () => {
    await newHold();
    await tap('deny');
    assert.equal(booking().payment_status, 'released');
    assert.equal(await squareStatus(booking().square_payment_id), 'CANCELED');
  });
  await step('The card is saved, and the balance is charged to it automatically', async () => {
    assert.ok(savedCard?.square_card_id, 'Square did not save the card');
    seed(savedCard, 20);
    await runDailyPayments();
    assert.equal(booking().balance_status, 'charged');
    assert.equal(await squareStatus(booking().balance_payment_id), 'COMPLETED');
    expectOnce('bal', 100000);
  });
  await step('The damage deposit is held on the saved card on arrival day', async () => {
    assert.ok(savedCard?.square_card_id, 'Square did not save the card');
    seed({ ...savedCard, balance_status: 'charged', payment_status: 'paid_in_full' }, 0);
    await runDailyPayments();
    assert.equal(booking().damage_status, 'held');
    assert.equal(await squareStatus(booking().damage_payment_id), 'APPROVED');
    expectOnce('dmg', 50000);
  });
  await step('Booking page: after a declined card, a second card works', async () => {
    unpaidDeposit();
    const first = await pay('deposit', DECLINED);
    assert.equal(first.status, 400, `the declined card gave: ${first.status} ${first.error ?? ''}`);
    await mustPay('deposit');
    assert.equal(booking().payment_status, 'deposit_paid');
    expectOnce('dep', 100000);
  });
  await step('Booking page: the guest can pay the balance', async () => {
    seed({}, 20);
    await mustPay('balance');
    assert.equal(booking().balance_status, 'charged');
    expectOnce('bal', 100000);
  });
  await step('Booking page: the guest can add the damage deposit', async () => {
    seed({ balance_status: 'charged', payment_status: 'paid_in_full' }, 0);
    await mustPay('damage');
    assert.equal(booking().damage_status, 'held');
    expectOnce('dmg', 50000);
  });
  await step('Booking page: paying from two tabs at once charges once', async () => {
    seed({}, 20);
    await Promise.all([pay('balance'), pay('balance')]);
    assert.equal(booking().balance_status, 'charged');
    expectOnce('bal', 100000);
  });
  await step("Square's reply gets lost: the site finds the payment, and it's charged once", async () => {
    unpaidDeposit();
    square.lookups = 2; // the stand-in: searches still work
    square.mode = 'lost';
    await pay('deposit');
    square.mode = 'ok';
    if (booking().payment_status !== 'deposit_paid') await mustPay('deposit');
    assert.equal(booking().payment_status, 'deposit_paid');
    expectOnce('dep', 100000);
  });
  await step('Saving a payment fails: paying again uses the first payment', async () => {
    unpaidDeposit();
    failing.bookingSaves = 1;
    assert.equal((await pay('deposit')).status, 503);
    await new Promise((done) => setTimeout(done, settleMs));
    await mustPay('deposit');
    expectOnce('dep', 100000);
  });
  await step('Final count in Square: every payment above was taken exactly once', async () => {
    await new Promise((done) => setTimeout(done, settleMs));
    assert.equal(once.length, 8, 'not every payment above was made, so the count is incomplete');
    for (const { tag, cents } of once) {
      let n = 0;
      for await (const p of await squareClient.payments.list({ locationId: squareLocationId(), total: BigInt(cents), sortField: 'CREATED_AT', sortOrder: 'DESC', beginTime: new Date(Date.now() - 3600_000).toISOString() })) {
        if (p.referenceId === tag && (p.status === 'COMPLETED' || p.status === 'APPROVED')) n++;
      }
      assert.equal(n, 1, `${tag} is in Square ${n} times`);
    }
  });
}
