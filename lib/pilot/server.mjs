import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from '../../scripts/common.mjs';
import { createPilot, PilotService, openPilot, readPilotImage, validRunId } from './service.mjs';

const mode = { mode: 'simulation_only', api_call_permitted: false, training_eligible: false };
function json(res, status, value) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); }
async function body(req) {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw Object.assign(new Error('JSON_REQUIRED'), { status: 415 });
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 65536) throw Object.assign(new Error('REQUEST_TOO_LARGE'), { status: 413 }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { throw new Error('INVALID_JSON'); }
}
function fields(value, keys) { if (!value || typeof value !== 'object' || Array.isArray(value) || keys.some((k) => !Object.hasOwn(value, k)) || Object.keys(value).some((k) => !keys.includes(k))) throw new Error('INVALID_FIELDS'); }

// 调用方负责 Host、Origin、来源与写入标记检查，两个入口共用相同业务路由。
export async function handlePilotRequest(req, res, url, service) {
  let run;
  try {
    if (req.method === 'GET' && url.pathname === '/api/pilot/preparation/options') return json(res, 200, await service.preparationOptions());
    if (req.method === 'POST' && url.pathname === '/api/pilot/materials/scan') { const input = await body(req); fields(input, ['locationId', 'confirmReadOnly']); return json(res, 201, await service.materials.scan(input)); }
    const materialRoute = /^\/api\/pilot\/materials\/([A-Za-z0-9_-]{1,100})(?:\/(decisions|freeze|images\/([A-Za-z0-9_-]{1,100})))?$/.exec(url.pathname);
    if (materialRoute) {
      const [, scanId, action, sourceId] = materialRoute;
      if (req.method === 'GET' && !action) return json(res, 200, await service.materials.page(scanId, { cursor: url.searchParams.get('cursor') ?? '', limit: Number(url.searchParams.get('limit') ?? 12), category: url.searchParams.get('category') ?? '' }));
      if (req.method === 'GET' && sourceId) { const bytes = await service.materials.image(scanId, sourceId); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }); res.end(bytes); return; }
      if (req.method === 'POST' && action === 'decisions') { const input = await body(req); fields(input, ['groupId', 'sourceId', 'category', 'variants', 'selected', 'operationId']); return json(res, 200, await service.materials.decide(scanId, input)); }
      if (req.method === 'POST' && action === 'freeze') { const input = await body(req); fields(input, ['batchId', 'archiveLocationId', 'confirmDestination', 'budgetsConfirmed']); const manifest = await service.materials.freeze({ scanId, ...input }); return json(res, 201, await service.batches.register(manifest.id)); }
      throw Error('INVALID_MATERIAL_ACTION');
    }
    if (req.method === 'POST' && url.pathname === '/api/pilot/batches') { const input = await body(req); fields(input, ['batchId']); return json(res, 201, await service.batches.register(input.batchId)); }
    const batchRoute = /^\/api\/pilot\/batches\/([A-Za-z0-9_-]{1,80})(?:\/(preflight|approve|next|pause|resume|artifacts|export|report|archive|verify-archive|deliver|verify-delivery))?$/.exec(url.pathname);
    if (batchRoute) {
      const [, id, action] = batchRoute;
      if (req.method === 'GET' && !action) return json(res, 200, service.batches.status(id));
      if (req.method === 'GET' && action === 'preflight') return json(res, 200, await service.batches.preflight(id));
      if (req.method === 'GET' && action === 'artifacts') return json(res, 200, await service.batches.artifacts(id, { limit: Number(url.searchParams.get('limit') ?? 12), cursor: url.searchParams.get('cursor') ?? '', status: url.searchParams.get('status') ?? '', category: url.searchParams.get('category') ?? '' }));
      if (req.method === 'POST' && action === 'approve') { const input = await body(req); fields(input, ['fingerprint', 'actor', 'reason', 'confirmUpload', 'operationId']); return json(res, 200, await service.batches.approve(id, input)); }
      if (req.method === 'POST' && action === 'next') { const input = await body(req); fields(input, ['fingerprint', 'expectedStep']); return json(res, 202, service.batches.next(id, input)); }
      if (req.method === 'POST' && ['pause', 'resume'].includes(action)) { const input = await body(req); fields(input, ['fingerprint']); return json(res, 200, service.batches.control(id, action, input.fingerprint)); }
      if (req.method === 'POST' && action === 'export') { fields(await body(req), []); return json(res, 200, await service.exportBatch(id)); }
      if (req.method === 'GET' && action === 'report') return json(res, 200, await service.batchReport(id));
      if (req.method === 'POST' && action === 'archive') { const input = await body(req); fields(input, ['locationId', 'confirmDestination']); return json(res, 200, await service.archiveBatch(id, input)); }
      if (req.method === 'GET' && action === 'verify-archive') return json(res, 200, await service.verifyArchive(id));
      if (req.method === 'POST' && action === 'deliver') { const input = await body(req); fields(input, ['locationId', 'confirmDestination']); return json(res, 200, await service.deliverBatch(id, input)); }
      if (req.method === 'POST' && action === 'verify-delivery') { const input = await body(req); fields(input, ['versionId']); return json(res, 200, await service.verifyDelivery(input.versionId)); }
      throw Error('INVALID_BATCH_ACTION');
    }
    if (req.method === 'POST' && url.pathname === '/api/pilot/p5/export') { fields(await body(req), []); return json(res, 200, await service.exportP5()); }
    if (req.method === 'POST' && url.pathname === '/api/pilot/runs') {
      const input = await body(req); fields(input, Object.hasOwn(input ?? {}, 'max_requests') ? ['run_id', 'count', 'concurrency', 'max_requests'] : ['run_id', 'count', 'concurrency']);
      return json(res, 201, await createPilot({ runId: input.run_id, count: input.count, concurrency: input.concurrency, maxRequests: input.max_requests ?? input.count }));
    }
    if (req.method === 'GET' && url.pathname === '/api/pilot/single/sources') return json(res, 200, await service.singleSources());
    if (req.method === 'GET' && url.pathname === '/api/pilot/p5/batch') return json(res, 200, await service.p5Batch());
    if (req.method === 'POST' && url.pathname === '/api/pilot/single') { const input = await body(req); fields(input, ['runId', 'sourceId', 'category', 'instruction', 'collection']); return json(res, 201, await service.createSingle(input)); }
    const match = /^\/api\/pilot\/runs\/([A-Za-z0-9_-]{1,80})(?:\/(.*))?$/.exec(url.pathname);
    if (!match) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
    const id = validRunId(match[1]); const action = match[2] ?? '';
    if (req.method === 'GET' && action === 'single/source') { const bytes = await service.singleImage(id); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }); res.end(bytes); return; }
    if (req.method === 'GET' && action === 'single') return json(res, 200, await service.singleStatus(id));
    if (req.method === 'POST' && action === 'single/approve') { const input = await body(req); fields(input, ['stage', 'fingerprint', 'actor', 'reason', 'operationId', 'confirmUpload']); return json(res, 200, await service.approveSingle(id, input)); }
    if (req.method === 'POST' && action === 'single/execute') { const input = await body(req); fields(input, ['stage']); return json(res, 200, await service.executeSingle(id, input)); }
    if (req.method === 'POST' && action === 'single/variant') { const input = await body(req); fields(input, ['runId', 'variantIndex']); return json(res, 201, await service.selectVariant(id, input)); }
    if (req.method === 'POST' && action === 'single/resume') { fields(await body(req), []); return json(res, 200, await service.resumeSingle(id)); }
    if (req.method === 'GET' && !action) return json(res, 200, await service.status(id));
    if (req.method === 'GET' && action === 'artifacts') return json(res, 200, await service.artifacts(id, { limit: Number(url.searchParams.get('limit') ?? 24), cursor: url.searchParams.get('cursor') ?? '', status: url.searchParams.get('status') ?? '' }));
    if (req.method === 'POST' && action === 'reviews') { const input = await body(req); fields(input, ['artifactId', 'revision', 'decision', 'actor', 'reason', 'operationId']); return json(res, 200, await service.review(id, input)); }
    if (req.method === 'GET' && action === 'attempts') return json(res, 200, await service.attempts(id, { taskId: url.searchParams.get('taskId') ?? '', state: url.searchParams.get('state') ?? '', cursor: url.searchParams.get('cursor') ?? '', limit: Number(url.searchParams.get('limit') ?? 24) }));
    if (req.method === 'GET' && action === 'reconciliations') return json(res, 200, await service.reconciliations(id, { cursor: url.searchParams.get('cursor') ?? '', limit: Number(url.searchParams.get('limit') ?? 24) }));
    if (req.method === 'POST' && action === 'reconcile') {
      const input = await body(req); fields(input, [...['attemptId', 'conclusion', 'expectedState', 'actor', 'reason', 'evidenceRef', 'operationId'], ...(Object.hasOwn(input ?? {}, 'providerJob') ? ['providerJob'] : [])]);
      return json(res, 200, await service.reconcile(id, input));
    }
    if (req.method === 'POST' && action === 'redo') { const input = await body(req); fields(input, ['taskId', 'instruction', 'actor', 'reason', 'operationId']); return json(res, 200, await service.redo(id, input)); }
    const exportAction = /^exports\/([A-Za-z0-9_-]+)\/(verify|recover)$/.exec(action);
    if (req.method === 'POST' && exportAction) { fields(await body(req), []); return json(res, 200, exportAction[2] === 'verify' ? await service.verifyExport(id, exportAction[1]) : await service.recoverExport(id, exportAction[1])); }
    const exportResult = /^exports\/([^/]+)$/.exec(action);
    if (req.method === 'GET' && exportResult) { run = await openPilot(id); return json(res, 200, run.ledger.exportInfo(exportResult[1])); }
    if (req.method === 'POST' && ['start', 'pause', 'export'].includes(action)) {
      fields(await body(req), []);
      if (action === 'start') return json(res, 202, await service.start(id));
      if (action === 'pause') return json(res, 202, await service.pause(id));
      return json(res, 200, { ...mode, ...await service.export(id) });
    }
    const image = /^artifacts\/([A-Za-z0-9_-]+)\/(source|target)$/.exec(action);
    if (req.method === 'GET' && image) { run = await openPilot(id); const bytes = await readPilotImage(run, image[1], image[2]); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }); res.end(bytes); return; }
    throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error.message) ? error.message : 'PILOT_FAILED';
    json(res, error.status ?? (/NOT_FOUND/.test(code) ? 404 : /BUSY|LIMIT|PAUSED|CONFLICT|CHANGED/.test(code) ? 409 : 400), { error: code, ...mode });
  } finally { run?.ledger.close(); }
}
export function createPilotServer({ service = new PilotService() } = {}) {
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    try {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) throw Object.assign(new Error('LOCAL_ONLY'), { status: 403 });
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) throw Object.assign(new Error('INVALID_HOST'), { status: 403 });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (req.headers.origin && req.headers.origin !== url.origin) throw Object.assign(new Error('CROSS_ORIGIN_BLOCKED'), { status: 403 });
      if (req.method === 'POST' && req.headers['x-image-workflow'] !== 'local-v1') throw Object.assign(new Error('WRITE_MARKER_REQUIRED'), { status: 403 });
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, ...mode });
      const assets = { '/': ['pilot.html', 'text/html; charset=utf-8'], '/pilot.js': ['pilot.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/pilot.css': ['pilot.css', 'text/css; charset=utf-8'], '/pilot6.css': ['pilot6.css', 'text/css; charset=utf-8'] };
      if (req.method === 'GET' && Object.hasOwn(assets, url.pathname)) { const [name, type] = assets[url.pathname]; res.writeHead(200, { 'Content-Type': type }); res.end(await readFile(resolve(root, 'web', name))); return; }
      return handlePilotRequest(req, res, url, service);
    } catch (error) { json(res, error.status ?? 400, { error: error.message, ...mode }); }
  });
}
