-- Temporary, school-scoped Parent Portal demo entitlements.
-- These grants do not modify or fabricate paid subscription records.
CREATE TABLE IF NOT EXISTS parent_portal_demo_access (
  demo_access_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  parent_account_id BIGINT UNSIGNED NOT NULL,
  school_id CHAR(9) NOT NULL,
  granted_by VARCHAR(255) NOT NULL,
  grant_reason VARCHAR(500) NOT NULL,
  starts_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  revoked_by VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (demo_access_id),
  KEY idx_parent_demo_active (parent_account_id, school_id, revoked_at, expires_at),
  KEY idx_parent_demo_school (school_id, expires_at),
  CONSTRAINT fk_parent_demo_account FOREIGN KEY (parent_account_id)
    REFERENCES parent_accounts(parent_account_id) ON DELETE CASCADE,
  CONSTRAINT fk_parent_demo_school FOREIGN KEY (school_id)
    REFERENCES schools(school_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
