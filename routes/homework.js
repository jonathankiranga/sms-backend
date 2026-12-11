const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const router = express.Router();
const { requireStaffSession } = require('../lib/staffAuth');

router.use(requireStaffSession);

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const allowedRoles = new Set(['teacher', 'head', 'school_admin']);

function canManage(req, assignment) {
  return req.staff.role === 'head' || req.staff.role === 'school_admin' ||
    assignment.teacher_id === req.staff.teacher_id;
}

async function getAssignment(db, assignmentId, schoolId) {
  const [rows] = await db.execute(
    `SELECT a.*, c.class_name, la.area_name, t.full_name AS teacher_name
     FROM homework_assignments a
     JOIN classes c ON c.class_id = a.class_id AND c.school_id = a.school_id
     LEFT JOIN learning_areas la ON la.area_id = a.area_id AND la.school_id = a.school_id
     JOIN teachers t ON t.teacher_id = a.teacher_id AND t.school_id = a.school_id
     WHERE a.assignment_id = ? AND a.school_id = ? LIMIT 1`,
    [assignmentId, schoolId]
  );
  return rows[0] || null;
}

// GET /api/teachers/homework — assignments in the authenticated teacher's school.
router.get('/homework', wrap(async (req, res) => {
  const { class_id, status } = req.query;
  let sql = `SELECT a.assignment_id, a.title, a.instructions, a.class_id, a.area_id,
                    a.issued_at, a.due_at, a.term_expires_at, a.status, a.created_at, a.updated_at,
                    c.class_name, la.area_name, t.full_name AS teacher_name,
                    COUNT(r.recipient_id) AS recipient_count,
                    SUM(r.viewed_at IS NOT NULL) AS viewed_count
             FROM homework_assignments a
             JOIN classes c ON c.class_id = a.class_id AND c.school_id = a.school_id
             LEFT JOIN learning_areas la ON la.area_id = a.area_id AND la.school_id = a.school_id
             JOIN teachers t ON t.teacher_id = a.teacher_id
             LEFT JOIN homework_recipients r ON r.assignment_id = a.assignment_id
             WHERE a.school_id = ?`;
  const params = [req.staff.school_id];
  if (req.staff.role === 'teacher') {
    sql += ' AND a.teacher_id = ?';
    params.push(req.staff.teacher_id);
  }
  if (class_id) { sql += ' AND a.class_id = ?'; params.push(class_id); }
  if (status && ['draft', 'published', 'withdrawn'].includes(status)) {
    sql += ' AND a.status = ?'; params.push(status);
  }
  sql += ' GROUP BY a.assignment_id ORDER BY a.created_at DESC';
  const [rows] = await req.db.execute(sql, params);
  res.json({ assignments: rows });
}));

// POST /api/teachers/homework — create a draft and resolve its recipients.
router.post('/homework', wrap(async (req, res) => {
  if (!allowedRoles.has(req.staff.role)) {
    return res.status(403).json({ error: 'Your staff role cannot create homework' });
  }
  const title = String(req.body.title || '').trim();
  const instructions = String(req.body.instructions || '').trim();
  const classId = Number(req.body.class_id);
  const areaId = req.body.area_id ? Number(req.body.area_id) : null;
  const recipientMode = req.body.recipient_mode === 'selected' ? 'selected' : 'class';
  const studentIds = Array.isArray(req.body.student_ids)
    ? [...new Set(req.body.student_ids.map(value => String(value).trim()).filter(Boolean))]
    : [];
  const issuedAt = req.body.issued_at || new Date().toISOString().slice(0, 10);
  const dueAt = req.body.due_at ? String(req.body.due_at).replace('T', ' ') : null;
  const termExpiresAt = String(req.body.term_expires_at || '').trim();

  if (!title || !classId || !Number.isInteger(classId)) {
    return res.status(400).json({ error: 'Title and class are required' });
  }
  if (title.length > 180) return res.status(400).json({ error: 'Title must be 180 characters or fewer' });
  if (recipientMode === 'selected' && !studentIds.length) {
    return res.status(400).json({ error: 'Select at least one student' });
  }
  if (dueAt && Number.isNaN(Date.parse(dueAt))) {
    return res.status(400).json({ error: 'Enter a valid due date and time' });
  }
  const expiryDate = new Date(termExpiresAt + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(termExpiresAt) || Number.isNaN(expiryDate.getTime()) || expiryDate.toISOString().slice(0, 10) !== termExpiresAt) {
    return res.status(400).json({ error: 'Select the term expiry date' });
  }

  const [classes] = await req.db.execute(
    'SELECT class_id FROM classes WHERE class_id = ? AND school_id = ? LIMIT 1',
    [classId, req.staff.school_id]
  );
  if (!classes.length) return res.status(403).json({ error: 'The selected class does not belong to your school' });

  if (areaId) {
    const [areas] = await req.db.execute(
      'SELECT area_id FROM learning_areas WHERE area_id = ? AND school_id = ? LIMIT 1',
      [areaId, req.staff.school_id]
    );
    if (!areas.length) return res.status(403).json({ error: 'The selected learning area does not belong to your school' });
  }

  const connection = await req.db.getConnection();
  let assignmentId;
  try {
    await connection.beginTransaction();
    const [insert] = await connection.execute(
      `INSERT INTO homework_assignments
       (school_id, teacher_id, class_id, area_id, title, instructions, issued_at, due_at, term_expires_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
      [req.staff.school_id, req.staff.teacher_id, classId, areaId, title, instructions || null, issuedAt, dueAt, termExpiresAt]
    );
    assignmentId = insert.insertId;

    let recipients;
    if (recipientMode === 'class') {
      [recipients] = await connection.execute(
        `SELECT student_id FROM students
         WHERE school_id = ? AND class_id = ? AND enrollment_status = 'Active'`,
        [req.staff.school_id, classId]
      );
    } else {
      const placeholders = studentIds.map(() => '?').join(',');
      [recipients] = await connection.execute(
        `SELECT student_id FROM students
         WHERE school_id = ? AND class_id = ? AND enrollment_status = 'Active'
           AND student_id IN (${placeholders})`,
        [req.staff.school_id, classId, ...studentIds]
      );
      if (recipients.length !== studentIds.length) {
        throw Object.assign(new Error('One or more selected students are not active in this class and school'), { statusCode: 400 });
      }
    }

    if (!recipients.length) {
      throw Object.assign(new Error('There are no active students in the selected class'), { statusCode: 400 });
    }
    for (const recipient of recipients) {
      await connection.execute(
        'INSERT INTO homework_recipients (assignment_id, student_id) VALUES (?, ?)',
        [assignmentId, recipient.student_id]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    throw error;
  } finally {
    connection.release();
  }

  res.status(201).json({ assignment_id: assignmentId, status: 'draft' });
}));

// GET /api/teachers/homework/options — school-scoped classes, learning areas and active students.
router.get('/homework/options', wrap(async (req, res) => {
  const [classes] = await req.db.execute(
    'SELECT class_id, class_name, stream, level_name, academic_year FROM classes WHERE school_id = ? ORDER BY academic_year DESC, class_name, stream',
    [req.staff.school_id]
  );
  const [areas] = await req.db.execute(
    'SELECT area_id, level_name, area_name FROM learning_areas WHERE school_id = ? ORDER BY level_name, area_name',
    [req.staff.school_id]
  );
  const [students] = await req.db.execute(
    `SELECT student_id, full_name, class_id FROM students
     WHERE school_id = ? AND enrollment_status = 'Active'
     ORDER BY class_id, full_name`,
    [req.staff.school_id]
  );
  res.json({ classes, learning_areas: areas, students });
}));

// GET /api/teachers/homework/:id — assignment and recipient list.
router.get('/homework/:id', wrap(async (req, res) => {
  const assignmentId = Number(req.params.id);
  if (!Number.isInteger(assignmentId) || assignmentId < 1) return res.status(400).json({ error: 'Invalid assignment ID' });
  const assignment = await getAssignment(req.db, assignmentId, req.staff.school_id);
  if (!assignment) return res.status(404).json({ error: 'Homework not found' });
  if (!canManage(req, assignment) && req.staff.role === 'teacher') {
    return res.status(403).json({ error: 'You cannot access another teacher’s assignment' });
  }
  const [recipients] = await req.db.execute(
    `SELECT r.student_id, s.full_name, r.viewed_at
     FROM homework_recipients r JOIN students s ON s.student_id = r.student_id
     WHERE r.assignment_id = ? ORDER BY s.full_name`,
    [assignmentId]
  );
  res.json({ assignment, recipients });
}));

// PUT /api/teachers/homework/:id — edit assignment details while it is a draft or published.
router.put('/homework/:id', wrap(async (req, res) => {
  const assignmentId = Number(req.params.id);
  const assignment = await getAssignment(req.db, assignmentId, req.staff.school_id);
  if (!assignment) return res.status(404).json({ error: 'Homework not found' });
  if (!canManage(req, assignment)) return res.status(403).json({ error: 'You cannot edit another teacher’s assignment' });
  if (assignment.status === 'withdrawn') return res.status(409).json({ error: 'Withdrawn homework cannot be edited' });

  const title = String(req.body.title || '').trim();
  const instructions = String(req.body.instructions || '').trim();
  if (!title) return res.status(400).json({ error: 'Title is required' });
  if (title.length > 180) return res.status(400).json({ error: 'Title must be 180 characters or fewer' });
  const dueAt = req.body.due_at ? String(req.body.due_at).replace('T', ' ') : null;
  if (dueAt && Number.isNaN(Date.parse(dueAt))) return res.status(400).json({ error: 'Enter a valid due date and time' });

  await req.db.execute(
    'UPDATE homework_assignments SET title = ?, instructions = ?, due_at = ?, updated_at = NOW() WHERE assignment_id = ? AND school_id = ?',
    [title, instructions || null, dueAt, assignmentId, req.staff.school_id]
  );
  res.json({ updated: true });
}));

router.post('/homework/:id/publish', wrap(async (req, res) => {
  const assignment = await getAssignment(req.db, Number(req.params.id), req.staff.school_id);
  if (!assignment) return res.status(404).json({ error: 'Homework not found' });
  if (!canManage(req, assignment)) return res.status(403).json({ error: 'You cannot publish another teacher’s assignment' });
  if (assignment.status !== 'draft') return res.status(409).json({ error: 'Only draft homework can be published' });
  const [recipients] = await req.db.execute('SELECT COUNT(*) AS total FROM homework_recipients WHERE assignment_id = ?', [assignment.assignment_id]);
  if (!Number(recipients[0]?.total)) return res.status(409).json({ error: 'Homework has no recipients' });
  await req.db.execute(
    "UPDATE homework_assignments SET status = 'published', published_at = NOW(), updated_at = NOW() WHERE assignment_id = ? AND school_id = ?",
    [assignment.assignment_id, req.staff.school_id]
  );
  res.json({ published: true });
}));

router.post('/homework/:id/withdraw', wrap(async (req, res) => {
  const assignment = await getAssignment(req.db, Number(req.params.id), req.staff.school_id);
  if (!assignment) return res.status(404).json({ error: 'Homework not found' });
  if (!canManage(req, assignment)) return res.status(403).json({ error: 'You cannot withdraw another teacher’s assignment' });
  if (assignment.status === 'withdrawn') return res.json({ withdrawn: true });
  await req.db.execute(
    "UPDATE homework_assignments SET status = 'withdrawn', withdrawn_at = NOW(), updated_at = NOW() WHERE assignment_id = ? AND school_id = ?",
    [assignment.assignment_id, req.staff.school_id]
  );
  res.json({ withdrawn: true });
}));


// Upload one homework attachment as an application/octet-stream request body.
// The frontend sends the File directly; the server stores it outside the public web root.
const HOMEWORK_MAX_FILE_BYTES = 25 * 1024 * 1024;
const HOMEWORK_TYPES = {
  '.pdf': ['application/pdf'],
  '.doc': ['application/msword', 'application/octet-stream'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream'],
  '.jpg': ['image/jpeg'], '.jpeg': ['image/jpeg'], '.png': ['image/png'],
  '.gif': ['image/gif'], '.webp': ['image/webp'],
  '.mp3': ['audio/mpeg', 'audio/mp3'], '.wav': ['audio/wav', 'audio/x-wav'],
  '.m4a': ['audio/mp4', 'audio/x-m4a'], '.ogg': ['audio/ogg'],
  '.mp4': ['video/mp4'], '.webm': ['video/webm'], '.mov': ['video/quicktime']
};
function hasExpectedFileSignature(extension, buffer) {
  const starts = bytes => buffer.length >= bytes.length && bytes.every((value, index) => buffer[index] === value);
  switch (extension) {
    case '.pdf': return buffer.slice(0, 5).toString('ascii') === '%PDF-';
    case '.jpg':
    case '.jpeg': return starts([0xff, 0xd8, 0xff]);
    case '.png': return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case '.gif': return ['GIF87a', 'GIF89a'].includes(buffer.slice(0, 6).toString('ascii'));
    case '.webp': return buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP';
    case '.doc': return starts([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    case '.docx': return starts([0x50, 0x4b, 0x03, 0x04]);
    case '.mp3': return buffer.slice(0, 3).toString('ascii') === 'ID3' || (buffer.length > 1 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
    case '.wav': return buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WAVE';
    case '.m4a':
    case '.mp4':
    case '.mov': return buffer.length >= 8 && buffer.slice(4, 8).toString('ascii') === 'ftyp';
    case '.ogg': return buffer.slice(0, 4).toString('ascii') === 'OggS';
    case '.webm': return starts([0x1a, 0x45, 0xdf, 0xa3]);
    default: return false;
  }
}
function homeworkStorageRoot() {
  return path.resolve(process.env.HOMEWORK_STORAGE_DIR || path.join(process.cwd(), 'storage', 'homework'));
}
function safeOriginalFilename(value) {
  const name = path.basename(String(value || 'attachment').replace(/\\/g, '/')).replace(/[\\r\\n\\0]/g, '').trim();
  return name.slice(0, 255) || 'attachment';
}
router.post('/homework/:id/attachments', (req, res, next) => {
  const raw = express.raw({ type: 'application/octet-stream', limit: HOMEWORK_MAX_FILE_BYTES });
  raw(req, res, error => error ? next(error) : next());
}, wrap(async (req, res) => {
  const assignmentId = Number(req.params.id);
  if (!Number.isInteger(assignmentId) || assignmentId < 1) return res.status(400).json({ error: 'Invalid assignment ID' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Select a file to upload' });
  if (req.body.length > HOMEWORK_MAX_FILE_BYTES) return res.status(413).json({ error: 'Each attachment must be 25 MB or smaller' });
  const assignment = await getAssignment(req.db, assignmentId, req.staff.school_id);
  if (!assignment) return res.status(404).json({ error: 'Homework not found' });
  if (!canManage(req, assignment)) return res.status(403).json({ error: 'You cannot attach files to another teacher’s assignment' });
  if (assignment.status !== 'draft') return res.status(409).json({ error: 'Attachments can only be added while homework is a draft' });

  const originalFilename = safeOriginalFilename(decodeURIComponent(String(req.headers['x-file-name'] || 'attachment')));
  const extension = path.extname(originalFilename).toLowerCase();
  const mimeType = String(req.headers['x-file-type'] || '').toLowerCase();
  if (!HOMEWORK_TYPES[extension] || !HOMEWORK_TYPES[extension].includes(mimeType) || !hasExpectedFileSignature(extension, req.body)) {
    return res.status(415).json({ error: 'Unsupported or invalid file content. Use valid PDF, Word, image, audio or video files.' });
  }

  const storedFilename = crypto.randomBytes(24).toString('hex') + extension;
  const relativePath = path.join(String(req.staff.school_id), String(assignmentId), storedFilename);
  const root = homeworkStorageRoot();
  const absolutePath = path.resolve(root, relativePath);
  if (!absolutePath.startsWith(root + path.sep)) return res.status(400).json({ error: 'Invalid storage path' });
  await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.promises.writeFile(absolutePath, req.body, { flag: 'wx', mode: 0o600 });
  try {
    const [insert] = await req.db.execute(
      `INSERT INTO homework_attachments
       (assignment_id, school_id, original_filename, stored_filename, storage_path, mime_type, file_size, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [assignmentId, req.staff.school_id, originalFilename, storedFilename, relativePath.split(path.sep).join('/'), mimeType, req.body.length, req.staff.teacher_id]
    );
    res.status(201).json({ attachment_id: insert.insertId, original_filename: originalFilename, file_size: req.body.length });
  } catch (error) {
    await fs.promises.unlink(absolutePath).catch(() => {});
    throw error;
  }
}));

router.post('/homework/:id/links', wrap(async (req, res) => {
  const assignmentId = Number(req.params.id);
  if (!Number.isInteger(assignmentId) || assignmentId < 1) return res.status(400).json({ error: 'Invalid assignment ID' });
  const assignment = await getAssignment(req.db, assignmentId, req.staff.school_id);
  if (!assignment) return res.status(404).json({ error: 'Homework not found' });
  if (!canManage(req, assignment)) return res.status(403).json({ error: 'You cannot add resources to another teacher’s assignment' });
  if (assignment.status !== 'draft') return res.status(409).json({ error: 'Resources can only be added while homework is a draft' });
  const rawUrl = String(req.body.url || '').trim();
  if (!rawUrl || rawUrl.length > 2048) return res.status(400).json({ error: 'Enter a valid learning resource URL' });
  let parsed;
  try { parsed = new URL(rawUrl); } catch (_) { return res.status(400).json({ error: 'Enter a valid learning resource URL' }); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    return res.status(400).json({ error: 'Only HTTP and HTTPS learning resource links are allowed' });
  }
  const label = String(req.body.label || parsed.hostname).trim().slice(0, 180) || parsed.hostname;
  const [insert] = await req.db.execute(
    'INSERT INTO homework_links (assignment_id, school_id, label, url, created_by) VALUES (?, ?, ?, ?, ?)',
    [assignmentId, req.staff.school_id, label, parsed.toString(), req.staff.teacher_id]
  );
  res.status(201).json({ link_id: insert.insertId, label, url: parsed.toString() });
}));

module.exports = router;
