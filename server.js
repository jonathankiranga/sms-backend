const express = require('express');
const mysql = require('mysql2/promise');
require('dotenv').config();
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const attendanceRoutes = require('./routes/attendance');
const teacherRoutes = require('./routes/teachers');
const schoolHeadRoutes = require('./routes/schoolHead');
const parentRoutes = require('./routes/parents');
const assessmentRoutes = require('./routes/assessments');
const schoolRoutes = require('./routes/schools');
const merchantRoutes = require('./routes/merchants');
const feeRoutes = require('./routes/fees');
const paymentRoutes = require('./routes/payments');
const adRoutes = require('./routes/ads');
const adminRoutes = require('./routes/admin');
const adminApiRoutes = require('./routes/admin-api');
const webpushRoutes = require('./routes/webpush');
const migrateRoutes = require('./routes/migrate');
const lessonPlanRoutes = require('./routes/lessonPlans');
const competencyRoutes = require('./routes/competencies');
const bazarPayRoutes = require('./routes/bazarPay');
const examSessionRoutes = require('./routes/examSessions');
const reportsRoutes = require('./routes/reports');
const salesRepRoutes = require('./routes/salesRep');
const { syncTeacherIdentity } = require('./lib/identity');
const { startHomeworkExpiryCleanup } = require('./lib/homeworkStorage');

process.on('uncaughtException', (err) => {
  console.error('[CRASH-GUARD] uncaughtException:', err);
  if (err && err.stack) console.error(err.stack);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRASH-GUARD] unhandledRejection:', reason);
  if (reason && reason.stack) console.error(reason.stack);
});

const app = express();

// This is a public HTTP API consumed by browser frontends on multiple domains.
// Allow cross-origin requests from any origin. Credentials are deliberately
// disabled; authenticated requests must use the Bearer token in Authorization.
// A wildcard origin also avoids failures when a frontend domain changes.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] ||
      'Origin, X-Requested-With, Content-Type, Accept, Authorization'
  );
  res.setHeader('Access-Control-Max-Age', '86400');

  // Complete browser preflight requests here, before auth, rate limits or routes.
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use(helmet({
  contentSecurityPolicy: false  // CSP handled by frontend, not the API server
}));
app.set('trust proxy', 1);

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many OTP requests. Try again in 15 minutes.' }
});

app.use(express.json());

// Database connection settings are supplied by the hosting environment.
// Use DATABASE_URL OR the complete DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME set.
function requiredEnv(name) {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error('Missing required environment variable: ' + name);
  }
  return value;
}

const dbSslValue = String(process.env.DB_SSL || 'false').toLowerCase();
if (!['true', 'false'].includes(dbSslValue)) {
  throw new Error('DB_SSL must be either "true" or "false".');
}
const dbSslConfig = dbSslValue === 'true'
  ? (process.env.DB_SSL_CA
      ? { ca: process.env.DB_SSL_CA, minVersion: 'TLSv1.2' }
      : { minVersion: 'TLSv1.2' })
  : false;

let poolConfig;
if (process.env.DATABASE_URL) {
  const databaseUrl = new URL(process.env.DATABASE_URL);
  const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\/+/, ''));
  if (!databaseUrl.hostname || !databaseUrl.port || !databaseUrl.username ||
      !databaseUrl.password || !databaseName) {
    throw new Error('DATABASE_URL must include host, port, username, password, and database name.');
  }
  poolConfig = {
    host: databaseUrl.hostname,
    port: Number.parseInt(databaseUrl.port, 10),
    user: decodeURIComponent(databaseUrl.username),
    password: decodeURIComponent(databaseUrl.password),
    database: databaseName,
    ssl: dbSslConfig
  };
} else {
  const dbPort = Number.parseInt(requiredEnv('DB_PORT'), 10);
  if (!Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535) {
    throw new Error('DB_PORT must be a valid TCP port number.');
  }
  poolConfig = {
    host: requiredEnv('DB_HOST'),
    port: dbPort,
    user: requiredEnv('DB_USER'),
    password: requiredEnv('DB_PASSWORD'),
    database: requiredEnv('DB_NAME'),
    ssl: dbSslConfig
  };
}

poolConfig.waitForConnections = true;
poolConfig.connectionLimit = Number.parseInt(process.env.DB_CONNECTION_LIMIT || '5', 10);
poolConfig.queueLimit = Number.parseInt(process.env.DB_QUEUE_LIMIT || '0', 10);
poolConfig.connectTimeout = Number.parseInt(process.env.DB_CONNECT_TIMEOUT || '10000', 10);
poolConfig.enableKeepAlive = true;
poolConfig.keepAliveInitialDelay = Number.parseInt(process.env.DB_KEEPALIVE_INITIAL_DELAY || '0', 10);

if (!Number.isInteger(poolConfig.connectionLimit) || poolConfig.connectionLimit < 1 ||
    !Number.isInteger(poolConfig.queueLimit) || poolConfig.queueLimit < 0 ||
    !Number.isInteger(poolConfig.connectTimeout) || poolConfig.connectTimeout < 1 ||
    !Number.isInteger(poolConfig.keepAliveInitialDelay) || poolConfig.keepAliveInitialDelay < 0) {
  throw new Error('Invalid database pool settings. Check DB_CONNECTION_LIMIT, DB_QUEUE_LIMIT, DB_CONNECT_TIMEOUT, and DB_KEEPALIVE_INITIAL_DELAY.');
}
const pool = mysql.createPool(poolConfig);

// Automatic migrations are opt-in. Normal API startup must not mutate the
// production database or be blocked by an unfinished migration.
// Set RUN_MIGRATIONS=true only when deliberately applying reviewed migrations.
// Production deployments additionally require MIGRATE_ALLOW_PROD=true.
function splitSqlStatements(source) {
  const statements = [];
  let delimiter = ';', buffer = '', quote = null, lineComment = false, blockComment = false;
  for (const line of source.split(/\r?\n/)) {
    if (!quote && !lineComment && !blockComment) {
      const directive = line.match(/^\s*DELIMITER\s+(\S+)\s*$/i);
      if (directive) { delimiter = directive[1]; continue; }
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i], next = line[i + 1];
      if (lineComment) { buffer += ch; continue; }
      if (blockComment) {
        buffer += ch;
        if (ch === '*' && next === '/') { buffer += next; i++; blockComment = false; }
        continue;
      }
      if (quote) {
        buffer += ch;
        if (ch === '\\' && quote !== '\`' && next !== undefined) { buffer += next; i++; }
        else if (ch === quote) {
          if (next === quote) { buffer += next; i++; } else quote = null;
        }
        continue;
      }
      if (ch === '-' && next === '-' && (i + 2 >= line.length || /\s/.test(line[i + 2]))) {
        buffer += ch + next; i++; lineComment = true; continue;
      }
      if (ch === '#') { buffer += ch; lineComment = true; continue; }
      if (ch === '/' && next === '*') { buffer += ch + next; i++; blockComment = true; continue; }
      if (ch === "'" || ch === '"' || ch === '\`') { quote = ch; buffer += ch; continue; }
      if (line.startsWith(delimiter, i)) {
        if (buffer.trim()) statements.push(buffer.trim());
        buffer = ''; i += delimiter.length - 1; continue;
      }
      buffer += ch;
    }
    buffer += '\n';
    lineComment = false;
  }
  if (buffer.trim()) statements.push(buffer.trim());
  return statements.filter(s => s.replace(/^(?:\s|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/g, '').trim());
}

async function executeSqlFile(connection, filePath) {
  const source = await require('fs').promises.readFile(filePath, 'utf8');
  const statements = splitSqlStatements(source);
  for (let i = 0; i < statements.length; i++) {
    try { await connection.query(statements[i]); }
    catch (error) {
      error.message = 'SQL statement ' + (i + 1) + '/' + statements.length + ' failed: ' + error.message;
      error.sqlFile = filePath;
      throw error;
    }
  }
  return statements.length;
}

async function verifyIdentitySchema(connection) {
  // Identity synchronization is owned by the Node.js application.
  // Database triggers are intentionally not required for this schema.
  const requiredTables = ['staff_accounts','staff_account_contacts','teacher_school_memberships','parent_accounts','parent_account_contacts','parent_student_relationships'];
  const [tables] = await connection.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()");
  const tableSet = new Set(tables.map(r => r.TABLE_NAME));
  const [columns] = await connection.query("SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='teachers' AND COLUMN_NAME='staff_account_id') OR (TABLE_NAME='parent_profiles' AND COLUMN_NAME='parent_account_id') OR (TABLE_NAME='otp_sessions' AND COLUMN_NAME IN ('school_id','login_role','parent_account_id')))");
  const columnSet = new Set(columns.map(r => r.TABLE_NAME + '.' + r.COLUMN_NAME));
  const requiredColumns = ['teachers.staff_account_id','parent_profiles.parent_account_id','otp_sessions.school_id','otp_sessions.login_role','otp_sessions.parent_account_id'];
  const missing = [
    ...requiredTables.filter(x => !tableSet.has(x)).map(x => 'table ' + x),
    ...requiredColumns.filter(x => !columnSet.has(x)).map(x => 'column ' + x)
  ];
  if (missing.length) throw new Error('Identity schema is incomplete: ' + missing.join(', '));
}

async function runSqlChecks(connection, filePath, finalStatementIsInventory) {
  const source = await require('fs').promises.readFile(filePath, 'utf8');
  const statements = splitSqlStatements(source);
  const checkCount = finalStatementIsInventory ? Math.max(0, statements.length - 1) : statements.length;
  const failures = [];
  for (let i = 0; i < statements.length; i++) {
    const [rows] = await connection.query(statements[i]);
    if (i < checkCount && Array.isArray(rows) && rows.length) failures.push({ statement: i + 1, rows });
    if (finalStatementIsInventory && i === statements.length - 1) console.log('[MIGRATION] Post-migration row counts:', rows);
  }
  if (failures.length) {
    const error = new Error('Migration checks returned exception rows. Review the preflight/validation SQL before proceeding.');
    error.validationFailures = failures;
    throw error;
  }
}

async function runMigrationsIfNeeded() {
  if ((process.env.RUN_MIGRATIONS || 'false').toLowerCase() !== 'true') {
    console.log('[MIGRATION] Legacy startup migrations are disabled; use npm run migrate:status/plan/up.');
    return;
  }
  throw new Error('RUN_MIGRATIONS is retired. Review npm run migrate:plan, then use the controlled npm run migrate:up command with explicit migration approval flags. No legacy scripts were executed.');
  if (process.env.NODE_ENV === 'production' && (process.env.MIGRATE_ALLOW_PROD || '').toLowerCase() !== 'true') {
    throw new Error('Set MIGRATE_ALLOW_PROD=true after taking a database backup, or explicitly set RUN_MIGRATIONS=false.');
  }

  const fs = require('fs').promises;
  const path = require('path');
  const dir = path.join(__dirname, 'scripts');
  const migrationPool = mysql.createPool({ ...poolConfig, waitForConnections: true, connectionLimit: 1, queueLimit: 0, multipleStatements: false });
  let conn;
  try {
    conn = await migrationPool.getConnection();
    await conn.query('SELECT 1');
    await conn.query("CREATE TABLE IF NOT EXISTS migrations_history (name VARCHAR(255) NOT NULL PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
    const [historyColumns] = await conn.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='migrations_history'");
    if (!historyColumns.some(column => column.COLUMN_NAME === 'details')) {
      await conn.query('ALTER TABLE migrations_history ADD COLUMN details VARCHAR(500) NULL');
    }

    const baseFile = 'mysql_full_schema.sql';
    const basePath = path.join(dir, baseFile);
    const baseSql = await fs.readFile(basePath, 'utf8');
    const expectedTables = [...baseSql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[\x60]?([a-zA-Z0-9_]+)/gi)]
      .map(m => m[1]).filter(name => name !== 'migrations_history');
    if (!expectedTables.length) throw new Error('No CREATE TABLE definitions found in ' + baseFile);
    const [baseDone] = await conn.query('SELECT name FROM migrations_history WHERE name=?', [baseFile]);
    const [actualRows] = await conn.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME<>'migrations_history'");
    const actualTables = new Set(actualRows.map(r => r.TABLE_NAME));

    const baselineWasEstablishedNow = !baseDone.length;
    if (baselineWasEstablishedNow) {
      if (actualTables.size === 0) {
        console.log('[MIGRATION] Empty database: installing base schema.');
        const count = await executeSqlFile(conn, basePath);
        await conn.query('INSERT INTO migrations_history (name,details) VALUES (?,?)', [baseFile, count + ' SQL statements executed']);
      } else {
        const missing = expectedTables.filter(x => !actualTables.has(x));
        if (missing.length) throw new Error('Non-empty database is missing base tables: ' + missing.join(', ') + '. Base schema import was blocked.');
        await conn.query('INSERT INTO migrations_history (name,details) VALUES (?,?)', [baseFile, 'Existing complete base schema recognised; import skipped']);
        console.log('[MIGRATION] Existing base schema recognised; import skipped.');
      }
    } else {
      const missing = expectedTables.filter(x => !actualTables.has(x));
      if (missing.length) throw new Error('Base schema history exists but tables are missing: ' + missing.join(', '));
    }

    // The full schema intentionally excludes the optional sales-representative
    // commission subsystem. Provision its parent table and columns safely here,
    // then apply the two CREATE TABLE IF NOT EXISTS commission migrations below.
    await conn.query("CREATE TABLE IF NOT EXISTS sales_reps (rep_id VARCHAR(20) PRIMARY KEY, full_name VARCHAR(120) NOT NULL, phone VARCHAR(20) NULL, email VARCHAR(120) NULL, commission_type ENUM('percent','flat') NOT NULL DEFAULT 'percent', commission_value DECIMAL(10,2) NOT NULL DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
    const [salesRepColumns] = await conn.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sales_reps'");
    const salesRepColumnSet = new Set(salesRepColumns.map(row => row.COLUMN_NAME));
    if (!salesRepColumnSet.has('commission_type')) await conn.query("ALTER TABLE sales_reps ADD COLUMN commission_type ENUM('percent','flat') NOT NULL DEFAULT 'percent'");
    if (!salesRepColumnSet.has('commission_value')) await conn.query('ALTER TABLE sales_reps ADD COLUMN commission_value DECIMAL(10,2) NOT NULL DEFAULT 0');
    async function ensureColumn(tableName, columnName, definition) {
      const [found] = await conn.query(
        'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
        [tableName, columnName]
      );
      if (!found.length) {
        await conn.query('ALTER TABLE `' + tableName + '` ADD COLUMN `' + columnName + '` ' + definition);
        console.log('[MIGRATION] Added column:', tableName + '.' + columnName);
      }
    }
    await ensureColumn('schools', 'sales_rep_id', 'VARCHAR(20) NULL AFTER region');
    await ensureColumn('students', 'nemis_number', 'VARCHAR(20) NULL AFTER admission_number');
    await ensureColumn('teachers', 'push_subscription', 'JSON NULL AFTER subjects_taught');
    await ensureColumn('premium_bulk_payments', 'checkout_request_id', 'VARCHAR(100) NULL AFTER transaction_reference');
    await ensureColumn('payment_ledger', 'checkout_request_id', 'VARCHAR(100) NULL AFTER transaction_reference');
    await ensureColumn('payment_ledger', 'mpesa_receipt_number', 'VARCHAR(30) NULL AFTER checkout_request_id');
    const [paymentLedgerIndexes] = await conn.query(
      "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='payment_ledger' AND INDEX_NAME='idx_payment_ledger_checkout_status'"
    );
    if (!paymentLedgerIndexes.length) {
      await conn.query('ALTER TABLE payment_ledger ADD INDEX idx_payment_ledger_checkout_status (checkout_request_id, notes(32))');
    }

    // The current terms workflow is versionless: a headteacher accepts once.
    await conn.query("CREATE TABLE IF NOT EXISTS terms_acceptance (teacher_id VARCHAR(40) NOT NULL, accepted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, ip_address VARCHAR(45) NULL, PRIMARY KEY (teacher_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");

    // Preserve the existing dated and migration_*.sql upgrade files. On first
    // adoption, the full schema is the canonical baseline; optional commission
    // tables are the exception and are installed explicitly.
    const legacyFiles = (await fs.readdir(dir))
      .filter(name => name.endsWith('.sql') &&
        (/^\\d{4}/.test(name) || /^migration_/i.test(name) || /^zz_\\d{8}_/.test(name)) &&
        name !== baseFile && name !== '20261127_global_identity_memberships.sql' && name !== '20261201_move_teacher_identity_to_application.sql')
      .sort();

    // These files describe destructive transitions from superseded schemas.
    // The canonical full schema already contains their final structures.
    const supersededFiles = new Set([
      'migration_cbc.sql',
      '20260906_terms_one_time_acceptance.sql',
      '20260906_teacher_contact_role_scope.sql',
      '20260912_exam_results_sub_strand.sql',
      '2026_add_bursar_role.sql',
      'migration_add_role.sql',
      '20260724_add_email_to_teachers_and_otp_sessions.sql',
      '20260724_add_password_auth.sql',
      '20260801_add_marked_at_to_attendance.sql',
      '20260904_add_checkout_request_id_to_bulk_payments.sql',
      '20260906_otp_session_teacher.sql',
      '2026_add_campaign_contact.sql',
      '2026_add_class_rank.sql',
      '2026_add_nemis_number.sql',
      '2026_add_school_contact.sql',
      'migration_ads_message.sql',
      'migration_campaigns.sql',
      'migration_push.sql',
      'zz_20261126_add_school_admin_role.sql',
      'zz_20261126_parent_profile_fields.sql'
    ]);
    const safeBaselineFiles = new Set([
      '20260726_create_cbc_competencies.sql',
      '20260726_create_lesson_plans.sql',
      '20260727_add_mpesa_credentials.sql',
      '20260727_create_exam_sessions_and_sub_areas.sql',
      '20260728_core_features.sql',
      '20260728_premium_subscriptions.sql',
      '20260729_school_rubric.sql',
      '20260807_add_mpesa_callback_key.sql',
      '20260811_attendance_alert_dedup.sql',
      '20260904_headteacher_terms.sql',
      '20261211_homework_assignments.sql',
      '20261211_homework_media_expiry.sql',
      '20261211_parent_demo_access.sql',
      'migration_fees.sql',
      'migration_merchants.sql',
      'migration_settings.sql'
    ]);

    for (const file of legacyFiles) {
      const [alreadyApplied] = await conn.query('SELECT name FROM migrations_history WHERE name=?', [file]);
      if (alreadyApplied.length) continue;

      if (file === '2026_add_sales_rep.sql' || file === '2026_add_sales_rep_commission.sql') {
        await conn.query('INSERT INTO migrations_history (name,details) VALUES (?,?)', [file, 'Sales representative schema provisioned by the startup schema bootstrap']);
        continue;
      }
      if (supersededFiles.has(file)) {
        await conn.query('INSERT INTO migrations_history (name,details) VALUES (?,?)', [file, 'Superseded by the canonical schema and safe bootstrap; destructive legacy SQL was not replayed']);
        console.log('[MIGRATION] Superseded legacy migration safely skipped:', file);
        continue;
      }

      const commissionMigration = file === '2026_add_commission_payment_system.sql' || file === '2026_add_commission_wallet.sql';
      const competencySeed = file === '20260726_create_cbc_competencies.sql';
      if (baselineWasEstablishedNow && !commissionMigration && !competencySeed && !safeBaselineFiles.has(file)) {
        await conn.query('INSERT INTO migrations_history (name,details) VALUES (?,?)', [file, 'Superseded by the canonical full-schema baseline']);
        console.log('[MIGRATION] Historical migration covered by base schema:', file);
        continue;
      }
      console.log('[MIGRATION] Applying pending migration:', file);
      const count = await executeSqlFile(conn, path.join(dir, file));
      await conn.query('INSERT INTO migrations_history (name,details) VALUES (?,?)', [file, count + ' SQL statements executed']);
    }

    const identityFile = '20261127_global_identity_memberships.sql';
    const identityPath = path.join(dir, identityFile);
    const [identityDone] = await conn.query('SELECT name FROM migrations_history WHERE name=?', [identityFile]);
    if (identityDone.length) {
      await verifyIdentitySchema(conn);
      console.log('[MIGRATION] Previously applied identity migration verified.');
    } else {
      const [objects] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('staff_accounts','staff_account_contacts','teacher_school_memberships','parent_accounts','parent_account_contacts','parent_student_relationships')");
      const existingIdentityTables = Number(objects[0].n);

      if (existingIdentityTables === 6) {
        // Existing identity tables and data are validated independently of
        // database triggers. Identity synchronization is application-managed.
        console.log('[MIGRATION] Existing identity tables found; validating before reconciling migration history.');
        await runSqlChecks(conn, path.join(dir, 'validate_global_identity_migration.sql'), true);
        await verifyIdentitySchema(conn);
        await conn.query(
          'INSERT INTO migrations_history (name,details) VALUES (?,?)',
          [identityFile, 'Existing identity tables and data validated; migration history reconciled without database triggers']
        );
        console.log('[MIGRATION] Existing identity schema validated and history reconciled.');
      } else if (existingIdentityTables !== 0) {
        throw new Error(
          'Identity migration is genuinely incomplete (' +
          existingIdentityTables + '/6 required tables). No migration SQL was replayed. Complete or repair the missing identity tables before restarting.'
        );
      } else {
        const [teacherCount] = await conn.query('SELECT COUNT(*) AS n FROM teachers');
      const [parentCount] = await conn.query('SELECT COUNT(*) AS n FROM parent_profiles');
      if (Number(teacherCount[0].n) || Number(parentCount[0].n)) {
        console.log('[MIGRATION] Running read-only identity preflight checks.');
        await runSqlChecks(conn, path.join(dir, 'preflight_global_identity_migration.sql'), false);
      }

      console.log('[MIGRATION] Applying', identityFile);
      const count = await executeSqlFile(conn, identityPath);
      await runSqlChecks(conn, path.join(dir, 'validate_global_identity_migration.sql'), true);
      await verifyIdentitySchema(conn);
      await conn.query('INSERT INTO migrations_history (name,details) VALUES (?,?)', [identityFile, count + ' SQL statements executed; validation passed']);
      console.log('[MIGRATION] Identity migration applied and verified.');
      }
    }
    // Teacher identity and school membership are synchronized by lib/identity.js.
    // Verify existing records have matching accounts and memberships.
    const [identityGaps] = await conn.query(`
      SELECT COUNT(*) AS n
      FROM teachers t
      LEFT JOIN staff_accounts a ON a.staff_account_id = t.staff_account_id
      LEFT JOIN teacher_school_memberships m
        ON m.teacher_id = t.teacher_id
       AND m.school_id = t.school_id
       AND m.staff_account_id = t.staff_account_id
       AND m.role = t.role
      WHERE t.staff_account_id IS NULL
         OR a.staff_account_id IS NULL
         OR m.membership_id IS NULL
    `);
    if (Number(identityGaps[0].n) > 0) {
      throw new Error('Teacher identity validation failed: ' + identityGaps[0].n + ' teacher record(s) are missing a matching staff identity or school membership. Reconcile these records before restarting.');
    }

    // Database triggers have been removed and are not part of the runtime
    // schema contract. Teacher identity synchronization is handled by
    // lib/identity.js; do not inspect information_schema.TRIGGERS or execute
    // trigger-removal migration SQL during startup.
    const teacherIdentityMigration = '20261201_move_teacher_identity_to_application.sql';
    const [teacherIdentityDone] = await conn.query(
      'SELECT name FROM migrations_history WHERE name=?',
      [teacherIdentityMigration]
    );
    if (!teacherIdentityDone.length) {
      await conn.query(
        'INSERT INTO migrations_history (name,details) VALUES (?,?)',
        [teacherIdentityMigration, 'Database triggers are not used; teacher identity synchronization is application-managed']
      );
    }

    console.log('[MIGRATION] Database schema is up to date.');
  } catch (error) {
    console.error('[MIGRATION] Startup migration failed:', error);
    throw error;
  } finally {
    if (conn) conn.release();
    await migrationPool.end();
  }
}

// The HTTP listener starts normally; migrations are skipped unless explicitly enabled.

app.use((req, res, next) => {
  req.db = pool;
  next();
});

// Apply rate limiting to OTP routes
app.use('/api/teachers/request-otp', otpLimiter);
app.use('/api/parents/request-otp', otpLimiter);
app.use('/api/parents/premium-status', otpLimiter);
app.use('/api/merchants/request-otp', otpLimiter);
app.use('/api/merchants/register', otpLimiter);
app.use('/api/sales-rep/request-otp', otpLimiter);
app.use('/admin/api/request-otp', otpLimiter);
app.use('/admin/api/verify-otp', otpLimiter);

// Reusable auth middleware — verifies Bearer token from OTP session
async function authenticate(req, res, next) {
  const auth = (req.headers.authorization || '').trim();
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const sessionId = auth.split(' ')[1];
  const [rows] = await req.db.execute(
    'SELECT phone, verified, expires_at FROM otp_sessions WHERE session_id = ?',
    [sessionId]
  );
  if (rows.length === 0) return res.status(401).json({ error: 'Invalid session' });
  const sess = rows[0];
  if (!sess.verified || !sess.expires_at || new Date(sess.expires_at) <= new Date()) {
    return res.status(401).json({ error: 'Session expired' });
  }
  req.user = { phone: sess.phone };
  next();
}

app.use('/api/attendance', attendanceRoutes);
app.use('/api/teachers', teacherRoutes);
app.use('/api/school-head', schoolHeadRoutes);
app.use('/api/parents', parentRoutes);
app.use('/v1/payments', paymentRoutes);
app.use('/api/ads', adRoutes);
app.use('/api/assessments', assessmentRoutes);
app.use('/api/schools', schoolRoutes);
app.use('/api/merchants', merchantRoutes);

// Remove expired School Market image bytes even when no one opens the catalogue.
// The listing and its other product details are retained.
async function cleanupExpiredMarketImages() {
  try {
    await pool.execute(
      'UPDATE products SET image_data = NULL, image_mime = NULL WHERE image_data IS NOT NULL AND image_expires_at IS NOT NULL AND image_expires_at < CURDATE()'
    );
  } catch (error) {
    // The products table is created lazily when the marketplace is first used.
    if (!/doesn't exist|unknown column/i.test(error.message || '')) {
      console.error('[MARKET IMAGE EXPIRY] Cleanup failed:', error.message);
    }
  }
}
setTimeout(cleanupExpiredMarketImages, 60 * 1000);
setInterval(cleanupExpiredMarketImages, 60 * 60 * 1000);
app.use('/api/fees', feeRoutes);

// ─── ONE-TIME DEMO SEED ENDPOINT ─────────────────────────────────────────────
// Protected by SEED_SECRET env var. Hit once to populate demo data, then
// remove SEED_SECRET from the hosting environment to disable permanently.
app.post('/api/seed-demo', async (req, res) => {
  const secret = process.env.SEED_SECRET;
  if (!secret) return res.status(403).json({ error: 'SEED_SECRET not configured — seed disabled' });
  if (req.headers['x-seed-secret'] !== secret) return res.status(401).json({ error: 'Invalid seed secret' });

  const db = req.db;
  const { action, phone } = req.body || {};

  // ── UPDATE PHONE ──────────────────────────────────────────────
  // POST /api/seed-demo with body { "action": "fix-phone", "phone": "254725999521" }
  if (action === 'fix-phone') {
    if (!phone) return res.status(400).json({ error: 'phone required in body' });
    const oldPhone = '254712345678';
    await db.execute('UPDATE teachers SET phone = ? WHERE teacher_id = ?', [phone, 'TCHWX001']);
    await syncTeacherIdentity(db, 'TCHWX001');
    await db.execute('UPDATE parent_profiles SET parent_phone = ? WHERE parent_phone = ?', [phone, oldPhone]);
    await db.execute('UPDATE student_parent_map SET parent_phone = ? WHERE parent_phone = ?', [phone, oldPhone]);
    await db.execute('UPDATE payment_ledger SET parent_phone = ? WHERE parent_phone = ?', [phone, oldPhone]);
    await db.execute('UPDATE schools SET contact_phone = ? WHERE school_id = ?', [phone, 'DEM000001']);
    return res.json({ success: true, message: `Phone updated from ${oldPhone} to ${phone} across all tables` });
  }

  const DEMO_SCHOOL_ID = 'DEM000001';
  const DEMO_YEAR = 2026;
  const log = [];

  try {
    // School
    await db.execute(`INSERT IGNORE INTO schools
      (school_id, school_name, region, contact_name, contact_phone, contact_email)
      VALUES (?, 'Greenfield Academy', 'Nairobi', 'Jonathan Kiranga', '254712345678', 'jonathankiranga@gmail.com')`,
      [DEMO_SCHOOL_ID]);
    log.push('✓ School: Greenfield Academy');

    // Headteacher — you
    await db.execute(`INSERT IGNORE INTO teachers
      (teacher_id, full_name, phone, email, role, school_id)
      VALUES ('TCHWX001', 'Jonathan Kiranga', '254712345678', 'jonathankiranga@gmail.com', 'head', ?)`,
      [DEMO_SCHOOL_ID]);
    await syncTeacherIdentity(db, 'TCHWX001');
    log.push('✓ Headteacher: jonathankiranga@gmail.com');

    // Class teacher
    await db.execute(`INSERT IGNORE INTO teachers
      (teacher_id, full_name, phone, email, role, school_id)
      VALUES ('TCHWX002', 'Mary Wanjiku', '254722000001', 'mary.wanjiku@demo.com', 'teacher', ?)`,
      [DEMO_SCHOOL_ID]);
    await syncTeacherIdentity(db, 'TCHWX002');
    log.push('✓ Teacher: Mary Wanjiku');

    // Classes
    const classes = [
      ['Grade 1', 1], ['Grade 2', 2], ['Grade 3', 3],
      ['Grade 4', 4], ['Grade 5', 5], ['Grade 6', 6]
    ];
    for (const [name, rank] of classes) {
      await db.execute(`INSERT IGNORE INTO classes (school_id, class_name, level_name, academic_year, class_rank)
        VALUES (?, ?, ?, ?, ?)`, [DEMO_SCHOOL_ID, name, name, DEMO_YEAR, rank]);
    }
    const [classRows] = await db.execute('SELECT class_id, class_name FROM classes WHERE school_id = ?', [DEMO_SCHOOL_ID]);
    const classIds = {};
    classRows.forEach(c => { classIds[c.class_name] = c.class_id; });
    const grade4Id = classIds['Grade 4'];
    log.push('✓ Classes: Grade 1–6');

    // Students
    const students = [
      ['STU000001', 'Amina Hassan', 'Female'],
      ['STU000002', 'Brian Ochieng', 'Male'],
      ['STU000003', 'Cynthia Mwangi', 'Female'],
      ['STU000004', 'David Kamau', 'Male'],
      ['STU000005', 'Esther Njeri', 'Female'],
      ['STU000006', 'Francis Otieno', 'Male'],
      ['STU000007', 'Grace Akinyi', 'Female'],
      ['STU000008', 'Hassan Abdi', 'Male'],
      ['STU000009', 'Irene Waithera', 'Female'],
      ['STU000010', 'James Kariuki', 'Male'],
    ];
    for (const [id, name, gender] of students) {
      await db.execute(`INSERT IGNORE INTO students
        (student_id, full_name, class_id, school_id, gender, enrollment_status)
        VALUES (?, ?, ?, ?, ?, 'Active')`, [id, name, grade4Id, DEMO_SCHOOL_ID, gender]);
    }
    log.push(`✓ Students: ${students.length} in Grade 4`);

    // Parent — linked to Amina Hassan
    await db.execute(`INSERT IGNORE INTO parent_profiles
      (parent_phone, full_name, is_premium, premium_expires_at)
      VALUES ('254712345678', 'Jonathan Kiranga', TRUE, DATE_ADD(NOW(), INTERVAL 6 MONTH))`);
    await db.execute(`INSERT IGNORE INTO student_parent_map
      (student_id, parent_phone, relationship) VALUES ('STU000001', '254712345678', 'Parent')`);
    log.push('✓ Parent: 254712345678 (premium, linked to Amina Hassan)');

    // Learning areas
    const areas = ['English', 'Mathematics', 'Science and Technology', 'Social Studies', 'Kiswahili', 'Creative Arts'];
    for (const name of areas) {
      await db.execute(`INSERT IGNORE INTO learning_areas (school_id, level_name, area_name)
        VALUES (?, 'Grade 4', ?)`, [DEMO_SCHOOL_ID, name]);
    }
    const [areaRows] = await db.execute('SELECT area_id, area_name FROM learning_areas WHERE school_id = ?', [DEMO_SCHOOL_ID]);
    const areaIds = {};
    areaRows.forEach(a => { areaIds[a.area_name] = a.area_id; });
    log.push('✓ Learning areas: ' + areas.join(', '));

    // KICD strands + sub-strands (Learning Area → Strand → Sub-strand)
    const { seedStrands } = require('./lib/cbcSeedData');
    const strandRes = await seedStrands(db, DEMO_SCHOOL_ID);
    log.push(`✓ KICD strands seeded (${strandRes.strands_added} new, ${strandRes.sub_strands_added} sub-strands)`);

    // Sub-strands per Grade 4 learning area, used to scatter exam marks across the KICD ladder
    const [subStrandRows] = await db.execute(
      `SELECT ss.sub_strand_id, la.area_name
       FROM sub_strands ss
       JOIN strands st ON ss.strand_id = st.strand_id
       JOIN learning_areas la ON st.area_id = la.area_id
       WHERE la.school_id = ? AND la.level_name = 'Grade 4'
       ORDER BY la.area_name, st.strand_name, ss.sub_strand_name`, [DEMO_SCHOOL_ID]);
    const subStrandsByArea = {};
    for (const s of subStrandRows) {
      if (!subStrandsByArea[s.area_name]) subStrandsByArea[s.area_name] = [];
      subStrandsByArea[s.area_name].push(s.sub_strand_id);
    }
    log.push('✓ Sub-strands catalogued per learning area for exam results');

    // Exam session
    await db.execute(`INSERT IGNORE INTO exam_sessions
      (school_id, class_id, term, academic_year, exam_name, exam_type, status, created_by)
      VALUES (?, ?, 'Term 1', ?, 'End Term 1 2026', 'End Term', 'Closed', 'TCHWX001')`,
      [DEMO_SCHOOL_ID, grade4Id, DEMO_YEAR]);
    const [[sessionRow]] = await db.execute(
      `SELECT session_id FROM exam_sessions WHERE school_id = ? AND exam_name = 'End Term 1 2026' LIMIT 1`,
      [DEMO_SCHOOL_ID]);
    const sessionId = sessionRow?.session_id;
    log.push('✓ Exam session: End Term 1 2026');

    // Exam results — keyed by KICD sub-strand. Each area's 100 marks are split
    // across its sub-strands; students score deterministically by rank.
    if (sessionId) {
      const pctByRank = (idx) => 0.42 + idx * 0.05; // 0.42 → 0.87 across 10 students
      for (const [areaName, subIds] of Object.entries(subStrandsByArea)) {
        if (subIds.length === 0) continue;
        const outOfEach = Math.floor(100 / subIds.length);
        const outOfFirst = 100 - outOfEach * (subIds.length - 1);
        for (let rank = 0; rank < students.length; rank++) {
          const [studentId] = students[rank];
          const basePct = pctByRank(rank);
          subIds.forEach((subId, i) => {
            const outOf = i === 0 ? outOfFirst : outOfEach;
            const scored = Math.min(Math.round(outOf * basePct), outOf);
            const pct = outOf > 0 ? scored / outOf : 0;
            const level = pct >= 0.8 ? 'EE' : pct >= 0.6 ? 'ME' : pct >= 0.4 ? 'AE' : 'BE';
            db.execute(`INSERT IGNORE INTO exam_results
              (session_id, student_id, sub_strand_id, score, out_of, performance_level, entered_by)
              VALUES (?, ?, ?, ?, ?, ?, 'TCHWX002')`,
              [sessionId, studentId, subId, scored, outOf, level]).catch(err => console.error('[SEED]', err.message));
          });
        }
      }
    }
    log.push('✓ Exam results seeded for 10 students (KICD sub-strand marks, 100 per area)');

    // Attendance — last 5 weekdays
    // Ensure marked_at column exists (migration may not have run yet)
    try {
      await db.execute(`ALTER TABLE attendance_logs ADD COLUMN marked_at DATETIME NULL AFTER status`);
      log.push('✓ Migration: added marked_at column to attendance_logs');
    } catch (e) {
      if (e.code === 'ER_DUP_FIELDNAME' || e.message.includes('Duplicate column')) {
        log.push('✓ marked_at column already exists');
      } else {
        log.push(`⚠ marked_at migration skipped: ${e.message}`);
      }
    }

    const today = new Date();
    for (let d = 4; d >= 0; d--) {
      const date = new Date(today);
      date.setDate(today.getDate() - d);
      if (date.getDay() === 0 || date.getDay() === 6) continue;
      const dateStr = date.toISOString().split('T')[0];
      for (const [studentId] of students) {
        const status = Math.random() > 0.15 ? 'Present' : 'Absent';
        const markedAt = new Date(date);
        markedAt.setHours(7, 30 + Math.floor(Math.random() * 30), 0, 0);
        try {
          await db.execute(`INSERT IGNORE INTO attendance_logs
            (student_id, teacher_id, attendance_date, status, marked_at, synced_at)
            VALUES (?, 'TCHWX002', ?, ?, ?, NOW())`,
            [studentId, dateStr, status, markedAt]);
        } catch (e) {
          // marked_at column may not exist yet — fall back without it
          await db.execute(`INSERT IGNORE INTO attendance_logs
            (student_id, teacher_id, attendance_date, status, synced_at)
            VALUES (?, 'TCHWX002', ?, ?, NOW())`,
            [studentId, dateStr, status]);
        }
      }
    }
    log.push('✓ Attendance seeded for last 5 school days');
    // Fees
    const fees = [['Tuition Fee', 5000], ['Activity Fee', 500], ['Lunch Fee', 1500]];
    for (const [name, amount] of fees) {
      await db.execute(`INSERT IGNORE INTO fee_structures
        (school_id, fee_name, amount, term, academic_year) VALUES (?, ?, ?, 'Term 1', ?)`,
        [DEMO_SCHOOL_ID, name, amount, DEMO_YEAR]);
    }
    log.push('✓ Fee structures seeded');

    // Demo payment
    await db.execute(`INSERT IGNORE INTO payment_ledger
      (transaction_reference, amount, parent_phone, student_reference, payment_method, school_id, term, academic_year, logged_at)
      VALUES ('DEMO-PAY-001', 5000, '254712345678', 'STU000001', 'M-Pesa', ?, 'Term 1', ?, DATE_SUB(NOW(), INTERVAL 3 DAY))`,
      [DEMO_SCHOOL_ID, DEMO_YEAR]);
    log.push('✓ Demo payment: KSh 5,000 for Amina Hassan');

    // School terms
    await db.execute(`INSERT IGNORE INTO school_terms (school_id, term_name, start_date, end_date, academic_year)
      VALUES (?, 'Term 1', '2026-01-06', '2026-04-04', ?)`, [DEMO_SCHOOL_ID, DEMO_YEAR]);
    await db.execute(`INSERT IGNORE INTO school_terms (school_id, term_name, start_date, end_date, academic_year)
      VALUES (?, 'Term 2', '2026-05-04', '2026-08-07', ?)`, [DEMO_SCHOOL_ID, DEMO_YEAR]);
    await db.execute(`INSERT IGNORE INTO school_terms (school_id, term_name, start_date, end_date, academic_year)
      VALUES (?, 'Term 3', '2026-09-07', '2026-11-20', ?)`, [DEMO_SCHOOL_ID, DEMO_YEAR]);
    log.push('✓ School terms: Term 1, 2, 3 for 2026');

    // Rubric
    const rubric = [['EE',80,'Exceeding Expectations','#2E7D32'],['ME',60,'Meeting Expectations','#1565C0'],['AE',40,'Approaching Expectations','#E65100'],['BE',0,'Below Expectations','#C62828']];
    for (const [code, min, label, color] of rubric) {
      await db.execute(`INSERT IGNORE INTO school_rubric_config (school_id, level_code, min_percent, label, color)
        VALUES (?, ?, ?, ?, ?)`, [DEMO_SCHOOL_ID, code, min, label, color]);
    }
    log.push('✓ Rubric config seeded');

    return res.json({
      success: true,
      log,
      instructions: {
        school: 'Greenfield Academy',
        school_id: DEMO_SCHOOL_ID,
        headteacher_email: 'jonathankiranga@gmail.com',
        headteacher_phone: '254712345678',
        parent_phone: '254712345678',
        note: 'Remove SEED_SECRET from the hosting environment to disable this endpoint'
      }
    });
  } catch (err) {
    console.error('[SEED]', err.message);
    return res.status(500).json({ error: err.message, log });
  }
});
// ─── END SEED ENDPOINT ────────────────────────────────────────────────────────
app.use('/admin/api', adminApiRoutes);
app.use('/admin', adminRoutes);
app.use('/api/webpush', webpushRoutes);
app.use('/api/migrate', migrateRoutes);
app.use('/api/lesson-plans', lessonPlanRoutes);
app.use('/api/competencies', competencyRoutes);
app.use('/api/bazar-pay', bazarPayRoutes);
app.use('/api/exam-sessions', examSessionRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/sales-rep', salesRepRoutes);

// /health — instant liveness check. Responds immediately for hosting health checks
// detection works without waiting for a DB round-trip. Frontends poll this
// endpoint until they receive { status: 'ok' } before sending real requests.
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// /health/ready — deep readiness check (confirms DB is reachable too).
// Use this when you specifically need to verify the database is up.
app.get('/health/ready', async (req, res) => {
  try {
    await req.db.execute('SELECT 1');
    res.json({ status: 'ok', db: 'connected', timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('[HEALTH/READY]', err.message);
    res.status(503).json({ status: 'error', db: 'unavailable', timestamp: new Date().toISOString() });
  }
});

// Central error handler — keeps API responses consistent and never crashes the server
app.use((err, req, res, next) => {
  console.error('[UNHANDLED ROUTE ERROR]', req.method, req.originalUrl, err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
async function startServer() {
  await runMigrationsIfNeeded();
  startHomeworkExpiryCleanup(pool);
  app.listen(PORT, () => {
    console.log(`SMS Backend running on port ${PORT}`);
    console.log(`DB: ${poolConfig.host}:${poolConfig.port}/${poolConfig.database}`);
  });
}
startServer().catch(error => {
  console.error('[STARTUP] Server was not started because database initialisation failed:', error);
  process.exit(1);
});
