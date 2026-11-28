'use strict';

function extractStkCallback(payload) {
  const callback = payload && payload.Body && payload.Body.stkCallback;
  if (!callback || !callback.CheckoutRequestID) {
    throw new Error('Invalid M-Pesa STK callback: CheckoutRequestID is required');
  }
  const items = callback.CallbackMetadata && Array.isArray(callback.CallbackMetadata.Item)
    ? callback.CallbackMetadata.Item : [];
  const value = (name) => {
    const item = items.find(entry => entry && entry.Name === name);
    return item ? item.Value : null;
  };
  if (callback.ResultCode === undefined || callback.ResultCode === null || callback.ResultCode === '') {
    throw new Error('Invalid M-Pesa STK callback: ResultCode is required');
  }
  const resultCode = Number(callback.ResultCode);
  if (!Number.isInteger(resultCode)) {
    throw new Error('Invalid M-Pesa STK callback: ResultCode is required');
  }
  return {
    checkoutRequestId: String(callback.CheckoutRequestID),
    merchantRequestId: callback.MerchantRequestID ? String(callback.MerchantRequestID) : null,
    resultCode,
    resultDesc: callback.ResultDesc ? String(callback.ResultDesc) : '',
    amount: value('Amount') === null ? null : Number(value('Amount')),
    receipt: value('MpesaReceiptNumber') ? String(value('MpesaReceiptNumber')) : null,
    phone: value('PhoneNumber') === null ? null : String(value('PhoneNumber'))
  };
}

function classifyStkResult(resultCode) {
  const code = Number(resultCode);
  if (code === 0) return 'success';
  if (code === 1032) return 'cancelled';
  if (code === 1037 || code === 2029) return 'timeout';
  return 'failed';
}

function shouldProcessCallback(processingStatus) {
  return processingStatus !== 'completed' && processingStatus !== 'failed';
}

function validateSuccessfulCallback(callback) {
  if (classifyStkResult(callback.resultCode) !== 'success') return;
  if (!Number.isFinite(callback.amount) || callback.amount <= 0) {
    throw new Error('Successful M-Pesa callback is missing a valid Amount');
  }
  if (!callback.receipt) {
    throw new Error('Successful M-Pesa callback is missing MpesaReceiptNumber');
  }
}

module.exports = { extractStkCallback, classifyStkResult, shouldProcessCallback, validateSuccessfulCallback };
