const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePhone,
  resolveParentSchool,
  getTermPrice,
  applyParentPayment,
  applySponsoredParentAccountPayment,
  autoActivateFromPrepaid
} = require('../lib/subscriptions');

function parentDb(schoolIds, childCount = 2) {
  const calls = [];
  return {
    calls,
    async execute(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM parent_profiles p')) {
        return [[{
          parent_phone: '0712345678',
          parent_account_id: 77,
          canonical_parent_phone: '0712345678'
        }]];
      }
      if (sql.includes('SELECT DISTINCT s.school_id')) {
        return [schoolIds.map(school_id => ({ school_id }))];
      }
      if (sql.includes("setting_key = 'premium_price'")) {
        return [[{ setting_value: '200' }]];
      }
      if (sql.includes('COUNT(DISTINCT s.student_id)')) {
        return [[{ child_count: childCount }]];
      }
      return [{ affectedRows: 1 }];
    }
  };
}

test('subscription phone normalization accepts legacy Kenyan formats', () => {
  assert.equal(normalizePhone('0712 345 678'), '254712345678');
  assert.equal(normalizePhone('+254 712-345-678'), '254712345678');
  assert.equal(normalizePhone('712345678'), '254712345678');
});

test('multi-school parent must select a school for subscription allocation', async () => {
  const db = parentDb(['SCH000001', 'SCH000002']);
  await assert.rejects(
    resolveParentSchool(db, '254712345678'),
    /Select a school/
  );
});

test('selected school must be linked to an active billable child', async () => {
  const db = parentDb(['SCH000001', 'SCH000002']);
  await assert.rejects(
    resolveParentSchool(db, '254712345678', 'SCH000003'),
    /no active, billable children/
  );
});

test('single-school parent resolves without an explicit school id', async () => {
  const db = parentDb(['SCH000001']);
  const resolved = await resolveParentSchool(db, '254712345678');
  assert.deepEqual(resolved, {
    accountId: 77,
    parentPhone: '0712345678',
    schoolId: 'SCH000001'
  });
});

test('term price counts only children at the selected school', async () => {
  const db = parentDb(['SCH000001', 'SCH000002'], 3);
  const pricing = await getTermPrice(db, '254712345678', 'SCH000002');
  assert.deepEqual(pricing, {
    schoolId: 'SCH000002',
    accountId: 77,
    parentPhone: '0712345678',
    amount: 600
  });
});

test('underpayment cannot activate a subscription or update a parent profile', async () => {
  const db = parentDb(['SCH000001'], 2);
  await assert.rejects(
    applyParentPayment(db, '254712345678', 200, 'SCH000001'),
    /Insufficient subscription payment: KSh 400/
  );
  assert.equal(
    db.calls.some(call => /UPDATE parent_profiles|INSERT INTO premium_subscriptions/.test(call.sql)),
    false
  );
});

test('full payment updates the canonical profile and selected school subscription', async () => {
  const db = parentDb(['SCH000001'], 2);
  const originalExecute = db.execute.bind(db);
  db.execute = async (sql, params = []) => {
    if (sql.includes('SELECT MIN(start_date) AS next_start')) {
      db.calls.push({ sql, params });
      return [[{ next_start: '2027-01-01' }]];
    }
    return originalExecute(sql, params);
  };

  const result = await applyParentPayment(db, '254712345678', 400, 'SCH000001');
  assert.equal(result.school_id, 'SCH000001');
  assert.equal(result.terms_activated, 1);
  const profileUpdate = db.calls.find(call => call.sql.includes('UPDATE parent_profiles SET is_premium'));
  assert.ok(profileUpdate.sql.includes('WHERE parent_account_id = ?'));
  assert.equal(profileUpdate.params[1], 77);
  const subscriptionInsert = db.calls.find(call => call.sql.includes('INSERT INTO premium_subscriptions'));
  assert.equal(subscriptionInsert.params[0], 'SCH000001');
  assert.equal(subscriptionInsert.params[1], '0712345678');
});

test('bursar-sponsored subscription activates a parent account without a phone', async () => {
  const calls = [];
  const db = {
    async execute(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM parent_accounts WHERE parent_account_id')) {
        return [[{ parent_account_id: 901, canonical_parent_phone: null }]];
      }
      if (sql.includes('COUNT(DISTINCT s.student_id)')) return [[{ child_count: 2 }]];
      if (sql.includes("setting_key = 'premium_price'")) return [[{ setting_value: '200' }]];
      if (sql.includes('SELECT MAX(expires_at) AS current_expiry')) return [[{ current_expiry: null }]];
      if (sql.includes('SELECT MIN(start_date) AS next_start')) return [[{ next_start: '2027-01-01' }]];
      if (sql.includes('SELECT subscription_id FROM premium_subscriptions')) return [[]];
      return [{ affectedRows: 1, insertId: 1 }];
    }
  };

  const result = await applySponsoredParentAccountPayment(
    db, 901, null, 400, 'SCH000001', 'Term 1', 2027
  );

  assert.equal(result.parent_account_id, 901);
  assert.equal(result.child_count, 2);
  assert.equal(result.terms_activated, 1);
  const insert = calls.find(call => call.sql.includes('INSERT INTO premium_subscriptions'));
  assert.ok(insert);
  assert.equal(insert.params[0], 'SCH000001');
  assert.equal(insert.params[1], 901);
  assert.equal(insert.params[2], null);
  assert.equal(insert.params[3], 'Term 1');
  assert.equal(insert.params[4], 2027);
  assert.equal(calls.some(call => call.sql.includes('UPDATE parent_profiles')), false);
});

test('early renewal extends from the existing school expiry date', async () => {
  const db = parentDb(['SCH000001'], 2);
  const originalExecute = db.execute.bind(db);
  let renewalPivot = null;
  db.execute = async (sql, params = []) => {
    if (sql.includes('SELECT MAX(expires_at) AS current_expiry')) {
      db.calls.push({ sql, params });
      return [[{ current_expiry: '2027-05-01T00:00:00.000Z' }]];
    }
    if (sql.includes('SELECT MIN(start_date) AS next_start')) {
      db.calls.push({ sql, params });
      renewalPivot = params[1];
      return [[{ next_start: '2027-09-01' }]];
    }
    return originalExecute(sql, params);
  };

  const result = await applyParentPayment(db, '254712345678', 400, 'SCH000001');
  assert.equal(renewalPivot, '2027-05-01');
  assert.equal(new Date(result.expires_at).toISOString().slice(0, 10), '2027-09-01');
});

function transactionalParentDb(balance) {
  const calls = [];
  const events = [];
  const connection = {
    async beginTransaction() { events.push('begin'); },
    async commit() { events.push('commit'); },
    async rollback() { events.push('rollback'); },
    release() { events.push('release'); },
    async execute(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('FROM parent_profiles p')) {
        return [[{
          parent_phone: '0712345678',
          parent_account_id: 77,
          canonical_parent_phone: '0712345678'
        }]];
      }
      if (sql.includes('SELECT DISTINCT s.school_id')) {
        return [[{ school_id: 'SCH000001' }]];
      }
      if (sql.includes("setting_key = 'premium_price'")) return [[{ setting_value: '200' }]];
      if (sql.includes('COUNT(DISTINCT s.student_id)')) return [[{ child_count: 2 }]];
      if (sql.includes('SELECT 1 FROM premium_subscriptions')) return [[]];
      if (sql.includes('SELECT prepaid_balance FROM parent_profiles')) return [[{ prepaid_balance: balance }]];
      if (sql.includes('SELECT MIN(start_date) AS next_start')) return [[{ next_start: '2027-01-01' }]];
      return [{ affectedRows: 1 }];
    }
  };
  return {
    calls,
    events,
    async getConnection() { return connection; }
  };
}

test('prepaid balance activation is atomic and writes a school-scoped payment ledger entry', async () => {
  const db = transactionalParentDb(500);
  const activated = await autoActivateFromPrepaid(db, '254712345678', 'SCH000001');
  assert.equal(activated, true);
  assert.deepEqual(db.events, ['begin', 'commit', 'release']);
  assert.ok(db.calls.some(call => call.sql.includes('prepaid_balance = prepaid_balance - ?')));
  const ledger = db.calls.find(call => call.sql.includes('INSERT INTO payment_ledger'));
  assert.equal(ledger.params[1], 400);
  assert.equal(ledger.params[2], '0712345678');
  assert.equal(ledger.params[4], 'SCH000001');
});

test('insufficient prepaid balance does not debit or activate a subscription', async () => {
  const db = transactionalParentDb(399);
  const activated = await autoActivateFromPrepaid(db, '254712345678', 'SCH000001');
  assert.equal(activated, false);
  assert.deepEqual(db.events, ['begin', 'commit', 'release']);
  assert.equal(db.calls.some(call => /UPDATE parent_profiles|INSERT INTO premium_subscriptions|INSERT INTO payment_ledger/.test(call.sql)), false);
});
