-- Phase 2: B2C wallet integrity safeguards.
-- BACK UP the database first. This migration intentionally stops if the legacy
-- BIGINT idempotency table contains rows: BIGINT cannot preserve alphanumeric
-- sales_reps.rep_id values (for example REP000001). Reconcile any existing
-- rows manually before changing the column type.

DELIMITER //
DROP PROCEDURE IF EXISTS assert_b2c_idempotency_table_empty//
CREATE PROCEDURE assert_b2c_idempotency_table_empty()
BEGIN
  DECLARE row_count BIGINT DEFAULT 0;
  SELECT COUNT(*) INTO row_count FROM sales_rep_withdrawal_idempotency;
  IF row_count > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'B2C idempotency table is not empty; manually reconcile legacy BIGINT rep_id values before migration';
  END IF;
END//
DELIMITER ;

CALL assert_b2c_idempotency_table_empty();
DROP PROCEDURE assert_b2c_idempotency_table_empty;

ALTER TABLE sales_rep_withdrawal_idempotency
  MODIFY COLUMN rep_id VARCHAR(20) NOT NULL;

-- Preflight: this query must return no rows before creating the unique index.
SELECT reference_type, reference_id, txn_type, COUNT(*) AS duplicate_count
FROM wallet_transactions
WHERE reference_type IN ('withdrawal', 'withdrawal_reversal')
  AND reference_id IS NOT NULL
GROUP BY reference_type, reference_id, txn_type
HAVING COUNT(*) > 1;

-- Enforce one debit per withdrawal and one reversal per withdrawal.
-- If the preflight query returns rows, resolve them against wallet_withdrawals
-- and the actual ledger before running this statement.
ALTER TABLE wallet_transactions
  ADD COLUMN withdrawal_ledger_key VARCHAR(180)
    GENERATED ALWAYS AS (
      CASE
        WHEN reference_type IN ('withdrawal', 'withdrawal_reversal')
          THEN CONCAT(reference_type, ':', txn_type, ':', reference_id)
        ELSE NULL
      END
    ) STORED,
  ADD UNIQUE KEY uq_wallet_withdrawal_ledger (withdrawal_ledger_key);
