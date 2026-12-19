'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mpesa = require('../services/mpesa');

const ENV_KEYS = [
  'NODE_ENV', 'MPESA_ENV', 'BASE_URL', 'MPESA_CONSUMER_KEY',
  'MPESA_CONSUMER_SECRET', 'MPESA_B2C_INITIATOR_NAME',
  'MPESA_B2C_SECURITY_CREDENTIAL', 'MPESA_B2C_SHORTCODE'
];

async function withEnv(values, callback) {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
  try { return await callback(); }
  finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test('B2C request uses the originator correlation ID persisted by its caller', async () => {
  await withEnv({
    NODE_ENV: 'test',
    MPESA_ENV: 'sandbox',
    BASE_URL: 'https://api.example.com',
    MPESA_CONSUMER_KEY: 'consumer-key',
    MPESA_CONSUMER_SECRET: 'consumer-secret',
    MPESA_B2C_INITIATOR_NAME: 'initiator',
    MPESA_B2C_SECURITY_CREDENTIAL: 'encrypted-credential',
    MPESA_B2C_SHORTCODE: '600000'
  }, async () => {
    const originalFetch = global.fetch;
    const requests = [];
    global.fetch = async (url, options = {}) => {
      requests.push({ url: String(url), options });
      if (String(url).includes('/oauth/')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'test-token' }) };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ResponseCode: '0',
          ConversationID: 'AG_TEST_001',
          OriginatorConversationID: 'ORG_TEST_001'
        })
      };
    };

    try {
      const result = await mpesa.b2cPayment(
        '254712345678',
        300,
        'WDR-41',
        { originatorConversationId: 'ORG_PERSISTED_41' }
      );
      const request = requests.find(item => item.url.includes('/mpesa/b2c/'));
      assert.ok(request, 'B2C HTTP request should be made');
      const payload = JSON.parse(request.options.body);
      assert.equal(payload.OriginatorConversationID, 'ORG_PERSISTED_41');
      assert.equal(result.ConversationID, 'AG_TEST_001');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
