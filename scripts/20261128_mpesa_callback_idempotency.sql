-- Persist the Daraja checkout identifier on every pending ledger allocation.
-- Keep one callback receipt per checkout so duplicate callbacks are idempotent.
-- Recover pending records created by the previous implementation, which
-- incorrectly stored Daraja CheckoutRequestID in student_reference.
UPDATE payment_ledger
SET checkout_request_id = student_reference
WHERE checkout_request_id IS NULL
  AND notes = 'STK_PENDING'
  AND LEFT(student_reference, 6) = 'ws_CO_';

-- Also recover older bulk/selected-subscription allocations whose checkout ID
-- was stored only on the corresponding premium_bulk_payments record.
UPDATE payment_ledger pl
JOIN premium_bulk_payments bp
  ON bp.transaction_reference = pl.transaction_reference
SET pl.checkout_request_id = bp.checkout_request_id
WHERE pl.checkout_request_id IS NULL
  AND pl.notes = 'STK_PENDING'
  AND bp.checkout_request_id IS NOT NULL;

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
