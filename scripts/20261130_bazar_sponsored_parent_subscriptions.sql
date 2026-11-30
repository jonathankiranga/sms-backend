-- Bazar-sponsored parent subscriptions, including parents with no phone.
-- Apply once after taking a database backup. Existing phone-based records remain valid.

ALTER TABLE parent_accounts
  MODIFY COLUMN canonical_parent_phone VARCHAR(20) NULL;

ALTER TABLE payment_ledger
  MODIFY COLUMN parent_phone VARCHAR(20) NULL,
  ADD COLUMN IF NOT EXISTS parent_account_id BIGINT UNSIGNED NULL AFTER parent_phone,
  ADD KEY IF NOT EXISTS idx_payment_ledger_parent_account (parent_account_id);

ALTER TABLE payment_ledger
  ADD CONSTRAINT fk_payment_ledger_parent_account
    FOREIGN KEY (parent_account_id) REFERENCES parent_accounts(parent_account_id);

ALTER TABLE premium_subscriptions
  MODIFY COLUMN parent_phone VARCHAR(20) NULL,
  ADD COLUMN IF NOT EXISTS parent_account_id BIGINT UNSIGNED NULL AFTER parent_phone,
  ADD KEY IF NOT EXISTS idx_premium_subscriptions_parent_account (parent_account_id);

ALTER TABLE premium_subscriptions
  ADD CONSTRAINT fk_premium_subscriptions_parent_account
    FOREIGN KEY (parent_account_id) REFERENCES parent_accounts(parent_account_id);
