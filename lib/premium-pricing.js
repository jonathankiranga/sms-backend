'use strict';

// The configured database value is the sole source of truth for the platform
// subscription price. Never silently substitute a different price.
async function getPremiumPrice(db) {
  const [rows] = await db.execute(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'premium_price' LIMIT 1"
  );
  if (!rows || rows.length === 0) {
    throw new Error("Premium pricing is not configured. Set app_settings.premium_price before accepting payments.");
  }

  const raw = String(rows[0].setting_value ?? '').trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\\.[0-9]{1,2})?$/.test(raw)) {
    throw new Error("The configured premium price is invalid. Correct app_settings.premium_price before accepting payments.");
  }

  const price = Number(raw);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("The configured premium price must be greater than zero.");
  }
  return price;
}

module.exports = { getPremiumPrice };
