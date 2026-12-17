-- Sales representative B2C withdrawal coordination.
-- Existing wallet_withdrawals remains the authoritative outgoing payment ledger.
CREATE TABLE IF NOT EXISTS sales_rep_withdrawal_lock (
  lock_id TINYINT NOT NULL PRIMARY KEY,
  withdrawal_id BIGINT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO sales_rep_withdrawal_lock (lock_id, withdrawal_id) VALUES (1, NULL);

CREATE TABLE IF NOT EXISTS sales_rep_b2c_requests (
  withdrawal_id BIGINT NOT NULL PRIMARY KEY,
  originator_conversation_id VARCHAR(100) NULL,
  conversation_id VARCHAR(100) NULL,
  mpesa_receipt VARCHAR(50) NULL,
  callback_payload JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_b2c_originator (originator_conversation_id),
  UNIQUE KEY uq_b2c_conversation (conversation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sales_rep_withdrawal_settings (
  settings_id TINYINT NOT NULL PRIMARY KEY,
  min_direct_amount DECIMAL(10,2) NOT NULL DEFAULT 100.00,
  max_direct_amount DECIMAL(10,2) NOT NULL DEFAULT 150000.00,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO sales_rep_withdrawal_settings
  (settings_id, min_direct_amount, max_direct_amount) VALUES (1, 100.00, 150000.00);
