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

module.exports = { validateIdempotencyKey, createRequestFingerprint };
