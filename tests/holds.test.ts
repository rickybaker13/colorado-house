// An AI agent's request holds the dates for 24 hours, and no deposit is taken
// until the traveler approves. Website bookings must not change at all.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { NextRequest } from 'next/server';
import { db, reset, square, telegram, telegramEdits } from './fake-services';
import { softwarePasskey } from './software-passkey';
import { adminStatusRules } from '@/lib/admin-status';
import { checkStay, getBlockedNights } from '@/lib/agent/availability';
import { addDays, todayAtProperty } from '@/lib/agent/dates';
import { createRentalServer } from '@/lib/agent/server';
import { approvalLabel, approvalState, approvalTerms, canApprove, closeExpiredHolds, depositBlocked } from '@/lib/approval';
import { HOLD_HOURS, holdsDates } from '@/lib/holds';
import { bookingToken } from '@/lib/payments/link';
import { generatePrivateKey, type Entry } from '@/lib/receipt';
import { POST as approvalRoute } from '@/app/api/approval/route';
import { GET as icalFeed } from '@/app/api/calendar/ical/route';
import { GET as l402 } from '@/app/api/l402/deposit/[id]/route';
import { POST as lightningInvoice } from '@/app/api/lightning/invoice/route';
import { POST as payRoute } from '@/app/api/payments/route';
import { POST as telegramWebhook } from '@/app/api/telegram/webhook/route';
import { GET as x402 } from '@/app/api/x402/deposit/[id]/route';

const ORIGIN = 'https://site.test';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const IN = addDays(todayAtProperty(), 60);
const OUT = addDays(IN, 3);
const A = '55555555-5555-4555-8555-555555555555';
const B = '66666666-6666-4666-8666-666666666666';
const get = (id = A) => db.bookings.find((b) => b.id === id)! as Record<string, unknown> & { status: string };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** An agent request made `age` ms ago. */
function agentHold(id = A, age = 0, over: Record<string, unknown> = {}) {
  db.bookings.push({
    id, created_at: ago(age), source: 'agent', guest_name: 'Ana', guest_email: `${id}@example.com`, check_in: IN, check_out: OUT, num_guests: 2, num_pets: 0,
    final_total: 2000, damage_deposit: 500, payment_method: 'venmo', status: 'pending_approval', payment_status: 'pending', deposit_amount: 0,
    hold_expires_at: new Date(Date.now() - age + DAY).toISOString(), ...over,
  });
}
const tap = async (action: string, id = A) => {
  await telegramWebhook(new Request(`${ORIGIN}/api/telegram/webhook`, {
    method: 'POST',
    body: JSON.stringify({ callback_query: { id: '1', data: `${action}:${id}`, from: { id: 1 }, message: { message_id: 77, chat: { id: 42 } } } }),
  }) as NextRequest);
  return telegram.at(-1);
};
const travelerApproves = async (id = A) => {
  const phone = softwarePasskey(ORIGIN);
  const call = async (step: string, extra: object) => {
    const res = await approvalRoute(new Request(`${ORIGIN}/api/approval`, { method: 'POST', body: JSON.stringify({ bookingId: id, token: bookingToken(id), step, ...extra }) }));
    return { status: res.status, ...(await res.json()) };
  };
  const { termsHash } = approvalTerms(get(id));
  const s = await call('setup-options', { termsHash });
  if (s.status !== 200) return s.status as number;
  await call('setup', { challengeId: s.challengeId, response: phone.register(s.options.challenge) });
  const q = await call('approve-options', { termsHash });
  return (await call('approve', { challengeId: q.challengeId, response: phone.approve(q.options.challenge) })).status as number;
};
type Reply = { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
const agentAsks = (n = 0, over: object = {}) => {
  const server = createRentalServer() as unknown as { _registeredTools: Record<string, { handler: (a: unknown, c: unknown) => Promise<Reply> }> };
  const check_in = addDays(IN, 10 * n);
  return server._registeredTools.townhouse_request_booking.handler(
    { check_in, check_out: addDays(check_in, 3), guests: 2, pets: 0, guest_name: 'Ana', guest_email: `ana${n}@example.com`, payment_method: 'venmo', marketing_opt_in: false, agent_name: 'Test', traveler_approved: true, ...over }, {});
};
/** All the places that say whether the dates are taken. */
async function whoSaysTaken() {
  const feed = await (await icalFeed()).text();
  const again = await agentAsks(0, { guest_email: `${A}@example.com` });
  if (!again.isError) db.bookings.pop();
  return {
    calendar: (await getBlockedNights()).nights.has(IN),
    newBooking: (await checkStay(IN, OUT)).conflicts.length > 0,
    airbnbFeed: feed.includes(A),
    sameTraveler: Boolean(again.isError),
  };
}
const all = (v: boolean) => ({ calendar: v, newBooking: v, airbnbFeed: v, sameTraveler: v });
const receiptEvents = (id = A) => db.receipt_entries.filter((r) => r.booking_id === id).map((r) => (r.entry as Entry).body.event ?? (r.entry as Entry).body.result ?? r.type);

beforeEach(() => {
  reset();
  process.env.RECEIPT_SIGNING_KEY = generatePrivateKey();
  delete process.env.REQUIRE_TRAVELER_APPROVAL;
  process.env.PAY_LIGHTNING_NWC_URL = 'nostr+walletconnect://test';
  process.env.X402_PAY_TO = `0x${'1'.repeat(40)}`;
  process.env.X402_NETWORK = 'base-sepolia';
});

test('a hold blocks the dates at 23:59 and frees them at 24:00, everywhere', async () => {
  agentHold(A, DAY - MIN);
  assert.deepEqual(await whoSaysTaken(), all(true));
  get().hold_expires_at = ago(0);
  assert.deepEqual(await whoSaysTaken(), all(false));
  // The exact moment.
  const b = { status: 'pending_approval', hold_expires_at: '2027-01-02T00:00:00.000Z' };
  assert.equal(holdsDates(b, Date.parse('2027-01-01T23:59:59.999Z')), true);
  assert.equal(holdsDates(b, Date.parse('2027-01-02T00:00:00.000Z')), false);
});

test('website bookings, approved ones and confirmed ones never run out', async () => {
  const old = ago(30 * DAY);
  for (const over of [
    { source: 'website', hold_expires_at: null },
    { source: null, hold_expires_at: null },
    { traveler_approved_at: old, hold_expires_at: old }, // even if the time limit was left behind
    { traveler_vouched_at: old, hold_expires_at: old },
    { status: 'confirmed', hold_expires_at: old },
  ]) {
    reset();
    agentHold(A, 30 * DAY, over);
    assert.equal((await getBlockedNights()).nights.has(IN), true, JSON.stringify(over));
    assert.deepEqual(await closeExpiredHolds(), []);
  }
});

test('approving in time keeps the dates; approving late is refused', async () => {
  agentHold(A, DAY - MIN);
  assert.equal(await travelerApproves(), 200);
  assert.equal(get().hold_expires_at, null);
  agentHold(B, DAY + MIN, { check_in: addDays(IN, 20), check_out: addDays(OUT, 20) });
  assert.equal(canApprove(get(B)), false);
  assert.equal(await travelerApproves(B), 409);
});

test('if the owner approves first, the 24 hours start again', async () => {
  agentHold(A, DAY - MIN);
  await tap('approve');
  const left = Date.parse(String(get().hold_expires_at)) - Date.now();
  assert.ok(left > DAY - MIN && left <= DAY, `${left}`);
  assert.equal(get().status, 'requested');
  assert.match(telegramEdits.at(-1)!.text, /waiting for the traveler/);
  assert.equal(await travelerApproves(), 200);
  assert.equal(get().hold_expires_at, null);
  assert.match(telegram.at(-1)!, /can pay the deposit now/);
});

test('if the traveler approves first, the owner approving adds no time limit', async () => {
  agentHold();
  await travelerApproves();
  await tap('approve');
  assert.deepEqual([get().status, get().hold_expires_at], ['requested', null]);
  assert.match(telegramEdits.at(-1)!.text, /awaiting deposit of \$1000/);
});

test('no deposit path takes money before the traveler approves, and all open up after', async () => {
  const token = bookingToken(A);
  const paths: Record<string, () => Promise<Response>> = {
    card: () => payRoute(new Request(`${ORIGIN}/api/payments`, { method: 'POST', body: JSON.stringify({ sourceId: 'card', bookingId: A, token }) })),
    lightning: () => lightningInvoice(new Request(`${ORIGIN}/api/lightning/invoice`, { method: 'POST', body: JSON.stringify({ bookingId: A, token }) })),
    l402: () => l402(new Request(`${ORIGIN}/api/l402/deposit/${A}?t=${token}`), { params: Promise.resolve({ id: A }) }),
    x402: () => x402(new Request(`${ORIGIN}/api/x402/deposit/${A}?t=${token}`, { headers: { 'payment-signature': 'x' } }), { params: Promise.resolve({ id: A }) }),
  };
  for (const [name, pay] of Object.entries(paths)) {
    reset();
    agentHold(A, 0, { status: 'requested' });
    const res = await pay();
    assert.equal(res.status, 409, name);
    assert.match(await res.text(), /has not approved this stay yet/, name);
    assert.equal(square.charges, 0);
    assert.equal(Object.keys(square.payments).length, 0);
    // The same request gets past this check once the traveler has approved.
    await travelerApproves();
    assert.doesNotMatch(await (await pay()).text(), /has not approved/, name);
  }
  reset();
  agentHold(A, 0, { status: 'requested' });
  await travelerApproves();
  assert.equal((await paths.card()).status, 200);
  assert.deepEqual([square.charges, get().status], [1, 'confirmed']);
});

test('"Deposit received" needs the traveler, or the owner’s word on the receipt', async () => {
  agentHold();
  await tap('approve');
  await tap('paid');
  assert.deepEqual([get().status, get().payment_status], ['requested', 'pending']);
  assert.match(telegramEdits.at(-1)!.text, /NOT CONFIRMED/);
  // One tap only asks. Going back changes nothing.
  await tap('vouch');
  assert.match(telegramEdits.at(-1)!.text, /ARE YOU SURE/);
  assert.equal(approvalState(get()), 'waiting');
  await tap('vouchno');
  assert.match(telegramEdits.at(-1)!.text, /waiting for the traveler/);
  assert.equal(approvalState(get()), 'waiting');
  await tap('vouchyes');
  await tap('vouchyes'); // a double tap adds nothing
  assert.deepEqual([approvalState(get()), get().hold_expires_at], ['vouched', null]);
  await tap('paid');
  assert.equal(get().status, 'confirmed');
  assert.deepEqual(receiptEvents().slice(1), ['approved', 'owner_confirmed_with_guest', 'deposit_paid']);
  assert.match(approvalLabel(get()), /You confirmed this with the guest/);
});

test('the owner cannot vouch for a request they have not approved, or one that ran out', async () => {
  agentHold();
  for (const t of ['vouch', 'vouchyes', 'vouchno']) await tap(t);
  assert.equal(approvalState(get()), 'waiting');
  Object.assign(get(), { status: 'requested', hold_expires_at: ago(MIN) });
  for (const t of ['vouch', 'vouchyes', 'vouchno']) await tap(t);
  assert.equal(approvalState(get()), 'waiting');
  await tap('paid');
  assert.match(telegramEdits.at(-1)!.text, /hold on the dates has ended/);
  assert.equal(get().status, 'requested');
});

test('the daily job closes ended holds once, and says so', async () => {
  agentHold(A, DAY + MIN);
  agentHold(B, 0, { check_in: addDays(IN, 20), check_out: addDays(OUT, 20) });
  assert.equal((await closeExpiredHolds()).length, 1);
  assert.deepEqual([get().status, get(B).status], ['expired', 'pending_approval']);
  assert.equal(telegram.filter((t) => t.includes('REQUEST EXPIRED')).length, 1);
  assert.equal(receiptEvents().at(-1), 'request_expired');
  assert.deepEqual(await closeExpiredHolds(), []);
});

test('an ended request can be brought back while the dates are open, and not after', async () => {
  for (const status of ['pending_approval', 'requested', 'expired']) {
    reset();
    agentHold(A, 2 * DAY, { status });
    await tap('approve');
    assert.equal(get().status, 'requested', status);
    assert.ok(holdsDates(get()), status);
    assert.ok(Date.parse(String(get().hold_expires_at)) > Date.now() + DAY - MIN, status);
  }
  for (const other of ['pending_approval', 'requested', 'confirmed']) {
    reset();
    agentHold(A, 2 * DAY, { status: 'expired' });
    agentHold(B, 0, { status: other, source: 'website', hold_expires_at: null });
    await tap('approve');
    assert.equal(get().status, 'expired', other);
    assert.ok(telegram.some((t) => t.includes('NOT APPROVED')), other);
  }
});

test('at most three unconfirmed requests hold dates, even when sent all at once', async () => {
  const results = await Promise.all([0, 1, 2, 3, 4].map((n) => agentAsks(n)));
  assert.equal(results.filter((r) => !r.isError).length, 3);
  assert.equal(db.bookings.length, 3);
  assert.match(results.find((r) => r.isError)!.content[0].text, /waiting for travelers/);
  assert.equal(telegram.filter((t) => t.includes('Traveler not confirmed')).length, 3);

  // Approving one, or one running out, makes room.
  await travelerApproves(String(db.bookings[0].id));
  assert.ok(!(await agentAsks(6)).isError);
  assert.ok((await agentAsks(7)).isError);
  db.bookings[1].hold_expires_at = ago(MIN);
  assert.ok(!(await agentAsks(7)).isError);
});

test('the agent is told the deadline', async () => {
  const r = await agentAsks();
  const s = r.structuredContent as { traveler_approval: { required: boolean; deadline: string }; what_happens_next: string };
  assert.equal(s.traveler_approval.required, true);
  assert.ok(Math.abs(Date.parse(s.traveler_approval.deadline) - Date.now() - HOLD_HOURS * 60 * MIN) < MIN);
  assert.match(s.what_happens_next, /Mountain time/);
  assert.equal(db.bookings[0].source, 'agent');
  assert.match(telegram[0], /Dates held until/);
});

test('admin: confirming needs the owner’s word, and ended requests are checked first', async () => {
  agentHold();
  const asked = await adminStatusRules(get(), 'confirmed', false);
  assert.ok('refuse' in asked && asked.refuse.needsVouch);
  const ok = await adminStatusRules(get(), 'confirmed', true);
  assert.ok('fields' in ok && ok.fields.traveler_vouched_at && ok.fields.hold_expires_at === null && ok.events.length === 1);

  Object.assign(get(), { status: 'expired', hold_expires_at: ago(DAY) });
  const back = await adminStatusRules(get(), 'pending_approval', false);
  assert.ok('fields' in back && Date.parse(String(back.fields.hold_expires_at)) > Date.now());
  agentHold(B);
  const taken = await adminStatusRules(get(), 'pending_approval', false);
  assert.ok('refuse' in taken && /no longer open/.test(taken.refuse.error));

  for (const status of ['confirmed', 'pending_approval', 'denied']) {
    assert.deepEqual(await adminStatusRules({ ...get(B), source: 'website', hold_expires_at: null }, status, false), { fields: {}, events: [] });
  }
});

test('switched off: no time limit and no block, as before', async () => {
  process.env.REQUIRE_TRAVELER_APPROVAL = 'off';
  assert.ok(!(await agentAsks()).isError);
  assert.equal(db.bookings[0].hold_expires_at, undefined);
  assert.equal(depositBlocked({ ...db.bookings[0], source: 'agent' }), false);
  reset();
  agentHold(A, 5 * DAY);
  assert.equal((await getBlockedNights()).nights.has(IN), true);
  assert.deepEqual(await closeExpiredHolds(), []);
  await tap('approve');
  await tap('paid');
  assert.equal(get().status, 'confirmed');
});

test('a website booking goes from request to payment exactly as before', async () => {
  agentHold(A, 40 * DAY, { source: 'website', hold_expires_at: null });
  assert.equal(approvalLabel(get()), '');
  await tap('approve');
  assert.deepEqual([get().status, get().hold_expires_at], ['requested', null]);
  assert.match(telegramEdits.at(-1)!.text, /✅ APPROVED, awaiting deposit of \$1000/);
  await tap('paid');
  assert.equal(get().status, 'confirmed');
  assert.deepEqual(receiptEvents().slice(1), ['approved', 'deposit_paid']);
});

