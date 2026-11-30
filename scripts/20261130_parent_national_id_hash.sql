-- Add protected National ID matching to consolidated parent accounts.
-- Apply after the global parent identity migration and before deploying the CSV import update.
-- National IDs are stored only as keyed HMAC-SHA256 digests, never as plaintext.

SET @db = DATABASE();

SET @exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'parent_accounts'
    AND COLUMN_NAME = 'national_id_hash'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE parent_accounts ADD COLUMN national_id_hash CHAR(64) NULL AFTER identity_key',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists = (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'parent_accounts'
    AND INDEX_NAME = 'uq_parent_accounts_national_id_hash'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE parent_accounts ADD UNIQUE KEY uq_parent_accounts_national_id_hash (national_id_hash)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
