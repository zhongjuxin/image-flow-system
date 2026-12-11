import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openOfflineRun } from './offline-pipeline.mjs';
import { root } from '../scripts/common.mjs';
import { PilotService } from './pilot/service.mjs';
import { handlePilotRequest } from './pilot/server.mjs';

const mode = { mode: 'simulation_only', api_call_permitted: false, training_eligible: false };
function hostPath(id, exportId) { return `runtime-data/simulation/${id}/exports/${basename(exportId)}`; }
function fail(code, status = 400) { throw Object.assign(new Error(code), { status }); }
function fields(value, allowed, required = allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key)) || required.some((key) => !Object.hasOwn(value, key))) fail('INVALID_FIELDS');
}
async function body(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) fail('JSON_REQUIRED', 415);
  let size = 0;
  const parts = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65536) fail('REQUEST_TOO_LARGE', 413);
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { fail('INVALID_JSON'); }
}
function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}
async function containedImage(directory, path) {
  const base = await realpath(directory);
  const full = await realpath(resolve(base, path));
  const rel = relative(base, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) fail('INVALID_IMAGE_PATH');
  return readFile(full);
}

export function createLocalServer({ isolatedContainer = false } = {}) {
  const busy = new Set();
  const pilotService = new PilotService();
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    let run;
    let lockedId;
    try {
      if (!isolatedContainer && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) fail('LOCAL_ONLY', 403);
      const hostPattern = isolatedContainer ? /^(127\.0\.0\.1|localhost|image-api)(:\d+)?$/ : /^(127\.0\.0\.1|localhost)(:\d+)?$/;
      if (!hostPattern.test(request.headers.host ?? '')) fail('INVALID_HOST', 403);
      const url = new URL(request.url, `http://${request.headers.host}`);
      const origin = request.headers.origin;
      if (origin && origin !== url.origin) fail('CROSS_ORIGIN_BLOCKED', 403);
      if (request.method === 'POST' && request.headers['x-image-workflow'] !== 'local-v1') fail('WRITE_MARKER_REQUIRED', 403);
      if (url.pathname.startsWith('/api/pilot/')) return handlePilotRequest(request, response, url, pilotService);
      if (request.method === 'GET' && url.pathname === '/health') return json(response, 200, { ok: true, version: '0.3.0', ...mode });
      const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/pilot.html': ['pilot.html', 'text/html; charset=utf-8'], '/pilot.js': ['pilot.js', 'text/javascript; charset=utf-8'], '/pilot.css': ['pilot.css', 'text/css; charset=utf-8'] };
      if (request.method === 'GET' && Object.hasOwn(assets, url.pathname)) {
        const [name, contentType] = assets[url.pathname];
        response.writeHead(200, { 'Content-Type': contentType });
        return response.end(await readFile(resolve(root, 'web', name)));
      }
      if (request.method === 'POST' && url.pathname === '/api/runs') {
        const data = await body(request);
        fields(data, ['run_id'], []);
        const id = data.run_id ?? `run-${randomUUID()}`;
        if (busy.has(id)) fail('RUN_BUSY', 409);
        busy.add(id); lockedId = id;
        run = await openOfflineRun(id);
        await run.initialize();
        return json(response, 201, { run_id: id, snapshot: run.ledger.snapshot(), recovery: run.ledger.recoveryPlan(), ...mode });
      }
      const match = /^\/api\/runs\/([A-Za-z0-9_-]{1,80})(?:\/(.*))?$/.exec(url.pathname);
      if (!match) fail('NOT_FOUND', 404);
      const [, id, action = ''] = match;
      const preview = /^artifacts\/([a-f0-9-]{36})\/(image|source)$/.exec(action);
      if (request.method === 'GET' && preview) {
        run = await openOfflineRun(id, { create: false });
        const snapshot = run.ledger.snapshot();
        const artifact = snapshot.artifacts.find((row) => row.artifact_id === preview[1]);
        if (!artifact) fail('NOT_FOUND', 404);
        const task = snapshot.tasks.find((row) => row.task_id === artifact.task_id);
        const bytes = preview[2] === 'source' ? await containedImage(root, task.source.path) : await containedImage(run.directory, artifact.path);
        response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length });
        response.end(bytes);
        return;
      }
      if (busy.has(id)) fail('RUN_BUSY', 409);
      busy.add(id); lockedId = id;
      run = await openOfflineRun(id, { create: false });
      if (request.method === 'GET' && action === '') return json(response, 200, { run_id: id, snapshot: run.ledger.snapshot(), recovery: run.ledger.recoveryPlan(), ...mode });
      if (request.method !== 'POST') fail('NOT_FOUND', 404);
      const data = await body(request);
      let result;
      if (action === 'approve') { fields(data, ['attempt_id', 'actor']); result = run.ledger.approveAttempt(data.attempt_id, data.actor); }
      else if (action === 'simulate') { fields(data, ['task_id', 'scenario']); result = await run.simulate(data.task_id, data.scenario); }
      else if (action === 'resume') { fields(data, []); result = await run.resume(); }
      else if (action === 'review') { fields(data, ['artifact_id', 'decision', 'actor', 'reason']); result = run.review(data.artifact_id, data.decision, data.actor, data.reason); }
      else if (action === 'redo') { fields(data, ['task_id', 'instruction']); result = run.ledger.createAttempt(data.task_id, data.instruction); }
      else if (action === 'export') { fields(data, []); result = await run.export(); }
      else fail('NOT_FOUND', 404);
      if (action === 'export') result = { ...result, display_directory: hostPath(id, result.directory) };
      json(response, 200, { ...result, ...mode });
    } catch (error) {
      const code = /^[A-Z_]+$/.test(error.message) ? error.message : 'LOCAL_OPERATION_FAILED';
      const status = error.status ?? (['NOT_FOUND', 'RUN_NOT_FOUND'].includes(code) ? 404 : /CONFLICT|INVALID_STATE|ALREADY|BUDGET|BLOCKED|LIMIT|BUSY/.test(code) ? 409 : 400);
      if (!response.headersSent) json(response, status, { error: code, ...mode });
      else response.end();
    } finally {
      run?.ledger.close();
      if (lockedId) busy.delete(lockedId);
    }
  });
}
