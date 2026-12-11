const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const { hasActiveParentDemoAccess } = require('../lib/parentDemoAccess');

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function requireSubscribedParent(req, res, next) {
  try {
    const auth = String(req.headers.authorization || '').trim();
    if (!auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentication required' });
    const sessionId = auth.slice(7).trim();
    const [sessions] = await req.db.execute(
      'SELECT phone, parent_account_id, verified, expires_at FROM otp_sessions WHERE session_id = ? LIMIT 1',
      [sessionId]
    );
    const session = sessions[0];
    if (!session || !session.verified || !session.parent_account_id ||
        !session.expires_at || new Date(session.expires_at) <= new Date()) {
      return res.status(401).json({ error: 'A verified parent session is required' });
    }

    const studentId = String(req.query.student_id || '').trim();
    if (!studentId) return res.status(400).json({ error: 'student_id is required' });

    const [links] = await req.db.execute(
      `SELECT s.student_id, s.school_id, s.full_name, s.class_id
       FROM parent_student_relationships r
       JOIN students s ON s.student_id = r.student_id AND s.school_id = r.school_id
       WHERE r.parent_account_id = ? AND r.student_id = ?
         AND r.status = 'active' AND s.enrollment_status = 'Active'
       LIMIT 1`,
      [session.parent_account_id, studentId]
    );
    if (!links.length) return res.status(404).json({ error: 'Student is not linked to this parent account' });

    const child = links[0];
    const [schools] = await req.db.execute(
      'SELECT premium_payment_model FROM schools WHERE school_id = ? LIMIT 1',
      [child.school_id]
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
        [session.parent_account_id, child.school_id]
      );
      if (!subscriptions.length && !(await hasActiveParentDemoAccess(req.db, session.parent_account_id, child.school_id))) {
        return res.status(403).json({ error: 'An active subscription or administrator-authorized demo access is required to access the Parent Portal' });
      }
    }

    req.parentAccountId = session.parent_account_id;
    req.homeworkChild = child;
    next();
  } catch (error) {
    next(error);
  }
}

// GET /api/parents/homework?student_id=...
// Subscription is the single Parent Portal entitlement; no per-feature rights apply.
router.get('/', requireSubscribedParent, wrap(async (req, res) => {
  await req.db.execute(
    `UPDATE homework_recipients
     SET viewed_at = COALESCE(viewed_at, NOW())
     WHERE student_id = ?
       AND assignment_id IN (
         SELECT assignment_id FROM homework_assignments
         WHERE school_id = ? AND status = 'published'
       )`,
    [req.homeworkChild.student_id, req.homeworkChild.school_id]
  );

  const [rows] = await req.db.execute(
    `SELECT a.assignment_id, a.title, a.instructions, a.issued_at, a.due_at,
            a.published_at, a.status, a.term_expires_at, c.class_name, la.area_name,
            t.full_name AS teacher_name, r.viewed_at
     FROM homework_recipients r
     JOIN homework_assignments a ON a.assignment_id = r.assignment_id
     JOIN students s ON s.student_id = r.student_id AND s.school_id = a.school_id
     JOIN classes c ON c.class_id = a.class_id
     LEFT JOIN learning_areas la ON la.area_id = a.area_id
     JOIN teachers t ON t.teacher_id = a.teacher_id
     WHERE r.student_id = ? AND a.school_id = ?
       AND a.status = 'published'
     ORDER BY a.due_at IS NULL, a.due_at ASC, a.published_at DESC`,
    [req.homeworkChild.student_id, req.homeworkChild.school_id]
  );

  const [attachments] = rows.length ? await req.db.execute(
    `SELECT ha.attachment_id, ha.assignment_id, ha.original_filename, ha.mime_type, ha.file_size,
            CASE WHEN a.term_expires_at IS NOT NULL AND a.term_expires_at < CURDATE() THEN 'expired' ELSE ha.status END AS status
     FROM homework_attachments ha
     JOIN homework_assignments a ON a.assignment_id = ha.assignment_id
     JOIN homework_recipients r ON r.assignment_id = a.assignment_id
     WHERE r.student_id = ? AND a.school_id = ? AND a.status = 'published'
     ORDER BY ha.created_at, ha.attachment_id`,
    [req.homeworkChild.student_id, req.homeworkChild.school_id]
  ) : [[]];
  const [links] = rows.length ? await req.db.execute(
    `SELECT hl.link_id, hl.assignment_id, hl.label, hl.url,
            (a.term_expires_at IS NOT NULL AND a.term_expires_at < CURDATE()) AS expired
     FROM homework_links hl
     JOIN homework_assignments a ON a.assignment_id = hl.assignment_id
     JOIN homework_recipients r ON r.assignment_id = a.assignment_id
     WHERE r.student_id = ? AND a.school_id = ? AND a.status = 'published'
     ORDER BY hl.created_at, hl.link_id`,
    [req.homeworkChild.student_id, req.homeworkChild.school_id]
  ) : [[]];
  const linksByAssignment = new Map();
  for (const item of links) {
    if (!linksByAssignment.has(item.assignment_id)) linksByAssignment.set(item.assignment_id, []);
    linksByAssignment.get(item.assignment_id).push(item);
  }

  const attachmentsByAssignment = new Map();
  for (const item of attachments) {
    if (!attachmentsByAssignment.has(item.assignment_id)) attachmentsByAssignment.set(item.assignment_id, []);
    attachmentsByAssignment.get(item.assignment_id).push(item);
  }

  res.json({
    student: { student_id: req.homeworkChild.student_id, full_name: req.homeworkChild.full_name },
    assignments: rows.map(row => ({ ...row, attachments: attachmentsByAssignment.get(row.assignment_id) || [], links: linksByAssignment.get(row.assignment_id) || [] }))
  });
}));


// Parent attachment download. The same active relationship and school-scoped
// subscription gate used by the Parent Portal applies to every download.
router.get('/:assignmentId/attachments/:attachmentId', requireSubscribedParent, wrap(async (req, res) => {
  const assignmentId = Number(req.params.assignmentId);
  const attachmentId = Number(req.params.attachmentId);
  if (!Number.isInteger(assignmentId) || assignmentId < 1 || !Number.isInteger(attachmentId) || attachmentId < 1) {
    return res.status(400).json({ error: 'Invalid homework attachment' });
  }
  const [rows] = await req.db.execute(
    `SELECT ha.original_filename, ha.storage_path, ha.mime_type
     FROM homework_attachments ha
     JOIN homework_assignments a ON a.assignment_id = ha.assignment_id AND a.school_id = ha.school_id
     JOIN homework_recipients r ON r.assignment_id = a.assignment_id
     WHERE ha.attachment_id = ? AND ha.assignment_id = ?
       AND r.student_id = ? AND a.school_id = ?
       AND a.status = 'published' AND ha.status = 'available'
       AND (a.term_expires_at IS NULL OR a.term_expires_at >= CURDATE())
     LIMIT 1`,
    [attachmentId, assignmentId, req.homeworkChild.student_id, req.homeworkChild.school_id]
  );
  if (!rows.length) return res.status(404).json({ error: 'This attachment is unavailable or has expired' });

  const root = path.resolve(process.env.HOMEWORK_STORAGE_DIR || path.join(process.cwd(), 'storage', 'homework'));
  const filePath = path.resolve(root, rows[0].storage_path);
  if (!filePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid attachment path' });
  try { await fs.promises.access(filePath, fs.constants.R_OK); }
  catch (_) { return res.status(404).json({ error: 'The attachment file is no longer available' }); }
  res.type(rows[0].mime_type);
  res.download(filePath, rows[0].original_filename);
}));

module.exports = router;
