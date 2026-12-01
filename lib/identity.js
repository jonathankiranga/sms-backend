function normalizeEmail(value) {
  return value ? String(value).trim().toLowerCase() : '';
}

function normalizePhone(value) {
  if (!value) return '';
  const phone = String(value).replace(/[\s-]/g, '').replace(/^\+/, '');
  if (/^0[17]\d{8}$/.test(phone)) return '254' + phone.slice(1);
  if (/^[17]\d{8}$/.test(phone)) return '254' + phone;
  return phone;
}

const NORMALIZED_PHONE_SQL = `CASE
  WHEN REPLACE(REPLACE(t.phone, ' ', ''), '-', '') REGEXP '^0[17][0-9]{8}$'
    THEN CONCAT('254', SUBSTRING(REPLACE(REPLACE(t.phone, ' ', ''), '-', ''), 2))
  WHEN REPLACE(REPLACE(t.phone, ' ', ''), '-', '') REGEXP '^[17][0-9]{8}$'
    THEN CONCAT('254', REPLACE(REPLACE(t.phone, ' ', ''), '-', ''))
  ELSE REPLACE(REPLACE(REPLACE(t.phone, ' ', ''), '-', ''), '+', '')
END`;

async function findSchoolMembership(db, { schoolId, role, phone, email }) {
  const normalizedPhone = normalizePhone(phone);
  const normalizedEmail = normalizeEmail(email);

  if (!schoolId || !role || (!normalizedPhone && !normalizedEmail)) return { membership: null };

  // If both identifiers are supplied, they must match the SAME staff record.
  // Never allow a known phone number to be paired with an attacker's email.
  let identifierSql;
  let identifierParams;
  if (normalizedPhone && normalizedEmail) {
    identifierSql = `${NORMALIZED_PHONE_SQL} = ? AND LOWER(TRIM(t.email)) = ?`;
    identifierParams = [normalizedPhone, normalizedEmail];
  } else if (normalizedPhone) {
    identifierSql = `${NORMALIZED_PHONE_SQL} = ?`;
    identifierParams = [normalizedPhone];
  } else {
    identifierSql = 'LOWER(TRIM(t.email)) = ?';
    identifierParams = [normalizedEmail];
  }

  const [rows] = await db.execute(
    `SELECT t.teacher_id, t.staff_account_id, t.school_id, t.role, t.active,
            m.membership_id, m.status AS membership_status
     FROM teachers t
     JOIN teacher_school_memberships m
       ON m.teacher_id = t.teacher_id
      AND m.school_id = t.school_id
      AND m.staff_account_id = t.staff_account_id
      AND m.role = t.role
     WHERE t.school_id = ? AND t.role = ?
       AND ${identifierSql}
     LIMIT 2`,
    [schoolId, role, ...identifierParams]
  );

  if (rows.length > 1) return { ambiguous: true };
  if (!rows.length) return { membership: null };
  const row = rows[0];
  if (Number(row.active) !== 1 || row.membership_status !== 'active') return { inactive: true };
  return { membership: row };
}


/**
 * Create/reuse a global staff identity and maintain the teacher's school
 * membership from application code. Call with a transaction connection when
 * the surrounding teacher insert/update must be atomic.
 */
async function ensureStaffIdentity(db, teacher) {
  const teacherId = String(teacher.teacher_id || '').trim();
  const schoolId = String(teacher.school_id || '').trim();
  const role = String(teacher.role || '').trim();
  const fullName = String(teacher.full_name || '').trim();
  const email = normalizeEmail(teacher.email);
  const rawPhone = String(teacher.phone || '').trim();
  const phone = normalizePhone(rawPhone);

  if (!teacherId || !schoolId || !role || !fullName) {
    throw new Error('Teacher identity requires teacher_id, school_id, role and full_name.');
  }

  async function matchingAccounts(type, values) {
    const clean = [...new Set(values.filter(Boolean))];
    if (!clean.length) return [];
    const [rows] = await db.execute(
      `SELECT DISTINCT staff_account_id
       FROM staff_account_contacts
       WHERE contact_type = ? AND LOWER(TRIM(contact_value)) IN (${clean.map(() => '?').join(',')})`,
      [type, ...clean]
    );
    return [...new Set(rows.map(row => Number(row.staff_account_id)))];
  }

  const emailAccounts = await matchingAccounts('email', [email]);
  const phoneAccounts = await matchingAccounts('phone', [phone, rawPhone]);
  if (emailAccounts.length > 1 || phoneAccounts.length > 1) {
    throw new Error('Teacher contact is linked to multiple staff identities; reconcile staff_account_contacts first.');
  }

  const foundEmail = emailAccounts[0] || null;
  const foundPhone = phoneAccounts[0] || null;
  if (foundEmail && foundPhone && foundEmail !== foundPhone) {
    throw new Error('Teacher email and phone belong to different staff identities; reconcile contacts first.');
  }

  let accountId = teacher.staff_account_id ? Number(teacher.staff_account_id) : null;
  const matchedId = foundEmail || foundPhone;
  if (accountId && matchedId && accountId !== matchedId) {
    throw new Error('Teacher contact belongs to a different staff identity; verify the contact before changing it.');
  }
  if (!accountId) accountId = matchedId;

  if (!accountId) {
    const identityKey = email ? 'email:' + email : (phone ? 'phone:' + phone : 'teacher:' + teacherId);
    const [insert] = await db.execute(
      `INSERT INTO staff_accounts (identity_key, full_name, primary_email, primary_phone)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE staff_account_id = LAST_INSERT_ID(staff_account_id)`,
      [identityKey, fullName, email || null, rawPhone || null]
    );
    accountId = Number(insert.insertId);
  }

  if (!accountId) throw new Error('Unable to resolve the global staff account.');

  await db.execute(
    'UPDATE staff_accounts SET full_name = ?, primary_email = COALESCE(primary_email, ?), primary_phone = COALESCE(primary_phone, ?) WHERE staff_account_id = ?',
    [fullName, email || null, rawPhone || null, accountId]
  );

  await db.execute(
    'UPDATE teachers SET staff_account_id = ? WHERE teacher_id = ?',
    [accountId, teacherId]
  );

  if (email) {
    await db.execute(
      'INSERT IGNORE INTO staff_account_contacts (staff_account_id, contact_type, contact_value) VALUES (?, \'email\', ?)',
      [accountId, email]
    );
  }
  for (const value of [...new Set([rawPhone, phone].filter(Boolean))]) {
    await db.execute(
      'INSERT IGNORE INTO staff_account_contacts (staff_account_id, contact_type, contact_value) VALUES (?, \'phone\', ?)',
      [accountId, value]
    );
  }

  const membershipStatus = Number(teacher.active) === 0 ? 'inactive' : 'active';
  const [membershipRows] = await db.execute(
    `SELECT membership_id, teacher_id
     FROM teacher_school_memberships
     WHERE teacher_id = ? OR (staff_account_id = ? AND school_id = ? AND role = ?)
     LIMIT 2`,
    [teacherId, accountId, schoolId, role]
  );
  const conflictingMembership = membershipRows.find(row => row.teacher_id !== teacherId);
  if (conflictingMembership) {
    throw new Error('This staff identity already has a membership in this school for this role.');
  }
  if (membershipRows.length) {
    await db.execute(
      `UPDATE teacher_school_memberships
       SET staff_account_id = ?, school_id = ?, role = ?, status = ?
       WHERE teacher_id = ?`,
      [accountId, schoolId, role, membershipStatus, teacherId]
    );
  } else {
    await db.execute(
      `INSERT INTO teacher_school_memberships
         (staff_account_id, teacher_id, school_id, role, status)
       VALUES (?, ?, ?, ?, ?)`,
      [accountId, teacherId, schoolId, role, membershipStatus]
    );
  }

  return accountId;
}

async function syncTeacherIdentity(db, teacherId) {
  const [rows] = await db.execute(
    'SELECT teacher_id, staff_account_id, full_name, phone, email, role, school_id, active FROM teachers WHERE teacher_id = ? LIMIT 1',
    [teacherId]
  );
  if (!rows.length) return null;
  return ensureStaffIdentity(db, rows[0]);
}

module.exports = {
  normalizeEmail,
  normalizePhone,
  findSchoolMembership,
  ensureStaffIdentity,
  syncTeacherIdentity
};
