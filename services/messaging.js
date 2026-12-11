const axios = require('axios');

const META_API_VERSION = 'v22.0';
const BASE_URL = `https://graph.facebook.com/${META_API_VERSION}`;

function getConfig() {
  return {
    token: process.env.META_ACCESS_TOKEN,
    phoneNumberId: process.env.PHONE_NUMBER_ID
  };
}

async function sendTemplate(to, templateName, params) {
  const { token, phoneNumberId } = getConfig();
  if (!token || !phoneNumberId) {
    console.warn('[WHATSAPP] META_ACCESS_TOKEN or PHONE_NUMBER_ID not set — skipping send');
    return;
  }

  const payload = {
    messaging_product: 'whatsapp',
    to: to.replace('+', ''),
    type: 'template',
    template: {
      name: templateName,
      language: { code: 'en' },
      components: [{
        type: 'body',
        parameters: params.map(p => ({ type: 'text', text: p }))
      }]
    }
  };

  try {
    const resp = await axios.post(`${BASE_URL}/${phoneNumberId}/messages`, payload, {
      headers: { Authorization: `Bearer ${token}` }
    });
    console.log(`[WHATSAPP] ${templateName} sent to ${to}: ${resp.data.messages?.[0]?.id}`);
    return resp.data;
  } catch (err) {
    const detail = err.response?.data?.error?.message || err.message;
    console.error(`[WHATSAPP] Failed to send ${templateName} to ${to}: ${detail}`);
    throw err;
  }
}

async function sendAbsenceAlert(parentPhone, studentName, schoolName, date) {
  return sendTemplate(parentPhone, process.env.WHATSAPP_TEMPLATE_ABSENCE || 'absence_alert', [
    studentName, schoolName, date
  ]);
}

// OTP sending: Africa's Talking SMS for phone OTP delivery. Falls back to WhatsApp template or console log.
async function sendOtp(phone, code) {
  const msg = process.env.OTP_SMS_TEMPLATE || `Your Education APP verification code is ${code}. Valid for 5 minutes.`;
  // If AT credentials exist, send via Africa's Talking SMS
  if (process.env.AT_API_KEY && process.env.AT_USERNAME) {
    return await sendSms(phone, msg, 'africastalking');
  }
  // If Meta WhatsApp configured, fallback to WhatsApp template
  if (process.env.META_ACCESS_TOKEN && process.env.PHONE_NUMBER_ID) {
    try {
      const result = await sendTemplate(phone, process.env.WHATSAPP_TEMPLATE_OTP || 'otp_verification', [code]);
      return result;
    } catch (e) {
      console.error('[OTP] WhatsApp fallback failed:', e.message);
    }
  }
  // last resort: log the OTP for local dev/testing
  console.log(`[OTP][DEV] To ${phone}: ${code}`);
  return { provider: 'log', status: 'logged', phone, code };
}

// System email templates are stored in app_settings so administrators can edit them
// without changing authentication, acceptance, or school setup logic.
const EMAIL_TEMPLATE_DEFAULTS = {
  otp_verification: {
    label: 'OTP Verification Email',
    subject: 'Your Education APP verification code',
    html: '<div style="font-family:Arial,Helvetica,sans-serif;color:#333;max-width:300px;margin:0 auto;padding:4px;"><h3 style="color:#1f2937;margin:0 0 3px;font-size:16px;">Education APP</h3><p style="font-size:13px;margin:2px 0;">Your verification code is:</p><div style="background:#f3f4f6;padding:2px;text-align:center;border-radius:4px;margin:2px 0;"><h1 style="color:#2563eb;font-size:24px;letter-spacing:5px;margin:0;line-height:1.1;">{{otp_code}}</h1></div><p style="font-size:11px;margin:2px 0;">Enter this code to verify your account.</p><p style="font-size:10px;color:#777;margin:2px 0;">If you did not request this code, please ignore this email.</p></div>',
    text: 'Your Education APP verification code is {{otp_code}}. This code is valid for 5 minutes. Do not share it with anyone. Powered by Smarternow Data Venture.'
  },
  terms_acceptance: {
    label: 'Terms & Conditions Acceptance Email',
    subject: 'Accepted: Headteacher Terms & Conditions — {{product_name}} (v{{terms_version}})',
    html: '{{terms_html}}',
    text: '{{terms_text}}'
  },
  portal_access: {
    label: 'Portal Access Link',
    subject: 'Your {{role_label}} portal access — cbcSchool App',
    html: '<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#263238;"><h2 style="color:#7B4F9B;">cbcSchool App</h2><p>Hello {{recipient_name}},</p><p>You have been sent the access link for the <strong>{{role_label}}</strong>{{school_label}} portal.</p><p><a href="{{portal_url}}" style="display:inline-block;padding:12px 20px;background:#7B4F9B;color:#fff;text-decoration:none;border-radius:6px;">Open {{role_label}} Portal</a></p><p>If the button does not open, copy this address into your browser:<br>{{portal_url}}</p><p>This link does not create an account or grant access by itself. Sign-in requires the email or phone number registered to your account and successful OTP verification. Your school access and role must already be registered.</p><p>Regards,<br>cbcSchool App Support<br>Smarternow Data Venture</p></div>',
    text: 'Hello {{recipient_name}},\n\nPortal: {{portal_url}}\nRole: {{role_label}}{{school_label}}\n\nThis link does not create an account or grant access by itself. Sign-in requires the email or phone number registered to your account and successful OTP verification. Your school access and role must already be registered.\n\ncbcSchool App Support\nSmarternow Data Venture'
  },
  point_of_contact: {
    label: 'Point of Contact Email',
    subject: 'Your school is now set up on Education APP — {{school_name}}',
    html: '<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#263238;"><h2 style="color:#7B4F9B;">Education APP</h2><p>Hello {{contact_name}},</p><p>You have been recorded as the point of contact for <strong>{{school_name}}</strong>.</p><p><strong>School ID:</strong> {{school_id}}<br><strong>Head Teacher:</strong> {{headteacher_name}}<br><strong>Head Teacher email:</strong> {{headteacher_email}}</p><h3>School Portal Access</h3><p>These links take you to the relevant portals. A link does not automatically create an account or grant access. Each person who needs portal access must first register/create their own account under the correct role (school administrator, headteacher, teacher, bursar, or parent), then sign in with that account. Use only the portal matching your assigned role.</p><ul><li><a href="{{headteacher_portal_url}}">Headteacher Portal</a> — {{headteacher_portal_url}}</li><li><a href="{{teacher_portal_url}}">Teacher Portal</a> — {{teacher_portal_url}}</li><li><a href="{{parent_portal_url}}">Parent Portal</a> — {{parent_portal_url}}</li><li><a href="{{school_portal_url}}">Basar</a> — {{school_portal_url}}</li></ul><p>To sign in, each user enters their registered contact details and verifies the OTP sent to that contact. After successful verification, the portal displays the schools linked to that account so the user can select the correct school. Users do not search the public school directory to sign in.</p><p>Regards,<br>Education APP Support<br>Smarternow Data Venture</p></div>',
    text: 'Hello {{contact_name}},\n\nYou have been recorded as the point of contact for {{school_name}}.\nSchool ID: {{school_id}}\nHead Teacher: {{headteacher_name}}\nHead Teacher email: {{headteacher_email}}\nPortal access: These links do not automatically create an account or grant access. Each person who needs portal access must first register/create their own account under the correct role (school administrator, headteacher, teacher, bursar, or parent), then sign in with that account. Use only the portal matching your assigned role.\nHeadteacher Portal: {{headteacher_portal_url}}\nTeacher Portal: {{teacher_portal_url}}\nParent Portal: {{parent_portal_url}}\nBasar: {{school_portal_url}}\n\nSign-in verifies the user\'s registered contact by OTP first. After the OTP is verified, the portal displays the schools linked to that account for the user to select; users do not search the public school directory.\n\nEducation APP Support\nSmarternow Data Venture'
  }
};

function validateOtpHtml(html) {
  const value = String(html === undefined || html === null ? '' : html);
  if (!value.trim()) return { valid: false, reason: 'OTP email HTML cannot be empty.' };
  if (!/{{\\s*otp_code\\s*}}/.test(value)) {
    return { valid: false, reason: 'OTP email HTML must contain the {{otp_code}} placeholder.' };
  }
  if (/<[^<>]*$/.test(value)) {
    return { valid: false, reason: 'OTP email HTML ends with an incomplete HTML tag.' };
  }
  if (/\\\\+</.test(value)) {
    return { valid: false, reason: 'OTP email HTML contains an escaped opening angle bracket.' };
  }
  return { valid: true, reason: null };
}

function escapeEmailValue(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function applyEmailTokens(template, values, htmlMode) {
  return String(template || '').replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (match, key) => {
    const value = values[key] === undefined || values[key] === null ? '' : values[key];
    if (htmlMode && key === 'terms_html') return String(value);
    return htmlMode ? escapeEmailValue(value) : String(value);
  });
}

async function getEmailTemplate(db, key) {
  const defaults = EMAIL_TEMPLATE_DEFAULTS[key];
  if (!defaults) throw new Error('Unknown email template: ' + key);
  const template = { ...defaults };
  if (db) {
    try {
      const keys = ['subject', 'html', 'text'];
      const [rows] = await db.execute(
        'SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN (?, ?, ?)',
        keys.map(field => 'email_template_' + key + '_' + field)
      );
      for (const row of rows) {
        const field = row.setting_key.slice(('email_template_' + key + '_').length);
        // Empty/whitespace app_settings values must not hide the built-in
        // defaults in the Admin Email Templates editor or live email delivery.
        // A template field is only overridden when an administrator saved
        // actual content for it.
        if (keys.includes(field) && row.setting_value !== null &&
            String(row.setting_value).trim() !== '') {
          template[field] = row.setting_value;
        }
      }
    } catch (err) {
      console.warn('[EMAIL TEMPLATE] Using defaults because templates could not be loaded:', err.message);
    }
  }
  // A malformed or truncated saved OTP template can expose raw HTML in the
  // recipient's message. Fall back to the complete built-in template instead.
  if (key === 'otp_verification') {
    const validation = validateOtpHtml(template.html);
    if (!validation.valid) {
      console.warn('[EMAIL TEMPLATE] Invalid saved OTP HTML (' + validation.reason + '); using the built-in template.');
      template.html = defaults.html;
    }
  }
  return template;
}

async function sendConfiguredEmail({ db, key, to, cc, values, fallbackSubject, fallbackHtml, fallbackText }) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM || 'cbcSchool App <noreply@smarternowapps.co.ke>';
  const template = await getEmailTemplate(db, key);
  const subject = applyEmailTokens(template.subject || fallbackSubject || '', values || {}, false);
  let html = applyEmailTokens(template.html || fallbackHtml || '', values || {}, true);
  let text = applyEmailTokens(template.text || fallbackText || '', values || {}, false);

  // Enforce the canonical school portal hosts even when an older editable
  // Point of Contact template in app_settings contains hard-coded legacy URLs.
  if (key === 'point_of_contact') {
    const replacements = [
      [/(?:https?:\/\/)?headteacher\.smarternowapps\.co\.ke\/?/gi, 'https://principle.smarternowapps.co.ke/'],
      [/(?:https?:\/\/)?portal\.smarternowapps\.co\.ke\/?/gi, 'https://bazar.smarternowapps.co.ke/']
    ];
    for (const [pattern, url] of replacements) {
      html = html.replace(pattern, url);
      text = text.replace(pattern, url);
    }
  }

  if (!apiKey) {
    console.log('[EMAIL][DEV] To', to, 'CC', cc || '(none)', '| Subject:', subject);
    if (text) console.log(text.slice(0, 500));
    return { provider: 'log', status: 'logged' };
  }
  try {
    const payload = { from, to: Array.isArray(to) ? to : [to], subject };
    if (cc) payload.cc = Array.isArray(cc) ? cc : [cc];
    if (html) payload.html = html;
    if (text) payload.text = text;
    const resp = await axios.post('https://api.resend.com/emails', payload, {
      headers: { Authorization: 'Bearer ' + apiKey }, timeout: 15000
    });
    console.log('[EMAIL] ' + key + ' sent to ' + (Array.isArray(to) ? to.join(',') : to) + ': ' + (resp.data?.id || 'ok'));
    return { provider: 'resend', status: 'sent', id: resp.data?.id };
  } catch (err) {
    const detail = err.response?.data?.message || err.message;
    console.error('[EMAIL] Failed to send ' + key + ': ' + detail);
    return { provider: 'resend', status: 'failed', error: detail };
  }
}

async function sendEmailOtp(email, code, db) {
  return sendConfiguredEmail({ db, key: 'otp_verification', to: email, values: { otp_code: code } });
}

async function sendTermsAcceptanceEmail({ db, to, cc, subject, html, text, productName, termsVersion }) {
  return sendConfiguredEmail({
    db, key: 'terms_acceptance', to, cc,
    fallbackSubject: subject, fallbackHtml: '{{terms_html}}', fallbackText: '{{terms_text}}',
    values: { terms_html: html || '', terms_text: text || '', product_name: productName || '', terms_version: termsVersion || '' }
  });
}

async function sendEmailTemplateTest(db, key, to) {
  let values;
  if (key === 'terms_acceptance') {
    // Use the same canonical terms document renderer as the live acceptance workflow.
    const { TERMS, buildAcceptanceEmail } = require('../terms/headteacher');
    const acceptedAt = new Date().toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' });
    const rendered = buildAcceptanceEmail({
      headteacherName: 'Sample Head Teacher',
      schoolName: 'Sample School',
      acceptedAt
    });
    values = {
      product_name: TERMS.product_name,
      terms_version: TERMS.version,
      terms_html: rendered.html,
      terms_text: rendered.text
    };
  } else if (key === 'otp_verification') {
    values = { otp_code: '123456' };
  } else if (key === 'portal_access') {
    values = {
      recipient_name: 'Sample Parent',
      role_label: 'Parent',
      school_label: ' for Sample School',
      portal_url: 'https://parent.smarternowapps.co.ke/'
    };
  } else if (key === 'point_of_contact') {
    values = {
      contact_name: 'Sample Contact',
      school_name: 'Sample School',
      school_id: 'SCH-TEST',
      headteacher_name: 'Sample Head Teacher',
      headteacher_email: 'headteacher@example.com',
      headteacher_portal_url: 'https://principle.smarternowapps.co.ke/',
      teacher_portal_url: 'https://teacher.smarternowapps.co.ke/',
      parent_portal_url: 'https://parent.smarternowapps.co.ke/',
      school_portal_url: 'https://bazar.smarternowapps.co.ke/'
    };
  } else {
    throw new Error('Unknown email template');
  }
  return sendConfiguredEmail({ db, key, to, values });
}

async function sendPortalAccessEmail({ db, to, recipientName, role, schoolName, portalUrl }) {
  const roleLabels = {
    parent: 'Parent',
    teacher: 'Teacher',
    head: 'Headteacher',
    bursar: 'Bursar',
    school_admin: 'School Administrator'
  };
  const roleLabel = roleLabels[role];
  if (!roleLabel || !to || !portalUrl) {
    throw new Error('A valid recipient, portal role and portal URL are required.');
  }
  return sendConfiguredEmail({
    db,
    key: 'portal_access',
    to,
    values: {
      recipient_name: recipientName || roleLabel,
      role_label: roleLabel,
      school_label: schoolName ? ' for ' + schoolName : '',
      portal_url: portalUrl
    }
  });
}

async function sendPointOfContactEmail(db, details) {
  return sendConfiguredEmail({
    db, key: 'point_of_contact', to: details.contact_email,
    values: {
      contact_name: details.contact_name,
      school_name: details.school_name,
      school_id: details.school_id,
      headteacher_name: details.headteacher_name,
      headteacher_email: details.headteacher_email || 'Not provided',
      headteacher_portal_url: 'https://principle.smarternowapps.co.ke/',
      teacher_portal_url: 'https://teacher.smarternowapps.co.ke/',
      parent_portal_url: 'https://parent.smarternowapps.co.ke/',
      school_portal_url: 'https://bazar.smarternowapps.co.ke/'
    }
  });
}

async function sendAssessmentAlert(parentPhone, studentName, subject, score, level) {
  return sendTemplate(parentPhone, process.env.WHATSAPP_TEMPLATE_ASSESSMENT || 'assessment_result', [
    studentName, subject, score.toString(), level
  ]);
}

async function sendFeeReminder(parentPhone, studentName, amount, balance) {
  return sendTemplate(parentPhone, process.env.WHATSAPP_TEMPLATE_FEE || 'fee_reminder', [
    studentName, amount, balance
  ]);
}

async function sendConsecutiveAbsenceAlert(parentPhone, studentName, consecutiveDays, schoolName) {
  return sendTemplate(parentPhone, process.env.WHATSAPP_TEMPLATE_CONSEC_ABSENCE || 'consecutive_absence', [
    studentName, consecutiveDays.toString(), schoolName
  ]);
}

async function sendBroadcast(parentPhone, schoolName, message) {
  return sendTemplate(parentPhone, process.env.WHATSAPP_TEMPLATE_BROADCAST || 'school_broadcast', [
    schoolName, message
  ]);
}

// SMS delivery via Africa's Talking (or log fallback)
async function sendSms(phone, message, providerOverride) {
  const provider = providerOverride || process.env.SMS_PROVIDER || 'africastalking';
  const apiKey = process.env.AT_API_KEY;
  const username = process.env.AT_USERNAME || 'sandbox';
  const senderId = process.env.AT_SENDER_ID;

  // Format phone to E.164 (e.g. +254712345678)
  let formattedPhone = (phone || '').toString().trim().replace(/\s+/g, '');
  if (formattedPhone.startsWith('0')) {
    formattedPhone = '+254' + formattedPhone.slice(1);
  } else if (!formattedPhone.startsWith('+')) {
    formattedPhone = '+' + formattedPhone;
  }

  if (provider === 'log' || !apiKey) {
    console.log(`[SMS][AT-MOCK] To ${formattedPhone}: ${message}`);
    return { provider: 'log', status: 'logged', phone: formattedPhone, message };
  }

  if (provider === 'africastalking') {
    const isSandbox = username.toLowerCase() === 'sandbox';
    const url = isSandbox
      ? 'https://api.sandbox.africastalking.com/version1/messaging'
      : 'https://api.africastalking.com/version1/messaging';

    const formData = new URLSearchParams();
    formData.append('username', username);
    formData.append('to', formattedPhone);
    formData.append('message', message);
    if (senderId && !isSandbox) {
      formData.append('from', senderId);
    }

    try {
      const resp = await axios.post(url, formData.toString(), {
        headers: {
          'ApiKey': apiKey,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json'
        },
        timeout: 10000
      });

      const recipientStatus = resp.data?.SMSMessageData?.Recipients?.[0]?.status;
      console.log(`[SMS][AT] Sent to ${formattedPhone}: ${recipientStatus || 'Success'}`);
      return resp.data;
    } catch (err) {
      const detail = err.response?.data?.SMSMessageData?.Message || err.response?.data || err.message;
      console.error(`[SMS][AT] Failed to send to ${formattedPhone}:`, detail);
      return { error: detail };
    }
  }
  return { provider: 'none', status: 'unsupported' };
}

module.exports = {
  sendAbsenceAlert, sendOtp, sendTemplate, sendSms, sendEmailOtp,
  sendAssessmentAlert, sendFeeReminder,
  sendConsecutiveAbsenceAlert, sendBroadcast, sendTermsAcceptanceEmail, sendPointOfContactEmail, sendPortalAccessEmail,
  EMAIL_TEMPLATE_DEFAULTS, getEmailTemplate, sendEmailTemplateTest, validateOtpHtml
};
