'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getB2cCallbackUrls, validateB2cConfig } = require('../services/mpesa');

const keys = [
  'NODE_ENV',
  'MPESA_ENV',
  'BASE_URL',
  'MPESA_CONSUMER_KEY',
  'MPESA_CONSUMER_SECRET',
  'MPESA_B2C_INITIATOR_NAME',
  'MPESA_B2C_SECURITY_CREDENTIAL',
  'MPESA_B2C_SHORTCODE',
  'MPESA_B2C_RESULT_URL',
  'MPESA_B2C_TIMEOUT_URL'
];

function withEnv(values, callback) {
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(values, key)) process.env[key] = values[key];
    else delete process.env[key];
  }
  try { callback(); }
  finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

const validCredentials = {
  NODE_ENV: 'production',
  MPESA_ENV: 'production',
  MPESA_CONSUMER_KEY: 'consumer-key',
  MPESA_CONSUMER_SECRET: 'consumer-secret',
  MPESA_B2C_INITIATOR_NAME: 'initiator',
  MPESA_B2C_SECURITY_CREDENTIAL: 'encrypted-credential',
  MPESA_B2C_SHORTCODE: '123456'
};

test('B2C callback URLs are generated from BASE_URL without separate URL env vars', () => {
  withEnv({
    ...validCredentials,
    BASE_URL: 'https://school.goldleaflabs.co.ke/'
  }, () => {
    assert.deepEqual(getB2cCallbackUrls(), {
      resultUrl: 'https://school.goldleaflabs.co.ke/v1/payments/b2c/result',
      timeoutUrl: 'https://school.goldleaflabs.co.ke/v1/payments/b2c/timeout'
    });
    assert.deepEqual(validateB2cConfig(), {
      resultUrl: 'https://school.goldleaflabs.co.ke/v1/payments/b2c/result',
      timeoutUrl: 'https://school.goldleaflabs.co.ke/v1/payments/b2c/timeout'
    });
  });
});

test('B2C callback URL generation rejects a non-HTTPS BASE_URL', () => {
  withEnv({ ...validCredentials, BASE_URL: 'http://school.example.com' }, () => {
    assert.throws(() => validateB2cConfig(), /BASE_URL must use HTTPS/);
  });
});

test('B2C configuration no longer requires callback URL environment variables', () => {
  withEnv({ ...validCredentials, BASE_URL: 'https://school.example.com' }, () => {
    assert.doesNotThrow(() => validateB2cConfig());
  });
});
