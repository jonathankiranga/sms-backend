# Database migration legacy audit

## Findings

The backend currently has a legacy migration/bootstrap implementation embedded in `server.js`. It is opt-in through `RUN_MIGRATIONS=true`, but it reads dated and `migration_*.sql` files from `scripts/`, applies selected files, and tracks them in `migrations_history`. It also creates/changes schema objects directly in JavaScript. This is not a complete, checksum-verified migration registry.

The legacy bootstrap recognises a canonical base schema using table-name presence and may mark historical files as superseded. That check does not prove column/index/data equivalence. The runner introduced here therefore does not silently adopt its history or replay its files.

## Script categories observed in the repository

| Category | Examples | New runner policy |
|---|---|---|
| Canonical schema snapshots | `scripts/mysql_full_schema.sql`, `scripts/tidb_full_schema.sql` | Never auto-run |
| Demo/data seeds | `seed-clean.sql`, `admin/seed.js`, `admin/demo-seed.js` | Never auto-run |
| Historical dated upgrades | `scripts/202607*`, `202608*`, `202609*`, `202611*`, `202612*` | Audit individually; do not bulk-import |
| Legacy migration-named scripts | `scripts/migration_*.sql` | Audit individually; do not bulk-import |
| Identity migration and validators | `20261127_global_identity_memberships.sql`, `preflight_global_identity_migration.sql`, `validate_global_identity_migration.sql` | Existing bootstrap-specific; require independent verification |
| B2C schema migrations | `20261217_sales_rep_b2c_withdrawals.sql`, `20261219_sales_rep_b2c_callback_events.sql`, `20261219_sales_rep_withdrawal_idempotency.sql`, `20261220_b2c_wallet_integrity_safeguards.sql` | Keep out of new registry until production schema and existing rows are audited |
| Read-only reconciliation reports | `20261219_b2c_withdrawal_reconciliation.sql`, `20261220_b2c_financial_reconciliation.sql` | Operator-run reports, not migrations |

## Immediate safety notes

- `RUN_MIGRATIONS=true` currently selects the legacy startup bootstrap. Do not use it as a generic deployment migration switch.
- The legacy history table is named `migrations_history`; the new runner uses `schema_migrations` with SHA-256 checksums. They intentionally remain separate until a reviewed baseline is completed.
- A migration that failed after executing one or more DDL statements may have partially changed the database. Do not simply rerun it; inspect the actual schema first.
- The new manifest is intentionally empty. This prevents the runner from guessing which historical scripts are pending on a live school database.
- This audit is source-code based. No production database was accessed, inspected, backed up, or modified as part of this change.
