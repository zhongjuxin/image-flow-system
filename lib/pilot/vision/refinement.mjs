import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { currentHumanDecision, readSampleEvidence } from './closeout.mjs';

export async function assertRefinementEvidence({ scope, previousDirectory }) {
  const bytes = await readFile(resolve(previousDirectory, 'result.json'));
  const evidence = await readSampleEvidence(previousDirectory);
  if (createHash('sha256').update(bytes).digest('hex') !== scope.previousResultSha256 || evidence.result.sample_id !== scope.previousSampleId || evidence.source.sha256 !== scope.sourceSha256 || evidence.output.sha256 !== scope.previousOutputSha256) throw new Error('REFINEMENT_EVIDENCE_CHANGED');
  const human = await currentHumanDecision(previousDirectory);
  if (!human || !['uncertain', 'reject'].includes(human.decision) || human.operation_id !== scope.previousHumanOperationId) throw new Error('REFINEMENT_FEEDBACK_REQUIRED');
  if (scope.maxGenerationRequests !== 1 || scope.maxReviewRequests !== 1 || scope.id === scope.previousSampleId || scope.rule?.visibility?.required !== true) throw new Error('REFINEMENT_NOT_APPROVED');
  return true;
}
