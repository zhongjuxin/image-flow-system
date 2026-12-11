import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { recordHumanDecision } from '../../lib/pilot/vision/closeout.mjs';
import { makePng } from '../../scripts/build-fixtures.mjs';
const hash = (b) => createHash('sha256').update(b).digest('hex');
const api = await import('../../lib/pilot/vision/refinement.mjs').catch(() => ({}));

async function fixture() {
  const home = resolve('runtime-data/p4-refinement-tests', randomUUID()); await mkdir(home, { recursive: true });
  const previous = { sample_id: 'old-bolt', state: 'reviewed', source_sha256: hash(makePng()), output_sha256: hash(makePng(1)), instruction: '轻微退出', review: { verdict: 'pass', reason_code: 'MATCHES_INSTRUCTION' } };
  const bytes = Buffer.from(JSON.stringify(previous)); await writeFile(resolve(home, 'result.json'), bytes); await writeFile(resolve(home, 'source.png'), makePng()); await writeFile(resolve(home, 'output.png'), makePng(1));
  const scope = { id: 'bolt-visibility-v1', sourceSha256: previous.source_sha256, previousSampleId: previous.sample_id, previousOutputSha256: previous.output_sha256, previousResultSha256: hash(bytes), previousHumanOperationId: 'user-subtle', instruction: '适度退出并有正常查看可辨的间隙', maxGenerationRequests: 1, maxReviewRequests: 1, rule: { visibility: { required: true } } };
  return { home, scope };
}

test('refinement requires bound predecessor and explicit visibility feedback without overwriting old evidence', async () => {
  assert.equal(typeof api.assertRefinementEvidence, 'function'); const f = await fixture();
  await assert.rejects(api.assertRefinementEvidence({ scope: f.scope, previousDirectory: f.home }), /REFINEMENT_FEEDBACK_REQUIRED/);
  await recordHumanDecision({ sampleDirectory: f.home, decision: 'uncertain', actor: 'owner', reason: '缺陷不太明显', evidenceRef: 'user', operationId: 'user-subtle', expectedOutputSha256: f.scope.previousOutputSha256 });
  assert.equal(await api.assertRefinementEvidence({ scope: f.scope, previousDirectory: f.home }), true);
  for (const change of [{ previousResultSha256: '0'.repeat(64) }, { previousOutputSha256: '0'.repeat(64) }, { previousSampleId: 'other' }, { previousHumanOperationId: 'unrelated' }]) await assert.rejects(api.assertRefinementEvidence({ scope: { ...f.scope, ...change }, previousDirectory: f.home }), /REFINEMENT_EVIDENCE_CHANGED|REFINEMENT_FEEDBACK_REQUIRED/);
});

test('bolt refinement CLI is a fixed opt-in and blocks calls without key', () => {
  const cli = (args) => spawnSync(process.execPath, ['scripts/pilot-p4-sample.mjs', ...args], { encoding: 'utf8', env: { ...process.env, IMAGE_API_KEY: '', VISION_API_KEY: '' } });
  assert.equal(JSON.parse(cli(['--bolt-visibility']).stderr).error, 'P4_SAMPLE_CONFIRMATION_REQUIRED');
  assert.equal(JSON.parse(cli(['--bolt-visibility', '--confirm-real-call']).stderr).error, 'API_KEY_REQUIRED');
  for (const args of [['--bolt-visibility','--count','10'],['--bolt-visibility','--bolt-visibility']]) assert.equal(JSON.parse(cli(args).stderr).error, 'INVALID_ARGUMENT');
});

test('visibility sample approval has a new identity, bounded quota and distinct review rule', async () => {
  const config = JSON.parse(await readFile('config/pilot-p4-bolt-visibility.json', 'utf8'));
  assert.equal(config.approved, true); assert.notEqual(config.id, config.previousSampleId); assert.equal(config.maxGenerationRequests, 1); assert.equal(config.maxReviewRequests, 1);
  assert.equal(config.rule.visibility.required, true); assert.equal(config.batch_permitted, false);
  assert.match(config.instruction, /整图正常查看时/); assert.match(config.instruction, /不删除/); assert.equal(config.quotaApproval.operationIds[0], config.id); assert.equal(config.quotaApproval.additionalRequests, 1);
});
