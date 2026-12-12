const express = require('express');
const { hasActiveParentDemoAccess, hasActiveParentDemoAccessForPhone } = require('../lib/parentDemoAccess');
const router = express.Router();
const { requireAssessmentAccess } = require('../lib/staffAuth');
router.use(requireAssessmentAccess);

// GET /api/assessments/class-report/:class_id/:term?year=YYYY
// CBC-correct class report: one column per exam session, performance_level
// taken directly from exam_results (not recalculated), plus class aggregates.
router.get('/class-report/:class_id/:term', async (req, res) => {
  const year = parseInt(req.query.year) || new Date().getFullYear();
  const term = req.params.term;

  const [clsRows] = await req.db.execute(
    'SELECT class_id, school_id, class_name, level_name FROM classes WHERE class_id = ?',
    [req.params.class_id]
  );
  if (clsRows.length === 0) return res.status(404).json({ error: 'Class not found' });
  const klass = clsRows[0];

  const [students] = await req.db.execute(
    "SELECT student_id, full_name FROM students WHERE class_id = ? AND enrollment_status = 'Active' ORDER BY full_name",
    [klass.class_id]
  );

  // All exam sessions for this class + term + year, ordered by open_date
  const [sessions] = await req.db.execute(
    `SELECT session_id, exam_name, exam_type, status, open_date, close_date
     FROM exam_sessions
     WHERE class_id = ? AND term = ? AND academic_year = ?
     ORDER BY open_date ASC, session_id ASC`,
    [klass.class_id, term, year]
  );

  // Learning areas for this class — scoped to the class's level_name so we only
  // show columns relevant to this grade, not all areas across the whole school.
  // Falls back to all school areas if level_name is not set on the class.
  const areaParams = klass.level_name
    ? [klass.school_id, klass.level_name]
    : [klass.school_id];
  const areaWhere = klass.level_name
    ? 'la.school_id = ? AND la.level_name = ?'
    : 'la.school_id = ?';
  const [allAreas] = await req.db.execute(
    `SELECT DISTINCT la.area_id, la.area_name
     FROM learning_areas la
     JOIN strands st ON la.area_id = st.area_id
     JOIN sub_strands ss ON st.strand_id = ss.strand_id
     WHERE ${areaWhere}
     ORDER BY la.area_name`,
    areaParams
  );

  if (sessions.length === 0) {
    // No sessions yet — return structure with empty data so UI can still render
    return res.json({
      class: { class_id: klass.class_id, class_name: klass.class_name, academic_year: year },
      term,
      sessions: [],
      learning_areas: allAreas,
      students: students.map(s => ({ ...s, sessions: {}, overall_level: null })),
      aggregates: { total_students: students.length, session_stats: {} },
      competencies: { student_ratings: {} }
    });
  }

  const sessionIds = sessions.map(s => s.session_id);

  // Fetch all exam results for these sessions in one query
  // performance_level is already stored correctly via the rubric at save time — use it directly
  const placeholders = sessionIds.map(() => '?').join(',');
  const [resultRows] = await req.db.execute(
    `SELECT er.session_id, er.student_id, la.area_id, la.area_name,
            er.score, er.out_of, er.performance_level
     FROM exam_results er
     JOIN sub_strands ss ON er.sub_strand_id = ss.sub_strand_id
     JOIN strands st ON ss.strand_id = st.strand_id
     JOIN learning_areas la ON st.area_id = la.area_id
     WHERE er.session_id IN (${placeholders})`,
    sessionIds
  );

  // Build lookup: student -> session -> area -> { totalScore, totalOutOf, levels[] }
  // We aggregate sub_areas within an area per session to get a single area-level result
  const lookup = {}; // lookup[student_id][session_id][area_id]
  for (const r of resultRows) {
    if (!lookup[r.student_id]) lookup[r.student_id] = {};
    if (!lookup[r.student_id][r.session_id]) lookup[r.student_id][r.session_id] = {};
    if (!lookup[r.student_id][r.session_id][r.area_id]) {
      lookup[r.student_id][r.session_id][r.area_id] = {
        area_name: r.area_name, s: 0, o: 0, levels: []
      };
    }
    const cell = lookup[r.student_id][r.session_id][r.area_id];
    if (r.score != null && r.out_of > 0) { cell.s += parseFloat(r.score); cell.o += parseFloat(r.out_of); }
    if (r.performance_level) cell.levels.push(r.performance_level);
  }

  const { getRubricConfig, getLevel } = require('../lib/config');
  const rubricConfig = await getRubricConfig(req.db, klass.school_id);

  const levelOrder = { EE: 4, ME: 3, AE: 2, BE: 1 };
  // Resolve the dominant level from the stored levels array (highest = best achieved)
  const dominantLevel = (levels) => {
    if (!levels || levels.length === 0) return null;
    return levels.reduce((best, l) => (levelOrder[l] || 0) > (levelOrder[best] || 0) ? l : best);
  };

  // For each student, build their session × area grid
  const studentRows = students.map(st => {
    // sessions: { [session_id]: { [area_id]: { level, pct } } }
    const sessionData = {};
    for (const sess of sessions) {
      sessionData[sess.session_id] = {};
      for (const area of allAreas) {
        const cell = lookup[st.student_id]?.[sess.session_id]?.[area.area_id];
        if (!cell || cell.o === 0) {
          sessionData[sess.session_id][area.area_id] = null;
          continue;
        }
        const pct = Math.round(cell.s / cell.o * 1000) / 10;
        // Prefer stored level; if absent recalculate from rubric
        const level = dominantLevel(cell.levels) || (getLevel(pct / 100, rubricConfig)?.level_code || 'BE');
        sessionData[sess.session_id][area.area_id] = { pct, level };
      }
    }

    // Overall level for the student across all sessions: use the most recent closed session
    const lastClosedSession = [...sessions].reverse().find(s => s.status === 'Closed') || sessions[sessions.length - 1];
    const lastSessionAreas = sessionData[lastClosedSession?.session_id] || {};
    const lastLevels = Object.values(lastSessionAreas).filter(Boolean).map(c => c.level);
    const overallLevel = lastLevels.length > 0
      ? (lastLevels.filter(l => l === 'EE').length > lastLevels.length / 2 ? 'EE'
        : lastLevels.filter(l => l === 'ME').length > lastLevels.length / 2 ? 'ME'
        : lastLevels.filter(l => l === 'AE').length > lastLevels.length / 2 ? 'AE'
        : 'BE')
      : null;

    return { student_id: st.student_id, full_name: st.full_name, sessions: sessionData, overall_level: overallLevel };
  });

  // Aggregates: per session, distribution of levels across all students
  const sessionStats = {};
  for (const sess of sessions) {
    const counts = { EE: 0, ME: 0, AE: 0, BE: 0 };
    let assessed = 0;
    for (const st of studentRows) {
      const areas = Object.values(st.sessions[sess.session_id] || {}).filter(Boolean);
      if (areas.length === 0) continue;
      assessed++;
      const levels = areas.map(a => a.level);
      const dominant = dominantLevel(levels);
      if (dominant && counts[dominant] !== undefined) counts[dominant]++;
    }
    sessionStats[sess.session_id] = { counts, assessed };
  }

  // Competency ratings
  const [ratingRows] = await req.db.execute(
    `SELECT scr.student_id, scr.competency_id, scr.rating
     FROM student_competency_ratings scr
     JOIN students st ON scr.student_id = st.student_id
     WHERE st.class_id = ? AND scr.term = ?`,
    [klass.class_id, term]
  );
  const studentRatings = {};
  for (const r of ratingRows) {
    if (!studentRatings[r.student_id]) studentRatings[r.student_id] = {};
    studentRatings[r.student_id][r.competency_id] = r.rating;
  }

  res.json({
    class: { class_id: klass.class_id, class_name: klass.class_name, academic_year: year },
    term,
    sessions: sessions.map(s => ({
      session_id: s.session_id,
      exam_name: s.exam_name,
      exam_type: s.exam_type,
      status: s.status,
      open_date: s.open_date,
      close_date: s.close_date
    })),
    learning_areas: allAreas,
    students: studentRows,
    aggregates: { total_students: students.length, session_stats: sessionStats },
    competencies: { student_ratings: studentRatings }
  });
});

// GET /api/assessments/areas?school_id=X&level=Grade 4 or class_id=Y
router.get('/areas', async (req, res) => {
  const { school_id, level, class_id } = req.query;
  console.log('[DEBUG /api/assessments/areas] Query:', { school_id, level, class_id });
  
  if (!school_id) return res.status(400).json({ error: 'school_id required' });
  
  let targetLevel = level;
  
  if (class_id) {
    // Look up class to get its level_name
    const [classRows] = await req.db.execute('SELECT level_name FROM classes WHERE class_id = ?', [class_id]);
    if (classRows.length === 0) {
      return res.status(404).json({ error: 'Class not found' });
    }
    if (!classRows[0].level_name) {
      return res.status(400).json({ error: 'Class has no grade level assigned (level_name is required)' });
    }
    targetLevel = classRows[0].level_name;
  }
  
  if (!targetLevel || targetLevel.trim() === '') {
    return res.status(400).json({ error: 'level (grade) required to filter learning areas' });
  }
  
  const [rows] = await req.db.execute(
    'SELECT area_id, area_name, level_name FROM learning_areas WHERE school_id = ? AND level_name = ? ORDER BY area_name',
    [school_id, targetLevel]
  );
  console.log('[DEBUG /api/assessments/areas] Rows:', rows.length, 'for level:', targetLevel);
  res.json({ areas: rows });
});

// POST /api/assessments/seed-curriculum — seed one grade for the signed-in school.
router.post('/seed-curriculum', async (req, res) => {
  const schoolId = req.staff && req.staff.school_id;
  const levelName = String(req.body.level_name || '').trim();
  if (!schoolId) return res.status(403).json({ error: 'A school staff session is required' });
  if (!['head', 'school_admin'].includes(req.staff.role)) {
    return res.status(403).json({ error: 'Only the headteacher or school administrator can seed curriculum data' });
  }
  if (!levelName) return res.status(400).json({ error: 'Select a grade before importing the curriculum' });

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    const { seedLearningAreas, seedStrands } = require('../lib/cbcSeedData');
    const areas = await seedLearningAreas(conn, schoolId, levelName);
    const strands = await seedStrands(conn, schoolId, levelName);
    await conn.commit();
    res.json({
      success: true,
      level_name: levelName,
      areas_added: areas.areas_added,
      areas_skipped: areas.skipped,
      strands_added: strands.strands_added,
      sub_strands_added: strands.sub_strands_added,
      existing_records_skipped: strands.skipped,
      areas_without_catalog: strands.no_catalog
    });
  } catch (err) {
    await conn.rollback();
    console.error('[CURRICULUM SEED]', err);
    res.status(500).json({ error: err.message || 'Could not import curriculum data' });
  } finally {
    conn.release();
  }
});

// GET /api/assessments/strands?area_id=X&term=Term 1
router.get('/strands', async (req, res) => {
  const { area_id, term } = req.query;
  if (!area_id) return res.status(400).json({ error: 'area_id required' });
  const [rows] = await req.db.execute(
    'SELECT strand_id, strand_name, term FROM strands WHERE area_id = ? AND (term = ? OR ? IS NULL) ORDER BY strand_name',
    [area_id, term || '', term || null]
  );
  res.json({ strands: rows });
});

// GET /api/assessments/sub-strands?strand_id=X
router.get('/sub-strands', async (req, res) => {
  const { strand_id } = req.query;
  if (!strand_id) return res.status(400).json({ error: 'strand_id required' });
  const [rows] = await req.db.execute(
    'SELECT sub_strand_id, sub_strand_name FROM sub_strands WHERE strand_id = ? ORDER BY sub_strand_name',
    [strand_id]
  );
  res.json({ sub_strands: rows });
});

// POST /api/assessments — create assessment (and optionally strand/sub_strand)
router.post('/', async (req, res) => {
  const { sub_strand_id, assessment_name, max_score, date, type, class_id, teacher_id } = req.body;
  if (!sub_strand_id || !assessment_name || !class_id || !teacher_id) {
    return res.status(400).json({ error: 'sub_strand_id, assessment_name, class_id, teacher_id required' });
  }
  const [r] = await req.db.execute(
    'INSERT INTO assessments (sub_strand_id, assessment_name, max_score, date, type, class_id, teacher_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [sub_strand_id, assessment_name, max_score || 100, date || null, type || 'Formative', class_id, teacher_id]
  );
  res.json({ assessment_id: r.insertId, assessment_name });
});

// GET /api/assessments?class_id=X&term=Term 1
router.get('/', async (req, res) => {
  const { class_id, term } = req.query;
  if (!class_id) return res.status(400).json({ error: 'class_id required' });
  let sql = `SELECT a.assessment_id, a.assessment_name, a.max_score, a.date, a.type,
                    ss.sub_strand_name, s.strand_name, la.area_name
             FROM assessments a
             JOIN sub_strands ss ON a.sub_strand_id = ss.sub_strand_id
             JOIN strands s ON ss.strand_id = s.strand_id
             JOIN learning_areas la ON s.area_id = la.area_id
             WHERE a.class_id = ?`;
  const params = [class_id];
  if (term) { sql += ' AND s.term = ?'; params.push(term); }
  sql += ' ORDER BY a.date DESC, a.assessment_name';
  const [rows] = await req.db.execute(sql, params);
  res.json({ assessments: rows });
});

// POST /api/assessments/results — batch save scores
router.post('/results', async (req, res) => {
  const { assessment_id, results } = req.body;
  if (!assessment_id || !results?.length) return res.status(400).json({ error: 'assessment_id and results required' });

  const conn = await req.db.getConnection();
  try {
    await conn.beginTransaction();
    for (const r of results) {
      const pct = r.score / (r.max_score || 100);
      let level = 'BE';
      if (pct >= 0.8) level = 'EE';
      else if (pct >= 0.6) level = 'ME';
      else if (pct >= 0.4) level = 'AE';
      await conn.execute(
        `INSERT INTO assessment_results (assessment_id, student_id, score, performance_level)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE score = VALUES(score), performance_level = VALUES(performance_level)`,
        [assessment_id, r.student_id, r.score, level]
      );
    }
    await conn.commit();

    // Notify premium parents of assessment results
    try {
      const [assessInfo] = await req.db.execute(
        `SELECT a.assessment_name, a.max_score, la.area_name
         FROM assessments a
         JOIN sub_strands ss ON a.sub_strand_id = ss.sub_strand_id
         JOIN strands s ON ss.strand_id = s.strand_id
         JOIN learning_areas la ON s.area_id = la.area_id
         WHERE a.assessment_id = ?`, [assessment_id]
      );
      if (assessInfo.length > 0) {
        const { sendAssessmentAlert } = require('../services/messaging');
        for (const r of results) {
          const [studentInfo] = await req.db.execute('SELECT full_name FROM students WHERE student_id = ?', [r.student_id]);
          const studentName = studentInfo[0]?.full_name || 'Student';
          const [parents] = await req.db.execute(
            `SELECT p.parent_phone FROM student_parent_map m
             JOIN parent_profiles p ON m.parent_phone = p.parent_phone
             WHERE m.student_id = ? AND p.is_premium = TRUE AND (p.premium_expires_at IS NULL OR p.premium_expires_at >= NOW())`,
            [r.student_id]
          );
          for (const parent of parents) {
            const pct = r.score / (r.max_score || assessInfo[0].max_score || 100);
            let level = 'BE';
            if (pct >= 0.8) level = 'EE';
            else if (pct >= 0.6) level = 'ME';
            else if (pct >= 0.4) level = 'AE';
            sendAssessmentAlert(parent.parent_phone, studentName, assessInfo[0].area_name, r.score.toString(), level).catch(e => console.error('[WA] Assessment alert failed:', e.message));
          }
        }
      }
    } catch (e) {
      console.error('[NOTIFY] Assessment results alert error:', e.message);
    }

    res.json({ saved: results.length });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

// GET /api/assessments/results/:assessment_id
router.get('/results/:assessment_id', async (req, res) => {
  const [rows] = await req.db.execute(
    `SELECT r.result_id, r.student_id, s.full_name, r.score, r.performance_level
     FROM assessment_results r
     JOIN students s ON r.student_id = s.student_id
     WHERE r.assessment_id = ?
     ORDER BY s.full_name`,
    [req.params.assessment_id]
  );
  res.json({ results: rows });
});

async function ensureClassTeacherSignatureSchema(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS teacher_class_assignments (
    assignment_id INT PRIMARY KEY AUTO_INCREMENT,
    teacher_id CHAR(9) NOT NULL,
    class_id INT NOT NULL,
    is_class_teacher TINYINT(1) NOT NULL DEFAULT 0,
    assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_teacher_class (teacher_id, class_id),
    KEY idx_class_teacher (class_id, is_class_teacher),
    FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id),
    FOREIGN KEY (class_id) REFERENCES classes(class_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [columns] = await db.query("SHOW COLUMNS FROM teacher_class_assignments LIKE 'is_class_teacher'");
  if (!columns.length) {
    await db.query('ALTER TABLE teacher_class_assignments ADD COLUMN is_class_teacher TINYINT(1) NOT NULL DEFAULT 0');
    await db.query('ALTER TABLE teacher_class_assignments ADD INDEX idx_class_teacher (class_id, is_class_teacher)');
  }
  await db.query(`CREATE TABLE IF NOT EXISTS teacher_signatures (
    teacher_id CHAR(9) NOT NULL PRIMARY KEY,
    school_id VARCHAR(40) NOT NULL,
    signature_png MEDIUMBLOB NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_teacher_signatures_school (school_id),
    CONSTRAINT fk_teacher_signatures_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(teacher_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

// GET /api/assessments/report/:student_id/:term
router.get('/report/:student_id/:term', async (req, res) => {
  const { student_id, term } = req.params;
  const { year, phone } = req.query;
  const reportYear = parseInt(year) || new Date().getFullYear();

  // Report cards are protected: parents must be linked + subscribed (or school-paid).
  // Teachers (authenticated via OTP bearer session) may view their students' report
  // base info without a phone, e.g. to render a blank/empty template for new students.
  const auth = (req.headers.authorization || '').trim();
  let isTeacher = false;
  let parentAccountId = null;
  if (auth && auth.startsWith('Bearer ')) {
    try {
      const [srows] = await req.db.execute(
        'SELECT teacher_id, parent_account_id, school_id, login_role, verified, expires_at FROM otp_sessions WHERE session_id = ? LIMIT 1',
        [auth.slice(7).trim()]
      );
      const sess = srows[0];
      if (sess && sess.verified && sess.expires_at && new Date(sess.expires_at) > new Date()) {
        if (sess.teacher_id) {
          const [trows] = await req.db.execute(
            `SELECT t.teacher_id
             FROM teachers t
             JOIN teacher_school_memberships m
               ON m.teacher_id = t.teacher_id
              AND m.school_id = t.school_id
              AND m.staff_account_id = t.staff_account_id
              AND m.role = t.role
             WHERE t.teacher_id = ?
               AND t.school_id = ?
               AND t.role = ?
               AND t.active = 1
               AND m.status = 'active'
             LIMIT 1`,
            [sess.teacher_id, sess.school_id, sess.login_role]
          );
          isTeacher = trows.length > 0;
        }
        if (sess.parent_account_id) parentAccountId = sess.parent_account_id;
      }
    } catch (_) {
      isTeacher = false;
      parentAccountId = null;
    }
  }

  const compactPhone = String(phone || '').trim().replace(/[ -]/g, '');
  const phoneDigits = compactPhone.startsWith('+') ? compactPhone.slice(1) : compactPhone;
  const normPhone = phoneDigits.length === 10 && phoneDigits[0] === '0'
    ? '254' + phoneDigits.slice(1)
    : phoneDigits.length === 9 && ['1', '7'].includes(phoneDigits[0])
      ? '254' + phoneDigits
      : phoneDigits;
  if (!isTeacher && !parentAccountId && !normPhone) {
    return res.status(400).json({ error: 'A verified parent session is required to view report cards' });
  }

  let link;
  if (parentAccountId) {
    [link] = await req.db.execute(
      `SELECT s.school_id, sc.premium_payment_model
       FROM parent_student_relationships r
       JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
       JOIN schools sc ON sc.school_id = r.school_id
       WHERE r.parent_account_id = ? AND r.student_id = ?
       LIMIT 1`,
      [parentAccountId, student_id]
    );
  } else {
    [link] = await req.db.execute(
      `SELECT s.school_id, p.is_premium, p.premium_expires_at, sc.premium_payment_model
       FROM student_parent_map m
       JOIN students s ON m.student_id = s.student_id
       JOIN schools sc ON s.school_id = sc.school_id
       LEFT JOIN parent_profiles p ON p.parent_phone = m.parent_phone
       WHERE m.student_id = ? AND m.parent_phone = ?
       LIMIT 1`,
      [student_id, normPhone]
    );
  }
  if (!isTeacher && link.length === 0) {
    return res.status(403).json({ error: 'This student is not linked to your verified parent account.' });
  }

  const schoolPays = link.length > 0 && link[0].premium_payment_model === 'school';
  let subActive = false;
  if (parentAccountId && link.length > 0) {
    const [subscriptions] = await req.db.execute(
      `SELECT ps.subscription_id
       FROM premium_subscriptions ps
       JOIN parent_profiles pp ON pp.parent_phone = ps.parent_phone
       WHERE pp.parent_account_id = ? AND ps.school_id = ?
         AND ps.payment_status = 'paid'
         AND (ps.expires_at IS NULL OR ps.expires_at > NOW())
       LIMIT 1`,
      [parentAccountId, link[0].school_id]
    );
    subActive = subscriptions.length > 0 || await hasActiveParentDemoAccess(req.db, parentAccountId, link[0].school_id);
  } else if (link.length > 0) {
    subActive = Boolean(link[0].is_premium) &&
      (!link[0].premium_expires_at || new Date(link[0].premium_expires_at) > new Date());
  }

  if (!isTeacher && !schoolPays && !subActive) {
    return res.status(402).json({ error: 'An active subscription is required for this school to download report cards.' });
  }

  // Extended student profile for KNEC report card
  const [student] = await req.db.execute(
    `SELECT s.student_id, s.full_name, c.class_name, c.class_id, c.level_name, s.school_id,
            s.gender, s.date_of_birth, s.admission_number, s.guardian_name, s.guardian_phone
     FROM students s JOIN classes c ON s.class_id = c.class_id WHERE s.student_id = ?`,
    [student_id]
  );
  if (student.length === 0) return res.status(404).json({ error: 'Student not found' });

  const schoolId = student[0].school_id;

  // ---- School info (including region for KNEC county field) ----
  const [schoolInfo] = await req.db.execute(
    'SELECT school_id, school_name, contact_name, contact_phone, contact_email, contact_address, contact_website, region FROM schools WHERE school_id = ?',
    [schoolId]
  );

  // ---- Next term opening date ----
  const [nextTermRows] = await req.db.execute(
    `SELECT start_date FROM school_terms
     WHERE school_id = ? AND academic_year = ? AND start_date > CURDATE()
     ORDER BY start_date ASC LIMIT 1`,
    [schoolId, reportYear]
  );
  const next_term_start = nextTermRows.length > 0 ? nextTermRows[0].start_date : null;

  // ---- Attendance for the specific term — use school_terms dates if available ----
  const [termDates] = await req.db.execute(
    `SELECT start_date, end_date FROM school_terms
     WHERE school_id = ? AND term_name = ? AND academic_year = ? LIMIT 1`,
    [schoolId, term, reportYear]
  );
  let attendanceSql, attendanceParams;
  if (termDates.length > 0) {
    attendanceSql = `SELECT COUNT(*) AS total,
       SUM(CASE WHEN status = 'Present' THEN 1 ELSE 0 END) AS present,
       SUM(CASE WHEN status = 'Absent'  THEN 1 ELSE 0 END) AS absent
     FROM attendance_logs
     WHERE student_id = ? AND attendance_date BETWEEN ? AND ?`;
    attendanceParams = [student_id, termDates[0].start_date, termDates[0].end_date];
  } else {
    attendanceSql = `SELECT COUNT(*) AS total,
       SUM(CASE WHEN status = 'Present' THEN 1 ELSE 0 END) AS present,
       SUM(CASE WHEN status = 'Absent'  THEN 1 ELSE 0 END) AS absent
     FROM attendance_logs
     WHERE student_id = ? AND YEAR(attendance_date) = ?`;
    attendanceParams = [student_id, reportYear];
  }
  const [attendance] = await req.db.execute(attendanceSql, attendanceParams);

  await ensureClassTeacherSignatureSchema(req.db);
  const [classTeacherRows] = await req.db.execute(
    `SELECT t.teacher_id, t.full_name AS teacher_name, ts.signature_png
     FROM teacher_class_assignments a
     JOIN teachers t ON t.teacher_id = a.teacher_id AND t.school_id = ?
     LEFT JOIN teacher_signatures ts ON ts.teacher_id = t.teacher_id AND ts.school_id = t.school_id
     WHERE a.class_id = ? AND a.is_class_teacher = 1
     LIMIT 1`,
    [schoolId, student[0].class_id]
  );
  const classTeacher = classTeacherRows.length ? {
    teacher_id: classTeacherRows[0].teacher_id,
    name: classTeacherRows[0].teacher_name,
    signature_data_url: classTeacherRows[0].signature_png
      ? 'data:image/png;base64,' + Buffer.from(classTeacherRows[0].signature_png).toString('base64')
      : null
  } : null;

  const [reportSettings] = await req.db.execute(
    `SELECT template_name, show_teacher_name, show_teacher_signature, show_final_remarks, show_recommendation,
            teacher_name, teacher_signature, final_remarks, recommendation_text, layout_json
     FROM school_report_settings WHERE school_id = ?`,
    [schoolId]
  );

  const settings = reportSettings[0] || {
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

  // ---- Backward-compatible areas (old strands/summative format) ----
  const [strandRows] = await req.db.execute(
    `SELECT la.area_id, la.area_name,
            s.strand_id, s.strand_name,
            ss.sub_strand_id, ss.sub_strand_name,
            r.score, a.max_score, r.performance_level
     FROM learning_areas la
     JOIN strands s ON la.area_id = s.area_id AND s.term = ?
     JOIN sub_strands ss ON s.strand_id = ss.strand_id
     JOIN assessments a ON ss.sub_strand_id = a.sub_strand_id
     JOIN assessment_results r ON a.assessment_id = r.assessment_id AND r.student_id = ?
     WHERE YEAR(a.date) = ?
       AND la.school_id = ?
     ORDER BY la.area_name, s.strand_name, ss.sub_strand_name`,
    [term, student_id, reportYear, schoolId]
  );

  const [examRows] = await req.db.execute(
    `SELECT la.area_id, la.area_name,
            es.session_id, es.exam_type, es.exam_name,
            ss.sub_strand_name, er.score, er.out_of, er.performance_level
     FROM exam_results er
     JOIN exam_sessions es ON er.session_id = es.session_id
     JOIN sub_strands ss ON er.sub_strand_id = ss.sub_strand_id
     JOIN strands st ON ss.strand_id = st.strand_id
     JOIN learning_areas la ON st.area_id = la.area_id
     WHERE er.student_id = ? AND es.term = ? AND es.academic_year = ?
     ORDER BY la.area_name, es.open_date, es.session_id, ss.sub_strand_name`,
    [student_id, term, reportYear]
  );

  const strandMap = new Map();
  for (const r of strandRows) {
    let area = strandMap.get(r.area_id);
    if (!area) { area = { area_id: r.area_id, area_name: r.area_name, strands: new Map() }; strandMap.set(r.area_id, area); }
    let st = area.strands.get(r.strand_id);
    if (!st) { st = { strand_id: r.strand_id, strand_name: r.strand_name, sub_strands: [] }; area.strands.set(r.strand_id, st); }
    st.sub_strands.push({
      sub_strand_name: r.sub_strand_name,
      formative_score: r.score != null ? `${Number(r.score)}/${Number(r.max_score)}` : null,
      performance_level: r.performance_level || null
    });
  }
  const examByArea = new Map();
  for (const r of examRows) {
    if (!examByArea.has(r.area_id)) examByArea.set(r.area_id, []);
    examByArea.get(r.area_id).push({
      exam_type: r.exam_type, exam_name: r.exam_name, sub_area_name: r.sub_strand_name,
      summative_score: `${Number(r.score)}/${Number(r.out_of)}`, performance_level: r.performance_level || null
    });
  }
  const areaMapOld = new Map();
  for (const r of strandRows) areaMapOld.set(r.area_id, { area_id: r.area_id, area_name: r.area_name });
  for (const r of examRows) { if (!areaMapOld.has(r.area_id)) areaMapOld.set(r.area_id, { area_id: r.area_id, area_name: r.area_name }); }
  const levelOrder = { EE: 4, ME: 3, AE: 2, BE: 1 };
  const dominantLevelFn = (levels) => {
    if (!levels || levels.length === 0) return null;
    return levels.reduce((best, l) => (levelOrder[l] || 0) > (levelOrder[best] || 0) ? l : best);
  };
  const areas = Array.from(areaMapOld.values()).sort((a, b) => a.area_name.localeCompare(b.area_name)).map(areaBase => {
    const strandArea = strandMap.get(areaBase.area_id);
    const strands = strandArea ? Array.from(strandArea.strands.values()).map(s => ({
      strand_id: s.strand_id, strand_name: s.strand_name, sub_strands: s.sub_strands
    })) : [];
    const summative = examByArea.get(areaBase.area_id) || [];
    const strandSummaryParts = strands.map(s => {
      const levels = s.sub_strands.filter(sb => sb.performance_level).map(sb => sb.performance_level);
      if (levels.length === 0) return null;
      return `${s.strand_name}:${dominantLevelFn(levels)}`;
    }).filter(Boolean);
    return { area_id: areaBase.area_id, area_name: areaBase.area_name, strands, summative, strand_summary: strandSummaryParts.join(', ') || null };
  });

  // ---- KNEC learning_areas: sessions x sub_areas grid ----
  // All exam sessions for this student's class in this term/year, ordered by open_date
  const [sessionRows] = await req.db.execute(
    `SELECT es.session_id, es.exam_name, es.exam_type, es.open_date
     FROM exam_sessions es
     WHERE es.class_id = ? AND es.term = ? AND es.academic_year = ?
     ORDER BY es.open_date ASC, es.session_id ASC`,
    [student[0].class_id, term, reportYear]
  );

  // All sub_strands for this school, with their strand + area info (KICD ladder)
  const [subAreaRows] = await req.db.execute(
    `SELECT ss.sub_strand_id, ss.sub_strand_name, st.strand_id, st.strand_name, la.area_id, la.area_name
     FROM sub_strands ss
     JOIN strands st ON ss.strand_id = st.strand_id
     JOIN learning_areas la ON st.area_id = la.area_id
     WHERE la.school_id = ? AND la.level_name = ?
     ORDER BY la.area_name, st.strand_name, ss.sub_strand_name`,
    [schoolId, student[0].level_name]
  );

  // All exam results for these sessions for this student
  let knecResultRows = [];
  if (sessionRows.length > 0) {
    const sessionIds = sessionRows.map(s => s.session_id);
    const placeholders = sessionIds.map(() => '?').join(',');
    const [kr] = await req.db.execute(
      `SELECT er.session_id, er.sub_strand_id, er.score, er.out_of, er.performance_level
       FROM exam_results er
       WHERE er.student_id = ? AND er.session_id IN (${placeholders})`,
      [student_id, ...sessionIds]
    );
    knecResultRows = kr;
  }

  // Index results: resultsBySubArea[sub_strand_id][session_id] = { score, out_of, performance_level }
  const resultsBySubArea = {};
  for (const r of knecResultRows) {
    if (!resultsBySubArea[r.sub_strand_id]) resultsBySubArea[r.sub_strand_id] = {};
    resultsBySubArea[r.sub_strand_id][r.session_id] = {
      score: r.score,
      out_of: r.out_of,
      performance_level: r.performance_level || null
    };
  }

  // Group sub_strands by area
  const knecAreaMap = new Map(); // area_id -> { area_id, area_name, sub_areas: [] }
  for (const sa of subAreaRows) {
    if (!knecAreaMap.has(sa.area_id)) {
      knecAreaMap.set(sa.area_id, { area_id: sa.area_id, area_name: sa.area_name, sub_areas: [] });
    }
    const subAreaResults = resultsBySubArea[sa.sub_strand_id] || {};
    // Build results keyed by session_id
    const results = {};
    const subAreaLevels = [];
    for (const sess of sessionRows) {
      const r = subAreaResults[sess.session_id];
      if (r) {
        results[sess.session_id] = {
          score: r.score != null ? Number(r.score) : null,
          out_of: r.out_of != null ? Number(r.out_of) : null,
          performance_level: r.performance_level || null
        };
        if (r.performance_level) subAreaLevels.push(r.performance_level);
      }
    }
    const overall_level = dominantLevelFn(subAreaLevels);
    knecAreaMap.get(sa.area_id).sub_areas.push({
      sub_strand_id: sa.sub_strand_id,
      sub_area_name: sa.sub_strand_name,
      strand_id: sa.strand_id,
      strand_name: sa.strand_name,
      results,
      overall_level
    });
  }

  // Build final learning_areas array
  const learning_areas = Array.from(knecAreaMap.values()).sort((a, b) => a.area_name.localeCompare(b.area_name)).map(area => {
    const allSubAreaLevels = area.sub_areas.map(sa => sa.overall_level).filter(Boolean);
    const area_overall_level = dominantLevelFn(allSubAreaLevels);
    return {
      area_id: area.area_id,
      area_name: area.area_name,
      sessions: sessionRows.map(s => ({
        session_id: s.session_id,
        exam_name: s.exam_name,
        exam_type: s.exam_type,
        open_date: s.open_date
      })),
      sub_areas: area.sub_areas,
      overall_level: area_overall_level,
      remarks: ''
    };
  });

  res.json({
    student: {
      student_id: student[0].student_id,
      full_name: student[0].full_name,
      class_name: student[0].class_name,
      school_id: student[0].school_id,
      gender: student[0].gender || null,
      date_of_birth: student[0].date_of_birth || null,
      admission_number: student[0].admission_number || null,
      guardian_name: student[0].guardian_name || null,
      guardian_phone: student[0].guardian_phone || null
    },
    term,
    year: reportYear,
    school: schoolInfo[0] || null,
    next_term_start: next_term_start ? (next_term_start instanceof Date ? next_term_start.toISOString().split('T')[0] : String(next_term_start).split('T')[0]) : null,
    attendance: attendance[0],
    report_settings: settings,
    class_teacher: classTeacher,
    learning_areas,
    // Backward-compatible fields for cumulative report and legacy clients
    areas,
    school_contact: schoolInfo[0] || null
  });
});

// POST /api/assessments/areas — create a learning area (headteacher only)
router.post('/areas', async (req, res) => {
  const { school_id, level_name, area_name } = req.body;
  if (!school_id || !area_name) return res.status(400).json({ error: 'school_id and area_name required' });
  if (!req.staff || req.staff.role !== 'head' || req.staff.school_id !== school_id) return res.status(403).json({ error: 'An active headteacher membership in this school is required' });

  const [r] = await req.db.execute('INSERT INTO learning_areas (school_id, level_name, area_name) VALUES (?, ?, ?)', [school_id, level_name || null, area_name]);
  res.json({ area_id: r.insertId, school_id, area_name, level_name: level_name || null });
});

// PUT /api/assessments/areas/:id — rename a learning area (headteacher only)
router.put('/areas/:id', async (req, res) => {
  const { area_name, level_name } = req.body;
  if (!area_name && level_name === undefined) return res.status(400).json({ error: 'Nothing to update' });

  const [areas] = await req.db.execute('SELECT area_id, school_id FROM learning_areas WHERE area_id = ?', [req.params.id]);
  if (areas.length === 0) return res.status(404).json({ error: 'Learning area not found' });
  const school_id = areas[0].school_id;

  if (!req.staff || req.staff.role !== 'head' || req.staff.school_id !== school_id) return res.status(403).json({ error: 'An active headteacher membership in this school is required' });

  const fields = [], params = [];
  if (area_name)          { fields.push('area_name = ?');  params.push(area_name); }
  if (level_name !== undefined) { fields.push('level_name = ?'); params.push(level_name || null); }
  params.push(req.params.id);
  await req.db.execute(`UPDATE learning_areas SET ${fields.join(', ')} WHERE area_id = ?`, params);
  const [saved] = await req.db.execute('SELECT area_id, school_id, area_name, level_name FROM learning_areas WHERE area_id = ?', [req.params.id]);
  res.json(saved[0]);
});

// DELETE /api/assessments/areas/:id — delete a learning area (headteacher only, blocks if in use)
router.delete('/areas/:id', async (req, res) => {
  const [areas] = await req.db.execute('SELECT area_id, school_id, area_name FROM learning_areas WHERE area_id = ?', [req.params.id]);
  if (areas.length === 0) return res.status(404).json({ error: 'Learning area not found' });
  const school_id = areas[0].school_id;

  if (!req.staff || req.staff.role !== 'head' || req.staff.school_id !== school_id) return res.status(403).json({ error: 'An active headteacher membership in this school is required' });

  // Check if in use — sub_learning_areas, strands, or exam_results reference this area
  const [[subCount]]  = await req.db.execute('SELECT COUNT(*) AS n FROM sub_learning_areas WHERE area_id = ?', [req.params.id]);
  const [[strandCount]] = await req.db.execute('SELECT COUNT(*) AS n FROM strands WHERE area_id = ?', [req.params.id]);
const [[examCount]] = await req.db.execute(
    `SELECT COUNT(*) AS n FROM exam_results er
     JOIN sub_strands ss ON er.sub_strand_id = ss.sub_strand_id
     JOIN strands st ON ss.strand_id = st.strand_id
     WHERE st.area_id = ?`, [req.params.id]
  );
  const [[assessCount]] = await req.db.execute(
    `SELECT COUNT(*) AS n FROM assessment_results ar
     JOIN assessments a ON ar.assessment_id = a.assessment_id
     JOIN sub_strands ss ON a.sub_strand_id = ss.sub_strand_id
     JOIN strands st ON ss.strand_id = st.strand_id
     WHERE st.area_id = ?`, [req.params.id]
  );

  const inUse = (subCount.n + strandCount.n + examCount.n + assessCount.n) > 0;
  if (inUse) {
    return res.status(409).json({
      error: 'in_use',
      message: `"${areas[0].area_name}" cannot be deleted — it has ${subCount.n} sub-area(s), ${strandCount.n} strand(s), ${examCount.n} exam result(s) and ${assessCount.n} assessment result(s) linked to it. Remove those first.`,
      counts: { sub_areas: subCount.n, strands: strandCount.n, exam_results: examCount.n, assessment_results: assessCount.n }
    });
  }

  await req.db.execute('DELETE FROM learning_areas WHERE area_id = ?', [req.params.id]);
  res.json({ deleted: true, area_id: parseInt(req.params.id) });
});

// POST /api/assessments/strands — create a strand under a learning area (headteacher only)
router.post('/strands', async (req, res) => {
  const { area_id, strand_name, term, teacher_id } = req.body;
  if (!area_id || !strand_name || !teacher_id) return res.status(400).json({ error: 'area_id, strand_name and teacher_id required' });

  // Verify area exists and belongs to a school
  const [areas] = await req.db.execute('SELECT area_id, school_id FROM learning_areas WHERE area_id = ?', [area_id]);
  if (areas.length === 0) return res.status(404).json({ error: 'Learning area not found' });
  const school_id = areas[0].school_id;

  // Verify teacher is head of the school
  const [t] = await req.db.execute('SELECT teacher_id, role, school_id FROM teachers WHERE teacher_id = ?', [teacher_id]);
  if (t.length === 0) return res.status(404).json({ error: 'Teacher not found' });
  if (t[0].role !== 'head' || t[0].school_id !== school_id) return res.status(403).json({ error: 'Only the school head may create strands for this school' });

  // Validate term
  const allowedTerms = ['Term 1', 'Term 2', 'Term 3'];
  const termVal = term && allowedTerms.includes(term) ? term : null;

  const [r] = await req.db.execute('INSERT INTO strands (area_id, strand_name, term) VALUES (?, ?, ?)', [area_id, strand_name, termVal]);
  res.json({ strand_id: r.insertId, area_id, strand_name, term: termVal });
});

// POST /api/assessments/sub-strands — create a sub-strand under a strand (headteacher only)
router.post('/sub-strands', async (req, res) => {
  const { strand_id, sub_strand_name, teacher_id } = req.body;
  if (!strand_id || !sub_strand_name || !teacher_id) return res.status(400).json({ error: 'strand_id, sub_strand_name and teacher_id required' });

  // Verify strand exists and determine its school via area
  const [srows] = await req.db.execute(
    'SELECT s.strand_id, s.area_id, la.school_id FROM strands s JOIN learning_areas la ON s.area_id = la.area_id WHERE s.strand_id = ?',
    [strand_id]
  );
  if (srows.length === 0) return res.status(404).json({ error: 'Strand not found' });
  const school_id = srows[0].school_id;

  // Verify teacher is head of the school
  const [t] = await req.db.execute('SELECT teacher_id, role, school_id FROM teachers WHERE teacher_id = ?', [teacher_id]);
  if (t.length === 0) return res.status(404).json({ error: 'Teacher not found' });
  if (t[0].role !== 'head' || t[0].school_id !== school_id) return res.status(403).json({ error: 'Only the school head may create sub-strands for this school' });

  const [r] = await req.db.execute('INSERT INTO sub_strands (strand_id, sub_strand_name) VALUES (?, ?)', [strand_id, sub_strand_name]);
  res.json({ sub_strand_id: r.insertId, strand_id, sub_strand_name });
});

// PUT /api/assessments/strands/:id — rename a strand / change its term (headteacher only)
router.put('/strands/:id', async (req, res) => {
  const { strand_name, term, teacher_id } = req.body;
  if (!teacher_id) return res.status(400).json({ error: 'teacher_id required' });

  const [srows] = await req.db.execute(
    'SELECT s.strand_id, s.area_id, la.school_id FROM strands s JOIN learning_areas la ON s.area_id = la.area_id WHERE s.strand_id = ?',
    [req.params.id]
  );
  if (srows.length === 0) return res.status(404).json({ error: 'Strand not found' });
  const school_id = srows[0].school_id;

  const [t] = await req.db.execute('SELECT teacher_id, role, school_id FROM teachers WHERE teacher_id = ?', [teacher_id]);
  if (t.length === 0) return res.status(404).json({ error: 'Teacher not found' });
  if (t[0].role !== 'head' || t[0].school_id !== school_id) return res.status(403).json({ error: 'Only the school head may update strands for this school' });

  const fields = [], params = [];
  if (strand_name) { fields.push('strand_name = ?'); params.push(strand_name); }
  if (term !== undefined) {
    const allowedTerms = ['Term 1', 'Term 2', 'Term 3'];
    const termVal = allowedTerms.includes(term) ? term : null;
    fields.push('term = ?'); params.push(termVal);
  }
  if (fields.length === 0) return res.status(400).json({ error: 'Nothing to update' });
  params.push(req.params.id);
  await req.db.execute(`UPDATE strands SET ${fields.join(', ')} WHERE strand_id = ?`, params);
  const [saved] = await req.db.execute('SELECT strand_id, area_id, strand_name, term FROM strands WHERE strand_id = ?', [req.params.id]);
  res.json(saved[0]);
});

// DELETE /api/assessments/strands/:id — delete a strand (headteacher only, blocks if in use)
router.delete('/strands/:id', async (req, res) => {
  const { teacher_id } = req.query;
  if (!teacher_id) return res.status(400).json({ error: 'teacher_id required' });

  const [srows] = await req.db.execute(
    'SELECT s.strand_id, s.strand_name, la.school_id FROM strands s JOIN learning_areas la ON s.area_id = la.area_id WHERE s.strand_id = ?',
    [req.params.id]
  );
  if (srows.length === 0) return res.status(404).json({ error: 'Strand not found' });
  const school_id = srows[0].school_id;

  const [t] = await req.db.execute('SELECT teacher_id, role, school_id FROM teachers WHERE teacher_id = ?', [teacher_id]);
  if (t.length === 0) return res.status(404).json({ error: 'Teacher not found' });
  if (t[0].role !== 'head' || t[0].school_id !== school_id) return res.status(403).json({ error: 'Only the school head may delete strands for this school' });

  const [[examCount]] = await req.db.execute(
    `SELECT COUNT(*) AS n FROM exam_results er
     JOIN sub_strands ss ON er.sub_strand_id = ss.sub_strand_id WHERE ss.strand_id = ?`, [req.params.id]
  );
  const [[assessCount]] = await req.db.execute(
    `SELECT COUNT(*) AS n FROM assessment_results ar
     JOIN assessments a ON ar.assessment_id = a.assessment_id
     JOIN sub_strands ss ON a.sub_strand_id = ss.sub_strand_id WHERE ss.strand_id = ?`, [req.params.id]
  );
  if (examCount.n + assessCount.n > 0) {
    return res.status(409).json({
      error: 'in_use',
      message: `"${srows[0].strand_name}" cannot be deleted — it has ${examCount.n} exam result(s) and ${assessCount.n} assessment result(s) linked to it. Remove those first.`
    });
  }

  await req.db.execute('DELETE FROM sub_strands WHERE strand_id = ?', [req.params.id]);
  await req.db.execute('DELETE FROM strands WHERE strand_id = ?', [req.params.id]);
  res.json({ deleted: true });
});

// PUT /api/assessments/sub-strands/:id — rename a sub-strand (headteacher only)
router.put('/sub-strands/:id', async (req, res) => {
  const { sub_strand_name, teacher_id } = req.body;
  if (!sub_strand_name || !teacher_id) return res.status(400).json({ error: 'sub_strand_name and teacher_id required' });

  const [srows] = await req.db.execute(
    `SELECT ss.sub_strand_id, la.school_id
     FROM sub_strands ss
     JOIN strands st ON ss.strand_id = st.strand_id
     JOIN learning_areas la ON st.area_id = la.area_id
     WHERE ss.sub_strand_id = ?`,
    [req.params.id]
  );
  if (srows.length === 0) return res.status(404).json({ error: 'Sub-strand not found' });
  const school_id = srows[0].school_id;

  const [t] = await req.db.execute('SELECT teacher_id, role, school_id FROM teachers WHERE teacher_id = ?', [teacher_id]);
  if (t.length === 0) return res.status(404).json({ error: 'Teacher not found' });
  if (t[0].role !== 'head' || t[0].school_id !== school_id) return res.status(403).json({ error: 'Only the school head may update sub-strands for this school' });

  await req.db.execute('UPDATE sub_strands SET sub_strand_name = ? WHERE sub_strand_id = ?', [sub_strand_name, req.params.id]);
  const [saved] = await req.db.execute('SELECT sub_strand_id, strand_id, sub_strand_name FROM sub_strands WHERE sub_strand_id = ?', [req.params.id]);
  res.json(saved[0]);
});

// DELETE /api/assessments/sub-strands/:id — delete a sub-strand (headteacher only, blocks if in use)
router.delete('/sub-strands/:id', async (req, res) => {
  const { teacher_id } = req.query;
  if (!teacher_id) return res.status(400).json({ error: 'teacher_id required' });

  const [srows] = await req.db.execute(
    `SELECT ss.sub_strand_id, ss.sub_strand_name, la.school_id
     FROM sub_strands ss
     JOIN strands st ON ss.strand_id = st.strand_id
     JOIN learning_areas la ON st.area_id = la.area_id
     WHERE ss.sub_strand_id = ?`,
    [req.params.id]
  );
  if (srows.length === 0) return res.status(404).json({ error: 'Sub-strand not found' });
  const school_id = srows[0].school_id;

  const [t] = await req.db.execute('SELECT teacher_id, role, school_id FROM teachers WHERE teacher_id = ?', [teacher_id]);
  if (t.length === 0) return res.status(404).json({ error: 'Teacher not found' });
  if (t[0].role !== 'head' || t[0].school_id !== school_id) return res.status(403).json({ error: 'Only the school head may delete sub-strands for this school' });

  const [[examCount]] = await req.db.execute('SELECT COUNT(*) AS n FROM exam_results WHERE sub_strand_id = ?', [req.params.id]);
  const [[assessCount]] = await req.db.execute(
    `SELECT COUNT(*) AS n FROM assessment_results ar JOIN assessments a ON ar.assessment_id = a.assessment_id WHERE a.sub_strand_id = ?`, [req.params.id]
  );
  const [[planCount]] = await req.db.execute('SELECT COUNT(*) AS n FROM lesson_plans WHERE sub_strand_id = ?', [req.params.id]);
  if (examCount.n + assessCount.n + planCount.n > 0) {
    return res.status(409).json({
      error: 'in_use',
      message: `"${srows[0].sub_strand_name}" cannot be deleted — it has ${examCount.n} exam result(s), ${assessCount.n} assessment result(s) and ${planCount.n} lesson plan(s) linked to it. Remove those first.`
    });
  }

  await req.db.execute('DELETE FROM sub_strands WHERE sub_strand_id = ?', [req.params.id]);
  res.json({ deleted: true });
});

// GET /api/assessments/report/:student_id/cumulative/:year
// Cumulative view: one column per CAT/exam session, one row per learning area.
// The cell holds that session's normalized percentage for the area.
router.get('/report/:student_id/cumulative/:year', async (req, res) => {
  const { student_id } = req.params;
  const reportYear = parseInt(req.params.year) || new Date().getFullYear();

  // Teacher bypass (see /report/:student_id/:term) — teachers may view without a parent phone.
  const auth = (req.headers.authorization || '').trim();
  let isTeacher = false;
  if (auth && auth.startsWith('Bearer ')) {
    try {
      const [srows] = await req.db.execute('SELECT phone, verified, expires_at FROM otp_sessions WHERE session_id = ?', [auth.split(' ')[1]]);
      const sess = srows[0];
      if (sess && sess.verified && sess.expires_at && new Date(sess.expires_at) > new Date()) {
        let trows;
        if (sess.phone) [trows] = await req.db.execute('SELECT teacher_id FROM teachers WHERE phone = ?', [sess.phone]);
        if (!trows || trows.length === 0) {
          const [sr] = await req.db.execute('SELECT email FROM otp_sessions WHERE session_id = ?', [auth.split(' ')[1]]);
          if (sr[0] && sr[0].email) [trows] = await req.db.execute('SELECT teacher_id FROM teachers WHERE email = ?', [sr[0].email]);
        }
        isTeacher = Boolean(trows && trows.length > 0);
      }
    } catch (_) { isTeacher = false; }
  }

  // Parent subscription guard (same as the single-term report)
  const phone = req.query.phone;
  const normPhone = String(phone || '').replace(/[\s-]/g, '').replace(/^\+/, '').replace(/^0([17]\d{8})$/, '254$1');
  if (!isTeacher && !normPhone) {
    return res.status(400).json({ error: 'Parent phone is required to view report cards' });
  }
  const [link] = await req.db.execute(
    `SELECT s.school_id, sc.premium_payment_model, p.is_premium, p.premium_expires_at
     FROM student_parent_map m
     JOIN students s ON m.student_id = s.student_id
     JOIN schools sc ON s.school_id = sc.school_id
     LEFT JOIN parent_profiles p ON p.parent_phone = m.parent_phone
     WHERE m.student_id = ? AND m.parent_phone = ? LIMIT 1`,
    [student_id, normPhone]
  );
  if (!isTeacher && link.length === 0) {
    return res.status(403).json({ error: 'This student is not linked to your phone. Ask the school to link you as a parent.' });
  }
  const schoolPays = link.length === 0 ? false : link[0].premium_payment_model === 'school';
  const subActive = link.length !== 0 && (Boolean(link[0].is_premium) && (!link[0].premium_expires_at || new Date(link[0].premium_expires_at) > new Date()) || await hasActiveParentDemoAccessForPhone(req.db, normPhone, link[0].school_id));
  if (!isTeacher && !schoolPays && !subActive) {
    return res.status(402).json({ error: 'An active subscription is required to download report cards.' });
  }

  const [student] = await req.db.execute(
    `SELECT s.student_id, s.full_name, c.class_name, s.school_id
     FROM students s JOIN classes c ON s.class_id = c.class_id WHERE s.student_id = ?`,
    [student_id]
  );
  if (student.length === 0) return res.status(404).json({ error: 'Student not found' });

  // All exam sessions for the year (their class/program; use the sessions the school ran)
  const [sessions] = await req.db.execute(
    `SELECT es.session_id, es.exam_name, es.exam_type, es.term, es.academic_year, es.status,
            es.open_date, es.close_date
     FROM exam_sessions es
     JOIN classes c ON es.class_id = c.class_id
     JOIN students s ON s.class_id = c.class_id
     WHERE s.student_id = ? AND es.academic_year = ?
     ORDER BY es.open_date ASC, es.session_id ASC`,
    [student_id, reportYear]
  );

  // Per-result rows: recorded levels are the evidence (CBC reports levels,
  // never averages). Percentages below are only a fallback mapping input.
  const [rows] = await req.db.execute(
    `SELECT es.session_id, la.area_id, la.area_name,
            er.performance_level, er.score, er.out_of
     FROM exam_results er
     JOIN exam_sessions es ON er.session_id = es.session_id
     JOIN sub_strands ss ON er.sub_strand_id = ss.sub_strand_id
     JOIN strands st ON ss.strand_id = st.strand_id
     JOIN learning_areas la ON st.area_id = la.area_id
     WHERE er.student_id = ? AND es.academic_year = ?
     ORDER BY la.area_name`,
    [student_id, reportYear]
  );

  const levelOrder = { EE: 4, ME: 3, AE: 2, BE: 1 };
  // Dominant level = highest achieved (matches the class-report route).
  const dominantLevel = (levels) => {
    if (!levels || levels.length === 0) return null;
    return levels.reduce((best, l) => (levelOrder[l] || 0) > (levelOrder[best] || 0) ? l : best);
  };
  const levelOfDefault = pct => pct >= 80 ? 'EE' : pct >= 60 ? 'ME' : pct >= 40 ? 'AE' : 'BE';

  // Shape into per (session, area) cells: { area_id, area_name, levels[], pcts[] }
  const cellMap = new Map();
  for (const r of rows) {
    const k = `${r.session_id}|${r.area_id}`;
    if (!cellMap.has(k)) cellMap.set(k, { area_id: r.area_id, area_name: r.area_name, levels: [], pcts: [] });
    const e = cellMap.get(k);
    if (r.performance_level) e.levels.push(r.performance_level);
    if (r.score != null && Number(r.out_of) > 0) e.pcts.push((Number(r.score) / Number(r.out_of)) * 100);
  }
  // Cell level: recorded levels win; otherwise map each fallback pct then take dominant
  const cellLevel = (e) => dominantLevel(e.levels) || dominantLevel(e.pcts.map(levelOfDefault));
  const areaMap = new Map();
  for (const e of cellMap.values()) {
    if (!areaMap.has(e.area_name)) areaMap.set(e.area_name, { area_id: e.area_id, area_name: e.area_name, sessions: {} });
  }
  const sessionMeta = sessions.map(s => ({
    session_id: s.session_id,
    label: s.exam_name || (s.exam_type + ' ' + s.term),
    exam_type: s.exam_type,
    term: s.term,
    status: s.status,
    open_date: s.open_date,
    close_date: s.close_date
  }));
  const cellLevelByKey = new Map();
  for (const [k, e] of cellMap) cellLevelByKey.set(k, cellLevel(e));
  for (const s of sessions) {
    for (const a of areaMap.values()) {
      a.sessions[s.session_id] = cellLevelByKey.get(`${s.session_id}|${a.area_id}`) || null;
    }
  }
  const areas = Array.from(areaMap.values());

  // Attendance totals per term (derived from date since attendance_logs has no term column;
  // Kenya calendar: Term 1 Jan-Apr, Term 2 May-Aug, Term 3 Sep-Dec)
  // Use school_terms to map attendance dates to correct terms
  const [schoolTerms] = await req.db.execute(
    `SELECT term_name, start_date, end_date FROM school_terms
     WHERE school_id = ? AND academic_year = ? ORDER BY start_date`,
    [student[0].school_id, reportYear]
  );

  let attRows;
  if (schoolTerms.length > 0) {
    // Build per-term attendance using actual school term date ranges
    const termCases = schoolTerms.map(t =>
      `WHEN a.attendance_date BETWEEN '${t.start_date}' AND '${t.end_date}' THEN '${t.term_name}'`
    ).join(' ');
    const [attResult] = await req.db.execute(
      `SELECT CASE ${termCases} ELSE 'Other' END AS term,
              COUNT(*) AS total,
              SUM(CASE WHEN a.status = 'Present' THEN 1 ELSE 0 END) AS present
       FROM attendance_logs a
       WHERE a.student_id = ? AND YEAR(a.attendance_date) = ?
       GROUP BY term`,
      [student_id, reportYear]
    );
    attRows = attResult.filter(r => r.term !== 'Other');
  } else {
    // Fallback: Kenyan standard calendar
    const [attResult] = await req.db.execute(
      `SELECT CASE
                WHEN MONTH(a.attendance_date) IN (1,2,3,4) THEN 'Term 1'
                WHEN MONTH(a.attendance_date) IN (5,6,7,8) THEN 'Term 2'
                ELSE 'Term 3'
              END AS term,
              COUNT(*) AS total,
              SUM(CASE WHEN a.status = 'Present' THEN 1 ELSE 0 END) AS present
       FROM attendance_logs a
       WHERE a.student_id = ? AND YEAR(a.attendance_date) = ?
       GROUP BY term`,
      [student_id, reportYear]
    );
    attRows = attResult;
  }

  if (sessions.length === 0 && areas.length === 0) {
    return res.status(404).json({ error: 'No previous term data found. Cumulative data not available.' });
  }

  // Derive the per-term view from cell levels (no averaging anywhere):
  const areaNames = areas.map(a => a.area_name);
  const sessionsByTerm = new Map();
  for (const s of sessionMeta) {
    if (!sessionsByTerm.has(s.term)) sessionsByTerm.set(s.term, []);
    sessionsByTerm.get(s.term).push(s);
  }
  const terms = Array.from(sessionsByTerm.entries())
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([term, sess]) => {
      const termAreas = areaNames.map(name => ({
        area_name: name,
        level: dominantLevel(sess.map(s => {
          const a = areas.find(x => x.area_name === name);
          return a ? a.sessions[s.session_id] : null;
        }).filter(Boolean)) || null
      }));
      const att = attRows.find(r => r.term === term);
      return {
        term,
        areas: termAreas,
        attendance: att ? { present: Number(att.present) || 0, total: Number(att.total) || 0 } : { present: 0, total: 0 }
      };
    });
  const area_summary = areaNames.map(name => ({
    area_name: name,
    overall_level: dominantLevel(terms.map(t => ((t.areas.find(a => a.area_name === name) || {}).level)).filter(Boolean)) || null
  }));

  res.json({
    student: student[0],
    year: reportYear,
    sessions: sessionMeta,
    areas,
    attendance: attRows,
    // Per-term view for the headteacher cumulative tab (additive — the
    // per-session keys above are kept for existing clients).
    terms: terms.map(t => ({ term: t.term, areas: t.areas, attendance: t.attendance })),
    area_summary
  });
});

module.exports = router;
