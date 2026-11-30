-- Bazar-sponsored parent subscriptions, including parents with no phone.
-- Apply once after taking a database backup and after the global identity migration.
-- Information-schema guards keep this compatible with MySQL/MariaDB deployments.

SET @db = DATABASE();

ALTER TABLE parent_accounts
  MODIFY COLUMN canonical_parent_phone VARCHAR(20) NULL;

ALTER TABLE payment_ledger
  MODIFY COLUMN parent_phone VARCHAR(20) NULL;

SET @exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_ledger'
    AND COLUMN_NAME = 'parent_account_id'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE payment_ledger ADD COLUMN parent_account_id BIGINT UNSIGNED NULL AFTER parent_phone',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists = (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_ledger'
    AND INDEX_NAME = 'idx_payment_ledger_parent_account'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE payment_ledger ADD KEY idx_payment_ledger_parent_account (parent_account_id)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists = (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = @db AND TABLE_NAME = 'payment_ledger'
    AND CONSTRAINT_NAME = 'fk_payment_ledger_parent_account'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE payment_ledger ADD CONSTRAINT fk_payment_ledger_parent_account FOREIGN KEY (parent_account_id) REFERENCES parent_accounts(parent_account_id)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

ALTER TABLE premium_subscriptions
  MODIFY COLUMN parent_phone VARCHAR(20) NULL;

SET @exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'premium_subscriptions'
    AND COLUMN_NAME = 'parent_account_id'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE premium_subscriptions ADD COLUMN parent_account_id BIGINT UNSIGNED NULL AFTER parent_phone',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists = (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'premium_subscriptions'
    AND INDEX_NAME = 'idx_premium_subscriptions_parent_account'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE premium_subscriptions ADD KEY idx_premium_subscriptions_parent_account (parent_account_id)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists = (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = @db AND TABLE_NAME = 'premium_subscriptions'
    AND CONSTRAINT_NAME = 'fk_premium_subscriptions_parent_account'
);
SET @sql = IF(@exists = 0,
  'ALTER TABLE premium_subscriptions ADD CONSTRAINT fk_premium_subscriptions_parent_account FOREIGN KEY (parent_account_id) REFERENCES parent_accounts(parent_account_id)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
