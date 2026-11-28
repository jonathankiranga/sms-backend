'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getPremiumPrice } = require('../lib/premium-pricing');

function dbWith(rows) {
  return {
    async execute(sql) {
      assert.match(sql, /setting_key = 'premium_price'/);
      return [rows];
    }
  };
}

test('premium price is read from app_settings without substituting a default', async () => {
  assert.equal(await getPremiumPrice(dbWith([{ setting_value: '200' }])), 200);
  assert.equal(await getPremiumPrice(dbWith([{ setting_value: '250.50' }])), 250.5);
});

test('missing premium_price fails closed instead of using a fallback', async () => {
  await assert.rejects(() => getPremiumPrice(dbWith([])), /not configured/);
});

test('invalid or non-positive premium_price fails closed', async () => {
  for (const value of ['', 'abc', '0', '-200', '200.999']) {
    await assert.rejects(() => getPremiumPrice(dbWith([{ setting_value: value }])));
  }
});
