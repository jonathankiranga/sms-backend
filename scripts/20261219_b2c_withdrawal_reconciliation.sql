-- Operational reconciliation report for withdrawals still awaiting a final B2C result.
-- A queue timeout is ambiguous: do not refund or mark a withdrawal failed from this report alone.
SELECT
  w.withdrawal_id,
  w.rep_id,
  w.amount,
  w.status,
  w.mpesa_phone,
  w.mpesa_reference,
  w.requested_at,
  TIMESTAMPDIFF(MINUTE, w.requested_at, NOW()) AS minutes_open,
  b.originator_conversation_id,
  b.conversation_id,
  MAX(e.received_at) AS last_callback_at,
  SUBSTRING_INDEX(
    GROUP_CONCAT(e.event_type ORDER BY e.received_at DESC SEPARATOR ','),
    ',', 1
  ) AS latest_callback_type,
  SUBSTRING_INDEX(
    GROUP_CONCAT(e.processing_status ORDER BY e.received_at DESC SEPARATOR ','),
    ',', 1
  ) AS latest_callback_status,
  SUBSTRING_INDEX(
    GROUP_CONCAT(e.error_message ORDER BY e.received_at DESC SEPARATOR '\n'),
    '\n', 1
  ) AS latest_callback_note
FROM wallet_withdrawals w
LEFT JOIN sales_rep_b2c_requests b
  ON b.withdrawal_id = w.withdrawal_id
LEFT JOIN sales_rep_b2c_callback_events e
  ON e.withdrawal_id = w.withdrawal_id
WHERE w.status = 'processing'
GROUP BY
  w.withdrawal_id, w.rep_id, w.amount, w.status, w.mpesa_phone,
  w.mpesa_reference, w.requested_at,
  b.originator_conversation_id, b.conversation_id
ORDER BY w.requested_at ASC;
