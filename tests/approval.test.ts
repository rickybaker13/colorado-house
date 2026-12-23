import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { NextRequest } from 'next/server';
import { db, failing, reset, telegram, telegramEdits } from './fake-services';
import { softwarePasskey } from './software-passkey';
import { detailsHash, generatePrivateKey, verifyReceipt, type Entry, type SealedDetails } from '@/lib/receipt';
import { addDays, todayAtProperty } from '@/lib/agent/dates';
import { createRentalServer } from '@/lib/agent/server';
import { approvalLabel, approvalState, approvalTerms, challengeFor, clearOldChallenges, forgetApproval } from '@/lib/approval';
import { eraseReceiptDetails, receiptPublicKeys } from '@/lib/booking-receipt';
import { bookingToken } from '@/lib/payments/link';
import { POST as approvalRoute } from '@/app/api/approval/route';
import { POST as telegramWebhook } from '@/app/api/telegram/webhook/route';

const ORIGIN = 'https://site.test';
const A = '33333333-3333-4333-8333-333333333333';
const B = '44444444-4444-4444-8444-444444444444';
const get = (id = A) => db.bookings.find((b) => b.id === id)!;

function seed(id = A, over: Record<string, unknown> = {}) {
  const check_in = addDays(todayAtProperty(), 60);
  db.bookings.push({
    id, created_at: new Date().toISOString(), source: 'agent', guest_name: 'Ana <Rivera>', guest_email: 'ana@example.com', guest_message: '[Requested via AI agent: Test]',
    check_in, check_out: addDays(check_in, 3), num_guests: 2, num_pets: 0, final_total: 2000, damage_deposit: 500,
    payment_method: 'venmo', status: 'pending_approval', payment_status: 'pending', telegram_message_id: 77, ...over,
  });
}
type Answer = { status: number; error?: string; challengeId: string; options: { challenge: string; allowCredentials?: { id: string }[]; userVerification?: string; authenticatorSelection?: { userVerification: string } }; passkeyId: string; device: string };
const call = async (step: string, extra: Record<string, unknown> = {}, id = A): Promise<Answer> => {
  const res = await approvalRoute(new Request(`${ORIGIN}/api/approval`, { method: 'POST', body: JSON.stringify({ bookingId: id, token: bookingToken(id), step, ...extra }) }));
  return { status: res.status, ...(await res.json()) };
};
const hash = (id = A) => approvalTerms(get(id)).termsHash;
const newPhone = async (id = A) => {
  const phone = softwarePasskey(ORIGIN);
  const { challengeId, options } = await call('setup-options', { termsHash: hash(id) }, id);
  assert.equal(options.authenticatorSelection!.userVerification, 'required');
  assert.equal((await call('setup', { challengeId, response: phone.register(options.challenge) }, id)).status, 200);
  return phone;
};
const ask = (id = A) => call('approve-options', { termsHash: hash(id) }, id);
const approve = async (phone: ReturnType<typeof softwarePasskey>, id = A) => {
  const { challengeId, options } = await ask(id);
  return call('approve', { challengeId, response: phone.approve(options.challenge) }, id);
};
const waiting = (id = A) => assert.equal(approvalState(get(id)), 'waiting');

beforeEach(() => {
  reset();
  process.env.RECEIPT_SIGNING_KEY = generatePrivateKey();
});

test('approval: set up, approve, receipt and Telegram', async () => {
  seed();
  assert.equal(approvalLabel(get()), '⚠️ Traveler not confirmed yet');
  const phone = await newPhone();
  waiting(); // setting up a passkey approves nothing
  const res = await approve(phone);
  assert.deepEqual([res.status, res.device, approvalState(get())], [200, 'new', 'approved']);
  assert.match(approvalLabel(get()), /new device/);

  const edit = telegramEdits.at(-1)!;
  assert.deepEqual([edit.id, edit.buttons], [77, true]);
  assert.match(edit.text, /✅ Traveler approved.*new device/);
  assert.match(edit.text, /Ana &lt;Rivera&gt;/);
  assert.match(telegram.at(-1)!, /still waiting for your Approve/);

  const entries = db.receipt_entries.map((r) => r.entry as Entry);
  assert.equal(verifyReceipt(entries, receiptPublicKeys()).ok, true);
  const last = entries.at(-1)!;
  assert.deepEqual([last.type, last.actor, last.proof, last.body.device, last.body.terms_hash], ['traveler_approval', 'traveler', 'confirmed', 'new', hash()]);
  assert.doesNotMatch(JSON.stringify(entries), new RegExp(phone.id));

  // Anyone holding the private half can check the phone's signature again later.
  const sealed = db.receipt_entries.at(-1)!.private_details as SealedDetails;
  assert.equal(detailsHash(sealed), last.body.signature_details_hash);
  const client = JSON.parse(Buffer.from(sealed.details.client_data!, 'base64url').toString());
  assert.equal(client.challenge, challengeFor(A, hash(), last.body.nonce as string).toString('base64url'));

  await eraseReceiptDetails(A);
  assert.equal(verifyReceipt(db.receipt_entries.map((r) => r.entry as Entry), receiptPublicKeys()).ok, true);
});

test('without a phone unlock, setup and approval are refused', async () => {
  seed();
  const locked = softwarePasskey(ORIGIN);
  const s = await call('setup-options', { termsHash: hash() });
  assert.equal((await call('setup', { challengeId: s.challengeId, response: locked.register(s.options.challenge, false) })).status, 400);
  const phone = await newPhone();
  const { challengeId, options } = await ask();
  assert.equal(options.userVerification, 'required');
  assert.equal((await call('approve', { challengeId, response: phone.approve(options.challenge, { unlocked: false }) })).status, 400);
  waiting();
});

test('a challenge works once, for five minutes, and only for its own booking', async () => {
  seed();
  seed(B);
  const phone = await newPhone();
  const { challengeId, options } = await ask();
  const response = phone.approve(options.challenge);
  assert.equal((await call('approve', { challengeId, response }, B)).status, 409);
  waiting(B);

  // A signature for booking A, sent with booking B's own challenge.
  const other = await ask(B);
  assert.equal((await call('approve', { challengeId: other.challengeId, response }, B)).status, 400);
  waiting(B);

  const late = await ask();
  db.approval_challenges.find((c) => c.id === late.challengeId)!.expires_at = new Date(Date.now() - 1000).toISOString();
  assert.equal((await call('approve', { challengeId: late.challengeId, response: phone.approve(late.options.challenge) })).status, 409);
  waiting();

  // Both at once: only one gets through.
  const both = await Promise.all([call('approve', { challengeId, response }), call('approve', { challengeId, response })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
});

test('a changed price refuses the old terms, and undoes an earlier approval', async () => {
  seed();
  const phone = await newPhone();
  const shown = hash();
  const { challengeId, options } = await ask();
  get().final_total = 2500;
  assert.equal((await call('approve', { challengeId, response: phone.approve(options.challenge) })).status, 409);
  assert.equal((await call('approve-options', { termsHash: shown })).status, 409);
  assert.equal((await approve(phone)).status, 200);
  assert.equal(approvalState(get()), 'approved');
  get().check_out = addDays(String(get().check_out), 1);
  waiting();
  // Paying another way doesn't change the deal.
  get().check_out = addDays(String(get().check_out), -1);
  get().payment_method = 'credit_card';
  assert.equal(approvalState(get()), 'approved');
});

test('another website, an unknown passkey or another phone is refused', async () => {
  seed();
  const phone = await newPhone();
  let q = await ask();
  assert.equal((await call('approve', { challengeId: q.challengeId, response: phone.approve(q.options.challenge, { from: 'https://evil.test' }) })).status, 400);
  const stranger = softwarePasskey(ORIGIN);
  q = await ask();
  assert.equal((await call('approve', { challengeId: q.challengeId, response: stranger.approve(q.options.challenge) })).status, 400);
  q = await ask();
  assert.equal((await call('approve', { challengeId: q.challengeId, response: { ...stranger.approve(q.options.challenge), id: phone.id, rawId: phone.id } })).status, 400);
  q = await ask();
  assert.equal((await call('approve', { challengeId: q.challengeId })).status, 400);
  waiting();
});

test('the wrong link, a website booking, or a closed one cannot be approved', async () => {
  seed();
  const bad = await approvalRoute(new Request(`${ORIGIN}/api/approval`, { method: 'POST', body: JSON.stringify({ bookingId: A, token: 'nope', step: 'approve-options' }) }));
  assert.equal(bad.status, 403);
  get().status = 'denied';
  assert.equal((await ask()).status, 409);
  Object.assign(get(), { status: 'pending_approval', source: 'website' });
  assert.equal((await ask()).status, 409);
  assert.equal(approvalLabel(get()), '');
});

test('a device only counts as seen after an earlier booking was confirmed', async () => {
  seed();
  seed(B);
  const phone = await newPhone();
  assert.equal((await approve(phone)).device, 'new');
  assert.equal((await approve(phone, B)).device, 'new'); // A isn't confirmed
  get(A).status = 'confirmed';
  get(B).traveler_approved_at = null;
  assert.equal((await approve(phone, B)).device, 'seen');
});

test('if the owner already tapped Approve, that message is left alone', async () => {
  seed();
  const phone = await newPhone();
  await telegramWebhook(new Request(`${ORIGIN}/api/telegram/webhook`, {
    method: 'POST',
    body: JSON.stringify({ callback_query: { id: '1', data: `approve:${A}`, from: { id: 1 }, message: { message_id: 77, chat: { id: 42 } } } }),
  }) as NextRequest);
  assert.match(telegramEdits.at(-1)!.text, /Traveler not confirmed yet/);
  const edits = telegramEdits.length;
  await approve(phone);
  assert.equal(telegramEdits.length, edits);
  assert.match(telegram.at(-1)!, /✅ Traveler approved/);
});

test('Telegram or the receipt being down does not lose an approval', async () => {
  seed();
  const phone = await newPhone();
  failing.telegram = failing.receipts = true;
  assert.equal((await approve(phone)).status, 200);
  assert.equal(approvalState(get()), 'approved');
});

test('someone hammering the button is stopped', async () => {
  seed();
  let last = 0;
  for (let i = 0; i < 21; i++) last = (await ask()).status;
  assert.equal(last, 429);
});

test('deleting a booking clears its passkey, unless another booking uses it', async () => {
  seed();
  seed(B);
  const phone = await newPhone();
  await approve(phone);
  await approve(phone, B);
  await forgetApproval(get(B));
  assert.equal(db.traveler_passkeys.length, 1);
  db.bookings = db.bookings.filter((b) => b.id !== B);
  await forgetApproval(get(A));
  assert.equal(db.traveler_passkeys.length, 0);
  db.approval_challenges.push({ created_at: '2020-01-01T00:00:00.000Z' }, { created_at: new Date().toISOString() });
  await clearOldChallenges();
  assert.equal(db.approval_challenges.length, 1);
});

test('an agent request starts as not confirmed, and the agent is told what to do', async () => {
  const server = createRentalServer() as unknown as { _registeredTools: Record<string, { handler: (a: unknown, c: unknown) => Promise<{ isError?: boolean; structuredContent: Record<string, { status: string; what_to_do: string }>; content: { text: string }[] }> }> };
  const check_in = addDays(todayAtProperty(), 60);
  const res = await server._registeredTools.townhouse_request_booking.handler(
    { check_in, check_out: addDays(check_in, 4), guests: 2, pets: 0, guest_name: 'Ana', guest_email: 'ana@example.com', payment_method: 'venmo', marketing_opt_in: false, agent_name: 'Test', traveler_approved: true }, {});
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(res.structuredContent.traveler_approval.status, 'waiting');
  assert.match(telegram[0], /⚠️ Traveler not confirmed yet/);
  assert.equal(db.bookings[0].telegram_message_id, 1001);
  assert.equal(approvalState(db.bookings[0]), 'waiting');
});

