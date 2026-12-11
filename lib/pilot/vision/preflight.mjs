import { realpath, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readIndexedImage } from './dataset.mjs';

function fail(code) { throw new Error(code); }
export async function prepareCalibrationMaterials({ config, index, rules }) {
  if (index?.dataset_id !== config?.datasetId || !Array.isArray(index?.sources) || !Array.isArray(config?.cases)) fail('CALIBRATION_SOURCE_CHANGED');
  if (typeof rules?.source_root !== 'string' || typeof index.source_root !== 'string' || resolve(rules.source_root) !== resolve(index.source_root)) fail('CALIBRATION_SOURCE_CHANGED');
  let root;
  try {
    root = await realpath(rules.source_root);
    if (!(await lstat(root)).isDirectory()) fail('MATERIAL_ROOT_UNAVAILABLE');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code) || error.message === 'MATERIAL_ROOT_UNAVAILABLE') fail('MATERIAL_ROOT_UNAVAILABLE');
    fail('MATERIAL_ROOT_UNREADABLE');
  }
  async function load(selected) {
    const source = index.sources.find((row) => row.id === selected?.sourceId);
    if (!source || source.sha256 !== selected.sourceSha256 || source.category !== selected.category || typeof source.root !== 'string' || resolve(source.root) !== resolve(rules.source_root)) fail('CALIBRATION_SOURCE_CHANGED');
    try { return { item: selected, source, bytes: await readIndexedImage({ ...source, root }) }; }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) fail('MATERIAL_FILE_MISSING');
      if (error.code === 'EACCES' || error.code === 'EPERM') fail('MATERIAL_FILE_UNREADABLE');
      if (['MATERIAL_CHANGED', 'MATERIAL_TOO_LARGE', 'MATERIAL_PATH_ESCAPE'].includes(error.message)) throw error;
      fail('MATERIAL_IMAGE_INVALID');
    }
  }
  const materials = [];
  for (const item of config.cases) materials.push(await load(item));
  const negative = await load(config.negativeControl);
  return { materials, negativeSource: negative.source, negativeBytes: negative.bytes };
}

const SAFE_ERRORS = new Set([
  'INVALID_ARGUMENT', 'CALIBRATION_CONFIRMATION_REQUIRED', 'API_KEY_REQUIRED',
  'CALIBRATION_NOT_APPROVED', 'CALIBRATION_SOURCE_CHANGED', 'CALIBRATION_RULES_CHANGED',
  'CALIBRATION_POLICY_CHANGED', 'CALIBRATION_CONTROL_UNKNOWN', 'CALIBRATION_CONTROL_NOT_PASSED',
  'CALIBRATION_EVIDENCE_CHANGED', 'MATERIAL_ROOT_UNAVAILABLE', 'MATERIAL_ROOT_UNREADABLE',
  'MATERIAL_FILE_MISSING', 'MATERIAL_FILE_UNREADABLE', 'MATERIAL_CHANGED', 'MATERIAL_IMAGE_INVALID',
  'MATERIAL_TOO_LARGE', 'MATERIAL_PATH_ESCAPE', 'UNSAFE_CALIBRATION_DIRECTORY',
  'VISION_REQUEST_CAP', 'VISION_POLICY_CHANGED', 'REQUEST_CAP_REACHED', 'PROBE_CONFIG_CHANGED',
  'DNS_LOOKUP_FAILED', 'DNS_TIMEOUT', 'UNSAFE_ADDRESS', 'URL_NOT_ALLOWED', 'RETRY_NOT_APPROVED', 'RETRY_PREDECESSOR_EVIDENCE_CONFLICT', 'RETRY_PREDECESSOR_NOT_UNKNOWN',
]);
const PHASES = new Set(['arguments', 'configuration', 'materials', 'credentials', 'network', 'execute', 'report']);
export function calibrationFailure(error, phase) {
  return {
    error: SAFE_ERRORS.has(error?.message) ? error.message : 'P4_CLOSEOUT_FAILED',
    phase: PHASES.has(phase) ? phase : 'unknown',
    external_calls_started: ['arguments', 'configuration', 'materials', 'credentials', 'network'].includes(phase) ? false : null,
    batch_permitted: false, auto_approve: false,
  };
}
