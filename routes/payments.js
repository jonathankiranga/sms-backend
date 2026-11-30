const express = require('express');
const crypto = require('crypto');
const { authenticate } = require('../lib/auth');
const router = express.Router();

async function getSchoolByCallbackKey(db, callbackKey) {
  const [rows] = await db.execute(
    'SELECT mpesa_consumer_key, mpesa_consumer_secret, mpesa_passkey, mpesa_paybill, mpesa_environment, mpesa_callback_key, school_id FROM schools WHERE mpesa_callback_key = ? LIMIT 1',
    [callbackKey]
  );
  return rows[0];
}

async function ensureSchoolCallbackKey(db, school_id) {
  const [rows] = await db.execute('SELECT mpesa_callback_key FROM schools WHERE school_id = ? LIMIT 1', [school_id]);
  if (rows.length === 0) return null;
  let key = rows[0].mpesa_callback_key;
  if (!key) {
    for (let attempt = 0; attempt < 5; attempt++) {
      key = crypto.randomBytes(16).toString('hex');
      try {
        await db.execute('UPDATE schools SET mpesa_callback_key = ? WHERE school_id = ?', [key, school_id]);
        break;
      } catch (err) {
        if (err && err.code === 'ER_DUP_ENTRY') {
          key = null;
          continue;
        }
        throw err;
      }
    }
  }
  return key;
}

async function handleC2BConfirmation(req, res, schoolId) {
  const { TransID, TransAmount, MSISDN, BillRefNumber } = req.body;
  if (!TransID || !MSISDN || !BillRefNumber) {
    return res.status(400).json({ ResultCode: 1, ResultDesc: 'Missing required fields' });
  }

  const connection = await req.db.getConnection();
  try {
    await connection.beginTransaction();

    // Daraja can retry C2B confirmations. A transaction reference already
    // recorded in the ledger must not extend access or allocate the receipt twice.
    const [duplicateReceipt] = await connection.execute(
      'SELECT txn_id FROM payment_ledger WHERE transaction_reference = ? LIMIT 1 FOR UPDATE',
      [String(TransID)]
    );
    if (duplicateReceipt.length) {
      await connection.commit();
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Duplicate confirmation acknowledged' });
    }

    // Per-school C2B callbacks are school-fee receipts. BillRefNumber is the
    // learner's student_id; allocate the receipt to that learner and term.
    if (schoolId) {
      const [students] = await connection.execute(
        'SELECT student_id, school_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1',
        [BillRefNumber, schoolId]
      );
      if (students.length === 0) {
        await connection.rollback();
        return res.status(200).json({ ResultCode: 1, ResultDesc: 'Unknown learner account reference' });
      }

      const parentPhone = String(MSISDN).replace(/\D/g, '').replace(/^0([17])/, '254$1');
      const amount = Number(TransAmount);
      if (!/^254[17]\d{8}$/.test(parentPhone) || !Number.isFinite(amount) || amount <= 0) {
        await connection.rollback();
        return res.status(200).json({ ResultCode: 1, ResultDesc: 'Invalid payer phone or payment amount' });
      }

      await connection.execute(
        'INSERT IGNORE INTO parent_profiles (parent_phone, is_premium) VALUES (?, FALSE)',
        [parentPhone]
      );
      await connection.execute(
        'INSERT IGNORE INTO student_parent_map (student_id, parent_phone) VALUES (?, ?)',
        [BillRefNumber, parentPhone]
      );

      // Use the active term, or the next scheduled term for advance payments.
      const [termRows] = await connection.execute(
        `SELECT term_name, academic_year FROM school_terms
         WHERE school_id = ? AND end_date >= CURDATE()
         ORDER BY start_date ASC LIMIT 1`,
        [schoolId]
      );
      const termName = termRows[0]?.term_name || null;
      const academicYear = termRows[0]?.academic_year || null;
      const note = termName
        ? 'C2B school fee payment'
        : 'C2B school fee payment - term allocation required';

      await connection.execute(
        `INSERT IGNORE INTO payment_ledger
         (transaction_reference, amount, parent_phone, student_reference, payment_method, school_id, term, academic_year, notes, logged_at)
         VALUES (?, ?, ?, ?, 'M-Pesa', ?, ?, ?, ?, NOW())`,
        [TransID, amount, parentPhone, BillRefNumber, schoolId, termName, academicYear, note]
      );

      await connection.commit();
      console.log(`[SCHOOL FEE][${schoolId}] ${parentPhone} paid KSh ${amount} for learner ${BillRefNumber} — ${TransID}`);
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'School fee payment recorded successfully' });
    }

    const [existing] = await connection.execute(
      'SELECT parent_phone FROM parent_profiles WHERE parent_phone = ?',
      [MSISDN]
    );

    if (existing.length === 0) {
      await connection.execute(
        'INSERT INTO parent_profiles (parent_phone, is_premium) VALUES (?, FALSE)',
        [MSISDN]
      );
      await connection.execute(
        'INSERT IGNORE INTO student_parent_map (student_id, parent_phone) VALUES (?, ?)',
        [BillRefNumber, MSISDN]
      );
    }

    let c2bExpires = new Date(Date.now() + 90 * 86400000);
    const [c2bStudent] = await connection.execute('SELECT school_id FROM students WHERE student_id = ?', [BillRefNumber]);
    if (c2bStudent.length > 0) {
      const [c2bTerm] = await connection.execute(
        'SELECT MIN(start_date) AS next_start FROM school_terms WHERE school_id = ? AND start_date > CURDATE()',
        [c2bStudent[0].school_id]
      );
      if (c2bTerm.length > 0 && c2bTerm[0].next_start) c2bExpires = new Date(c2bTerm[0].next_start);
    }

    await connection.execute(
      'UPDATE parent_profiles SET is_premium = TRUE, premium_expires_at = ? WHERE parent_phone = ?',
      [c2bExpires, MSISDN]
    );

    await connection.execute(
      'INSERT INTO payment_ledger (transaction_reference, amount, parent_phone, student_reference, payment_method, logged_at) VALUES (?, ?, ?, ?, ?, NOW())',
      [TransID, parseFloat(TransAmount || 0), MSISDN, BillRefNumber, 'M-Pesa']
    );

    await connection.commit();
    console.log(`[PAYMENT] ${MSISDN} paid ${TransAmount} — premium active 90 days`);
    return res.status(200).json({ ResultCode: 0, ResultDesc: 'Confirmation received successfully' });
  } catch (err) {
    await connection.rollback();
    console.error('[MPESA ERROR]', err.message);
    return res.status(500).json({ ResultCode: 1, ResultDesc: 'Internal Server Error' });
  } finally {
    connection.release();
  }
}

async function handleStkCallback(req, res, school_id) {
  const { extractStkCallback, classifyStkResult, shouldProcessCallback, validateSuccessfulCallback } = require('../lib/mpesa-callback');
  let callback;
  try {
    callback = extractStkCallback(req.body);
    validateSuccessfulCallback(callback);
  } catch (err) {
    console.error('[STK CALLBACK INVALID]', err.message);
    return res.status(200).json({ ResultCode: 1, ResultDesc: err.message });
  }

  const connection = await req.db.getConnection();
  try {
    await connection.beginTransaction();

    // One durable callback record per CheckoutRequestID serializes concurrent
    // Safaricom retries and prevents a receipt being applied more than once.
    await connection.execute(
      `INSERT IGNORE INTO mpesa_stk_callbacks
       (checkout_request_id, merchant_request_id, result_code, result_desc, amount,
        mpesa_receipt_number, payer_phone, callback_payload, processing_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received')`,
      [callback.checkoutRequestId, callback.merchantRequestId, String(callback.resultCode),
        callback.resultDesc.slice(0, 500), callback.amount, callback.receipt, callback.phone,
        JSON.stringify(req.body)]
    );

    const [events] = await connection.execute(
      'SELECT * FROM mpesa_stk_callbacks WHERE checkout_request_id = ? LIMIT 1 FOR UPDATE',
      [callback.checkoutRequestId]
    );
    if (!events.length) throw new Error('Unable to persist M-Pesa callback event');
    const event = events[0];

    if (!shouldProcessCallback(event.processing_status)) {
      await connection.commit();
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Duplicate callback acknowledged' });
    }

    // An M-Pesa receipt must never be applied to two different checkout requests.
    if (callback.receipt) {
      const [receiptOwner] = await connection.execute(
        'SELECT checkout_request_id FROM mpesa_stk_callbacks WHERE mpesa_receipt_number = ? AND checkout_request_id <> ? LIMIT 1',
        [callback.receipt, callback.checkoutRequestId]
      );
      if (receiptOwner.length) throw new Error('M-Pesa receipt is already associated with another checkout request');
    }

    const outcome = classifyStkResult(callback.resultCode);
    if (outcome !== 'success') {
      const status = outcome === 'cancelled' ? 'STK_CANCELLED' : outcome === 'timeout' ? 'STK_TIMEOUT' : 'STK_FAILED';
      await connection.execute(
        "UPDATE payment_ledger SET notes = ? WHERE checkout_request_id = ? AND notes = 'STK_PENDING'",
        [status, callback.checkoutRequestId]
      );
      await connection.execute(
        "UPDATE premium_bulk_payments SET payment_status = 'failed' WHERE checkout_request_id = ? AND payment_status = 'pending'",
        [callback.checkoutRequestId]
      );
      await connection.execute(
        "UPDATE mpesa_stk_callbacks SET processing_status = 'failed', processed_at = NOW() WHERE checkout_request_id = ?",
        [callback.checkoutRequestId]
      );
      await connection.commit();
      console.log(`[STK][${school_id || 'PLATFORM'}] ${status}: ${callback.checkoutRequestId} — ${callback.resultDesc}`);
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Failed payment callback recorded' });
    }

    const [pendingRows] = await connection.execute(
      "SELECT txn_id, parent_phone, parent_account_id, amount, school_id, term, academic_year FROM payment_ledger WHERE checkout_request_id = ? AND notes = 'STK_PENDING' ORDER BY txn_id FOR UPDATE",
      [callback.checkoutRequestId]
    );
    const [bulkRows] = await connection.execute(
      "SELECT payment_id, school_id, term, year, amount, transaction_reference FROM premium_bulk_payments WHERE checkout_request_id = ? AND payment_status = 'pending' LIMIT 1 FOR UPDATE",
      [callback.checkoutRequestId]
    );

    const selectedBulkWaitingForLedger = !pendingRows.length && bulkRows.length &&
      String(bulkRows[0].transaction_reference || '').startsWith('BAZPAY-');
    if (selectedBulkWaitingForLedger) {
      await connection.execute(
        "UPDATE mpesa_stk_callbacks SET processing_status = 'unmatched' WHERE checkout_request_id = ?",
        [callback.checkoutRequestId]
      );
      await connection.commit();
      console.error('[STK][UNMATCHED] Selected-parent allocations not yet correlated for', callback.checkoutRequestId);
      return res.status(500).json({ ResultCode: 1, ResultDesc: 'Selected payment allocations are still being saved; retry callback' });
    }

    if (pendingRows.length) {
      const expectedAmount = pendingRows.reduce((sum, row) => sum + Number(row.amount), 0);
      if (Math.abs(expectedAmount - callback.amount) > 0.01) {
        throw new Error(`Callback amount mismatch for ${callback.checkoutRequestId}: expected ${expectedAmount}, received ${callback.amount}`);
      }

      const { applyParentPayment, applySponsoredParentAccountPayment } = require('../lib/subscriptions');
      for (const row of pendingRows) {
        const ledgerSchoolId = row.school_id ? String(row.school_id) : null;
        if (ledgerSchoolId && school_id && ledgerSchoolId !== String(school_id)) {
          throw new Error('M-Pesa callback school does not match the pending payment school');
        }
        if (row.parent_account_id) {
          await applySponsoredParentAccountPayment(
            connection, row.parent_account_id, row.parent_phone,
            Number(row.amount), ledgerSchoolId || school_id || null,
            row.term, row.academic_year
          );
        } else {
          await applyParentPayment(connection, row.parent_phone, Number(row.amount), ledgerSchoolId || school_id || null);
        }
      }

      await connection.execute(
        "UPDATE payment_ledger SET notes = 'STK_COMPLETED', payment_method = 'M-Pesa', mpesa_receipt_number = ? WHERE checkout_request_id = ? AND notes = 'STK_PENDING'",
        [callback.receipt, callback.checkoutRequestId]
      );
    }

    if (bulkRows.length) {
      const bulk = bulkRows[0];
      if (Math.abs(Number(bulk.amount) - callback.amount) > 0.01) {
        throw new Error(`Bulk payment amount mismatch for ${callback.checkoutRequestId}`);
      }
      if (school_id && String(bulk.school_id) !== String(school_id)) {
        throw new Error('M-Pesa callback school does not match the bulk payment school');
      }

      await connection.execute(
        "UPDATE premium_bulk_payments SET payment_status = 'completed', paid_at = NOW(), transaction_reference = ? WHERE payment_id = ? AND payment_status = 'pending'",
        [callback.receipt, bulk.payment_id]
      );

      // Bulk school-paid subscriptions have no individual pending ledger rows.
      // Activate them only after the exact bulk amount has been confirmed.
      if (!pendingRows.length) {
        const [parents] = await connection.execute(
          `SELECT DISTINCT spm.parent_phone
           FROM student_parent_map spm
           JOIN students s ON s.student_id = spm.student_id
           WHERE s.school_id = ? AND s.enrollment_status = 'Active'`,
          [bulk.school_id]
        );
        const { getNextTermStart } = require('../lib/config');
        const expiresAt = await getNextTermStart(connection, bulk.school_id);
        for (const parent of parents) {
          await connection.execute(
            'INSERT IGNORE INTO parent_profiles (parent_phone, is_premium) VALUES (?, FALSE)',
            [parent.parent_phone]
          );
          await connection.execute(
            `INSERT INTO premium_subscriptions
             (school_id, parent_phone, term, year, payment_model, payment_status, amount, activated_at, expires_at)
             VALUES (?, ?, ?, ?, 'school', 'paid', 0, NOW(), ?)
             ON DUPLICATE KEY UPDATE payment_status = 'paid', activated_at = NOW(), expires_at = VALUES(expires_at)`,
            [bulk.school_id, parent.parent_phone, bulk.term, bulk.year, expiresAt]
          );
          await connection.execute(
            'UPDATE parent_profiles SET is_premium = TRUE, premium_expires_at = ? WHERE parent_phone = ?',
            [expiresAt, parent.parent_phone]
          );
        }
      }
    }

    if (!pendingRows.length && !bulkRows.length) {
      // Selected-parent bulk payments must wait for their individual ledger
      // allocations. Never mistake a BAZPAY record for an all-school BLK payment.
      // Keep unmatched callbacks retryable when callback delivery races the
      // application write that stores the CheckoutRequestID.
      await connection.execute(
        "UPDATE mpesa_stk_callbacks SET processing_status = 'unmatched' WHERE checkout_request_id = ?",
        [callback.checkoutRequestId]
      );
      await connection.commit();
      console.error('[STK][UNMATCHED] No pending payment found for', callback.checkoutRequestId, '- returning retryable response');
      return res.status(500).json({ ResultCode: 1, ResultDesc: 'Payment reference not yet available; retry callback' });
    }

    await connection.execute(
      "UPDATE mpesa_stk_callbacks SET processing_status = 'completed', processed_at = NOW() WHERE checkout_request_id = ?",
      [callback.checkoutRequestId]
    );
    await connection.commit();
    console.log(`[STK][${school_id || 'PLATFORM'}] Payment applied: ${callback.receipt} KSh ${callback.amount}`);
    return res.status(200).json({ ResultCode: 0, ResultDesc: 'Payment confirmed and applied' });
  } catch (err) {
    await connection.rollback();
    console.error(`[STK CALLBACK ERROR][${school_id || 'PLATFORM'}]`, err.message);
    // Preserve the callback for reconciliation and allow Daraja to retry.
    // Never overwrite a callback that has already been committed as completed.
    await req.db.execute(
      `INSERT IGNORE INTO mpesa_stk_callbacks
       (checkout_request_id, merchant_request_id, result_code, result_desc, amount,
        mpesa_receipt_number, payer_phone, callback_payload, processing_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unmatched')`,
      [callback.checkoutRequestId, callback.merchantRequestId, String(callback.resultCode),
        (callback.resultDesc + ' | ' + err.message).slice(0, 500), callback.amount,
        callback.receipt, callback.phone, JSON.stringify(req.body)]
    ).catch(persistErr => console.error('[STK CALLBACK AUDIT]', persistErr.message));
    await req.db.execute(
      "UPDATE mpesa_stk_callbacks SET processing_status = 'unmatched', result_desc = ? WHERE checkout_request_id = ? AND processing_status <> 'completed'",
      [(callback.resultDesc + ' | ' + err.message).slice(0, 500), callback.checkoutRequestId]
    ).catch(persistErr => console.error('[STK CALLBACK AUDIT]', persistErr.message));
    // A non-2xx response asks Daraja to retry. A callback is not acknowledged
    // as applied unless the payment and subscription transaction committed.
    return res.status(500).json({ ResultCode: 1, ResultDesc: 'Payment callback processing failed; retry requested' });
  } finally {
    connection.release();
  }
}

// POST /v1/payments/query — query STK Push status by checkout_request_id or transaction reference
router.post('/query', async (req, res) => {
  const { checkout_request_id, transaction_reference } = req.body;
  if (!checkout_request_id && !transaction_reference) {
    return res.status(400).json({ error: 'checkout_request_id or transaction_reference required' });
  }

  // Check ledger first if reference supplied
  if (transaction_reference) {
    const [ledger] = await req.db.execute(
      'SELECT notes, transaction_reference FROM payment_ledger WHERE transaction_reference = ? OR (notes = "STK_COMPLETED" AND transaction_reference = ?) LIMIT 1',
      [transaction_reference, transaction_reference]
    );
    if (ledger.length > 0 && ledger[0].notes === 'STK_COMPLETED') {
      return res.json({ status: 'completed', ResultCode: '0', ResultDesc: 'The service request is processed successfully.' });
    }
  }

  if (checkout_request_id && process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_SECRET) {
    try {
      const mpesa = require('../services/mpesa');
      const result = await mpesa.stkPushQuery(checkout_request_id);
      return res.json({
        status: result.ResultCode === '0' ? 'completed' : result.ResultCode === '1032' ? 'cancelled' : 'pending',
        ResultCode: result.ResultCode,
        ResultDesc: result.ResultDesc,
        detail: result
      });
    } catch (err) {
      console.error('[STK QUERY ERROR]', err.message);
      return res.status(500).json({ error: 'Failed to query STK Push status', message: err.message });
    }
  }

  return res.json({ status: 'pending', ResultCode: '1', ResultDesc: 'Payment pending confirmation' });
});

// M-Pesa C2B confirmation callback (Safaricom → us)
router.post('/mpesa', async (req, res) => {
  return handleC2BConfirmation(req, res);
});

router.post('/secret/:callback_key/v', async (req, res) => {
  const { callback_key } = req.params;
  const school = await getSchoolByCallbackKey(req.db, callback_key);
  if (!school) {
    return res.status(404).json({ ResultCode: 1, ResultDesc: 'School not found' });
  }
  const billRef = String(req.body.BillRefNumber || '').trim();
  const [learners] = await req.db.execute(
    'SELECT student_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1',
    [billRef, school.school_id]
  );
  if (learners.length === 0) {
    return res.status(200).json({ ResultCode: 1, ResultDesc: 'Unknown learner account reference' });
  }
  return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

router.post('/secret/:callback_key/c', async (req, res) => {
  const { callback_key } = req.params;
  const school = await getSchoolByCallbackKey(req.db, callback_key);
  if (!school) {
    return res.status(404).json({ ResultCode: 1, ResultDesc: 'School not found' });
  }
  return handleC2BConfirmation(req, res, school.school_id);
});

router.post('/secret/:callback_key/s', async (req, res) => {
  const { callback_key } = req.params;
  const school = await getSchoolByCallbackKey(req.db, callback_key);
  if (!school) {
    return res.status(404).json({ ResultCode: 1, ResultDesc: 'School not found' });
  }
  return handleStkCallback(req, res, school.school_id);
});

// ===== Public short-form proxy routes (internal rewrite/proxy) =====
router.post('/cb/:callback_key/v', async (req, res) => {
  const { callback_key } = req.params;
  const school = await getSchoolByCallbackKey(req.db, callback_key);
  if (!school) return res.status(404).json({ ResultCode: 1, ResultDesc: 'School not found' });
  const billRef = String(req.body.BillRefNumber || '').trim();
  const [learners] = await req.db.execute(
    'SELECT student_id FROM students WHERE student_id = ? AND school_id = ? LIMIT 1',
    [billRef, school.school_id]
  );
  if (learners.length === 0) {
    return res.status(200).json({ ResultCode: 1, ResultDesc: 'Unknown learner account reference' });
  }
  return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

router.post('/cb/:callback_key/c', async (req, res) => {
  const { callback_key } = req.params;
  const school = await getSchoolByCallbackKey(req.db, callback_key);
  if (!school) return res.status(404).json({ ResultCode: 1, ResultDesc: 'School not found' });
  return handleC2BConfirmation(req, res, school.school_id);
});

router.post('/cb/:callback_key/s', async (req, res) => {
  const { callback_key } = req.params;
  const school = await getSchoolByCallbackKey(req.db, callback_key);
  if (!school) return res.status(404).json({ ResultCode: 1, ResultDesc: 'School not found' });
  return handleStkCallback(req, res, school.school_id);
});

// STK Push callback (Safaricom → us after STK push)
router.get('/callback', (req, res) => {
  res.status(200).send('success');
});
router.post('/callback', async (req, res) => {
  return handleStkCallback(req, res, null);
});

// ===== Dynamic per-school M-Pesa routes =====

// POST /v1/payments/stkpush — initiate STK push using the VENDOR's MPESA account
// This endpoint is intended for bazar subscription collection, not regular fee collection.
router.post('/stkpush', authenticate, async (req, res) => {
  const { school_id, phone, parent_phone, amount, reference, description, purpose, term, year } = req.body;
  if (!phone || !amount) return res.status(400).json({ error: 'phone and amount required' });
  if (!school_id) return res.status(400).json({ error: 'school_id required for vendor STK collection' });

  const [schoolRows] = await req.db.execute(
    'SELECT mpesa_callback_key, school_id FROM schools WHERE school_id = ?',
    [school_id]
  );
  if (schoolRows.length === 0) return res.status(404).json({ error: 'School not found' });

  const callbackKey = schoolRows[0].mpesa_callback_key || await ensureSchoolCallbackKey(req.db, school_id);
  const ref = reference || `BAZPAY-${(parent_phone || phone).replace(/\D/g, '').slice(-6)}-${Date.now().toString(36).toUpperCase()}`;
  const mpesa = require('../services/mpesa');

  if (purpose === 'parent_subscription' || ref.startsWith('BAZPAY-')) {
    if (!parent_phone) {
      return res.status(400).json({ error: 'parent_phone is required for parent_subscription STK collection' });
    }
    await req.db.execute(
      `INSERT INTO payment_ledger
       (transaction_reference, amount, parent_phone, student_reference, payment_method, school_id, term, academic_year, notes, logged_at)
       VALUES (?, ?, ?, ?, 'M-Pesa-Pending', ?, ?, ?, 'STK_PENDING', NOW())`,
      [ref, amount, parent_phone, `SUB-${parent_phone}`, school_id, term || null, year || null]
    );
  }

  let result;
  try {
    result = await mpesa.stkPush(
      phone,
      amount,
      ref,
      description || 'Bazar subscription collection',
      { callbackKey }
    );
  } catch (err) {
    await req.db.execute("UPDATE payment_ledger SET notes = 'STK_FAILED' WHERE transaction_reference = ? AND notes = 'STK_PENDING'", [ref]).catch(() => {});
    throw err;
  }

  if (result.ResponseCode === '0' && result.CheckoutRequestID) {
    await req.db.execute("UPDATE payment_ledger SET checkout_request_id = ? WHERE transaction_reference = ? AND notes = 'STK_PENDING'", [result.CheckoutRequestID, ref]);
    return res.json({
      status: 'pending',
      message: `M-Pesa STK push sent to ${phone}. Ask the bazar/vendor to enter their PIN.`,
      checkout_request_id: result.CheckoutRequestID,
      transaction_reference: ref,
      amount
    });
  }

  await req.db.execute("UPDATE payment_ledger SET notes = 'STK_FAILED' WHERE transaction_reference = ? AND notes = 'STK_PENDING'", [ref]).catch(() => {});
  return res.status(502).json({ error: 'M-Pesa STK push failed', detail: result });
});

// Legacy school-specific callback path. Route through the same idempotent
// checkout-correlated handler as the secret callback URLs.
router.post('/:school_id/callback', async (req, res) => {
  return handleStkCallback(req, res, String(req.params.school_id));
});

// POST /v1/payments/:school_id/register — register C2B URLs for this school
router.post('/:school_id/register', async (req, res) => {
  const { school_id } = req.params;
  const [schoolRows] = await req.db.execute(
    'SELECT mpesa_consumer_key, mpesa_consumer_secret, mpesa_passkey, mpesa_paybill, mpesa_environment, school_id FROM schools WHERE school_id = ?',
    [school_id]
  );
  if (schoolRows.length === 0) return res.status(404).json({ error: 'School not found' });

  const callbackKey = await ensureSchoolCallbackKey(req.db, school_id);
  if (!callbackKey) return res.status(500).json({ error: 'Unable to ensure callback key' });

  const school = schoolRows[0];
  if (!school.mpesa_consumer_key || !school.mpesa_consumer_secret || !school.mpesa_passkey || !school.mpesa_paybill) {
    return res.status(400).json({ error: 'This school has not completed its M-Pesa configuration' });
  }
  const baseUrl = require('../services/mpesa').getPublicBaseUrl();
  const mpesa = require('../services/mpesa');
  const result = await mpesa.registerC2BUrls(
    `${baseUrl}/v1/payments/secret/${callbackKey}/v`,
    `${baseUrl}/v1/payments/secret/${callbackKey}/c`,
    {
      consumerKey: school.mpesa_consumer_key,
      consumerSecret: school.mpesa_consumer_secret,
      shortcode: school.mpesa_paybill,
      env: school.mpesa_environment || 'sandbox'
    }
  );
  res.json({ ...result, mpesa_callback_key: callbackKey });
});

module.exports = router;
router.ensureSchoolCallbackKey = ensureSchoolCallbackKey;
router.handleStkCallback = handleStkCallback;
