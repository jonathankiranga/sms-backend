# Managed database migrations

Only SQL files explicitly registered in `manifest.json` are eligible for this runner. The runner never scans `scripts/`, never imports `seed-clean.sql`, and never infers that a historical script is safe to replay.

## Commands

- `npm run migrate:status` — read-only status and checksum audit.
- `npm run migrate:plan` — read-only pending migration plan.
- `npm run migrate:up` — applies registered pending migrations only when `MIGRATIONS_ALLOW_APPLY=true`.
- Production execution additionally requires `MIGRATIONS_ALLOW_PROD=true`.
- SQL containing `DROP`, `TRUNCATE`, `DELETE`, `REPLACE`, or destructive `ALTER TABLE` requires `destructive: true` on that manifest entry and `MIGRATIONS_ALLOW_DESTRUCTIVE=true`. Unqualified `UPDATE` statements are also blocked unless explicitly approved.

Use `MIGRATIONS_ALLOW_APPLY=true npm run migrate:up` only after reviewing the plan and taking a verified backup. On PowerShell:

```powershell
$env:MIGRATIONS_ALLOW_APPLY = "true"
npm run migrate:up
Remove-Item Env:MIGRATIONS_ALLOW_APPLY
```

Destructive migration approval is a separate, additional control. Do not set it unless the migration has been independently reviewed and the backup has been verified.

For production, set `MIGRATIONS_ALLOW_PROD=true` only for the controlled deployment window. The runner obtains a MySQL advisory lock, applies migrations in version order, records SHA-256 checksums, and stops at the first SQL error. It does not automatically roll back DDL: MySQL/MariaDB DDL can implicitly commit.

## Existing installations and legacy scripts

The existing `scripts/` directory contains historical upgrades, schema snapshots, data seeds, read-only reconciliation reports, and one-off operational SQL. Their presence does not prove whether they have already been run on a particular database. They are deliberately not imported into this registry.

The old `migrations_history` table is reported for audit context but is not treated as equivalent to `schema_migrations`. Do not bulk-copy its rows or mark legacy migrations as applied based only on filenames. Before a legacy migration is adopted, compare its intended schema/data effects with a backup or staging copy of the target database and record a reviewed baseline decision.

A fresh installation also needs its existing, separately reviewed provisioning procedure. This runner does not load `mysql_full_schema.sql`, `tidb_full_schema.sql`, `seed-clean.sql`, or any other schema dump automatically.

## Adding a migration

1. Create a new immutable file named `YYYYMMDDHHMMSS_short_description.sql` in this directory.
2. Add its exact timestamp and filename to `manifest.json`.
3. Review it for destructive DDL/DML, data backfills, locking and engine/version compatibility.
4. Run `npm run migrate:plan`, then test against a disposable database and a populated copy.
5. Never edit a migration after it has been applied; add a corrective migration instead.

Migration versions must be unique and ordered. A changed checksum, an applied version missing from the manifest, or an unknown applied version causes the runner to stop.
