import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('workbench separates review and fixture controls and keeps all bound element IDs', async () => {
  const html = await readFile('web/pilot.html', 'utf8'); const js = await readFile('web/pilot.js', 'utf8');
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((row) => row[1]); assert.equal(ids.length, new Set(ids).size);
  for (const match of js.matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.includes(match[1]), `Missing ${match[1]}`);
  assert.match(html, /data-panel="review" class="view-panel">/);
  for (const view of ['prepare', 'execute', 'deliver', 'advanced']) assert.match(html, new RegExp(`data-panel="${view}" class="view-panel" hidden`));
  const advanced = html.slice(html.indexOf('data-panel="advanced"')); assert.ok(advanced.includes('id="create"')); assert.ok(advanced.includes('id="start"'));
  assert.match(html, /<dialog id="image-dialog"/); assert.match(js, /\.showModal\(\)/); assert.match(js, /compareBlock\(/);
  assert.equal(/link\.target\s*=\s*['_"]_blank/.test(js), false);
  assert.match(js, /pointermove/); assert.match(js, /image-native/); assert.match(js, /image-fit/);
});
