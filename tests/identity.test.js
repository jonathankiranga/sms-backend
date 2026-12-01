const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEmail, normalizePhone, findSchoolMembership, ensureStaffIdentity } = require('../lib/identity');

test('normalizes Kenyan phone numbers consistently', () => {
  assert.equal(normalizePhone('0712 345 678'), '254712345678');
  assert.equal(normalizePhone('+254 712-345-678'), '254712345678');
  assert.equal(normalizePhone('712345678'), '254712345678');
  assert.equal(normalizePhone('254712345678'), '254712345678');
});

test('normalizes email addresses', () => {
  assert.equal(normalizeEmail('  TEACHER@Example.COM '), 'teacher@example.com');
  assert.equal(normalizeEmail(''), '');
});

test('staff lookup is explicitly scoped to selected school and role', async () => {
  let captured;
  const db = {
    async execute(sql, params) {
      captured = { sql, params };
      return [[{
        teacher_id: 'TCH000001',
        staff_account_id: 12,
        school_id: 'SCH000001',
        role: 'teacher',
        active: 1,
        membership_id: 8,
        membership_status: 'active'
      }]];
    }
  };

  const result = await findSchoolMembership(db, {
    schoolId: 'SCH000001',
    role: 'teacher',
    phone: '0712345678',
    email: ''
  });

  assert.equal(captured.params[0], 'SCH000001');
  assert.equal(captured.params[1], 'teacher');
  assert.match(captured.sql, /t\.school_id = \?/);
  assert.equal(result.membership.teacher_id, 'TCH000001');
});

test('ambiguous staff matches are rejected', async () => {
  const db = { async execute() { return [[{ teacher_id: 'A' }, { teacher_id: 'B' }]]; } };
  const result = await findSchoolMembership(db, {
    schoolId: 'SCH000001', role: 'teacher', email: 'shared@example.com'
  });
  assert.equal(result.ambiguous, true);
});

test('inactive school memberships cannot authenticate', async () => {
  const db = {
    async execute() {
      return [[{
        teacher_id: 'TCH000001',
        school_id: 'SCH000001',
        role: 'teacher',
        active: 1,
        membership_status: 'suspended'
      }]];
    }
  };
  const result = await findSchoolMembership(db, {
    schoolId: 'SCH000001', role: 'teacher', email: 'teacher@example.com'
  });
  assert.equal(result.inactive, true);
});

test('phone and email supplied together must match the same staff record', async () => {
  let captured;
  const db = {
    async execute(sql, params) {
      captured = { sql, params };
      return [[]];
    }
  };

  const result = await findSchoolMembership(db, {
    schoolId: 'SCH000001',
    role: 'teacher',
    phone: '0712345678',
    email: 'attacker@example.com'
  });

  assert.equal(result.membership, null);
  assert.ok(captured.sql.includes('AND LOWER(TRIM(t.email)) = ?'));
  assert.equal(captured.params[2], '254712345678');
  assert.equal(captured.params[3], 'attacker@example.com');
  assert.ok(!captured.sql.includes(' OR '));
});


test('teacher identity and school membership are created by application code', async () => {
  const calls = [];
  const db = {
    async execute(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('SELECT DISTINCT staff_account_id')) return [[]];
      if (sql.includes('INSERT INTO staff_accounts')) return [{ insertId: 42 }];
      if (sql.includes('FROM teacher_school_memberships')) return [[]];
      return [{ affectedRows: 1 }];
    }
  };

  const accountId = await ensureStaffIdentity(db, {
    teacher_id: 'TCH000123',
    full_name: 'Jane Teacher',
    phone: '0712345678',
    email: 'JANE@example.com',
    school_id: 'SCH000123',
    role: 'teacher',
    active: 1
  });

  assert.equal(accountId, 42);
  assert.ok(calls.some(call => call.sql.includes('UPDATE teachers SET staff_account_id')));
  assert.ok(calls.some(call => call.sql.includes('INSERT IGNORE INTO staff_account_contacts')));
  const membership = calls.find(call => call.sql.includes('INSERT INTO teacher_school_memberships'));
  assert.ok(membership);
  assert.deepEqual(membership.params, [42, 'TCH000123', 'SCH000123', 'teacher', 'active']);
});

test('teacher identity rejects email and phone resolving to different accounts', async () => {
  const db = {
    async execute(sql, params) {
      if (sql.includes('SELECT DISTINCT staff_account_id') && params[0] === 'email') return [[{ staff_account_id: 11 }]];
      if (sql.includes('SELECT DISTINCT staff_account_id') && params[0] === 'phone') return [[{ staff_account_id: 12 }]];
      throw new Error('Unexpected database write');
    }
  };

  await assert.rejects(
    ensureStaffIdentity(db, {
      teacher_id: 'TCH000124',
      full_name: 'Jane Teacher',
      phone: '0712345678',
      email: 'jane@example.com',
      school_id: 'SCH000123',
      role: 'teacher',
      active: 1
    }),
    /belong to different staff identities/
  );
});


test('teacher identity refuses a duplicate role membership in the same school', async () => {
  const db = {
    async execute(sql, params) {
      if (sql.includes('SELECT DISTINCT staff_account_id') && params[0] === 'email') return [[{ staff_account_id: 42 }]];
      if (sql.includes('SELECT DISTINCT staff_account_id') && params[0] === 'phone') return [[]];
      if (sql.includes('FROM teacher_school_memberships')) return [[{ membership_id: 5, teacher_id: 'TCH000100' }]];
      return [{ affectedRows: 1 }];
    }
  };

  await assert.rejects(
    ensureStaffIdentity(db, {
      teacher_id: 'TCH000200',
      full_name: 'Jane Teacher',
      phone: '',
      email: 'jane@example.com',
      school_id: 'SCH000123',
      role: 'teacher',
      active: 1
    }),
    /already has a membership in this school/
  );
});
