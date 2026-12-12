const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const router = express.Router();
const { requireStaffSession } = require('../lib/staffAuth');
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const STAFF_LOGIN_ROLES = ['teacher', 'head', 'bursar', 'school_admin'];

const { normalizeEmail, findSchoolMembership } = require('../lib/identity');

// Staff login is email-first. School membership and role are resolved only
// after the email OTP has been verified.
async function findStaffMembershipsByContact(db, { email }) {
  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) return [];

  const [rows] = await db.execute(
    `SELECT t.teacher_id, t.staff_account_id, t.school_id, t.role, t.active,
            m.membership_id, m.status AS membership_status,
            s.school_name
     FROM teachers t
     JOIN teacher_school_memberships m
       ON m.teacher_id = t.teacher_id
      AND m.school_id = t.school_id
      AND m.staff_account_id = t.staff_account_id
      AND m.role = t.role
     LEFT JOIN schools s ON s.school_id = t.school_id
     WHERE LOWER(TRIM(t.email)) = ?
       AND t.active = 1 AND m.status = 'active'
     ORDER BY s.school_name, t.school_id, t.role`,
    [normalizedEmail]
  );

  return rows;
}

router.post('/request-otp', wrap(async (req, res) => {
  const email = normalizeEmail(req.body.email);
  if (!email) return res.status(400).json({ error: 'Enter your registered email address' });

  // Do not disclose school memberships or roles before email ownership is verified.
  const [known] = await req.db.execute(
    'SELECT teacher_id FROM teachers WHERE LOWER(TRIM(email)) = ? AND active = 1 LIMIT 1',
    [email]
  );
  if (!known.length) return res.status(404).json({ error: 'No active staff account was found for that email address' });

  const code = crypto.randomInt(1000, 10000).toString();
  const sessionId = crypto.randomBytes(32).toString('hex');
  await req.db.execute(
    `INSERT INTO otp_sessions
       (session_id, phone, email, code, expires_at, verified, teacher_id)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE), FALSE, '')`,
    [sessionId, '', email, code]
  );

  try {
    const messaging = require('../services/messaging');
    if (messaging.sendEmailOtp) await messaging.sendEmailOtp(email, code, req.db);
    else throw new Error('Email OTP delivery is not configured');
  } catch (err) {
    console.error('[STAFF OTP] Delivery failed:', err.message);
    await req.db.execute('DELETE FROM otp_sessions WHERE session_id = ?', [sessionId]);
    return res.status(503).json({ error: 'Unable to send the verification code. Please try again.' });
  }

  res.json({ session_id: sessionId, message: 'OTP sent' });
}));

router.post('/verify-otp', wrap(async (req, res) => {
  const sessionId = String(req.body.session_id || '').trim();
  const code = String(req.body.code || '').trim();
  if (!sessionId || !code) return res.status(400).json({ error: 'Missing session_id or code' });
  if (!/^\d{4}$/.test(code)) {
    return res.status(400).json({ error: 'Enter the four-digit verification code' });
  }

  const [sessions] = await req.db.execute(
    `SELECT phone, email
     FROM otp_sessions
     WHERE session_id = ? AND code = ? AND expires_at > NOW() AND verified = FALSE
     LIMIT 1`,
    [sessionId, code]
  );
  if (!sessions.length) {
    const [expired] = await req.db.execute(
      'SELECT session_id FROM otp_sessions WHERE session_id = ? AND code = ? AND verified = FALSE LIMIT 1',
      [sessionId, code]
    );
    return res.status(expired.length ? 410 : 401).json({
      error: expired.length ? 'Code expired - request a new one' : 'Invalid or expired code'
    });
  }

  const session = sessions[0];
  const memberships = await findStaffMembershipsByContact(req.db, session);
  if (!memberships.length) return res.status(404).json({ error: 'No active school membership is linked to this verified contact' });

  // If this verified email maps to exactly one active staff membership,
  // bind that unambiguous school and role immediately. Multiple memberships
  // remain unbound until the user explicitly selects a school.
  if (memberships.length === 1) {
    const membership = memberships[0];
    await req.db.execute(
      `UPDATE otp_sessions
       SET verified = TRUE, teacher_id = ?, school_id = ?, login_role = ?,
           expires_at = DATE_ADD(NOW(), INTERVAL 4 HOUR)
       WHERE session_id = ? AND verified = FALSE`,
      [membership.teacher_id, membership.school_id, membership.role, sessionId]
    );
  } else {
    await req.db.execute(
      'UPDATE otp_sessions SET verified = TRUE, expires_at = DATE_ADD(NOW(), INTERVAL 10 MINUTE) WHERE session_id = ? AND verified = FALSE',
      [sessionId]
    );
  }

  const schoolsById = new Map();
  for (const membership of memberships) {
    const key = String(membership.school_id);
    if (!schoolsById.has(key)) {
      schoolsById.set(key, {
        school_id: membership.school_id,
        school_name: membership.school_name || 'School',
        roles: []
      });
    }
    const school = schoolsById.get(key);
    if (!school.roles.includes(membership.role)) school.roles.push(membership.role);
  }

  res.json({
    verified: true,
    session_id: sessionId,
    schools: Array.from(schoolsById.values())
  });
}));

router.post('/select-school', wrap(async (req, res) => {
  const sessionId = String(req.body.session_id || '').trim();
  const schoolId = String(req.body.school_id || '').trim();
  if (!sessionId || !schoolId) return res.status(400).json({ error: 'Verification session and school are required' });

  const [sessions] = await req.db.execute(
    `SELECT phone, email, teacher_id, school_id, login_role
     FROM otp_sessions
     WHERE session_id = ? AND verified = TRUE AND expires_at > NOW()
     LIMIT 1`,
    [sessionId]
  );
  if (!sessions.length) return res.status(401).json({ error: 'Your verification session has expired. Request a new OTP.' });

  const session = sessions[0];
  const memberships = await findStaffMembershipsByContact(req.db, session);
  const schoolMemberships = memberships.filter(row => String(row.school_id) === schoolId);
  if (!schoolMemberships.length) return res.status(403).json({ error: 'This school is not linked to the verified account' });
  if (schoolMemberships.length > 1) {
    return res.status(409).json({ error: 'More than one active staff record uses this email in the selected school. Ask the school administrator to reconcile the staff records.' });
  }
  const membership = schoolMemberships[0];

  // A session may already contain the teacher_id (legacy sessions or the
  // single-membership fast path). Never let school selection change an
  // identity that conflicts with the verified contact or an existing binding.
  if ((session.teacher_id && session.teacher_id !== membership.teacher_id) ||
      (session.school_id && session.school_id !== membership.school_id) ||
      (session.login_role && session.login_role !== membership.role)) {
    return res.status(409).json({ error: 'This verification session is already linked to a different staff membership. Request a new OTP.' });
  }

  // Complete any missing identity fields, or safely repeat the same selection.
  await req.db.execute(
    `UPDATE otp_sessions
     SET teacher_id = ?, school_id = ?, login_role = ?,
         expires_at = DATE_ADD(NOW(), INTERVAL 4 HOUR)
     WHERE session_id = ? AND verified = TRUE AND expires_at > NOW()
       AND (teacher_id = ? OR teacher_id = '' OR teacher_id IS NULL)
       AND (school_id = ? OR school_id = '' OR school_id IS NULL)
       AND (login_role = ? OR login_role = '' OR login_role IS NULL)`,
    [membership.teacher_id, membership.school_id, membership.role, sessionId,
     membership.teacher_id, membership.school_id, membership.role]
  );

  const [boundSessions] = await req.db.execute(
    `SELECT teacher_id, school_id, login_role
     FROM otp_sessions
     WHERE session_id = ? AND verified = TRUE AND expires_at > NOW()
     LIMIT 1`,
    [sessionId]
  );
  const bound = boundSessions[0];
  if (!bound || bound.teacher_id !== membership.teacher_id ||
      bound.school_id !== membership.school_id || bound.login_role !== membership.role) {
    return res.status(409).json({ error: 'The school selection could not be applied to this verification session. Request a new OTP.' });
  }

  let terms = null;
  if (membership.role === 'head') {
    try {
      const { TERMS } = require('../terms/headteacher');
      await req.db.execute(`CREATE TABLE IF NOT EXISTS terms_acceptance (
        teacher_id VARCHAR(40) NOT NULL,
        accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ip_address VARCHAR(45) NULL,
        PRIMARY KEY (teacher_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const [termsRows] = await req.db.execute(
        'SELECT accepted_at FROM terms_acceptance WHERE teacher_id = ?',
        [membership.teacher_id]
      );
      terms = {
        required: true,
        version: TERMS.version,
        accepted: termsRows.length > 0,
        accepted_at: termsRows.length ? termsRows[0].accepted_at : null
      };
    } catch (err) {
      console.error('[TERMS] Failed to read acceptance status:', err.message);
    }
  }

  res.json({
    teacher_id: membership.teacher_id,
    staff_account_id: membership.staff_account_id || null,
    membership_id: membership.membership_id || null,
    school_id: membership.school_id,
    role: membership.role,
    session_id: sessionId,
    verified: true,
    terms
  });
}));

// Google sign-in is also school-scoped; an email alone never selects a school.
router.post('/auth/google', wrap(async (req, res) => {
  const { id_token } = req.body;
  const schoolId = String(req.body.school_id || '').trim();
  const role = String(req.body.role || '').toLowerCase();
  const googleClientId = process.env.GOOGLE_CLIENT_ID || '';
  if (!schoolId) return res.status(400).json({ error: 'Select a school before signing in', code: 'SCHOOL_REQUIRED' });
  if (!STAFF_LOGIN_ROLES.includes(role)) return res.status(400).json({ error: 'Valid role required' });
  if (!id_token) return res.status(400).json({ error: 'Missing id_token' });
  if (!googleClientId) return res.status(503).json({ error: 'Google OAuth not configured on server' });

  try {
    const response = await axios.get('https://oauth2.googleapis.com/tokeninfo', { params: { id_token } });
    const email = normalizeEmail(response.data.email);
    const emailVerified = response.data.email_verified === 'true' || response.data.email_verified === true;
    if (!emailVerified) return res.status(401).json({ error: 'Google account not verified' });

    const found = await findSchoolMembership(req.db, { schoolId, role, email });
    if (found.ambiguous) return res.status(409).json({ error: 'Staff membership is ambiguous for this school' });
    if (!found.membership) return res.status(404).json({ error: 'No staff membership for this school and Google account' });
    if (found.inactive) return res.status(403).json({ error: 'Your membership is inactive' });

    const teacher = found.membership;
    const sessionId = crypto.randomBytes(32).toString('hex');
    await req.db.execute(
      `INSERT INTO otp_sessions
        (session_id, phone, email, code, expires_at, verified, teacher_id)
       VALUES (?, '', ?, '0000', DATE_ADD(NOW(), INTERVAL 4 HOUR), TRUE, ?)`,
      [sessionId, email, teacher.teacher_id]
    );
    res.json({
      teacher_id: teacher.teacher_id,
      staff_account_id: teacher.staff_account_id || null,
      membership_id: teacher.membership_id || null,
      school_id: teacher.school_id,
      role: teacher.role,
      session_id: sessionId,
      verified: true
    });
  } catch (err) {
    console.error('Google token verification failed:', err.message);
    return res.status(401).json({ error: 'Invalid Google token' });
  }
}));

router.post('/auth/google/dev', wrap(async (req, res) => {
  if (process.env.NODE_ENV === 'production') return res.status(403).json({ error: 'Dev endpoint disabled in production' });
  const email = normalizeEmail(req.body.email);
  const schoolId = String(req.body.school_id || '').trim();
  const role = String(req.body.role || '').toLowerCase();
  if (!email || !schoolId || !STAFF_LOGIN_ROLES.includes(role)) {
    return res.status(400).json({ error: 'Email, school_id and valid role are required' });
  }

  const found = await findSchoolMembership(req.db, { schoolId, role, email });
  if (found.ambiguous) return res.status(409).json({ error: 'Staff membership is ambiguous for this school' });
  if (!found.membership) return res.status(404).json({ error: 'Teacher not found in selected school' });
  if (found.inactive) return res.status(403).json({ error: 'Your membership is inactive' });

  const teacher = found.membership;
  const sessionId = crypto.randomBytes(32).toString('hex');
  await req.db.execute(
    `INSERT INTO otp_sessions
      (session_id, phone, email, code, expires_at, verified, teacher_id)
     VALUES (?, '', ?, '0000', DATE_ADD(NOW(), INTERVAL 4 HOUR), TRUE, ?)`,
    [sessionId, email, teacher.teacher_id]
  );
  res.json({
    teacher_id: teacher.teacher_id,
    staff_account_id: teacher.staff_account_id || null,
    membership_id: teacher.membership_id || null,
    school_id: teacher.school_id,
    role: teacher.role,
    session_id: sessionId,
    verified: true
  });
}));

// Teacher's own PNG signature. Identity is derived from the verified staff session.
async function ensureTeacherSignaturesTable(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS teacher_signatures (
    teacher_id CHAR(9) NOT NULL PRIMARY KEY,
    school_id VARCHAR(40) NOT NULL,
    signature_png MEDIUMBLOB NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_teacher_signatures_school (school_id),
    CONSTRAINT fk_teacher_signatures_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

router.get('/signature', requireStaffSession, wrap(async (req, res) => {
  if (req.staff.role !== 'teacher') return res.status(403).json({ error: 'Only teachers can manage a teacher signature.' });
  await ensureTeacherSignaturesTable(req.db);
  const [rows] = await req.db.execute(
    'SELECT signature_png, updated_at FROM teacher_signatures WHERE teacher_id = ? AND school_id = ? LIMIT 1',
    [req.staff.teacher_id, req.staff.school_id]
  );
  const row = rows[0];
  res.json({
    signature_data_url: row ? 'data:image/png;base64,' + Buffer.from(row.signature_png).toString('base64') : null,
    updated_at: row ? row.updated_at : null
  });
}));

router.post('/signature', requireStaffSession, (req, res, next) => {
  const raw = express.raw({ type: 'application/octet-stream', limit: 512 * 1024 });
  raw(req, res, error => error ? next(error) : next());
}, wrap(async (req, res) => {
  if (req.staff.role !== 'teacher') return res.status(403).json({ error: 'Only teachers can upload a teacher signature.' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 8) return res.status(400).json({ error: 'Select a PNG signature image.' });
  if (req.body.length > 512 * 1024) return res.status(413).json({ error: 'Signature PNG must be 512 KB or smaller.' });
  const fileName = String(req.headers['x-file-name'] || '').toLowerCase();
  const mimeType = String(req.headers['x-file-type'] || '').toLowerCase();
  const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const validPng = pngMagic.every((value, index) => req.body[index] === value);
  if (!fileName.endsWith('.png') || mimeType !== 'image/png' || !validPng) {
    return res.status(415).json({ error: 'Upload a valid PNG image only.' });
  }
  await ensureTeacherSignaturesTable(req.db);
  await req.db.execute(
    `INSERT INTO teacher_signatures (teacher_id, school_id, signature_png)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE school_id = VALUES(school_id), signature_png = VALUES(signature_png), updated_at = NOW()`,
    [req.staff.teacher_id, req.staff.school_id, req.body]
  );
  res.json({ saved: true, message: 'Signature uploaded successfully.' });
}));

router.delete('/signature', requireStaffSession, wrap(async (req, res) => {
  if (req.staff.role !== 'teacher') return res.status(403).json({ error: 'Only teachers can remove a teacher signature.' });
  await ensureTeacherSignaturesTable(req.db);
  await req.db.execute('DELETE FROM teacher_signatures WHERE teacher_id = ? AND school_id = ?', [req.staff.teacher_id, req.staff.school_id]);
  res.json({ deleted: true });
}));

// Homework API is isolated in its own school-scoped router.
router.use('/', require('./homework'));

module.exports = router;
