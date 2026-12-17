const express = require('express');
const { getPremiumPrice } = require('../lib/premium-pricing');
const crypto = require('crypto');
const { generateUniqueId, nextTeacherId } = require('../lib/ids');
const { ensureStaffIdentity, syncTeacherIdentity } = require('../lib/identity');
const router = express.Router();

function genId(prefix) {
  // Generates a short unique ID that fits within VARCHAR(20).
  // Format: PREFIX + 6-char timestamp (base36) + 6-char random (base36) = prefix + 12 chars max.
  // REP + 12 = 15 chars, well within VARCHAR(20).
  const ts = (Date.now() % (36 ** 6)) .toString(36).padStart(6, '0');
  const rand = Math.floor(Math.random() * (36 ** 6)).toString(36).padStart(6, '0');
  return `${prefix}${ts}${rand}`.toUpperCase().slice(0, 20);
}

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'jonathankiranga@gmail.com').trim().toLowerCase();
const ADMIN_PHONE = (process.env.ADMIN_PHONE || '254725999521').replace(/\D/g, '');

function normalizeAdminPhone(value) {
  let phone = String(value || '').trim().replace(/[\s()-]/g, '');
  if (phone.startsWith('+')) phone = phone.slice(1);
  if (phone.startsWith('0')) phone = '254' + phone.slice(1);
  return phone;
}

// Admin OTP login: accept only the configured administrator email or phone.
router.post('/request-otp', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = normalizeAdminPhone(req.body.phone);
  const useEmail = Boolean(email);
  if (useEmail && email !== ADMIN_EMAIL) {
    return res.status(404).json({ error: 'This email is not authorised for administrator access.' });
  }
  if (!useEmail && (!phone || phone !== ADMIN_PHONE)) {
    return res.status(404).json({ error: 'This phone number is not authorised for administrator access.' });
  }

  const code = crypto.randomInt(1000, 10000).toString();
  const sessionId = crypto.randomBytes(32).toString('hex');
  const destinationEmail = useEmail ? ADMIN_EMAIL : '';
  const destinationPhone = useEmail ? '' : ADMIN_PHONE;

  try {
    await req.db.execute(
      'INSERT INTO otp_sessions (session_id, phone, email, code, expires_at, verified) VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE), FALSE)',
      [sessionId, destinationPhone, destinationEmail, code]
    );

    let delivery;
    if (useEmail) {
      if (process.env.NODE_ENV === 'production' && !process.env.RESEND_API_KEY) {
        throw new Error('Email OTP delivery is not configured.');
      }
      delivery = await require('../services/messaging').sendEmailOtp(ADMIN_EMAIL, code, req.db);
      if (!delivery || delivery.status !== 'sent') {
        throw new Error(delivery && delivery.error ? delivery.error : 'Email OTP delivery failed.');
      }
    } else {
      if (process.env.NODE_ENV === 'production' && (!process.env.AT_API_KEY || !process.env.AT_USERNAME)) {
        throw new Error("Africa's Talking SMS is not configured.");
      }
      delivery = await require('../services/messaging').sendOtp(ADMIN_PHONE, code);
      if (!delivery || delivery.error || delivery.provider === 'log' || delivery.provider === 'none') {
        throw new Error(delivery && delivery.error ? String(delivery.error) : 'Africa\'s Talking did not confirm SMS delivery.');
      }
      const recipient = delivery.SMSMessageData && delivery.SMSMessageData.Recipients && delivery.SMSMessageData.Recipients[0];
      if (!recipient || !(['success', 'sent', 'queued'].includes(String(recipient.status || '').toLowerCase()) || ['100', '101', '102'].includes(String(recipient.statusCode || '')))) {
        throw new Error(recipient && recipient.status ? 'Africa\'s Talking SMS status: ' + recipient.status : 'Africa\'s Talking did not confirm SMS delivery.');
      }
    }

    return res.json({
      session_id: sessionId,
      channel: useEmail ? 'email' : 'phone',
      destination: useEmail ? ADMIN_EMAIL : '+254' + ADMIN_PHONE.slice(3),
      message: 'Verification code sent.'
    });
  } catch (err) {
    await req.db.execute('DELETE FROM otp_sessions WHERE session_id = ?', [sessionId]).catch(() => {});
    console.error('[ADMIN OTP DELIVERY]', err.message);
    return res.status(502).json({ error: err.message || 'Unable to send verification code.' });
  }
});

router.post('/verify-otp', async (req, res) => {
  const sessionId = String(req.body.session_id || '').trim();
  const code = String(req.body.code || '').trim();
  if (!sessionId || !/^\d{4}$/.test(code)) {
    return res.status(400).json({ error: 'Enter the four-digit verification code.' });
  }

  const [rows] = await req.db.execute(
    'SELECT email, phone FROM otp_sessions WHERE session_id = ? AND code = ? AND expires_at > NOW() AND verified = FALSE',
    [sessionId, code]
  );
  if (rows.length === 0) return res.status(401).json({ error: 'Invalid or expired verification code.' });

  const email = String(rows[0].email || '').toLowerCase();
  const phone = normalizeAdminPhone(rows[0].phone);
  if (email !== ADMIN_EMAIL && phone !== ADMIN_PHONE) {
    return res.status(403).json({ error: 'This OTP session is not authorised for administrator access.' });
  }

  await req.db.execute(
    'UPDATE otp_sessions SET verified = TRUE, expires_at = DATE_ADD(NOW(), INTERVAL 4 HOUR) WHERE session_id = ?',
    [sessionId]
  );
  return res.json({ email: email || null, phone: phone || null, session_id: sessionId, verified: true, token: sessionId });
});

async function requireAuth(req, res, next) {
  const auth = (req.headers.authorization || '').trim();
  if (auth.startsWith('Bearer ')) {
    const sessionId = auth.split(' ')[1];
    const [rows] = await req.db.execute(
      'SELECT email, phone, verified, expires_at FROM otp_sessions WHERE session_id = ? AND code REGEXP \'^[0-9]{4}$\'',
      [sessionId]
    );
    if (rows.length > 0 && rows[0].verified && rows[0].expires_at && new Date(rows[0].expires_at) > new Date()) {
      const email = String(rows[0].email || '').toLowerCase();
      const phone = normalizeAdminPhone(rows[0].phone);
      if (email === ADMIN_EMAIL || phone === ADMIN_PHONE) {
        req.adminEmail = email || null;
        req.adminPhone = phone || null;
        return next();
      }
    }
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

router.use(requireAuth);

// SCHOOLS
router.get('/schools', async (req, res) => {
  const limit = parseInt(req.query.limit) || 0;
  let sql = 'SELECT school_id, school_name, region, sales_rep_id, created_at FROM schools ORDER BY school_name';
  if (limit > 0) sql += ' LIMIT ' + limit;
  const [rows] = await req.db.execute(sql);
  res.json({ schools: rows });
});

router.put('/schools/:id/sales-rep', async (req, res) => {
  const { sales_rep_id } = req.body;
  if (!sales_rep_id) return res.status(400).json({ error: 'sales_rep_id required' });
  try {
    const [schoolRows] = await req.db.execute(
      'SELECT school_id FROM schools WHERE school_id = ? LIMIT 1',
      [req.params.id]
    );
    if (schoolRows.length === 0) return res.status(404).json({ error: 'School not found' });

    const [repRows] = await req.db.execute(
      'SELECT rep_id, full_name FROM sales_reps WHERE rep_id = ? LIMIT 1',
      [sales_rep_id]
    );
    if (repRows.length === 0) return res.status(404).json({ error: 'Sales representative not found' });

    await req.db.execute(
      'UPDATE schools SET sales_rep_id = ? WHERE school_id = ?',
      [sales_rep_id, req.params.id]
    );
    return res.json({
      success: true,
      school_id: req.params.id,
      sales_rep_id,
      sales_rep_name: repRows[0].full_name
    });
  } catch (err) {
    console.error('[SCHOOL SALES REP ASSIGNMENT]', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// Shared M-Pesa helpers

async function ensureMpesaCallbackKey(db, schoolId) {
  const [rows] = await db.execute('SELECT mpesa_callback_key FROM schools WHERE school_id = ? LIMIT 1', [schoolId]);
  if (rows.length === 0) return { error: 'School not found' };
  let key = rows[0].mpesa_callback_key;
  if (!key) {
    for (let attempt = 0; attempt < 5; attempt++) {
      key = crypto.randomBytes(16).toString('hex');
      try {
        await db.execute('UPDATE schools SET mpesa_callback_key = ? WHERE school_id = ?', [key, schoolId]);
        break;
      } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') { key = null; continue; }
        throw err;
      }
    }
    if (!key) return { error: 'Failed to allocate callback key' };
  }
  return { key };
}

function buildCallbackUrls(key, req) {
  const configuredBaseUrl = String(process.env.BASE_URL || '').trim();
  if (process.env.NODE_ENV === 'production' && !configuredBaseUrl) {
    throw new Error('BASE_URL must be configured to the public HTTPS URL of the shared-hosting backend');
  }
  const baseUrl = configuredBaseUrl || (req.get('origin') || `${req.protocol}://${req.get('host')}`);
  const base = baseUrl.replace(/\/$/, '');
  return {
    public: { validation: `${base}/cb/${key}/v`, confirmation: `${base}/cb/${key}/c`, stk: `${base}/cb/${key}/s` },
    secret: { validation: `${base}/v1/payments/secret/${key}/v`, confirmation: `${base}/v1/payments/secret/${key}/c`, stk: `${base}/v1/payments/secret/${key}/s` }
  };
}

const MPESA_CREDENTIAL_FIELDS = ['mpesa_environment', 'mpesa_paybill', 'mpesa_consumer_key', 'mpesa_consumer_secret', 'mpesa_passkey'];

// Self-healing: create any missing mpesa_* columns on schools (checked once per process)
let _mpesaColumnsReady = false;
async function ensureMpesaColumns(db) {
  if (_mpesaColumnsReady) return;
  // db.query (text protocol) — DDL is not always supported via prepared statements
  const [cols] = await db.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'schools' AND COLUMN_NAME LIKE 'mpesa_%'"
  );
  const have = new Set(cols.map(c => c.COLUMN_NAME));
  const wanted = {
    mpesa_consumer_key: 'VARCHAR(100) NULL',
    mpesa_consumer_secret: 'VARCHAR(255) NULL',
    mpesa_paybill: 'VARCHAR(20) NULL',
    mpesa_passkey: 'VARCHAR(255) NULL',
    mpesa_environment: "VARCHAR(20) DEFAULT 'sandbox'",
    mpesa_callback_key: 'VARCHAR(64) NULL'
  };
  let addedKey = false;
  for (const [col, def] of Object.entries(wanted)) {
    if (!have.has(col)) {
      await db.query(`ALTER TABLE schools ADD COLUMN ${col} ${def}`);
      if (col === 'mpesa_callback_key') addedKey = true;
    }
  }
  if (addedKey || !have.has('mpesa_callback_key')) {
    try { await db.query('ALTER TABLE schools ADD UNIQUE INDEX uq_mpesa_callback_key (mpesa_callback_key)'); } catch (e) { /* index may already exist */ }
  }
  _mpesaColumnsReady = true;
}

function mpesaReadiness(school) {
  const missing = [];
  if (!school.mpesa_consumer_key) missing.push('Consumer Key');
  if (!school.mpesa_consumer_secret) missing.push('Consumer Secret');
  if (!school.mpesa_passkey) missing.push('Passkey');
  if (!school.mpesa_paybill) missing.push('Paybill');
  const env = school.mpesa_environment || 'sandbox';
  return { env, complete: missing.length === 0, missing, production_ready: env === 'production' && missing.length === 0 };
}

// GET /admin/api/schools/:id/mpesa-callbacks
// Returns or generates the mpesa callback key and public/secret URLs for registration
router.get('/schools/:id/mpesa-callbacks', async (req, res) => {
  const r = await ensureMpesaCallbackKey(req.db, req.params.id);
  if (r.error) return res.status(r.error === 'School not found' ? 404 : 500).json({ error: r.error });
  return res.json({ mpesa_callback_key: r.key, ...buildCallbackUrls(r.key, req) });
});

// GET /admin/api/schools/:id/mpesa — credentials + callback URLs + readiness for the portal UI
router.get('/schools/:id/mpesa', async (req, res) => {
  try {
    try { await ensureMpesaColumns(req.db); } catch (e) { console.error('mpesa schema heal failed:', e.message); }
    // s.* so a missing optional column can never break the endpoint
    const [rows] = await req.db.execute('SELECT * FROM schools WHERE school_id = ? LIMIT 1', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'School not found' });
    const school = rows[0];
    const r = await ensureMpesaCallbackKey(req.db, req.params.id);
    if (r.error) return res.status(r.error === 'School not found' ? 404 : 500).json({ error: r.error });
    res.json({
      ...school,
      mpesa_callback_key: r.key,
      urls: buildCallbackUrls(r.key, req),
      readiness: mpesaReadiness(school)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /admin/api/schools/:id/mpesa — partial update of M-Pesa credentials (validated)
router.put('/schools/:id/mpesa', async (req, res) => {
  try {
    try { await ensureMpesaColumns(req.db); } catch (e) { console.error('mpesa schema heal failed:', e.message); }
    const updates = {};
    for (const f of MPESA_CREDENTIAL_FIELDS) {
      if (req.body[f] !== undefined) updates[f] = String(req.body[f]).trim();
    }
    if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No valid fields to update' });

    if (updates.mpesa_environment !== undefined && !['sandbox', 'production'].includes(updates.mpesa_environment)) {
      return res.status(400).json({ error: 'mpesa_environment must be sandbox or production' });
    }
    if (updates.mpesa_paybill !== undefined && !/^[0-9]{5,20}$/.test(updates.mpesa_paybill)) {
      return res.status(400).json({ error: 'Paybill must be 5-20 digits' });
    }
    for (const f of ['mpesa_consumer_key', 'mpesa_consumer_secret', 'mpesa_passkey']) {
      if (updates[f] !== undefined && updates[f].length < 8) {
        return res.status(400).json({ error: `${f.replace('mpesa_', '').replace('_', ' ')} looks too short — check the paste` });
      }
    }

    const fields = Object.keys(updates);
    await req.db.execute(
      `UPDATE schools SET ${fields.map(f => `${f} = ?`).join(', ')} WHERE school_id = ?`,
      [...fields.map(f => updates[f]), req.params.id]
    );

    const [rows] = await req.db.execute('SELECT * FROM schools WHERE school_id = ? LIMIT 1', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'School not found' });
    res.json({ success: true, school: rows[0], readiness: mpesaReadiness(rows[0]) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PREMIUM — per-school premium management for the admin portal
// (replaces the headteacher-portal premium page, whose API was never built)
function currentPremiumTermYear() {
  const now = new Date();
  return { term: `Term ${Math.ceil((now.getMonth() + 1) / 4)}`, year: now.getFullYear() };
}

function premiumLockReason(model) {
  return model === 'school'
    ? 'Payment model is locked to School pays until the term ends.'
    : 'Payment model is locked until the term ends.';
}

// GET /admin/api/schools/:id/premium?term=&year= — settings + subscriptions + bulk payments
router.get('/schools/:id/premium', async (req, res) => {
  try {
    const [srows] = await req.db.execute('SELECT school_id, school_name, premium_payment_model, premium_fee_per_term, premium_payment_model_locked FROM schools WHERE school_id = ? LIMIT 1', [req.params.id]);
    if (srows.length === 0) return res.status(404).json({ error: 'School not found' });
    const school = srows[0];
    const def = currentPremiumTermYear();
    const term = req.query.term || def.term;
    const year = parseInt(req.query.year) || def.year;
    const [subs] = await req.db.execute(
      `SELECT ps.subscription_id, ps.parent_phone, ps.payment_model, ps.payment_status, ps.amount, ps.term, ps.year,
              (SELECT COUNT(*) FROM student_parent_map m JOIN students s ON m.student_id = s.student_id AND s.school_id = ps.school_id WHERE m.parent_phone = ps.parent_phone) AS children
       FROM premium_subscriptions ps WHERE ps.school_id = ? AND ps.term = ? AND ps.year = ? ORDER BY ps.parent_phone`,
      [req.params.id, term, year]
    );
    const [pays] = await req.db.execute(
      'SELECT payment_id, term, year, amount, total_students, payment_status, paid_at FROM premium_bulk_payments WHERE school_id = ? ORDER BY payment_id DESC LIMIT 20',
      [req.params.id]
    );
    const [sc] = await req.db.execute(
      "SELECT COUNT(*) AS total FROM students WHERE school_id = ?",
      [req.params.id]
    );
    res.json({
      settings: {
        premium_payment_model: school.premium_payment_model,
        premium_fee_per_term: school.premium_fee_per_term,
        locked: school.premium_payment_model_locked === 1,
        lock_reason: school.premium_payment_model_locked === 1 ? premiumLockReason(school.premium_payment_model) : null
      },
      term, year, total_students: sc[0]?.total || 0, subscriptions: subs, payments: pays
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /admin/api/schools/:id/premium-settings — payment model + fee (model changes blocked while locked)
router.put('/schools/:id/premium-settings', async (req, res) => {
  try {
    const { premium_payment_model, premium_fee_per_term, unlock } = req.body;
    const [srows] = await req.db.execute('SELECT premium_payment_model, premium_payment_model_locked FROM schools WHERE school_id = ? LIMIT 1', [req.params.id]);
    if (srows.length === 0) return res.status(404).json({ error: 'School not found' });
    const school = srows[0];
    const locked = school.premium_payment_model_locked === 1 && unlock !== true;
    if (premium_payment_model !== undefined && !['parent', 'school'].includes(premium_payment_model)) {
      return res.status(400).json({ error: 'premium_payment_model must be parent or school' });
    }
    if (premium_payment_model !== undefined && premium_payment_model !== school.premium_payment_model && locked) {
      return res.status(403).json({ error: 'Payment model is locked until the term ends' });
    }
    const fields = [], params = [];
    if (premium_payment_model !== undefined) { fields.push('premium_payment_model = ?'); params.push(premium_payment_model); }
    if (premium_fee_per_term !== undefined) { fields.push('premium_fee_per_term = ?'); params.push(premium_fee_per_term === null ? null : parseFloat(premium_fee_per_term)); }
    if (premium_payment_model === 'school') { fields.push('premium_payment_model_locked = 1'); }
    if (unlock === true) { fields.push('premium_payment_model_locked = 0'); }
    if (fields.length === 0) return res.status(400).json({ error: 'No valid fields to update' });
    params.push(req.params.id);
    await req.db.execute(`UPDATE schools SET ${fields.join(', ')} WHERE school_id = ?`, params);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /admin/api/schools/:id/premium/pay { phone } — bulk STK push for unpaid parents (current term)
router.post('/schools/:id/premium/pay', async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ error: 'M-Pesa phone required' });
    const def = currentPremiumTermYear();
    const [existingPending] = await req.db.execute(
      "SELECT COUNT(*) AS cnt FROM premium_bulk_payments WHERE school_id = ? AND term = ? AND year = ? AND payment_status = 'pending'",
      [req.params.id, def.term, def.year]
    );
    if ((existingPending[0]?.cnt || 0) > 0) {
      return res.status(409).json({ error: 'A pending bulk payment already exists for this school/term. Wait for it to complete first.' });
    }
    const [activeSubs] = await req.db.execute(
      "SELECT parent_phone FROM premium_subscriptions WHERE school_id = ? AND term = ? AND year = ? AND payment_status = 'paid' AND (expires_at IS NULL OR expires_at > NOW())",
      [req.params.id, def.term, def.year]
    );
    const active = new Set((activeSubs || []).map(s => s.parent_phone));
    const [parents] = await req.db.execute(
      `SELECT spm.parent_phone, COUNT(s.student_id) AS child_count
       FROM student_parent_map spm
       JOIN students s ON spm.student_id = s.student_id AND s.school_id = ?
       LEFT JOIN parent_profiles pp ON spm.parent_phone = pp.parent_phone
       GROUP BY spm.parent_phone HAVING (pp.is_premium IS NULL OR pp.is_premium = 0)`,
      [req.params.id]
    );
    const unpaid = (parents || []).filter(p => !active.has(p.parent_phone));
    if (unpaid.length === 0) return res.json({ response_code: '1', message: 'No unpaid parents found' });
    const price = await getPremiumPrice(req.db);
    const totalStudents = unpaid.reduce((sum, p) => sum + (Number(p.child_count) || 1), 0);
    const totalAmount = unpaid.reduce((sum, p) => sum + ((Number(p.child_count) || 1) * price), 0);
    const [result] = await req.db.execute(
      'INSERT INTO premium_bulk_payments (school_id, term, year, amount, total_students, initiated_by_phone, payment_status) VALUES (?, ?, ?, ?, ?, ?, \'pending\')',
      [req.params.id, def.term, def.year, totalAmount, totalStudents, phone]
    );
    const reference = `BLK-${result.insertId}`;
    const keyRes = await ensureMpesaCallbackKey(req.db, req.params.id);
    if (keyRes.error) return res.status(500).json({ error: keyRes.error });
    const mpesa = require('../services/mpesa');
    let stk;
    try {
      stk = await mpesa.stkPush(phone, totalAmount, reference, 'School premium subscription payment', { callbackKey: keyRes.key });
    } catch (e) {
      await req.db.execute("UPDATE premium_bulk_payments SET payment_status = 'failed' WHERE payment_id = ?", [result.insertId]);
      return res.status(502).json({ error: e.message || 'M-Pesa STK push failed' });
    }
    await req.db.execute('UPDATE premium_bulk_payments SET transaction_reference = ? WHERE payment_id = ?', [reference, result.insertId]);
    if (stk.ResponseCode === '0' && stk.CheckoutRequestID) {
      await req.db.execute('UPDATE premium_bulk_payments SET checkout_request_id = ? WHERE payment_id = ?', [stk.CheckoutRequestID, result.insertId]);
      return res.json({ response_code: '0', amount: totalAmount, total_students: totalStudents, term: def.term, year: def.year, transaction_reference: reference });
    }
    await req.db.execute("UPDATE premium_bulk_payments SET payment_status = 'failed' WHERE payment_id = ?", [result.insertId]);
    return res.status(502).json({ error: 'M-Pesa STK push failed', detail: stk });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/schools', async (req, res) => {
  const { school_name, region, sales_rep_id } = req.body;
  if (!school_name) return res.status(400).json({ error: 'school_name required' });
  if (!sales_rep_id) return res.status(400).json({ error: 'sales_rep_id required. Assign a sales representative when creating a school.' });

  // verify sales_rep exists
  const [rep] = await req.db.execute('SELECT rep_id FROM sales_reps WHERE rep_id = ?', [sales_rep_id]);
  if (rep.length === 0) return res.status(404).json({ error: 'Sales representative not found' });

  // school_id is always auto-generated and guaranteed unique — no manual selection.
  const schoolId = await generateUniqueId(req.db, 'SCH', 'schools', 'school_id');

  await req.db.execute(
    'INSERT INTO schools (school_id, school_name, region, sales_rep_id) VALUES (?, ?, ?, ?)',
    [schoolId, school_name, region || null, sales_rep_id]
  );
  res.json({ school_id: schoolId, school_name, sales_rep_id });
});

router.delete('/schools/:id', async (req, res) => {
  const schoolId = req.params.id;
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    // Students' exam results
    await conn.execute('DELETE FROM exam_results WHERE student_id IN (SELECT student_id FROM students WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM student_competency_ratings WHERE student_id IN (SELECT student_id FROM students WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM attendance_logs WHERE student_id IN (SELECT student_id FROM students WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM assessment_results WHERE assessment_id IN (SELECT assessment_id FROM assessments WHERE class_id IN (SELECT class_id FROM classes WHERE school_id = ?))', [schoolId]);
    await conn.execute('DELETE FROM assessments WHERE class_id IN (SELECT class_id FROM classes WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM payment_ledger WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM exam_sessions WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM lesson_plans WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM student_competency_ratings WHERE student_id IN (SELECT student_id FROM students WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM premium_subscriptions WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM premium_bulk_payments WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM promotion_history WHERE student_id IN (SELECT student_id FROM students WHERE school_id = ?)', [schoolId]);
    // Learning areas tree (sub_learning_areas -> learning_areas) and strands tree
    await conn.execute('DELETE FROM sub_learning_areas WHERE area_id IN (SELECT area_id FROM learning_areas WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM sub_strands WHERE strand_id IN (SELECT strand_id FROM strands WHERE area_id IN (SELECT area_id FROM learning_areas WHERE school_id = ?))', [schoolId]);
    await conn.execute('DELETE FROM strands WHERE area_id IN (SELECT area_id FROM learning_areas WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM learning_areas WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM fee_assignments WHERE fee_id IN (SELECT fee_id FROM fee_structures WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM fee_structures WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM marketplace_campaigns WHERE target_school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM student_parent_map WHERE student_id IN (SELECT student_id FROM students WHERE school_id = ?)', [schoolId]);
    await conn.execute('DELETE FROM students WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM teacher_school_memberships WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM teachers WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM student_id_sequences WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM school_streams WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM school_terms WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM school_rubric_config WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM school_report_settings WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM classes WHERE school_id = ?', [schoolId]);
    await conn.execute('DELETE FROM schools WHERE school_id = ?', [schoolId]);
    await conn.commit();
    res.json({ deleted: true });
  } catch (err) {
    await conn.rollback();
    console.error('[DELETE SCHOOL]', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// ─── RAPID-START SCHOOL SETUP ──────────────────────────────────────
// POST /admin/api/schools/setup
// Creates a school + sales rep + headteacher + classes + learning areas + terms + rubric + fees in one shot.
// The headteacher's only remaining job is to import students.
// Body: {
//   school_name, region, contact_name, contact_phone, contact_email,
//   headteacher_name, headteacher_phone, headteacher_email,
//   academic_year, class_names: ["PP1","PP2","Grade 1",...],  // optional, defaults to PP1-Grade 9
//   streams: ["East","West"],  // optional; one class per level x stream when provided
//   premium_payment_model: "parent"|"school", premium_fee_per_term,
//   fees: [{ name, amount, term }]  // optional
// }
router.post('/schools/setup', async (req, res) => {
  const {
    school_name, region, contact_name, contact_phone, contact_email,
    headteacher_name, headteacher_phone, headteacher_email,
    academic_year, class_names, streams, premium_payment_model, premium_fee_per_term, fees,
    sales_rep_id, sales_rep
  } = req.body;

  if (!school_name) return res.status(400).json({ error: 'school_name required' });
  if (!headteacher_name || !headteacher_phone) return res.status(400).json({ error: 'headteacher_name and headteacher_phone required' });
  const year = parseInt(academic_year) || new Date().getFullYear();

  const conn = await req.db.getConnection();
  let setupStage = 'begin transaction';
  try {
    await conn.beginTransaction();

    setupStage = 'generate school ID';
    const schoolId = await generateUniqueId(conn, 'SCH', 'schools', 'school_id');

    // Sales representative is independent of the headteacher.
    // Select an existing rep or create a new rep explicitly.
    if (sales_rep_id && sales_rep && sales_rep.full_name) {
      throw new Error('Choose an existing sales representative or create a new one, not both.');
    }
    let repId = null;
    let repName = null;
    if (sales_rep_id) {
      const [repRows] = await conn.execute(
        'SELECT rep_id, full_name FROM sales_reps WHERE rep_id = ? LIMIT 1',
        [sales_rep_id]
      );
      if (repRows.length === 0) throw new Error('Selected sales representative was not found.');
      repId = repRows[0].rep_id;
      repName = repRows[0].full_name;
    } else if (sales_rep && String(sales_rep.full_name || '').trim()) {
      repId = genId('REP');
      repName = String(sales_rep.full_name).trim();
      const commissionValue = Math.max(0, parseFloat(sales_rep.commission_value) || 0);
      await conn.execute(
        'INSERT INTO sales_reps (rep_id, full_name, phone, email, commission_type, commission_value) VALUES (?, ?, ?, ?, ?, ?)',
        [repId, repName, sales_rep.phone || null, sales_rep.email || null, 'percent', commissionValue]
      );
    }
    if (!repId) throw new Error('A sales representative must be selected or created before the school can be registered.');

    await conn.execute(
      `INSERT INTO schools (school_id, school_name, region, contact_name, contact_phone, contact_email,
         premium_payment_model, premium_fee_per_term, sales_rep_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [schoolId, school_name, region || null, contact_name || null, contact_phone || null, contact_email || null,
        premium_payment_model === 'school' ? 'school' : 'parent',
        premium_payment_model === 'school' ? (premium_fee_per_term || 0) : null, repId]
    );

    // Headteacher — global TCH + 6-digit sequence (fits CHAR(9))
    setupStage = 'generate headteacher ID';
    const headId = await nextTeacherId(conn);
    setupStage = 'insert headteacher';
    await conn.execute(
      'INSERT INTO teachers (teacher_id, full_name, phone, email, role, school_id) VALUES (?, ?, ?, ?, ?, ?)',
      [headId, headteacher_name, headteacher_phone, headteacher_email || null, 'head', schoolId]
    );
    await ensureStaffIdentity(conn, {
      teacher_id: headId, full_name: headteacher_name, phone: headteacher_phone,
      email: headteacher_email || null, role: 'head', school_id: schoolId, active: 1
    });

    // Classes — default CBC progression (PP1 → Grade 9) if not provided
    const defaultClasses = ['PP1', 'PP2', 'Grade 1', 'Grade 2', 'Grade 3', 'Grade 4', 'Grade 5', 'Grade 6', 'Grade 7', 'Grade 8', 'Grade 9'];
    const classLevels = Array.isArray(class_names) && class_names.length > 0 ? class_names : defaultClasses;

    // Optional streams — one class per level × stream when provided
    const streamList = Array.isArray(streams) ? streams.map(s => String(s).trim()).filter(Boolean) : [];
    for (let i = 0; i < streamList.length; i++) {
      await conn.execute('INSERT INTO school_streams (school_id, stream_name, display_order) VALUES (?, ?, ?)',
        [schoolId, streamList[i], i + 1]);
    }

    const classRows = [];
    setupStage = 'create classes';
    if (streamList.length > 0) {
      let rank = 0;
      for (const level of classLevels) {
        rank++;
        for (const stream of streamList) {
          const [r] = await conn.execute(
            'INSERT INTO classes (school_id, class_name, stream, level_name, academic_year, class_rank) VALUES (?, ?, ?, ?, ?, ?)',
            [schoolId, `${level} - ${stream}`, stream, level, year, rank]
          );
          classRows.push({ class_id: r.insertId, class_name: `${level} - ${stream}` });
        }
      }
    } else {
      for (let i = 0; i < classLevels.length; i++) {
        const [r] = await conn.execute(
          'INSERT INTO classes (school_id, class_name, level_name, academic_year, class_rank) VALUES (?, ?, ?, ?, ?)',
          [schoolId, classLevels[i], classLevels[i], year, i + 1]
        );
        classRows.push({ class_id: r.insertId, class_name: classLevels[i] });
      }
    }

    // Learning areas + KICD strands/sub-strands per level — use shared CBC seed module
    const { seedLearningAreas, seedStrands, seedTerms, seedRubric, seedExamSessions } = require('../lib/cbcSeedData');
    setupStage = 'seed CBC learning areas';
    await seedLearningAreas(conn, schoolId);
    setupStage = 'seed CBC strands';
    await seedStrands(conn, schoolId);

    // School terms
    setupStage = 'create school terms';
    await seedTerms(conn, schoolId, year);

    // Rubric
    setupStage = 'seed school rubric';
    await seedRubric(conn, schoolId);

    // Do not seed default fee amounts during ordinary school onboarding.
    // Explicit fee entries supplied by an administrator are still respected.
    if (Array.isArray(fees) && fees.length > 0) {
      for (const fee of fees) {
        if (!fee.name || fee.amount === undefined || fee.amount === null || fee.amount === '') continue;
        const feeTerms = fee.term ? [fee.term] : ['Term 1', 'Term 2', 'Term 3'];
        for (const t of feeTerms) {
          await conn.execute(
            'INSERT INTO fee_structures (school_id, fee_name, amount, term, academic_year, is_optional) VALUES (?, ?, ?, ?, ?, ?)',
            [schoolId, fee.name, fee.amount, t, year, fee.is_optional || false]
          );
        }
      }
    }

    // Default exam sessions — CAT 1, CAT 2, End Term per class × term
    setupStage = 'create exam sessions';
    await seedExamSessions(conn, schoolId, year, headId);

    setupStage = 'commit school setup transaction';
    await conn.commit();

    // Send the Point of Contact Email after the school transaction commits.
    // Email failure must never undo a successfully created school.
    let pointOfContactEmail = { status: 'not_sent', reason: 'No point-of-contact email supplied' };
    if (contact_email) {
      try {
        pointOfContactEmail = await require('../services/messaging').sendPointOfContactEmail(req.db, {
          contact_email,
          contact_name: contact_name || 'School contact',
          school_name,
          school_id: schoolId,
          headteacher_name,
          headteacher_email: headteacher_email || ''
        });
      } catch (emailError) {
        console.error('[POINT OF CONTACT EMAIL]', emailError.message);
        pointOfContactEmail = { status: 'failed', error: emailError.message };
      }
    }

    res.json({
      success: true,
      school_id: schoolId,
      school_name,
      headteacher_id: headId,
      headteacher_email: headteacher_email || null,
      point_of_contact_email: contact_email || null,
      point_of_contact_email_status: pointOfContactEmail.status,
      sales_rep_id: repId,
      sales_rep_name: repName,
      classes: classRows,
      note: 'Headteacher can now log in via email/phone OTP and import students.'
    });
  } catch (err) {
    await conn.rollback();
    let dbDiagnostics = null;
    try {
      const [schemaRows] = await conn.query(
        "SELECT DATABASE() AS database_name, DEFAULT_CHARACTER_SET_NAME AS default_character_set, DEFAULT_COLLATION_NAME AS default_collation FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()"
      );
      const [triggerRows] = await conn.query(
        "SELECT TRIGGER_NAME, EVENT_MANIPULATION FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'teachers'"
      );
      dbDiagnostics = { schema: schemaRows[0] || null, teacher_triggers: triggerRows };
    } catch (diagnosticError) {
      dbDiagnostics = { diagnostic_error: diagnosticError.message };
    }
    console.error('[SCHOOL SETUP]', {
      message: err.message,
      code: err.code || null,
      sql: err.sql || null,
      database: dbDiagnostics,
      stack: err.stack || null
    });
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// ─── SEED STRUCTURAL DATA FOR AN EXISTING SCHOOL ─────────────────────────────
// POST /admin/api/schools/:id/seed-structure
// Seeds CBC learning areas, sub-areas, terms, rubric, and exam sessions for a
// school that already has classes. Fee defaults are not seeded. Safe to re-run — skips anything
// that already exists. No students/teachers are created.
// Body: { year?: number }
router.post('/schools/:id/seed-structure', async (req, res) => {
  const schoolId = req.params.id;
  const year = parseInt(req.body.year) || new Date().getFullYear();

  // Verify school exists
  const [schoolRows] = await req.db.execute('SELECT school_id, school_name FROM schools WHERE school_id = ?', [schoolId]);
  if (schoolRows.length === 0) return res.status(404).json({ error: 'School not found' });

  // If school has no classes with level_name, auto-create the default CBC progression
  const [classCheck] = await req.db.execute(
    'SELECT COUNT(*) AS cnt FROM classes WHERE school_id = ? AND level_name IS NOT NULL',
    [schoolId]
  );
  let classesCreated = 0;
  if (classCheck[0].cnt === 0) {
    const defaultLevels = ['PP1', 'PP2', 'Grade 1', 'Grade 2', 'Grade 3', 'Grade 4', 'Grade 5', 'Grade 6', 'Grade 7', 'Grade 8', 'Grade 9'];
    for (let i = 0; i < defaultLevels.length; i++) {
      const level = defaultLevels[i];
      const [existing] = await req.db.execute(
        'SELECT class_id FROM classes WHERE school_id = ? AND class_name = ? AND academic_year = ?',
        [schoolId, level, year]
      );
      if (existing.length === 0) {
        await req.db.execute(
          'INSERT INTO classes (school_id, class_name, level_name, academic_year, class_rank) VALUES (?, ?, ?, ?, ?)',
          [schoolId, level, level, year, i + 1]
        );
        classesCreated++;
      }
    }
  }

  const {
    seedLearningAreas, seedStrands, seedTerms, seedRubric, seedExamSessions
  } = require('../lib/cbcSeedData');

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();

    const areasResult    = await seedLearningAreas(conn, schoolId);
    const strandsResult  = await seedStrands(conn, schoolId);
    const termsResult    = await seedTerms(conn, schoolId, year);
    const rubricResult   = await seedRubric(conn, schoolId);
    // Fee defaults are deliberately not seeded for existing schools.
    const sessionsResult = await seedExamSessions(conn, schoolId, year, null);

    await conn.commit();

    res.json({
      success: true,
      school_id: schoolId,
      school_name: schoolRows[0].school_name,
      year,
      summary: {
        learning_areas:  areasResult,
        strands:         strandsResult,
        terms:           termsResult,
        rubric:          rubricResult,
        fee_structures:  { fees_added: 0, skipped: true },
        exam_sessions:   sessionsResult,
      }
    });
  } catch (err) {
    await conn.rollback();
    console.error('[SEED STRUCTURE]', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// GET /admin/api/schools/:id/details — full snapshot for the admin portal
// Returns school info, classes, learning areas, fee structures across terms,
// student counts, and per-term payment summary (paid/unpaid/outstanding).
router.get('/schools/:id/details', async (req, res) => {
  const { id } = req.params;
  const year = parseInt(req.query.year) || new Date().getFullYear();

  const [school] = await req.db.execute(
    `SELECT s.*, sr.full_name AS sales_rep_name FROM schools s
     LEFT JOIN sales_reps sr ON s.sales_rep_id = sr.rep_id
     WHERE s.school_id = ?`, [id]);
  if (school.length === 0) return res.status(404).json({ error: 'School not found' });

  const [classes] = await req.db.execute(
    'SELECT class_id, class_name, academic_year, class_rank FROM classes WHERE school_id = ? ORDER BY class_rank, class_name', [id]);

  const [learningAreas] = await req.db.execute(
    'SELECT area_id, level_name, area_name FROM learning_areas WHERE school_id = ? ORDER BY level_name, area_name', [id]);

  const [strands] = await req.db.execute(
    `SELECT st.strand_id, st.area_id, la.area_name, st.strand_name, st.term
     FROM strands st JOIN learning_areas la ON st.area_id = la.area_id
     WHERE la.school_id = ? ORDER BY la.area_name, st.strand_name`, [id]);

  const [subStrands] = await req.db.execute(
    `SELECT ss.sub_strand_id, ss.strand_id, st.strand_name, st.area_id, ss.sub_strand_name
     FROM sub_strands ss
     JOIN strands st ON ss.strand_id = st.strand_id
     JOIN learning_areas la ON st.area_id = la.area_id
     WHERE la.school_id = ? ORDER BY st.strand_name, ss.sub_strand_name`, [id]);

  const [fees] = await req.db.execute(
    'SELECT fee_id, fee_name, amount, term, academic_year, is_optional FROM fee_structures WHERE school_id = ? AND academic_year = ? ORDER BY term, fee_name', [id, year]);

  const [teachers] = await req.db.execute(
    'SELECT teacher_id, full_name, phone, email, role FROM teachers WHERE school_id = ?', [id]);

  // School student total: count every student registered to the school.
  // enrollment_status must not hide linked/registered students from the school overview.
  const [studentCount] = await req.db.execute(
    'SELECT COUNT(*) AS total FROM students WHERE school_id = ?', [id]);

  // Per-term payment summary
  const terms = ['Term 1', 'Term 2', 'Term 3'];
  const termSummary = [];
  for (const term of terms) {
    const [feeTotal] = await req.db.execute(
      `SELECT COALESCE(SUM(COALESCE(fa.adjusted_amount, f.amount)), 0) AS expected
       FROM fee_structures f
       LEFT JOIN fee_assignments fa ON f.fee_id = fa.fee_id
       WHERE f.school_id = ? AND f.term = ? AND f.academic_year = ?
         AND f.is_optional = FALSE
         AND (fa.waived IS NULL OR fa.waived = FALSE)`, [id, term, year]);
    const [paidTotal] = await req.db.execute(
      `SELECT COALESCE(SUM(amount), 0) AS paid, COUNT(*) AS txns
       FROM payment_ledger WHERE school_id = ? AND term = ? AND academic_year = ? AND reversed_at IS NULL`, [id, term, year]);
    const expected = parseFloat(feeTotal[0]?.expected || 0);
    const paid = parseFloat(paidTotal[0]?.paid || 0);
    termSummary.push({
      term, year,
      expected, paid,
      outstanding: Math.max(0, expected - paid),
      collection_rate: expected > 0 ? Math.round(paid / expected * 100 * 10) / 10 : 0,
      transactions: paidTotal[0]?.txns || 0
    });
  }

  // Who has paid premium — subscription revenue for this school's linked parents (not school fees).
  // Use the same parent-account relationships as the Parent Portal; do not filter by student enrollment status.
  const [parents] = await req.db.execute(
    `SELECT pa.canonical_parent_phone AS parent_phone,
       COALESCE(NULLIF(pp.full_name, ''), NULLIF(pa.full_name, ''), 'Unknown') AS parent_name,
       pp.is_premium, pp.premium_expires_at,
       COUNT(DISTINCT s.student_id) AS child_count
     FROM parent_student_relationships r
     JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
     JOIN parent_accounts pa ON pa.parent_account_id = r.parent_account_id
     LEFT JOIN parent_profiles pp
       ON pp.parent_account_id = pa.parent_account_id
      AND pp.parent_phone = pa.canonical_parent_phone
     WHERE r.school_id = ?
     GROUP BY pa.parent_account_id, pa.canonical_parent_phone, pa.full_name,
              pp.full_name, pp.is_premium, pp.premium_expires_at
     ORDER BY parent_name`, [id]);
  const [activeSubs] = await req.db.execute(
    `SELECT parent_phone, term FROM premium_subscriptions
     WHERE school_id = ? AND year = ? AND payment_status = 'paid'
       AND (expires_at IS NULL OR expires_at > NOW())`, [id, year]);
  const activeTermsByPhone = {};
  for (const s of activeSubs) {
    if (!activeTermsByPhone[s.parent_phone]) activeTermsByPhone[s.parent_phone] = [];
    if (!activeTermsByPhone[s.parent_phone].includes(s.term)) activeTermsByPhone[s.parent_phone].push(s.term);
  }
  const pricePerChild = await getPremiumPrice(req.db);
  const parentSummary = parents.map(p => {
    const activeFromProfile = p.is_premium && (!p.premium_expires_at || new Date(p.premium_expires_at) > new Date());
    const paidTerms = activeTermsByPhone[p.parent_phone] || [];
    const active = activeFromProfile || paidTerms.length > 0;
    return {
      parent_phone: p.parent_phone,
      parent_name: p.parent_name || 'Unknown',
      child_count: p.child_count,
      premium: Boolean(active),
      premium_expires_at: p.premium_expires_at,
      paid_terms: paidTerms,
      amount_due: active ? 0 : pricePerChild * p.child_count
    };
  });
  const premiumParents = parentSummary.filter(p => p.premium).length;

  res.json({
    school: school[0],
    classes,
    learning_areas: learningAreas,
    strands,
    sub_strands: subStrands,
    fees,
    teachers,
    students: studentCount[0]?.total || 0,
    payment_summary: { terms: termSummary, parents: parentSummary, paid_parents: premiumParents, total_parents: parentSummary.length }
  });
});

// CLASSES
router.get('/classes', async (req, res) => {
  const { school_id } = req.query;
  let sql = 'SELECT c.*, s.school_name FROM classes c JOIN schools s ON c.school_id = s.school_id';
  const params = [];
  if (school_id) { sql += ' WHERE c.school_id = ?'; params.push(school_id); }
  sql += ' ORDER BY s.school_name, c.class_name';
  const [rows] = await req.db.execute(sql, params);
  res.json({ classes: rows });
});

router.post('/classes', async (req, res) => {
  // Creating classes must be performed by the school's headteacher via the teacher interface.
  // Admin UI no longer allows creating classes to ensure ownership and correct school assignment.
  return res.status(403).json({ error: 'Creating classes is disallowed via admin UI. Headteachers must create classes via the teacher interface.' });
});

router.delete('/classes/:id', async (req, res) => {
  try {
    await req.db.execute('DELETE FROM attendance_logs WHERE student_id IN (SELECT student_id FROM students WHERE class_id = ?)', [req.params.id]);
    await req.db.execute('DELETE FROM assessment_results WHERE assessment_id IN (SELECT assessment_id FROM assessments WHERE class_id = ?)', [req.params.id]);
    await req.db.execute('DELETE FROM assessments WHERE class_id = ?', [req.params.id]);
    await req.db.execute('DELETE FROM fee_assignments WHERE class_id = ?', [req.params.id]);
    await req.db.execute('DELETE FROM student_parent_map WHERE student_id IN (SELECT student_id FROM students WHERE class_id = ?)', [req.params.id]);
    await req.db.execute('DELETE FROM students WHERE class_id = ?', [req.params.id]);
    await req.db.execute('DELETE FROM classes WHERE class_id = ?', [req.params.id]);
    res.json({ deleted: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/schools/:id/classes', async (req, res) => {
  try {
    const { class_name, academic_year, class_rank, level_name, stream } = req.body;
    if (!class_name) return res.status(400).json({ error: 'class_name required' });
    const year = parseInt(academic_year) || new Date().getFullYear();
    const [r] = await req.db.execute(
      'INSERT INTO classes (school_id, class_name, level_name, stream, academic_year, class_rank) VALUES (?, ?, ?, ?, ?, ?)',
      [req.params.id, class_name, level_name || null, stream || null, year, class_rank === undefined ? null : parseInt(class_rank)]
    );
    res.json({ class_id: r.insertId, class_name, academic_year: year });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/classes/:id', async (req, res) => {
  try {
    const { class_name, class_rank } = req.body;
    const fields = [];
    const params = [];
    if (class_name) { fields.push('class_name = ?'); params.push(class_name); }
    if (class_rank !== undefined) { fields.push('class_rank = ?'); params.push(parseInt(class_rank)); }
    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    await req.db.execute(`UPDATE classes SET ${fields.join(', ')} WHERE class_id = ?`, params);
    res.json({ updated: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// LEARNING AREAS + SUB-AREAS CRUD
// POST /admin/api/schools/:id/learning-areas { level_name, area_name }
router.post('/schools/:id/learning-areas', async (req, res) => {
  try {
    const { level_name, area_name } = req.body;
    if (!area_name) return res.status(400).json({ error: 'area_name required' });
    const [r] = await req.db.execute('INSERT INTO learning_areas (school_id, level_name, area_name) VALUES (?, ?, ?)', [req.params.id, level_name || null, area_name]);
    res.json({ area_id: r.insertId, level_name: level_name || null, area_name });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/learning-areas/:id', async (req, res) => {
  try {
    const { level_name, area_name } = req.body;
    const fields = [];
    const params = [];
    if (area_name) { fields.push('area_name = ?'); params.push(area_name); }
    if (level_name !== undefined) { fields.push('level_name = ?'); params.push(level_name); }
    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    await req.db.execute(`UPDATE learning_areas SET ${fields.join(', ')} WHERE area_id = ?`, params);
    res.json({ updated: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/learning-areas/:id', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [recorded] = await conn.execute(
      `SELECT COUNT(*) AS total FROM (
         SELECT er.session_id
         FROM exam_results er
         JOIN sub_strands ss ON er.sub_strand_id = ss.sub_strand_id
         JOIN strands st ON ss.strand_id = st.strand_id
         WHERE st.area_id = ?
         UNION ALL
         SELECT a.assessment_id
         FROM assessments a
         JOIN sub_strands ss ON a.sub_strand_id = ss.sub_strand_id
         JOIN strands st ON ss.strand_id = st.strand_id
         WHERE st.area_id = ?
       ) curriculum_usage`,
      [req.params.id, req.params.id]
    );
    if (Number(recorded[0]?.total || 0) > 0) {
      await conn.rollback();
      return res.status(409).json({ error: 'This learning area has been used in an exam or assessment. It cannot be deleted because doing so would damage academic records.' });
    }
    await conn.execute('DELETE FROM sub_strands WHERE strand_id IN (SELECT strand_id FROM strands WHERE area_id = ?)', [req.params.id]);
    await conn.execute('DELETE FROM strands WHERE area_id = ?', [req.params.id]);
    await conn.execute('DELETE FROM sub_learning_areas WHERE area_id = ?', [req.params.id]);
    await conn.execute('DELETE FROM learning_areas WHERE area_id = ?', [req.params.id]);
    await conn.commit();
    res.json({ deleted: true });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

// POST /admin/api/sub-learning-areas { area_id, sub_area_name }
router.post('/sub-learning-areas', async (req, res) => {
  try {
    const { area_id, sub_area_name } = req.body;
    if (!area_id || !sub_area_name) return res.status(400).json({ error: 'area_id, sub_area_name required' });
    const [count] = await req.db.execute('SELECT COUNT(*) AS c FROM sub_learning_areas WHERE area_id = ?', [area_id]);
    const [r] = await req.db.execute('INSERT INTO sub_learning_areas (area_id, sub_area_name, display_order) VALUES (?, ?, ?)', [area_id, sub_area_name, (count[0]?.c || 0) + 1]);
    res.json({ sub_area_id: r.insertId, sub_area_name });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/sub-learning-areas/:id', async (req, res) => {
  try {
    const { sub_area_name, display_order } = req.body;
    const fields = [];
    const params = [];
    if (sub_area_name) { fields.push('sub_area_name = ?'); params.push(sub_area_name); }
    if (display_order !== undefined) { fields.push('display_order = ?'); params.push(parseInt(display_order)); }
    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.id);
    await req.db.execute(`UPDATE sub_learning_areas SET ${fields.join(', ')} WHERE sub_area_id = ?`, params);
    res.json({ updated: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/sub-learning-areas/:id', async (req, res) => {
  try {
    await req.db.execute('DELETE FROM sub_learning_areas WHERE sub_area_id = ?', [req.params.id]);
    res.json({ deleted: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// CBC curriculum strands and sub-strands.
// These are the authoritative curriculum records consumed by teacher assessments and reports.
router.post('/strands', async (req, res) => {
  try {
    const areaId = Number(req.body.area_id);
    const strandName = String(req.body.strand_name || '').trim();
    const term = String(req.body.term || 'Term 1').trim();
    if (!Number.isSafeInteger(areaId) || areaId <= 0 || !strandName) {
      return res.status(400).json({ error: 'area_id and strand_name are required.' });
    }
    if (!['Term 1', 'Term 2', 'Term 3'].includes(term)) {
      return res.status(400).json({ error: 'term must be Term 1, Term 2 or Term 3.' });
    }
    const [areas] = await req.db.execute('SELECT area_id FROM learning_areas WHERE area_id = ? LIMIT 1', [areaId]);
    if (!areas.length) return res.status(404).json({ error: 'Learning area not found.' });
    const [existing] = await req.db.execute(
      'SELECT strand_id FROM strands WHERE area_id = ? AND strand_name = ? AND term = ? LIMIT 1',
      [areaId, strandName, term]
    );
    if (existing.length) return res.status(409).json({ error: 'This strand already exists for the selected term.' });
    const [result] = await req.db.execute(
      'INSERT INTO strands (area_id, strand_name, term) VALUES (?, ?, ?)',
      [areaId, strandName, term]
    );
    return res.status(201).json({ strand_id: result.insertId, area_id: areaId, strand_name: strandName, term });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

router.put('/strands/:id', async (req, res) => {
  try {
    const fields = [];
    const params = [];
    if (req.body.strand_name !== undefined) {
      const name = String(req.body.strand_name || '').trim();
      if (!name) return res.status(400).json({ error: 'strand_name cannot be empty.' });
      fields.push('strand_name = ?'); params.push(name);
    }
    if (req.body.term !== undefined) {
      const term = String(req.body.term || '').trim();
      if (!['Term 1', 'Term 2', 'Term 3'].includes(term)) return res.status(400).json({ error: 'Invalid term.' });
      fields.push('term = ?'); params.push(term);
    }
    if (!fields.length) return res.status(400).json({ error: 'No strand fields supplied.' });
    params.push(req.params.id);
    const [result] = await req.db.execute(`UPDATE strands SET ${fields.join(', ')} WHERE strand_id = ?`, params);
    if (!result.affectedRows) return res.status(404).json({ error: 'Strand not found.' });
    return res.json({ updated: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

router.delete('/strands/:id', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [used] = await conn.execute(
      `SELECT COUNT(*) AS total FROM (
         SELECT er.session_id
         FROM exam_results er
         JOIN sub_strands ss ON er.sub_strand_id = ss.sub_strand_id
         WHERE ss.strand_id = ?
         UNION ALL
         SELECT a.assessment_id
         FROM assessments a
         JOIN sub_strands ss ON a.sub_strand_id = ss.sub_strand_id
         WHERE ss.strand_id = ?
       ) curriculum_usage`,
      [req.params.id, req.params.id]
    );
    if (Number(used[0]?.total || 0) > 0) {
      await conn.rollback();
      return res.status(409).json({ error: 'This strand has been used in an exam or assessment. It cannot be deleted because doing so would damage academic records.' });
    }
    await conn.execute('DELETE FROM sub_strands WHERE strand_id = ?', [req.params.id]);
    const [result] = await conn.execute('DELETE FROM strands WHERE strand_id = ?', [req.params.id]);
    await conn.commit();
    if (!result.affectedRows) return res.status(404).json({ error: 'Strand not found.' });
    return res.json({ deleted: true });
  } catch (err) {
    await conn.rollback();
    return res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

router.post('/sub-strands', async (req, res) => {
  try {
    const strandId = Number(req.body.strand_id);
    const name = String(req.body.sub_strand_name || '').trim();
    if (!Number.isSafeInteger(strandId) || strandId <= 0 || !name) {
      return res.status(400).json({ error: 'strand_id and sub_strand_name are required.' });
    }
    const [strands] = await req.db.execute('SELECT strand_id FROM strands WHERE strand_id = ? LIMIT 1', [strandId]);
    if (!strands.length) return res.status(404).json({ error: 'Strand not found.' });
    const [existing] = await req.db.execute(
      'SELECT sub_strand_id FROM sub_strands WHERE strand_id = ? AND sub_strand_name = ? LIMIT 1',
      [strandId, name]
    );
    if (existing.length) return res.status(409).json({ error: 'This sub-strand already exists under the selected strand.' });
    const [result] = await req.db.execute(
      'INSERT INTO sub_strands (strand_id, sub_strand_name) VALUES (?, ?)',
      [strandId, name]
    );
    return res.status(201).json({ sub_strand_id: result.insertId, strand_id: strandId, sub_strand_name: name });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

router.put('/sub-strands/:id', async (req, res) => {
  try {
    const name = String(req.body.sub_strand_name || '').trim();
    if (!name) return res.status(400).json({ error: 'sub_strand_name is required.' });
    const [result] = await req.db.execute(
      'UPDATE sub_strands SET sub_strand_name = ? WHERE sub_strand_id = ?',
      [name, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'Sub-strand not found.' });
    return res.json({ updated: true });
  } catch (err) { return res.status(500).json({ error: err.message }); }
});

router.delete('/sub-strands/:id', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [used] = await conn.execute(
      `SELECT COUNT(*) AS total FROM (
         SELECT session_id AS record_id
         FROM exam_results
         WHERE sub_strand_id = ?
         UNION ALL
         SELECT assessment_id AS record_id
         FROM assessments
         WHERE sub_strand_id = ?
       ) curriculum_usage`,
      [req.params.id, req.params.id]
    );
    if (Number(used[0]?.total || 0) > 0) {
      await conn.rollback();
      return res.status(409).json({ error: 'This sub-strand has been used in an exam or assessment. It cannot be deleted because doing so would damage academic records.' });
    }
    const [result] = await conn.execute('DELETE FROM sub_strands WHERE sub_strand_id = ?', [req.params.id]);
    if (!result.affectedRows) {
      await conn.rollback();
      return res.status(404).json({ error: 'Sub-strand not found.' });
    }
    await conn.commit();
    return res.json({ deleted: true });
  } catch (err) {
    await conn.rollback();
    return res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

// PARENT CONTACTS
// Parent email addresses are managed against the existing global parent identity.
// An email entered by an administrator remains unverified until the parent completes OTP.
router.get('/parents', async (req, res) => {
  const { school_id } = req.query;
  const conditions = [];
  const params = [];
  if (school_id) { conditions.push('s.school_id = ?'); params.push(school_id); }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const [rows] = await req.db.execute(
    `SELECT pa.parent_account_id, pa.full_name AS account_name,
            pp.parent_phone, pp.full_name AS parent_name, pp.email AS profile_email,
            (SELECT c.contact_value FROM parent_account_contacts c
             WHERE c.parent_account_id = pa.parent_account_id AND c.contact_type = 'email'
             ORDER BY c.is_primary DESC, c.contact_id LIMIT 1) AS contact_email,
            (SELECT c.verified_at FROM parent_account_contacts c
             WHERE c.parent_account_id = pa.parent_account_id AND c.contact_type = 'email'
             ORDER BY c.is_primary DESC, c.contact_id LIMIT 1) AS email_verified_at,
            COUNT(DISTINCT s.student_id) AS child_count,
            GROUP_CONCAT(DISTINCT s.full_name ORDER BY s.full_name SEPARATOR ', ') AS student_names,
            GROUP_CONCAT(DISTINCT sc.school_name ORDER BY sc.school_name SEPARATOR ', ') AS school_names
     FROM parent_accounts pa
     JOIN parent_profiles pp ON pp.parent_account_id = pa.parent_account_id
       AND pp.parent_phone = pa.canonical_parent_phone
     LEFT JOIN parent_student_relationships r
       ON r.parent_account_id = pa.parent_account_id
     LEFT JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
     LEFT JOIN schools sc ON sc.school_id = s.school_id
     ${where}
     GROUP BY pa.parent_account_id, pa.full_name, pp.parent_phone, pp.full_name, pp.email
     ORDER BY COALESCE(NULLIF(pp.full_name, ''), NULLIF(pa.full_name, ''), pp.parent_phone)`,
    params
  );
  res.json({ parents: rows.map(row => ({
    ...row,
    email: row.contact_email || row.profile_email || null
  })) });
});

router.put('/parents/:id/contact', async (req, res) => {
  const accountId = Number(req.params.id);
  if (req.body.email === undefined || req.body.email === null) {
    return res.status(400).json({ error: 'email is required. Send an empty string to remove the email address.' });
  }
  const email = String(req.body.email).trim().toLowerCase();
  if (!Number.isSafeInteger(accountId) || accountId <= 0) {
    return res.status(400).json({ error: 'Invalid parent account.' });
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [accounts] = await conn.execute(
      'SELECT parent_account_id FROM parent_accounts WHERE parent_account_id = ? FOR UPDATE',
      [accountId]
    );
    if (!accounts.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Parent account not found.' });
    }

    if (email) {
      const [owners] = await conn.execute(
        `SELECT DISTINCT parent_account_id FROM parent_account_contacts
         WHERE contact_type = 'email' AND LOWER(TRIM(contact_value)) = ? AND parent_account_id <> ?
         LIMIT 1`,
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
           is_primary = 1,
           verified_at = IF(LOWER(TRIM(contact_value)) = VALUES(contact_value), verified_at, NULL)`,
        [accountId, email]
      );
      // Remove superseded email addresses: parent OTP lookup accepts registered contacts,
      // so leaving an old address attached would leave it usable for sign-in.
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
      `SELECT c.contact_value AS email, c.verified_at
       FROM parent_account_contacts c
       WHERE c.parent_account_id = ? AND c.contact_type = 'email'
       ORDER BY c.is_primary DESC, c.contact_id LIMIT 1`,
      [accountId]
    );
    res.json({
      updated: true,
      email: saved.length ? saved[0].email : null,
      verified: Boolean(saved.length && saved[0].verified_at),
      message: email ? 'Parent email saved. The parent must verify it using an OTP before it can be used to sign in.' : 'Parent email removed.'
    });
  } catch (err) {
    await conn.rollback();
    console.error('[ADMIN PARENT CONTACT]', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// POST /admin/api/portal-access/send
// Send the existing role-specific portal URL to an already registered contact.
// Sending a link never creates a user or grants school membership.
router.post('/portal-access/send', async (req, res) => {
  const recipientType = String(req.body.recipient_type || '').trim().toLowerCase();
  const portalMap = {
    parent: 'https://parent.smarternowapps.co.ke/',
    teacher: 'https://teacher.smarternowapps.co.ke/',
    head: 'https://principle.smarternowapps.co.ke/',
    bursar: 'https://bazar.smarternowapps.co.ke/',
    school_admin: 'https://bazar.smarternowapps.co.ke/'
  };
  if (!Object.prototype.hasOwnProperty.call(portalMap, recipientType)) {
    return res.status(400).json({ error: 'Select a valid portal role.' });
  }

  try {
    let recipient;
    let recipientName;
    let schoolName = '';
    if (recipientType === 'parent') {
      const accountId = Number(req.body.parent_account_id);
      if (!Number.isSafeInteger(accountId) || accountId <= 0) {
        return res.status(400).json({ error: 'A valid parent account is required.' });
      }
      const [rows] = await req.db.execute(
        `SELECT COALESCE(NULLIF(pp.full_name, ''), NULLIF(pa.full_name, ''), 'Parent') AS full_name,
                COALESCE(
                  (SELECT c.contact_value FROM parent_account_contacts c
                   WHERE c.parent_account_id = pa.parent_account_id AND c.contact_type = 'email'
                   ORDER BY c.is_primary DESC, c.contact_id LIMIT 1),
                  pp.email
                ) AS email
         FROM parent_accounts pa
         JOIN parent_profiles pp ON pp.parent_account_id = pa.parent_account_id
           AND pp.parent_phone = pa.canonical_parent_phone
         WHERE pa.parent_account_id = ? LIMIT 1`,
        [accountId]
      );
      if (!rows.length) return res.status(404).json({ error: 'Parent account not found.' });
      recipient = String(rows[0].email || '').trim().toLowerCase();
      recipientName = rows[0].full_name;
      if (!recipient) return res.status(409).json({ error: 'This parent has no email address. Add one under Parents & Contacts first.' });
    } else {
      const teacherId = String(req.body.teacher_id || '').trim();
      if (!teacherId) return res.status(400).json({ error: 'A teacher record is required.' });
      const [rows] = await req.db.execute(
        `SELECT t.full_name, t.email, t.role, t.active, s.school_name
         FROM teachers t JOIN schools s ON s.school_id = t.school_id
         WHERE t.teacher_id = ? LIMIT 1`,
        [teacherId]
      );
      if (!rows.length) return res.status(404).json({ error: 'Staff record not found.' });
      if (rows[0].role !== recipientType) {
        return res.status(409).json({ error: 'The selected staff record does not have the requested portal role.' });
      }
      if (Number(rows[0].active) !== 1) return res.status(409).json({ error: 'Archived staff cannot be sent portal access links.' });
      recipient = String(rows[0].email || '').trim().toLowerCase();
      recipientName = rows[0].full_name;
      schoolName = rows[0].school_name || '';
      if (!recipient) return res.status(409).json({ error: 'This staff member has no registered email address. Edit the staff record first.' });
    }

    const result = await require('../services/messaging').sendPortalAccessEmail({
      db: req.db,
      to: recipient,
      recipientName,
      role: recipientType,
      schoolName,
      portalUrl: portalMap[recipientType]
    });
    if (!result || result.status !== 'sent') {
      return res.status(502).json({ error: result && result.error ? result.error : 'Email delivery was not confirmed.' });
    }
    return res.json({ sent: true, recipient, role: recipientType });
  } catch (err) {
    console.error('[ADMIN PORTAL ACCESS EMAIL]', err.message);
    return res.status(500).json({ error: err.message || 'Unable to send portal access email.' });
  }
});

// TEMPORARY PARENT PORTAL DEMO ACCESS
// Grants are limited to a school where the parent has a linked student.
router.get('/parents/:id/demo-access', async (req, res) => {
  const accountId = Number(req.params.id);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) return res.status(400).json({ error: 'Invalid parent account.' });
  const [schools] = await req.db.execute(
    `SELECT DISTINCT sc.school_id, sc.school_name
     FROM parent_student_relationships r
     JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
     JOIN schools sc ON sc.school_id = r.school_id
     WHERE r.parent_account_id = ?
     ORDER BY sc.school_name`,
    [accountId]
  );
  const [grants] = await req.db.execute(
    `SELECT d.demo_access_id, d.school_id, sc.school_name, d.granted_by,
            d.grant_reason, d.starts_at, d.expires_at, d.revoked_at, d.revoked_by,
            (d.revoked_at IS NULL AND d.starts_at <= NOW() AND d.expires_at > NOW()) AS active
     FROM parent_portal_demo_access d
     JOIN schools sc ON sc.school_id = d.school_id
     WHERE d.parent_account_id = ?
     ORDER BY d.created_at DESC, d.demo_access_id DESC`,
    [accountId]
  );
  return res.json({ schools, grants });
});

router.post('/parents/:id/demo-access', async (req, res) => {
  const accountId = Number(req.params.id);
  const schoolId = String(req.body.school_id || '').trim();
  const durationHours = Number(req.body.duration_hours);
  const reason = String(req.body.reason || '').trim();
  if (!Number.isSafeInteger(accountId) || accountId <= 0) return res.status(400).json({ error: 'Invalid parent account.' });
  if (!schoolId) return res.status(400).json({ error: 'Select a school.' });
  if (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > 72) {
    return res.status(400).json({ error: 'Demo access must be between 1 and 72 hours.' });
  }
  if (reason.length < 3 || reason.length > 500) return res.status(400).json({ error: 'Enter a demo reason of 3 to 500 characters.' });

  const [links] = await req.db.execute(
    `SELECT 1
     FROM parent_student_relationships r
     JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
     WHERE r.parent_account_id = ? AND r.school_id = ?
       
     LIMIT 1`,
    [accountId, schoolId]
  );
  if (!links.length) return res.status(403).json({ error: 'This parent has no student linked to the selected school.' });

  const grantedBy = req.adminEmail || req.adminPhone || 'administrator';
  const [result] = await req.db.execute(
    `INSERT INTO parent_portal_demo_access
       (parent_account_id, school_id, granted_by, grant_reason, starts_at, expires_at)
     VALUES (?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ${durationHours} HOUR))`,
    [accountId, schoolId, grantedBy, reason]
  );
  return res.status(201).json({
    granted: true,
    demo_access_id: result.insertId,
    parent_account_id: accountId,
    school_id: schoolId,
    duration_hours: durationHours,
    expires_at: new Date(Date.now() + durationHours * 60 * 60 * 1000).toISOString()
  });
});

router.delete('/parents/:id/demo-access/:grantId', async (req, res) => {
  const accountId = Number(req.params.id);
  const grantId = Number(req.params.grantId);
  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !Number.isSafeInteger(grantId) || grantId <= 0) {
    return res.status(400).json({ error: 'Invalid parent demo grant.' });
  }
  const revokedBy = req.adminEmail || req.adminPhone || 'administrator';
  const [result] = await req.db.execute(
    `UPDATE parent_portal_demo_access
     SET revoked_at = NOW(), revoked_by = ?
     WHERE demo_access_id = ? AND parent_account_id = ? AND revoked_at IS NULL`,
    [revokedBy, grantId, accountId]
  );
  if (!result.affectedRows) return res.status(404).json({ error: 'Active demo grant not found.' });
  return res.json({ revoked: true, demo_access_id: grantId });
});

// STUDENTS
router.get('/students', async (req, res) => {
  const { class_id, school_id } = req.query;
  let sql = 'SELECT st.*, c.class_name, s.school_name FROM students st JOIN classes c ON st.class_id = c.class_id JOIN schools s ON st.school_id = s.school_id';
  const params = [];
  const wheres = [];
  if (class_id) { wheres.push('st.class_id = ?'); params.push(class_id); }
  if (school_id) { wheres.push('st.school_id = ?'); params.push(school_id); }
  if (wheres.length) sql += ' WHERE ' + wheres.join(' AND ');
  sql += ' ORDER BY st.full_name';
  const [rows] = await req.db.execute(sql, params);
  res.json({ students: rows });
});

router.post('/students', async (req, res) => {
  // Creating students must be performed by the school's headteacher via the teacher interface.
  // Admin UI no longer allows creating students to ensure correct enrollment handling.
  return res.status(403).json({ error: 'Creating students is disallowed via admin UI. Headteachers must add students via the teacher interface.' });
});

router.delete('/students/:id', async (req, res) => {
  await req.db.execute('DELETE FROM attendance_logs WHERE student_id = ?', [req.params.id]);
  await req.db.execute('DELETE FROM assessment_results WHERE student_id = ?', [req.params.id]);
  await req.db.execute('DELETE FROM student_parent_map WHERE student_id = ?', [req.params.id]);
  await req.db.execute('DELETE FROM students WHERE student_id = ?', [req.params.id]);
  res.json({ deleted: true });
});

router.post('/students/import', async (req, res) => {
  // Importing students via admin UI is disallowed. Headteachers should import/add students from the teacher interface.
  return res.status(403).json({ error: 'Importing students is disallowed via admin UI. Headteachers must import students via the teacher interface.' });
});

// TEACHERS
router.get('/teachers', async (req, res) => {
  const { school_id } = req.query;
  const limit = parseInt(req.query.limit) || 0;
  // The admin Teachers list shows current staff only. Removed staff remain
  // archived in the database so historical records and audit references survive.
  const includeArchived = req.query.include_archived === '1';
  let sql = 'SELECT t.*, s.school_name FROM teachers t JOIN schools s ON t.school_id = s.school_id';
  const conditions = [];
  const params = [];
  if (!includeArchived) conditions.push('t.active = 1');
  if (school_id) { conditions.push('t.school_id = ?'); params.push(school_id); }
  if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY t.active DESC, s.school_name, t.full_name';
  if (limit > 0) sql += ' LIMIT ' + limit;
  const [rows] = await req.db.execute(sql, params);
  res.json({ teachers: rows });
});

router.post('/teachers', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    const { school_id, full_name, phone, role, email } = req.body;
    if (!school_id || !full_name || !phone) { return res.status(400).json({ error: 'school_id, full_name, phone required' }); }
    if (role && !['teacher', 'head', 'bursar', 'school_admin'].includes(role)) { return res.status(400).json({ error: 'Invalid staff role.' }); }
    const requestedRole = role || 'teacher';
    await conn.beginTransaction();

    // Reuse an existing inactive membership for this school/contact rather than
    // creating a duplicate teacher identity or rejecting a legitimate return.
    const [matches] = await conn.execute(
      `SELECT teacher_id, full_name, phone, email, role, active, staff_account_id
       FROM teachers
       WHERE school_id = ? AND (phone = ? OR (? <> '' AND LOWER(TRIM(email)) = LOWER(TRIM(?))))
       ORDER BY active DESC LIMIT 2 FOR UPDATE`,
      [school_id, phone, email || '', email || '']
    );
    if (matches.length > 1) {
      await conn.rollback();
      return res.status(409).json({ error: 'More than one existing teacher matches these contact details. Resolve the duplicate records before restoring this teacher.' });
    }
    if (matches.length === 1) {
      const existingTeacher = matches[0];
      if (Number(existingTeacher.active) === 1) {
        await conn.rollback();
        return res.status(409).json({ error: 'This teacher is already active in the selected school. Use Edit to change the role or contact details.' });
      }
      await conn.execute(
        'UPDATE teachers SET full_name = ?, phone = ?, email = ?, role = ?, active = 1 WHERE teacher_id = ?',
        [full_name, phone, email || null, requestedRole, existingTeacher.teacher_id]
      );
      await syncTeacherIdentity(conn, existingTeacher.teacher_id);
      await conn.commit();
      return res.json({ teacher_id: existingTeacher.teacher_id, full_name, restored: true });
    }

    if (email) {
      const [emailOwner] = await conn.execute(
        'SELECT teacher_id FROM teachers WHERE school_id = ? AND LOWER(TRIM(email)) = LOWER(TRIM(?)) LIMIT 1',
        [school_id, email]
      );
      if (emailOwner.length) {
        await conn.rollback();
        return res.status(409).json({ error: 'This email is already associated with another teacher record in this school.' });
      }
    }
    const teacherId = await nextTeacherId(conn);
    await conn.execute('INSERT INTO teachers (teacher_id, full_name, phone, email, school_id, role, active) VALUES (?, ?, ?, ?, ?, ?, 1)', [teacherId, full_name, phone, email || null, school_id, requestedRole]);
    await ensureStaffIdentity(conn, { teacher_id: teacherId, full_name, phone, email: email || null, school_id, role: requestedRole, active: 1 });
    await conn.commit();
    res.json({ teacher_id: teacherId, full_name, restored: false });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

router.put('/teachers/:id', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    const { full_name, phone, email, role, active, school_id } = req.body;
    if (role && !['teacher', 'head', 'bursar', 'school_admin'].includes(role)) { return res.status(400).json({ error: 'Invalid staff role.' }); }
    await conn.beginTransaction();
    if (school_id) {
      const [current] = await conn.execute('SELECT school_id FROM teachers WHERE teacher_id = ? LIMIT 1', [req.params.id]);
      if (!current.length) { await conn.rollback(); return res.status(404).json({ error: 'Teacher membership not found' }); }
      if (current[0].school_id !== school_id) {
        await conn.rollback();
        return res.status(400).json({ error: 'Do not move a teacher between schools. Create a separate membership in the destination school using POST /teachers with the same verified contact details.' });
      }
    }
    const fields = [];
    const params = [];
    if (full_name) { fields.push('full_name = ?'); params.push(full_name); }
    if (phone) { fields.push('phone = ?'); params.push(phone); }
    if (email !== undefined) { fields.push('email = ?'); params.push(email); }
    if (role) { fields.push('role = ?'); params.push(role); }
    if (active !== undefined) { fields.push('active = ?'); params.push(active ? 1 : 0); }
    if (fields.length === 0) { await conn.rollback(); return res.status(400).json({ error: 'No fields to update' }); }
    params.push(req.params.id);
    await conn.execute(`UPDATE teachers SET ${fields.join(', ')} WHERE teacher_id = ?`, params);
    await syncTeacherIdentity(conn, req.params.id);
    await conn.commit();
    res.json({ updated: true });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

// POST /admin/api/teachers/:id/activate — enable a teacher account
router.post('/teachers/:id/activate', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute('UPDATE teachers SET active = 1 WHERE teacher_id = ?', [req.params.id]);
    await syncTeacherIdentity(conn, req.params.id);
    await conn.commit();
    res.json({ active: true });
  } catch (err) { await conn.rollback(); res.status(500).json({ error: err.message }); }
  finally { conn.release(); }
});

// POST /admin/api/teachers/:id/deactivate — disable a teacher account (e.g. left the school)
router.post('/teachers/:id/deactivate', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute('UPDATE teachers SET active = 0 WHERE teacher_id = ?', [req.params.id]);
    await syncTeacherIdentity(conn, req.params.id);
    await conn.commit();
    res.json({ active: false });
  } catch (err) { await conn.rollback(); res.status(500).json({ error: err.message }); }
  finally { conn.release(); }
});

router.delete('/teachers/:id', async (req, res) => {
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute('SELECT teacher_id FROM teachers WHERE teacher_id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) { await conn.rollback(); return res.status(404).json({ error: 'Teacher not found' }); }
    await conn.execute('UPDATE teachers SET active = 0 WHERE teacher_id = ?', [req.params.id]);
    await syncTeacherIdentity(conn, req.params.id);
    await conn.commit();
    res.json({ deleted: true, archived: true, membership_status: 'inactive' });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally { conn.release(); }
});

// Sales reps management (admin only)
router.get('/sales-reps', async (req, res) => {
  const [rows] = await req.db.execute(
    `SELECT sr.rep_id, sr.full_name, sr.phone, sr.email, sr.commission_type, sr.commission_value,
            sr.created_at, COUNT(sc.school_id) AS schools_count
     FROM sales_reps sr
     LEFT JOIN schools sc ON sc.sales_rep_id = sr.rep_id
     GROUP BY sr.rep_id, sr.full_name, sr.phone, sr.email, sr.commission_type, sr.commission_value, sr.created_at
     ORDER BY sr.full_name`);
  res.json({ sales_reps: rows });
});

router.post('/sales-reps', async (req, res) => {
  const { full_name, phone, email, commission_type, commission_value } = req.body;
  if (!full_name) return res.status(400).json({ error: 'full_name required' });
  const type = 'percent';
  const value = Math.max(0, parseFloat(commission_value) || 0);
  const repId = genId('REP');
  try {
    await req.db.execute(
      'INSERT INTO sales_reps (rep_id, full_name, phone, email, commission_type, commission_value) VALUES (?, ?, ?, ?, ?, ?)',
      [repId, full_name, phone || null, email || null, type, value]);
    res.json({ rep_id: repId, full_name, commission_type: type, commission_value: value });
  } catch (err) {
    console.error('[CREATE SALES REP]', err.message);
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A sales rep with that phone or email already exists' });
    res.status(500).json({ error: err.message });
  }
});

router.put('/sales-reps/:repId', async (req, res) => {
  const { full_name, phone, email, commission_type, commission_value } = req.body;
  const type = 'percent';
  const value = Math.max(0, parseFloat(commission_value) || 0);
  try {
    await req.db.execute(
      'UPDATE sales_reps SET full_name = COALESCE(?, full_name), phone = COALESCE(?, phone), email = COALESCE(?, email), commission_type = ?, commission_value = ? WHERE rep_id = ?',
      [full_name || null, phone || null, email || null, type, value, req.params.repId]);
    res.json({ updated: true, rep_id: req.params.repId });
  } catch (err) {
    console.error('[UPDATE SALES REP]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/sales-reps/:repId', async (req, res) => {
  const [used] = await req.db.execute('SELECT COUNT(*) AS c FROM schools WHERE sales_rep_id = ?', [req.params.repId]);
  if (used[0]?.c > 0) {
    return res.status(409).json({ error: `Rep is assigned to ${used[0].c} school(s). Reassign or delete those schools first.` });
  }
  await req.db.execute('DELETE FROM sales_reps WHERE rep_id = ?', [req.params.repId]);
  res.json({ deleted: true });
});

// FEES
router.get('/fees', async (req, res) => {
  const { school_id } = req.query;
  let sql = 'SELECT f.*, s.school_name FROM fee_structures f JOIN schools s ON f.school_id = s.school_id';
  const params = [];
  if (school_id) { sql += ' WHERE f.school_id = ?'; params.push(school_id); }
  sql += ' ORDER BY s.school_name, f.fee_name';
  const [rows] = await req.db.execute(sql, params);
  res.json({ fees: rows });
});

router.post('/fees', async (req, res) => {
  const { school_id, fee_name, amount, term, academic_year, is_optional } = req.body;
  if (!school_id || !fee_name || !amount || !term || !academic_year) return res.status(400).json({ error: 'school_id, fee_name, amount, term, academic_year required' });
  const [r] = await req.db.execute('INSERT INTO fee_structures (school_id, fee_name, amount, term, academic_year, is_optional) VALUES (?, ?, ?, ?, ?, ?)', [school_id, fee_name, amount, term, academic_year, is_optional || false]);
  res.json({ fee_id: r.insertId, fee_name });
});

router.delete('/fees/:id', async (req, res) => {
  await req.db.execute('DELETE FROM fee_assignments WHERE fee_id = ?', [req.params.id]);
  await req.db.execute('DELETE FROM fee_structures WHERE fee_id = ?', [req.params.id]);
  res.json({ deleted: true });
});

// REPORT SETTINGS PER SCHOOL
router.get('/report-settings', async (req, res) => {
  const { school_id } = req.query;
  if (!school_id) return res.status(400).json({ error: 'school_id required' });

  const [rows] = await req.db.execute(
    'SELECT school_id, template_name, show_teacher_name, show_teacher_signature, show_final_remarks, show_recommendation, teacher_name, teacher_signature, final_remarks, recommendation_text, layout_json, created_at, updated_at FROM school_report_settings WHERE school_id = ?',
    [school_id]
  );

  const settings = rows[0] || {
    school_id,
    template_name: 'Default Report',
    show_teacher_name: true,
    show_teacher_signature: true,
    show_final_remarks: true,
    show_recommendation: true,
    teacher_name: null,
    teacher_signature: null,
    final_remarks: null,
    recommendation_text: null,
    layout_json: null
  };

  res.json({ settings });
});

router.post('/report-settings', async (req, res) => {
  const {
    school_id,
    template_name,
    show_teacher_name,
    show_teacher_signature,
    show_final_remarks,
    show_recommendation,
    teacher_name,
    teacher_signature,
    final_remarks,
    recommendation_text,
    layout_json
  } = req.body;

  if (!school_id) return res.status(400).json({ error: 'school_id required' });

  const payload = {
    school_id,
    template_name: template_name || 'Default Report',
    show_teacher_name: show_teacher_name !== false,
    show_teacher_signature: show_teacher_signature !== false,
    show_final_remarks: show_final_remarks !== false,
    show_recommendation: show_recommendation !== false,
    teacher_name: teacher_name || null,
    teacher_signature: teacher_signature || null,
    final_remarks: final_remarks || null,
    recommendation_text: recommendation_text || null,
    layout_json: layout_json ? JSON.stringify(layout_json) : null
  };

  await req.db.execute(
    `INSERT INTO school_report_settings (
      school_id,
      template_name,
      show_teacher_name,
      show_teacher_signature,
      show_final_remarks,
      show_recommendation,
      teacher_name,
      teacher_signature,
      final_remarks,
      recommendation_text,
      layout_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      template_name = VALUES(template_name),
      show_teacher_name = VALUES(show_teacher_name),
      show_teacher_signature = VALUES(show_teacher_signature),
      show_final_remarks = VALUES(show_final_remarks),
      show_recommendation = VALUES(show_recommendation),
      teacher_name = VALUES(teacher_name),
      teacher_signature = VALUES(teacher_signature),
      final_remarks = VALUES(final_remarks),
      recommendation_text = VALUES(recommendation_text),
      layout_json = VALUES(layout_json)`,
    [
      payload.school_id,
      payload.template_name,
      payload.show_teacher_name,
      payload.show_teacher_signature,
      payload.show_final_remarks,
      payload.show_recommendation,
      payload.teacher_name,
      payload.teacher_signature,
      payload.final_remarks,
      payload.recommendation_text,
      payload.layout_json
    ]
  );

  res.json({ saved: true, school_id });
});

// SYSTEM EMAIL TEMPLATES — templates are editable by authenticated administrators.
router.get('/email-templates', async (req, res) => {
  try {
    const messaging = require('../services/messaging');
    const templates = {};
    for (const key of Object.keys(messaging.EMAIL_TEMPLATE_DEFAULTS)) {
      templates[key] = await messaging.getEmailTemplate(req.db, key);
      templates[key].label = messaging.EMAIL_TEMPLATE_DEFAULTS[key].label;
    }
    res.json({ templates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/email-templates/:key', async (req, res) => {
  const messaging = require('../services/messaging');
  const key = req.params.key;
  if (!messaging.EMAIL_TEMPLATE_DEFAULTS[key]) return res.status(404).json({ error: 'Email template not found' });
  const fields = ['subject', 'html', 'text'];
  for (const field of fields) {
    if (typeof req.body[field] !== 'string') return res.status(400).json({ error: field + ' must be text' });
    if (req.body[field].length > (field === 'subject' ? 500 : 100000)) {
      return res.status(400).json({ error: field + ' is too long' });
    }
  }
  if (key === 'otp_verification') {
    const validation = messaging.validateOtpHtml(req.body.html);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.reason });
    }
  }
  try {
    for (const field of fields) {
      const settingKey = 'email_template_' + key + '_' + field;
      await req.db.execute(
        'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
        [settingKey, req.body[field]]
      );
    }
    res.json({ saved: true, key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/email-templates/:key', async (req, res) => {
  const messaging = require('../services/messaging');
  const key = req.params.key;
  if (!messaging.EMAIL_TEMPLATE_DEFAULTS[key]) return res.status(404).json({ error: 'Email template not found' });
  try {
    await req.db.execute('DELETE FROM app_settings WHERE setting_key IN (?, ?, ?)', ['email_template_' + key + '_subject', 'email_template_' + key + '_html', 'email_template_' + key + '_text']);
    res.json({ reset: true, key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/email-templates/:key/test', async (req, res) => {
  const messaging = require('../services/messaging');
  const key = req.params.key;
  if (!messaging.EMAIL_TEMPLATE_DEFAULTS[key]) return res.status(404).json({ error: 'Email template not found' });
  try {
    const result = await messaging.sendEmailTemplateTest(req.db, key, ADMIN_EMAIL);
    res.json({ success: result.status === 'sent', status: result.status, recipient: ADMIN_EMAIL, error: result.error || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// SETTINGS
router.get('/settings', async (req, res) => {
  const [rows] = await req.db.execute('SELECT setting_key, setting_value FROM app_settings ORDER BY setting_key');
  const settings = {};
  for (const r of rows) settings[r.setting_key] = r.setting_value;
  res.json({ settings });
});

router.post('/settings', async (req, res) => {
  const { settings } = req.body;
  if (!settings || typeof settings !== 'object') return res.status(400).json({ error: 'settings object required' });
  for (const [key, value] of Object.entries(settings)) {
    await req.db.execute(
      'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?',
      [key, String(value), String(value)]
    );
  }
  res.json({ updated: true });
});

// REVENUE — premium subscription revenue only (admin revenue, NOT school fees)
router.get('/revenue', async (req, res) => {
  const [totals] = await req.db.execute(
    "SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM premium_subscriptions WHERE payment_status = 'paid'"
  );
  const [monthly] = await req.db.execute(
    "SELECT DATE_FORMAT(COALESCE(activated_at, created_at), '%Y-%m') AS month, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM premium_subscriptions WHERE payment_status = 'paid' GROUP BY month ORDER BY month DESC LIMIT 12"
  );
  const [byModel] = await req.db.execute(
    "SELECT payment_model, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM premium_subscriptions WHERE payment_status = 'paid' GROUP BY payment_model"
  );
  const [premium] = await req.db.execute(
    "SELECT COUNT(*) AS count FROM parent_profiles WHERE is_premium = TRUE AND (premium_expires_at IS NULL OR premium_expires_at > NOW())"
  );
  res.json({
    totals: { amount: totals[0]?.total || 0, transactions: totals[0]?.count || 0 },
    monthly: monthly || [],
    byModel: byModel || [],
    premiumParents: premium[0]?.count || 0
  });
});

// REVENUE BY SALES REP — premium subscriptions per sales rep
router.get('/revenue/sales-reps', async (req, res) => {
  const [rows] = await req.db.execute(
    `SELECT sr.rep_id, sr.full_name, sr.phone, sr.email,
            COALESCE(SUM(ps.amount), 0) AS revenue,
            COUNT(ps.subscription_id) AS transactions,
            COUNT(DISTINCT sc.school_id) AS schools_count
     FROM sales_reps sr
     LEFT JOIN schools sc ON sc.sales_rep_id = sr.rep_id
     LEFT JOIN premium_subscriptions ps ON ps.school_id = sc.school_id AND ps.payment_status = 'paid'
     GROUP BY sr.rep_id, sr.full_name, sr.phone, sr.email
     ORDER BY revenue DESC`
  );
  res.json({ sales_rep_revenue: rows });
});

// PREMIUM REVENUE BY SALES REP AND SCHOOL
router.get('/revenue/premium-by-sales-rep', async (req, res) => {
  try {
    const [rows] = await req.db.execute(
      `SELECT sr.rep_id,
              sr.full_name AS rep_name,
              sc.school_id,
              sc.school_name,
              COALESCE(SUM(ps.amount), 0) AS revenue,
              COUNT(ps.subscription_id) AS transactions
       FROM sales_reps sr
       JOIN schools sc ON sc.sales_rep_id = sr.rep_id
       LEFT JOIN premium_subscriptions ps ON ps.school_id = sc.school_id AND ps.payment_status = 'paid'
       GROUP BY sr.rep_id, sr.full_name, sc.school_id, sc.school_name
       ORDER BY sr.full_name, sc.school_name`
    );

    // Transform into nested structure: [{ rep_id, rep_name, schools: [{school_id, school_name, revenue, transactions}, ...] }, ...]
    const map = {};
    for (const r of rows) {
      if (!map[r.rep_id]) {
        map[r.rep_id] = { rep_id: r.rep_id, rep_name: r.rep_name, schools: [] };
      }
      map[r.rep_id].schools.push({ school_id: r.school_id, school_name: r.school_name, revenue: Number(r.revenue), transactions: r.transactions });
    }
    const result = Object.values(map);
    res.json({ premium_revenue_by_rep: result });
  } catch (err) {
    console.error('premium-by-sales-rep error:', err.message);
    res.status(500).json({ error: 'Failed to compute premium revenue' });
  }
});

// Stats (for dashboard) — revenue figures are premium subscription revenue, not school fees
router.get('/_stats', async (req, res) => {
  async function cnt(table) { try { const [[r]] = await req.db.execute(`SELECT COUNT(*) AS c FROM \`${table}\``); return r.c; } catch { return '—'; } }
  const [revenue] = await req.db.execute("SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count FROM premium_subscriptions WHERE payment_status = 'paid'");
  const [premium] = await req.db.execute(
    "SELECT COUNT(*) AS count FROM parent_profiles WHERE is_premium = TRUE AND (premium_expires_at IS NULL OR premium_expires_at > NOW())"
  );
  res.json({
    schools: await cnt('schools'),
    sales_reps: await cnt('sales_reps'),
    teachers: await cnt('teachers'),
    students: await cnt('students'),
    parents: await cnt('parent_profiles'),
    attendance: await cnt('attendance_logs'),
    premium_subscriptions: revenue[0]?.count || 0,
    assessments: await cnt('assessments'),
    campaigns: await cnt('marketplace_campaigns'),
    premium_parents: premium[0]?.count || 0,
    revenue: revenue[0]?.total || 0
  });
});

// PROMOTION: preview and commit promotions/graduations
// POST /admin/api/promote
// Body: { student_ids: ["STU001","STU002"], performed_by: "TCH123", preview: true }
router.post('/promote', async (req, res) => {
  const { student_ids, performed_by, preview } = req.body;
  if (!Array.isArray(student_ids) || student_ids.length === 0) return res.status(400).json({ error: 'student_ids array required' });

  // Fetch students and their class info
  const placeholders = student_ids.map(() => '?').join(',');
  const [students] = await req.db.execute(
    `SELECT s.student_id, s.full_name, s.class_id, c.class_name, c.class_rank, c.school_id
     FROM students s JOIN classes c ON s.class_id = c.class_id
     WHERE s.student_id IN (${placeholders})`,
    student_ids
  );

  const foundIds = new Set(students.map(s => s.student_id));
  const missing = student_ids.filter(id => !foundIds.has(id));

  // Build preview rows (determine next class per student)
  const previewRows = [];
  for (const s of students) {
    const nextRank = (s.class_rank === null || s.class_rank === undefined) ? null : s.class_rank + 1;
    let next = null;
    if (nextRank !== null) {
      const [nextRows] = await req.db.execute('SELECT class_id, class_name, class_rank FROM classes WHERE school_id = ? AND class_rank = ?', [s.school_id, nextRank]);
      next = nextRows[0] || null;
    }
    previewRows.push({
      student_id: s.student_id,
      full_name: s.full_name,
      from_class_id: s.class_id,
      from_class_name: s.class_name,
      from_rank: s.class_rank,
      to_class_id: next ? next.class_id : null,
      to_class_name: next ? next.class_name : null,
      action: next ? 'Promote' : 'Graduate'
    });
  }

  if (preview) return res.json({ preview: previewRows, missing });

  // Perform transactional promotion/graduation
  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();

    const promoteList = previewRows.filter(r => r.to_class_id);
    const graduateList = previewRows.filter(r => !r.to_class_id);

    // Insert promotion_history for those promoted
    if (promoteList.length > 0) {
      const valuePlaceholders = promoteList.map(() => '(?, ?, ?, ?, ?)').join(',');
      const params = [];
      promoteList.forEach(p => {
        params.push(p.student_id, p.from_class_id, p.to_class_id, 'Promoted', performed_by || null);
      });
      await conn.execute(`INSERT INTO promotion_history (student_id, from_class_id, to_class_id, action, performed_by) VALUES ${valuePlaceholders}`, params);

      // Update students.class_id using CASE so each student can get a different target class
      let caseSql = 'CASE student_id';
      const caseParams = [];
      promoteList.forEach(p => {
        caseSql += ' WHEN ? THEN ?';
        caseParams.push(p.student_id, p.to_class_id);
      });
      caseSql += ' END';
      const wherePlaceholders = promoteList.map(() => '?').join(',');
      const updateSql = `UPDATE students SET class_id = ${caseSql} WHERE student_id IN (${wherePlaceholders})`;
      await conn.execute(updateSql, [...caseParams, ...promoteList.map(p => p.student_id)]);
    }

    // Insert promotion_history for graduates (to_class_id = NULL)
    if (graduateList.length > 0) {
      const valuePlaceholders = graduateList.map(() => '(?, ?, ?, ?, ?)').join(',');
      const params = [];
      graduateList.forEach(g => {
        params.push(g.student_id, g.from_class_id, null, 'Graduated', performed_by || null);
      });
      await conn.execute(`INSERT INTO promotion_history (student_id, from_class_id, to_class_id, action, performed_by) VALUES ${valuePlaceholders}`, params);
    }

    await conn.commit();
    return res.json({ promoted: promoteList.length, graduated: graduateList.length, missing, details: previewRows });
  } catch (err) {
    await conn.rollback();
    return res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});


// ============================================================
// COMMISSION MANAGEMENT
// ============================================================

// Helper: calculate commission for a rep for a given term/year
async function calcRepCommission(db, repId, term, year) {
  // Pull parent-pays revenue: sum of amounts in premium_subscriptions
  const [parentRows] = await db.execute(
    `SELECT
       sc.school_id,
       sc.school_name,
       sr.commission_type,
       sr.commission_value,
       COALESCE(SUM(ps.amount), 0) AS parent_revenue,
       COUNT(ps.subscription_id)   AS transactions
     FROM schools sc
     JOIN sales_reps sr ON sc.sales_rep_id = sr.rep_id
     LEFT JOIN premium_subscriptions ps
            ON ps.school_id = sc.school_id
           AND ps.payment_status = 'paid'
           AND ps.payment_model = 'parent'
           AND ps.term = ?
           AND ps.year = ?
     WHERE sc.sales_rep_id = ?
     GROUP BY sc.school_id, sc.school_name, sr.commission_type, sr.commission_value`,
    [term, year, repId]
  );

  // Pull school-pays revenue: sum of completed bulk payments
  const [bulkRows] = await db.execute(
    `SELECT
       sc.school_id,
       COALESCE(SUM(bp.amount), 0)  AS bulk_revenue,
       COUNT(bp.payment_id)          AS bulk_transactions
     FROM schools sc
     LEFT JOIN premium_bulk_payments bp
            ON bp.school_id = sc.school_id
           AND bp.payment_status = 'completed'
           AND bp.term = ?
           AND bp.year = ?
     WHERE sc.sales_rep_id = ?
     GROUP BY sc.school_id`,
    [term, year, repId]
  );

  // Index bulk revenue and transaction count by school_id for fast lookup
  const bulkBySchool = {};
  for (const b of bulkRows) {
    bulkBySchool[b.school_id] = {
      revenue:      Number(b.bulk_revenue),
      transactions: Number(b.bulk_transactions),
    };
  }

  let totalRevenue = 0;
  let totalCommission = 0;
  const breakdown = [];

  for (const row of parentRows) {
    const parentRev   = Number(row.parent_revenue);
    const bulk        = bulkBySchool[row.school_id] || { revenue: 0, transactions: 0 };
    const rev         = parentRev + bulk.revenue;
    // Total transactions = parent subscriptions + bulk payment events
    const totalTxns   = Number(row.transactions) + bulk.transactions;

    const comm = rev * (Number(row.commission_value) / 100);

    totalRevenue    += rev;
    totalCommission += comm;

    breakdown.push({
      school_id:    row.school_id,
      school_name:  row.school_name,
      revenue:      rev,
      transactions: totalTxns,
      commission:   Math.round(comm * 100) / 100
    });
  }

  return {
    rep_id:            repId,
    term,
    year,
    revenue_base:      Math.round(totalRevenue * 100) / 100,
    commission_amount: Math.round(totalCommission * 100) / 100,
    breakdown
  };
}

// GET /admin/api/commission/terms
// Returns distinct term+year combos for which premium payments exist
router.get('/commission/terms', async (req, res) => {
  try {
    const [rows] = await req.db.execute(
      `SELECT DISTINCT term, year
       FROM premium_subscriptions
       WHERE payment_status = 'paid'
       ORDER BY year DESC, term DESC`
    );
    res.json({ terms: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /admin/api/commission/calculate?rep_id=&term=&year=
// Preview commission for a rep in a term (does not save)
router.get('/commission/calculate', async (req, res) => {
  const { rep_id, term, year } = req.query;
  if (!rep_id || !term || !year) return res.status(400).json({ error: 'rep_id, term, year required' });
  try {
    const result = await calcRepCommission(req.db, rep_id, term, parseInt(year));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /admin/api/commission/payments?rep_id=&status=&term=&year=
router.get('/commission/payments', async (req, res) => {
  const { rep_id, status, term, year } = req.query;
  let sql = `SELECT cp.*, sr.full_name AS rep_name, sr.phone AS rep_phone, sr.email AS rep_email
             FROM commission_payments cp
             JOIN sales_reps sr ON cp.rep_id = sr.rep_id
             WHERE 1=1`;
  const params = [];
  if (rep_id) { sql += ' AND cp.rep_id = ?'; params.push(rep_id); }
  if (status) { sql += ' AND cp.payment_status = ?'; params.push(status); }
  if (term)   { sql += ' AND cp.term = ?'; params.push(term); }
  if (year)   { sql += ' AND cp.year = ?'; params.push(parseInt(year)); }
  sql += ' ORDER BY cp.created_at DESC';
  try {
    const [rows] = await req.db.execute(sql, params);
    res.json({ payments: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/api/commission/payments
// Sales rep requests a commission payment for a term
router.post('/commission/payments', async (req, res) => {
  const { rep_id, term, year, request_notes } = req.body;
  if (!rep_id || !term || !year) return res.status(400).json({ error: 'rep_id, term, year required' });

  try {
    // Verify rep exists
    const [repRows] = await req.db.execute('SELECT rep_id FROM sales_reps WHERE rep_id = ?', [rep_id]);
    if (!repRows.length) return res.status(404).json({ error: 'Sales rep not found' });

    // Check for duplicate
    const [existing] = await req.db.execute(
      'SELECT payment_id, payment_status FROM commission_payments WHERE rep_id = ? AND term = ? AND year = ?',
      [rep_id, term, parseInt(year)]
    );
    if (existing.length) {
      return res.status(409).json({
        error: `A payment request for ${term} ${year} already exists`,
        existing: existing[0]
      });
    }

    // Calculate commission
    const calc = await calcRepCommission(req.db, rep_id, term, parseInt(year));

    if (calc.commission_amount <= 0) {
      return res.status(400).json({ error: `No commission earned for ${term} ${year}. Revenue was KSh ${calc.revenue_base}.` });
    }

    // Insert payment request
    const [result] = await req.db.execute(
      `INSERT INTO commission_payments (rep_id, term, year, commission_amount, revenue_base, payment_status, request_notes)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      [rep_id, term, parseInt(year), calc.commission_amount, calc.revenue_base, request_notes || null]
    );

    // Save per-school breakdown
    for (const row of calc.breakdown) {
      await req.db.execute(
        `INSERT IGNORE INTO commission_calculations
           (rep_id, school_id, term, year, revenue_amount, commission_type, commission_value, calculated_commission)
         SELECT ?, ?, ?, ?, ?, commission_type, commission_value, ?
         FROM sales_reps WHERE rep_id = ?`,
        [rep_id, row.school_id, term, parseInt(year), row.revenue, row.commission, rep_id]
      );
    }

    // Audit log
    await req.db.execute(
      `INSERT INTO commission_audit_log (action_type, payment_id, rep_id, term, year, performed_by, details)
       VALUES ('requested', ?, ?, ?, ?, ?, ?)`,
      [result.insertId, rep_id, term, parseInt(year), rep_id,
       JSON.stringify({ commission_amount: calc.commission_amount, revenue_base: calc.revenue_base })]
    );

    res.json({
      payment_id:        result.insertId,
      rep_id,
      term,
      year:              parseInt(year),
      commission_amount: calc.commission_amount,
      revenue_base:      calc.revenue_base,
      payment_status:    'pending',
      breakdown:         calc.breakdown
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /admin/api/commission/payments/:paymentId/approve
router.put('/commission/payments/:paymentId/approve', async (req, res) => {
  const { paymentId } = req.params;
  const { approved_by, payment_reference } = req.body;

  try {
    const [rows] = await req.db.execute(
      'SELECT * FROM commission_payments WHERE payment_id = ?', [paymentId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Payment not found' });
    if (rows[0].payment_status !== 'pending') {
      return res.status(409).json({ error: `Payment is already ${rows[0].payment_status}` });
    }

    await req.db.execute(
      `UPDATE commission_payments
         SET payment_status = 'approved', approved_by = ?, approved_at = NOW(), payment_reference = ?
       WHERE payment_id = ?`,
      [approved_by || 'admin', payment_reference || null, paymentId]
    );

    await req.db.execute(
      `INSERT INTO commission_audit_log (action_type, payment_id, rep_id, term, year, performed_by, details)
       VALUES ('approved', ?, ?, ?, ?, ?, ?)`,
      [paymentId, rows[0].rep_id, rows[0].term, rows[0].year, approved_by || 'admin',
       JSON.stringify({ commission_amount: rows[0].commission_amount })]
    );

    res.json({ updated: true, payment_id: parseInt(paymentId), payment_status: 'approved' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /admin/api/commission/payments/:paymentId/reject
router.put('/commission/payments/:paymentId/reject', async (req, res) => {
  const { paymentId } = req.params;
  const { rejected_by, rejection_reason } = req.body;

  try {
    const [rows] = await req.db.execute(
      'SELECT * FROM commission_payments WHERE payment_id = ?', [paymentId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Payment not found' });
    if (rows[0].payment_status !== 'pending') {
      return res.status(409).json({ error: `Payment is already ${rows[0].payment_status}` });
    }

    await req.db.execute(
      `UPDATE commission_payments
         SET payment_status = 'failed', approved_by = ?, approved_at = NOW(), rejection_reason = ?
       WHERE payment_id = ?`,
      [rejected_by || 'admin', rejection_reason || null, paymentId]
    );

    await req.db.execute(
      `INSERT INTO commission_audit_log (action_type, payment_id, rep_id, term, year, performed_by, details)
       VALUES ('rejected', ?, ?, ?, ?, ?, ?)`,
      [paymentId, rows[0].rep_id, rows[0].term, rows[0].year, rejected_by || 'admin',
       JSON.stringify({ rejection_reason })]
    );

    res.json({ updated: true, payment_id: parseInt(paymentId), payment_status: 'rejected' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /admin/api/commission/payments/:paymentId/mark-paid
router.put('/commission/payments/:paymentId/mark-paid', async (req, res) => {
  const { paymentId } = req.params;
  const { paid_by, payment_reference } = req.body;

  try {
    const [rows] = await req.db.execute(
      'SELECT * FROM commission_payments WHERE payment_id = ?', [paymentId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Payment not found' });
    if (rows[0].payment_status !== 'approved') {
      return res.status(409).json({ error: 'Only approved payments can be marked as paid' });
    }

    await req.db.execute(
      `UPDATE commission_payments
         SET payment_status = 'paid', paid_at = NOW(), payment_reference = COALESCE(?, payment_reference)
       WHERE payment_id = ?`,
      [payment_reference || null, paymentId]
    );

    await req.db.execute(
      `INSERT INTO commission_audit_log (action_type, payment_id, rep_id, term, year, performed_by, details)
       VALUES ('paid', ?, ?, ?, ?, ?, ?)`,
      [paymentId, rows[0].rep_id, rows[0].term, rows[0].year, paid_by || 'admin',
       JSON.stringify({ commission_amount: rows[0].commission_amount, payment_reference })]
    );

    // Credit the rep's wallet
    try {
      const commAmt = Number(rows[0].commission_amount);
      const repId   = rows[0].rep_id;
      await req.db.execute(
        'INSERT INTO rep_wallets (rep_id, balance, total_credited, total_withdrawn) VALUES (?, ?, ?, 0) ON DUPLICATE KEY UPDATE balance = balance + VALUES(balance), total_credited = total_credited + VALUES(total_credited)',
        [repId, commAmt, commAmt]
      );
      const [[w]] = await req.db.execute('SELECT balance FROM rep_wallets WHERE rep_id = ?', [repId]);
      await req.db.execute(
        "INSERT INTO wallet_transactions (rep_id, txn_type, amount, balance_after, description, reference_id, reference_type) VALUES (?, 'credit', ?, ?, ?, ?, 'commission_payment')",
        [repId, commAmt, Number(w.balance), `Commission payout: ${rows[0].term} ${rows[0].year}`, String(paymentId)]
      );
    } catch (walletErr) {
      console.error('[WALLET CREDIT]', walletErr.message);
      // Non-blocking — commission payment still marked paid
    }

    res.json({ updated: true, payment_id: parseInt(paymentId), payment_status: 'paid' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /admin/api/commission/audit-log?rep_id=&payment_id=
router.get('/commission/audit-log', async (req, res) => {
  const { rep_id, payment_id } = req.query;
  let sql = 'SELECT * FROM commission_audit_log WHERE 1=1';
  const params = [];
  if (rep_id)     { sql += ' AND rep_id = ?';     params.push(rep_id); }
  if (payment_id) { sql += ' AND payment_id = ?'; params.push(parseInt(payment_id)); }
  sql += ' ORDER BY created_at DESC LIMIT 200';
  try {
    const [rows] = await req.db.execute(sql, params);
    res.json({ audit_log: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// FIXED: GET /admin/api/revenue/sales-reps?term=&year=
// Now supports term/year filtering. Falls back to all-time if no params given.
router.get('/revenue/sales-reps-by-term', async (req, res) => {
  const { term, year } = req.query;
  let psJoinCondition = 'ps.school_id = sc.school_id AND ps.payment_status = \'paid\'';
  const params = [];
  if (term && year) {
    psJoinCondition += ' AND ps.term = ? AND ps.year = ?';
    params.push(term, parseInt(year));
  }
  try {
    const [rows] = await req.db.execute(
      `SELECT sr.rep_id, sr.full_name, sr.phone, sr.email,
              sr.commission_type, sr.commission_value,
              COALESCE(SUM(ps.amount), 0) AS revenue,
              COUNT(ps.subscription_id) AS transactions,
              COUNT(DISTINCT sc.school_id) AS schools_count
       FROM sales_reps sr
       LEFT JOIN schools sc ON sc.sales_rep_id = sr.rep_id
       LEFT JOIN premium_subscriptions ps ON ${psJoinCondition}
       GROUP BY sr.rep_id, sr.full_name, sr.phone, sr.email, sr.commission_type, sr.commission_value
       ORDER BY revenue DESC`,
      params
    );

    // Compute estimated commission per rep
    const result = rows.map(r => {
      const rev = Number(r.revenue);
      const commission = rev * (Number(r.commission_value) / 100);
      return { ...r, revenue: rev, estimated_commission: Math.round(commission * 100) / 100 };
    });

    res.json({ sales_rep_revenue: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Wallet Admin Routes ──────────────────────────────────────────────────────

// GET /admin/api/wallets — all rep wallets summary
router.get('/wallets', async (req, res) => {
  try {
    const [rows] = await req.db.execute(
      `SELECT sr.rep_id, sr.full_name, sr.phone,
              COALESCE(w.balance, 0)          AS balance,
              COALESCE(w.total_credited, 0)   AS total_credited,
              COALESCE(w.total_withdrawn, 0)  AS total_withdrawn
       FROM sales_reps sr
       LEFT JOIN rep_wallets w ON w.rep_id = sr.rep_id
       ORDER BY sr.full_name`
    );
    res.json({ wallets: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /admin/api/wallets/:repId — single rep wallet detail
router.get('/wallets/:repId', async (req, res) => {
  try {
    const [repRows] = await req.db.execute('SELECT rep_id, full_name, phone FROM sales_reps WHERE rep_id = ?', [req.params.repId]);
    if (!repRows.length) return res.status(404).json({ error: 'Rep not found' });
    await req.db.execute(
      'INSERT IGNORE INTO rep_wallets (rep_id, balance, total_credited, total_withdrawn) VALUES (?, 0, 0, 0)',
      [req.params.repId]
    );
    const [[wallet]] = await req.db.execute('SELECT balance, total_credited, total_withdrawn FROM rep_wallets WHERE rep_id = ?', [req.params.repId]);
    const [txns] = await req.db.execute(
      'SELECT txn_id, txn_type, amount, balance_after, description, reference_type, created_at FROM wallet_transactions WHERE rep_id = ? ORDER BY created_at DESC LIMIT 100',
      [req.params.repId]
    );
    const [withdrawals] = await req.db.execute(
      'SELECT withdrawal_id, amount, status, mpesa_phone, mpesa_reference, requested_at, completed_at, failure_reason FROM wallet_withdrawals WHERE rep_id = ? ORDER BY requested_at DESC',
      [req.params.repId]
    );
    res.json({
      rep: repRows[0],
      balance:         Number(wallet.balance),
      total_credited:  Number(wallet.total_credited),
      total_withdrawn: Number(wallet.total_withdrawn),
      transactions:    txns,
      withdrawals:     withdrawals,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



/* ── Sales representative withdrawal settings ─────────────────────────────── */
// GET /admin/api/wallet-withdrawal-settings
router.get('/wallet-withdrawal-settings', async (req, res) => {
  try {
    await req.db.execute(`CREATE TABLE IF NOT EXISTS sales_rep_withdrawal_settings (
      settings_id TINYINT NOT NULL PRIMARY KEY,
      min_direct_amount DECIMAL(10,2) NOT NULL DEFAULT 100.00,
      max_direct_amount DECIMAL(10,2) NOT NULL DEFAULT 150000.00,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await req.db.execute(
      'INSERT IGNORE INTO sales_rep_withdrawal_settings (settings_id, min_direct_amount, max_direct_amount) VALUES (1, ?, ?)',
      [Number(process.env.MPESA_B2C_MIN_DIRECT_AMOUNT || 100), Number(process.env.MPESA_B2C_MAX_DIRECT_AMOUNT || 150000)]
    );
    const [[settings]] = await req.db.execute(
      'SELECT min_direct_amount, max_direct_amount, updated_at FROM sales_rep_withdrawal_settings WHERE settings_id = 1'
    );
    res.json(settings);
  } catch (err) {
    console.error('[ADMIN WITHDRAWAL SETTINGS GET]', err.message);
    res.status(500).json({ error: 'Unable to load withdrawal settings' });
  }
});

// PUT /admin/api/wallet-withdrawal-settings
router.put('/wallet-withdrawal-settings', async (req, res) => {
  const minimum = Number(req.body?.min_direct_amount);
  const maximum = Number(req.body?.max_direct_amount);
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum <= 0 ||
      maximum < minimum || !Number.isInteger(minimum) || !Number.isInteger(maximum)) {
    return res.status(400).json({ error: 'Minimum and maximum must be positive whole KSh amounts, with maximum not below minimum.' });
  }
  try {
    await req.db.execute(`CREATE TABLE IF NOT EXISTS sales_rep_withdrawal_settings (
      settings_id TINYINT NOT NULL PRIMARY KEY,
      min_direct_amount DECIMAL(10,2) NOT NULL DEFAULT 100.00,
      max_direct_amount DECIMAL(10,2) NOT NULL DEFAULT 150000.00,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await req.db.execute(
      'INSERT INTO sales_rep_withdrawal_settings (settings_id, min_direct_amount, max_direct_amount) VALUES (1, ?, ?) ON DUPLICATE KEY UPDATE min_direct_amount = VALUES(min_direct_amount), max_direct_amount = VALUES(max_direct_amount)',
      [minimum, maximum]
    );
    res.json({ updated: true, min_direct_amount: minimum, max_direct_amount: maximum });
  } catch (err) {
    console.error('[ADMIN WITHDRAWAL SETTINGS PUT]', err.message);
    res.status(500).json({ error: 'Unable to save withdrawal settings' });
  }
});

/* ── Sales representative withdrawal approvals ────────────────────────────── */
// GET /admin/api/wallet-withdrawals — current global lock and recent payout ledger
router.get('/wallet-withdrawals', async (req, res) => {
  try {
    await req.db.execute(`CREATE TABLE IF NOT EXISTS sales_rep_withdrawal_lock (
      lock_id TINYINT NOT NULL PRIMARY KEY,
      withdrawal_id BIGINT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await req.db.execute('INSERT IGNORE INTO sales_rep_withdrawal_lock (lock_id, withdrawal_id) VALUES (1, NULL)');
    const [[lock]] = await req.db.execute(
      `SELECT l.withdrawal_id, l.updated_at, w.rep_id, sr.full_name, w.amount,
              w.mpesa_phone, w.status, w.mpesa_reference, w.requested_at
       FROM sales_rep_withdrawal_lock l
       LEFT JOIN wallet_withdrawals w ON w.withdrawal_id = l.withdrawal_id
       LEFT JOIN sales_reps sr ON sr.rep_id = w.rep_id
       WHERE l.lock_id = 1`
    );
    const [rows] = await req.db.execute(
      `SELECT w.withdrawal_id, w.rep_id, sr.full_name, sr.phone AS rep_phone,
              w.amount, w.mpesa_phone, w.status, w.mpesa_reference,
              w.requested_at, w.completed_at, w.failure_reason
       FROM wallet_withdrawals w
       JOIN sales_reps sr ON sr.rep_id = w.rep_id
       ORDER BY w.requested_at DESC LIMIT 200`
    );
    res.json({ active_withdrawal: lock?.withdrawal_id ? lock : null, withdrawals: rows });
  } catch (err) {
    console.error('[ADMIN WITHDRAWALS GET]', err.message);
    res.status(500).json({ error: 'Unable to load withdrawal ledger' });
  }
});

// GET /admin/api/wallet-withdrawals/pending
router.get('/wallet-withdrawals/pending', async (req, res) => {
  try {
    const [rows] = await req.db.execute(
      `SELECT w.withdrawal_id, w.rep_id, sr.full_name, sr.phone AS rep_phone,
              w.amount, w.mpesa_phone, w.status, w.requested_at
       FROM wallet_withdrawals w
       JOIN sales_reps sr ON sr.rep_id = w.rep_id
       WHERE w.status = 'pending'
       ORDER BY w.requested_at ASC`
    );
    res.json({ withdrawals: rows });
  } catch (err) {
    console.error('[ADMIN WITHDRAWALS PENDING]', err.message);
    res.status(500).json({ error: 'Unable to load pending withdrawals' });
  }
});

// PUT /admin/api/wallet-withdrawals/:withdrawalId/approve
// Approval submits the existing request through the same platform B2C account.
router.put('/wallet-withdrawals/:withdrawalId/approve', async (req, res) => {
  const withdrawalId = Number(req.params.withdrawalId);
  if (!Number.isSafeInteger(withdrawalId) || withdrawalId <= 0) {
    return res.status(400).json({ error: 'Invalid withdrawal ID' });
  }
  const conn = await req.db.getConnection();
  let repId, amount, phone, committed = false;
  try {
    const mpesa = require('../services/mpesa');
    mpesa.validateB2cConfig();
    await conn.execute(`CREATE TABLE IF NOT EXISTS sales_rep_withdrawal_lock (
      lock_id TINYINT NOT NULL PRIMARY KEY,
      withdrawal_id BIGINT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`);
    await conn.execute(`CREATE TABLE IF NOT EXISTS sales_rep_b2c_requests (
      withdrawal_id BIGINT NOT NULL PRIMARY KEY,
      originator_conversation_id VARCHAR(100) NULL,
      conversation_id VARCHAR(100) NULL,
      mpesa_receipt VARCHAR(50) NULL,
      callback_payload JSON NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_b2c_originator (originator_conversation_id),
      UNIQUE KEY uq_b2c_conversation (conversation_id)
    ) ENGINE=InnoDB`);
    await conn.execute('INSERT IGNORE INTO sales_rep_withdrawal_lock (lock_id, withdrawal_id) VALUES (1, NULL)');
    await conn.beginTransaction();
    const [[globalLock]] = await conn.execute(
      'SELECT withdrawal_id FROM sales_rep_withdrawal_lock WHERE lock_id = 1 FOR UPDATE'
    );
    if (globalLock?.withdrawal_id) {
      await conn.rollback();
      return res.status(409).json({ error: 'Another B2C withdrawal is currently processing.' });
    }
    const [rows] = await conn.execute(
      "SELECT withdrawal_id, rep_id, amount, mpesa_phone, status FROM wallet_withdrawals WHERE withdrawal_id = ? FOR UPDATE",
      [withdrawalId]
    );
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'Withdrawal request not found' });
    }
    if (rows[0].status !== 'pending') {
      await conn.rollback();
      return res.status(409).json({ error: `Withdrawal is already ${rows[0].status}` });
    }
    repId = rows[0].rep_id;
    amount = Number(rows[0].amount);
    phone = String(rows[0].mpesa_phone || '').replace(/\D/g, '');
    if (!/^254[17]\d{8}$/.test(phone) || !Number.isInteger(amount) || amount <= 0) {
      await conn.rollback();
      return res.status(422).json({ error: 'The saved withdrawal amount or M-Pesa number is invalid.' });
    }
    await conn.execute(
      'INSERT IGNORE INTO rep_wallets (rep_id, balance, total_credited, total_withdrawn) VALUES (?, 0, 0, 0)',
      [repId]
    );
    const [[wallet]] = await conn.execute(
      'SELECT balance FROM rep_wallets WHERE rep_id = ? FOR UPDATE', [repId]
    );
    if (Number(wallet.balance) < amount) {
      await conn.rollback();
      return res.status(409).json({ error: 'The representative no longer has sufficient wallet balance.' });
    }
    const balanceAfter = Number(wallet.balance) - amount;
    await conn.execute(
      'UPDATE rep_wallets SET balance = ? WHERE rep_id = ?',
      [balanceAfter, repId]
    );
    await conn.execute(
      "INSERT INTO wallet_transactions (rep_id, txn_type, amount, balance_after, description, reference_id, reference_type) VALUES (?, 'debit', ?, ?, ?, ?, 'withdrawal')",
      [repId, amount, balanceAfter, `Admin-approved B2C withdrawal to ${phone}`, String(withdrawalId)]
    );
    await conn.execute(
      "UPDATE wallet_withdrawals SET status = 'processing', failure_reason = NULL WHERE withdrawal_id = ?",
      [withdrawalId]
    );
    await conn.execute(
      'UPDATE sales_rep_withdrawal_lock SET withdrawal_id = ? WHERE lock_id = 1', [withdrawalId]
    );
    await conn.commit();
    committed = true;

    let result;
    try {
      result = await mpesa.b2cPayment(phone, amount, `WDR-${withdrawalId}`);
    } catch (error) {
      if (error.mpesaResponse) result = error.mpesaResponse;
      else if (error.ambiguous) {
        return res.status(202).json({
          withdrawal_id: withdrawalId, status: 'processing',
          message: 'Safaricom response is pending. Funds and the global withdrawal lock remain reserved.'
        });
      } else {
        result = { ResponseCode: '1', ResponseDescription: error.message };
      }
    }

    if (String(result?.ResponseCode) !== '0' || !result?.ConversationID || !result?.OriginatorConversationID) {
      const reason = String(result?.ResponseDescription || result?.errorMessage || 'Safaricom rejected the payout').slice(0, 500);
      await conn.beginTransaction();
      const [[current]] = await conn.execute('SELECT status FROM wallet_withdrawals WHERE withdrawal_id = ? FOR UPDATE', [withdrawalId]);
      if (current?.status === 'processing') {
        const [[w]] = await conn.execute('SELECT balance FROM rep_wallets WHERE rep_id = ? FOR UPDATE', [repId]);
        const restored = Number(w.balance) + amount;
        await conn.execute(
          'UPDATE rep_wallets SET balance = ? WHERE rep_id = ?',
          [restored, repId]
        );
        await conn.execute(
          "INSERT INTO wallet_transactions (rep_id, txn_type, amount, balance_after, description, reference_id, reference_type) VALUES (?, 'credit', ?, ?, ?, ?, 'withdrawal_reversal')",
          [repId, amount, restored, `Reversal of failed approved withdrawal #${withdrawalId}`, String(withdrawalId)]
        );
        await conn.execute(
          "UPDATE wallet_withdrawals SET status = 'failed', failure_reason = ? WHERE withdrawal_id = ?",
          [reason, withdrawalId]
        );
        await conn.execute(
          'UPDATE sales_rep_withdrawal_lock SET withdrawal_id = NULL WHERE lock_id = 1 AND withdrawal_id = ?',
          [withdrawalId]
        );
      }
      await conn.commit();
      return res.status(502).json({ error: 'Safaricom rejected the payout', detail: reason });
    }
    await conn.beginTransaction();
    await conn.execute(
      'INSERT INTO sales_rep_b2c_requests (withdrawal_id, originator_conversation_id, conversation_id) VALUES (?, ?, ?)',
      [withdrawalId, result.OriginatorConversationID, result.ConversationID]
    );
    await conn.execute(
      'UPDATE wallet_withdrawals SET mpesa_reference = ? WHERE withdrawal_id = ?',
      [result.ConversationID, withdrawalId]
    );
    await conn.commit();
    return res.status(202).json({
      withdrawal_id: withdrawalId, status: 'processing',
      conversation_id: result.ConversationID,
      message: 'Approved and submitted to Safaricom B2C. Final status will be set by the callback.'
    });
  } catch (err) {
    if (!committed) { try { await conn.rollback(); } catch (_) {} }
    console.error('[ADMIN WITHDRAWAL APPROVE]', err.message);
    return res.status(500).json({ error: 'Unable to approve and submit withdrawal' });
  } finally {
    conn.release();
  }
});

// PUT /admin/api/wallet-withdrawals/:withdrawalId/reject
router.put('/wallet-withdrawals/:withdrawalId/reject', async (req, res) => {
  const withdrawalId = Number(req.params.withdrawalId);
  const reason = String(req.body?.reason || 'Rejected by administrator').slice(0, 500);
  if (!Number.isSafeInteger(withdrawalId) || withdrawalId <= 0) {
    return res.status(400).json({ error: 'Invalid withdrawal ID' });
  }
  try {
    const [result] = await req.db.execute(
      "UPDATE wallet_withdrawals SET status = 'failed', failure_reason = ? WHERE withdrawal_id = ? AND status = 'pending'",
      [reason, withdrawalId]
    );
    if (!result.affectedRows) return res.status(409).json({ error: 'Withdrawal is not pending approval or does not exist' });
    res.json({ withdrawal_id: withdrawalId, status: 'failed', message: 'Withdrawal request rejected.' });
  } catch (err) {
    console.error('[ADMIN WITHDRAWAL REJECT]', err.message);
    res.status(500).json({ error: 'Unable to reject withdrawal' });
  }
});

module.exports = router;

