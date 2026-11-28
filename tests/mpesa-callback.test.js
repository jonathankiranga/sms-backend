'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractStkCallback,
  classifyStkResult,
  shouldProcessCallback,
  validateSuccessfulCallback
} = require('../lib/mpesa-callback');

function callback(resultCode, metadata = []) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: 'merchant-1',
        CheckoutRequestID: 'ws_CO_TEST_001',
        ResultCode: resultCode,
        ResultDesc: 'Daraja callback test',
        CallbackMetadata: { Item: metadata }
      }
    }
  };
}

const successMetadata = [
  { Name: 'Amount', Value: 600 },
  { Name: 'MpesaReceiptNumber', Value: 'QAB123XYZ' },
  { Name: 'PhoneNumber', Value: 254712345678 }
];

test('successful callback extracts checkout, receipt, amount and payer', () => {
  const parsed = extractStkCallback(callback(0, successMetadata));
  validateSuccessfulCallback(parsed);
  assert.equal(parsed.checkoutRequestId, 'ws_CO_TEST_001');
  assert.equal(parsed.receipt, 'QAB123XYZ');
  assert.equal(parsed.amount, 600);
  assert.equal(parsed.phone, '254712345678');
  assert.equal(classifyStkResult(parsed.resultCode), 'success');
});

test('failed, cancelled and timed-out callbacks are classified as non-success', () => {
  assert.equal(classifyStkResult(1), 'failed');
  assert.equal(classifyStkResult(1032), 'cancelled');
  assert.equal(classifyStkResult(1037), 'timeout');
  assert.equal(classifyStkResult(2029), 'timeout');
});

test('duplicate completed or failed callbacks are terminal and cannot be applied again', () => {
  assert.equal(shouldProcessCallback('completed'), false);
  assert.equal(shouldProcessCallback('failed'), false);
  assert.equal(shouldProcessCallback('received'), true);
});

test('delayed/unmatched callback remains retryable until a pending payment is correlated', () => {
  assert.equal(shouldProcessCallback('unmatched'), true);
  assert.equal(shouldProcessCallback('received'), true);
});

test('successful callback without a receipt or valid amount is rejected', () => {
  const noReceipt = extractStkCallback(callback(0, [{ Name: 'Amount', Value: 600 }]));
  assert.throws(() => validateSuccessfulCallback(noReceipt), /MpesaReceiptNumber/);

  const noAmount = extractStkCallback(callback(0, [{ Name: 'MpesaReceiptNumber', Value: 'QAB123XYZ' }]));
  assert.throws(() => validateSuccessfulCallback(noAmount), /valid Amount/);
});
