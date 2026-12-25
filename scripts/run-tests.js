'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function run(args) {
  execFileSync(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

console.log('==> 1/2 Running scripts/selftest.js');
run([path.join(ROOT, 'scripts', 'selftest.js')]);

console.log('==> 2/2 Running cloud setlist & request sync unit tests');
run(['--test', path.join(ROOT, 'tests', 'cloud-sync.test.js')]);
