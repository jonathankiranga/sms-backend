'use strict';

const crypto = require('crypto');

function validateIdempotencyKey(value) {
  const key = String(value || '').trim();
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(key)) {
    const error = new Error('A valid Idempotency-Key header is required (16-128 letters, numbers, dots, underscores, colons or hyphens).');
    error.statusCode = 400;
    throw error;
  }
  return key;
}

function createRequestFingerprint(amount, phone) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ amount: Number(amount), phone: String(phone) }))
    .digest('hex');
}

async function loadWithdrawalReplay(db, repId, idempotencyKey, requestFingerprint) {
  const [rows] = await db.execute(
    `SELECT i.request_hash, i.withdrawal_id, w.amount, w.status, w.mpesa_phone, w.mpesa_reference
     FROM sales_rep_withdrawal_idempotency i
     LEFT JOIN wallet_withdrawals w ON w.withdrawal_id = i.withdrawal_id
     WHERE i.rep_id = ? AND i.idempotency_key = ? LIMIT 1`,
    [repId, idempotencyKey]
  );
  if (!rows.length || !rows[0].withdrawal_id) {
    const error = new Error('This withdrawal request key is already being processed. Retry shortly with the same key.');
    error.statusCode = 409;
    throw error;
  }
  const prior = rows[0];
  if (prior.request_hash !== requestFingerprint) {
    const error = new Error('This Idempotency-Key was already used with a different amount or M-Pesa phone number.');
    error.statusCode = 409;
    throw error;
  }
  return {
    statusCode: ['processing', 'pending'].includes(prior.status) ? 202 : 200,
    body: {
      withdrawal_id: Number(prior.withdrawal_id),
      amount: Number(prior.amount),
      status: prior.status,
      mpesa_phone: prior.mpesa_phone,
      conversation_id: prior.mpesa_reference || null,
      idempotent_replay: true,
      message: 'This withdrawal request was already recorded. Returning its current status.'
    }
  };
}

module.exports = { validateIdempotencyKey, createRequestFingerprint, loadWithdrawalReplay };
