import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const module = await import('../../lib/pilot/planning.mjs').catch(() => ({}));

test('folder planning produces bounded variants with source-level split and explicit draft rights', async () => {
  assert.equal(typeof module.planFolder, 'function', 'Missing local folder planner');
  const result = await module.planFolder({ inputRoot: resolve('examples/images'), variantsPerSource: 3, maxTasks: 9, scenarioId: 'background-change-v1' });
  assert.equal(result.tasks.length, 9); assert.equal(result.sources, 3);
  assert.equal(new Set(result.tasks.map((row) => row.task_id)).size, 9);
  assert.equal(result.api_call_permitted, false);
  assert.equal(result.planning_mode, 'approved_template_not_ai_analysis');
  const groups = new Map();
  for (const row of result.tasks) {
    if (groups.has(row.source_group_id)) assert.equal(groups.get(row.source_group_id), row.split);
    groups.set(row.source_group_id, row.split);
    assert.equal(row.rights.external_upload_authorized, false);
    assert.equal(row.rights.training_use_authorized, false);
  }
  assert.equal(new Set(result.tasks.slice(0, 3).map((row) => row.instruction)).size, 3);
  assert.ok(result.tasks.every((row) => row.source_path.startsWith('examples/images/')));
});

test('local import plans are ledger compatible and duplicate content is only planned once', async () => {
  const { makePng } = await import('../../scripts/build-fixtures.mjs');
  const { validateTask } = await import('../../lib/pilot/tasks.mjs');
  const dir = resolve('runtime-data/pilot-inputs', `planning-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, '原图.png'), makePng(0));
  await writeFile(resolve(dir, 'copy.png'), makePng(0));
  const plan = await module.planFolder({ inputRoot: dir, variantsPerSource: 3, maxTasks: 300, scenarioId: 'background-change-v1' });
  assert.equal(plan.sources, 1); assert.equal(plan.tasks.length, 3);
  for (const row of plan.tasks) assert.doesNotThrow(() => validateTask(row));
});

test('planner rejects unapproved roots, unknown scenarios and excessive expansion', async () => {
  assert.equal(typeof module.planFolder, 'function', 'Missing local folder planner');
  await assert.rejects(module.planFolder({ inputRoot: resolve('config'), variantsPerSource: 3, maxTasks: 9, scenarioId: 'background-change-v1' }), /INPUT_ROOT_NOT_ALLOWED/);
  await assert.rejects(module.planFolder({ inputRoot: resolve('examples/images'), variantsPerSource: 4, maxTasks: 12, scenarioId: 'background-change-v1' }), /INVALID_VARIANT_COUNT/);
  await assert.rejects(module.planFolder({ inputRoot: resolve('examples/images'), variantsPerSource: 3, maxTasks: 9, scenarioId: 'unknown' }), /UNKNOWN_SCENARIO/);
});
