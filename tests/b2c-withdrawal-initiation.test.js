'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const salesRepRouter = require('../routes/salesRep');
const mpesa = require('../services/mpesa');

const withdrawalRoute = salesRepRouter.stack.find(layer =>
  layer.route && layer.route.path === '/wallet/withdraw'
);
if (!withdrawalRoute || withdrawalRoute.route.stack.length < 2) {
  throw new Error('Could not locate sales-rep withdrawal route handler');
}
const withdrawalHandler = withdrawalRoute.route.stack[withdrawalRoute.route.stack.length - 1].handle;

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function fakeDb({ balance = 900, recentCompleted = false, activeLock = null } = {}) {
  const state = {
    balance,
    recentCompleted,
    lockWithdrawalId: activeLock,
    withdrawal: null,
    withdrawals: [],
    idempotency: null,
    b2cRequest: null,
    ledger: [],
    commits: 0,
    rollbacks: 0
  };
  let transactionSnapshot = null;

  const connection = {
    async beginTransaction() {
      transactionSnapshot = clone(state);
    },
    async commit() {
      state.commits += 1;
      transactionSnapshot = null;
    },
    async rollback() {
      const rollbackCount = state.rollbacks + 1;
      if (transactionSnapshot) {
        Object.assign(state, transactionSnapshot);
        transactionSnapshot = null;
      }
      state.rollbacks = rollbackCount;
    },
    release() {},
    async execute(sql, params = []) {
      if (sql.startsWith('CREATE TABLE')) return [{ affectedRows: 0 }];
      if (sql.includes('INSERT IGNORE INTO sales_rep_withdrawal_settings')) return [{ affectedRows: 1 }];
      if (sql.includes('SELECT min_direct_amount')) return [[{ min_direct_amount: 100, max_direct_amount: 150000 }]];
      if (sql.includes('INSERT IGNORE INTO sales_rep_withdrawal_lock')) return [{ affectedRows: 1 }];
      if (sql.includes('INSERT IGNORE INTO rep_wallets')) return [{ affectedRows: 1 }];

      if (sql.includes('INSERT INTO sales_rep_withdrawal_idempotency')) {
        if (state.idempotency && state.idempotency.rep_id === params[0] && state.idempotency.key === params[1]) {
          const error = new Error('Duplicate idempotency key');
          error.code = 'ER_DUP_ENTRY';
          throw error;
        }
        state.idempotency = { rep_id: params[0], key: params[1], request_hash: params[2], withdrawal_id: null };
        return [{ insertId: 1, affectedRows: 1 }];
      }
      if (sql.includes('SELECT i.request_hash')) {
        if (!state.idempotency || state.idempotency.rep_id !== params[0] || state.idempotency.key !== params[1] || !state.withdrawal) {
          return [[]];
        }
        return [[{
          request_hash: state.idempotency.request_hash,
          withdrawal_id: state.idempotency.withdrawal_id,
          amount: state.withdrawal.amount,
          status: state.withdrawal.status,
          mpesa_phone: state.withdrawal.mpesa_phone,
          mpesa_reference: state.withdrawal.mpesa_reference || null
        }]];
      }
      if (sql.includes('SELECT withdrawal_id FROM sales_rep_withdrawal_lock')) {
        return [[{ withdrawal_id: state.lockWithdrawalId }]];
      }
      if (sql.includes('SELECT withdrawal_id, completed_at FROM wallet_withdrawals')) {
        return [state.recentCompleted ? [{ withdrawal_id: 12, completed_at: new Date() }] : []];
      }
      if (sql.includes('SELECT balance FROM rep_wallets')) return [[{ balance: state.balance }]];

      if (sql.includes('INSERT INTO wallet_withdrawals')) {
        const pending = sql.includes("'pending'");
        const withdrawal = {
          withdrawal_id: state.withdrawals.length + 41,
          rep_id: params[0],
          amount: Number(params[1]),
          status: pending ? 'pending' : 'processing',
          mpesa_phone: params[2],
          mpesa_reference: pending ? null : params[3]
        };
        state.withdrawals.push(withdrawal);
        state.withdrawal = withdrawal;
        return [{ insertId: withdrawal.withdrawal_id, affectedRows: 1 }];
      }
      if (sql.includes('UPDATE sales_rep_withdrawal_idempotency SET withdrawal_id')) {
        if (state.idempotency) state.idempotency.withdrawal_id = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE rep_wallets SET balance = ?')) {
        state.balance = Number(params[0]);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO wallet_transactions')) {
        state.ledger.push({
          txn_type: sql.includes("'debit'") ? 'debit' : 'credit',
          amount: Number(params[1]),
          balance_after: Number(params[2]),
          reference_id: params[4]
        });
        return [{ insertId: state.ledger.length, affectedRows: 1 }];
      }
      if (sql.includes('UPDATE sales_rep_withdrawal_lock SET withdrawal_id = NULL')) {
        state.lockWithdrawalId = null;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE sales_rep_withdrawal_lock SET withdrawal_id = ?')) {
        state.lockWithdrawalId = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO sales_rep_b2c_requests')) {
        state.b2cRequest = { withdrawal_id: params[0], originator_conversation_id: params[1], conversation_id: null };
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE sales_rep_b2c_requests SET conversation_id')) {
        if (state.b2cRequest) state.b2cRequest.conversation_id = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE wallet_withdrawals SET mpesa_reference')) {
        if (state.withdrawal) state.withdrawal.mpesa_reference = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("UPDATE wallet_withdrawals SET status = 'failed'")) {
        if (state.withdrawal) {
          state.withdrawal.status = 'failed';
          state.withdrawal.failure_reason = params[0];
        }
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT status FROM wallet_withdrawals')) {
        return [[{ status: state.withdrawal?.status || 'processing' }]];
      }
      return [{ affectedRows: 0 }];
    }
  };

  return {
    state,
    db: {
      getConnection: async () => connection,
      execute: (sql, params) => connection.execute(sql, params)
    }
  };
}

async function invokeWithdrawal(fake, { key = '6f1f9e5a-8b8a-4c89-a2f5-9d3d6f4b7c10', amount = 300, phone = '0712345678' } = {}) {
  const res = response();
  const req = {
    salesRep: { rep_id: 7, phone: '254712345678' },
    body: { amount, mpesa_phone: phone },
    headers: { 'idempotency-key': key },
    get(name) { return name.toLowerCase() === 'idempotency-key' ? key : undefined; },
    db: fake.db
  };
  await withdrawalHandler(req, res);
  return res;
}

async function withMpesaMocks({ configError = null, payment = null }, fn) {
  const originalValidate = mpesa.validateB2cConfig;
  const originalPayment = mpesa.b2cPayment;
  let paymentCalls = 0;
  mpesa.validateB2cConfig = () => {
    if (configError) throw configError;
    return { resultUrl: 'https://api.example.com/result', timeoutUrl: 'https://api.example.com/timeout' };
  };
  mpesa.b2cPayment = async (phone, amount, occasion, options) => {
    paymentCalls += 1;
    if (payment) return payment(phone, amount, occasion, options);
    return {
      ResponseCode: '0',
      ConversationID: 'AG_ACCEPTED_41',
      OriginatorConversationID: options.originatorConversationId
    };
  };
  try {
    return await fn(() => paymentCalls);
  } finally {
    mpesa.validateB2cConfig = originalValidate;
    mpesa.b2cPayment = originalPayment;
  }
}

test('new direct withdrawal debits wallet once and persists Daraja correlation before response', async () => {
  const fake = fakeDb();
  await withMpesaMocks({}, async getPaymentCalls => {
    const res = await invokeWithdrawal(fake);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.status, 'processing');
    assert.equal(fake.state.balance, 600);
    assert.equal(fake.state.withdrawals.length, 1);
    assert.equal(fake.state.ledger.length, 1);
    assert.equal(fake.state.ledger[0].txn_type, 'debit');
    assert.equal(fake.state.lockWithdrawalId, 41);
    assert.equal(fake.state.b2cRequest.withdrawal_id, 41);
    assert.match(fake.state.b2cRequest.originator_conversation_id, /^W[a-f0-9]{18}$/);
    assert.equal(fake.state.b2cRequest.conversation_id, 'AG_ACCEPTED_41');
    assert.equal(fake.state.idempotency.withdrawal_id, 41);
    assert.equal(getPaymentCalls(), 1);
  });
});

test('same idempotency key returns the original withdrawal without a second debit or Daraja call', async () => {
  const fake = fakeDb();
  await withMpesaMocks({}, async getPaymentCalls => {
    const first = await invokeWithdrawal(fake);
    const second = await invokeWithdrawal(fake);
    assert.equal(first.statusCode, 202);
    assert.equal(second.statusCode, 202);
    assert.equal(second.body.idempotent_replay, true);
    assert.equal(second.body.withdrawal_id, 41);
    assert.equal(fake.state.balance, 600);
    assert.equal(fake.state.withdrawals.length, 1);
    assert.equal(fake.state.ledger.length, 1);
    assert.equal(getPaymentCalls(), 1);
  });
});

test('same idempotency key with a different amount is rejected without a second debit', async () => {
  const fake = fakeDb();
  await withMpesaMocks({}, async () => {
    await invokeWithdrawal(fake);
    const replay = await invokeWithdrawal(fake, { amount: 301 });
    assert.equal(replay.statusCode, 409);
    assert.match(replay.body.error, /different amount or M-Pesa phone/);
    assert.equal(fake.state.balance, 600);
    assert.equal(fake.state.withdrawals.length, 1);
    assert.equal(fake.state.ledger.length, 1);
  });
});

test('queue timeout from Daraja retains the debit and global lock for reconciliation', async () => {
  const fake = fakeDb();
  await withMpesaMocks({
    payment: async () => {
      const error = new Error('Daraja request timed out');
      error.ambiguous = true;
      throw error;
    }
  }, async () => {
    const res = await invokeWithdrawal(fake);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.status, 'processing');
    assert.equal(fake.state.balance, 600);
    assert.equal(fake.state.withdrawal.status, 'processing');
    assert.equal(fake.state.lockWithdrawalId, 41);
    assert.equal(fake.state.ledger.length, 1);
  });
});

test('definite Daraja rejection reverses the debit exactly once and releases the lock', async () => {
  const fake = fakeDb();
  await withMpesaMocks({
    payment: async () => ({ ResponseCode: '1', ResponseDescription: 'Rejected' })
  }, async () => {
    const res = await invokeWithdrawal(fake);
    assert.equal(res.statusCode, 502);
    assert.equal(fake.state.balance, 900);
    assert.equal(fake.state.withdrawal.status, 'failed');
    assert.equal(fake.state.lockWithdrawalId, null);
    assert.deepEqual(fake.state.ledger.map(row => row.txn_type), ['debit', 'credit']);
    assert.equal(fake.state.ledger[1].amount, 300);
  });
});

test('withdrawal inside seven days is queued for approval without an automatic wallet debit', async () => {
  const fake = fakeDb({ recentCompleted: true });
  await withMpesaMocks({}, async getPaymentCalls => {
    const res = await invokeWithdrawal(fake);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.status, 'pending');
    assert.equal(fake.state.balance, 900);
    assert.equal(fake.state.withdrawals.length, 1);
    assert.equal(fake.state.withdrawal.status, 'pending');
    assert.equal(fake.state.ledger.length, 0);
    assert.equal(fake.state.idempotency.withdrawal_id, 41);
    assert.equal(getPaymentCalls(), 0);
  });
});

test('invalid Daraja configuration rolls back the idempotency reservation before any debit', async () => {
  const fake = fakeDb();
  await withMpesaMocks({ configError: new Error('Missing B2C configuration') }, async () => {
    const res = await invokeWithdrawal(fake);
    assert.equal(res.statusCode, 503);
    assert.equal(fake.state.balance, 900);
    assert.equal(fake.state.withdrawals.length, 0);
    assert.equal(fake.state.ledger.length, 0);
    assert.equal(fake.state.idempotency, null);
    assert.equal(fake.state.rollbacks, 1);
  });
});

test('insufficient balance rolls back withdrawal and idempotency reservation', async () => {
  const fake = fakeDb({ balance: 200 });
  await withMpesaMocks({}, async () => {
    const res = await invokeWithdrawal(fake, { amount: 300 });
    assert.equal(res.statusCode, 400);
    assert.equal(fake.state.balance, 200);
    assert.equal(fake.state.withdrawals.length, 0);
    assert.equal(fake.state.ledger.length, 0);
    assert.equal(fake.state.idempotency, null);
    assert.equal(fake.state.rollbacks, 1);
  });
});

test('global withdrawal lock rejects concurrent payout without reserving or debiting funds', async () => {
  const fake = fakeDb({ activeLock: 99 });
  await withMpesaMocks({}, async getPaymentCalls => {
    const res = await invokeWithdrawal(fake);
    assert.equal(res.statusCode, 409);
    assert.equal(fake.state.balance, 900);
    assert.equal(fake.state.withdrawals.length, 0);
    assert.equal(fake.state.ledger.length, 0);
    assert.equal(fake.state.idempotency, null);
    assert.equal(getPaymentCalls(), 0);
  });
});
