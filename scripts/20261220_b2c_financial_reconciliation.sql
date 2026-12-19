-- Phase 2 B2C financial-integrity reconciliation.
-- READ ONLY. Run against production after the Phase 2 safeguards migration.
-- No query in this file initiates refunds, changes statuses, or releases locks.

-- 1. Withdrawal-level ledger audit.
-- Expected:
--   processing: exactly one debit, no reversal
--   completed:  exactly one debit, no reversal
--   failed:     exactly one debit and exactly one reversal
SELECT
  w.withdrawal_id,
  w.rep_id,
  w.amount,
  w.status,
  w.mpesa_phone,
  w.mpesa_reference,
  w.requested_at,
  b.originator_conversation_id,
  b.conversation_id,
  COALESCE(t.debit_count, 0) AS debit_count,
  COALESCE(t.reversal_count, 0) AS reversal_count,
  COALESCE(t.debited_amount, 0) AS debited_amount,
  COALESCE(t.reversed_amount, 0) AS reversed_amount,
  e.last_callback_at,
  e.latest_callback_status,
  CASE
    WHEN w.status = 'pending' AND COALESCE(t.debit_count, 0) = 0
      THEN 'INFO: pending approval; no automatic debit expected'
    WHEN COALESCE(t.debit_count, 0) <> 1
      THEN 'ALERT: debit missing or duplicated'
    WHEN w.status = 'failed' AND COALESCE(t.reversal_count, 0) <> 1
      THEN 'ALERT: failed withdrawal reversal missing or duplicated'
    WHEN w.status <> 'failed' AND COALESCE(t.reversal_count, 0) <> 0
      THEN 'ALERT: reversal exists for non-failed withdrawal'
    WHEN ABS(COALESCE(t.debited_amount, 0) - w.amount) > 0.009
      THEN 'ALERT: debit amount mismatch'
    WHEN w.status = 'failed' AND ABS(COALESCE(t.reversed_amount, 0) - w.amount) > 0.009
      THEN 'ALERT: reversal amount mismatch'
    WHEN w.status = 'processing' AND (b.withdrawal_id IS NULL OR b.originator_conversation_id IS NULL)
      THEN 'ALERT: missing Daraja correlation'
    ELSE 'OK'
  END AS reconciliation_status
FROM wallet_withdrawals w
LEFT JOIN sales_rep_b2c_requests b ON b.withdrawal_id = w.withdrawal_id
LEFT JOIN (
  SELECT
    reference_id,
    SUM(CASE WHEN reference_type = 'withdrawal' AND txn_type = 'debit' THEN 1 ELSE 0 END) AS debit_count,
    SUM(CASE WHEN reference_type = 'withdrawal_reversal' AND txn_type = 'credit' THEN 1 ELSE 0 END) AS reversal_count,
    SUM(CASE WHEN reference_type = 'withdrawal' AND txn_type = 'debit' THEN amount ELSE 0 END) AS debited_amount,
    SUM(CASE WHEN reference_type = 'withdrawal_reversal' AND txn_type = 'credit' THEN amount ELSE 0 END) AS reversed_amount
  FROM wallet_transactions
  WHERE reference_type IN ('withdrawal', 'withdrawal_reversal')
  GROUP BY reference_id
) t ON t.reference_id = CAST(w.withdrawal_id AS CHAR)
LEFT JOIN (
  SELECT
    withdrawal_id,
    MAX(received_at) AS last_callback_at,
    SUBSTRING_INDEX(GROUP_CONCAT(processing_status ORDER BY received_at DESC SEPARATOR ','), ',', 1) AS latest_callback_status
  FROM sales_rep_b2c_callback_events
  WHERE withdrawal_id IS NOT NULL
  GROUP BY withdrawal_id
) e ON e.withdrawal_id = w.withdrawal_id
ORDER BY w.requested_at;

-- 2. Wallet balance versus complete transaction-ledger net.
-- Assumes all wallet movements, including any opening adjustments, are ledgered.
SELECT
  rw.rep_id,
  rw.balance AS stored_balance,
  COALESCE(SUM(CASE WHEN wt.txn_type = 'credit' THEN wt.amount
                    WHEN wt.txn_type = 'debit' THEN -wt.amount ELSE 0 END), 0) AS ledger_balance,
  rw.balance - COALESCE(SUM(CASE WHEN wt.txn_type = 'credit' THEN wt.amount
                                 WHEN wt.txn_type = 'debit' THEN -wt.amount ELSE 0 END), 0) AS balance_difference,
  CASE WHEN ABS(rw.balance - COALESCE(SUM(CASE WHEN wt.txn_type = 'credit' THEN wt.amount
                                               WHEN wt.txn_type = 'debit' THEN -wt.amount ELSE 0 END), 0)) > 0.009
       THEN 'ALERT: wallet balance differs from ledger' ELSE 'OK' END AS reconciliation_status
FROM rep_wallets rw
LEFT JOIN wallet_transactions wt ON wt.rep_id = rw.rep_id
GROUP BY rw.rep_id, rw.balance
ORDER BY rw.rep_id;

-- 3. Completed withdrawals versus wallet aggregate.
SELECT
  rw.rep_id,
  rw.total_withdrawn AS stored_total_withdrawn,
  COALESCE(SUM(CASE WHEN w.status = 'completed' THEN w.amount ELSE 0 END), 0) AS completed_withdrawal_total,
  rw.total_withdrawn - COALESCE(SUM(CASE WHEN w.status = 'completed' THEN w.amount ELSE 0 END), 0) AS total_difference,
  CASE WHEN ABS(rw.total_withdrawn - COALESCE(SUM(CASE WHEN w.status = 'completed' THEN w.amount ELSE 0 END), 0)) > 0.009
       THEN 'ALERT: total_withdrawn mismatch' ELSE 'OK' END AS reconciliation_status
FROM rep_wallets rw
LEFT JOIN wallet_withdrawals w ON w.rep_id = rw.rep_id
GROUP BY rw.rep_id, rw.total_withdrawn
ORDER BY rw.rep_id;

-- 4. Orphaned B2C correlation and callback records.
SELECT b.withdrawal_id, b.originator_conversation_id, b.conversation_id
FROM sales_rep_b2c_requests b
LEFT JOIN wallet_withdrawals w ON w.withdrawal_id = b.withdrawal_id
WHERE w.withdrawal_id IS NULL;

SELECT e.event_id, e.event_type, e.conversation_id, e.originator_conversation_id,
       e.processing_status, e.received_at, e.error_message
FROM sales_rep_b2c_callback_events e
WHERE e.processing_status IN ('unmatched', 'ambiguous', 'invalid', 'error', 'awaiting_result')
ORDER BY e.received_at;
