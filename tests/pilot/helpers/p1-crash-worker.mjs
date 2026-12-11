import { mkdir, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PilotLedger } from '../../../lib/pilot/ledger.mjs';
import { buildPilotTasks } from '../../../lib/pilot/tasks.mjs';
import { FakeImageProvider } from '../../../lib/pilot/providers/fake.mjs';

const [scenario, directory] = process.argv.slice(2);
const ledger = new PilotLedger(resolve(directory, 'ledger.sqlite'));
const task = (await buildPilotTasks({ count: 1 }))[0]; ledger.register([task]);
ledger.configure({ maxRequests: 1, budgetMicros: 1, unitReserveMicros: 1 });
const lease = ledger.acquireRun(`child-${process.pid}`, { leaseMs: 1500 });
const attempt = ledger.createAttempt(task, lease); ledger.reserveSubmission(attempt.attempt_id, lease);
if (scenario === 'partial-stage') {
  const provider = new FakeImageProvider(); const job = await provider.submit({ attemptId: attempt.attempt_id, idempotencyKey: attempt.idempotencyKey });
  ledger.updateAttempt(attempt.attempt_id, { state: 'submitted', job, accepted: true }, lease);
  ledger.updateAttempt(attempt.attempt_id, { state: 'generated' }, lease);
  await mkdir(resolve(directory, 'outputs/.staging'), { recursive: true });
  const handle = await open(resolve(directory, 'outputs/.staging', `${attempt.attempt_id}.part`), 'wx');
  await handle.writeFile((await provider.download(job)).subarray(0, 25)); await handle.sync(); await handle.close();
}
process.send({ ready: true, attempt, waitUntil: Date.now() + 1600 });
setInterval(() => {}, 1000);
