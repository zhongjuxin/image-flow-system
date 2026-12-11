import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { root } from './common.mjs';
import { recordHumanDecision, readSampleEvidence } from '../lib/pilot/vision/closeout.mjs';
import { currentCandidates, assertCandidate } from '../lib/pilot/vision/candidates.mjs';
import { selectCalibrationAttempt } from '../lib/pilot/vision/retry.mjs';

try {
  const argv = process.argv.slice(2); const input = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]; if (!['--case', '--decision', '--reason', '--sha256'].includes(key) || input[key] || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('INVALID_ARGUMENT'); input[key] = argv[i + 1];
  }
  if (Object.keys(input).length !== 4 || !/^[A-Za-z0-9_-]{1,100}$/.test(input['--case']) || !['approve', 'reject', 'uncertain'].includes(input['--decision']) || !input['--reason'].trim() || !/^[a-f0-9]{64}$/.test(input['--sha256'])) throw new Error('INVALID_ARGUMENT');
  const config = JSON.parse(await readFile(resolve(root, 'config/pilot-p4-calibration.json'), 'utf8'));
  const retries = JSON.parse(await readFile(resolve(root, 'config/pilot-p4-retries.json'), 'utf8'));
  const approval = [...retries.approvals, ...(retries.recoveries ?? []), ...(retries.quotaRecoveries ?? [])].find((row) => row.retryId === input['--case']);
  const candidate = (await currentCandidates(root)).find((row) => row.id === input['--case'] || row.caseId === input['--case']);
  let sampleDirectory;
  if (candidate) { sampleDirectory = candidate.directory; assertCandidate(candidate, await readSampleEvidence(sampleDirectory)); }
  else {
    const selected = config.cases.find((row) => row.id === (approval?.previousSampleId ?? input['--case'])); if (!selected) throw new Error('INVALID_ARGUMENT');
    const attempt = await selectCalibrationAttempt({ home: resolve(root, 'runtime-data/p4-calibration', config.id, selected.id), policy: selected, approval, probeHome: resolve(root, 'runtime-data/pilot-real') });
    sampleDirectory = attempt.directory;
  }
  const result = await recordHumanDecision({ sampleDirectory, decision: input['--decision'], actor: 'local-owner', reason: input['--reason'], evidenceRef: 'local-cli-explicit-human-decision', operationId: randomUUID(), expectedOutputSha256: input['--sha256'] });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  const code = ['INVALID_ARGUMENT', 'SAMPLE_NOT_REVIEWED', 'SAMPLE_EVIDENCE_CHANGED'].includes(error.message) ? error.message : 'HUMAN_DECISION_FAILED'; console.error(JSON.stringify({ error: code, training_use_authorized: false })); process.exitCode = 2;
}
