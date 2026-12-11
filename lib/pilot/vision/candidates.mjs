import { readFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';

export async function currentCandidates(root) {
  const config = JSON.parse(await readFile(resolve(root, 'config/pilot-p4-candidates.json'), 'utf8'));
  if (config.schema_version !== '1.0' || config.batch_permitted !== false || !Array.isArray(config.candidates)) throw new Error('INVALID_CANDIDATES');
  const ids = new Set(); const categories = new Set();
  return config.candidates.map((item) => {
    const directory = resolve(root, item.directory); const rel = relative(resolve(root, 'runtime-data'), directory);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(item.id ?? '') || !item.category || ids.has(item.id) || categories.has(item.category) || !rel || rel.startsWith('..') || isAbsolute(rel) || !/^[a-f0-9]{64}$/.test(item.outputSha256 ?? '')) throw new Error('INVALID_CANDIDATES');
    ids.add(item.id); categories.add(item.category); return { ...item, directory };
  });
}
export function assertCandidate(item, evidence) {
  if (evidence.result.sample_id !== item.id || evidence.output.sha256 !== item.outputSha256) throw new Error('CANDIDATE_EVIDENCE_CHANGED');
}
