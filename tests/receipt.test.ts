import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendEntry, canonicalize, detailsHash, generatePrivateKey, loadSigner, sealDetails, verifyReceipt, type Entry, type Json } from '@/lib/receipt';

const signer = loadSigner(generatePrivateKey());
const keys = [signer.publicJwk];
const ID = '11111111-1111-4111-8111-111111111111';

function sample(): Entry[] {
  const out: Entry[] = [];
  const add = (type: Entry['type'], body: Entry['body']) =>
    out.push(appendEntry(out.at(-1) ?? null, ID, { type, actor: 'house_system', proof: 'signed', body }, signer));
  add('offer', { total: 2488, stay: { check_in: '2027-03-04', nights: 3 } });
  add('request', { agent_name_given: 'Claude' });
  add('decision', { result: 'approved' });
  add('payment', { amount: 1244.5 });
  return out;
}

test('canonical JSON ignores key order and matches RFC 8785 basics', () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, 'é"\n'], c: undefined }), '{"a":[true,null,"é\\"\\n"],"b":1}');
  assert.equal(canonicalize({ '€': 1, '\r': 2, '1': 3, '😀': 4, 'ö': 5 }), '{"\\r":2,"1":3,"ö":5,"€":1,"😀":4}');
  assert.equal(canonicalize([333333333.33333329, 1e30, 4.5, 2e-3, 1e-27, -0]), '[333333333.3333333,1e+30,4.5,0.002,1e-27,0]');
  for (const bad of [NaN, Infinity, '\ud800', new Date(), BigInt(10)]) assert.throws(() => canonicalize(bad as unknown as Json));
});

test('an untouched receipt checks out, also after a trip through a file with other key order', () => {
  const r = sample();
  assert.deepEqual(verifyReceipt(r, keys), { ok: true, entries: 4, lastHash: r[3].hash });
  const shuffled = JSON.parse(JSON.stringify(r)).map((e: object) => Object.fromEntries(Object.entries(e).reverse()));
  assert.equal(verifyReceipt(shuffled, keys).ok, true);
});

test('changing any field of any entry is caught', () => {
  const base = sample();
  for (let i = 0; i < base.length; i++) {
    for (const field of Object.keys(base[i])) {
      const r = structuredClone(base) as unknown as Record<string, unknown>[];
      r[i][field] = field === 'body' ? { ...(r[i].body as object), extra: 1 } : field === 'seq' ? 9 : 'changed';
      assert.equal(verifyReceipt(r as unknown as Entry[], keys).ok, false, `entry ${i + 1}, ${field}`);
      delete r[i][field];
      assert.equal(verifyReceipt(r as unknown as Entry[], keys).ok, false, `entry ${i + 1}, no ${field}`);
    }
  }
  const added = structuredClone(base) as (Entry & { note?: string })[];
  added[1].note = 'slipped in';
  assert.equal(verifyReceipt(added, keys).ok, false);
});

test('removing, swapping, repeating or borrowing an entry is caught', () => {
  const r = sample();
  assert.equal(verifyReceipt(r.toSpliced(1, 1), keys).ok, false);
  assert.equal(verifyReceipt(r.slice(1), keys).ok, false);
  assert.equal(verifyReceipt([r[0], r[2], r[1], r[3]], keys).ok, false);
  assert.equal(verifyReceipt([...r, r[3]], keys).ok, false);
  assert.equal(verifyReceipt([], keys).ok, false);
  const other = appendEntry(null, 'another', { type: 'offer', actor: 'house_system', proof: 'signed', body: {} }, signer);
  assert.equal(verifyReceipt([other, ...r.slice(1)], keys).ok, false);
});

test('a cut-off end is still valid on its own, but the last hash gives it away', () => {
  const r = sample();
  const v = verifyReceipt(r.slice(0, 3), keys);
  assert.ok(v.ok && v.lastHash !== r[3].hash);
});

test('a receipt re-signed with someone else’s key is refused', () => {
  const thief = loadSigner(generatePrivateKey());
  const forged = [appendEntry(null, ID, { type: 'offer', actor: 'house_system', proof: 'signed', body: { total: 1 } }, thief)];
  assert.equal(verifyReceipt(forged, keys).ok, false);
  // Even if the thief's key is published under the house's key ID.
  assert.equal(verifyReceipt([{ ...forged[0], key_id: signer.keyId }], [{ ...thief.publicJwk, kid: signer.keyId }]).ok, false);
});

test('a bad key gives an error that does not repeat the key', () => {
  assert.throws(() => loadSigner('c2VjcmV0LXZhbHVl'), (e: Error) => !e.message.includes('c2VjcmV0'));
});

test('sealed details hash the same later, and never twice the same for one guest', () => {
  const d = { name: 'Ana Rivera', email: 'ana@example.com', phone: null };
  const a = sealDetails(d);
  assert.equal(detailsHash(JSON.parse(JSON.stringify(a.sealed))), a.hash);
  assert.notEqual(sealDetails(d).hash, a.hash);
});
