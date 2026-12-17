'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateB2cConfig } = require('../services/mpesa');

const keys = [
  'NODE_ENV',
  'MPESA_ENV',
  'MPESA_CONSUMER_KEY',
  'MPESA_CONSUMER_SECRET',
  'MPESA_B2C_INITIATOR_NAME',
  'MPESA_B2C_SECURITY_CREDENTIAL',
  'MPESA_B2C_SHORTCODE',
  'MPESA_B2C_RESULT_URL',
  'MPESA_B2C_TIMEOUT_URL'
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

test('B2C configuration rejects missing credentials', () => {
  withB2cEnv({ MPESA_ENV: 'sandbox' }, () => {
    assert.throws(() => validateB2cConfig(), /Missing configuration/);
  });
});

test('B2C configuration accepts complete sandbox credentials and HTTPS callbacks', () => {
  withB2cEnv({
    MPESA_ENV: 'sandbox',
    MPESA_CONSUMER_KEY: 'key',
    MPESA_CONSUMER_SECRET: 'secret',
    MPESA_B2C_INITIATOR_NAME: 'initiator',
    MPESA_B2C_SECURITY_CREDENTIAL: 'encrypted',
    MPESA_B2C_SHORTCODE: '600000',
    MPESA_B2C_RESULT_URL: 'https://api.example.com/v1/payments/b2c/result',
    MPESA_B2C_TIMEOUT_URL: 'https://api.example.com/v1/payments/b2c/timeout'
  }, () => assert.doesNotThrow(() => validateB2cConfig()));
});

test('B2C configuration rejects non-HTTPS callback URLs', () => {
  withB2cEnv({
    MPESA_ENV: 'sandbox',
    MPESA_CONSUMER_KEY: 'key',
    MPESA_CONSUMER_SECRET: 'secret',
    MPESA_B2C_INITIATOR_NAME: 'initiator',
    MPESA_B2C_SECURITY_CREDENTIAL: 'encrypted',
    MPESA_B2C_SHORTCODE: '600000',
    MPESA_B2C_RESULT_URL: 'http://api.example.com/result',
    MPESA_B2C_TIMEOUT_URL: 'https://api.example.com/timeout'
  }, () => assert.throws(() => validateB2cConfig(), /must use HTTPS/));
});
