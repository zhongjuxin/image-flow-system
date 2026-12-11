import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { makePng } from '../../scripts/build-fixtures.mjs';
const security = await import('../../lib/pilot/providers/secure-transport.mjs').catch(() => ({}));
const protocol = await import('../../lib/pilot/providers/images-protocol.mjs').catch(() => ({}));

test('URL and DNS policy rejects private, mapped, reserved and mixed DNS answers', async () => {
  assert.equal(typeof security.resolvePublicTarget, 'function', 'Missing pinned public target resolution');
  for (const url of ['http://images.example/a', 'https://user:secret@images.example/a', 'https://images.example:8443/a', 'https://127.1/a', 'https://[::1]/a', 'https://other.example/a']) await assert.rejects(security.resolvePublicTarget(url, { allowedHosts: ['images.example'] }), /UNSAFE|NOT_ALLOWED/);
  const addresses = ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '192.0.2.1', '198.18.0.1', '224.1.1.1', '0.0.0.0', '::', '::1', '::ffff:127.0.0.1', '64:ff9b::a00:1', '2001:db8::1', 'fc00::1', 'fe80::1', 'ff02::1'];
  for (const address of addresses) await assert.rejects(security.resolvePublicTarget('https://images.example/a', { allowedHosts: ['images.example'], lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }] }), /UNSAFE_ADDRESS/);
  await assert.rejects(security.resolvePublicTarget('https://images.example/a', { allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] }), /UNSAFE_ADDRESS/);
  const target = await security.resolvePublicTarget('https://images.example/a?signature=test', { allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
  assert.equal(target.address, '8.8.8.8'); assert.equal(target.hostname, 'images.example');
});

test('secure HTTPS transport pins the validated address, strips download credentials and validates every redirect', async () => {
  assert.equal(typeof security.SecureHttpsTransport, 'function', 'Missing secure bounded HTTPS transport');
  const seen = []; let lookups = 0;
  const transport = new security.SecureHttpsTransport({ allowedHosts: ['images.example', 'cdn.example'], lookup: async () => { lookups++; return [{ address: '8.8.8.8', family: 4 }]; }, exchange: async (request) => {
    seen.push(request);
    return seen.length === 1 ? { status: 302, headers: { location: 'https://cdn.example/file.png' }, bytes: Buffer.alloc(0) } : { status: 200, headers: { 'content-type': 'image/png' }, bytes: makePng() };
  } });
  const result = await transport.download('https://images.example/a'); assert.equal(result.length, makePng().length); assert.equal(lookups, 2);
  assert.equal(seen[0].address, '8.8.8.8'); assert.equal(seen[0].servername, 'images.example'); assert.equal(seen[0].headers.authorization, undefined); assert.equal(seen[1].headers.authorization, undefined);
  const bad = new security.SecureHttpsTransport({ allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }], exchange: async () => ({ status: 302, headers: { location: 'http://127.0.0.1/secret' }, bytes: Buffer.alloc(0) }) });
  await assert.rejects(bad.download('https://images.example/a'), /UNSAFE|NOT_ALLOWED/);
});

test('bounded transport rejects redirect loops, oversized bodies and non-PNG outputs', async () => {
  assert.equal(typeof security.SecureHttpsTransport, 'function', 'Missing secure bounded HTTPS transport');
  const options = { allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }] };
  await assert.rejects(new security.SecureHttpsTransport({ ...options, exchange: async () => ({ status: 302, headers: { location: '/again' }, bytes: Buffer.alloc(0) }) }).download('https://images.example/a'), /REDIRECT_LIMIT/);
  await assert.rejects(new security.SecureHttpsTransport({ ...options, maxBytes: 100, exchange: async () => ({ status: 200, headers: { 'content-type': 'image/png' }, bytes: Buffer.alloc(101) }) }).download('https://images.example/a'), /RESPONSE_TOO_LARGE/);
  await assert.rejects(new security.SecureHttpsTransport({ ...options, exchange: async () => ({ status: 200, headers: { 'content-type': 'text/html' }, bytes: Buffer.from('bad') }) }).download('https://images.example/a'), /INVALID_IMAGE_TYPE/);
});

test('DNS policy rejects expanded IPv6 local, mapped and transition address forms', async () => {
  for (const address of ['0:0:0:0:0:0:0:1', '::ffff:7f00:1', '2002:7f00:1::', '2001::1', '::8.8.8.8', '2001:20::1']) await assert.rejects(security.resolvePublicTarget('https://images.example/a', { allowedHosts: ['images.example'], lookup: async () => [{ address, family: 6 }] }), /UNSAFE_ADDRESS/);
  await assert.rejects(security.resolvePublicTarget('https://images.example/a', { allowedHosts: ['images.example'], lookup: async () => [{ address: '127.0.0.1', family: 6 }] }), /UNSAFE_ADDRESS/);
});

test('native HTTPS exchange pins lookup, keeps TLS verification and caps streaming bytes', async () => {
  assert.equal(typeof security.createHttpsExchange, 'function', 'Missing native pinned HTTPS exchange');
  let options; let lookedUp;
  const exchange = security.createHttpsExchange({ request: (input, callback) => {
    options = input; input.lookup(input.hostname, {}, (error, address, family) => { assert.equal(error, null); lookedUp = { address, family }; });
    const req = new EventEmitter(); req.destroy = (error) => queueMicrotask(() => req.emit('error', error));
    req.end = () => { const response = new EventEmitter(); response.statusCode = 200; response.headers = { 'content-type': 'image/png' }; response.destroy = () => {}; callback(response); response.emit('data', Buffer.from('123456')); response.emit('end'); }; return req;
  } });
  await assert.rejects(exchange({ url: 'https://images.example/a', hostname: 'images.example', servername: 'images.example', address: '8.8.8.8', family: 4, headers: {}, maxBytes: 5, timeoutMs: 100 }), /RESPONSE_TOO_LARGE/);
  assert.deepEqual(lookedUp, { address: '8.8.8.8', family: 4 }); assert.equal(options.agent, false); assert.equal(options.rejectUnauthorized, true); assert.equal(options.servername, 'images.example');
});

test('size rejection keeps its cause when socket abort synchronously emits an error', async () => {
  const exchange = security.createHttpsExchange({ request: (_options, callback) => {
    const req = new EventEmitter(); req.destroy = (error) => req.emit('error', error);
    req.end = () => { const response = new EventEmitter(); response.headers = { 'content-length': '20' }; response.destroy = () => {}; callback(response); }; return req;
  } });
  await assert.rejects(exchange({ url: 'https://images.example/a', hostname: 'images.example', servername: 'images.example', address: '8.8.8.8', family: 4, headers: {}, maxBytes: 5, timeoutMs: 100 }), /RESPONSE_TOO_LARGE/);
});

test('native HTTPS deadline destroys a stalled socket instead of merely emitting timeout', async () => {
  assert.equal(typeof security.createHttpsExchange, 'function'); let destroyed = false;
  const exchange = security.createHttpsExchange({ request: () => { const req = new EventEmitter(); req.end = () => {}; req.destroy = (error) => { destroyed = true; queueMicrotask(() => req.emit('error', error)); }; return req; } });
  await assert.rejects(exchange({ url: 'https://images.example/a', hostname: 'images.example', servername: 'images.example', address: '8.8.8.8', family: 4, headers: {}, maxBytes: 100, timeoutMs: 20 }), /HTTP_TIMEOUT/); assert.equal(destroyed, true);
});

test('authenticated submission is allowlisted, bounded and never follows redirects with credentials', async () => {
  const seen = []; const transport = new security.SecureHttpsTransport({ allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }], exchange: async (input) => { seen.push(input); return { status: 307, headers: { location: 'https://other.example/leak' }, bytes: Buffer.alloc(0) }; } });
  assert.equal(typeof transport.post, 'function', 'Missing bounded authenticated submission');
  await assert.rejects(transport.post('https://images.example/v1/images/edits', { body: Buffer.from('multipart'), contentType: 'multipart/form-data; boundary=test', apiKey: 'fixture-not-a-credential' }), /SUBMIT_REDIRECT_BLOCKED/);
  assert.equal(seen.length, 1); assert.equal(seen[0].headers.authorization, 'Bearer fixture-not-a-credential');
  await assert.rejects(transport.post('https://other.example/v1/images/edits', { body: Buffer.from('test'), contentType: 'multipart/form-data', apiKey: 'fixture-not-a-credential' }), /URL_NOT_ALLOWED/); assert.equal(seen.length, 1);
});

test('synchronous Images client binds attempt identity and uses safe downloader without a second submission', async () => {
  assert.equal(typeof protocol.ImagesProtocolClient, 'function', 'Missing reusable Images protocol client'); let submissions = 0; let downloads = 0;
  const transport = { post: async (_url, options) => { submissions++; assert.match(options.contentType, /multipart\/form-data/); assert.match(options.body.toString(), /name="image\[\]"/); return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ data: [{ url: 'https://images.example/result.png' }] })) }; }, download: async () => { downloads++; return makePng(); } };
  const client = new protocol.ImagesProtocolClient({ baseUrl: 'https://images.example/v1', model: 'contract-only', transport });
  const job = await client.submit({ attemptId: 'attempt-one', idempotencyKey: 'key-one', task: { instruction: 'Edit' }, source: makePng(), apiKey: 'fixture-not-a-credential' });
  assert.equal(job.attemptId, 'attempt-one'); assert.equal(job.idempotencyKey, 'key-one'); assert.equal(JSON.stringify(job).includes('fixture-not-a-credential'), false);
  await client.download(job); await client.download(job); assert.equal(submissions, 1); assert.equal(downloads, 2);
});

test('formal provider checks the project gate before consulting credentials or transport', async () => {
  const { OpenAIImagesProvider } = await import('../../lib/pilot/providers/openai-images.mjs'); let credentialReads = 0; let requests = 0;
  const provider = new OpenAIImagesProvider({ enabled: true, credential: () => { credentialReads++; return 'fixture'; }, transport: { post: async () => { requests++; } } });
  await assert.rejects(provider.submit({ source: makePng() }), /REAL_GENERATION_DISABLED/); assert.equal(credentialReads, 0); assert.equal(requests, 0);
});

test('submission carries identifying agent and JSON accept without browser impersonation', async () => {
  const seen = []; const transport = new security.SecureHttpsTransport({ allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }], exchange: async (input) => { seen.push(input); return { status: 200, headers: { 'content-type': 'application/json' }, bytes: Buffer.from('{}') }; } });
  await transport.post('https://images.example/v1/images/edits', { body: Buffer.from('x'), contentType: 'multipart/form-data; boundary=t', apiKey: 'fixture-credential' });
  assert.equal(seen[0].headers.accept, 'application/json'); assert.match(seen[0].headers['user-agent'], /^image-workflow-pilot\//); assert.equal(/mozilla|chrome|safari/i.test(seen[0].headers['user-agent']), false);
});

test('Images synchronous response accepts exactly one PNG or HTTPS URL and rejects ambiguous responses', () => {
  assert.equal(typeof protocol.parseImageResponse, 'function', 'Missing strict Images response parser');
  const encoded = makePng().toString('base64'); const parsed = protocol.parseImageResponse({ data: [{ b64_json: encoded }], usage: { total_tokens: 3 } });
  assert.equal(parsed.kind, 'base64'); assert.equal(parsed.bytes.length, makePng().length); assert.deepEqual(parsed.usage, { total_tokens: 3 });
  assert.equal(protocol.parseImageResponse({ data: [{ url: 'https://images.example/a' }] }).kind, 'url');
  for (const data of [{}, { data: [] }, { data: [{ b64_json: encoded }, { b64_json: encoded }] }, { data: [{ b64_json: encoded, url: 'https://images.example/a' }] }, { data: [{ b64_json: '%%%'}] }, { data: [{ url: 'http://127.0.0.1/a' }] }, { data: [{ b64_json: Buffer.from('bad').toString('base64') }] }]) assert.throws(() => protocol.parseImageResponse(data), /INVALID|PNG|UNSAFE/);
});

test('parser rejects present-but-empty alternatives and keeps nested usage without inventing money', () => {
  assert.throws(() => protocol.parseImageResponse({ data: [{ b64_json: '', url: 'https://images.example/a' }] }), /INVALID_IMAGE_RESPONSE/);
  assert.throws(() => protocol.parseImageResponse({ data: [{ url: ['https://images.example/a'] }] }), /INVALID_IMAGE_URL/);
  const usage = { input_tokens: 4, output_tokens: 5, input_tokens_details: { image_tokens: 3, text_tokens: 1 } };
  assert.deepEqual(protocol.parseImageResponse({ data: [{ b64_json: makePng().toString('base64') }], usage }).usage, usage);
  assert.throws(() => protocol.parseImageResponse({ data: [{ b64_json: makePng().toString('base64') }], usage: { total_tokens: -1 } }), /INVALID_USAGE/);
});

test('DNS failure before exchange is explicitly marked not sent, but exchange failures remain ambiguous', async () => {
  let sockets = 0;
  const args = { body: Buffer.from('test'), contentType: 'multipart/form-data; boundary=t', apiKey: 'fixture-key' };
  const offline = new security.SecureHttpsTransport({ allowedHosts: ['images.example'], lookup: async () => { throw new Error('resolver offline'); }, exchange: async () => { sockets++; } });
  await assert.rejects(offline.post('https://images.example/v1/images/edits', args), (error) => error.message === 'DNS_LOOKUP_FAILED' && error.acceptance === 'not_accepted' && error.request_sent === false);
  assert.equal(sockets, 0);
  const failed = new security.SecureHttpsTransport({ allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }], exchange: async () => { sockets++; throw new Error('HTTP_TIMEOUT'); } });
  await assert.rejects(failed.post('https://images.example/v1/images/edits', args), (error) => error.message === 'HTTP_TIMEOUT' && error.request_sent !== false);
});

test('network check validates DNS without exchange or authentication', async () => {
  let sockets = 0; const transport = new security.SecureHttpsTransport({ allowedHosts: ['images.example'], lookup: async () => [{ address: '8.8.8.8', family: 4 }], exchange: async () => { sockets++; } });
  assert.equal(typeof transport.checkTarget, 'function');
  const value = await transport.checkTarget('https://images.example/v1/images/edits'); assert.equal(value.hostname, 'images.example'); assert.equal(sockets, 0);
});

test('DNS resolution has a bounded deadline before any socket is created', async () => {
  await assert.rejects(security.resolvePublicTarget('https://images.example/a', { allowedHosts: ['images.example'], timeoutMs: 20, lookup: async () => new Promise(() => {}) }), /DNS_TIMEOUT/);
});

test('loopback contract provider sends image[] once; timeout and 5xx remain unknown; 429 never proves rejection by itself', async (t) => {
  assert.equal(typeof protocol.LoopbackImagesProvider, 'function', 'Missing isolated loopback protocol harness');
  let requests = 0; let responseMode = 'ok'; let payload = '';
  const server = createServer(async (req, res) => {
    requests++; for await (const chunk of req) payload += chunk;
    assert.equal(req.headers.authorization, undefined);
    if (responseMode === 'timeout') return;
    if (responseMode === 'disconnect') { req.socket.destroy(); return; }
    if (responseMode !== 'ok') { res.writeHead(Number(responseMode), { 'Content-Type': 'application/json', 'Retry-After': '2' }); res.end(JSON.stringify({ error: { message: 'sensitive upstream body' } })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data: [{ b64_json: makePng().toString('base64') }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => { server.closeAllConnections(); server.close(); });
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  const provider = new protocol.LoopbackImagesProvider({ baseUrl: endpoint, timeoutMs: 100 });
  const input = { attemptId: 'attempt-one', idempotencyKey: 'key-one', task: { instruction: 'Edit background' }, source: makePng() };
  const job = await provider.submit(input); assert.match(payload, /name="image\[\]"/); assert.equal((await provider.download(job)).length, makePng().length); assert.equal(requests, 1);
  for (const scenario of ['429', '500', 'disconnect', 'timeout']) {
    responseMode = scenario;
    await assert.rejects(provider.submit(input), (error) => error.acceptance === 'unknown' && !error.message.includes('sensitive'));
  }
  assert.equal(requests, 5);
  assert.throws(() => new protocol.LoopbackImagesProvider({ baseUrl: 'https://api.example/v1' }), /LOOPBACK_ONLY/);
});
