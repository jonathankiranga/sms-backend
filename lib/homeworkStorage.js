const fs = require('fs');
const path = require('path');

function storageRoot() {
  return path.resolve(process.env.HOMEWORK_STORAGE_DIR || path.join(process.cwd(), 'storage', 'homework'));
}

async function runHomeworkExpiryCleanup(db) {
  const root = storageRoot();
  const [rows] = await db.execute(
    `SELECT ha.attachment_id, ha.storage_path, ha.file_size
     FROM homework_attachments ha
     JOIN homework_assignments a ON a.assignment_id = ha.assignment_id AND a.school_id = ha.school_id
     WHERE ha.status = 'available'
       AND a.term_expires_at IS NOT NULL
       AND a.term_expires_at < CURDATE()
     ORDER BY ha.attachment_id`
  );

  let expired = 0;
  let failed = 0;
  let freedBytes = 0;
  for (const row of rows) {
    const filePath = path.resolve(root, row.storage_path);
    if (!filePath.startsWith(root + path.sep)) {
      failed++;
      console.error('[HOMEWORK EXPIRY] Refusing unsafe storage path for attachment', row.attachment_id);
      continue;
    }
    try {
      await fs.promises.unlink(filePath);
      freedBytes += Number(row.file_size || 0);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        failed++;
        console.error('[HOMEWORK EXPIRY] File deletion failed for attachment', row.attachment_id, error.message);
        continue;
      }
      // A missing file is already absent from disk; still mark its metadata expired.
    }
    try {
      const [result] = await db.execute(
        `UPDATE homework_attachments
         SET status = 'expired', expired_at = NOW()
         WHERE attachment_id = ? AND status = 'available'`,
        [row.attachment_id]
      );
      if (result.affectedRows) expired++;
    } catch (error) {
      failed++;
      // The file is already gone. The next run will see ENOENT and retry the metadata update.
      console.error('[HOMEWORK EXPIRY] Metadata update failed for attachment', row.attachment_id, error.message);
    }
  }
  if (rows.length || failed) {
    console.log('[HOMEWORK EXPIRY] Files expired:', expired, 'Failures:', failed, 'Checked:', rows.length, 'Disk space reclaimed (MB):', Number((freedBytes / 1048576).toFixed(2)));
  }
  return { checked: rows.length, expired, failed, freed_bytes: freedBytes };
}

function startHomeworkExpiryCleanup(db) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await runHomeworkExpiryCleanup(db); }
    catch (error) {
      // A missing/unapplied migration must not prevent the API from starting.
      console.error('[HOMEWORK EXPIRY] Cleanup run failed:', error.message);
    } finally { running = false; }
  };
  run();
  const timer = setInterval(run, 24 * 60 * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { runHomeworkExpiryCleanup, startHomeworkExpiryCleanup };
