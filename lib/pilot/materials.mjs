import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, readdir, lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { root } from '../../scripts/common.mjs';
import { indexDataset, readIndexedImage } from './vision/dataset.mjs';
import { writeImmutableFile } from './immutable-file.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const id = (value) => { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) throw Error('INVALID_MATERIAL_ID'); return value; };
async function safeDirectory(path) { await mkdir(path, { recursive: true }); const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw Error('UNSAFE_MATERIAL_STORE'); }
export async function workspaceOptions() {
  const config = JSON.parse(await readFile(resolve(root, 'config/p6-workspace.json'), 'utf8'));
  const rules = JSON.parse(await readFile(resolve(root, 'config/data-one-rules.json'), 'utf8'));
  const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8'));
  const categories = Array.isArray(config.categories) && config.categories.length ? config.categories : policy.categories;
  return {
    sources: config.sources.map(({ id, label, path }) => ({ id, label, path })),
    archives: config.archives.map(({ id, label, path }) => ({ id, label, path })),
    categories,
    variantsPerSource: 4,
    ruleVersion: rules.version
  };
}
export async function configuredLocation(kind, locationId) {
  id(locationId); const config = JSON.parse(await readFile(resolve(root, 'config/p6-workspace.json'), 'utf8'));
  const value = config[kind]?.find((item) => item.id === locationId); if (!value) throw Error('LOCATION_NOT_CONFIGURED');
  return { ...value, path: resolve(root, value.path) };
}
export class MaterialWorkspace {
  constructor({ home = resolve(root, 'runtime-data/material-preparation'), options = workspaceOptions, location = configuredLocation } = {}) { this.home = home; this.options = options; this.location = location; }
  async db() {
    await safeDirectory(this.home); const path = resolve(this.home, 'selection.sqlite');
    try { if ((await lstat(path)).isSymbolicLink()) throw Error('UNSAFE_MATERIAL_STORE'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const db = new DatabaseSync(path); db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS scans(id TEXT PRIMARY KEY,location_id TEXT NOT NULL,fingerprint TEXT NOT NULL,source_root TEXT NOT NULL); CREATE TABLE IF NOT EXISTS decisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,operation_id TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,scan_id TEXT NOT NULL,group_id TEXT NOT NULL,data TEXT NOT NULL);'); return db;
  }
  async scan({ locationId, confirmReadOnly }) {
    if (confirmReadOnly !== true) throw Error('SOURCE_CONFIRMATION_REQUIRED');
    const location = await this.location('sources', locationId);
    let actual;
    try { const info = await lstat(location.path); if (!info.isDirectory() || info.isSymbolicLink()) throw Error('UNSAFE_SOURCE_DIRECTORY'); actual = await realpath(location.path); }
    catch (error) { if (error.code === 'ENOENT') throw Error('MATERIAL_UNAVAILABLE'); throw error; }
    const snapshot = await indexDataset({ sourceRoot: actual });
    const scanId = `scan-${randomUUID()}`; const bytes = Buffer.from(JSON.stringify(snapshot) + '\n'); const db = await this.db();
    try { await writeImmutableFile(resolve(this.home, `${scanId}.json`), bytes); db.prepare('INSERT INTO scans VALUES(?,?,?,?)').run(scanId, locationId, hash(bytes), actual); } finally { db.close(); }
    return this.page(scanId, {});
  }
  async snapshot(scanId) {
    id(scanId); const db = await this.db(); let record;
    try { record = db.prepare('SELECT * FROM scans WHERE id=?').get(scanId); } finally { db.close(); }
    if (!record) throw Error('MATERIAL_SCAN_NOT_FOUND');
    const path = resolve(this.home, `${scanId}.json`); const info = await lstat(path); if (info.isSymbolicLink() || !info.isFile()) throw Error('UNSAFE_MATERIAL_STORE');
    const bytes = await readFile(path); if (hash(bytes) !== record.fingerprint) throw Error('MATERIAL_SCAN_CHANGED');
    const snapshot = JSON.parse(bytes); if (snapshot.source_root !== record.source_root) throw Error('MATERIAL_SCAN_CHANGED'); return snapshot;
  }
  async protectedSources() {
    const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8'));
    const old = JSON.parse(await readFile(resolve(root, policy.snapshot), 'utf8'));
    const { currentCandidates } = await import('./vision/candidates.mjs'); const { readSampleEvidence } = await import('./vision/closeout.mjs');
    const usedHashes = new Set(); const priorUse = new Map();
    const mark = (sha, phase) => { if (!/^[a-f0-9]{64}$/.test(sha ?? '')) return; if (!priorUse.has(sha)) priorUse.set(sha, new Set()); priorUse.get(sha).add(phase); };
    for (const candidate of await currentCandidates(root)) { const evidence = await readSampleEvidence(candidate.directory); mark(evidence.source.sha256, 'P4'); }
    let runs = []; try { runs = await readdir(resolve(root, 'runtime-data/pilot'), { withFileTypes: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const entry of runs) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try {
        const contract = JSON.parse(await readFile(resolve(root, 'runtime-data/pilot', entry.name, 'single-contract.json'), 'utf8'));
        if (contract?.generation?.baseUrl === 'https://images.example/v1' || contract?.generation?.model === 'image-fixture') continue;
        const phase = /^p5-/i.test(entry.name) ? 'P5' : /^p4-/i.test(entry.name) ? 'P4' : /^p3-/i.test(entry.name) ? 'P3' : 'OTHER';
        mark(contract?.source?.sha256, phase);
        if (phase === 'P5') usedHashes.add(contract.source.sha256);
      } catch (error) { if (error.code !== 'ENOENT') continue; }
    }
    const usedNames = new Set(); const usedGroupIds = new Set();
    for (const source of old.sources) if (usedHashes.has(source.sha256)) { usedGroupIds.add(source.source_group_id); if (source.identity?.group) usedNames.add(source.identity.group); }
    const referenceHashes = new Set(old.references.map((reference) => reference.sha256));
    const known = new Map(old.sources.map((source) => [source.sha256, source.source_group_id]));
    return { usedHashes, usedNames, usedGroupIds, referenceHashes, known, priorUse };
  }
  async groups(scanId) {
    const snapshot = await this.snapshot(scanId); const options = await this.options(); const protectedSet = await this.protectedSources();
    const db = await this.db(); let decisions;
    try { decisions = db.prepare('SELECT group_id,data FROM decisions d WHERE scan_id=? AND seq=(SELECT MAX(seq) FROM decisions WHERE scan_id=d.scan_id AND group_id=d.group_id)').all(scanId); } finally { db.close(); }
    const chosen = new Map(decisions.map((row) => [row.group_id, JSON.parse(row.data)])); const map = new Map();
    for (const source of snapshot.sources) { if (!map.has(source.source_group_id)) map.set(source.source_group_id, []); map.get(source.source_group_id).push(source); }
    const groups = [];
    for (const [familyId, sources] of map) {
      const inScope = sources.filter((source) => options.categories.includes(source.category));
      if (!inScope.length) continue;
      const previousGroups = [...new Set(sources.map((source) => protectedSet.known.get(source.sha256)).filter(Boolean))];
      const previousName = sources.map((source) => source.identity?.group).find(Boolean);
      const group = previousGroups.length === 1 ? previousGroups[0] : `family-${hash(previousName ? `original-group:${previousName}` : sources.map((source) => source.sha256).sort().join(':'))}`;
      const blocked = previousGroups.length > 1 || previousGroups.some((item) => protectedSet.usedGroupIds.has(item)) || sources.some((source) => protectedSet.usedHashes.has(source.sha256) || protectedSet.usedNames.has(source.identity?.group) || protectedSet.referenceHashes.has(source.sha256));
      const priorPhases = [...new Set(sources.flatMap((source) => [...(protectedSet.priorUse.get(source.sha256) ?? [])]))].sort();
      const categories = options.categories.filter((category) => inScope.some((source) => source.category === category));
      for (const category of categories) {
        const categorySources = inScope.filter((source) => source.category === category);
        const valid = categorySources.filter((source) => source.validation === 'valid_png').sort((a, b) => Number(a.identity?.crop === 'mini') - Number(b.identity?.crop === 'mini'));
        const decisionKey = `${familyId}|${category}`; const current = chosen.get(decisionKey) ?? null;
        groups.push({ groupId: decisionKey, canonicalGroup: group, category, source: valid.find((source) => source.id === current?.sourceId) ?? valid[0] ?? null, sources: categorySources, blocked, priorPhases, decision: current });
      }
    }
    return { snapshot, groups };
  }
  async page(scanId, { cursor = '', limit = 12, category = '' } = {}) {
    if (!/^\d*$/.test(cursor) || !Number.isInteger(limit) || limit < 1 || limit > 50) throw Error('INVALID_MATERIAL_PAGE');
    const options = await this.options(); const variants = options.variantsPerSource;
    const { snapshot, groups } = await this.groups(scanId); const filtered = category ? groups.filter((group) => group.category === category) : groups;
    const start = Number(cursor || 0); const items = filtered.slice(start, start + limit).map((group) => ({ groupId: group.groupId, canonicalGroup: group.canonicalGroup, category: group.category, sourceId: group.source?.id ?? null, name: group.source?.relative_path ?? '不支持的PNG', originalPath: group.source?.path ?? null, sha256: group.source?.sha256 ?? null, filesInGroup: group.sources.length, priorPhases: group.priorPhases, blocked: group.blocked || !group.source, decision: group.decision, plannedVariants: variants, imageUrl: group.source ? `/api/pilot/materials/${scanId}/images/${group.source.id}` : null }));
    const selected = groups.filter((group) => group.decision?.selected && !group.blocked && group.source);
    const available = groups.filter((group) => group.source && !group.blocked);
    const counts = {}; const groupCounts = {};
    for (const group of selected) { groupCounts[group.category] = (groupCounts[group.category] ?? 0) + 1; counts[group.category] = (counts[group.category] ?? 0) + variants; }
    return { scanId, datasetId: snapshot.dataset_id, sourceRoot: snapshot.source_root, directoryItems: snapshot.sources.length, groups: groups.length, families: new Set(groups.map((group) => group.canonicalGroup)).size, availableFamilies: new Set(available.map((group) => group.canonicalGroup)).size, availableGroups: groups.filter((group) => group.source && !group.blocked).length, selectedGroups: selected.length, selectedCandidates: selected.length * variants, variantsPerSource: variants, counts, groupCounts, items, nextCursor: start + limit < filtered.length ? String(start + limit) : null, total: filtered.length, no_external_calls: true };
  }
  async decide(scanId, input) {
    const { groupId, sourceId, category, selected, operationId } = input;
    if (typeof selected !== 'boolean' || !/^[A-Za-z0-9_-]{1,100}$/.test(operationId ?? '')) throw Error('INVALID_SOURCE_DECISION');
    const options = await this.options();
    if (selected && !options.categories.includes(category)) throw Error('CATEGORY_CONFIRMATION_REQUIRED');
    if (!selected && category !== '' && !options.categories.includes(category)) throw Error('CATEGORY_CONFIRMATION_REQUIRED');
    const { groups } = await this.groups(scanId); const group = groups.find((row) => row.groupId === groupId); const source = group?.sources.find((row) => row.id === sourceId && row.validation === 'valid_png');
    if (!group || !source || group.blocked || category !== group.category) throw Error('SOURCE_GROUP_NOT_SELECTABLE');
    const value = { groupId, sourceId, category: group.category, variants: options.variantsPerSource, selected }; const fingerprint = hash(JSON.stringify(value)); const db = await this.db();
    try { const previous = db.prepare('SELECT fingerprint FROM decisions WHERE operation_id=?').get(operationId); if (previous) { if (previous.fingerprint !== fingerprint) throw Error('SOURCE_DECISION_CONFLICT'); return value; } db.prepare('INSERT INTO decisions(operation_id,fingerprint,scan_id,group_id,data) VALUES(?,?,?,?,?)').run(operationId, fingerprint, scanId, groupId, JSON.stringify(value)); return value; } finally { db.close(); }
  }
  async image(scanId, sourceId) { id(sourceId); const snapshot = await this.snapshot(scanId); const row = snapshot.sources.find((source) => source.id === sourceId); if (!row) throw Error('SOURCE_NOT_FOUND'); return readIndexedImage(row); }
  async freeze({ scanId, batchId, archiveLocationId, confirmDestination, budgetsConfirmed }) {
    if (confirmDestination !== true || budgetsConfirmed !== true) throw Error('P6_CONFIRMATION_REQUIRED');
    const options = await this.options(); await this.location('archives', archiveLocationId);
    const { snapshot, groups } = await this.groups(scanId);
    const selected = groups.filter((group) => group.decision?.selected && !group.blocked && group.source);
    if (!selected.length) throw Error('P6_SELECTION_REQUIRED');
    const selections = selected.map((group) => ({ source: { ...group.source, category: group.category, source_group_id: group.canonicalGroup, path: group.source.path, root: group.source.root, prior_phases: group.priorPhases }, variants: options.variantsPerSource }));
    const { prepareBatchManifest } = await import('./batches.mjs');
    const policy = JSON.parse(await readFile(resolve(root, 'config/pilot-single.json'), 'utf8')); const rules = JSON.parse(await readFile(resolve(root, 'config/data-one-rules.json'), 'utf8')); const generation = JSON.parse(await readFile(resolve(root, policy.generationConfig), 'utf8'));
    return prepareBatchManifest({ id: batchId, phase: 'P6', selections, generation, policy, rules: { ...rules, source_root: snapshot.source_root }, snapshot, acceptance: { confirmed: true, archiveLocationId, budgetsConfirmed: true }, protectedBindings: false });
  }
}
