'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(ROOT, 'migrations');
const MANIFEST_PATH = path.join(MIGRATIONS_DIR, 'manifest.json');
const LOCK_NAME = 'sms_backend_schema_migrations';
const TABLE = 'schema_migrations';

function loadManifest() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.migrations)) {
    throw new Error('migrations/manifest.json must contain version: 1 and a migrations array.');
  }
  const seenVersions = new Set();
  const seenFiles = new Set();
  for (const item of manifest.migrations) {
    if (!item || !/^\d{14}$/.test(item.version) ||
        typeof item.file !== 'string' ||
        !item.file.startsWith(item.version + '_') ||
        !/^[0-9]{14}_[a-z0-9_]+\.sql$/.test(item.file)) {
      throw new Error('Invalid migration manifest entry. Use a 14-digit timestamp and a matching SQL filename.');
    }
    if (seenVersions.has(item.version) || seenFiles.has(item.file)) {
      throw new Error('Duplicate migration version or filename: ' + item.version + ' / ' + item.file);
    }
    seenVersions.add(item.version);
    seenFiles.add(item.file);
    const absolute = path.resolve(MIGRATIONS_DIR, item.file);
    if (!absolute.startsWith(MIGRATIONS_DIR + path.sep) || !fs.existsSync(absolute)) {
      throw new Error('Registered migration file is missing or outside migrations/: ' + item.file);
    }
  }
  manifest.migrations.sort((a, b) => a.version.localeCompare(b.version));
  return manifest;
}

function checksumFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function splitSqlStatements(source) {
  const statements = [];
  let delimiter = ';', buffer = '', quote = null, blockComment = false;
  for (const line of source.split(/\r?\n/)) {
    if (!quote && !blockComment) {
      const directive = line.match(/^\s*DELIMITER\s+(\S+)\s*$/i);
      if (directive) { delimiter = directive[1]; continue; }
    }
    let lineComment = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i], next = line[i + 1];
      if (lineComment) continue;
      if (blockComment) {
        if (ch === '*' && next === '/') { i++; blockComment = false; }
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
        lineComment = true; i++; continue;
      }
      if (ch === '#') { lineComment = true; continue; }
      if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
      if (ch === "'" || ch === '"' || ch === '\`') { quote = ch; buffer += ch; continue; }
      if (line.startsWith(delimiter, i)) {
        if (buffer.trim()) statements.push(buffer.trim());
        buffer = ''; i += delimiter.length - 1; continue;
      }
      buffer += ch;
    }
    if (buffer) buffer += '\n';
  }
  if (buffer.trim()) statements.push(buffer.trim());
  return statements;
}

function buildPoolConfig(env = process.env) {
  const ssl = String(env.DB_SSL || 'false').toLowerCase();
  if (!['true', 'false'].includes(ssl)) throw new Error('DB_SSL must be true or false.');
  const common = { ssl: ssl === 'true' ? (env.DB_SSL_CA ? { ca: env.DB_SSL_CA, minVersion: 'TLSv1.2' } : { minVersion: 'TLSv1.2' }) : false };
  let config;
  if (env.DATABASE_URL) {
    const url = new URL(env.DATABASE_URL);
    const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (!url.hostname || !url.port || !url.username || !url.password || !database) {
      throw new Error('DATABASE_URL must include host, port, username, password and database.');
    }
    config = { host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database };
  } else {
    for (const key of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']) {
      if (!env[key]) throw new Error('Missing required database environment variable: ' + key);
    }
    config = { host: env.DB_HOST, port: Number(env.DB_PORT), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME };
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Invalid database port.');
  return { ...config, ...common, waitForConnections: true, connectionLimit: 1, queueLimit: 0, multipleStatements: false };
}

async function tableExists(connection, tableName) {
  const [rows] = await connection.execute(
    'SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [tableName]
  );
  return Number(rows[0].count) > 0;
}

async function readApplied(connection) {
  if (!(await tableExists(connection, TABLE))) return [];
  const [rows] = await connection.query(
    'SELECT version, filename, checksum, applied_at, execution_ms FROM schema_migrations ORDER BY version'
  );
  return rows;
}

function compareState(registry, applied, checksumForFile = file => checksumFile(path.join(MIGRATIONS_DIR, file))) {
  const registeredByVersion = new Map(registry.map(item => [item.version, item]));
  const appliedByVersion = new Map(applied.map(item => [String(item.version), item]));
  const pending = [];
  const changed = [];
  const unknown = [];
  for (const item of registry) {
    const checksum = checksumForFile(item.file);
    const old = appliedByVersion.get(item.version);
    if (!old) pending.push({ ...item, checksum });
    else if (old.filename !== item.file || old.checksum !== checksum) {
      changed.push({ version: item.version, file: item.file, appliedFile: old.filename });
    }
  }
  for (const old of applied) {
    if (!registeredByVersion.has(String(old.version))) unknown.push(old);
  }
  return { pending, changed, unknown };
}

async function ensureHistoryTable(connection) {
  await connection.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (' +
    'version CHAR(14) NOT NULL PRIMARY KEY,' +
    'filename VARCHAR(190) NOT NULL,' +
    'checksum CHAR(64) NOT NULL,' +
    'applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
    'execution_ms INT UNSIGNED NOT NULL DEFAULT 0' +
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
  );
}

function assertMigrationSafety(item, source, env = process.env) {
  const statements = splitSqlStatements(source);
  const destructivePatterns = [
    /^DROP\s+(?:TABLE|DATABASE|SCHEMA)\b/i,
    /^TRUNCATE\b/i,
    /^DELETE\s+FROM\b/i,
    /^REPLACE\s+INTO\b/i,
    /^ALTER\s+TABLE\b[\s\S]*?\bDROP\s+(?:COLUMN|INDEX|KEY|FOREIGN|PRIMARY)\b/i,
    /^UPDATE\s+[^;]+\s+SET\b[\s\S]*$/i
  ];
  const destructive = statements.filter(statement => destructivePatterns.some(pattern => {
    if (!pattern.test(statement)) return false;
    if (/^UPDATE\b/i.test(statement) && /\bWHERE\b/i.test(statement)) return false;
    return true;
  }));
  if (destructive.length && item.destructive !== true) {
    throw new Error('Migration ' + item.file + ' contains destructive SQL but is not explicitly marked destructive in manifest.json.');
  }
  if (destructive.length && env.MIGRATIONS_ALLOW_DESTRUCTIVE !== 'true') {
    throw new Error('Migration ' + item.file + ' requires MIGRATIONS_ALLOW_DESTRUCTIVE=true after explicit review and backup.');
  }
  return destructive.length;
}

async function run(command, options = {}) {
  if (!['status', 'plan', 'up'].includes(command)) {
    throw new Error('Usage: node scripts/migrate.js <status|plan|up>');
  }
  const registry = loadManifest();
  const pool = mysql.createPool(options.poolConfig || buildPoolConfig());
  let connection;
  let lockAcquired = false;
  try {
    connection = await pool.getConnection();
    await connection.query('SELECT 1');
    const [versionRows] = await connection.query('SELECT VERSION() AS version');
    console.log('[MIGRATIONS] Database:', versionRows[0].version);
    const legacyExists = await tableExists(connection, 'migrations_history');
    if (legacyExists) {
      const [legacyRows] = await connection.query('SELECT COUNT(*) AS count FROM migrations_history');
      console.log('[MIGRATIONS] Legacy migrations_history entries:', Number(legacyRows[0].count));
    } else {
      console.log('[MIGRATIONS] Legacy migrations_history table: not present');
    }
    const applied = await readApplied(connection);
    let state = compareState(registry.migrations, applied);
    if (state.changed.length || state.unknown.length) {
      throw new Error('Migration history integrity check failed. Changed registered files or unknown applied versions were found; inspect before proceeding.');
    }
    console.log('[MIGRATIONS] Applied:', applied.length, 'Pending:', state.pending.length);
    for (const item of state.pending) console.log('  PENDING', item.version, item.file, item.checksum);
    for (const item of applied) console.log('  APPLIED ', item.version, item.filename, item.applied_at);
    if (command !== 'up') return { ...state, applied };

    if (state.pending.length === 0) {
      console.log('[MIGRATIONS] Nothing to apply; database was not modified.');
      return { ...state, applied };
    }
    if (process.env.NODE_ENV === 'production' && process.env.MIGRATIONS_ALLOW_PROD !== 'true') {
      throw new Error('Production migration execution requires MIGRATIONS_ALLOW_PROD=true after a verified backup.');
    }
    if (process.env.MIGRATIONS_ALLOW_APPLY !== 'true') {
      throw new Error('Migration execution requires MIGRATIONS_ALLOW_APPLY=true. Use "plan" first.');
    }
    const [lockRows] = await connection.query('SELECT GET_LOCK(?, 10) AS acquired', [LOCK_NAME]);
    lockAcquired = Number(lockRows[0].acquired) === 1;
    if (!lockAcquired) throw new Error('Could not acquire the database migration lock. Another migration process may be running.');

    await ensureHistoryTable(connection);
    const afterLockApplied = await readApplied(connection);
    state = compareState(registry.migrations, afterLockApplied);
    if (state.changed.length || state.unknown.length) throw new Error('Migration history changed while waiting for the lock; aborting.');
    for (const item of state.pending) {
      const filePath = path.join(MIGRATIONS_DIR, item.file);
      const source = fs.readFileSync(filePath, 'utf8');
      assertMigrationSafety(item, source);
      const statements = splitSqlStatements(source);
      if (!statements.length) throw new Error('Migration contains no SQL statements: ' + item.file);
      const started = Date.now();
      console.log('[MIGRATIONS] Applying', item.version, item.file);
      for (let index = 0; index < statements.length; index++) {
        try { await connection.query(statements[index]); }
        catch (error) {
          error.message = 'Migration ' + item.file + ', statement ' + (index + 1) + '/' + statements.length + ': ' + error.message;
          throw error;
        }
      }
      await connection.execute(
        'INSERT INTO schema_migrations (version, filename, checksum, execution_ms) VALUES (?, ?, ?, ?)',
        [item.version, item.file, item.checksum, Date.now() - started]
      );
      console.log('[MIGRATIONS] Applied', item.file);
    }
    return { ...compareState(registry.migrations, await readApplied(connection)), applied: await readApplied(connection) };
  } finally {
    if (connection && lockAcquired) {
      try { await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]); }
      catch (error) { console.error('[MIGRATIONS] Could not release advisory lock:', error.message); }
    }
    if (connection) connection.release();
    await pool.end();
  }
}

if (require.main === module) {
  const command = process.argv[2] || 'status';
  run(command).catch(error => {
    console.error('[MIGRATIONS] ERROR:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { loadManifest, checksumFile, splitSqlStatements, buildPoolConfig, compareState, assertMigrationSafety, run };
