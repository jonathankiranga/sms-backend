const test = require('node:test');
const assert = require('node:assert/strict');
const { EMAIL_TEMPLATE_DEFAULTS, validateOtpHtml } = require('../services/messaging');

test('accepts the built-in OTP HTML template', () => {
  assert.deepEqual(validateOtpHtml(EMAIL_TEMPLATE_DEFAULTS.otp_verification.html), {
    valid: true,
    reason: null
  });
});

test('accepts OTP placeholders with surrounding whitespace', () => {
  assert.equal(validateOtpHtml('<p>{{ otp_code }}</p>').valid, true);
});

test('rejects an OTP template without the code placeholder', () => {
  const result = validateOtpHtml('<p>Your verification code is ready.</p>');
  assert.equal(result.valid, false);
  assert.match(result.reason, /otp_code/);
});

test('rejects empty OTP HTML', () => {
  assert.equal(validateOtpHtml('   ').valid, false);
});

test('rejects an incomplete trailing HTML tag', () => {
  const result = validateOtpHtml('<p>{{otp_code}}</p><div');
  assert.equal(result.valid, false);
  assert.match(result.reason, /incomplete HTML tag/);
});

test('rejects escaped opening angle brackets', () => {
  const result = validateOtpHtml('<p>{{otp_code}}</p>\\\\<div>');
  assert.equal(result.valid, false);
  assert.match(result.reason, /escaped opening angle bracket/);
});
