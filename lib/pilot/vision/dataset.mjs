import { readdir, lstat, readFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute, basename, extname, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { inspectPng } from '../../files.mjs';
import { imageLimits } from '../tasks.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const categoryName = (value) => ({ 部件变形: '部件形变' }[value] ?? value);
const markers = { loosing_bolt: '螺栓松动', missing_bolt: '螺栓缺失', peeling_paint: '油漆剥落', oil_leak: '漏油', loosing_cable_duct: '线缆风管松动', crack: '裂纹', component_deformation: '部件形变', square_hole_lock_untightened: '方孔锁未锁紧' };
const inside = (base, path) => { const rel = relative(base, path); return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel); };
function identity(name) { const match = /group[ _]*(\d+)(_mini)?/i.exec(name); return match ? { group: match[1], crop: match[2] ? 'mini' : 'full' } : { group: null, crop: null }; }

async function scan(root, kind) {
  const base = await realpath(root); const entries = [];
  async function walk(directory) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('MATERIAL_SYMLINK');
      if (entry.isDirectory()) { await walk(path); continue; }
      if (!entry.isFile() || extname(path).toLowerCase() !== '.png') continue;
      const info = await lstat(path); if (info.size > imageLimits.max_input_bytes) throw new Error('MATERIAL_TOO_LARGE');
      const bytes = await readFile(path); const sha256 = hash(bytes); let metadata; let validation = 'valid_png';
      try { metadata = inspectPng(bytes, imageLimits); } catch { validation = 'unsupported_or_invalid_png'; }
      const relativePath = relative(base, path).split('\\').join('/');
      entries.push({ id: `${kind}-${hash(relativePath).slice(0, 24)}`, path, root: base, relative_path: relativePath, name: basename(path), category: categoryName(basename(dirname(path))), identity: identity(basename(path)), sha256, source_group_id: `sha256-${sha256}`, bytes: info.size, width: metadata?.width ?? null, height: metadata?.height ?? null, validation, pairing_confirmed: false });
    }
  }
  await walk(base); return entries;
}

export async function indexDataset({ sourceRoot, referenceRoot = null }) {
  const sources = await scan(sourceRoot, 'source'); const references = referenceRoot ? await scan(referenceRoot, 'reference') : [];
  const parents = sources.map((_, index) => index);
  const find = (index) => { while (parents[index] !== index) { parents[index] = parents[parents[index]]; index = parents[index]; } return index; };
  const groups = new Map(); const hashes = new Map();
  sources.forEach((source, index) => {
    for (const [map, key] of [[groups, source.identity.group], [hashes, source.sha256]]) {
      if (!key) continue;
      if (map.has(key)) parents[find(index)] = find(map.get(key)); else map.set(key, index);
    }
  });
  const members = new Map();
  sources.forEach((source, index) => { const key = find(index); if (!members.has(key)) members.set(key, []); members.get(key).push(source.id); });
  sources.forEach((source, index) => { source.source_group_id = `family-${hash(members.get(find(index)).sort().join(':'))}`; });
  for (const row of references) {
    const marker = Object.entries(markers).find(([key]) => row.name.toLowerCase().includes(key));
    const candidates = row.identity.group ? sources.filter((source) => source.identity.group === row.identity.group && source.identity.crop === row.identity.crop) : [];
    const same = candidates.filter((source) => source.category === row.category);
    const conflict = Boolean(marker && marker[1] !== row.category);
    row.filename_category = marker?.[1] ?? null;
    row.pair_status = conflict ? 'category_conflict' : same.length === 1 ? 'filename_candidate' : same.length > 1 ? 'ambiguous' : candidates.length ? 'cross_category_candidate' : 'unmatched';
    row.source_id = row.pair_status === 'filename_candidate' ? same[0].id : null;
    row.candidate_source_ids = candidates.map((source) => source.id);
    row.instruction = null;
    row.human_label = { decision: 'approve', provenance: 'user_reported_accepted', independently_verified: false };
  }
  const categories = [...new Set(sources.map((source) => source.category))].sort();
  const pairCounts = Object.fromEntries([...new Set(references.map((row) => row.pair_status))].sort().map((status) => [status, references.filter((row) => row.pair_status === status).length]));
  const fingerprint = { pairing_version: 'data-one-v2', sources: sources.map(({ relative_path, sha256, source_group_id }) => ({ relative_path, sha256, source_group_id })), references: references.map(({ relative_path, sha256, pair_status, source_id }) => ({ relative_path, sha256, pair_status, source_id })) };
  return { schema_version: '1.0', dataset_id: hash(JSON.stringify(fingerprint)), source_root: resolve(sourceRoot), reference_root: referenceRoot ? resolve(referenceRoot) : null, sources, references, categories: categories.map((category) => ({ category, sources: sources.filter((row) => row.category === category).length, references: references.filter((row) => row.category === category).length })), summary: { sources: sources.length, unique_sources: new Set(sources.map((row) => row.sha256)).size, references: references.length, pairing: pairCounts }, batch_permitted: false, external_upload_authorized: false, training_eligible: false };
}

export async function readIndexedImage(row) {
  const base = await realpath(row.root); const path = await realpath(row.path);
  if (!inside(base, path)) throw new Error('MATERIAL_PATH_ESCAPE');
  const info = await lstat(path); if (!info.isFile() || info.size > imageLimits.max_input_bytes) throw new Error('MATERIAL_TOO_LARGE');
  const bytes = await readFile(path); if (hash(bytes) !== row.sha256 || bytes.length !== row.bytes) throw new Error('MATERIAL_CHANGED');
  inspectPng(bytes, imageLimits); return bytes;
}

export function selectCalibration(index, { maxSources = 3 } = {}) {
  if (!Number.isSafeInteger(maxSources) || maxSources < 1 || maxSources > 8) throw new Error('INVALID_CALIBRATION_LIMIT');
  const items = []; const seen = new Set();
  for (const category of index.categories) {
    const candidates = index.references.filter((row) => row.category === category.category && row.pair_status === 'filename_candidate' && row.validation === 'valid_png');
    for (const reference of candidates) {
      const source = index.sources.find((row) => row.id === reference.source_id);
      if (!source || source.validation !== 'valid_png' || seen.has(source.source_group_id)) continue;
      items.push({ category: category.category, source_id: source.id, reference_id: reference.id, pairing_confirmed: false, instruction: null }); seen.add(source.source_group_id); break;
    }
    if (items.length >= maxSources) break;
  }
  return { dataset_id: index.dataset_id, items, batch_permitted: false, instruction_execution_evaluable: false, false_accept_rate_evaluable: false, note: 'Filename candidates require human confirmation; historical prompts are unknown.' };
}
