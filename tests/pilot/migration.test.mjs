import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PilotLedger } from '../../lib/pilot/ledger.mjs';
import { buildPilotTasks } from '../../lib/pilot/tasks.mjs';

async function legacy({ conflict = false, running = false } = {}) {
  const directory = resolve('runtime-data/p1-tests', randomUUID()); await mkdir(directory, { recursive: true });
  const path = resolve(directory, 'ledger.sqlite'); const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE run(id INTEGER PRIMARY KEY,mode TEXT NOT NULL DEFAULT 'simulation_only' CHECK(mode='simulation_only'),max_requests INTEGER NOT NULL DEFAULT 1000,budget INTEGER NOT NULL DEFAULT 1000000,unit_reserve INTEGER NOT NULL DEFAULT 1,request_count INTEGER NOT NULL DEFAULT 0,reserved INTEGER NOT NULL DEFAULT 0,settled INTEGER NOT NULL DEFAULT 0,paused INTEGER NOT NULL DEFAULT 0,owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0,config_hash TEXT);
    INSERT INTO run(id) VALUES(1);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE attempts(id TEXT PRIMARY KEY,task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),state TEXT NOT NULL,job TEXT,request_count INTEGER NOT NULL DEFAULT 0,reserved INTEGER NOT NULL DEFAULT 0,settled INTEGER NOT NULL DEFAULT 0,accepted INTEGER NOT NULL DEFAULT 0,error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    PRAGMA user_version=2;
  `);
  const tasks = await buildPilotTasks({ count: 2 });
  const insert = db.prepare('INSERT INTO tasks VALUES(?,?,?,?)');
  for (const task of tasks) insert.run(task.task_id, 'old-fingerprint', JSON.stringify(task), Date.now());
  db.prepare("INSERT INTO attempts(id,task_id,state,request_count,reserved,created_at,updated_at) VALUES(?,?,'unknown',1,17,?,?)").run(`attempt-${tasks[0].task_id}`, tasks[0].task_id, Date.now(), Date.now());
  db.prepare("INSERT INTO attempts(id,task_id,state,created_at,updated_at) VALUES(?,?,'queued',?,?)").run(`attempt-${tasks[1].task_id}`, tasks[1].task_id, Date.now(), Date.now());
  db.exec('UPDATE run SET request_count=1,reserved=17');
  if (conflict) { const task = { ...tasks[0], task_id: 'source-conflict', source_sha256: 'f'.repeat(64) }; insert.run(task.task_id, 'another-fingerprint', JSON.stringify(task), Date.now()); }
  if (running) db.prepare('UPDATE run SET owner=?,lease_until=?').run('active-v2-worker', Date.now() + 60000);
  db.close(); return { path, tasks };
}

test('v2 migration preserves submitted identity, request totals and uncertain reservations', async (t) => {
  const { path, tasks } = await legacy();
  const migrated = new PilotLedger(path); t.after(() => migrated.close());
  const accepted = migrated.getAttempt(`attempt-${tasks[0].task_id}`);
  const queued = migrated.getAttempt(`attempt-${tasks[1].task_id}`);
  assert.equal(accepted.idempotencyKey, `pilot-attempt-${tasks[0].task_id}`);
  assert.notEqual(queued.idempotencyKey, `pilot-attempt-${tasks[1].task_id}`);
  assert.equal(accepted.state, 'unknown'); assert.equal(accepted.reserved_micros, 17);
  assert.equal(migrated.stats().requestCount, 1); assert.equal(migrated.stats().reservedMicros, 17);
  const reopened = new PilotLedger(path); t.after(() => reopened.close());
  assert.equal(reopened.getAttempt(accepted.attempt_id).run_id, accepted.run_id);
  assert.equal(reopened.getAttempt(queued.attempt_id).idempotencyKey, queued.idempotencyKey);
});

test('legacy conflicting source metadata rolls back schema migration without rewriting history', async () => {
  const { path } = await legacy({ conflict: true });
  assert.throws(() => new PilotLedger(path), /SOURCE_CONFLICT_MIGRATION/);
  const db = new DatabaseSync(path); try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 3);
    assert.equal(db.prepare('PRAGMA table_info(attempts)').all().some((column) => column.name === 'idempotency_key'), false);
    assert.equal(db.prepare('SELECT reserved FROM run').get().reserved, 17);
  } finally { db.close(); }
});

test('v3 migration preserves artifact, review, export references and stable submission identity', async (t) => {
  const { PilotRunner } = await import('../../lib/pilot/runner.mjs'); const { FakeImageProvider } = await import('../../lib/pilot/providers/fake.mjs');
  const directory = resolve('runtime-data/p2-tests', randomUUID()); await mkdir(directory, { recursive: true }); const path = resolve(directory, 'ledger.sqlite');
  const initial = new PilotLedger(path); initial.register(await buildPilotTasks({ count: 1 }));
  await new PilotRunner({ ledger: initial, provider: new FakeImageProvider(), runDirectory: directory }).runAll();
  const artifact = initial.pageArtifacts().items[0]; const before = initial.getAttempt(artifact.attempt_id);
  initial.review({ artifactId: artifact.artifact_id, revision: 1, decision: 'approve', actor: 'owner', reason: 'fixture', operationId: randomUUID() }); initial.freezeExport('legacy-frozen'); initial.close();
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;
    CREATE TABLE old_attempts(id TEXT PRIMARY KEY,task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),state TEXT NOT NULL,job TEXT,request_count INTEGER NOT NULL DEFAULT 0,reserved INTEGER NOT NULL DEFAULT 0,settled INTEGER NOT NULL DEFAULT 0,accepted INTEGER NOT NULL DEFAULT 0,error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,run_uuid TEXT,attempt_no INTEGER NOT NULL DEFAULT 1,idempotency_key TEXT);
    INSERT INTO old_attempts SELECT id,task_id,state,job,request_count,reserved,settled,accepted,error,created_at,updated_at,run_uuid,attempt_no,idempotency_key FROM attempts;
    DROP TABLE attempts; ALTER TABLE old_attempts RENAME TO attempts;
    CREATE UNIQUE INDEX attempts_identity_uq ON attempts(run_uuid,task_id,attempt_no); CREATE UNIQUE INDEX attempts_key_uq ON attempts(idempotency_key);
    DROP TABLE lifecycle_operations; PRAGMA user_version=3; COMMIT;`); db.close();
  const migrated = new PilotLedger(path); t.after(() => migrated.close());
  assert.deepEqual(migrated.getAttempt(before.attempt_id), before); assert.equal(migrated.artifact(artifact.artifact_id).revision, 2); assert.equal(migrated.exportPage('legacy-frozen')[0].artifact_id, artifact.artifact_id);
  const check = new DatabaseSync(path); try { assert.equal(check.prepare('PRAGMA user_version').get().user_version, 6); assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []); } finally { check.close(); }
  migrated.review({ artifactId: artifact.artifact_id, revision: 2, decision: 'redo', actor: 'owner', reason: 'new attempt', operationId: randomUUID() });
  const next = migrated.redo({ taskId: artifact.task_id, instruction: 'New instruction', actor: 'owner', reason: 'retry', operationId: randomUUID() }); assert.equal(next.attempt_no, 2); assert.notEqual(next.idempotencyKey, before.idempotencyKey);
});

test('v4 billing migration keeps run identity and rolls back when a legacy worker is active', async (t) => {
  const directory = resolve('runtime-data/p3-tests', randomUUID()); await mkdir(directory, { recursive: true }); const path = resolve(directory, 'ledger.sqlite');
  const initial = new PilotLedger(path); const tasks = await buildPilotTasks({ count: 1 }); initial.register(tasks); const before = initial.createAttempt(tasks[0]); initial.close();
  const legacy = new DatabaseSync(path); legacy.exec('DROP TABLE costs; DROP TABLE billing; PRAGMA user_version=4;'); legacy.prepare('UPDATE run SET owner=?,lease_until=?').run('v4-executor', Date.now() + 60000); legacy.close();
  assert.throws(() => new PilotLedger(path), /RUN_BUSY_MIGRATION/);
  const check = new DatabaseSync(path); assert.equal(check.prepare('PRAGMA user_version').get().user_version, 4); assert.equal(check.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name='billing'").get().c, 0); check.exec('UPDATE run SET owner=NULL,lease_until=0'); check.close();
  const migrated = new PilotLedger(path); t.after(() => migrated.close()); assert.deepEqual(migrated.getAttempt(before.attempt_id), before);
  migrated.configure({ maxRequests: 1, budgetMicros: 100, unitReserveMicros: 100 }); migrated.configureBilling({ currency: 'USD', priceMicros: 100, priceSource: 'fixture' });
  const validation = new DatabaseSync(path); try { assert.equal(validation.prepare('PRAGMA user_version').get().user_version, 6); assert.deepEqual(validation.prepare('PRAGMA foreign_key_check').all(), []); } finally { validation.close(); }
});

test('active legacy workers block migration until safely stopped', async () => {
  const { path } = await legacy({ running: true });
  assert.throws(() => new PilotLedger(path), /RUN_BUSY_MIGRATION/);
  const db = new DatabaseSync(path); try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(db.prepare('SELECT owner FROM run').get().owner, 'active-v2-worker');
  } finally { db.close(); }
});
