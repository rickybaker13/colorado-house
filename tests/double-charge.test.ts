// A guest must never be asked to pay for something they already paid.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { NextRequest } from 'next/server';
import { db, failing, reset, square, telegram } from './fake-services';
import { generatePrivateKey, type Entry } from '@/lib/receipt';
import { addDays, todayAtProperty } from '@/lib/agent/dates';
import { lookupDelay } from '@/lib/payments/square';
import { runDailyPayments } from '@/lib/payments/stay';
import { bookingToken } from '@/lib/payments/link';
import { POST as payRoute } from '@/app/api/payments/route';
import { POST as telegramWebhook } from '@/app/api/telegram/webhook/route';

lookupDelay.ms = 0;
const HOLD = 'hold-1';
const id = '22222222-2222-4222-8222-222222222222';
const booking = () => db.bookings[0];
const asked = () => telegram.some((t) => /guest can (pay|add)|Send the guest their booking page/.test(t));

function seed(over: Record<string, unknown> = {}) {
  const check_in = addDays(todayAtProperty(), 60);
  db.bookings.push({
    id, created_at: new Date().toISOString(), guest_name: 'Ana Rivera', guest_email: 'ana@example.com', check_in, check_out: addDays(check_in, 3),
    num_guests: 2, num_pets: 0, final_total: 2000, deposit_amount: 1000, payment_method: 'credit_card', status: 'pending_approval', payment_status: 'deposit_held',
    square_payment_id: HOLD, balance_status: 'due', damage_deposit: 500, damage_status: 'due', ...over,
  });
  square.payments[HOLD] = { id: HOLD, status: 'APPROVED', amount: 100000 };
}
/** A confirmed stay whose balance is due today, with a saved card. */
const seedBalanceDue = () => {
  const check_in = addDays(todayAtProperty(), 20);
  seed({ status: 'confirmed', payment_status: 'deposit_paid', square_card_id: 'card', square_customer_id: 'cust', check_in, check_out: addDays(check_in, 3) });
};
const tap = async (action: string) => {
  const res = await telegramWebhook(new Request('https://site.test/api/telegram/webhook', {
    method: 'POST',
    body: JSON.stringify({ callback_query: { id: '1', data: `${action}:${id}`, from: { id: 1, first_name: 'Matt' }, message: { message_id: 5, chat: { id: 42 } } } }),
  }) as NextRequest);
  assert.equal(res.status, 200);
};
const receipt = () => db.receipt_entries.map((r) => (r.entry as Entry).body.event ?? (r.entry as Entry).body.result);

beforeEach(() => {
  reset();
  process.env.RECEIPT_SIGNING_KEY = generatePrivateKey();
});

test('approving a card booking charges it once and records it', async () => {
  seed();
  await tap('approve');
  assert.deepEqual([booking().status, booking().payment_status, square.charges], ['confirmed', 'deposit_paid', 1]);
  assert.deepEqual(receipt(), ['receipt_opened_late', 'approved', 'deposit_paid']);
});

test('Telegram goes down: the deposit stays paid and is on the receipt', async () => {
  seed();
  failing.telegram = true;
  await tap('approve');
  assert.deepEqual([booking().status, booking().payment_status, booking().deposit_amount], ['confirmed', 'deposit_paid', 1000]);
  assert.deepEqual(receipt(), ['receipt_opened_late', 'approved', 'deposit_paid']);
});

test('Square charges the card but its reply is lost: still counts as paid', async () => {
  seed();
  square.mode = 'lost';
  await tap('approve');
  assert.deepEqual([booking().status, booking().payment_status, square.charges], ['confirmed', 'deposit_paid', 1]);
  assert.equal(asked(), false);
});

test('two quick taps on Approve charge once, and the second changes nothing', async () => {
  seed();
  await Promise.all([tap('approve'), tap('approve')]);
  assert.deepEqual([booking().status, booking().payment_status, square.charges], ['confirmed', 'deposit_paid', 1]);
  assert.equal(receipt().filter((e) => e === 'approved').length, 1);
  assert.equal(asked(), false);
});

test('Square is unreachable: nothing changes, and a later tap finishes the job', async () => {
  seed();
  square.mode = 'down';
  await tap('approve');
  assert.deepEqual([booking().status, booking().payment_status], ['pending_approval', 'deposit_held']);
  assert.ok(telegram.some((t) => t.includes('NOT FINISHED')));
  assert.equal(asked(), false);
  square.mode = 'ok';
  await tap('approve');
  assert.deepEqual([booking().payment_status, square.charges], ['deposit_paid', 1]);
});

test('the card is charged but saving fails: a later tap finishes without a second charge', async () => {
  seed();
  failing.bookingSaves = 1;
  await tap('approve');
  assert.ok(telegram.some((t) => t.includes('WAS charged')));
  await tap('approve');
  assert.deepEqual([booking().payment_status, square.charges], ['deposit_paid', 1]);
});

test('a hold that really lapsed still asks the guest to pay', async () => {
  seed();
  square.payments[HOLD].status = 'CANCELED';
  await tap('approve');
  assert.deepEqual([booking().status, booking().payment_status, square.charges], ['requested', 'pending', 0]);
  assert.equal(asked(), true);
});

test('denying releases the hold, or says so if the card was already charged', async () => {
  seed();
  await tap('deny');
  assert.deepEqual([booking().status, booking().payment_status, square.payments[HOLD].status], ['denied', 'released', 'CANCELED']);
  reset();
  seed();
  square.payments[HOLD].status = 'COMPLETED';
  await tap('deny');
  assert.equal(booking().payment_status, 'deposit_paid');
  assert.ok(telegram.some((t) => t.includes('WAS charged')));
});

test('balance: Telegram down does not turn a paid balance into a failed one', async () => {
  seedBalanceDue();
  failing.telegram = true;
  await runDailyPayments();
  assert.deepEqual([booking().balance_status, square.charges], ['charged', 1]);
});

test('balance: a lost reply or a failed save is picked up the next day, charged once', async () => {
  for (const problem of ['lost', 'save'] as const) {
    reset();
    seedBalanceDue();
    if (problem === 'lost') Object.assign(square, { mode: 'lost', lookups: 1 });
    else failing.bookingSaves = 1;
    await runDailyPayments();
    assert.equal(booking().balance_status, 'due', problem);
    assert.equal(asked(), false, problem);
    square.mode = 'ok';
    await runDailyPayments();
    assert.deepEqual([booking().balance_status, square.charges], ['charged', 1], problem);
  }
});

test('balance: a real decline still asks the guest to pay', async () => {
  seedBalanceDue();
  square.mode = 'declined';
  await runDailyPayments();
  assert.equal(booking().balance_status, 'failed');
  assert.equal(asked(), true);
});

test('damage deposit: a lost reply does not lead to a second hold', async () => {
  const check_in = todayAtProperty();
  seed({ status: 'confirmed', payment_status: 'paid_in_full', balance_status: 'charged', square_card_id: 'card', square_customer_id: 'cust', check_in, check_out: addDays(check_in, 3) });
  Object.assign(square, { mode: 'lost', lookups: 1 });
  await runDailyPayments();
  assert.equal(Object.keys(square.payments).length, 2);
  assert.equal(booking().damage_status, 'due');
  square.mode = 'ok';
  await runDailyPayments();
  assert.equal(booking().damage_status, 'held');
  assert.equal(Object.keys(square.payments).length, 2); // the booking deposit and one damage hold
});

/** The guest presses Pay on their booking page. Each try makes a new card token. */
let tries = 0;
const pay = async (purpose: 'deposit' | 'balance' | 'damage') => {
  const res = await payRoute(new Request('https://site.test/api/payments', {
    method: 'POST',
    body: JSON.stringify({ sourceId: `token-${++tries}`, bookingId: id, token: bookingToken(id), purpose }),
  }));
  return { status: res.status, ...((await res.json()) as { error?: string }) };
};
const arriving = () => ({ check_in: todayAtProperty(), check_out: addDays(todayAtProperty(), 3) });
const pageCases = [
  { purpose: 'deposit', start: () => seed({ status: 'requested', payment_status: 'pending', square_payment_id: null }), done: () => booking().payment_status === 'deposit_paid', charges: 1 },
  { purpose: 'balance', start: seedBalanceDue, done: () => booking().balance_status === 'charged', charges: 1 },
  { purpose: 'damage', start: () => seed({ status: 'confirmed', payment_status: 'paid_in_full', balance_status: 'charged', ...arriving() }), done: () => booking().damage_status === 'held', charges: 0 },
] as const;

for (const c of pageCases) {
  test(`booking page, ${c.purpose}: Telegram down, the guest still sees success`, async () => {
    c.start();
    failing.telegram = true;
    assert.equal((await pay(c.purpose)).status, 200);
    assert.ok(c.done());
  });

  for (const problem of ['lost reply', 'failed save'] as const) {
    test(`booking page, ${c.purpose}: after a ${problem}, paying again finds the first payment`, async () => {
      c.start();
      if (problem === 'lost reply') square.mode = 'lost';
      else failing.bookingSaves = 1;
      // The reply is lost only after Square's lookup has said "nothing yet".
      if (problem === 'lost reply') square.lookups = 1;
      const first = await pay(c.purpose);
      assert.equal(first.status, 503);
      assert.match(first.error!, /don't pay again/);
      assert.ok(telegram.some((t) => t.includes('PAYMENT NOT CONFIRMED')));
      assert.equal(Object.values(square.payments).filter((p) => p.tag).length, 1, 'the first try did take a payment');
      square.mode = 'ok';
      assert.equal((await pay(c.purpose)).status, 200);
      assert.ok(c.done());
      assert.equal(square.charges, c.charges);
      assert.equal(Object.values(square.payments).filter((p) => p.tag).length, 1);
    });
  }
}

test('booking page: a decline is still called a decline, and a second card works', async () => {
  seedBalanceDue();
  square.mode = 'declined';
  const res = await pay('balance');
  assert.equal(res.status, 400);
  assert.doesNotMatch(res.error!, /don't pay again/);
  square.mode = 'ok';
  assert.equal((await pay('balance')).status, 200);
  assert.deepEqual([booking().balance_status, square.charges], ['charged', 1]);
});

test('a lost balance payment on the page is not charged again by the daily job', async () => {
  seedBalanceDue();
  square.mode = 'lost';
  square.lookups = 1;
  await pay('balance');
  square.mode = 'ok';
  await runDailyPayments();
  assert.deepEqual([booking().balance_status, square.charges], ['charged', 1]);
});

test('booking page: paying from two tabs at once charges once', async () => {
  seedBalanceDue();
  await Promise.all([pay('balance'), pay('balance')]);
  assert.deepEqual([booking().balance_status, square.charges], ['charged', 1]);
});

test('a declined card gets a clear answer for a new request and for a deposit', async () => {
  square.mode = 'declined';
  const checkIn = addDays(todayAtProperty(), 60);
  const res = await payRoute(new Request('https://site.test/api/payments', {
    method: 'POST',
    body: JSON.stringify({ sourceId: 'token', checkIn, checkOut: addDays(checkIn, 3), guests: 2, pets: 0 }),
  }));
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /check your card/);
  seed({ status: 'requested', payment_status: 'pending', square_payment_id: null });
  assert.equal((await pay('deposit')).status, 400);
});
