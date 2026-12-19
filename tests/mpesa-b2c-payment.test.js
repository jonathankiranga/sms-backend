'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { b2cPayment } = require('../services/mpesa');

const envKeys = [
  'NODE_ENV', 'MPESA_ENV', 'BASE_URL', 'MPESA_CONSUMER_KEY',
  'MPESA_CONSUMER_SECRET', 'MPESA_B2C_INITIATOR_NAME',
  'MPESA_B2C_SECURITY_CREDENTIAL', 'MPESA_B2C_SHORTCODE'
];

async function withEnv(values, callback) {
  const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const originalFetch = global.fetch;
  for (const key of envKeys) {
    if (Object.prototype.hasOwnProperty.call(values, key)) process.env[key] = values[key];
    else delete process.env[key];
  }
  try { return await callback(); }
  finally {
    global.fetch = originalFetch;
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

const validEnv = {
  NODE_ENV: 'test',
  MPESA_ENV: 'production',
  BASE_URL: 'https://school.example.test',
  MPESA_CONSUMER_KEY: 'consumer-key',
  MPESA_CONSUMER_SECRET: 'consumer-secret',
  MPESA_B2C_INITIATOR_NAME: 'initiator',
  MPESA_B2C_SECURITY_CREDENTIAL: 'encrypted-credential',
  MPESA_B2C_SHORTCODE: '123456'
};

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data)
  };
}

test('B2C request uses the originator conversation ID persisted by the caller', async () => {
  await withEnv(validEnv, async () => {
    const calls = [];
    global.fetch = async (url, options = {}) => {
      calls.push({ url, options });
      if (calls.length === 1) return jsonResponse(200, { access_token: 'test-token' });
      return jsonResponse(200, {
        ResponseCode: '0',
        OriginatorConversationID: 'CBC-PERSISTED-123',
        ConversationID: 'AG_123'
      });
    };

    const result = await b2cPayment('254712345678', 10, 'test', {
      originatorConversationId: 'CBC-PERSISTED-123'
    });

    assert.equal(result.ResponseCode, '0');
    assert.equal(calls.length, 2);
    const submitted = JSON.parse(calls[1].options.body);
    assert.equal(submitted.OriginatorConversationID, 'CBC-PERSISTED-123');
    assert.equal(submitted.PartyB, '254712345678');
  });
});

test('B2C API product rejection is classified without retrying', async () => {
  await withEnv(validEnv, async () => {
    let paymentCalls = 0;
    global.fetch = async (url) => {
      if (String(url).includes('/oauth/')) {
        return jsonResponse(200, { access_token: 'test-token' });
      }
      paymentCalls += 1;
      return jsonResponse(401, {
        errorCode: '401.002.01',
        errorMessage: 'Invalid Access Token - Invalid API call as no apiproduct match found'
      });
    };

    await assert.rejects(
      b2cPayment('254712345678', 10, 'test', {
        originatorConversationId: 'CBC-PERSISTED-456'
      }),
      error => {
        assert.equal(error.code, 'B2C_API_PRODUCT_NOT_ENABLED');
        assert.equal(error.httpStatus, 401);
        assert.equal(error.mpesaResponse.errorCode, '401.002.01');
        return true;
      }
    );
    assert.equal(paymentCalls, 1);
  });
});
