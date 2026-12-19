'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateB2cConfig } = require('../services/mpesa');

const keys = [
  'NODE_ENV',
  'MPESA_ENV',
  'BASE_URL',
  'MPESA_CONSUMER_KEY',
  'MPESA_CONSUMER_SECRET',
  'MPESA_B2C_INITIATOR_NAME',
  'MPESA_B2C_SECURITY_CREDENTIAL',
  'MPESA_B2C_SHORTCODE'
];

function withB2cEnv(values, fn) {
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, values);
  try { fn(); }
  finally {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
}

const validSandboxConfig = {
  NODE_ENV: 'test',
  MPESA_ENV: 'sandbox',
  BASE_URL: 'https://api.example.com',
  MPESA_CONSUMER_KEY: 'key',
  MPESA_CONSUMER_SECRET: 'secret',
  MPESA_B2C_INITIATOR_NAME: 'initiator',
  MPESA_B2C_SECURITY_CREDENTIAL: 'encrypted',
  MPESA_B2C_SHORTCODE: '600000'
};

test('B2C configuration rejects missing credentials', () => {
  withB2cEnv({ MPESA_ENV: 'sandbox' }, () => {
    assert.throws(() => validateB2cConfig(), /Missing configuration/);
  });
});

test('B2C configuration accepts complete sandbox credentials and derives HTTPS callbacks from BASE_URL', () => {
  withB2cEnv(validSandboxConfig, () => {
    assert.deepEqual(validateB2cConfig(), {
      resultUrl: 'https://api.example.com/v1/payments/b2c/result',
      timeoutUrl: 'https://api.example.com/v1/payments/b2c/timeout'
    });
  });
});

test('B2C configuration rejects a non-HTTPS BASE_URL', () => {
  withB2cEnv({ ...validSandboxConfig, BASE_URL: 'http://api.example.com' }, () => {
    assert.throws(() => validateB2cConfig(), /BASE_URL must use HTTPS/);
  });
});
