import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MaterialWorkspace } from '../../lib/pilot/materials.mjs';
import { makePng } from '../../scripts/build-fixtures.mjs';
async function setup() {
  const home = resolve('runtime-data/material-tests', randomUUID()); const sourceRoot = resolve(home, 'source'); await mkdir(resolve(sourceRoot, '漏油'), { recursive: true }); await mkdir(resolve(sourceRoot, '裂纹'), { recursive: true });
  await writeFile(resolve(sourceRoot, '漏油/group_999000.png'), makePng()); await writeFile(resolve(sourceRoot, '漏油/group_999000_mini.png'), makePng(1));
  await writeFile(resolve(sourceRoot, '裂纹/group_999000.png'), makePng());
  await writeFile(resolve(sourceRoot, 'group_999001.png'), makePng(2));
  const workspace = new MaterialWorkspace({ home: resolve(home, 'workspace'), options: async () => ({ categories: ['漏油', '裂纹', '部件形变'], variantsPerSource: 4 }), location: async (kind, id) => { if (id !== 'fixture') throw Error('LOCATION_NOT_CONFIGURED'); return { path: sourceRoot }; } });
  return { workspace, home };
}
test('materials scan is explicit, group-based and freezes four variants per selected original', async () => {
  const { workspace } = await setup(); await assert.rejects(workspace.scan({ locationId: 'fixture', confirmReadOnly: false }), /SOURCE_CONFIRMATION_REQUIRED/);
  const scan = await workspace.scan({ locationId: 'fixture', confirmReadOnly: true }); assert.equal(scan.selectedCandidates, 0); assert.equal(scan.variantsPerSource, 4);
  const group = scan.items.find((item) => item.filesInGroup === 2); assert.equal(group.category, '漏油'); assert.equal(group.plannedVariants, 4);
  const input = { groupId: group.groupId, sourceId: group.sourceId, category: '漏油', selected: true, operationId: 'one' };
  await assert.rejects(workspace.decide(scan.scanId, { ...input, category: '' }), /CATEGORY_CONFIRMATION_REQUIRED/);
  await workspace.decide(scan.scanId, input); await workspace.decide(scan.scanId, input);
  const page = await workspace.page(scan.scanId); assert.equal(page.selectedGroups, 1); assert.equal(page.selectedCandidates, 4); assert.equal(page.counts['漏油'], 4);
  const cracked = scan.items.find((item) => item.category === '裂纹');
  await workspace.decide(scan.scanId, { groupId: cracked.groupId, sourceId: cracked.sourceId, category: '裂纹', selected: true, operationId: 'two' });
  const crossPage = await workspace.page(scan.scanId); assert.equal(crossPage.selectedGroups, 2); assert.equal(crossPage.selectedCandidates, 8); assert.equal(crossPage.counts['裂纹'], 4);
  await assert.rejects(workspace.decide(scan.scanId, { ...input, selected: false }), /SOURCE_DECISION_CONFLICT/);
  await workspace.image(scan.scanId, group.sourceId);
  const empty = await workspace.scan({ locationId: 'fixture', confirmReadOnly: true });
  await assert.rejects(workspace.freeze({ scanId: empty.scanId, batchId: 'fixture-p6', archiveLocationId: 'fixture', confirmDestination: true, budgetsConfirmed: false }), /P6_CONFIRMATION_REQUIRED/);
  await assert.rejects(workspace.freeze({ scanId: empty.scanId, batchId: 'fixture-p6', archiveLocationId: 'fixture', confirmDestination: true, budgetsConfirmed: true }), /P6_SELECTION_REQUIRED/);
});
