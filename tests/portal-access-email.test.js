const test = require('node:test');
const assert = require('node:assert/strict');
const { EMAIL_TEMPLATE_DEFAULTS, getEmailTemplate, sendPortalAccessEmail } = require('../services/messaging');

test('portal access email template includes role-specific link and OTP access warning', async () => {
  const template = await getEmailTemplate(null, 'portal_access');
  assert.equal(template.label, EMAIL_TEMPLATE_DEFAULTS.portal_access.label);
  assert.match(template.subject, /{{role_label}}/);
  assert.match(template.html, /{{portal_url}}/);
  assert.match(template.text, /OTP verification/);
});

test('portal access email sender rejects unknown roles and missing recipients', async () => {
  await assert.rejects(
    sendPortalAccessEmail({
      db: null,
      to: 'parent@example.com',
      recipientName: 'Parent',
      role: 'unknown',
      portalUrl: 'https://parent.smarternowapps.co.ke/'
    }),
    /valid recipient, portal role and portal URL/
  );
  await assert.rejects(
    sendPortalAccessEmail({
      db: null,
      to: '',
      recipientName: 'Parent',
      role: 'parent',
      portalUrl: 'https://parent.smarternowapps.co.ke/'
    }),
    /valid recipient, portal role and portal URL/
  );
});
