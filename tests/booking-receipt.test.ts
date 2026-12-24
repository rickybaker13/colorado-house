import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { db, failing, reset, telegram } from './fake-services';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { generatePrivateKey, detailsHash, verifyReceipt, type Entry, type SealedDetails } from '@/lib/receipt';
import { eraseReceiptDetails, receiptPublicKeys, recordEvents, payment } from '@/lib/booking-receipt';
import { createRentalServer } from '@/lib/agent/server';
import { addDays, todayAtProperty } from '@/lib/agent/dates';
import { confirmDeposit } from '@/lib/payments/settle';
import { cancelWithRefund } from '@/lib/payments/cancel';
import { POST as telegramWebhook } from '@/app/api/telegram/webhook/route';
import { POST as websiteRequest } from '@/app/api/bookings/route';
import { GET as publicKeys } from '@/app/api/well-known/receipt-keys/route';
import type { NextRequest } from 'next/server';

beforeEach(() => {
  reset();
  process.env.RECEIPT_SIGNING_KEY = generatePrivateKey();
});

const checkIn = addDays(todayAtProperty(), 60);
const checkOut = addDays(checkIn, 3);
const post = (url: string, body: unknown, headers = {}) =>
  new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });

const mcp = createMcpHandler(({ requestInfo }) => createRentalServer(requestInfo));
async function agentRequest() {
  const res = await mcp.fetch(
    post('https://site.test/api/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name: 'townhouse_request_booking',
        arguments: {
          check_in: checkIn, check_out: checkOut, guests: 8, guest_name: 'Ana Rivera', guest_email: 'ana@example.com', guest_phone: '555-0100',
          payment_method: 'venmo', agent_name: 'Trip\u0000Planner', message: 'Ana has a peanut allergy', traveler_approved: true,
        },
      },
    }),
  );
  return res.text();
}
const tap = (action: string) =>
  telegramWebhook(post('https://site.test/api/telegram/webhook', {
    callback_query: { id: '1', data: `${action}:${db.bookings[0].id}`, from: { id: 777, first_name: 'Matt' }, message: { message_id: 5, chat: { id: 42 } } },
  }) as NextRequest);

const entries = () => db.receipt_entries.toSorted((a, b) => Number(a.seq) - Number(b.seq)).map((r) => r.entry as Entry);
const types = () => entries().map((e) => e.type);
const valid = () => assert.equal(verifyReceipt(entries(), receiptPublicKeys()).ok, true);

test('an agent booking, from request to deposit', async () => {
  assert.match(await agentRequest(), /pending_owner_approval/);
  assert.equal(db.bookings[0].source, 'agent');
  await tap('approve');
  await tap('paid'); // refused: nobody has confirmed the traveler
  assert.equal(db.bookings[0].status, 'requested');
  await tap('vouchyes');
  await tap('paid');
  assert.equal(db.bookings[0].status, 'confirmed');
  assert.deepEqual(types(), ['offer', 'request', 'decision', 'traveler_approval', 'payment']);
  valid();

  const [offer, request, decided, vouched, paid] = entries();
  assert.equal((offer.body.price as Record<string, unknown>).total, 2150);
  assert.equal(request.proof, 'claimed'); // nobody has checked the agent
  assert.equal(request.actor, 'traveler_agent');
  assert.deepEqual([decided.body.result, decided.body.decided_by, decided.body.via], ['approved', 'Matt and Steph', 'telegram']);
  assert.deepEqual([vouched.actor, vouched.proof, vouched.body.event], ['house_owner', 'claimed', 'owner_confirmed_with_guest']);
  assert.equal(paid.proof, 'claimed'); // the site can't see Venmo
  assert.equal(paid.body.amount, 1075);
});

test('names and contact details never enter the signed part, and can be erased', async () => {
  await agentRequest();
  await tap('approve');
  const signed = JSON.stringify(entries());
  for (const secret of ['Ana', 'Rivera', 'example.com', '555-0100', 'peanut', '777']) assert.ok(!signed.includes(secret), secret);
  const row = db.receipt_entries.find((r) => r.type === 'request')!;
  assert.equal(detailsHash(row.private_details as SealedDetails), (row.entry as Entry).body.traveler_details_hash);

  assert.equal(await eraseReceiptDetails(String(db.bookings[0].id)), true);
  assert.ok(db.receipt_entries.every((r) => r.private_details === null));
  valid();
});

test('a denied request is recorded', async () => {
  await agentRequest();
  await tap('deny');
  assert.equal(entries().at(-1)!.body.result, 'denied');
  valid();
});

test('a website booking gets a receipt and the same reply as before', async () => {
  const res = await websiteRequest(post('https://site.test/api/bookings', {
    guest_name: 'Ana Rivera', guest_email: 'ana@example.com', check_in: checkIn, check_out: checkOut, num_guests: 2, payment_method: 'venmo',
  }));
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['success', 'bookingId', 'statusUrl', 'finalTotal', 'deposit', 'message']);
  assert.equal(entries()[1].actor, 'traveler');
  assert.equal(db.bookings[0].source, 'website');
  valid();
});

test('a wallet payment, then a cancellation', async () => {
  await agentRequest();
  await tap('approve');
  const id = String(db.bookings[0].id);
  assert.equal(await confirmDeposit(id, { via: 'USDC on Base (x402)', reference: '0xabc' }), 'confirmed');
  assert.equal(await confirmDeposit(id, { via: 'USDC on Base (x402)', reference: '0xabc' }), 'already_paid');
  assert.equal(entries().at(-1)!.proof, 'confirmed');
  await cancelWithRefund(db.bookings[0]);
  assert.deepEqual(types(), ['offer', 'request', 'decision', 'payment', 'cancellation', 'payment']);
  assert.equal(entries().at(-1)!.body.event, 'refund_due_by_hand');
  valid();
});

test('if receipts are broken, the booking still goes through and the owner hears about it', async () => {
  failing.receipts = true;
  failing.sourceColumn = true;
  assert.match(await agentRequest(), /pending_owner_approval/);
  await tap('approve');
  assert.equal(db.bookings[0].status, 'requested');
  assert.equal(telegram.filter((t) => t.startsWith('🧾')).length, 2); // one per failed step
});

test('without a key, or with a broken one, bookings work', async () => {
  delete process.env.RECEIPT_SIGNING_KEY;
  assert.match(await agentRequest(), /pending_owner_approval/);
  assert.equal(db.receipt_entries.length, 0);
  assert.equal(telegram.some((t) => t.startsWith('🧾')), false);
  assert.equal(publicKeys().status, 404);
  process.env.RECEIPT_SIGNING_KEY = 'nonsense';
  await tap('approve');
  assert.equal(db.bookings[0].status, 'requested');
});

test('steps that land at the same moment all get a place', async () => {
  const id = crypto.randomUUID();
  await Promise.all([1, 2, 3, 4].map((n) => recordEvents(id, [payment('deposit_paid', { amount: n, method: 'test', reference: `ref-${n}` })])));
  await recordEvents(id, [payment('deposit_paid', { amount: 1, method: 'test', reference: 'ref-1' })]); // reported twice
  assert.equal(entries().filter((e) => e.type === 'payment').length, 4);
  assert.equal(entries()[0].body.event, 'receipt_opened_late'); // no offer on file, and it says so
  valid();
});

test('the published key has no secret in it and checks a real receipt', async () => {
  await agentRequest();
  const { keys } = (await publicKeys().json()) as { keys: Record<string, string>[] };
  assert.ok(!('d' in keys[0]));
  assert.equal(verifyReceipt(entries(), keys as never).ok, true);
});
