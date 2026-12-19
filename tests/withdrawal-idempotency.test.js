'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateIdempotencyKey,
  createRequestFingerprint,
  loadWithdrawalReplay
} = require('../lib/withdrawal-idempotency');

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

test('replayed withdrawal returns the original withdrawal state without creating another request', async () => {
  const db = {
    async execute(sql, params) {
      assert.match(sql, /sales_rep_withdrawal_idempotency/);
      assert.deepEqual(params, ['REP000001', '6f1f9e5a-8b8a-4c89-a2f5-9d3d6f4b7c10']);
      return [[{
        request_hash: 'fingerprint',
        withdrawal_id: 41,
        amount: '300.00',
        status: 'processing',
        mpesa_phone: '254712345678',
        mpesa_reference: 'AG123'
      }]];
    }
  };
  const replay = await loadWithdrawalReplay(db, 'REP000001', '6f1f9e5a-8b8a-4c89-a2f5-9d3d6f4b7c10', 'fingerprint');
  assert.equal(replay.statusCode, 202);
  assert.equal(replay.body.withdrawal_id, 41);
  assert.equal(replay.body.status, 'processing');
  assert.equal(replay.body.idempotent_replay, true);
});

test('idempotency key cannot be reused with a different withdrawal payload', async () => {
  const db = { async execute() { return [[{
    request_hash: 'original-fingerprint',
    withdrawal_id: 41,
    amount: '300.00',
    status: 'processing',
    mpesa_phone: '254712345678',
    mpesa_reference: null
  }]]; } };
  await assert.rejects(
    loadWithdrawalReplay(db, 7, '6f1f9e5a-8b8a-4c89-a2f5-9d3d6f4b7c10', 'different-fingerprint'),
    { statusCode: 409 }
  );
});

test('incomplete idempotency record cannot be treated as a successful replay', async () => {
  const db = { async execute() { return [[{ request_hash: 'fingerprint', withdrawal_id: null }]]; } };
  await assert.rejects(
    loadWithdrawalReplay(db, 7, '6f1f9e5a-8b8a-4c89-a2f5-9d3d6f4b7c10', 'fingerprint'),
    { statusCode: 409 }
  );
});
