'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractStkCallback,
  classifyStkResult,
  shouldProcessCallback,
  validateSuccessfulCallback
} = require('../lib/mpesa-callback');
const paymentsRouter = require('../routes/payments');
const subscriptions = require('../lib/subscriptions');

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

function fakeDb({ event = null, pendingRows = [], bulkRows = [] } = {}) {
  const state = { event, pendingRows, bulkRows, applied: 0, committed: false };
  const connection = {
    async beginTransaction() {},
    async commit() { state.committed = true; },
    async rollback() { state.committed = false; },
    release() {},
    async execute(sql, params = []) {
      if (sql.includes('INSERT IGNORE INTO mpesa_stk_callbacks')) {
        if (!state.event) {
          state.event = {
            checkout_request_id: params[0],
            result_code: params[2],
            result_desc: params[3],
            amount: params[4],
            mpesa_receipt_number: params[5],
            payer_phone: params[6],
            processing_status: 'received'
          };
        }
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT * FROM mpesa_stk_callbacks')) return [[state.event].filter(Boolean)];
      if (sql.includes('SELECT checkout_request_id FROM mpesa_stk_callbacks')) return [[]];
      if (sql.includes('SELECT txn_id, parent_phone, parent_account_id, amount, school_id, term, academic_year FROM payment_ledger')) return [state.pendingRows];
      if (sql.includes('SELECT payment_id, school_id, term, year, amount, transaction_reference FROM premium_bulk_payments')) return [state.bulkRows];
      if (sql.includes("UPDATE payment_ledger SET notes = ?")) {
        state.pendingRows.forEach(row => { row.notes = params[0]; });
        return [{ affectedRows: state.pendingRows.length }];
      }
      if (sql.includes("UPDATE mpesa_stk_callbacks SET processing_status = 'failed'")) {
        state.event.processing_status = 'failed';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("UPDATE mpesa_stk_callbacks SET processing_status = 'unmatched'")) {
        state.event.processing_status = 'unmatched';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("UPDATE payment_ledger SET notes = 'STK_COMPLETED'")) {
        state.pendingRows.forEach(row => { row.notes = 'STK_COMPLETED'; });
        return [{ affectedRows: state.pendingRows.length }];
      }
      if (sql.includes("UPDATE mpesa_stk_callbacks SET processing_status = 'completed'")) {
        state.event.processing_status = 'completed';
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
  };
  return { state, db: { getConnection: async () => connection } };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('successful callback is correlated, amount-checked and applied once', async () => {
  const fake = fakeDb({ pendingRows: [{
    txn_id: 1, parent_phone: '254712345678', amount: 600, school_id: 'SCH000001', notes: 'STK_PENDING'
  }] });
  const original = subscriptions.applyParentPayment;
  subscriptions.applyParentPayment = async () => { fake.state.applied += 1; };
  try {
    const res = response();
    await paymentsRouter.handleStkCallback({ body: callback(0, successMetadata), db: fake.db }, res, 'SCH000001');
    assert.equal(res.statusCode, 200);
    assert.equal(fake.state.event.processing_status, 'completed');
    assert.equal(fake.state.applied, 1);
    assert.equal(fake.state.pendingRows[0].notes, 'STK_COMPLETED');
  } finally {
    subscriptions.applyParentPayment = original;
  }
});

test('failed and cancelled callback marks the pending payment failed without activating it', async () => {
  const fake = fakeDb({ pendingRows: [{
    txn_id: 2, parent_phone: '254712345678', amount: 600, school_id: 'SCH000001', notes: 'STK_PENDING'
  }] });
  const res = response();
  await paymentsRouter.handleStkCallback({ body: callback(1032), db: fake.db }, res, 'SCH000001');
  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.event.processing_status, 'failed');
  assert.equal(fake.state.pendingRows[0].notes, 'STK_CANCELLED');
  assert.equal(fake.state.applied, 0);
});

test('duplicate completed callback is acknowledged without applying the payment again', async () => {
  const fake = fakeDb({
    event: { checkout_request_id: 'ws_CO_TEST_001', processing_status: 'completed' },
    pendingRows: [{ txn_id: 3, parent_phone: '254712345678', amount: 600, school_id: 'SCH000001' }]
  });
  const original = subscriptions.applyParentPayment;
  subscriptions.applyParentPayment = async () => { fake.state.applied += 1; };
  try {
    const res = response();
    await paymentsRouter.handleStkCallback({ body: callback(0, successMetadata), db: fake.db }, res, 'SCH000001');
    assert.equal(res.statusCode, 200);
    assert.equal(fake.state.applied, 0);
  } finally {
    subscriptions.applyParentPayment = original;
  }
});

test('delayed callback is retryable when correlation is not yet stored, then completes on retry', async () => {
  const fake = fakeDb({ bulkRows: [{
    payment_id: 7, school_id: 'SCH000001', term: 'Term 1', year: 2026,
    amount: 600, transaction_reference: 'BAZPAY-7'
  }] });
  const original = subscriptions.applyParentPayment;
  subscriptions.applyParentPayment = async () => { fake.state.applied += 1; };
  try {
    const first = response();
    await paymentsRouter.handleStkCallback({ body: callback(0, successMetadata), db: fake.db }, first, 'SCH000001');
    assert.equal(first.statusCode, 500);
    assert.equal(fake.state.event.processing_status, 'unmatched');

    fake.state.pendingRows.push({
      txn_id: 4, parent_phone: '254712345678', amount: 600, school_id: 'SCH000001', notes: 'STK_PENDING'
    });
    const retry = response();
    await paymentsRouter.handleStkCallback({ body: callback(0, successMetadata), db: fake.db }, retry, 'SCH000001');
    assert.equal(retry.statusCode, 200);
    assert.equal(fake.state.event.processing_status, 'completed');
    assert.equal(fake.state.applied, 1);
  } finally {
    subscriptions.applyParentPayment = original;
  }
});

test('callback parser validates successful callback metadata and classifies Daraja outcomes', () => {
  const parsed = extractStkCallback(callback(0, successMetadata));
  validateSuccessfulCallback(parsed);
  assert.equal(parsed.checkoutRequestId, 'ws_CO_TEST_001');
  assert.equal(parsed.receipt, 'QAB123XYZ');
  assert.equal(parsed.amount, 600);
  assert.equal(classifyStkResult(0), 'success');
  assert.equal(classifyStkResult(1), 'failed');
  assert.equal(classifyStkResult(1032), 'cancelled');
  assert.equal(classifyStkResult(1037), 'timeout');
  assert.equal(classifyStkResult(2029), 'timeout');
  assert.equal(shouldProcessCallback('completed'), false);
  assert.equal(shouldProcessCallback('unmatched'), true);
});

test('successful callback without a receipt or valid amount is rejected', () => {
  const noReceipt = extractStkCallback(callback(0, [{ Name: 'Amount', Value: 600 }]));
  assert.throws(() => validateSuccessfulCallback(noReceipt), /MpesaReceiptNumber/);
  const noAmount = extractStkCallback(callback(0, [{ Name: 'MpesaReceiptNumber', Value: 'QAB123XYZ' }]));
  assert.throws(() => validateSuccessfulCallback(noAmount), /valid Amount/);
});
