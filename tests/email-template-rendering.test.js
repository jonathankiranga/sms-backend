const test = require('node:test');
const assert = require('node:assert/strict');
const { TERMS, buildAcceptanceEmail } = require('../terms/headteacher');

test('acceptance email uses the complete canonical headteacher terms document', () => {
  const acceptedAt = '4 December 2026, 12:00';
  const email = buildAcceptanceEmail({
    headteacherName: 'Sample Head Teacher',
    schoolName: 'Sample School',
    acceptedAt
  });

  assert.match(email.html, /Headteacher Terms &amp; Conditions/);
  assert.match(email.html, new RegExp('v' + TERMS.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(email.html, /Sample Head Teacher/);
  assert.match(email.html, /Sample School/);
  assert.match(email.html, new RegExp(acceptedAt));
  assert.match(email.text, new RegExp(TERMS.product_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(email.text, new RegExp('Headteacher Terms & Conditions — v' + TERMS.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(email.text, /Sample Head Teacher/);
  assert.match(email.text, /Sample School/);
  assert.match(email.text, /4 December 2026, 12:00/);

  const escapeHtml = value => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\"/g, '&quot;');

  for (const section of TERMS.sections) {
    assert.ok(email.html.includes(escapeHtml(section.heading)), 'HTML email is missing ' + section.heading);
    assert.ok(email.text.includes(section.heading), 'Text email is missing ' + section.heading);
  }

  assert.ok(!email.html.includes('Sample accepted terms document'));
  assert.ok(!email.text.includes('Sample accepted terms document'));
});
