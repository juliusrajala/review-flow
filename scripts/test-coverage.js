const { spawnSync } = require('node:child_process');
const { mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');

const coverage = join(__dirname, '..', '.fallow', 'coverage');
rmSync(coverage, { recursive: true, force: true });
mkdirSync(coverage, { recursive: true });
const result = spawnSync(process.execPath, ['--test'], {
  cwd: join(__dirname, '..'),
  env: { ...process.env, NODE_V8_COVERAGE: coverage },
  stdio: 'inherit'
});
if (result.error) throw result.error;
if (result.status !== 0) {
  console.error(`Tests failed with exit code ${result.status ?? 'unknown'}.`);
  process.exitCode = result.status ?? 1;
}
