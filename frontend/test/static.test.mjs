import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';

const base = new URL(process.env.CRM_TEST_BASE_URL ?? 'http://127.0.0.1:3000');

function read(path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(base, { path, method }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(5000, () => req.destroy(new Error(`Timeout on ${method} ${path}`)));
    req.on('error', reject);
    req.end();
  });
}

test('root HTML and hashed JS and CSS have the intended HTTP and cache policies', async () => {
  const page = await read('/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html\b/);
  assert.equal(page.headers['cache-control'], 'no-cache');
  assert.match(page.body, /<html lang="ru">/);

  const head = await read('/', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-type'], page.headers['content-type']);
  assert.equal(head.headers['cache-control'], 'no-cache');
  assert.equal(head.body, '');

  const assets = [...page.body.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(([, path]) => path);
  for (const [extension, contentType] of Object.entries({ js: /javascript\b/, css: /^text\/css\b/ })) {
    const path = assets.find((asset) => asset.endsWith(`.${extension}`));
    assert.ok(path, `Missing built ${extension} reference`);
    assert.match(path, /-[\w-]{8,}\.[a-z]+$/);
    for (const method of ['GET', 'HEAD']) {
      const asset = await read(path, method);
      assert.equal(asset.status, 200);
      assert.match(asset.headers['content-type'], contentType);
      assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.equal(asset.body.length > 0, method === 'GET');
    }
    assert.equal((await read(`${path}.map`)).status, 404);
  }
});

test('there is no SPA fallback or access to non-asset files', async () => {
  for (const path of [
    '/unknown', '/api/v1/unknown', '/assets/missing-deadbeef.js', '/assets/.env',
    '/assets/../package.json', '/assets/%2e%2e/package.json', '/assets/%2e%2e%2fpackage.json',
    '/assets/%252e%252e%252fpackage.json', '/assets/..%5cpackage.json',
    '/assets/%2fapp%2fpackage.json', '/index.html', '/package.json', '/src/main.tsx',
  ]) {
    const response = await read(path);
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(response.headers['cache-control'] ?? '', /immutable/, path);
    assert.doesNotMatch(response.body, /<div id="root">/, path);
  }
  const unknownApi = await read('/api/v1/unknown');
  assert.match(unknownApi.headers['content-type'], /^application\/json\b/);
  const postRoot = await read('/', 'POST');
  assert.equal(postRoot.status, 404);
  assert.doesNotMatch(postRoot.body, /<div id="root">/);
});

test('existing setup API keeps its JSON and no-store contract', async () => {
  const response = await read('/api/v1/initial-setup/status');
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^application\/json\b/);
  assert.equal(response.headers['cache-control'], 'no-store');
  const { completed } = JSON.parse(response.body);
  assert.equal(typeof completed, 'boolean');
  const options = await read('/api/v1/initial-setup/options');
  assert.equal(options.status, completed ? 409 : 200);
  assert.equal(options.headers['cache-control'], 'no-store');
  if (completed) {
    assert.deepEqual(JSON.parse(options.body), { error: { code: 'setup_completed' } });
  } else {
    const { languages, currencies, timeZones } = JSON.parse(options.body);
    assert.deepEqual(languages, ['ru']);
    assert.ok(currencies.includes('RUB'));
    assert.ok(timeZones.includes('UTC'));
  }
});
