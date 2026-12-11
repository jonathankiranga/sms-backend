const express = require('express');
const router = express.Router();
const { readSession, resolveStaff } = require('../lib/staffAuth');
const { hasActiveParentDemoAccess } = require('../lib/parentDemoAccess');

async function requireFeeStaff(req, res, next) {
  try {
    const session = await readSession(req);
    if (!session) return res.status(401).json({ error: 'Authentication required' });
    const staff = await resolveStaff(req.db, session);
    const allowedRoles = req.method === 'GET' && req.path === '/classes' ? ['teacher', 'head', 'bursar', 'school_admin'] : ['head', 'bursar', 'school_admin'];
    if (!staff || !allowedRoles.includes(staff.role) || staff.active === 0) {
      return res.status(403).json({ error: 'Headteacher or bursar access is required' });
    }

    let feeId = req.params.fee_id || (req.body && req.body.fee_id) || null;
    if (!feeId && req.body && req.body.assignment_id) {
      const [assignments] = await req.db.execute(
        'SELECT fee_id FROM fee_assignments WHERE assignment_id = ? LIMIT 1',
        [req.body.assignment_id]
      );
      feeId = assignments[0]?.fee_id || null;
    }
    if (feeId) {
      const [fees] = await req.db.execute('SELECT school_id FROM fee_structures WHERE fee_id = ? LIMIT 1', [feeId]);
      if (!fees[0] || fees[0].school_id !== staff.school_id) {
        return res.status(403).json({ error: 'Fee item does not belong to your school' });
      }
    }

    const requestedClassId = req.body && req.body.class_id;
    if (requestedClassId) {
      const [classes] = await req.db.execute(
        'SELECT class_id FROM classes WHERE class_id = ? AND school_id = ? LIMIT 1',
        [requestedClassId, staff.school_id]
      );
      if (!classes[0]) return res.status(403).json({ error: 'Class does not belong to your school' });
    }

    const requestedStudentId = req.body && req.body.student_id;
    if (requestedStudentId) {
      const [students] = await req.db.execute(
        'SELECT student_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1',
        [requestedStudentId, staff.school_id]
      );
      if (!students[0]) return res.status(403).json({ error: 'Learner does not belong to your school' });
    }

    const requestedSchool = (req.body && req.body.school_id) || req.query.school_id;
    if (requestedSchool && requestedSchool !== staff.school_id) {
      return res.status(403).json({ error: 'You cannot access another school' });
    }
    req.staff = staff;
    next();
  } catch (err) {
    next(err);
  }
}

async function requireFeeStatementAccess(req, res, next) {
  try {
    const session = await readSession(req);
    if (!session) return res.status(401).json({ error: 'Authentication required' });
    const [students] = await req.db.execute(
      'SELECT student_id, school_id FROM students WHERE student_id = ? LIMIT 1',
      [req.params.student_id]
    );
    const student = students[0];
    if (!student) return res.status(404).json({ error: 'Learner not found' });

    if (session.parent_account_id) {
      const [links] = await req.db.execute(
        "SELECT student_id FROM parent_student_relationships WHERE student_id = ? AND parent_account_id = ? AND school_id = ? AND status = 'active' LIMIT 1",
        [student.student_id, session.parent_account_id, student.school_id]
      );
      if (links.length > 0) {
        const [schools] = await req.db.execute(
          'SELECT premium_payment_model FROM schools WHERE school_id = ? LIMIT 1',
          [student.school_id]
        );
        if (!schools.length) return res.status(404).json({ error: 'School not found' });

        if (schools[0].premium_payment_model !== 'school') {
          const [subscriptions] = await req.db.execute(
            `SELECT ps.subscription_id
             FROM premium_subscriptions ps
             JOIN parent_profiles pp ON pp.parent_phone = ps.parent_phone
             WHERE pp.parent_account_id = ? AND ps.school_id = ?
               AND ps.payment_status = 'paid'
               AND (ps.expires_at IS NULL OR ps.expires_at > NOW())
             LIMIT 1`,
            [session.parent_account_id, student.school_id]
          );
          if (!subscriptions.length && !(await hasActiveParentDemoAccess(req.db, session.parent_account_id, student.school_id))) {
            return res.status(403).json({ error: 'An active subscription or administrator-authorized demo access is required to access the Parent Portal' });
          }
        }

        req.feeStudent = student;
        req.parentAccountId = session.parent_account_id;
        return next();
      }
    }

    const staff = await resolveStaff(req.db, session);
    if (staff && ['teacher', 'head', 'bursar', 'school_admin'].includes(staff.role) && staff.school_id === student.school_id && staff.active !== 0) {
      req.staff = staff;
      req.feeStudent = student;
      return next();
    }
    return res.status(403).json({ error: 'You are not linked to this learner' });
  } catch (err) {
    next(err);
  }
}

// GET /api/fees?school_id=X&term=Term%201&year=2026
router.get('/', requireFeeStaff, async (req, res) => {
  const { school_id, term, year } = req.query;
  if (!school_id) return res.status(400).json({ error: 'school_id required' });
  let sql = `SELECT f.*,
    (SELECT COUNT(*) FROM fee_assignments WHERE fee_id = f.fee_id) AS assigned_count,
    (SELECT GROUP_CONCAT(DISTINCT c.class_name ORDER BY c.class_name SEPARATOR ', ')
       FROM fee_assignments fa JOIN classes c ON fa.class_id = c.class_id
      WHERE fa.fee_id = f.fee_id) AS assigned_classes
  FROM fee_structures f WHERE f.school_id = ?`;
  const params = [school_id];
  if (term) { sql += ' AND f.term = ?'; params.push(term); }
  if (year) { sql += ' AND f.academic_year = ?'; params.push(year); }
  sql += ' ORDER BY f.fee_name';
  const [rows] = await req.db.execute(sql, params);
  res.json({ fees: rows });
});

// POST /api/fees — create fee item
router.post('/', requireFeeStaff, async (req, res) => {
  const { school_id, fee_name, amount, term, academic_year, is_optional } = req.body;
  if (!school_id || !fee_name || !amount || !term || !academic_year) {
    return res.status(400).json({ error: 'school_id, fee_name, amount, term, academic_year required' });
  }
  const [r] = await req.db.execute(
    'INSERT INTO fee_structures (school_id, fee_name, amount, term, academic_year, is_optional) VALUES (?, ?, ?, ?, ?, ?)',
    [school_id, fee_name, amount, term, academic_year, is_optional || false]
  );
  res.json({ fee_id: r.insertId, fee_name, amount });
});

// DELETE /api/fees/:fee_id
router.delete('/:fee_id', requireFeeStaff, async (req, res) => {
  await req.db.execute('DELETE FROM fee_assignments WHERE fee_id = ?', [req.params.fee_id]);
  await req.db.execute('DELETE FROM fee_structures WHERE fee_id = ?', [req.params.fee_id]);
  res.json({ deleted: true });
});

// POST /api/fees/assign — assign fee to class or student
router.post('/assign', requireFeeStaff, async (req, res) => {
  const { fee_id, class_id, student_id, waived } = req.body;
  if (!fee_id) return res.status(400).json({ error: 'fee_id required' });
  if (!!class_id === !!student_id) {
    return res.status(400).json({ error: 'Choose exactly one class or learner for this fee assignment' });
  }
  const [feeRows] = await req.db.execute(
    'SELECT fee_id, is_optional FROM fee_structures WHERE fee_id = ? AND school_id = ? LIMIT 1',
    [fee_id, req.staff.school_id]
  );
  if (!feeRows.length) return res.status(404).json({ error: 'Fee item not found' });
  if (student_id && !feeRows[0].is_optional) {
    return res.status(400).json({ error: 'Compulsory fees are configured by class; only optional packages can be assigned to an individual learner' });
  }
  const targetColumn = class_id ? 'class_id' : 'student_id';
  const targetValue = class_id || student_id;
  const [existing] = await req.db.execute(
    `SELECT assignment_id FROM fee_assignments WHERE fee_id = ? AND ${targetColumn} = ? LIMIT 1`,
    [fee_id, targetValue]
  );
  if (existing.length) {
    await req.db.execute('UPDATE fee_assignments SET waived = ? WHERE assignment_id = ?', [waived ? 1 : 0, existing[0].assignment_id]);
  } else {
    await req.db.execute(
      'INSERT INTO fee_assignments (fee_id, class_id, student_id, waived) VALUES (?, ?, ?, ?)',
      [fee_id, class_id || null, student_id || null, waived ? 1 : 0]
    );
  }
  res.json({ assigned: true, amount: Number(feeRows[0].amount || 0) });
});

// POST /api/fees/unassign — remove a fee assignment
router.post('/unassign', requireFeeStaff, async (req, res) => {
  const { assignment_id, fee_id, class_id, student_id } = req.body;
  if (assignment_id) {
    await req.db.execute('DELETE FROM fee_assignments WHERE assignment_id = ?', [assignment_id]);
  } else if (fee_id) {
    if (class_id) await req.db.execute('DELETE FROM fee_assignments WHERE fee_id = ? AND class_id = ?', [fee_id, class_id]);
    else if (student_id) await req.db.execute('DELETE FROM fee_assignments WHERE fee_id = ? AND student_id = ?', [fee_id, student_id]);
    else return res.status(400).json({ error: 'assignment_id, or fee_id with class_id/student_id required' });
  } else {
    return res.status(400).json({ error: 'assignment_id, or fee_id with class_id/student_id required' });
  }
  res.json({ unassigned: true });
});

// GET /api/fees/statement/:student_id/:term/:year
router.get('/statement/:student_id/:term/:year', requireFeeStatementAccess, async (req, res) => {
  const { student_id, term, year } = req.params;
  const [fees] = await req.db.execute(
    `SELECT f.fee_id, f.fee_name, f.amount, f.is_optional,
            CASE
              WHEN EXISTS (
                SELECT 1 FROM fee_assignments sa
                WHERE sa.fee_id = f.fee_id AND sa.student_id = ?
              ) THEN COALESCE((
                SELECT MAX(sa.waived) FROM fee_assignments sa
                WHERE sa.fee_id = f.fee_id AND sa.student_id = ?
              ), 0)
              ELSE COALESCE((
                SELECT MAX(ca.waived) FROM fee_assignments ca
                WHERE ca.fee_id = f.fee_id AND ca.class_id = st.class_id
              ), 0)
            END AS waived,
            f.amount AS effective_amount
     FROM fee_structures f
     JOIN students st ON st.student_id = ?
     WHERE f.school_id = st.school_id AND f.term = ? AND f.academic_year = ?
       AND (
         (f.is_optional = FALSE AND (
           NOT EXISTS (SELECT 1 FROM fee_assignments anyfa WHERE anyfa.fee_id = f.fee_id)
           OR EXISTS (SELECT 1 FROM fee_assignments cfa WHERE cfa.fee_id = f.fee_id AND cfa.class_id = st.class_id)
         ))
         OR
         (f.is_optional = TRUE AND EXISTS (
           SELECT 1 FROM fee_assignments ofa
           WHERE ofa.fee_id = f.fee_id
             AND (ofa.class_id = st.class_id OR ofa.student_id = st.student_id)
         ))
       )
     ORDER BY f.fee_name`,
    [student_id, student_id, student_id, term, year]
  );

  const [paidRows] = await req.db.execute(
    `SELECT COALESCE(SUM(amount), 0) AS total_paid
     FROM payment_ledger
     WHERE student_reference = ? AND school_id = (SELECT school_id FROM students WHERE student_id = ?)
       AND term = ? AND academic_year = ? AND reversed_at IS NULL`,
    [student_id, student_id, term, year]
  );
  const total_paid = Number(paidRows[0]?.total_paid || 0);
  const items = fees.map(f => ({
    ...f,
    effective_amount: f.waived ? 0 : Number(f.amount)
  }));
  const total_due = items.reduce((sum, item) => sum + Number(item.effective_amount || 0), 0);
  const balance = Math.max(0, total_due - total_paid);

  // Fetch school contact to include on fee statement
  const [studentInfo] = await req.db.execute('SELECT school_id FROM students WHERE student_id = ?', [student_id]);
  const schoolId = studentInfo[0]?.school_id || null;
  let schoolContact = null;
  if (schoolId) {
    const [srows] = await req.db.execute('SELECT school_id, school_name, contact_name, contact_phone, contact_email, contact_address, contact_website FROM schools WHERE school_id = ?', [schoolId]);
    schoolContact = srows[0] || null;
  }

  res.json({ items, total_due, total_paid, balance, unpaid_percentage: total_due > 0 ? Math.round((balance / total_due) * 10000) / 100 : 0, school_contact: schoolContact });
});

// GET /api/fees/classes?school_id=X — for dropdown
router.get('/classes', requireFeeStaff, async (req, res) => {
  const { school_id } = req.query;
  const [rows] = await req.db.execute('SELECT class_id, class_name FROM classes WHERE school_id = ? ORDER BY class_name', [school_id]);
  res.json({ classes: rows });
});

module.exports = router;
