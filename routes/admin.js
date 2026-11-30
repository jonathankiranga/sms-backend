const express = require('express');
const path = require('path');
const router = express.Router();

// The administrator portal is served here. Authentication is exclusively
// handled by the email/SMS OTP endpoints in routes/admin-api.js.
router.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'admin', 'admin.html'));
});

// Password and Google OAuth login are intentionally disabled. Admin access
// must be established through a verified email or Africa's Talking SMS OTP.
router.post('/login', (req, res) => {
  return res.status(410).json({ error: 'Password login is disabled. Use administrator OTP.' });
});
router.get('/auth/google', (req, res) => {
  return res.status(410).send('Google login is disabled. Use administrator OTP.');
});
router.get('/auth/google/dev', (req, res) => {
  return res.status(410).send('Development login is disabled.');
});
router.get('/auth/google/callback', (req, res) => {
  return res.status(410).send('Google login is disabled. Use administrator OTP.');
});

module.exports = router;
