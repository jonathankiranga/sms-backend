-- Idempotency keys prevent repeated sales-representative withdrawal submissions
-- from creating a second withdrawal or debiting the wallet more than once.
CREATE TABLE IF NOT EXISTS sales_rep_withdrawal_idempotency (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  rep_id VARCHAR(20) NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  withdrawal_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rep_withdrawal_idempotency (rep_id, idempotency_key),
  KEY idx_withdrawal_idempotency_withdrawal (withdrawal_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
