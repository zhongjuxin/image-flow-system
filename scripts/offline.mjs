import { randomUUID } from 'node:crypto';
import { openOfflineRun } from '../lib/offline-pipeline.mjs';

const [command, suppliedId, ...args] = process.argv.slice(2);
const commands = new Set(['init', 'status', 'approve', 'simulate', 'resume', 'review', 'redo', 'export', 'demo']);
let run;
try {
  if (!commands.has(command)) throw new Error('INVALID_COMMAND');
  const id = suppliedId ?? (command === 'demo' ? `demo-${randomUUID()}` : null);
  if (!id) throw new Error('RUN_ID_REQUIRED');
  const expectedArgs = { init: 0, status: 0, approve: 2, simulate: 2, resume: 0, review: 4, redo: 2, export: 0, demo: 0 };
  if (args.length !== expectedArgs[command]) throw new Error('INVALID_ARGUMENTS');
  run = await openOfflineRun(id, { create: ['init', 'demo'].includes(command) });
  let result;
  if (command === 'init') result = await run.initialize();
  if (command === 'status') result = { snapshot: run.ledger.snapshot(), recovery: run.ledger.recoveryPlan() };
  if (command === 'approve') result = run.ledger.approveAttempt(args[0], args[1]);
  if (command === 'simulate') result = await run.simulate(args[0], args[1]);
  if (command === 'resume') result = await run.resume();
  if (command === 'review') result = run.review(args[0], args[1], args[2], args[3]);
  if (command === 'redo') result = run.ledger.createAttempt(args[0], args[1]);
  if (command === 'export') result = await run.export();
  if (command === 'demo') {
    await run.initialize();
    const snapshot = run.ledger.snapshot();
    if (snapshot.attempts.some((row) => row.status !== 'awaiting_approval')) throw new Error('DEMO_ALREADY_STARTED');
    const tasks = snapshot.tasks;
    const scenarios = ['normal', 'download-failed', 'response-lost'];
    for (let index = 0; index < tasks.length; index++) {
      const attempt = snapshot.attempts.find((row) => row.task_id === tasks[index].task_id);
      run.ledger.approveAttempt(attempt.attempt_id, 'automated-simulation-operator');
      await run.simulate(tasks[index].task_id, scenarios[index]);
    }
    run.ledger.close();
    run = await openOfflineRun(id, { create: false });
    const recovered = await run.resume();
    const artifacts = run.ledger.snapshot().artifacts;
    run.review(artifacts[0].artifact_id, 'approve', 'automated-simulation-reviewer', 'Fixture path verification, not human image quality acceptance');
    run.review(artifacts[1].artifact_id, 'reject', 'automated-simulation-reviewer', 'Fixture rejection path verification');
    const exported = await run.export();
    result = { run_id: id, directory: run.directory, export_directory: exported.directory, exported_count: exported.count,
      reserved_requests: run.ledger.snapshot().usage.reserved_requests, recovered_downloads: recovered.saved,
      unknown_count: run.ledger.snapshot().attempts.filter((row) => row.status === 'unknown').length,
      real_generated_image_count: 0, training_eligible: false, automated_review_only: true };
  }
  console.log(JSON.stringify({ ...result, mode: 'simulation_only', api_call_permitted: false }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ mode: 'simulation_only', api_call_permitted: false, error: /^[A-Z_]+$/.test(error.message) ? error.message : 'OFFLINE_OPERATION_FAILED' }));
  process.exitCode = 1;
} finally { run?.ledger.close(); }
