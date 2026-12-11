import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
function cli(args) { return spawnSync(process.execPath, ['scripts/pilot-p4-human.mjs', ...args], { encoding: 'utf8' }); }

test('human decision CLI refuses missing reasons, unknown cases and broad approval switches', () => {
  for (const args of [[], ['--approve-all'], ['--case', '../escape', '--decision', 'approve', '--reason', 'ok', '--sha256', 'a'.repeat(64)], ['--case', 'p4-crack-000313-v1', '--decision', 'approve', '--sha256', 'a'.repeat(64)]]) {
    const result = cli(args); assert.equal(result.status, 2); assert.equal(JSON.parse(result.stderr).error, 'INVALID_ARGUMENT');
  }
});
