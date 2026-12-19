const crypto = require('crypto');
function getPublicBaseUrl() {
  const configured = String(process.env.BASE_URL || '').trim();
  if (!configured) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[MPESA] BASE_URL must be configured to the public HTTPS URL of the shared-hosting backend');
    }
    return 'http://localhost:3000';
  }
  let parsed;
  try { parsed = new URL(configured); } catch (err) {
    throw new Error('[MPESA] BASE_URL must be a valid absolute URL');
  }
  if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
    throw new Error('[MPESA] BASE_URL must use HTTPS in production');
  }
  return configured.replace(/\/+$/, '');
}

function getBaseUrl(env) {
  return env === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';
}

async function getAccessToken(consumerKey, consumerSecret, env) {
  const auth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');
  const resp = await fetch(`${getBaseUrl(env)}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` },
    signal: AbortSignal.timeout(15000)
  });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`M-Pesa OAuth invalid response (${resp.status}): ${text || 'Empty response'}`);
  }
  if (!data?.access_token) {
    throw new Error(data?.errorMessage || data?.error_description || `Failed to acquire M-Pesa access token (${resp.status})`);
  }
  return data.access_token;
}

// STK push uses the vendor's global M-Pesa credentials from env vars.
// If credentials are not set, it gracefully falls back to a simulated dev response.
async function stkPush(phone, amount, reference, description, options = {}) {
  const consumerKey = process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET;
  const passkey = process.env.MPESA_PASSKEY;
  const shortcode = process.env.MPESA_SHORTCODE;
  const tillNumber = process.env.MPESA_TILL_NUMBER;
  const env = process.env.MPESA_ENV || 'sandbox';
  if (process.env.NODE_ENV === 'production' && env !== 'production') {
    throw new Error('[MPESA] MPESA_ENV must be production when NODE_ENV=production');
  }
  const callbackKey = options.callbackKey;
  const baseUrl = getPublicBaseUrl();
  let callbackUrl = `${baseUrl}/v1/payments/callback`;
  if (callbackKey) {
    callbackUrl = `${baseUrl}/v1/payments/secret/${callbackKey}/s`;
  }

  // In production, missing credentials are a hard error — never simulate success
  const isProduction = process.env.NODE_ENV === 'production' || env === 'production';
  if (!consumerKey || !consumerSecret || !shortcode || !passkey || (isProduction && !tillNumber)) {
    if (isProduction) {
      throw new Error('[MPESA] Missing M-Pesa credentials in production (MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_TILL_NUMBER required)');
    }
    // Dev/sandbox fallback — simulates a successful STK push locally
    const mockCheckoutId = `ws_CO_DEV_MOCK_${Date.now()}`;
    console.log(`[MPESA][DEV-MOCK] STK push simulated for ${phone} | Amount: KSh ${amount} | Ref: ${reference} | CheckoutID: ${mockCheckoutId}`);
    return {
      MerchantRequestID: 'DEV_MOCK_REQ_' + Date.now(),
      CheckoutRequestID: mockCheckoutId,
      ResponseCode: '0',
      ResponseDescription: 'Success. Request accepted for processing (Simulated Dev Mode)',
      CustomerMessage: `Success. M-Pesa STK push simulated for KSh ${amount}`
    };
  }

  const token = await getAccessToken(consumerKey, consumerSecret, env);
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  const timestamp = `${year}${month}${day}${hours}${minutes}${seconds}`;
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

  const cleanPhone = phone.replace(/^0+/, '254').replace(/^\+/, '');

  const resp = await fetch(`${getBaseUrl(env)}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerBuyGoodsOnline',
      Amount: String(Math.round(amount)),
      PartyA: cleanPhone,
      PartyB: tillNumber,
      PhoneNumber: cleanPhone,
      CallBackURL: callbackUrl,
      TransactionDesc: 'Payment'
    })
  });
  console.log('[MPESA][STK] shortcode=' + shortcode + ' phone=' + cleanPhone + ' amount=' + amount + ' callback=' + callbackUrl);
  const text = await resp.text();
  console.log('[MPESA][RAW] HTTP ' + resp.status + ': ' + text);
  try {
    return JSON.parse(text);
  } catch (e) {
    return { ResponseCode: '1', errorMessage: text || 'Invalid JSON response from M-Pesa' };
  }
}

async function stkPushQuery(checkoutRequestId) {
  const consumerKey = process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET;
  const passkey = process.env.MPESA_PASSKEY;
  const shortcode = process.env.MPESA_SHORTCODE;
  const env = process.env.MPESA_ENV || 'sandbox';
  if (process.env.NODE_ENV === 'production' && env !== 'production') {
    throw new Error('[MPESA] MPESA_ENV must be production when NODE_ENV=production');
  }

  const isProduction = process.env.NODE_ENV === 'production' || env === 'production';
  if (!consumerKey || !consumerSecret || !shortcode || !passkey) {
    if (isProduction) {
      throw new Error('[MPESA] Missing M-Pesa credentials in production — cannot query STK status');
    }
    console.log(`[MPESA][DEV-MOCK] STK query simulated for ${checkoutRequestId}`);
    return {
      ResponseCode: '0',
      ResponseDescription: 'The service request has been accepted successfully (Simulated Dev Mode)',
      MerchantRequestID: 'DEV_MOCK_REQ_' + Date.now(),
      CheckoutRequestID: checkoutRequestId || 'ws_CO_DEV_MOCK',
      ResultCode: '0',
      ResultDesc: 'The service request is processed successfully (Simulated Dev Mode)'
    };
  }

  const token = await getAccessToken(consumerKey, consumerSecret, env);
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  const timestamp = `${year}${month}${day}${hours}${minutes}${seconds}`;
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

  const resp = await fetch(`${getBaseUrl(env)}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId
    })
  });
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    return { ResultCode: '1', ResultDesc: text || 'Invalid JSON response from M-Pesa' };
  }
}

// C2B URL registration also uses the vendor's global M-Pesa credentials.
async function registerC2BUrls(validationUrl, confirmationUrl, credentials = null) {
  // School C2B registration uses that school's stored Daraja credentials.
  // Platform credentials remain the default only for platform-level calls.
  const consumerKey = credentials ? credentials.consumerKey : process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = credentials ? credentials.consumerSecret : process.env.MPESA_CONSUMER_SECRET;
  const shortcode = credentials ? credentials.shortcode : process.env.MPESA_SHORTCODE;
  const env = credentials ? credentials.env : (process.env.MPESA_ENV || 'sandbox');
  if (!['sandbox', 'production'].includes(env)) {
    throw new Error('[MPESA] A valid sandbox or production environment is required for C2B registration');
  }
  if (!credentials && process.env.NODE_ENV === 'production' && env !== 'production') {
    throw new Error('[MPESA] MPESA_ENV must be production when NODE_ENV=production');
  }

  const isProduction = env === 'production' || (!credentials && process.env.NODE_ENV === 'production');
  if (!consumerKey || !consumerSecret || !shortcode) {
    if (isProduction) {
      throw new Error('[MPESA] Missing M-Pesa credentials in production — cannot register C2B URLs');
    }
    console.log(`[MPESA][DEV-MOCK] C2B URLs registered (Simulated Dev Mode): ${validationUrl}`);
    return {
      OriginatorCoversationID: 'DEV_MOCK_CONV_' + Date.now(),
      ResponseCode: '0',
      ResponseDescription: 'C2B URLs registered successfully (Simulated Dev Mode)'
    };
  }

  const token = await getAccessToken(consumerKey, consumerSecret, env);
  const resp = await fetch(`${getBaseUrl(env)}/mpesa/c2b/v2/register`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      ShortCode: shortcode,
      ResponseType: 'Completed',
      ConfirmationURL: confirmationUrl,
      ValidationURL: validationUrl
    })
  });
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    return { ResponseCode: '1', ResponseDescription: text || 'Invalid JSON response from M-Pesa' };
  }
}


/**
 * Daraja B2C: platform pays the sales representative.
 * SecurityCredential must be the encrypted initiator password generated with
 * Safaricom's production certificate (or sandbox certificate for sandbox).
 */
function getB2cCallbackUrls() {
  const baseUrl = getPublicBaseUrl();
  const resultUrl = `${baseUrl}/v1/payments/b2c/result`;
  const timeoutUrl = `${baseUrl}/v1/payments/b2c/timeout`;

  for (const [name, url] of Object.entries({ resultUrl, timeoutUrl })) {
    let parsed;
    try { parsed = new URL(url); }
    catch (_) { throw new Error(`[MPESA B2C] Generated ${name} callback URL is invalid`); }
    if (parsed.protocol !== 'https:') {
      throw new Error('[MPESA B2C] BASE_URL must use HTTPS for Daraja callback URLs');
    }
  }

  return { resultUrl, timeoutUrl };
}

function validateB2cConfig() {
  const env = process.env.MPESA_ENV || 'sandbox';
  if (process.env.NODE_ENV === 'production' && env !== 'production') {
    throw new Error('[MPESA B2C] MPESA_ENV must be production when NODE_ENV=production');
  }
  if (!['sandbox', 'production'].includes(env)) throw new Error('[MPESA B2C] MPESA_ENV must be sandbox or production');
  const required = {
    MPESA_CONSUMER_KEY: process.env.MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET: process.env.MPESA_CONSUMER_SECRET,
    MPESA_B2C_INITIATOR_NAME: process.env.MPESA_B2C_INITIATOR_NAME,
    MPESA_B2C_SECURITY_CREDENTIAL: process.env.MPESA_B2C_SECURITY_CREDENTIAL,
    MPESA_B2C_SHORTCODE: process.env.MPESA_B2C_SHORTCODE
  };
  const missing = Object.keys(required).filter(key => !required[key]);
  if (missing.length) throw new Error('[MPESA B2C] Missing configuration: ' + missing.join(', '));
  return getB2cCallbackUrls();
}

async function b2cPayment(phone, amount, occasion, options = {}) {
  const { resultUrl, timeoutUrl } = validateB2cConfig();
  const consumerKey = process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET;
  const initiatorName = process.env.MPESA_B2C_INITIATOR_NAME;
  const securityCredential = process.env.MPESA_B2C_SECURITY_CREDENTIAL;
  const shortcode = process.env.MPESA_B2C_SHORTCODE;
  const env = process.env.MPESA_ENV || 'sandbox';

  const cleanPhone = String(phone).replace(/\D/g, '').replace(/^0/, '254').replace(/^\+/, '');
  if (!/^254[17]\d{8}$/.test(cleanPhone)) throw new Error('[MPESA B2C] Invalid Kenyan recipient phone number');
  if (!Number.isFinite(Number(amount)) || Number(amount) <= 0 || !Number.isInteger(Number(amount))) {
    throw new Error('[MPESA B2C] Amount must be a positive whole number of Kenya shillings');
  }

  const token = await getAccessToken(consumerKey, consumerSecret, env);
  const originatorConversationId = String(options.originatorConversationId || `W${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(originatorConversationId)) {
    throw new Error('[MPESA B2C] Invalid OriginatorConversationID');
  }
  let response;
  try {
    response = await fetch(`${getBaseUrl(env)}/mpesa/b2c/v3/paymentrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      OriginatorConversationID: originatorConversationId,
      InitiatorName: initiatorName,
      SecurityCredential: securityCredential,
      CommandID: 'BusinessPayment',
      Amount: Math.round(Number(amount)),
      PartyA: shortcode,
      PartyB: cleanPhone,
      Remarks: 'Sales representative commission withdrawal',
      QueueTimeOutURL: timeoutUrl,
      ResultURL: resultUrl,
      Occassion: String(occasion).slice(0, 20)
    })
    });
  } catch (error) {
    error.ambiguous = true;
    throw error;
  }
  const body = await response.text();
  let data;
  try { data = JSON.parse(body); }
  catch (_) { const error = new Error(`[MPESA B2C] Invalid response (${response.status}): ${body.slice(0, 300)}`); error.ambiguous = true; throw error; }
  if (!response.ok) {
    const safaricomCode = String(data?.errorCode || data?.ResponseCode || '');
    const error = new Error(data?.errorMessage || data?.ResponseDescription || `[MPESA B2C] HTTP ${response.status}`);
    error.mpesaResponse = data;
    error.httpStatus = response.status;
    if (safaricomCode === '401.002.01' || /no apiproduct match found/i.test(error.message)) {
      error.code = 'B2C_API_PRODUCT_NOT_ENABLED';
      error.message = '[MPESA B2C] Daraja reports no matching API product. Check B2C product subscription and production approval in the Daraja application.';
    } else if (/invalid initiator/i.test(error.message)) {
      error.code = 'B2C_INVALID_INITIATOR';
    } else if (/security credential/i.test(error.message)) {
      error.code = 'B2C_INVALID_SECURITY_CREDENTIAL';
    } else if (/shortcode|party.?a/i.test(error.message)) {
      error.code = 'B2C_SHORTCODE_NOT_AUTHORIZED';
    }
    throw error;
  }
  return data;
}

module.exports = { getAccessToken, getPublicBaseUrl, getB2cCallbackUrls, stkPush, stkPushQuery, registerC2BUrls, b2cPayment, validateB2cConfig };


