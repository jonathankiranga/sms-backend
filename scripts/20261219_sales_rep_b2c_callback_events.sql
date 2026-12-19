-- Durable audit trail for every Safaricom B2C result and queue-timeout callback.
-- Timeout events are not treated as payment failures; unresolved withdrawals stay reserved.
CREATE TABLE IF NOT EXISTS sales_rep_b2c_callback_events (
  event_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_type VARCHAR(24) NOT NULL,
  conversation_id VARCHAR(100) NULL,
  originator_conversation_id VARCHAR(100) NULL,
  withdrawal_id BIGINT NULL,
  result_code INT NULL,
  processing_status ENUM('received','processed','duplicate','unmatched','ambiguous','awaiting_result','invalid','error') NOT NULL DEFAULT 'received',
  payload JSON NOT NULL,
  error_message VARCHAR(500) NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  KEY idx_b2c_event_correlation (originator_conversation_id, conversation_id),
  KEY idx_b2c_event_status (processing_status, received_at),
  KEY idx_b2c_event_withdrawal (withdrawal_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
