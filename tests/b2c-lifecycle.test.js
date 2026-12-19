'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const paymentsRouter = require('../routes/payments');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

function fakeB2cDb({ status = 'processing', balance = 900, conversationId = 'AG_123', originatorId = 'ORG_123' } = {}) {
  const state = {
    withdrawal: {
      withdrawal_id: 41,
      rep_id: 7,
      amount: 300,
      status,
      conversation_id: conversationId,
      originator_conversation_id: originatorId
    },
    balance,
    totalWithdrawn: 0,
    reversalCredits: 0,
    receipt: null,
    lockCleared: false,
    commits: 0,
    rollbacks: 0
  };

  const connection = {
    async beginTransaction() {},
    async commit() { state.commits += 1; },
    async rollback() { state.rollbacks += 1; },
    release() {},
    async execute(sql, params = []) {
      if (sql.includes('SELECT w.withdrawal_id')) {
        const [conversation, , originator] = [params[0], params[1], params[2]];
        const matches = (conversation && conversation === state.withdrawal.conversation_id) ||
          (originator && originator === state.withdrawal.originator_conversation_id);
        return [matches ? [{ ...state.withdrawal }] : []];
      }
      if (sql.includes('UPDATE sales_rep_b2c_requests SET mpesa_receipt')) {
        state.receipt = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("UPDATE wallet_withdrawals SET status = 'completed'")) {
        if (state.withdrawal.status === 'processing') state.withdrawal.status = 'completed';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE rep_wallets SET total_withdrawn')) {
        state.totalWithdrawn += Number(params[0]);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT balance FROM rep_wallets')) return [[{ balance: state.balance }]];
      if (sql.includes('UPDATE rep_wallets SET balance = ?')) {
        state.balance = Number(params[0]);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("INSERT INTO wallet_transactions")) {
        state.reversalCredits += 1;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("UPDATE wallet_withdrawals SET status = 'failed'")) {
        if (state.withdrawal.status === 'processing') state.withdrawal.status = 'failed';
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE sales_rep_withdrawal_lock SET withdrawal_id = NULL')) {
        state.lockCleared = true;
        return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 0 }];
    }
  };

  return { state, db: { getConnection: async () => connection } };
}

function resultPayload(resultCode, overrides = {}) {
  return {
    Result: {
      ResultCode: resultCode,
      ResultDesc: resultCode === 0 ? 'Success' : 'Insufficient balance',
      ConversationID: 'AG_123',
      OriginatorConversationID: 'ORG_123',
      ResultParameters: {
        ResultParameter: [{ Key: 'TransactionReceipt', Value: 'QRS123456' }]
      },
      ...overrides
    }
  };
}

test('B2C success callback completes withdrawal and records total withdrawn once', async () => {
  const fake = fakeB2cDb();
  const res = response();

  await paymentsRouter.handleB2cResult({ body: resultPayload(0), db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'completed');
  assert.equal(fake.state.totalWithdrawn, 300);
  assert.equal(fake.state.receipt, 'QRS123456');
  assert.equal(fake.state.reversalCredits, 0);
  assert.equal(fake.state.lockCleared, true);
  assert.equal(fake.state.commits, 1);
});

test('duplicate B2C success callback does not settle or credit total withdrawn twice', async () => {
  const fake = fakeB2cDb({ status: 'completed' });
  const res = response();

  await paymentsRouter.handleB2cResult({ body: resultPayload(0), db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.totalWithdrawn, 0);
  assert.equal(fake.state.reversalCredits, 0);
  assert.equal(fake.state.withdrawal.status, 'completed');
});

test('B2C failure callback reverses reserved funds and records one wallet credit', async () => {
  const fake = fakeB2cDb({ balance: 600 });
  const res = response();

  await paymentsRouter.handleB2cResult({ body: resultPayload(1), db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'failed');
  assert.equal(fake.state.balance, 900);
  assert.equal(fake.state.reversalCredits, 1);
  assert.equal(fake.state.totalWithdrawn, 0);
  assert.equal(fake.state.lockCleared, true);
});

test('unknown B2C callback correlation is retryable and does not settle wallet', async () => {
  const fake = fakeB2cDb({ conversationId: 'OTHER', originatorId: 'OTHER_ORG', balance: 600 });
  const res = response();

  await paymentsRouter.handleB2cResult({ body: resultPayload(0), db: fake.db }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(fake.state.withdrawal.status, 'processing');
  assert.equal(fake.state.balance, 600);
  assert.equal(fake.state.totalWithdrawn, 0);
  assert.equal(fake.state.reversalCredits, 0);
  assert.equal(fake.state.commits, 0);
  assert.equal(fake.state.rollbacks, 1);
});

test('B2C queue timeout without final result retains funds and does not settle withdrawal', async () => {
  const fake = fakeB2cDb({ balance: 600 });
  const res = response();

  await paymentsRouter.handleB2cTimeout({ body: { Result: { ConversationID: 'AG_123' } }, db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'processing');
  assert.equal(fake.state.balance, 600);
  assert.equal(fake.state.totalWithdrawn, 0);
  assert.equal(fake.state.reversalCredits, 0);
});

test('callback arriving before Daraja response is correlated by persisted originator ID', async () => {
  const fake = fakeB2cDb({ conversationId: null });
  const res = response();

  await paymentsRouter.handleB2cResult({ body: resultPayload(0), db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'completed');
  assert.equal(fake.state.totalWithdrawn, 300);
  assert.equal(fake.state.receipt, 'QRS123456');
});

test('replayed B2C failure callback cannot issue a second wallet reversal', async () => {
  const fake = fakeB2cDb({ balance: 600 });
  const first = response();
  await paymentsRouter.handleB2cResult({ body: resultPayload(1), db: fake.db }, first);

  const second = response();
  await paymentsRouter.handleB2cResult({ body: resultPayload(1), db: fake.db }, second);

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'failed');
  assert.equal(fake.state.balance, 900);
  assert.equal(fake.state.reversalCredits, 1);
});
