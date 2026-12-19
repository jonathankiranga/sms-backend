'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testsDirectory = path.join(__dirname, '..', 'tests');
const testFiles = fs.readdirSync(testsDirectory)
  .filter(name => name.endsWith('.test.js'))
  .sort()
  .map(name => path.join(testsDirectory, name));

if (testFiles.length === 0) {
  console.error('No *.test.js files found in tests/.');
  process.exit(1);
}

console.log(`Running ${testFiles.length} test files with Node ${process.version}`);
const result = spawnSync(
  process.execPath,
  ['--test', ...process.argv.slice(2), ...testFiles],
  { stdio: 'inherit', cwd: path.join(__dirname, '..') }
);

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
