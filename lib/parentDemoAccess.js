'use strict';

/**
 * A demo grant is a temporary, administrator-authorized Parent Portal
 * entitlement for one parent account at one school. It never creates a
 * parent/student relationship and never applies to another school.
 */
async function hasActiveParentDemoAccess(db, parentAccountId, schoolId) {
  const accountId = Number(parentAccountId);
  const sid = String(schoolId || '').trim();
  if (!Number.isSafeInteger(accountId) || accountId <= 0 || !sid) return false;
  const [rows] = await db.execute(
    `SELECT demo_access_id
     FROM parent_portal_demo_access
     WHERE parent_account_id = ? AND school_id = ?
       AND revoked_at IS NULL
       AND starts_at <= NOW() AND expires_at > NOW()
     LIMIT 1`,
    [accountId, sid]
  );
  return rows.length > 0;
}


async function hasActiveParentDemoAccessForPhone(db, phone, schoolId) {
  const value = String(phone || '').trim();
  const sid = String(schoolId || '').trim();
  if (!value || !sid) return false;
  const [rows] = await db.execute(
    `SELECT d.demo_access_id
     FROM parent_portal_demo_access d
     JOIN parent_profiles p ON p.parent_account_id = d.parent_account_id
     WHERE p.parent_phone = ? AND d.school_id = ?
       AND d.revoked_at IS NULL
       AND d.starts_at <= NOW() AND d.expires_at > NOW()
     LIMIT 1`,
    [value, sid]
  );
  return rows.length > 0;
}

module.exports = { hasActiveParentDemoAccess, hasActiveParentDemoAccessForPhone };

