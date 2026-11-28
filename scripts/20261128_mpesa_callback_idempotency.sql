-- Persist the Daraja checkout identifier on every pending ledger allocation.
-- Keep one callback receipt per checkout so duplicate callbacks are idempotent.
ALTER TABLE payment_ledger
  ADD COLUMN checkout_request_id VARCHAR(100) NULL,
  ADD KEY idx_payment_ledger_checkout_status (checkout_request_id, notes(32));

CREATE TABLE IF NOT EXISTS mpesa_stk_callbacks (
  checkout_request_id VARCHAR(100) NOT NULL,
  merchant_request_id VARCHAR(100) NULL,
  result_code VARCHAR(10) NOT NULL,
  result_desc VARCHAR(500) NULL,
  amount DECIMAL(12,2) NULL,
  mpesa_receipt_number VARCHAR(30) NULL,
  payer_phone VARCHAR(20) NULL,
  callback_payload LONGTEXT NULL,
  processing_status ENUM('received','completed','failed','unmatched') NOT NULL DEFAULT 'received',
  processed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (checkout_request_id),
  UNIQUE KEY uq_mpesa_stk_receipt (mpesa_receipt_number),
  KEY idx_mpesa_stk_status (processing_status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
