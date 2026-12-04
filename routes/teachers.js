const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const router = express.Router();
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const STAFF_LOGIN_ROLES = ['teacher', 'head', 'bursar', 'school_admin'];

const { normalizeEmail, normalizePhone, findSchoolMembership } = require('../lib/identity');

// Staff login is email-first. School membership and role are resolved only
// after the email OTP has been verified.
async function findStaffMembershipsByContact(db, { email, phone }) {
  const normalizedEmail = normalizeEmail(email);
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedEmail && !normalizedPhone) return [];

  let identifierSql;
  let params;
  if (normalizedEmail) {
    identifierSql = 'LOWER(TRIM(t.email)) = ?';
    params = [normalizedEmail];
  } else {
    identifierSql = \`CASE
      WHEN REPLACE(REPLACE(t.phone, ' ', ''), '-', '') REGEXP '^0[17][0-9]{8}$'
        THEN CONCAT('254', SUBSTRING(REPLACE(REPLACE(t.phone, ' ', ''), '-', ''), 2))
      WHEN REPLACE(REPLACE(t.phone, ' ', ''), '-', '') REGEXP '^[17][0-9]{8}$'
        THEN CONCAT('254', REPLACE(REPLACE(t.phone, ' ', ''), '-', ''))
      ELSE REPLACE(REPLACE(REPLACE(t.phone, ' ', ''), '-', ''), '+', '')
    END = ?\`;
    params = [normalizedPhone];
  }

  const [rows] = await db.execute(
    \`SELECT t.teacher_id, t.staff_account_id, t.school_id, t.role, t.active,
            m.membership_id, m.status AS membership_status,
            s.school_name
     FROM teachers t
     JOIN teacher_school_memberships m
       ON m.teacher_id = t.teacher_id
      AND m.school_id = t.school_id
      AND m.staff_account_id = t.staff_account_id
      AND m.role = t.role
     LEFT JOIN schools s ON s.school_id = t.school_id
     WHERE \${identifierSql}
       AND t.active = 1 AND m.status = 'active'
     ORDER BY s.school_name, t.school_id, t.role\`,
    params
  );

  return rows;
}

router.post('/request-otp', wrap(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const email = normalizeEmail(req.body.email);
  if (!email && !phone) return res.status(400).json({ error: 'Enter your registered email address' });

  // The account lookup is deliberately not used to reveal school membership
  // before possession of the email address has been verified.
  const [known] = await req.db.execute(
    email
      ? 'SELECT teacher_id FROM teachers WHERE LOWER(TRIM(email)) = ? AND active = 1 LIMIT 1'
      : 'SELECT teacher_id FROM teachers WHERE phone IS NOT NULL AND phone <> "" LIMIT 1',
    email ? [email] : []
  );
  if (!known.length) return res.status(404).json({ error: 'No active staff account was found for that email address' });

  const code = crypto.randomInt(1000, 10000).toString();
  const sessionId = crypto.randomBytes(32).toString('hex');
  await req.db.execute(
    \`INSERT INTO otp_sessions
       (session_id, phone, email, code, expires_at, verified, teacher_id, school_id, login_role)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE), FALSE, '', '', '')\`,
    [sessionId, phone, email || null, code]
  );

  try {
    const messaging = require('../services/messaging');
    if (email) {
      if (messaging.sendEmailOtp) await messaging.sendEmailOtp(email, code, req.db);
      else throw new Error('Email OTP delivery is not configured');
    } else {
      await messaging.sendOtp(phone, code);
    }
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

  const [sessions] = await req.db.execute(
    \`SELECT phone, email
     FROM otp_sessions
     WHERE session_id = ? AND code = ? AND expires_at > NOW() AND verified = FALSE
     LIMIT 1\`,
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

  await req.db.execute(
    'UPDATE otp_sessions SET verified = TRUE, expires_at = DATE_ADD(NOW(), INTERVAL 10 MINUTE) WHERE session_id = ?',
    [sessionId]
  );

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
    \`SELECT phone, email FROM otp_sessions
     WHERE session_id = ? AND verified = TRUE AND expires_at > NOW()
     LIMIT 1\`,
    [sessionId]
  );
  if (!sessions.length) return res.status(401).json({ error: 'Your verification session has expired. Request a new OTP.' });

  const memberships = await findStaffMembershipsByContact(req.db, sessions[0]);
  const membership = memberships.find(row => String(row.school_id) === schoolId);
  if (!membership) return res.status(403).json({ error: 'This school is not linked to the verified account' });

  await req.db.execute(
    'UPDATE otp_sessions SET teacher_id = ?, school_id = ?, login_role = ?, expires_at = DATE_ADD(NOW(), INTERVAL 4 HOUR) WHERE session_id = ? AND verified = TRUE',
    [membership.teacher_id, membership.school_id, membership.role, sessionId]
  );

  let terms = null;
  if (membership.role === 'head') {
    try {
      const { TERMS } = require('../terms/headteacher');
      await req.db.execute(\`CREATE TABLE IF NOT EXISTS terms_acceptance (
        teacher_id VARCHAR(40) NOT NULL,
        accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ip_address VARCHAR(45) NULL,
        PRIMARY KEY (teacher_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4\`);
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
        (session_id, phone, email, code, expires_at, verified, teacher_id, school_id, login_role)
       VALUES (?, '', ?, '0000', DATE_ADD(NOW(), INTERVAL 4 HOUR), TRUE, ?, ?, ?)`,
      [sessionId, email, teacher.teacher_id, schoolId, role]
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
      (session_id, phone, email, code, expires_at, verified, teacher_id, school_id, login_role)
     VALUES (?, '', ?, '0000', DATE_ADD(NOW(), INTERVAL 4 HOUR), TRUE, ?, ?, ?)`,
    [sessionId, email, teacher.teacher_id, schoolId, role]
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

module.exports = router;
