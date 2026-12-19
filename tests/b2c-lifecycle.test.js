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
      originator_conversation_id: originatorId,
      mpesa_receipt: null,
      callback_payload: null
    },
    balance,
    totalWithdrawn: 0,
    reversalCredits: 0,
    receipt: null,
    callbackPayload: null,
    lockCleared: false,
    commits: 0,
    rollbacks: 0,
    events: []
  };

  const connection = {
    async beginTransaction() {},
    async commit() { state.commits += 1; },
    async rollback() { state.rollbacks += 1; },
    release() {},
    async execute(sql, params = []) {
      if (sql.includes('INSERT INTO sales_rep_b2c_callback_events')) {
        const event = {
          event_id: state.events.length + 1,
          event_type: params[0],
          conversation_id: params[1],
          originator_conversation_id: params[2],
          result_code: params[3],
          payload: params[4],
          withdrawal_id: null,
          processing_status: 'received'
        };
        state.events.push(event);
        return [{ insertId: event.event_id, affectedRows: 1 }];
      }
      if (sql.includes('UPDATE sales_rep_b2c_callback_events') && sql.includes('SET processing_status = ?')) {
        const [statusValue, withdrawalId, errorMessage, , eventId] = params;
        const event = state.events.find(item => item.event_id === Number(eventId));
        if (event) {
          event.processing_status = statusValue;
          event.withdrawal_id = withdrawalId || event.withdrawal_id;
          event.error_message = errorMessage;
        }
        return [{ affectedRows: event ? 1 : 0 }];
      }
      if (sql.includes("UPDATE sales_rep_b2c_callback_events SET processing_status = 'duplicate'") ||
          sql.includes("UPDATE sales_rep_b2c_callback_events SET processing_status = 'processed'")) {
        const [withdrawalId, eventId] = params;
        const event = state.events.find(item => item.event_id === Number(eventId));
        if (event) {
          event.processing_status = sql.includes("'duplicate'") ? 'duplicate' : 'processed';
          event.withdrawal_id = withdrawalId;
        }
        return [{ affectedRows: event ? 1 : 0 }];
      }
      if (sql.includes('SELECT w.withdrawal_id')) {
        const [conversation, , originator] = [params[0], params[1], params[2]];
        const matches = (conversation && conversation === state.withdrawal.conversation_id) ||
          (originator && originator === state.withdrawal.originator_conversation_id);
        return [matches ? [{ ...state.withdrawal }] : []];
      }
      if (sql.includes('SELECT withdrawal_id') && sql.includes('sales_rep_b2c_requests')) {
        const [conversation, , originator] = [params[0], params[1], params[2]];
        const matches = (conversation && conversation === state.withdrawal.conversation_id) ||
          (originator && originator === state.withdrawal.originator_conversation_id);
        return [matches ? [{ withdrawal_id: state.withdrawal.withdrawal_id }] : []];
      }
      if (sql.includes('UPDATE sales_rep_b2c_requests SET mpesa_receipt')) {
        if (sql.includes('callback_payload IS NULL') && state.callbackPayload !== null) {
          return [{ affectedRows: 0 }];
        }
        state.receipt = params[0] || state.receipt;
        state.callbackPayload = params[1];
        state.withdrawal.mpesa_receipt = params[0] || state.withdrawal.mpesa_receipt;
        state.withdrawal.callback_payload = params[1];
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

  return {
    state,
    db: {
      getConnection: async () => connection,
      execute: (sql, params) => connection.execute(sql, params)
    }
  };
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
  assert.equal(fake.state.events.length, 1);
  assert.equal(fake.state.events[0].processing_status, 'processed');
  assert.equal(fake.state.events[0].withdrawal_id, 41);
});

test('conflicting duplicate callback cannot overwrite original receipt or settlement payload', async () => {
  const fake = fakeB2cDb();
  const firstPayload = resultPayload(0);
  const first = response();
  await paymentsRouter.handleB2cResult({ body: firstPayload, db: fake.db }, first);

  const replayPayload = resultPayload(0, {
    ResultParameters: {
      ResultParameter: [{ Key: 'TransactionReceipt', Value: 'DIFFERENT_RECEIPT' }]
    },
    ResultDesc: 'Conflicting replay'
  });
  const replay = response();
  await paymentsRouter.handleB2cResult({ body: replayPayload, db: fake.db }, replay);

  assert.equal(first.statusCode, 200);
  assert.equal(replay.statusCode, 200);
  assert.equal(fake.state.receipt, 'QRS123456');
  assert.equal(fake.state.callbackPayload, JSON.stringify(firstPayload));
  assert.equal(fake.state.totalWithdrawn, 300);
  assert.equal(fake.state.reversalCredits, 0);
  assert.equal(fake.state.events.length, 2);
  assert.equal(fake.state.events[1].processing_status, 'ambiguous');
  assert.match(fake.state.events[1].error_message, /Conflicting replay/);
});

test('duplicate B2C success callback does not settle or credit total withdrawn twice', async () => {
  const fake = fakeB2cDb({ status: 'completed' });
  const res = response();

  await paymentsRouter.handleB2cResult({ body: resultPayload(0), db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.totalWithdrawn, 0);
  assert.equal(fake.state.reversalCredits, 0);
  assert.equal(fake.state.withdrawal.status, 'completed');
  assert.equal(fake.state.events[0].processing_status, 'duplicate');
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
  assert.equal(fake.state.events[0].processing_status, 'processed');
});

test('unknown B2C callback correlation is durably recorded and retryable', async () => {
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
  assert.equal(fake.state.events[0].processing_status, 'unmatched');
});

test('B2C queue timeout is durably recorded and retains reserved funds pending final result', async () => {
  const fake = fakeB2cDb({ balance: 600 });
  const res = response();

  await paymentsRouter.handleB2cTimeout({ body: { Result: { ConversationID: 'AG_123', OriginatorConversationID: 'ORG_123' } }, db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'processing');
  assert.equal(fake.state.balance, 600);
  assert.equal(fake.state.totalWithdrawn, 0);
  assert.equal(fake.state.reversalCredits, 0);
  assert.equal(fake.state.events.length, 1);
  assert.equal(fake.state.events[0].event_type, 'timeout');
  assert.equal(fake.state.events[0].processing_status, 'awaiting_result');
  assert.equal(fake.state.events[0].withdrawal_id, 41);
});

test('malformed B2C result payload is durably marked invalid', async () => {
  const fake = fakeB2cDb();
  const res = response();

  await paymentsRouter.handleB2cResult({ body: { Result: { ConversationID: 'AG_123' } }, db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.events.length, 1);
  assert.equal(fake.state.events[0].processing_status, 'invalid');
  assert.equal(fake.state.withdrawal.status, 'processing');
  assert.equal(fake.state.balance, 900);
});

test('null and empty B2C result codes are rejected instead of treated as success', async () => {
  for (const resultCode of [null, '']) {
    const fake = fakeB2cDb();
    const res = response();
    await paymentsRouter.handleB2cResult({
      body: { Result: { ResultCode: resultCode, ConversationID: 'AG_123', OriginatorConversationID: 'ORG_123' } },
      db: fake.db
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(fake.state.withdrawal.status, 'processing');
    assert.equal(fake.state.totalWithdrawn, 0);
    assert.equal(fake.state.events[0].processing_status, 'invalid');
  }
});

test('unmatched B2C timeout is durably recorded without releasing reserved funds', async () => {
  const fake = fakeB2cDb({ conversationId: 'OTHER', originatorId: 'OTHER_ORG', balance: 600 });
  const res = response();

  await paymentsRouter.handleB2cTimeout({
    body: { Result: { ConversationID: 'UNKNOWN', OriginatorConversationID: 'UNKNOWN_ORG' } },
    db: fake.db
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'processing');
  assert.equal(fake.state.balance, 600);
  assert.equal(fake.state.events[0].processing_status, 'unmatched');
});

test('conflicting callback identifiers are rejected and recorded for reconciliation', async () => {
  const fake = fakeB2cDb();
  const res = response();

  await paymentsRouter.handleB2cResult({
    body: resultPayload(0, { ConversationID: 'UNEXPECTED_CONVERSATION' }),
    db: fake.db
  }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(fake.state.withdrawal.status, 'processing');
  assert.equal(fake.state.totalWithdrawn, 0);
  assert.equal(fake.state.reversalCredits, 0);
  assert.equal(fake.state.events[0].processing_status, 'ambiguous');
  assert.equal(fake.state.events[0].withdrawal_id, 41);
});

test('callback arriving before Daraja response is correlated by persisted originator ID', async () => {
  const fake = fakeB2cDb({ conversationId: null });
  const res = response();

  await paymentsRouter.handleB2cResult({ body: resultPayload(0), db: fake.db }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(fake.state.withdrawal.status, 'completed');
  assert.equal(fake.state.totalWithdrawn, 300);
  assert.equal(fake.state.receipt, 'QRS123456');
  assert.equal(fake.state.events[0].processing_status, 'processed');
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
  assert.equal(fake.state.events.length, 2);
  assert.equal(fake.state.events[0].processing_status, 'processed');
  assert.equal(fake.state.events[1].processing_status, 'duplicate');
});
