'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateIdempotencyKey, createRequestFingerprint } = require('../lib/withdrawal-idempotency');

test('withdrawal idempotency key accepts a UUID-style client key', () => {
  const key = '6f1f9e5a-8b8a-4c89-a2f5-9d3d6f4b7c10';
  assert.equal(validateIdempotencyKey(key), key);
});

test('withdrawal idempotency key rejects missing, short and unsafe values', () => {
  for (const value of [undefined, '', 'short', 'invalid key with spaces', 'x'.repeat(129)]) {
    assert.throws(() => validateIdempotencyKey(value), { statusCode: 400 });
  }
});

test('withdrawal fingerprint is stable for the same normalized amount and phone', () => {
  assert.equal(createRequestFingerprint('300', '254712345678'), createRequestFingerprint(300, '254712345678'));
});

test('withdrawal fingerprint changes when amount or destination phone changes', () => {
  const original = createRequestFingerprint(300, '254712345678');
  assert.notEqual(original, createRequestFingerprint(301, '254712345678'));
  assert.notEqual(original, createRequestFingerprint(300, '254700000000'));
});
