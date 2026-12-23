// Keeps the practice run itself working, against the stand-in for Square.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { practice } from './practice-cases';
import { lookupDelay } from '@/lib/payments/square';

test('the practice run passes against the stand-in', async () => {
  lookupDelay.ms = 0;
  const results: string[] = [];
  await practice((name, error) => results.push(error ? `FAIL ${name}: ${error}` : 'ok'), 0);
  assert.deepEqual(results, Array(11).fill('ok'));
});
