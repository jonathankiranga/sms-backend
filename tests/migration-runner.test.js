'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  splitSqlStatements,
  compareState,
  buildPoolConfig,
  assertMigrationSafety
} = require('../scripts/migrate');

test('SQL splitter preserves semicolons inside quoted strings and identifiers', () => {
  const sql = "INSERT INTO notes (body) VALUES ('one; two');\nUPDATE notes SET body = \"three; four\";";
  assert.deepEqual(splitSqlStatements(sql), [
    "INSERT INTO notes (body) VALUES ('one; two')",
    'UPDATE notes SET body = "three; four"'
  ]);
});

test('SQL splitter ignores comments and supports custom DELIMITER blocks', () => {
  const sql = "-- comment;\nDELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;";
  assert.deepEqual(splitSqlStatements(sql), [
    'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
    'SELECT 3'
  ]);
});

test('SQL splitter handles escaped quote characters', () => {
  assert.deepEqual(splitSqlStatements("INSERT INTO t VALUES ('it\\'s; ok'); SELECT 1;"), [
    "INSERT INTO t VALUES ('it\\'s; ok')",
    'SELECT 1'
  ]);
});

test('state comparison identifies pending migrations and checksum changes', () => {
  const registry = [
    { version: '20261219000100', file: '20261219000100_first.sql' },
    { version: '20261219000200', file: '20261219000200_second.sql' }
  ];
  const checksum = crypto.createHash('sha256').update('first').digest('hex');
  const checksums = new Map([[registry[0].file, checksum], [registry[1].file, crypto.createHash('sha256').update('second').digest('hex')]]);
  const result = compareState(registry, [
    { version: '20261219000100', filename: registry[0].file, checksum }
  ], file => checksums.get(file));
  assert.equal(result.pending.length, 1);
  assert.equal(result.pending[0].file, registry[1].file);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.unknown, []);
});

test('state comparison blocks modified applied files and unregistered applied versions', () => {
  const registry = [{ version: '20261219000100', file: '20261219000100_first.sql' }];
  const expectedChecksum = crypto.createHash('sha256').update('first').digest('hex');
  const result = compareState(registry, [
    { version: '20261219000100', filename: registry[0].file, checksum: 'wrong-checksum' },
    { version: '20261218000100', filename: '20261218000100_removed.sql', checksum: 'x' }
  ], () => expectedChecksum);
  assert.equal(result.changed.length, 1);
  assert.equal(result.unknown.length, 1);
});

test('database configuration rejects missing credentials and invalid ports', () => {
  assert.throws(() => buildPoolConfig({}), /Missing required database environment variable/);
  assert.throws(() => buildPoolConfig({
    DB_HOST: 'localhost', DB_PORT: '70000', DB_USER: 'u', DB_PASSWORD: 'p', DB_NAME: 'db'
  }), /Invalid database port/);
});

test('database configuration accepts the existing DB_* environment contract', () => {
  const config = buildPoolConfig({
    DB_HOST: 'localhost', DB_PORT: '3306', DB_USER: 'school', DB_PASSWORD: 'secret', DB_NAME: 'school_db',
    DB_SSL: 'false'
  });
  assert.equal(config.host, 'localhost');
  assert.equal(config.port, 3306);
  assert.equal(config.database, 'school_db');
  assert.equal(config.multipleStatements, false);
});

test('destructive migrations require an explicit manifest declaration and approval flag', () => {
  const item = { version: '20261219000300', file: '20261219000300_cleanup.sql' };
  assert.throws(
    () => assertMigrationSafety(item, 'DELETE FROM students'),
    /not explicitly marked destructive/
  );
  assert.throws(
    () => assertMigrationSafety({ ...item, destructive: true }, 'DELETE FROM students', {}),
    /MIGRATIONS_ALLOW_DESTRUCTIVE=true/
  );
  assert.equal(
    assertMigrationSafety({ ...item, destructive: true }, 'DELETE FROM students', { MIGRATIONS_ALLOW_DESTRUCTIVE: 'true' }),
    1
  );
  assert.equal(
    assertMigrationSafety(item, 'UPDATE students SET archived = 1 WHERE student_id = 2', {}),
    0
  );
});
