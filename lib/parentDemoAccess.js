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

module.exports = { hasActiveParentDemoAccess };
