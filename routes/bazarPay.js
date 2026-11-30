const express = require('express');
const crypto = require('crypto');
const { getPremiumPrice } = require('../lib/premium-pricing');
const { ensureSchoolCallbackKey } = require('./payments');
const { readSession, resolveStaff } = require('../lib/staffAuth');
const router = express.Router();

// Require the authenticated bursar's selected, active school membership.
// Do not fall back to phone/email because those contacts can exist in several schools.
async function requireBursar(req, res) {
  const session = await readSession(req);
  if (!session) {
    res.status(401).json({ error: 'Session not verified or expired' });
    return null;
  }

  const staff = await resolveStaff(req.db, session);
  if (!staff || staff.role !== 'bursar') {
    res.status(403).json({ error: 'An active bursar membership is required' });
    return null;
  }

  const requestedSchool = req.params.school_id || req.params.schoolId ||
    (req.body && req.body.school_id) || req.query.school_id;
  if (requestedSchool && String(requestedSchool) !== String(staff.school_id)) {
    res.status(403).json({ error: 'Access denied for this school' });
    return null;
  }

  const [teachers] = await req.db.execute(
    "SELECT teacher_id, full_name, phone, email, role, school_id FROM teachers WHERE teacher_id = ? AND school_id = ? AND role = 'bursar' AND active = 1 LIMIT 1",
    [staff.teacher_id, staff.school_id]
  );
  if (!teachers.length) {
    res.status(403).json({ error: 'Active bursar profile not found for this school' });
    return null;
  }
  return teachers[0];
}

router.use(async (req, res, next) => {
  try {
    req.bursar = await requireBursar(req, res);
    if (req.bursar) next();
  } catch (err) {
    next(err);
  }
});

// GET /api/bazar-pay/fee-structures/:school_id — list fee items for a school
router.get('/fee-structures/:school_id', async (req, res) => {
  const { school_id } = req.params;
  const { term, year } = req.query;
  let sql = 'SELECT * FROM fee_structures WHERE school_id = ?';
  const params = [school_id];
  if (term) { sql += ' AND term = ?'; params.push(term); }
  if (year) { sql += ' AND academic_year = ?'; params.push(year); }
  sql += ' ORDER BY fee_name';
  const [rows] = await req.db.execute(sql, params);
  res.json(rows);
});

// GET /api/bazar-pay/dashboard — summary stats
router.get('/dashboard', async (req, res) => {
  const { school_id, term, year } = req.query;
  if (!school_id) return res.status(400).json({ error: 'school_id required' });
  const termName = term || `Term ${Math.ceil((new Date().getMonth() + 1) / 4)}`;
  const yearName = year || new Date().getFullYear();

  // Sum configured fees per active learner. Optional packages count only when assigned.
  const [feeTotal] = await req.db.execute(
    `SELECT COALESCE(SUM(student_due.total_due), 0) AS total_expected
     FROM (
       SELECT s.student_id,
         SUM(CASE WHEN COALESCE((
           SELECT COALESCE(
             (SELECT MAX(sfa.waived) FROM fee_assignments sfa WHERE sfa.fee_id = f.fee_id AND sfa.student_id = s.student_id),
             (SELECT MAX(cfa.waived) FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = s.class_id),
             0
           )
         ), 0) = 1 THEN 0 ELSE f.amount END) AS total_due
       FROM students s
       JOIN fee_structures f ON f.school_id = s.school_id AND f.term = ? AND f.academic_year = ?
       WHERE s.school_id = ? AND s.enrollment_status = 'Active'
         AND (
           (f.is_optional = FALSE AND (
             NOT EXISTS (SELECT 1 FROM fee_assignments anyfa WHERE anyfa.fee_id = f.fee_id)
             OR EXISTS (SELECT 1 FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = s.class_id)
           ))
           OR (f.is_optional = TRUE AND EXISTS (
             SELECT 1 FROM fee_assignments ofa
             WHERE ofa.fee_id = f.fee_id
               AND (ofa.class_id = s.class_id OR ofa.student_id = s.student_id)
           ))
         )
       GROUP BY s.student_id
     ) student_due`,
    [termName, yearName, school_id]
  );

  // Total paid (non-reversed)
  const [paidTotal] = await req.db.execute(
    `SELECT COALESCE(SUM(amount), 0) AS total_paid
     FROM payment_ledger
     WHERE school_id = ? AND term = ? AND academic_year = ? AND reversed_at IS NULL AND student_reference NOT LIKE 'SUB-%'`,
    [school_id, termName, yearName]
  );

  // Payment method breakdown
  const [methodBreakdown] = await req.db.execute(
    `SELECT payment_method, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
     FROM payment_ledger
     WHERE school_id = ? AND term = ? AND academic_year = ? AND reversed_at IS NULL AND student_reference NOT LIKE 'SUB-%'
     GROUP BY payment_method
     ORDER BY total DESC`,
    [school_id, termName, yearName]
  );

  // Today's collections
  const [todayTotal] = await req.db.execute(
    `SELECT COALESCE(SUM(amount), 0) AS today_total, COUNT(*) AS today_count
     FROM payment_ledger
     WHERE school_id = ? AND DATE(logged_at) = CURDATE() AND reversed_at IS NULL AND student_reference NOT LIKE 'SUB-%'`,
    [school_id]
  );

  // Recent payments (last 10)
  const [recentPayments] = await req.db.execute(
    `SELECT p.*, s.full_name AS student_name
     FROM payment_ledger p
     LEFT JOIN students s ON p.student_reference = s.student_id
     WHERE p.school_id = ? AND p.reversed_at IS NULL AND p.student_reference NOT LIKE 'SUB-%'
     ORDER BY p.logged_at DESC LIMIT 10`,
    [school_id]
  );

  // Student count
  const [studentCount] = await req.db.execute(
    'SELECT COUNT(*) AS total FROM students WHERE school_id = ? AND enrollment_status = ?',
    [school_id, 'Active']
  );

  res.json({
    total_expected: feeTotal[0]?.total_expected || 0,
    total_paid: paidTotal[0]?.total_paid || 0,
    outstanding: (feeTotal[0]?.total_expected || 0) - (paidTotal[0]?.total_paid || 0),
    collection_rate: feeTotal[0]?.total_expected > 0
      ? Math.round((paidTotal[0]?.total_paid || 0) / feeTotal[0].total_expected * 100 * 10) / 10
      : 0,
    method_breakdown: methodBreakdown,
    today: { total: todayTotal[0]?.today_total || 0, count: todayTotal[0]?.today_count || 0 },
    recent_payments: recentPayments,
    active_students: studentCount[0]?.total || 0
  });
});

// POST /api/bazar-pay/cash-payment — record manual payment
router.post('/cash-payment', async (req, res) => {
  const { school_id, student_id, amount, term, year, payment_method, notes, recorded_by } = req.body;
  if (!school_id || !student_id || !amount || !term || !year) {
    return res.status(400).json({ error: 'school_id, student_id, amount, term, year required' });
  }
  const [students] = await req.db.execute(
    'SELECT student_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1',
    [student_id, req.bursar.school_id]
  );
  if (!students.length) return res.status(403).json({ error: 'Learner does not belong to your school' });

  const validMethods = ['Cash', 'Bank Transfer', 'Cheque', 'M-Pesa'];
  const method = validMethods.includes(payment_method) ? payment_method : 'Cash';

  const ref = `${method === 'Cash' ? 'CSH' : method === 'Bank Transfer' ? 'BNK' : 'CHQ'}_${Date.now()}_${student_id}`;
  await req.db.execute(
    `INSERT INTO payment_ledger (transaction_reference, amount, parent_phone, student_reference, payment_method, school_id, term, academic_year, notes, recorded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [ref, amount, recorded_by || 'SYSTEM', student_id, method, school_id, term, year, notes || null, recorded_by || null]
  );

  // Fetch student name for response
  const [stu] = await req.db.execute('SELECT full_name FROM students WHERE student_id = ?', [student_id]);
  res.json({ success: true, transaction_reference: ref, student_name: stu[0]?.full_name || 'Unknown' });
});

// POST /api/bazar-pay/reverse-payment — reverse/void a payment
router.post('/reverse-payment', async (req, res) => {
  const { transaction_reference, reversed_by, reason } = req.body;
  if (!transaction_reference) return res.status(400).json({ error: 'transaction_reference required' });

  const [existing] = await req.db.execute(
    'SELECT * FROM payment_ledger WHERE transaction_reference = ?',
    [transaction_reference]
  );
  if (existing.length === 0) return res.status(404).json({ error: 'Payment not found' });
  if (String(existing[0].school_id) !== String(req.bursar.school_id)) {
    return res.status(403).json({ error: 'You cannot reverse a payment from another school' });
  }
  if (existing[0].reversed_at) return res.status(400).json({ error: 'Payment already reversed' });

  await req.db.execute(
    'UPDATE payment_ledger SET reversed_at = NOW(), reversed_by = ?, notes = CONCAT(IFNULL(notes,?), ?) WHERE transaction_reference = ?',
    [reversed_by || 'SYSTEM', '', reason ? ` | REVERSED: ${reason}` : ' | REVERSED', transaction_reference]
  );

  res.json({ success: true, message: 'Payment reversed', transaction_reference });
});

// GET /api/bazar-pay/payments — list payments with filters
router.get('/payments', async (req, res) => {
  try {
    const school_id = req.bursar.school_id;
    const { term, year, method, student_id, search, page = 1, limit = 50 } = req.query;
    console.log('[PAYMENTS] bursar school_id:', school_id, 'page:', page, 'limit:', limit, 'pg:', Math.max(1, parseInt(page) || 1), 'lim:', Math.max(1, Math.min(200, parseInt(limit) || 50)));

    const where = ['p.school_id = ?'];
    const params = [school_id];

    if (term)       { where.push('p.term = ?');              params.push(term); }
    if (year)       { where.push('p.academic_year = ?');     params.push(year); }
    if (method)     { where.push('p.payment_method = ?');    params.push(method); }
    if (student_id) { where.push('p.student_reference = ?'); params.push(student_id); }
    if (search && String(search).trim()) {
      const like = `%${String(search).trim()}%`;
      const numeric = parseFloat(String(search).replace(/,/g, ''));
      const searchClause = !isNaN(numeric)
        ? '(p.transaction_reference LIKE ? OR s.full_name LIKE ? OR p.parent_phone LIKE ? OR p.amount = ?)'
        : '(p.transaction_reference LIKE ? OR s.full_name LIKE ? OR p.parent_phone LIKE ?)';
      where.push(searchClause);
      params.push(like, like, like);
      if (!isNaN(numeric)) params.push(numeric);
    }

    const whereClause = 'WHERE ' + where.join(' AND ');
    const joins = 'FROM payment_ledger p LEFT JOIN students s ON p.student_reference = s.student_id LEFT JOIN classes c ON s.class_id = c.class_id';

    console.log('[PAYMENTS] count params:', JSON.stringify(params));
    const [[countRow]] = await req.db.execute(
      `SELECT COUNT(*) AS total ${joins} ${whereClause}`,
      params
    );
    console.log('[PAYMENTS] totalRecords:', countRow?.total);
    const totalRecords = Number(countRow?.total || 0);

    const pg = Math.max(1, parseInt(page) || 1);
    const lim = Math.max(1, Math.min(200, parseInt(limit) || 50));
    const offset = (pg - 1) * lim;

    const [rows] = await req.db.execute(
      `SELECT p.*, s.full_name AS student_name, c.class_name ${joins} ${whereClause} ORDER BY p.logged_at DESC LIMIT ${lim} OFFSET ${offset}`,
      params
    );

    res.json({
      payments: rows,
      pagination: { page: pg, limit: lim, total: totalRecords, pages: Math.ceil(totalRecords / lim) }
    });
  } catch (err) {
    console.error('[PAYMENTS]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/bazar-pay/student-balances — all students with fee summary
router.get('/student-balances', async (req, res) => {
  const { school_id, term, year, class_id } = req.query;
  if (!school_id || !term || !year) return res.status(400).json({ error: 'school_id, term, year required' });

  const statusFilter = req.query.status || 'Active';
  let studentSql = 'SELECT s.student_id, s.full_name, s.nemis_number, s.enrollment_status, c.class_name, c.class_id FROM students s JOIN classes c ON s.class_id = c.class_id WHERE s.school_id = ?';
  const studentParams = [school_id];
  if (statusFilter !== 'all') { studentSql += ' AND s.enrollment_status = ?'; studentParams.push(statusFilter); }
  if (class_id) { studentSql += ' AND s.class_id = ?'; studentParams.push(class_id); }
  studentSql += ' ORDER BY s.enrollment_status, c.class_name, s.full_name';
  const [students] = await req.db.execute(studentSql, studentParams);

  // Fee totals are computed once per learner; assignment rows never multiply the configured amount.
  const feeTotalsSql = `SELECT s.student_id,
       COALESCE(SUM(CASE WHEN COALESCE((
         SELECT COALESCE(
           (SELECT MAX(sfa.waived) FROM fee_assignments sfa WHERE sfa.fee_id = f.fee_id AND sfa.student_id = s.student_id),
           (SELECT MAX(cfa.waived) FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = s.class_id),
           0
         )
       ), 0) = 1 THEN 0 ELSE f.amount END), 0) AS total_due
     FROM students s
     JOIN fee_structures f ON f.school_id = s.school_id AND f.term = ? AND f.academic_year = ?
     WHERE s.school_id = ?
       ${statusFilter !== 'all' ? 'AND s.enrollment_status = ?' : ''}
       AND (
         (f.is_optional = FALSE AND (
           NOT EXISTS (SELECT 1 FROM fee_assignments anyfa WHERE anyfa.fee_id = f.fee_id)
           OR EXISTS (SELECT 1 FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = s.class_id)
         ))
         OR (f.is_optional = TRUE AND EXISTS (
           SELECT 1 FROM fee_assignments ofa
           WHERE ofa.fee_id = f.fee_id
             AND (ofa.class_id = s.class_id OR ofa.student_id = s.student_id)
         ))
       )
     GROUP BY s.student_id`;
  const feeTotalsParams = statusFilter !== 'all'
    ? [term, year, school_id, statusFilter]
    : [term, year, school_id];
  const [feeTotals] = await req.db.execute(feeTotalsSql, feeTotalsParams);
  const dueMap = {};
  feeTotals.forEach(f => { dueMap[f.student_id] = Number(f.total_due || 0); });

  // Get total paid per student
  const [paidTotals] = await req.db.execute(
    `SELECT student_reference, COALESCE(SUM(amount), 0) AS total_paid
     FROM payment_ledger
     WHERE school_id = ? AND term = ? AND academic_year = ? AND reversed_at IS NULL AND student_reference NOT LIKE 'SUB-%'
     GROUP BY student_reference`,
    [school_id, term, year]
  );
  const paidMap = {};
  paidTotals.forEach(p => { paidMap[p.student_reference] = parseFloat(p.total_paid); });

  const results = students.map(s => {
    const due = dueMap[s.student_id] || 0;
    const paid = paidMap[s.student_id] || 0;
    return {
      student_id: s.student_id,
      full_name: s.full_name,
      nemis_number: s.nemis_number || null,
      enrollment_status: s.enrollment_status,
      class_name: s.class_name,
      class_id: s.class_id,
      total_due: due,
      total_paid: paid,
      balance: Math.max(0, due - paid),
      unpaid_percentage: due > 0 ? Math.round((Math.max(0, due - paid) / due) * 10000) / 100 : 0,
      overpaid: Math.max(0, paid - due),
      payment_status: paid >= due ? 'Paid' : paid > 0 ? 'Partial' : 'Unpaid'
    };
  });

  res.json({ students: results });
});

// GET /api/bazar-pay/statement/:student_id — full account statement
router.get('/statement/:student_id', async (req, res) => {
  const { student_id } = req.params;
  const { term, year } = req.query;
  if (!term || !year) return res.status(400).json({ error: 'term and year required' });

  const [student] = await req.db.execute(
    'SELECT s.*, c.class_name, c.school_id FROM students s JOIN classes c ON s.class_id = c.class_id WHERE s.student_id = ? AND s.school_id = ? AND c.school_id = ?',
    [student_id, req.bursar.school_id, req.bursar.school_id]
  );
  if (student.length === 0) return res.status(404).json({ error: 'Student not found' });

  // Configured class fees plus optional packages assigned to the class or learner.
  const [feeItems] = await req.db.execute(
    `SELECT f.fee_id, f.fee_name, f.amount, f.is_optional,
            f.amount AS effective_amount,
            COALESCE((
              SELECT MAX(sfa.waived) FROM fee_assignments sfa
              WHERE sfa.fee_id = f.fee_id AND sfa.student_id = ?
            ), (
              SELECT MAX(cfa.waived) FROM fee_assignments cfa
              WHERE cfa.fee_id = f.fee_id AND cfa.class_id = ?
            ), 0) AS waived,
            EXISTS (
              SELECT 1 FROM fee_assignments fa
              WHERE fa.fee_id = f.fee_id
                AND (fa.student_id = ? OR fa.class_id = ?)
            ) AS assignment_id
     FROM fee_structures f
     WHERE f.school_id = ? AND f.term = ? AND f.academic_year = ?
       AND (
         (f.is_optional = FALSE AND (
           NOT EXISTS (SELECT 1 FROM fee_assignments anyfa WHERE anyfa.fee_id = f.fee_id)
           OR EXISTS (SELECT 1 FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = ?)
         ))
         OR (f.is_optional = TRUE AND EXISTS (
           SELECT 1 FROM fee_assignments ofa
           WHERE ofa.fee_id = f.fee_id
             AND (ofa.class_id = ? OR ofa.student_id = ?)
         ))
       )
     ORDER BY f.fee_name`,
    [student_id, student[0].class_id, student_id, student[0].class_id,
      student[0].school_id, term, year, student[0].class_id, student[0].class_id, student_id]
  );

  // Transactions
  const [transactions] = await req.db.execute(
    `SELECT * FROM payment_ledger
     WHERE student_reference = ? AND school_id = ? AND term = ? AND academic_year = ? AND student_reference NOT LIKE 'SUB-%'
     ORDER BY logged_at DESC`,
    [student_id, req.bursar.school_id, term, year]
  );

  const totalDue = feeItems.filter(f => !f.waived).reduce((sum, f) => sum + Number(f.effective_amount || 0), 0);
  const totalPaid = transactions.filter(t => !t.reversed_at && !String(t.student_reference || '').startsWith('SUB-')).reduce((sum, t) => sum + Number(t.amount || 0), 0);

  res.json({
    student: student[0],
    term, year,
    fee_items: feeItems,
    transactions,
    summary: {
      total_due: totalDue,
      total_paid: totalPaid,
      balance: Math.max(0, totalDue - totalPaid),
      unpaid_percentage: totalDue > 0 ? Math.round((Math.max(0, totalDue - totalPaid) / totalDue) * 10000) / 100 : 0,
      payment_status: totalPaid >= totalDue ? 'Paid' : totalPaid > 0 ? 'Partial' : 'Unpaid'
    }
  });
});

// GET /api/bazar-pay/report — collection report
router.get('/report', async (req, res) => {
  const { school_id, term, year } = req.query;
  if (!school_id || !term || !year) return res.status(400).json({ error: 'school_id, term, year required' });

  // Aggregate fees and payments independently to prevent join multiplication.
  const [classReport] = await req.db.execute(
    `SELECT c.class_id, c.class_name, COUNT(DISTINCT s.student_id) AS student_count,
            COALESCE(SUM(ft.total_due), 0) AS total_due,
            COALESCE(SUM(pt.total_paid), 0) AS total_paid
     FROM classes c
     JOIN students s ON c.class_id = s.class_id AND s.enrollment_status = 'Active'
     LEFT JOIN (
       SELECT st.student_id,
         SUM(CASE WHEN COALESCE((
           SELECT COALESCE(
             (SELECT MAX(sfa.waived) FROM fee_assignments sfa WHERE sfa.fee_id = f.fee_id AND sfa.student_id = st.student_id),
             (SELECT MAX(cfa.waived) FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = st.class_id),
             0
           )
         ), 0) = 1 THEN 0 ELSE f.amount END) AS total_due
       FROM students st
       JOIN fee_structures f ON f.school_id = st.school_id AND f.term = ? AND f.academic_year = ?
       WHERE st.school_id = ?
         AND (
           (f.is_optional = FALSE AND (
             NOT EXISTS (SELECT 1 FROM fee_assignments anyfa WHERE anyfa.fee_id = f.fee_id)
             OR EXISTS (SELECT 1 FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = st.class_id)
           ))
           OR (f.is_optional = TRUE AND EXISTS (
             SELECT 1 FROM fee_assignments ofa
             WHERE ofa.fee_id = f.fee_id
               AND (ofa.class_id = st.class_id OR ofa.student_id = st.student_id)
           ))
         )
       GROUP BY st.student_id
     ) ft ON ft.student_id = s.student_id
     LEFT JOIN (
       SELECT student_reference, SUM(amount) AS total_paid
       FROM payment_ledger
       WHERE school_id = ? AND term = ? AND academic_year = ?
         AND reversed_at IS NULL AND student_reference NOT LIKE 'SUB-%'
       GROUP BY student_reference
     ) pt ON pt.student_reference = s.student_id
     WHERE c.school_id = ?
     GROUP BY c.class_id, c.class_name
     ORDER BY c.class_name`,
    [term, year, school_id, school_id, term, year, school_id]
  );

  // Daily collections
  const [dailyCollections] = await req.db.execute(
    `SELECT DATE(logged_at) AS date, payment_method, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
     FROM payment_ledger
     WHERE school_id = ? AND term = ? AND academic_year = ? AND reversed_at IS NULL AND student_reference NOT LIKE 'SUB-%'
     GROUP BY DATE(logged_at), payment_method
     ORDER BY date DESC LIMIT 30`,
    [school_id, term, year]
  );

  res.json({ class_report: classReport, daily_collections: dailyCollections });
});

// GET /api/bazar-pay/parent-subscriptions — list all parents with subscription status
// Allows bazar to see who has paid and who hasn't, and pay on behalf of those who haven't
router.get('/parent-subscriptions', async (req, res) => {
  const school_id = req.bursar.school_id;
  const { term, year } = req.query;
  if (!term || !year) return res.status(400).json({ error: 'term and year required' });

  const [parents] = await req.db.execute(
    `SELECT
       pa.parent_account_id,
       pa.canonical_parent_phone AS parent_phone,
       COALESCE(NULLIF(pa.full_name, ''), MAX(pp.full_name), 'Unknown') AS parent_name,
       GROUP_CONCAT(DISTINCT s.full_name ORDER BY s.full_name SEPARATOR ', ') AS children_names,
       GROUP_CONCAT(DISTINCT s.student_id ORDER BY s.full_name SEPARATOR ',') AS child_ids,
       COUNT(DISTINCT s.student_id) AS child_count
     FROM parent_student_relationships r
     JOIN parent_accounts pa ON pa.parent_account_id = r.parent_account_id
     JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
     LEFT JOIN parent_profiles pp ON pp.parent_account_id = pa.parent_account_id
     WHERE r.school_id = ? AND r.status = 'active' AND s.enrollment_status = 'Active'
     GROUP BY pa.parent_account_id, pa.canonical_parent_phone, pa.full_name
     ORDER BY parent_name, pa.parent_account_id`,
    [school_id]
  );

  const [feePaid] = await req.db.execute(
    `SELECT DISTINCT r.parent_account_id
     FROM parent_student_relationships r
     JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
     JOIN payment_ledger pl ON pl.student_reference = s.student_id
     WHERE r.school_id = ? AND r.status = 'active'
       AND pl.school_id = ? AND pl.term = ? AND pl.academic_year = ?
       AND pl.reversed_at IS NULL AND pl.student_reference NOT LIKE 'SUB-%'`,
    [school_id, school_id, term, year]
  );
  const feePaidAccounts = new Set(feePaid.map(row => String(row.parent_account_id)));

  const [activeSubs] = await req.db.execute(
    `SELECT parent_account_id, parent_phone
     FROM premium_subscriptions
     WHERE school_id = ? AND term = ? AND year = ? AND payment_status = 'paid'
       AND (expires_at IS NULL OR expires_at > NOW())`,
    [school_id, term, year]
  );
  const activeAccountIds = new Set(activeSubs.filter(row => row.parent_account_id).map(row => String(row.parent_account_id)));
  const activePhones = new Set(activeSubs.filter(row => row.parent_phone).map(row => String(row.parent_phone)));
  const pricePerChild = await getPremiumPrice(req.db);

  const result = parents.map(parent => {
    const isActive = activeAccountIds.has(String(parent.parent_account_id)) ||
      (parent.parent_phone && activePhones.has(String(parent.parent_phone)));
    const feesPaid = feePaidAccounts.has(String(parent.parent_account_id));
    return {
      parent_account_id: parent.parent_account_id,
      parent_phone: parent.parent_phone || null,
      has_phone: !!parent.parent_phone,
      parent_name: parent.parent_name || 'Unknown',
      child_count: Number(parent.child_count || 0),
      children_names: parent.children_names || '',
      child_ids: parent.child_ids || '',
      is_active: isActive,
      fees_paid: feesPaid,
      cashback_candidate: feesPaid && !isActive,
      amount_due: isActive ? 0 : pricePerChild * Number(parent.child_count || 0),
      price_per_child: pricePerChild
    };
  });
  result.sort((a, b) => (b.cashback_candidate ? 1 : 0) - (a.cashback_candidate ? 1 : 0) || a.parent_name.localeCompare(b.parent_name));

  const [availableStudents] = await req.db.execute(
    `SELECT s.student_id, s.full_name, c.class_name
     FROM students s LEFT JOIN classes c ON c.class_id = s.class_id
     WHERE s.school_id = ? AND s.enrollment_status = 'Active'
     ORDER BY c.class_name, s.full_name`,
    [school_id]
  );

  const summary = {
    total_parents: result.length,
    active: result.filter(parent => parent.is_active).length,
    unpaid: result.filter(parent => !parent.is_active).length,
    cashback_candidates: result.filter(parent => parent.cashback_candidate).length,
    total_outstanding: result.filter(parent => !parent.is_active).reduce((sum, parent) => sum + parent.amount_due, 0)
  };
  res.json({ parents: result, summary, available_students: availableStudents });
});

// POST /api/bazar-pay/parent-subscriptions/create-parent — register a parent without a phone.
router.post('/parent-subscriptions/create-parent', async (req, res) => {
  const name = String(req.body.parent_name || '').trim();
  const nationalId = String(req.body.parent_national_id || '').replace(/[\s-]/g, '');
  const secret = process.env.PARENT_NATIONAL_ID_SECRET;
  const ids = Array.isArray(req.body.student_ids) ? [...new Set(req.body.student_ids.map(id => String(id).trim()).filter(Boolean))] : [];
  if (!name || !/^\d{5,20}$/.test(nationalId) || !ids.length) {
    return res.status(400).json({ error: 'Parent name, valid National ID number, and at least one learner are required' });
  }
  if (!secret) return res.status(503).json({ error: 'Parent identity matching is not configured on the server' });
  if (name.length > 100) return res.status(400).json({ error: 'Parent name must be 100 characters or fewer' });

  const placeholders = ids.map(() => '?').join(',');
  const [students] = await req.db.execute(
    "SELECT student_id FROM students WHERE school_id = ? AND enrollment_status = 'Active' AND student_id IN (" + placeholders + ")",
    [req.bursar.school_id, ...ids]
  );
  if (students.length !== ids.length) return res.status(400).json({ error: 'One or more selected learners are not active learners at your school' });

  const nationalIdHash = crypto.createHmac('sha256', secret).update(nationalId, 'utf8').digest('hex');
  const connection = await req.db.getConnection();
  try {
    await connection.beginTransaction();
    let [accounts] = await connection.execute(
      'SELECT parent_account_id, full_name FROM parent_accounts WHERE national_id_hash = ? LIMIT 1 FOR UPDATE',
      [nationalIdHash]
    );
    let parentAccountId;
    if (accounts.length) {
      parentAccountId = accounts[0].parent_account_id;
      await connection.execute(
        "UPDATE parent_accounts SET full_name = COALESCE(NULLIF(full_name, ''), ?) WHERE parent_account_id = ?",
        [name, parentAccountId]
      );
    } else {
      const identityKey = 'national-id:' + nationalIdHash;
      const [account] = await connection.execute(
        'INSERT INTO parent_accounts (identity_key, canonical_parent_phone, full_name, national_id_hash) VALUES (?, NULL, ?, ?)',
        [identityKey, name, nationalIdHash]
      );
      parentAccountId = account.insertId;
    }

    for (const studentId of ids) {
      await connection.execute(
        "INSERT INTO parent_student_relationships (parent_account_id, student_id, school_id, relationship_type, status) VALUES (?, ?, ?, 'Parent/Guardian', 'active') ON DUPLICATE KEY UPDATE status = 'active'",
        [parentAccountId, studentId, req.bursar.school_id]
      );
    }
    await connection.commit();
    res.status(201).json({ success: true, parent_account_id: parentAccountId, parent_name: name });
  } catch (err) {
    await connection.rollback();
    if (err && err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'This parent identity is already registered. Refresh and try again.' });
    throw err;
  } finally {
    connection.release();
  }
});

// POST /api/bazar-pay/pay-bulk-subscriptions — bazar/vendor pays for all unpaid parents via a single STK push
router.post('/pay-bulk-subscriptions', async (req, res) => {
  const { school_id, term, year, school_phone, recorded_by } = req.body;
  let paymentId = null;
  if (!school_id || !term || !year || !school_phone) {
    return res.status(400).json({ error: 'school_id, term, year, school_phone required' });
  }

  try {
    // Dedupe: reject if there's an existing pending bulk STK submission for this school/term/year
    const [existingPending] = await req.db.execute(
      `SELECT COUNT(*) AS cnt FROM premium_bulk_payments WHERE school_id = ? AND term = ? AND year = ? AND payment_status = 'pending'`,
      [school_id, term, year]
    );
    if (existingPending[0]?.cnt > 0) {
      return res.status(409).json({ error: 'A pending bulk STK submission already exists for this school/term/year. Wait for it to complete or cancel it before initiating a new one.' });
    }

    const [activeSubs] = await req.db.execute(
      `SELECT parent_phone
       FROM premium_subscriptions
       WHERE school_id = ? AND term = ? AND year = ? AND payment_status = 'paid'
         AND (expires_at IS NULL OR expires_at > NOW())`,
      [school_id, term, year]
    );
    const activeParentPhones = new Set(activeSubs.map(s => s.parent_phone));

    // Compute unpaid parents and total amount
    const [parents] = await req.db.execute(
      `SELECT spm.parent_phone, COUNT(s.student_id) AS child_count
       FROM student_parent_map spm
       JOIN students s ON spm.student_id = s.student_id AND s.school_id = ? AND s.enrollment_status = 'Active'
       LEFT JOIN parent_profiles pp ON spm.parent_phone = pp.parent_phone
       GROUP BY spm.parent_phone HAVING (pp.is_premium IS NULL OR pp.is_premium = 0)`
    , [school_id]);

    const unpaidParents = (parents || []).filter(p => !activeParentPhones.has(p.parent_phone));

    if (!unpaidParents || unpaidParents.length === 0) {
      return res.json({ success: true, message: 'No unpaid parents found', activated: 0 });
    }
    const pricePerChild = await getPremiumPrice(req.db);

    const totalStudents = unpaidParents.reduce((sum, p) => sum + (p.child_count || 1), 0);
    const totalAmount = unpaidParents.reduce((sum, p) => sum + ((p.child_count || 1) * pricePerChild), 0);

    // Insert pending bulk payment record
    const [result] = await req.db.execute(
      `INSERT INTO premium_bulk_payments (school_id, term, year, amount, total_students, initiated_by_phone, payment_status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [school_id, term, year, totalAmount, totalStudents, recorded_by || school_phone]
    );
    paymentId = result.insertId;
    const reference = `BLK-${paymentId}`;

    // Ensure school has callback key
    const [schoolRows] = await req.db.execute('SELECT mpesa_callback_key FROM schools WHERE school_id = ?', [school_id]);
    const callbackKey = schoolRows[0]?.mpesa_callback_key || await ensureSchoolCallbackKey(req.db, school_id);

    // Initiate STK push to the school office phone using vendor MPESA credentials
    const mpesa = require('../services/mpesa');
    const stk = await mpesa.stkPush(school_phone, totalAmount, reference, 'School premium subscription payment', { callbackKey });

    // Store the reference so callback can match
    await req.db.execute('UPDATE premium_bulk_payments SET transaction_reference = ? WHERE payment_id = ?', [reference, paymentId]);

    if (stk.ResponseCode === '0' && stk.CheckoutRequestID) {
      // Store the CheckoutRequestID against the bulk payment record so
      // payment-status polling can resolve it via premium_bulk_payments
      await req.db.execute(
        'UPDATE premium_bulk_payments SET checkout_request_id = ? WHERE payment_id = ?',
        [stk.CheckoutRequestID, paymentId]
      ).catch(() => {}); // non-fatal if column doesn't exist on older DB
      return res.json({ success: true, status: 'pending', checkout_request_id: stk.CheckoutRequestID, transaction_reference: reference, amount: totalAmount, total_students: totalStudents });
    }

    // STK push failed
    await req.db.execute('UPDATE premium_bulk_payments SET payment_status = ? WHERE payment_id = ?', ['failed', paymentId]);
    return res.status(502).json({ error: 'M-Pesa STK push failed', detail: stk });
  } catch (err) {
    if (paymentId) await req.db.execute("UPDATE premium_bulk_payments SET payment_status = 'failed' WHERE payment_id = ? AND payment_status = 'pending'", [paymentId]).catch(() => {});
    console.error('[BAZAR BULK STK]', err.message);
    res.status(500).json({ error: err.message });
  }
});


// POST /api/bazar-pay/pay-selected-subscriptions — bazar/vendor pays for selected parents via a single STK push
router.post('/pay-selected-subscriptions', async (req, res) => {
  const { term, year, parent_account_ids, school_phone, recorded_by } = req.body;
  let paymentId = null;
  let reference = null;
  const accountIds = Array.isArray(parent_account_ids)
    ? [...new Set(parent_account_ids.map(value => Number(value)).filter(value => Number.isInteger(value) && value > 0))]
    : [];
  const phone = String(school_phone || '').trim();
  if (!term || !year || !accountIds.length || !phone) {
    return res.status(400).json({ error: 'term, year, parent_account_ids and school_phone are required' });
  }
  if (accountIds.length > 200) return res.status(400).json({ error: 'Select no more than 200 parents per payment' });

  try {
    const schoolId = req.bursar.school_id;
    const pricePerChild = await getPremiumPrice(req.db);
    const placeholders = accountIds.map(() => '?').join(',');
    const [pendingRows] = await req.db.execute(
      `SELECT DISTINCT COALESCE(pl.parent_account_id, pa.parent_account_id) AS parent_account_id
       FROM payment_ledger pl
       LEFT JOIN parent_accounts pa ON pa.canonical_parent_phone = pl.parent_phone
       WHERE (pl.parent_account_id IN (${placeholders}) OR pa.parent_account_id IN (${placeholders}))
         AND pl.school_id = ? AND pl.term = ? AND pl.academic_year = ? AND pl.notes = 'STK_PENDING'`,
      [...accountIds, ...accountIds, schoolId, term, year]
    );
    if (pendingRows.length) {
      return res.status(409).json({
        error: 'Some selected parents already have a pending subscription payment',
        parent_account_ids: pendingRows.map(row => row.parent_account_id)
      });
    }

    const [activeRows] = await req.db.execute(
      `SELECT parent_account_id, parent_phone FROM premium_subscriptions
       WHERE school_id = ? AND term = ? AND year = ? AND payment_status = 'paid'
         AND (expires_at IS NULL OR expires_at > NOW())
         AND (parent_account_id IN (${placeholders}) OR parent_phone IN (
           SELECT canonical_parent_phone FROM parent_accounts WHERE parent_account_id IN (${placeholders}) AND canonical_parent_phone IS NOT NULL
         ))`,
      [schoolId, term, year, ...accountIds, ...accountIds]
    );
    const activeIds = new Set(activeRows.filter(row => row.parent_account_id).map(row => String(row.parent_account_id)));
    const activePhones = new Set(activeRows.filter(row => row.parent_phone).map(row => String(row.parent_phone)));

    const details = [];
    for (const accountId of accountIds) {
      const [accounts] = await req.db.execute(
        'SELECT parent_account_id, canonical_parent_phone FROM parent_accounts WHERE parent_account_id = ? LIMIT 1',
        [accountId]
      );
      if (!accounts.length) return res.status(400).json({ error: 'A selected parent account no longer exists' });
      const parent = accounts[0];
      if (activeIds.has(String(accountId)) || (parent.canonical_parent_phone && activePhones.has(String(parent.canonical_parent_phone)))) continue;

      const [children] = await req.db.execute(
        `SELECT COUNT(DISTINCT s.student_id) AS child_count
         FROM parent_student_relationships r
         JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
         WHERE r.parent_account_id = ? AND r.school_id = ?
           AND r.status = 'active' AND s.enrollment_status = 'Active'`,
        [accountId, schoolId]
      );
      const childCount = Number(children[0]?.child_count || 0);
      if (!childCount) return res.status(400).json({ error: 'A selected parent has no active learners at this school' });
      details.push({
        accountId,
        parentPhone: parent.canonical_parent_phone || null,
        childCount,
        amount: Number(pricePerChild) * childCount
      });
    }

    if (!details.length) return res.json({ success: true, status: 'completed', message: 'All selected parents already have active subscriptions', activated: 0 });

    const totalStudents = details.reduce((sum, parent) => sum + parent.childCount, 0);
    const totalAmount = details.reduce((sum, parent) => sum + parent.amount, 0);
    const [bulk] = await req.db.execute(
      `INSERT INTO premium_bulk_payments
       (school_id, term, year, amount, total_students, initiated_by_phone, payment_status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      [schoolId, term, year, totalAmount, totalStudents, recorded_by || phone]
    );
    paymentId = bulk.insertId;
    reference = `BAZPAY-${paymentId}`;

    const connection = await req.db.getConnection();
    try {
      await connection.beginTransaction();
      for (const parent of details) {
        await connection.execute(
          `INSERT INTO payment_ledger
           (transaction_reference, amount, parent_phone, parent_account_id, student_reference,
            payment_method, school_id, term, academic_year, notes, recorded_by, logged_at)
           VALUES (?, ?, ?, ?, ?, 'M-Pesa-Pending', ?, ?, ?, 'STK_PENDING', ?, NOW())`,
          [`${reference}-${parent.accountId}`, parent.amount, parent.parentPhone, parent.accountId,
            `SUB-ACCOUNT-${parent.accountId}`, schoolId, term, year, recorded_by || 'BAZAR']
        );
      }
      await connection.commit();
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }

    const [schoolRows] = await req.db.execute('SELECT mpesa_callback_key FROM schools WHERE school_id = ?', [schoolId]);
    const callbackKey = schoolRows[0]?.mpesa_callback_key || await ensureSchoolCallbackKey(req.db, schoolId);
    const mpesa = require('../services/mpesa');
    const stk = await mpesa.stkPush(phone, totalAmount, reference, 'Bursar-sponsored parent subscriptions', { callbackKey });
    await req.db.execute('UPDATE premium_bulk_payments SET transaction_reference = ? WHERE payment_id = ?', [reference, paymentId]);

    if (stk.ResponseCode === '0' && stk.CheckoutRequestID) {
      await req.db.execute(
        'UPDATE premium_bulk_payments SET checkout_request_id = ? WHERE payment_id = ?',
        [stk.CheckoutRequestID, paymentId]
      ).catch(() => {});
      await req.db.execute(
        "UPDATE payment_ledger SET checkout_request_id = ? WHERE transaction_reference LIKE CONCAT(?, '-%') AND notes = 'STK_PENDING'",
        [stk.CheckoutRequestID, reference]
      );
      return res.json({
        success: true, status: 'pending', checkout_request_id: stk.CheckoutRequestID,
        transaction_reference: reference, amount: totalAmount,
        total_students: totalStudents, parents: details.length
      });
    }

    await req.db.execute("UPDATE premium_bulk_payments SET payment_status = 'failed' WHERE payment_id = ?", [paymentId]);
    await req.db.execute("UPDATE payment_ledger SET notes = 'STK_FAILED' WHERE transaction_reference LIKE CONCAT(?, '-%') AND notes = 'STK_PENDING'", [reference]);
    return res.status(502).json({ error: 'M-Pesa STK push failed', detail: stk });
  } catch (err) {
    if (paymentId) await req.db.execute("UPDATE premium_bulk_payments SET payment_status = 'failed' WHERE payment_id = ? AND payment_status = 'pending'", [paymentId]).catch(() => {});
    if (reference) await req.db.execute("UPDATE payment_ledger SET notes = 'STK_FAILED' WHERE transaction_reference LIKE CONCAT(?, '-%') AND notes = 'STK_PENDING'", [reference]).catch(() => {});
    console.error('[BAZAR SELECTED SPONSORED SUBSCRIPTIONS]', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
