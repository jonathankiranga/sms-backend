const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { verifyToken } = require('../lib/auth');
const { generateUniqueId, nextTeacherId } = require('../lib/ids');
const { readSession, resolveStaff } = require('../lib/staffAuth');
const { ensureStaffIdentity, syncTeacherIdentity, normalizePhone } = require('../lib/identity');

async function requireHead(req, res) {
  const session = await readSession(req);
  if (!session) {
    res.status(401).json({ error: 'Session not verified or expired' });
    return null;
  }
  const staff = await resolveStaff(req.db, session);
  if (!staff || staff.role !== 'head' || staff.school_id !== req.params.schoolId) {
    res.status(403).json({ error: 'An active headteacher membership in this school is required' });
    return null;
  }
  return { teacher_id: staff.teacher_id, role: staff.role, school_id: staff.school_id };
}

// School administrator and headteacher access for school operations.
async function requireSchoolManager(req, res) {
  const session = await readSession(req);
  if (!session) {
    res.status(401).json({ error: 'Session not verified or expired' });
    return null;
  }
  const staff = await resolveStaff(req.db, session);
  if (!staff || !['head', 'school_admin'].includes(staff.role) || staff.school_id !== req.params.schoolId) {
    res.status(403).json({ error: 'An active school manager membership in this school is required' });
    return null;
  }
  return { teacher_id: staff.teacher_id, role: staff.role, school_id: staff.school_id };
}


// Serialize headteacher-count changes on the school row. Every operation that
// can add/remove/deactivate/demote a headteacher must take this lock first.
async function lockSchoolHeadteachers(conn, schoolId) {
  const [schoolRows] = await conn.execute(
    'SELECT school_id FROM schools WHERE school_id = ? FOR UPDATE',
    [schoolId]
  );
  if (!schoolRows.length) throw new Error('School not found');
  const [rows] = await conn.execute(
    "SELECT COUNT(*) AS active_heads FROM teachers WHERE school_id = ? AND role = 'head' AND active = 1",
    [schoolId]
  );
  return Number(rows[0].active_heads || 0);
}

// List teachers for the school (public-ish)
router.get('/:schoolId/teachers', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const [rows] = await req.db.execute(
    'SELECT teacher_id, full_name, phone, email, role, active FROM teachers WHERE school_id = ? ORDER BY full_name',
    [req.params.schoolId]
  );
  res.json({ teachers: rows });
});

// List classes for the school
router.get('/:schoolId/classes', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const [rows] = await req.db.execute(
    'SELECT class_id, class_name, stream, level_name, academic_year, class_rank FROM classes WHERE school_id = ? ORDER BY class_rank, class_name',
    [req.params.schoolId]
  );
  res.json({ classes: rows });
});

// List students for the school (optional ?class_id= filter)
router.get('/:schoolId/students', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const { class_id } = req.query;
  let sql = `SELECT st.*, c.class_name,
    pr.parent_account_id,
    pac.contact_value AS guardian_email
    FROM students st
    JOIN classes c ON st.class_id = c.class_id
    LEFT JOIN parent_student_relationships pr
      ON pr.student_id = st.student_id AND pr.school_id = st.school_id
      AND pr.status = 'active' AND pr.is_primary = 1
    LEFT JOIN parent_account_contacts pac
      ON pac.parent_account_id = pr.parent_account_id
      AND pac.contact_type = 'email' AND pac.is_primary = 1
    WHERE st.school_id = ?`;
  const params = [req.params.schoolId];
  if (class_id) { sql += ' AND st.class_id = ?'; params.push(class_id); }
  sql += ' ORDER BY c.class_name, st.full_name';
  const [rows] = await req.db.execute(sql, params);
  res.json({ students: rows });
});

// Create or reuse a parent account and link it as a student's primary parent.
// The phone number is the canonical account identity; an existing account is reused.
router.post('/:schoolId/parents', async (req, res) => {
  const manager = await requireSchoolManager(req, res);
  if (!manager) return;

  const fullName = String(req.body.full_name || '').trim();
  const phone = normalizePhone(req.body.phone);
  const email = String(req.body.email || '').trim().toLowerCase();
  const studentId = String(req.body.student_id || '').trim();
  const relationshipType = String(req.body.relationship_type || 'Parent/Guardian').trim();
  if (!fullName || !/^254[17]\d{8}$/.test(phone) || !studentId) {
    return res.status(400).json({ error: 'full_name, a valid Kenyan phone number and student_id are required.' });
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  if (!['Parent/Guardian', 'Mother', 'Father', 'Guardian', 'Grandparent', 'Other'].includes(relationshipType)) {
    return res.status(400).json({ error: 'Invalid relationship type.' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [students] = await conn.execute(
      'SELECT student_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1 FOR UPDATE',
      [studentId, req.params.schoolId]
    );
    if (!students.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Student not found in this school.' });
    }

    const [phoneOwners] = await conn.execute(
      'SELECT parent_account_id FROM parent_accounts WHERE canonical_parent_phone = ? LIMIT 1 FOR UPDATE',
      [phone]
    );
    let parentAccountId;
    if (phoneOwners.length) {
      parentAccountId = phoneOwners[0].parent_account_id;
      await conn.execute(
        "UPDATE parent_accounts SET full_name = COALESCE(NULLIF(full_name, ''), ?) WHERE parent_account_id = ?",
        [fullName, parentAccountId]
      );
    } else {
      await conn.execute(
        'INSERT INTO parent_accounts (identity_key, canonical_parent_phone, full_name) VALUES (?, ?, ?)',
        ['phone:' + phone, phone, fullName]
      );
      const [created] = await conn.execute(
        'SELECT parent_account_id FROM parent_accounts WHERE canonical_parent_phone = ? LIMIT 1 FOR UPDATE',
        [phone]
      );
      if (!created.length) throw new Error('Unable to create the parent account.');
      parentAccountId = created[0].parent_account_id;
    }

    const [profiles] = await conn.execute(
      'SELECT parent_account_id FROM parent_profiles WHERE parent_phone = ? LIMIT 1 FOR UPDATE',
      [phone]
    );
    if (profiles.length && profiles[0].parent_account_id &&
        Number(profiles[0].parent_account_id) !== Number(parentAccountId)) {
      await conn.rollback();
      return res.status(409).json({ error: 'This phone number is already linked to a different parent profile.' });
    }
    await conn.execute(
      `INSERT INTO parent_profiles (parent_phone, full_name, is_premium, parent_account_id)
       VALUES (?, ?, FALSE, ?)
       ON DUPLICATE KEY UPDATE
         full_name = COALESCE(NULLIF(full_name, ''), VALUES(full_name)),
         parent_account_id = VALUES(parent_account_id)`,
      [phone, fullName, parentAccountId]
    );
    await conn.execute(
      `INSERT IGNORE INTO parent_account_contacts
         (parent_account_id, contact_type, contact_value, is_primary, verified_at)
       VALUES (?, 'phone', ?, 1, NULL)`,
      [parentAccountId, phone]
    );

    if (email) {
      const [emailOwners] = await conn.execute(
        `SELECT parent_account_id FROM parent_account_contacts
         WHERE contact_type = 'email' AND LOWER(TRIM(contact_value)) = ?
           AND parent_account_id <> ? LIMIT 1`,
        [email, parentAccountId]
      );
      if (emailOwners.length) {
        await conn.rollback();
        return res.status(409).json({ error: 'This email is already registered to another parent account.' });
      }
      await conn.execute('UPDATE parent_profiles SET email = ? WHERE parent_account_id = ?', [email, parentAccountId]);
      const [existingEmail] = await conn.execute(
        "SELECT contact_id FROM parent_account_contacts WHERE parent_account_id = ? AND contact_type = 'email' ORDER BY is_primary DESC, contact_id LIMIT 1 FOR UPDATE",
        [parentAccountId]
      );
      if (existingEmail.length) {
        await conn.execute(
          'UPDATE parent_account_contacts SET contact_value = ?, is_primary = 1, verified_at = NULL WHERE contact_id = ?',
          [email, existingEmail[0].contact_id]
        );
        await conn.execute(
          "DELETE FROM parent_account_contacts WHERE parent_account_id = ? AND contact_type = 'email' AND contact_id <> ?",
          [parentAccountId, existingEmail[0].contact_id]
        );
      } else {
        await conn.execute(
          "INSERT INTO parent_account_contacts (parent_account_id, contact_type, contact_value, is_primary, verified_at) VALUES (?, 'email', ?, 1, NULL)",
          [parentAccountId, email]
        );
      }
    }

    // A newly added parent is the primary contact for the selected student.
    await conn.execute(
      'UPDATE parent_student_relationships SET is_primary = 0 WHERE student_id = ? AND school_id = ?',
      [studentId, req.params.schoolId]
    );
    await conn.execute(
      `INSERT INTO parent_student_relationships
         (parent_account_id, student_id, school_id, relationship_type, is_primary, status)
       VALUES (?, ?, ?, ?, 1, 'active')
       ON DUPLICATE KEY UPDATE
         relationship_type = VALUES(relationship_type), is_primary = 1, status = 'active'`,
      [parentAccountId, studentId, req.params.schoolId, relationshipType]
    );
    await conn.execute(
      'INSERT IGNORE INTO student_parent_map (student_id, parent_phone) VALUES (?, ?)',
      [studentId, phone]
    );

    await conn.commit();
    return res.status(201).json({
      created_or_reused: true,
      parent_account_id: parentAccountId,
      student_id: studentId,
      phone,
      email: email || null
    });
  } catch (err) {
    await conn.rollback();
    if (err && err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'A parent account with these details already exists. Refresh and try again.' });
    }
    console.error('[SCHOOL HEAD CREATE PARENT]', err.message);
    return res.status(500).json({ error: 'Unable to create or link the parent account.' });
  } finally {
    conn.release();
  }
});

// Parent contacts for this school. Headteacher access is scoped to linked students.
router.get('/:schoolId/parents', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  try {
    const [rows] = await req.db.execute(
      `SELECT pa.parent_account_id,
              COALESCE(NULLIF(pp.full_name, ''), NULLIF(pa.full_name, ''), 'Parent') AS parent_name,
              pa.canonical_parent_phone AS phone,
              c.contact_value AS email,
              c.verified_at AS email_verified_at,
              COUNT(DISTINCT CASE WHEN r.status = 'active' THEN st.student_id END) AS student_count,
              COUNT(DISTINCT CASE WHEN r.status = 'inactive' THEN st.student_id END) AS inactive_student_count,
              GROUP_CONCAT(DISTINCT CASE WHEN r.status = 'active' THEN st.full_name END ORDER BY st.full_name SEPARATOR ', ') AS student_names
       FROM parent_accounts pa
       LEFT JOIN parent_profiles pp
         ON pp.parent_account_id = pa.parent_account_id
        AND pp.parent_phone = pa.canonical_parent_phone
       JOIN parent_student_relationships r
         ON r.parent_account_id = pa.parent_account_id
        AND r.school_id = ?
       JOIN students st
         ON st.student_id = r.student_id AND st.school_id = r.school_id
       LEFT JOIN parent_account_contacts c
         ON c.parent_account_id = pa.parent_account_id
        AND c.contact_type = 'email' AND c.is_primary = 1
       GROUP BY pa.parent_account_id, pp.full_name, pa.full_name,
                pa.canonical_parent_phone, c.contact_value, c.verified_at
       ORDER BY parent_name`,
      [req.params.schoolId]
    );
    res.json({ parents: rows });
  } catch (err) {
    console.error('[SCHOOL HEAD PARENTS]', err.message);
    res.status(500).json({ error: 'Unable to load parent contacts.' });
  }
});

// Manage the students associated with a parent account in this school.
router.get('/:schoolId/parents/:parentAccountId/students', async (req, res) => {
  const manager = await requireSchoolManager(req, res);
  if (!manager) return;
  const accountId = Number(req.params.parentAccountId);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    return res.status(400).json({ error: 'Invalid parent account.' });
  }
  try {
    const [accounts] = await req.db.execute(
      'SELECT parent_account_id FROM parent_accounts WHERE parent_account_id = ? LIMIT 1',
      [accountId]
    );
    if (!accounts.length) return res.status(404).json({ error: 'Parent account not found.' });
    const [rows] = await req.db.execute(
      `SELECT r.relationship_id, r.student_id, st.full_name AS student_name,
              st.admission_number, st.enrollment_status, c.class_name,
              r.relationship_type, r.is_primary, 1 AS can_view_results,
              1 AS can_view_fees, r.status
       FROM parent_student_relationships r
       JOIN students st ON st.student_id = r.student_id AND st.school_id = r.school_id
       LEFT JOIN classes c ON c.class_id = st.class_id
       WHERE r.parent_account_id = ? AND r.school_id = ?
       ORDER BY r.status = 'active' DESC, st.full_name`,
      [accountId, req.params.schoolId]
    );
    res.json({ students: rows });
  } catch (err) {
    console.error('[SCHOOL HEAD PARENT STUDENTS]', err.message);
    res.status(500).json({ error: 'Unable to load this parent’s student relationships.' });
  }
});

// Link an existing student to an existing parent account. No parent account is created here.
router.post('/:schoolId/parents/:parentAccountId/students', async (req, res) => {
  const manager = await requireSchoolManager(req, res);
  if (!manager) return;
  const accountId = Number(req.params.parentAccountId);
  const studentId = String(req.body.student_id || '').trim();
  const relationshipType = String(req.body.relationship_type || 'Parent/Guardian').trim();
  const isPrimary = req.body.is_primary === true || req.body.is_primary === 1 ? 1 : 0;
  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !studentId) {
    return res.status(400).json({ error: 'A valid parent account and student_id are required.' });
  }
  if (!['Parent/Guardian', 'Mother', 'Father', 'Guardian', 'Grandparent', 'Other'].includes(relationshipType)) {
    return res.status(400).json({ error: 'Invalid relationship type.' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [parents] = await conn.execute(
      'SELECT parent_account_id, canonical_parent_phone FROM parent_accounts WHERE parent_account_id = ? LIMIT 1 FOR UPDATE',
      [accountId]
    );
    if (!parents.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Parent account not found.' });
    }
    const [students] = await conn.execute(
      'SELECT student_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1 FOR UPDATE',
      [studentId, req.params.schoolId]
    );
    if (!students.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Student not found in this school.' });
    }

    if (isPrimary) {
      await conn.execute(
        'UPDATE parent_student_relationships SET is_primary = 0 WHERE student_id = ? AND school_id = ?',
        [studentId, req.params.schoolId]
      );
    }
    await conn.execute(
      `INSERT INTO parent_student_relationships
         (parent_account_id, student_id, school_id, relationship_type, is_primary, status)
       VALUES (?, ?, ?, ?, ?, 'active')
       ON DUPLICATE KEY UPDATE
         school_id = VALUES(school_id), relationship_type = VALUES(relationship_type),
         is_primary = VALUES(is_primary), status = 'active'`,
      [accountId, studentId, req.params.schoolId, relationshipType, isPrimary]
    );
    const parentPhone = parents[0].canonical_parent_phone;
    if (parentPhone) {
      await conn.execute(
        'INSERT IGNORE INTO student_parent_map (student_id, parent_phone) VALUES (?, ?)',
        [studentId, parentPhone]
      );
    }
    await conn.commit();
    return res.json({ linked: true, parent_account_id: accountId, student_id: studentId });
  } catch (err) {
    await conn.rollback();
    console.error('[SCHOOL HEAD LINK PARENT STUDENT]', err.message);
    return res.status(500).json({ error: 'Unable to link this student to the parent.' });
  } finally {
    conn.release();
  }
});

// Deactivate the relationship without deleting the parent, student or relationship history.
router.delete('/:schoolId/parents/:parentAccountId/students/:studentId', async (req, res) => {
  const manager = await requireSchoolManager(req, res);
  if (!manager) return;
  const accountId = Number(req.params.parentAccountId);
  const studentId = String(req.params.studentId || '').trim();
  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !studentId) {
    return res.status(400).json({ error: 'Invalid parent account or student.' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT pa.canonical_parent_phone
       FROM parent_accounts pa
       JOIN parent_student_relationships r ON r.parent_account_id = pa.parent_account_id
       WHERE pa.parent_account_id = ? AND r.student_id = ? AND r.school_id = ?
       LIMIT 1 FOR UPDATE`,
      [accountId, studentId, req.params.schoolId]
    );
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Parent–student relationship not found in this school.' });
    }
    await conn.execute(
      `UPDATE parent_student_relationships
       SET status = 'inactive', is_primary = 0
       WHERE parent_account_id = ? AND student_id = ? AND school_id = ?`,
      [accountId, studentId, req.params.schoolId]
    );
    // The legacy phone-based Parent Portal still reads this mapping. Remove only
    // this account's phone mapping so a deactivated relationship cannot retain access.
    if (rows[0].canonical_parent_phone) {
      await conn.execute(
        'DELETE FROM student_parent_map WHERE student_id = ? AND parent_phone = ?',
        [studentId, rows[0].canonical_parent_phone]
      );
    }
    await conn.commit();
    return res.json({ deactivated: true, student_id: studentId });
  } catch (err) {
    await conn.rollback();
    console.error('[SCHOOL HEAD UNLINK PARENT STUDENT]', err.message);
    return res.status(500).json({ error: 'Unable to deactivate this parent–student relationship.' });
  } finally {
    conn.release();
  }
});

// Update a parent's OTP login email. No separate email-verification step is required.
router.put('/:schoolId/parents/:parentAccountId/contact', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const accountId = Number(req.params.parentAccountId);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    return res.status(400).json({ error: 'Invalid parent account.' });
  }
  if (req.body.email === undefined || req.body.email === null) {
    return res.status(400).json({ error: 'email is required. Send an empty string to remove it.' });
  }
  const email = String(req.body.email).trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [linked] = await conn.execute(
      `SELECT pa.parent_account_id
       FROM parent_accounts pa
       JOIN parent_student_relationships r
         ON r.parent_account_id = pa.parent_account_id
        AND r.school_id = ?
       WHERE pa.parent_account_id = ? LIMIT 1 FOR UPDATE`,
      [req.params.schoolId, accountId]
    );
    if (!linked.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Parent is not linked to a student in this school.' });
    }

    if (email) {
      const [owners] = await conn.execute(
        `SELECT parent_account_id FROM parent_account_contacts
         WHERE contact_type = 'email' AND LOWER(TRIM(contact_value)) = ?
           AND parent_account_id <> ? LIMIT 1`,
        [email, accountId]
      );
      if (owners.length) {
        await conn.rollback();
        return res.status(409).json({ error: 'This email is already registered to another parent account.' });
      }
    }

    await conn.execute(
      'UPDATE parent_profiles SET email = ? WHERE parent_account_id = ?',
      [email || null, accountId]
    );

    if (email) {
      await conn.execute(
        `INSERT INTO parent_account_contacts
           (parent_account_id, contact_type, contact_value, is_primary, verified_at)
         VALUES (?, 'email', ?, 1, NULL)
         ON DUPLICATE KEY UPDATE
           verified_at = IF(LOWER(TRIM(contact_value)) = VALUES(contact_value), verified_at, NULL),
           contact_value = VALUES(contact_value),
           is_primary = 1`,
        [accountId, email]
      );
      await conn.execute(
        `DELETE FROM parent_account_contacts
         WHERE parent_account_id = ? AND contact_type = 'email' AND contact_value <> ?`,
        [accountId, email]
      );
    } else {
      await conn.execute(
        `DELETE FROM parent_account_contacts
         WHERE parent_account_id = ? AND contact_type = 'email'`,
        [accountId]
      );
    }

    await conn.commit();
    const [saved] = await conn.execute(
      `SELECT contact_value AS email, verified_at
       FROM parent_account_contacts
       WHERE parent_account_id = ? AND contact_type = 'email'
       ORDER BY is_primary DESC, contact_id LIMIT 1`,
      [accountId]
    );
    res.json({
      updated: true,
      email: saved.length ? saved[0].email : null,
      message: email ? 'Parent email saved.' : 'Parent email removed.'
    });
  } catch (err) {
    await conn.rollback();
    console.error('[SCHOOL HEAD PARENT CONTACT]', err.message);
    res.status(500).json({ error: 'Unable to update parent email.' });
  } finally {
    conn.release();
  }
});

// Send the Parent Portal link only to the registered email of a parent linked to this school.
router.post('/:schoolId/parents/:parentAccountId/send-portal-link', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const accountId = Number(req.params.parentAccountId);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    return res.status(400).json({ error: 'Invalid parent account.' });
  }
  try {
    const [rows] = await req.db.execute(
      `SELECT COALESCE(NULLIF(pp.full_name, ''), NULLIF(pa.full_name, ''), 'Parent') AS parent_name,
              c.contact_value AS email,
              s.school_name,
              COUNT(DISTINCT st.student_id) AS linked_student_count
       FROM parent_accounts pa
       LEFT JOIN parent_profiles pp
         ON pp.parent_account_id = pa.parent_account_id
        AND pp.parent_phone = pa.canonical_parent_phone
       JOIN parent_student_relationships r
         ON r.parent_account_id = pa.parent_account_id
        AND r.school_id = ?
       JOIN students st
         ON st.student_id = r.student_id AND st.school_id = r.school_id
       JOIN schools s ON s.school_id = r.school_id
       LEFT JOIN parent_account_contacts c
         ON c.parent_account_id = pa.parent_account_id
        AND c.contact_type = 'email' AND c.is_primary = 1
       WHERE pa.parent_account_id = ?
       GROUP BY pa.parent_account_id, pp.full_name, pa.full_name,
                c.contact_value, s.school_name
       LIMIT 1`,
      [req.params.schoolId, accountId]
    );
    if (!rows.length) return res.status(404).json({ error: 'This parent account has no student relationship in this school.' });
    const email = String(rows[0].email || '').trim().toLowerCase();
    if (!email) return res.status(409).json({ error: 'This parent has no email address. Add one first.' });

    const result = await require('../services/messaging').sendPortalAccessEmail({
      db: req.db,
      to: email,
      recipientName: rows[0].parent_name,
      role: 'parent',
      schoolName: rows[0].school_name,
      portalUrl: 'https://parent.smarternowapps.co.ke/'
    });
    if (!result || result.status !== 'sent') {
      return res.status(502).json({ error: result && result.error ? result.error : 'Email delivery was not confirmed.' });
    }
    res.json({ sent: true, recipient: email });
  } catch (err) {
    console.error('[SCHOOL HEAD PARENT PORTAL LINK]', err.message);
    res.status(500).json({ error: 'Unable to send the Parent Portal link.' });
  }
});

// Get one student (used by the report-card header for profile fields)
router.get('/:schoolId/students/:studentId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  try {
    const [rows] = await req.db.execute(
      `SELECT st.*, c.class_name FROM students st JOIN classes c ON st.class_id = c.class_id
       WHERE st.school_id = ? AND st.student_id = ? LIMIT 1`,
      [req.params.schoolId, req.params.studentId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Student not found' });
    res.json({ student: rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Create a teacher, bursar or additional headteacher (only an active school manager).
router.post('/:schoolId/teachers', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { full_name, phone, email, role } = req.body;
  const cleanRole = (role || 'teacher').toLowerCase();
  if (!['teacher', 'bursar', 'head'].includes(cleanRole)) return res.status(400).json({ error: 'Invalid role. Must be teacher, bursar or head.' });
  if (!full_name || !phone) return res.status(400).json({ error: 'Name and phone required' });

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    if (cleanRole === 'head') await lockSchoolHeadteachers(conn, req.params.schoolId);
    const [existing] = await conn.execute('SELECT teacher_id FROM teachers WHERE school_id = ? AND phone = ? AND role = ? LIMIT 1', [req.params.schoolId, phone, cleanRole]);
    if (existing.length > 0) { await conn.rollback(); return res.status(409).json({ error: 'Phone already registered for this role' }); }
    if (email) {
      const [emailExisting] = await conn.execute('SELECT teacher_id FROM teachers WHERE school_id = ? AND email = ? AND role = ? LIMIT 1', [req.params.schoolId, email, cleanRole]);
      if (emailExisting.length > 0) { await conn.rollback(); return res.status(409).json({ error: 'Email already registered for this role' }); }
    }

    const teacherId = await nextTeacherId(conn);
    await conn.execute(
      'INSERT INTO teachers (teacher_id, full_name, phone, email, school_id, role) VALUES (?, ?, ?, ?, ?, ?)',
      [teacherId, full_name, phone, email || null, req.params.schoolId, cleanRole]
    );
    await ensureStaffIdentity(conn, {
      teacher_id: teacherId, full_name, phone, email: email || null,
      school_id: req.params.schoolId, role: cleanRole, active: 1
    });
    await conn.commit();
    res.json({ teacher_id: teacherId, full_name, phone, email: email || null, role: cleanRole });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

// Remove a school staff membership. History and the global staff identity are retained.
router.delete('/:schoolId/teachers/:teacherId', async (req, res) => {
  const manager = await requireSchoolManager(req, res);
  if (!manager) return;
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    await lockSchoolHeadteachers(conn, req.params.schoolId);
    const [rows] = await conn.execute(
      'SELECT role, active FROM teachers WHERE teacher_id = ? AND school_id = ? FOR UPDATE',
      [req.params.teacherId, req.params.schoolId]
    );
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Staff member not found in this school' });
    }
    if (rows[0].role === 'head' && Number(rows[0].active) === 1) {
      const [countRows] = await conn.execute(
        "SELECT COUNT(*) AS active_heads FROM teachers WHERE school_id = ? AND role = 'head' AND active = 1",
        [req.params.schoolId]
      );
      if (Number(countRows[0].active_heads) <= 1) {
        await conn.rollback();
        return res.status(409).json({ error: 'This school must always have at least one active headteacher. Appoint or activate another headteacher before removing this one.' });
      }
    }
    await conn.execute(
      'UPDATE teachers SET active = 0 WHERE teacher_id = ? AND school_id = ?',
      [req.params.teacherId, req.params.schoolId]
    );
    await syncTeacherIdentity(conn, req.params.teacherId);
    await conn.commit();
    res.json({ deleted: true, archived: true, membership_status: 'inactive' });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

// Change a staff member's active status and/or school role.
router.patch('/:schoolId/teachers/:teacherId', async (req, res) => {
  const manager = await requireSchoolManager(req, res);
  if (!manager) return;
  const { active } = req.body;
  const requestedRole = req.body.role === undefined ? undefined : String(req.body.role).toLowerCase();
  if (active === undefined && requestedRole === undefined) return res.status(400).json({ error: 'Nothing to update' });
  if (requestedRole !== undefined && !['teacher', 'bursar', 'head'].includes(requestedRole)) {
    return res.status(400).json({ error: 'Role must be teacher, bursar or head.' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    await lockSchoolHeadteachers(conn, req.params.schoolId);
    const [rows] = await conn.execute(
      'SELECT role, active FROM teachers WHERE teacher_id = ? AND school_id = ? FOR UPDATE',
      [req.params.teacherId, req.params.schoolId]
    );
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Staff member not found in this school' });
    }
    const current = rows[0];
    const nextRole = requestedRole === undefined ? current.role : requestedRole;
    const nextActive = active === undefined ? Number(current.active) : (active ? 1 : 0);
    const wasActiveHead = current.role === 'head' && Number(current.active) === 1;
    const remainsActiveHead = nextRole === 'head' && nextActive === 1;
    if (wasActiveHead && !remainsActiveHead) {
      const [countRows] = await conn.execute(
        "SELECT COUNT(*) AS active_heads FROM teachers WHERE school_id = ? AND role = 'head' AND active = 1",
        [req.params.schoolId]
      );
      if (Number(countRows[0].active_heads) <= 1) {
        await conn.rollback();
        return res.status(409).json({ error: 'This school must always have at least one active headteacher. Appoint or activate another headteacher before deactivating or changing this role.' });
      }
    }
    await conn.execute(
      'UPDATE teachers SET active = ?, role = ? WHERE teacher_id = ? AND school_id = ?',
      [nextActive, nextRole, req.params.teacherId, req.params.schoolId]
    );
    await syncTeacherIdentity(conn, req.params.teacherId);
    await conn.commit();
    res.json({ teacher_id: req.params.teacherId, active: nextActive, role: nextRole });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

// Create a class — only headteacher of the school may create classes
router.post('/:schoolId/classes', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { class_name, academic_year, stream, level_name } = req.body;
  const year = academic_year || new Date().getFullYear();
  // Compose name from level/stream when the UI sends a placeholder
  let name = (class_name && class_name !== 'auto') ? class_name : null;
  if (!name && level_name) name = stream ? `${level_name} - ${stream}` : level_name;
  if (!name) return res.status(400).json({ error: 'class_name or level_name required' });

  const [r] = await req.db.execute(
    'INSERT INTO classes (school_id, class_name, stream, level_name, academic_year) VALUES (?, ?, ?, ?, ?)',
    [req.params.schoolId, name, stream || null, level_name || null, year]
  );
  res.json({ class_id: r.insertId, class_name: name });
});

// Update a class — only headteacher
router.put('/:schoolId/classes/:classId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { class_name, stream, level_name, academic_year } = req.body;
  const fields = [];
  const params = [];
  if (stream !== undefined) { fields.push('stream = ?'); params.push(stream || null); }
  if (level_name !== undefined) {
    fields.push('level_name = ?'); params.push(level_name || null);
    // Keep the display name in sync with level/stream unless explicitly overridden
    if (!class_name && level_name) {
      fields.push('class_name = ?');
      params.push(stream ? `${level_name} - ${stream}` : level_name);
    }
  }
  if (class_name) { fields.push('class_name = ?'); params.push(class_name); }
  if (academic_year) { fields.push('academic_year = ?'); params.push(academic_year); }
  if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
  params.push(req.params.classId, req.params.schoolId);
  await req.db.execute(`UPDATE classes SET ${fields.join(', ')} WHERE class_id = ? AND school_id = ?`, params);
  const [saved] = await req.db.execute('SELECT class_id, class_name, stream, level_name, academic_year FROM classes WHERE class_id = ?', [req.params.classId]);
  res.json(saved[0]);
});

// Delete a class — only headteacher. Preserve exam history and report
// referential-integrity conflicts as a controlled client response.
router.delete('/:schoolId/classes/:classId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  try {
    const [classes] = await req.db.execute(
      'SELECT class_id FROM classes WHERE class_id = ? AND school_id = ? LIMIT 1',
      [req.params.classId, req.params.schoolId]
    );
    if (!classes.length) return res.status(404).json({ error: 'Class not found in this school.' });

    const [examSessions] = await req.db.execute(
      'SELECT COUNT(*) AS total FROM exam_sessions WHERE class_id = ?',
      [req.params.classId]
    );
    if (Number(examSessions[0].total) > 0) {
      return res.status(409).json({
        error: 'This class cannot be deleted because it has exam sessions. Keep the class to preserve its examination history.'
      });
    }

    await req.db.execute(
      'DELETE FROM classes WHERE class_id = ? AND school_id = ?',
      [req.params.classId, req.params.schoolId]
    );
    return res.json({ deleted: true });
  } catch (err) {
    if (err && err.code === 'ER_ROW_IS_REFERENCED_2') {
      return res.status(409).json({
        error: 'This class is already used by existing school records and cannot be deleted. Preserve those records and deactivate or rename the class instead.'
      });
    }
    console.error('[SCHOOL HEAD DELETE CLASS]', err);
    return res.status(500).json({ error: 'Unable to delete this class.' });
  }
});

// List streams for the school
router.get('/:schoolId/streams', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const [rows] = await req.db.execute(
    'SELECT stream_id, stream_name, display_order FROM school_streams WHERE school_id = ? ORDER BY display_order, stream_name',
    [req.params.schoolId]
  );
  res.json({ streams: rows });
});

// Add a stream — only headteacher
router.post('/:schoolId/streams', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const { stream_name } = req.body;
  if (!stream_name) return res.status(400).json({ error: 'stream_name required' });
  try {
    const [r] = await req.db.execute('INSERT INTO school_streams (school_id, stream_name) VALUES (?, ?)', [req.params.schoolId, stream_name]);
    res.json({ stream_id: r.insertId, stream_name });
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Stream already exists' });
    throw err;
  }
});

// Delete a stream — only headteacher
router.delete('/:schoolId/streams/:streamId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  await req.db.execute('DELETE FROM school_streams WHERE stream_id = ? AND school_id = ?', [req.params.streamId, req.params.schoolId]);
  res.json({ deleted: true });
});

// Create a single student — only headteacher. Optional parent_phone/parent_name links the parent.
router.post('/:schoolId/students', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { student_id, full_name, class_id, parent_phone, parent_name } = req.body;
  if (!full_name || !class_id) return res.status(400).json({ error: 'full_name, class_id required' });

  const [classes] = await req.db.execute(
    'SELECT class_id FROM classes WHERE class_id = ? AND school_id = ?',
    [class_id, req.params.schoolId]
  );
  if (!classes.length) return res.status(400).json({ error: 'Class not found for this school' });

  const finalStudentId = student_id || await generateUniqueId(req.db, 'STU', 'students', 'student_id');
  const normalizedParentPhone = normalizePhone(parent_phone);
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(
      'INSERT INTO students (student_id, full_name, class_id, school_id) VALUES (?, ?, ?, ?)',
      [finalStudentId, full_name, class_id, req.params.schoolId]
    );

    if (normalizedParentPhone) {
      // Create or reuse the global parent identity. The phone may already belong
      // to an account originally created through the parent national-ID import.
      await conn.execute(
        `INSERT IGNORE INTO parent_accounts (identity_key, canonical_parent_phone, full_name)
         VALUES (?, ?, ?)`,
        ['phone:' + normalizedParentPhone, normalizedParentPhone, parent_name || null]
      );
      const [accounts] = await conn.execute(
        'SELECT parent_account_id FROM parent_accounts WHERE canonical_parent_phone = ? LIMIT 1 FOR UPDATE',
        [normalizedParentPhone]
      );
      if (!accounts.length) throw new Error('Unable to create or locate the parent account.');
      const parentAccountId = accounts[0].parent_account_id;

      await conn.execute(
        `INSERT INTO parent_profiles (parent_phone, full_name, is_premium, parent_account_id)
         VALUES (?, ?, FALSE, ?)
         ON DUPLICATE KEY UPDATE
           full_name = COALESCE(NULLIF(VALUES(full_name), ''), full_name),
           parent_account_id = IF(parent_account_id IS NULL OR parent_account_id = VALUES(parent_account_id), VALUES(parent_account_id), parent_account_id)`,
        [normalizedParentPhone, parent_name || null, parentAccountId]
      );
      const [profiles] = await conn.execute(
        'SELECT parent_account_id FROM parent_profiles WHERE parent_phone = ? LIMIT 1 FOR UPDATE',
        [normalizedParentPhone]
      );
      if (!profiles.length || Number(profiles[0].parent_account_id) !== Number(parentAccountId)) {
        throw new Error('This phone number is already linked to a different parent profile.');
      }

      await conn.execute(
        `INSERT IGNORE INTO parent_account_contacts
           (parent_account_id, contact_type, contact_value, is_primary, verified_at)
         VALUES (?, 'phone', ?, 1, NULL)`,
        [parentAccountId, normalizedParentPhone]
      );
      await conn.execute(
        'INSERT IGNORE INTO student_parent_map (student_id, parent_phone) VALUES (?, ?)',
        [finalStudentId, normalizedParentPhone]
      );
      await conn.execute(
        `INSERT INTO parent_student_relationships
           (parent_account_id, student_id, school_id, relationship_type, status)
         VALUES (?, ?, ?, 'Parent/Guardian', 'active')
         ON DUPLICATE KEY UPDATE school_id = VALUES(school_id), status = 'active'`,
        [parentAccountId, finalStudentId, req.params.schoolId]
      );
    }

    await conn.commit();
    res.json({ student_id: finalStudentId, full_name, parent_phone: normalizedParentPhone || null });
  } catch (err) {
    await conn.rollback();
    if (err && err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Student ID already exists' });
    console.error('[SCHOOL HEAD CREATE STUDENT]', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// Update a student (head only)
router.put('/:schoolId/students/:studentId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { full_name, class_id, gender, date_of_birth, admission_number, nemis_number, admission_date,
          guardian_name, guardian_phone, guardian_relationship, guardian_email, primary_parent_account_id, enrollment_status, address,
          religion, nationality, medical_notes, special_needs, previous_school } = req.body;

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();

    if (class_id) {
      const [c] = await conn.execute(
        'SELECT class_id FROM classes WHERE class_id = ? AND school_id = ?',
        [class_id, req.params.schoolId]
      );
      if (c.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'Class not found for this school' });
      }
    }

    const fields = [], params = [];
    for (const [key, val] of Object.entries({
      full_name, class_id, gender, date_of_birth, admission_number, nemis_number, admission_date,
      guardian_name, guardian_phone, guardian_relationship, address,
      religion, nationality, medical_notes, special_needs, previous_school, enrollment_status
    })) {
      if (val !== undefined) { fields.push(`${key} = ?`); params.push(val); }
    }

    if (enrollment_status !== undefined && !['Active', 'Inactive'].includes(String(enrollment_status))) {
      await conn.rollback();
      return res.status(400).json({ error: "enrollment_status must be 'Active' or 'Inactive'." });
    }

    if (primary_parent_account_id !== undefined && primary_parent_account_id !== null && String(primary_parent_account_id).trim() !== '') {
      const accountId = Number(primary_parent_account_id);
      if (!Number.isSafeInteger(accountId) || accountId <= 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'Select a valid parent account.' });
      }
      const [studentRows] = await conn.execute(
        'SELECT student_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1 FOR UPDATE',
        [req.params.studentId, req.params.schoolId]
      );
      const [parentRows] = await conn.execute(
        'SELECT parent_account_id, canonical_parent_phone FROM parent_accounts WHERE parent_account_id = ? LIMIT 1 FOR UPDATE',
        [accountId]
      );
      if (!studentRows.length || !parentRows.length) {
        await conn.rollback();
        return res.status(404).json({ error: 'Student or selected parent account was not found in this school.' });
      }
      await conn.execute(
        'UPDATE parent_student_relationships SET is_primary = 0 WHERE student_id = ? AND school_id = ?',
        [req.params.studentId, req.params.schoolId]
      );
      await conn.execute(
        `INSERT INTO parent_student_relationships
           (parent_account_id, student_id, school_id, relationship_type, is_primary, status)
         VALUES (?, ?, ?, ?, 1, 'active')
         ON DUPLICATE KEY UPDATE relationship_type = VALUES(relationship_type), is_primary = 1, status = 'active'`,
        [accountId, req.params.studentId, req.params.schoolId, guardian_relationship || 'Parent/Guardian']
      );
      if (parentRows[0].canonical_parent_phone) {
        await conn.execute(
          'INSERT IGNORE INTO student_parent_map (student_id, parent_phone) VALUES (?, ?)',
          [req.params.studentId, parentRows[0].canonical_parent_phone]
        );
      }
    }

    if (guardian_email !== undefined) {
      const email = String(guardian_email || '').trim().toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        await conn.rollback();
        return res.status(400).json({ error: 'Enter a valid parent email address.' });
      }

      const [linked] = await conn.execute(
        `SELECT pa.parent_account_id
         FROM parent_student_relationships r
         JOIN parent_accounts pa ON pa.parent_account_id = r.parent_account_id
         JOIN students st ON st.student_id = r.student_id AND st.school_id = r.school_id
         WHERE r.student_id = ? AND r.school_id = ?
           AND r.status = 'active' AND r.is_primary = 1
         LIMIT 1 FOR UPDATE`,
        [req.params.studentId, req.params.schoolId]
      );
      if (!linked.length) {
        await conn.rollback();
        return res.status(409).json({
          error: 'This student has no primary linked parent account. Link the parent in Parents & Contacts before adding an email.'
        });
      }

      const parentAccountId = linked[0].parent_account_id;
      if (email) {
        const [owners] = await conn.execute(
          `SELECT parent_account_id FROM parent_account_contacts
           WHERE contact_type = 'email' AND LOWER(TRIM(contact_value)) = ?
             AND parent_account_id <> ? LIMIT 1`,
          [email, parentAccountId]
        );
        if (owners.length) {
          await conn.rollback();
          return res.status(409).json({ error: 'This email is already registered to another parent account.' });
        }
      }

      await conn.execute(
        'UPDATE parent_profiles SET email = ? WHERE parent_account_id = ?',
        [email || null, parentAccountId]
      );
      if (email) {
        const [existingContact] = await conn.execute(
          `SELECT contact_id FROM parent_account_contacts
           WHERE parent_account_id = ? AND contact_type = 'email'
           ORDER BY is_primary DESC, contact_id LIMIT 1 FOR UPDATE`,
          [parentAccountId]
        );
        if (existingContact.length) {
          await conn.execute(
            `UPDATE parent_account_contacts
             SET contact_value = ?, is_primary = 1, verified_at = NULL
             WHERE contact_id = ?`,
            [email, existingContact[0].contact_id]
          );
          await conn.execute(
            `DELETE FROM parent_account_contacts
             WHERE parent_account_id = ? AND contact_type = 'email' AND contact_id <> ?`,
            [parentAccountId, existingContact[0].contact_id]
          );
        } else {
          await conn.execute(
            `INSERT INTO parent_account_contacts
               (parent_account_id, contact_type, contact_value, is_primary, verified_at)
             VALUES (?, 'email', ?, 1, NULL)`,
            [parentAccountId, email]
          );
        }
      } else {
        await conn.execute(
          "DELETE FROM parent_account_contacts WHERE parent_account_id = ? AND contact_type = 'email'",
          [parentAccountId]
        );
      }
    }

    if (fields.length > 0) {
      params.push(req.params.studentId, req.params.schoolId);
      const [updated] = await conn.execute(
        `UPDATE students SET ${fields.join(', ')} WHERE student_id = ? AND school_id = ?`,
        params
      );
      if (!updated.affectedRows) {
        await conn.rollback();
        return res.status(404).json({ error: 'Student not found in this school.' });
      }
    } else if (guardian_email === undefined) {
      await conn.rollback();
      return res.status(400).json({ error: 'No fields to update' });
    }

    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    await conn.rollback();
    console.error('[SCHOOL HEAD UPDATE STUDENT]', err.message);
    res.status(500).json({ error: 'Unable to update student.' });
  } finally {
    conn.release();
  }
});

// Delete a student (head only)
router.delete('/:schoolId/students/:studentId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  try {
    await req.db.execute('DELETE FROM students WHERE student_id = ? AND school_id = ?', [req.params.studentId, req.params.schoolId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Promote selected students to a class (manual, per-class flow)
router.post('/:schoolId/students/promote', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { student_ids, to_class_id } = req.body;
  if (!Array.isArray(student_ids) || student_ids.length === 0 || !to_class_id) {
    return res.status(400).json({ error: 'student_ids and to_class_id required' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [c] = await conn.execute('SELECT class_id FROM classes WHERE class_id = ? AND school_id = ?', [to_class_id, req.params.schoolId]);
    if (c.length === 0) throw new Error('Target class not found for this school');

    for (const sid of student_ids) {
      const [s] = await conn.execute('SELECT class_id FROM students WHERE student_id = ? AND school_id = ?', [sid, req.params.schoolId]);
      if (s.length === 0) continue;
      await conn.execute('UPDATE students SET class_id = ? WHERE student_id = ?', [to_class_id, sid]);
      await conn.execute(
        "INSERT INTO promotion_history (student_id, from_class_id, to_class_id, action, performed_by) VALUES (?, ?, ?, 'Promoted', ?)",
        [sid, s[0].class_id ?? null, to_class_id, head.teacher_id]
      );
    }
    await conn.commit();
    res.json({ promoted: student_ids.length });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// Graduate selected students
router.post('/:schoolId/students/graduate', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { student_ids } = req.body;
  if (!Array.isArray(student_ids) || student_ids.length === 0) {
    return res.status(400).json({ error: 'student_ids required' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    for (const sid of student_ids) {
      const [s] = await conn.execute('SELECT class_id FROM students WHERE student_id = ? AND school_id = ?', [sid, req.params.schoolId]);
      if (s.length === 0) continue;
      await conn.execute("UPDATE students SET enrollment_status = 'Graduated' WHERE student_id = ?", [sid]);
      await conn.execute(
        "INSERT INTO promotion_history (student_id, from_class_id, to_class_id, action, performed_by) VALUES (?, ?, NULL, 'Graduated', ?)",
        [sid, s[0].class_id ?? null, head.teacher_id]
      );
    }
    await conn.commit();
    res.json({ graduated: student_ids.length });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// END OF YEAR CLOSE — promote every Active student up one class level; top level graduates.
router.post('/:schoolId/academic-year/close', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { from_year } = req.body || {};
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();

    const [classes] = await conn.execute(
      'SELECT class_id, class_name, stream, level_name, class_rank FROM classes WHERE school_id = ?',
      [req.params.schoolId]
    );

    const ORDER = ['PP1', 'PP2', 'Grade 1', 'Grade 2', 'Grade 3', 'Grade 4', 'Grade 5', 'Grade 6', 'Grade 7', 'Grade 8', 'Grade 9'];
    // Normalized lookup keys aligned with ORDER ("Pre-Primary" is a synonym of PP2)
    const KEYS = ['pp1', 'pp2', 'grade1', 'grade2', 'grade3', 'grade4', 'grade5', 'grade6', 'grade7', 'grade8', 'grade9'];
    const norm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const rankOf = c => {
      if (c.class_rank !== null && c.class_rank !== undefined) return Number(c.class_rank);
      const raw = c.level_name || String(c.class_name || '').split(/\s*-\s*/)[0];
      let key = norm(raw);
      if (key === 'preprimary') key = 'pp2';
      const i = KEYS.indexOf(key);
      return i >= 0 ? 100 + i : null;
    };

    const groups = [];
    for (const c of classes) {
      const r = rankOf(c);
      if (r === null) continue;
      let g = groups.find(x => x.rank === r);
      if (!g) { g = { rank: r, classes: [] }; groups.push(g); }
      g.classes.push(c);
    }
    groups.sort((a, b) => a.rank - b.rank);
    if (groups.length < 2) throw new Error('Need at least two class levels to run year-end close');

    const byId = {};
    classes.forEach(c => { byId[c.class_id] = c; });

    let promoted = 0, graduated = 0;
    const details = [];
    const note = `Year-end close${from_year ? ' ' + from_year : ''}`;

    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const ids = g.classes.map(c => c.class_id);
      const [students] = await conn.execute(
        `SELECT student_id, class_id FROM students WHERE school_id = ? AND enrollment_status = 'Active' AND class_id IN (${ids.map(() => '?').join(',')})`,
        [req.params.schoolId, ...ids]
      );
      if (students.length === 0) continue;
      const isLast = gi === groups.length - 1;
      const nextGroup = isLast ? null : groups[gi + 1];

      for (const s of students) {
        const src = byId[s.class_id];
        if (isLast || !nextGroup) {
          await conn.execute("UPDATE students SET enrollment_status = 'Graduated' WHERE student_id = ?", [s.student_id]);
          await conn.execute(
            "INSERT INTO promotion_history (student_id, from_class_id, to_class_id, action, performed_by, note) VALUES (?, ?, NULL, 'Graduated', ?, ?)",
            [s.student_id, s.class_id ?? null, head.teacher_id, note]
          );
          graduated++;
          details.push({ student_id: s.student_id, action: 'Graduated' });
        } else {
          const target =
            nextGroup.classes.find(c => src?.stream && c.stream && String(c.stream) === String(src.stream)) ||
            nextGroup.classes[0];
          await conn.execute('UPDATE students SET class_id = ? WHERE student_id = ?', [target.class_id, s.student_id]);
          await conn.execute(
            "INSERT INTO promotion_history (student_id, from_class_id, to_class_id, action, performed_by, note) VALUES (?, ?, ?, 'Promoted', ?, ?)",
            [s.student_id, s.class_id ?? null, target.class_id, head.teacher_id, note]
          );
          promoted++;
          details.push({ student_id: s.student_id, action: 'Promoted', to: target.class_name });
        }
      }
    }

    await conn.commit();
    res.json({ promoted, graduated, levels: groups.length, details });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// CSV Import Students — student and parent account IDs are generated by the backend.
// Columns: full_name,nemis_number,parent_name,parent_national_id,parent_phone,parent_email
// Parent National ID is the stable identity key; phone and email are optional.
router.post('/:schoolId/students/import', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;

  const { class_id, csv } = req.body;
  if (!class_id || !csv) return res.status(400).json({ error: 'class_id and csv required' });

  const [classRows] = await req.db.execute(
    'SELECT class_id FROM classes WHERE class_id = ? AND school_id = ?',
    [class_id, req.params.schoolId]
  );
  if (classRows.length === 0) return res.status(400).json({ error: 'Class not found for this school' });

  const nationalIdSecret = process.env.PARENT_NATIONAL_ID_SECRET;

  const normalizeParentPhone = value => {
    const entered = String(value || '').trim().replace(/[ -]/g, '');
    const phone = entered.startsWith('+') ? entered.slice(1) : entered;
    if (phone.length === 10 && phone[0] === '0' && ['1', '7'].includes(phone[1])) return '254' + phone.slice(1);
    if (phone.length === 9 && ['1', '7'].includes(phone[0])) return '254' + phone;
    if (phone.length === 12 && phone.startsWith('254') && ['1', '7'].includes(phone[3])) return phone;
    return '';
  };

  const parseCsv = input => {
    const rows = [];
    let row = [], field = '', quoted = false;
    const source = String(input).replace(/^\uFEFF/, '');
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (quoted) {
        if (ch === '"' && source[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
      } else if (ch === '"' && field.length === 0) quoted = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
      else field += ch;
    }
    if (quoted) throw new Error('CSV contains an unclosed quoted field');
    if (field.length || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
    return rows.filter(values => values.some(value => String(value || '').trim() !== ''));
  };

  let rows;
  try { rows = parseCsv(csv); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  if (!rows.length) return res.status(400).json({ error: 'CSV contains no student rows' });

  const header = rows[0].map(value => String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const hasHeader = header.includes('full_name') || header.includes('student_id') || header.includes('student');
  const legacyIdColumn = hasHeader && ['student_id', 'student'].includes(header[0]);
  const indexes = hasHeader ? {
    full_name: header.indexOf('full_name') >= 0 ? header.indexOf('full_name') : header.indexOf('student_name'),
    nemis_number: header.indexOf('nemis_number'),
    parent_name: header.indexOf('parent_name'),
    parent_national_id: header.indexOf('parent_national_id') >= 0 ? header.indexOf('parent_national_id') : header.indexOf('national_id'),
    parent_phone: header.indexOf('parent_phone'),
    parent_email: header.indexOf('parent_email') >= 0 ? header.indexOf('parent_email') : header.indexOf('email')
  } : { full_name: 0, nemis_number: 1, parent_name: 2, parent_national_id: 3, parent_phone: 4, parent_email: 5 };

  if (indexes.full_name < 0 || (hasHeader && indexes.parent_national_id < 0)) {
    return res.status(400).json({
      error: 'CSV header must include full_name and parent_national_id. Parent name is required when parent details are supplied; phone and email are optional.',
      expected_columns: ['full_name', 'nemis_number', 'parent_name', 'parent_national_id', 'parent_phone', 'parent_email']
    });
  }

  let imported = 0, errors = 0, parentsLinked = 0;
  const row_errors = [];
  for (let rowIndex = hasHeader ? 1 : 0; rowIndex < rows.length; rowIndex++) {
    const values = rows[rowIndex];
    const get = key => indexes[key] >= 0 ? String(values[indexes[key]] || '').trim() : '';
    const full_name = get('full_name');
    const nemis_number = get('nemis_number');
    const parent_name = get('parent_name');
    const nationalIdRaw = get('parent_national_id');
    const parentPhoneRaw = get('parent_phone');
    const parentEmail = get('parent_email').toLowerCase();
    const parent_phone = parentPhoneRaw ? normalizeParentPhone(parentPhoneRaw) : '';
    const nationalId = nationalIdRaw.replace(/[\s-]/g, '');

    if (!full_name) {
      errors++; row_errors.push({ row: rowIndex + 1, error: 'Student full_name is required' }); continue;
    }
    const hasParentData = !!(parent_name || nationalIdRaw || parentPhoneRaw || parentEmail);
    if (hasParentData && !nationalIdSecret) {
      errors++; row_errors.push({ row: rowIndex + 1, error: 'Parent identity matching is not configured on the server' }); continue;
    }
    if (hasParentData && (!parent_name || !/^\d{5,20}$/.test(nationalId) || (parentPhoneRaw && !parent_phone) || (parentEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail)))) {
      errors++;
      row_errors.push({ row: rowIndex + 1, error: 'Parent details require parent_name, a valid parent_national_id (5–20 digits), and valid phone/email addresses when supplied' });
      continue;
    }

    const connection = await req.db.getConnection();
    try {
      await connection.beginTransaction();
      const student_id = await generateUniqueId(connection, 'STU', 'students', 'student_id');
      await connection.execute(
        'INSERT INTO students (student_id, full_name, class_id, school_id, nemis_number) VALUES (?, ?, ?, ?, ?)',
        [student_id, full_name, class_id, req.params.schoolId, nemis_number || null]
      );

      if (hasParentData) {
        const nationalIdHash = crypto.createHmac('sha256', nationalIdSecret).update(nationalId, 'utf8').digest('hex');
        let [accounts] = await connection.execute(
          'SELECT parent_account_id, canonical_parent_phone, full_name FROM parent_accounts WHERE national_id_hash = ? LIMIT 1 FOR UPDATE',
          [nationalIdHash]
        );
        let parentAccountId;
        if (accounts.length) {
          const account = accounts[0];
          parentAccountId = account.parent_account_id;
          if (parent_phone && account.canonical_parent_phone && account.canonical_parent_phone !== parent_phone) {
            throw new Error('This National ID is already registered with a different phone number. Resolve the parent account before importing.');
          }
          if (parent_phone) {
            const [phoneOwner] = await connection.execute(
              'SELECT parent_account_id FROM parent_accounts WHERE canonical_parent_phone = ? AND parent_account_id <> ? LIMIT 1 FOR UPDATE',
              [parent_phone, parentAccountId]
            );
            if (phoneOwner.length) throw new Error('This phone number is already linked to a different parent account.');
            await connection.execute(
              'UPDATE parent_accounts SET canonical_parent_phone = ?, full_name = COALESCE(NULLIF(full_name, \'\'), ?) WHERE parent_account_id = ?',
              [parent_phone, parent_name, parentAccountId]
            );
          } else if (!account.full_name) {
            await connection.execute('UPDATE parent_accounts SET full_name = ? WHERE parent_account_id = ?', [parent_name, parentAccountId]);
          }
        } else {
          if (parent_phone) {
            const [phoneOwner] = await connection.execute(
              'SELECT parent_account_id FROM parent_accounts WHERE canonical_parent_phone = ? LIMIT 1 FOR UPDATE',
              [parent_phone]
            );
            if (phoneOwner.length) throw new Error('This phone number is already linked to a different parent account.');
          }
          const identityKey = 'national-id:' + nationalIdHash;
          const [created] = await connection.execute(
            'INSERT INTO parent_accounts (identity_key, canonical_parent_phone, full_name, national_id_hash) VALUES (?, ?, ?, ?)',
            [identityKey, parent_phone || null, parent_name, nationalIdHash]
          );
          parentAccountId = created.insertId;
        }

        if (parent_phone) {
          await connection.execute(
            'INSERT INTO parent_profiles (parent_phone, full_name, is_premium, parent_account_id) VALUES (?, ?, FALSE, ?) ON DUPLICATE KEY UPDATE full_name = COALESCE(NULLIF(VALUES(full_name), \'\'), full_name), parent_account_id = IF(parent_account_id IS NULL OR parent_account_id = VALUES(parent_account_id), VALUES(parent_account_id), parent_account_id)',
            [parent_phone, parent_name, parentAccountId]
          );
          const [profile] = await connection.execute('SELECT parent_account_id FROM parent_profiles WHERE parent_phone = ? FOR UPDATE', [parent_phone]);
          if (profile.length && profile[0].parent_account_id && Number(profile[0].parent_account_id) !== Number(parentAccountId)) {
            throw new Error('This phone number is already linked to a different parent profile.');
          }
          await connection.execute('INSERT IGNORE INTO student_parent_map (student_id, parent_phone) VALUES (?, ?)', [student_id, parent_phone]);
        }

        if (parentEmail) {
          const [emailOwner] = await connection.execute(
            `SELECT parent_account_id FROM parent_account_contacts
             WHERE contact_type = 'email' AND LOWER(TRIM(contact_value)) = ?
               AND parent_account_id <> ? LIMIT 1 FOR UPDATE`,
            [parentEmail, parentAccountId]
          );
          if (emailOwner.length) throw new Error('This email is already registered to another parent account.');

          await connection.execute(
            'UPDATE parent_profiles SET email = ? WHERE parent_account_id = ?',
            [parentEmail, parentAccountId]
          );
          const [existingEmail] = await connection.execute(
            "SELECT contact_id FROM parent_account_contacts WHERE parent_account_id = ? AND contact_type = 'email' ORDER BY is_primary DESC, contact_id LIMIT 1 FOR UPDATE",
            [parentAccountId]
          );
          if (existingEmail.length) {
            await connection.execute(
              'UPDATE parent_account_contacts SET verified_at = IF(LOWER(TRIM(contact_value)) = ?, verified_at, NULL), contact_value = ?, is_primary = 1 WHERE contact_id = ?',
              [parentEmail, parentEmail, existingEmail[0].contact_id]
            );
            await connection.execute(
              "DELETE FROM parent_account_contacts WHERE parent_account_id = ? AND contact_type = 'email' AND contact_id <> ?",
              [parentAccountId, existingEmail[0].contact_id]
            );
          } else {
            await connection.execute(
              "INSERT INTO parent_account_contacts (parent_account_id, contact_type, contact_value, is_primary, verified_at) VALUES (?, 'email', ?, 1, NULL)",
              [parentAccountId, parentEmail]
            );
          }
        }

        await connection.execute(
          'INSERT INTO parent_student_relationships (parent_account_id, student_id, school_id, relationship_type, status) VALUES (?, ?, ?, \'Parent/Guardian\', \'active\')',
          [parentAccountId, student_id, req.params.schoolId]
        );
        parentsLinked++;
      }

      await connection.commit();
      imported++;
    } catch (err) {
      await connection.rollback();
      errors++;
      row_errors.push({ row: rowIndex + 1, error: err.message || 'Unable to import this row' });
    } finally {
      connection.release();
    }
  }

  res.json({ imported, errors, parentsLinked, row_errors });
});

// Analytics — attendance summary per class for school head
router.get('/:schoolId/analytics/attendance', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const { days } = req.query;
  const period = parseInt(days) || 30;
  const [rows] = await req.db.execute(
    `SELECT a.attendance_date, a.status, COUNT(*) AS cnt
     FROM attendance_logs a
     JOIN students s ON a.student_id = s.student_id
     WHERE s.school_id = ? AND a.attendance_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
     GROUP BY a.attendance_date, a.status
     ORDER BY a.attendance_date`,
    [req.params.schoolId, period]
  );
  res.json({ analytics: rows });
});

// Broadcast WhatsApp message to all premium parents in the school
router.post('/:schoolId/broadcast', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: 'Message required' });
  const [parents] = await req.db.execute(
    `SELECT DISTINCT p.parent_phone, s.school_name
     FROM parent_profiles p
     JOIN student_parent_map m ON p.parent_phone = m.parent_phone
     JOIN students st ON m.student_id = st.student_id
     JOIN schools s ON st.school_id = s.school_id
     WHERE st.school_id = ? AND p.is_premium = TRUE AND (p.premium_expires_at IS NULL OR p.premium_expires_at >= NOW())`,
    [req.params.schoolId]
  );
  if (parents.length === 0) return res.json({ sent: 0, message: 'No premium parents found' });
  const { sendBroadcast } = require('../services/messaging');
  let sent = 0;
  for (const p of parents) {
    try {
      await sendBroadcast(p.parent_phone, p.school_name, message);
      sent++;
    } catch (e) {
      console.error(`[BROADCAST] Failed to ${p.parent_phone}: ${e.message}`);
    }
  }
  res.json({ sent, total: parents.length });
});

// Fee reminder — trigger WhatsApp fee reminder for a parent
router.post('/:schoolId/fee-reminder/:studentId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const [student] = await req.db.execute(
    `SELECT s.full_name FROM students s WHERE s.student_id = ? AND s.school_id = ?`,
    [req.params.studentId, req.params.schoolId]
  );
  if (student.length === 0) return res.status(404).json({ error: 'Student not found' });

  // Get total fee for the current term
  const currentTerm = `Term ${Math.ceil((new Date().getMonth() + 1) / 4)}`;
  const currentYear = new Date().getFullYear();
  const [fees] = await req.db.execute(
    `SELECT COALESCE(SUM(f.amount), 0) AS total FROM fee_structures f
     WHERE f.school_id = ? AND f.term = ? AND f.academic_year = ?`,
    [req.params.schoolId, currentTerm, currentYear]
  );
  // Get amount paid
  const [paid] = await req.db.execute(
    `SELECT COALESCE(SUM(amount), 0) AS paid FROM payment_ledger 
     WHERE student_reference = ? AND term = ? AND academic_year = ? AND reversed_at IS NULL`,
    [req.params.studentId, currentTerm, currentYear]
  );
  const total = fees[0]?.total || 0;
  const balance = total - paid[0].paid;

  const [parentRows] = await req.db.execute(
    `SELECT p.parent_phone FROM student_parent_map m
     JOIN parent_profiles p ON m.parent_phone = p.parent_phone
     WHERE m.student_id = ? AND p.is_premium = TRUE`,
    [req.params.studentId]
  );

  if (parentRows.length > 0) {
    const { sendFeeReminder } = require('../services/messaging');
    for (const p of parentRows) {
      sendFeeReminder(p.parent_phone, student[0].full_name, total.toString(), Math.max(0, balance).toString())
        .catch(e => console.error('[WA] Fee reminder failed:', e.message));
    }
    res.json({ sent: parentRows.length, student: student[0].full_name, balance: Math.max(0, balance) });
  } else {
    res.json({ sent: 0, message: 'No premium parent linked' });
  }
});

// ---------- Teacher ↔ Class assignments ----------
async function ensureAssignmentsTable(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS teacher_class_assignments (
    assignment_id INT PRIMARY KEY AUTO_INCREMENT,
    teacher_id    CHAR(9) NOT NULL,
    class_id      INT     NOT NULL,
    is_class_teacher TINYINT(1) NOT NULL DEFAULT 0,
    assigned_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_teacher_class (teacher_id, class_id),
    KEY idx_class_teacher (class_id, is_class_teacher),
    FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id),
    FOREIGN KEY (class_id)  REFERENCES classes(class_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [columns] = await db.query("SHOW COLUMNS FROM teacher_class_assignments LIKE 'is_class_teacher'");
  if (!columns.length) {
    await db.query('ALTER TABLE teacher_class_assignments ADD COLUMN is_class_teacher TINYINT(1) NOT NULL DEFAULT 0');
    await db.query('ALTER TABLE teacher_class_assignments ADD INDEX idx_class_teacher (class_id, is_class_teacher)');
  }
}

// List all assignments for the school (head only)
router.get('/:schoolId/assignments', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  try {
    await ensureAssignmentsTable(req.db);
    const [rows] = await req.db.execute(
      `SELECT a.assignment_id, a.teacher_id, a.class_id, a.is_class_teacher, t.full_name AS teacher_name, c.class_name, c.class_rank
       FROM teacher_class_assignments a
       JOIN teachers t ON a.teacher_id = t.teacher_id
       JOIN classes c ON a.class_id = c.class_id
       WHERE t.school_id = ?
       ORDER BY t.full_name, c.class_rank, c.class_name`,
      [req.params.schoolId]
    );
    res.json({ assignments: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Replace the class set for one teacher (head only)
router.put('/:schoolId/assignments/:teacherId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  try {
    await ensureAssignmentsTable(req.db);
    const ids = Array.isArray(req.body.class_ids) ? [...new Set(req.body.class_ids.map(Number).filter(Number.isInteger).filter(id => id > 0))] : [];
    const classTeacherIds = Array.isArray(req.body.class_teacher_class_ids)
      ? [...new Set(req.body.class_teacher_class_ids.map(Number).filter(Number.isInteger).filter(id => id > 0))]
      : [];
    if (classTeacherIds.some(id => !ids.includes(id))) {
      return res.status(400).json({ error: 'A class teacher designation must belong to a class assigned to this teacher.' });
    }
    // Teacher must belong to this school
    const [t] = await req.db.execute('SELECT teacher_id, role FROM teachers WHERE teacher_id = ? AND school_id = ?', [req.params.teacherId, req.params.schoolId]);
    if (t.length === 0) return res.status(404).json({ error: 'Teacher not found in this school' });
    if (classTeacherIds.length && t[0].role !== 'teacher') {
      return res.status(400).json({ error: 'Only a staff member with the Teacher role can be designated as a class teacher.' });
    }
    // Classes must belong to this school
    if (ids.length > 0) {
      const [c] = await req.db.execute(
        `SELECT COUNT(*) AS n FROM classes WHERE school_id = ? AND class_id IN (${ids.map(() => '?').join(',')})`,
        [req.params.schoolId, ...ids]
      );
      if (c[0].n !== ids.length) return res.status(400).json({ error: 'One or more classes do not belong to this school' });
    }
    const conn = await req.db.getConnection();
    try {
      await conn.beginTransaction();
      // Remove this teacher's previous class assignments. Other teachers' assignments remain untouched.
      await conn.execute('DELETE FROM teacher_class_assignments WHERE teacher_id = ?', [req.params.teacherId]);
      for (const cid of ids) {
        await conn.execute(
          'INSERT INTO teacher_class_assignments (teacher_id, class_id, is_class_teacher) VALUES (?, ?, 0)',
          [req.params.teacherId, cid]
        );
      }
      // Clear any previous designation for these classes, then assign the selected teacher.
      // This enforces one designated class teacher per class across the school.
      if (classTeacherIds.length) {
        await conn.execute(
          `UPDATE teacher_class_assignments SET is_class_teacher = 0
           WHERE class_id IN (${classTeacherIds.map(() => '?').join(',')})`,
          classTeacherIds
        );
        await conn.execute(
          `UPDATE teacher_class_assignments SET is_class_teacher = 1
           WHERE teacher_id = ? AND class_id IN (${classTeacherIds.map(() => '?').join(',')})`,
          [req.params.teacherId, ...classTeacherIds]
        );
      }
      await conn.commit();
    } catch (e) { await conn.rollback(); throw e; }
    finally { conn.release(); }
    res.json({ success: true, teacher_id: req.params.teacherId, class_ids: ids });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The signed-in staff member's own assigned classes (teacher or head).
// Resolve the session through its explicit school membership; never fall back
// to an unscoped phone/email match.
router.get('/:schoolId/my-classes', async (req, res) => {
  try {
    const session = await readSession(req);
    if (!session) return res.status(401).json({ error: 'Session not verified or expired' });
    const me = await resolveStaff(req.db, session);
    if (!me || me.school_id !== req.params.schoolId) {
      return res.status(403).json({ error: 'An active membership in this school is required' });
    }

    await ensureAssignmentsTable(req.db);
    let rows;
    if (me.role === 'head' || me.role === 'school_admin') {
      [rows] = await req.db.execute(
        'SELECT class_id, class_name, stream, level_name, academic_year, class_rank FROM classes WHERE school_id = ? ORDER BY class_rank, class_name',
        [req.params.schoolId]
      );
      return res.json({ role: me.role, classes: rows });
    }
    [rows] = await req.db.execute(
      `SELECT c.class_id, c.class_name, c.stream, c.level_name, c.academic_year, c.class_rank
       FROM teacher_class_assignments a
       JOIN classes c ON c.class_id = a.class_id AND c.school_id = ?
       WHERE a.teacher_id = ? ORDER BY c.class_rank, c.class_name`,
      [req.params.schoolId, me.teacher_id]
    );
    res.json({ role: me.role, classes: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;


// ─── School Terms ─────────────────────────────────────────────────────────────
// GET  /:schoolId/terms        — list all terms (any authenticated staff)
// POST /:schoolId/terms        — create a term (head only)
// PUT  /:schoolId/terms/:id    — update a term (head only)
// DELETE /:schoolId/terms/:id  — delete a term (head only)

router.get('/:schoolId/terms', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  try {
    const [rows] = await req.db.execute(
      'SELECT id AS term_id, term_name, start_date, end_date, academic_year FROM school_terms WHERE school_id = ? ORDER BY academic_year DESC, start_date ASC',
      [req.params.schoolId]
    );
    res.json({ terms: rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/:schoolId/terms', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const { term_name, start_date, end_date, academic_year } = req.body;
  if (!term_name || !start_date || !end_date || !academic_year) {
    return res.status(400).json({ error: 'term_name, start_date, end_date, academic_year are all required' });
  }
  if (new Date(end_date) <= new Date(start_date)) {
    return res.status(400).json({ error: 'end_date must be after start_date' });
  }
  try {
    const [r] = await req.db.execute(
      'INSERT INTO school_terms (school_id, term_name, start_date, end_date, academic_year) VALUES (?, ?, ?, ?, ?)',
      [req.params.schoolId, term_name, start_date, end_date, parseInt(academic_year)]
    );
    res.json({ term_id: r.insertId, term_name, start_date, end_date, academic_year: parseInt(academic_year) });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A term with these dates already exists' });
    res.status(500).json({ error: err.message });
  }
});

router.put('/:schoolId/terms/:termId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  const { term_name, start_date, end_date, academic_year } = req.body;
  const fields = [], params = [];
  if (term_name)    { fields.push('term_name = ?');    params.push(term_name); }
  if (start_date)   { fields.push('start_date = ?');   params.push(start_date); }
  if (end_date)     { fields.push('end_date = ?');     params.push(end_date); }
  if (academic_year){ fields.push('academic_year = ?');params.push(parseInt(academic_year)); }
  if (fields.length === 0) return res.status(400).json({ error: 'Nothing to update' });
  if (start_date && end_date && new Date(end_date) <= new Date(start_date)) {
    return res.status(400).json({ error: 'end_date must be after start_date' });
  }
  params.push(req.params.termId, req.params.schoolId);
  try {
    await req.db.execute(`UPDATE school_terms SET ${fields.join(', ')} WHERE id = ? AND school_id = ?`, params);
    const [saved] = await req.db.execute(
      'SELECT id AS term_id, term_name, start_date, end_date, academic_year FROM school_terms WHERE id = ?',
      [req.params.termId]
    );
    res.json(saved[0] || {});
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/:schoolId/terms/:termId', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  try {
    await req.db.execute('DELETE FROM school_terms WHERE id = ? AND school_id = ?', [req.params.termId, req.params.schoolId]);
    res.json({ deleted: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// ─── Year-End Status ──────────────────────────────────────────────────────────
// GET /:schoolId/year-end-status
// Returns whether the final term has ended AND year-end close has not yet run
// for that year. Used by the headteacher dashboard to show a promotion reminder.

router.get('/:schoolId/year-end-status', async (req, res) => {
  const head = await requireSchoolManager(req, res);
  if (!head) return;
  try {
    const schoolId = req.params.schoolId;
    const today = new Date();
    const todayStr = today.toISOString().slice(0, 10);

    // Find the most recent academic year that has a Term 3 (or highest term) whose
    // end_date has already passed.
    const [termRows] = await req.db.execute(
      `SELECT academic_year, term_name, end_date
       FROM school_terms
       WHERE school_id = ? AND end_date < ?
       ORDER BY academic_year DESC, end_date DESC
       LIMIT 10`,
      [schoolId, todayStr]
    );

    if (termRows.length === 0) {
      return res.json({ needs_close: false });
    }

    // Group by year and check if the latest ended term is the last term of its year
    const yearMap = {};
    for (const row of termRows) {
      const y = Number(row.academic_year);
      if (!yearMap[y]) yearMap[y] = [];
      yearMap[y].push(row);
    }

    // Find all terms per year to know which is the last one
    const years = Object.keys(yearMap).map(Number).sort((a, b) => b - a);
    let triggerYear = null;
    let lastTermEnd = null;

    for (const year of years) {
      // Get ALL terms for this year to determine the last one
      const [allTerms] = await req.db.execute(
        'SELECT term_name, end_date FROM school_terms WHERE school_id = ? AND academic_year = ? ORDER BY end_date ASC',
        [schoolId, year]
      );
      if (allTerms.length === 0) continue;

      const lastTerm = allTerms[allTerms.length - 1];
      const lastEnd = new Date(lastTerm.end_date);

      // Only flag if the last term of the year ended more than 1 day ago
      // (give 1 day buffer so it doesn't fire on the final day itself)
      if (lastEnd < today && (today - lastEnd) > 86400000) {
        triggerYear = year;
        lastTermEnd = lastTerm.end_date;
        break;
      }
    }

    if (!triggerYear) return res.json({ needs_close: false });

    // Check if year-end close was already run for this year by looking at
    // promotion_history for records dated after the last term ended
    const [promoRows] = await req.db.execute(
      `SELECT COUNT(*) AS cnt
       FROM promotion_history ph
       JOIN students s ON ph.student_id = s.student_id
       WHERE s.school_id = ? AND ph.note LIKE ?`,
      [schoolId, `Year-end close ${triggerYear}%`]
    );

    const alreadyRun = (promoRows[0]?.cnt || 0) > 0;

    // Also check if there are any active students left to promote (in case all graduated)
    const [activeRows] = await req.db.execute(
      "SELECT COUNT(*) AS cnt FROM students WHERE school_id = ? AND enrollment_status = 'Active'",
      [schoolId]
    );
    const hasActiveStudents = (activeRows[0]?.cnt || 0) > 0;

    return res.json({
      needs_close: !alreadyRun && hasActiveStudents,
      year: triggerYear,
      last_term_ended: lastTermEnd,
      already_run: alreadyRun
    });
  } catch (err) {
    console.error('[YEAR-END-STATUS]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── HEADTEACHER TERMS & CONDITIONS ───────────────────────────────────────────

// GET /api/school-head/:schoolId/terms/headteacher
// Returns the current T&C content plus whether the current headteacher has accepted it.
router.get('/:schoolId/terms/headteacher', async (req, res) => {
  try {
    const head = await requireHead(req, res);
    if (!head) return;

    const termsModule = require('../terms/headteacher');
    const { TERMS } = termsModule;

    // Ensure acceptance table exists (idempotent)
    await req.db.execute(`CREATE TABLE IF NOT EXISTS terms_acceptance (
      teacher_id VARCHAR(40) NOT NULL,
      accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ip_address VARCHAR(45) NULL,
      PRIMARY KEY (teacher_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    const [accRows] = await req.db.execute(
      'SELECT accepted_at FROM terms_acceptance WHERE teacher_id = ?',
      [head.teacher_id]
    );

    res.json({
      version: TERMS.version,
      effective_date: TERMS.effective_date,
      title: 'Headteacher Terms & Conditions',
      accepted: accRows.length > 0,
      accepted_at: accRows.length > 0 ? accRows[0].accepted_at : null,
      sections: TERMS.sections
    });
  } catch (err) {
    console.error('[TERMS-GET]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/school-head/:schoolId/terms/accept
// Records the headteacher's (one-time) acceptance and emails a copy (with CC).
router.post('/:schoolId/terms/accept', async (req, res) => {
  try {
    const head = await requireHead(req, res);
    if (!head) return;

    const termsModule = require('../terms/headteacher');
    const { TERMS } = termsModule;

    // Ensure acceptance table exists (idempotent)
    await req.db.execute(`CREATE TABLE IF NOT EXISTS terms_acceptance (
      teacher_id VARCHAR(40) NOT NULL,
      accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ip_address VARCHAR(45) NULL,
      PRIMARY KEY (teacher_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    // Record acceptance (idempotent — re-accepting just refreshes nothing, PK prevents dupes)
    await req.db.execute(
      `INSERT INTO terms_acceptance (teacher_id, accepted_at, ip_address)
       VALUES (?, NOW(), ?)
       ON DUPLICATE KEY UPDATE accepted_at = accepted_at`,
      [head.teacher_id, req.ip]
    );

    // Fetch headteacher + school details for the email
    const [teacherRows] = await req.db.execute(
      'SELECT full_name, email, phone FROM teachers WHERE teacher_id = ?',
      [head.teacher_id]
    );
    const [schoolRows] = await req.db.execute(
      'SELECT school_name FROM schools WHERE school_id = ?',
      [head.school_id]
    );
    const headteacher = teacherRows[0] || {};
    const school = schoolRows[0] || {};

    const acceptanceEmail = termsModule.buildAcceptanceEmail({
      headteacherName: headteacher.full_name || headteacher.email || 'School Head',
      schoolName: school.school_name || 'your school',
      acceptedAt: new Date().toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })
    });
    const { html, text } = acceptanceEmail;
    const cc = (process.env.TERMS_ACCEPTANCE_CC || TERMS.support_email).split(',').map(e => e.trim()).filter(Boolean);

    const emailResult = await (async () => {
      try {
        const messaging = require('../services/messaging');
        if (!messaging.sendTermsAcceptanceEmail) return null;
        return await messaging.sendTermsAcceptanceEmail({
          db: req.db,
          productName: TERMS.product_name,
          termsVersion: TERMS.version,
          to: headteacher.email,
          cc,
          subject: `Accepted: Headteacher Terms & Conditions — ${TERMS.product_name} (v${TERMS.version})`,
          html,
          text
        });
      } catch (e) {
        console.error('[TERMS-EMAIL]', e.message);
        return { error: e.message };
      }
    })();

    res.json({
      success: true,
      version: TERMS.version,
      accepted_at: new Date(),
      email_sent: Boolean(emailResult && emailResult.status === 'sent'),
      email_status: emailResult ? emailResult.status : 'not_configured',
      email_receipt: emailResult && emailResult.id ? emailResult.id : undefined,
      emailed_to: headteacher.email,
      cc
    });
  } catch (err) {
    console.error('[TERMS-ACCEPT]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/school-head/:schoolId/terms/status
// Lightweight check used by the frontend login gate.
router.get('/:schoolId/terms/status', async (req, res) => {
  try {
    const head = await requireHead(req, res);
    if (!head) return;

    const { TERMS } = require('../terms/headteacher');
    await req.db.execute(`CREATE TABLE IF NOT EXISTS terms_acceptance (
      teacher_id VARCHAR(40) NOT NULL,
      version VARCHAR(20) NOT NULL,
      accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ip_address VARCHAR(45) NULL,
      PRIMARY KEY (teacher_id, version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

    const [rows] = await req.db.execute(
      'SELECT accepted_at FROM terms_acceptance WHERE teacher_id = ?',
      [head.teacher_id]
    );
    res.json({ version: TERMS.version, accepted: rows.length > 0, accepted_at: rows[0]?.accepted_at || null });
  } catch (err) {
    console.error('[TERMS-STATUS]', err.message);
    res.status(500).json({ error: err.message });
  }
});
