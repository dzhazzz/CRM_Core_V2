import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../../dist/backend/app.module.js';
import { authRawRoutes } from '../../dist/backend/auth/auth-http.js';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';
import { DatabaseService } from '../../dist/backend/database/database.service.js';
import { FileStorageClient, FileStorageError } from '../../dist/backend/file-storage/file-storage.client.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { usersAccountRawRoute } from '../../dist/backend/users/users-account-http.js';
import { usersAvatarRawRoute } from '../../dist/backend/users/users-avatar-http.js';
import { usersCreateRawRoute } from '../../dist/backend/users/users-create-http.js';
import { usersRawRoute } from '../../dist/backend/users/users-http.js';
import { usersProfileRawRoute } from '../../dist/backend/users/users-profile-http.js';

// Use a clean, disposable PostgreSQL 17.12 database at version 7 with the standard
// CRM environment, CRM_TEST_USERS_05=1 and CRM_TEST_USERS_ADMIN_PASSWORD_FILE.
const enabled = process.env.CRM_TEST_USERS_05 === '1';
const password = 'Synthetic credential for USERS-05';
const fields = login => ({ login, email: login + '@example.invalid', password, lastName: 'Fixture', firstName: 'Avatar' });
const userPath = id => '/api/v1/users/' + id;
const pathFor = id => userPath(id) + '/avatar';
const digest = body => createHash('sha256').update(body).digest('hex');
const source = Buffer.from([255, 216, 255, 217]);
const crop = { avatarCropX: '0', avatarCropY: '0', avatarCropSize: '1', avatarImageWidth: '1', avatarImageHeight: '1' };

function form(f = source, dimensions = crop) {
  const body = new FormData();
  for (const [name, value] of Object.entries(dimensions)) body.set(name, value);
  if (f) body.set('avatar', new Blob([f], { type: 'application/octet-stream' }), 'fixture.jpg');
  return body;
}

async function failure(response, status, code, fields) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await response.json(), { error: fields ? { code, fields } : { code } });
}

async function empty(response) {
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), '');
}

function pause() {
  const reached = Promise.withResolvers();
  const resume = Promise.withResolvers();
  return { reached: reached.promise, resume: resume.resolve, hold() { reached.resolve(); return resume.promise; } };
}

function withFault(t, db, intercept) {
  const connect = db.pool.connect.bind(db.pool);
  const wrapped = new Map();
  const mock = t.mock.method(db.pool, 'connect', async () => {
    const client = await connect();
    if (!wrapped.has(client)) {
      const query = client.query;
      wrapped.set(client, query);
      client.query = function (sql, ...args) {
        return intercept(sql, (command = sql, params = args) => Reflect.apply(query, this, [command, ...params]));
      };
    }
    return client;
  });
  return () => {
    mock.mock.restore();
    for (const [client, query] of wrapped) client.query = query;
  };
}

test('USERS-05 avatar HTTP and PostgreSQL on schema 7', { skip: !enabled, timeout: 120_000 }, async t => {
  const config = loadConfiguration();
  assert.equal(config.database.host, '127.0.0.1');
  assert.equal(config.database.user, 'crm_app');
  assert.match(config.database.database, /^crm_users_05_[a-z0-9_]{1,32}$/);
  const adminPassword = (await readFile(process.env.CRM_TEST_USERS_ADMIN_PASSWORD_FILE, 'utf8')).trim();
  const observer = new pg.Client({ ...config.database, user: 'postgres', password: adminPassword });
  await observer.connect();
  t.after(() => observer.end());
  assert.deepEqual((await observer.query("SELECT current_setting('server_version_num') AS version")).rows, [{ version: '170012' }]);
  assert.deepEqual((await observer.query('SELECT version FROM crm.schema_version')).rows, [{ version: 7 }]);
  assert.deepEqual((await observer.query('SELECT completed_at FROM crm.installation_state WHERE id = 1')).rows, [{ completed_at: null }]);
  assert.equal((await observer.query('SELECT count(*)::int AS users FROM crm.users')).rows[0].users, 0);

  const objects = new Map();
  const staged = new Map();
  const storageCalls = [];
  let downloadFault, cleanupFault, processingFault, publicationGate;
  const webp = Buffer.from('RIFF0000WEBP-Synthetic-fixture');
  const fileServer = createServer((request, response) => {
    const file = objects.get(request.url.split('/').at(-1));
    if (!file || downloadFault === 'missing') {
      response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"object_not_found"}}');
      return;
    }
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': file.length + (downloadFault === 'size' ? 1 : 0),
    });
    if (downloadFault === 'truncated') {
      response.write(file.subarray(0, 4), () => setTimeout(() => response.destroy(), 100));
    } else response.end(file);
  });
  fileServer.listen(0, '127.0.0.1');
  await once(fileServer, 'listening');
  const storage = new FileStorageClient(Buffer.alloc(32, 7).toString('base64url'), {
    hostname: '127.0.0.1', port: fileServer.address().port,
  });
  t.after(async () => {
    storage.close();
    fileServer.closeAllConnections();
    await new Promise(resolve => fileServer.close(resolve));
  });
  Object.assign(storage, {
    async reserve() {
      const attempt = { id: randomUUID(), epoch: randomUUID() };
      storageCalls.push(['reserve', attempt.id]);
      return attempt;
    },
    async upload(attempt, kind, stream) {
      assert.equal(kind, 'avatar');
      const buffers = [];
      for await (const chunk of stream) buffers.push(chunk);
      const file = Buffer.concat(buffers);
      staged.set(attempt.id, file);
      return { sizeBytes: file.length, sha256: digest(file) };
    },
    async readRange(attempt, _fingerprint, offset, length) {
      return staged.get(attempt.id).subarray(offset, offset + length);
    },
    async prepareAvatar(attempt, type, hash) {
      assert.equal(type, 'image/jpeg');
      assert.equal(hash, digest(staged.get(attempt.id)));
      if (processingFault) throw new FileStorageError('invalid_avatar', 422);
      return { sizeBytes: webp.length, sha256: digest(webp) };
    },
    async publish(attempt) {
      objects.set(attempt.id, webp);
      staged.delete(attempt.id);
      storageCalls.push(['publish', attempt.id]);
      await publicationGate?.();
    },
    async cancel(attempt) {
      storageCalls.push(['cancel', attempt.id]);
      staged.delete(attempt.id);
      return objects.has(attempt.id) ? 'published' : 'canceled';
    },
    async remove(id, sha256) {
      storageCalls.push(['remove', id]);
      assert.equal(sha256, digest(objects.get(id)));
      if (cleanupFault) throw new FileStorageError('storage_unavailable');
      objects.delete(id);
    },
  });
  const secret = t.mock.method(FileStorageClient, 'fromSecretFile', async () => storage);
  const app = await NestFactory.create(AppModule, { logger: false, bodyParser: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [
    ...authRawRoutes, usersRawRoute, usersCreateRawRoute, usersAccountRawRoute, usersAvatarRawRoute, usersProfileRawRoute,
  ]);
  await app.init();
  secret.mock.restore();
  const db = app.get(DatabaseService);
  await db.verifyStartup();
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  function call(path, method = 'GET', headers = {}, body) {
    return fetch(base + path, { method, headers: { origin: config.publicOrigin, ...headers },
      body, signal: AbortSignal.timeout(6000) });
  }
  const json = (path, method, headers, body) => call(path, method, { ...headers, 'content-type': 'application/json' }, JSON.stringify(body));
  const setup = new FormData();
  for (const [key, value] of Object.entries({
    ...fields('avatar-admin'), companyName: 'Synthetic avatar test', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
  })) setup.set(key, value);
  const configured = await call('/api/v1/initial-setup/complete', 'POST', { 'x-crm-setup': '1' }, setup);
  assert.equal(configured.status, 200);
  async function login(name) {
    const result = await json('/api/v1/auth/login', 'POST', { 'x-crm-auth': '1' }, { login: name, password });
    assert.equal(result.status, 200);
    const { user, csrfToken } = await result.json();
    return { id: user.id, headers: { cookie: result.headers.get('set-cookie').split(';', 1)[0], 'x-crm-csrf': csrfToken } };
  }
  let admin = await login('avatar-admin');
  for (const name of ['avatar-member', 'avatar-other']) {
    const created = await json('/api/v1/users', 'POST', admin.headers, fields(name));
    assert.equal(created.status, 201);
  }
  const member = await login('avatar-member');
  const other = await login('avatar-other');
  const put = (id = member.id, headers = admin.headers, body = form()) => call(pathFor(id), 'PUT', headers, body);
  const remove = (id = member.id, headers = admin.headers) => call(pathFor(id), 'DELETE', headers);
  const read = (id = member.id, headers = admin.headers) => call(pathFor(id), 'GET', headers);
  const binding = async () => (await observer.query(
    'SELECT id, size_bytes, encode(sha256, \'hex\') AS hash FROM crm.files WHERE avatar_user_id = $1', [member.id])).rows[0];
  const userState = async () => (await observer.query(`
    SELECT u.status, u.auth_version, u.last_login_at, s.token_digest, s.expires_at
    FROM crm.users u LEFT JOIN crm.auth_sessions s ON s.user_id = u.id WHERE u.id = $1`, [member.id])).rows[0];

  await t.test('permissions, canonical route, body and avatar bounds before publication', async () => {
    const missing = randomUUID();
    await failure(await read(member.id, {}), 401, 'session_required');
    const early = await new Promise((resolve, reject) => {
      const req = request(base + pathFor(member.id), { method: 'PUT', headers: {
        'content-type': 'multipart/form-data; boundary=unfinished', 'content-length': '1024',
      } }, async response => {
        try {
          const parts = [];
          for await (const part of response) parts.push(part);
          resolve({ status: response.statusCode, response: JSON.parse(Buffer.concat(parts)) });
        } catch (error) {
          reject(error);
        } finally {
          req.destroy();
        }
      });
      req.once('error', reject);
      req.setTimeout(1500, () => req.destroy(new Error('PUT did not reject before reading the body')));
      req.flushHeaders();
    });
    assert.deepEqual(early, { status: 401, response: { error: { code: 'session_required' } } });
    await failure(await put(missing, other.headers), 403, 'permission_denied');
    await failure(await remove(member.id, other.headers), 403, 'permission_denied');
    await failure(await put(member.id, { ...admin.headers, 'x-crm-csrf': 'bad' }), 403, 'csrf_invalid');
    await failure(await put(member.id, { ...admin.headers, origin: 'https://other.invalid' }), 403, 'request_rejected');
    await failure(await read(missing, other.headers), 404, 'user_not_found');
    await failure(await read(), 404, 'avatar_not_found');
    await failure(await remove(missing), 404, 'user_not_found');
    await empty(await remove());
    const head = await call(pathFor(member.id), 'HEAD', admin.headers);
    assert.equal(head.status, 405);
    assert.equal(head.headers.get('allow'), 'GET, PUT, DELETE');
    await failure(await call(pathFor(member.id) + '?', 'GET', admin.headers), 400, 'invalid_request');
    await failure(await json(pathFor(member.id), 'PUT', admin.headers, { avatar: '' }), 415, 'unsupported_media_type');
    assert.deepEqual(storageCalls, []);
    await failure(await put(member.id, admin.headers, form(null)), 422, 'validation_failed',
      [{ field: 'avatar', code: 'required' }]);
    const repeated = form();
    repeated.append('avatarCropX', '0');
    const repeatedResponse = await put(member.id, admin.headers, repeated);
    // The parser can reject the sixth text part before its name is decoded.
    await failure(repeatedResponse, 413, 'payload_too_large');
    await failure(await put(member.id, admin.headers, form(source, { ...crop, avatarCropSize: '2' })), 422, 'validation_failed',
      [{ field: 'avatarCropSize', code: 'invalid_format' }]);
    await failure(await put(member.id, admin.headers, form(source, { ...crop, avatarImageWidth: '4001', avatarImageHeight: '4001' })),
      422, 'validation_failed', [{ field: 'avatarCropSize', code: 'invalid_format' }]);
    await failure(await put(member.id, admin.headers, form(Buffer.alloc(5_000_001))), 413, 'payload_too_large');
    assert.equal(objects.size, 0);
    assert.equal(staged.size, 0);
    assert.equal(await binding(), undefined);
  });

  await t.test('self and administrative updates, disabled target, streaming and repeated deletion', async () => {
    const before = await userState();
    const boundary = Buffer.alloc(5_000_000);
    source.subarray(0, 2).copy(boundary);
    source.subarray(2).copy(boundary, boundary.length - 2);
    await empty(await put(member.id, member.headers, form(boundary)));
    const first = await binding();
    assert.deepEqual(first, { id: first.id, size_bytes: webp.length, hash: digest(webp) });
    await empty(await put());
    const next = await binding();
    assert.notEqual(next.id, first.id);
    assert.equal(objects.has(first.id), false);
    const response = await read(member.id, other.headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.equal(response.headers.get('content-disposition'), 'inline');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-crm-file-sha256'), null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), webp);
    assert.deepEqual(await userState(), before);
    assert.equal((await json(userPath(member.id) + '/status', 'PATCH', admin.headers, { status: 'disabled' })).status, 200);
    assert.equal((await read(member.id, other.headers)).status, 200);
    await failure(await put(member.id, member.headers), 401, 'session_required');
    await empty(await put());
    await empty(await remove());
    const count = storageCalls.length;
    await empty(await remove());
    assert.equal(storageCalls.length, count);
    await failure(await read(), 404, 'avatar_not_found');
  });

  await t.test('unavailable storage is 503 before streaming and transport failure after first bytes', async () => {
    await empty(await put());
    const previous = await binding();
    for (const fault of ['missing', 'size']) {
      downloadFault = fault;
      await failure(await read(), 503, 'avatar_storage_unavailable');
    }
    downloadFault = 'truncated';
    const stream = await read();
    assert.equal(stream.status, 200);
    await assert.rejects(stream.arrayBuffer());
    downloadFault = undefined;
    processingFault = true;
    await failure(await put(), 422, 'validation_failed', [{ field: 'avatar', code: 'invalid_format' }]);
    processingFault = false;
    assert.deepEqual(await binding(), previous);
    assert.equal(objects.size, 1);
    assert.equal(staged.size, 0);
  });

  await t.test('session revocation during upload compensates the published but unbound file', async () => {
    const previous = await binding();
    const barrier = pause();
    publicationGate = () => barrier.hold();
    const pending = put();
    try {
      await Promise.race([barrier.reached, delay(2500, null, { ref: false }).then(() => assert.fail('Publish not reached'))]);
      await observer.query('DELETE FROM crm.auth_sessions WHERE user_id = $1', [admin.id]);
    } finally { barrier.resume(); publicationGate = undefined; }
    await failure(await pending, 401, 'session_required');
    assert.deepEqual(await binding(), previous);
    assert.deepEqual([...objects.keys()], [previous.id]);
    admin = await login('avatar-admin');
  });

  await t.test('known rollback compensates; ambiguous commits preserve both files', async t => {
    const previous = await binding();
    const rollback = withFault(t, db, (sql, send) => sql.includes('INSERT INTO crm.files') ? send('SELECT 1 / 0', []) : send());
    try { await failure(await put(), 500, 'avatar_update_failed'); }
    finally { rollback(); }
    assert.deepEqual(await binding(), previous);
    assert.deepEqual([...objects.keys()], [previous.id]);

    for (const committed of [false, true]) {
      const count = storageCalls.length;
      let commits = 0;
      const fault = withFault(t, db, async (sql, send) => {
        if (sql !== 'COMMIT') return send();
        commits++;
        await send(committed ? 'COMMIT' : 'ROLLBACK');
        throw Object.assign(new Error('Synthetic loss of PostgreSQL acknowledgement'), { code: 'ECONNRESET' });
      });
      try { await failure(await put(), 503, 'avatar_update_outcome_unknown'); }
      finally { fault(); }
      assert.equal(commits, 1);
      assert.deepEqual(storageCalls.slice(count).map(([name]) => name), ['reserve', 'publish']);
      assert.equal(objects.has(previous.id), true);
      const current = await binding();
      assert.equal(current.id === previous.id, !committed);
      assert.equal(objects.has(current.id), true);
    }
  });

  await t.test('concurrent replacements and deletion preserve any current binding', async () => {
    const previous = await binding();
    const both = Promise.withResolvers();
    let published = 0;
    publicationGate = () => {
      if (++published === 2) both.resolve();
      return both.promise;
    };
    try { for (const result of await Promise.all([put(), put()])) await empty(result); }
    finally { both.resolve(); publicationGate = undefined; }
    const current = await binding();
    assert.notEqual(current.id, previous.id);
    assert.equal(objects.has(previous.id), false);
    assert.equal(objects.has(current.id), true);
    for (const result of await Promise.all([put(), remove()])) await empty(result);
    const remaining = await binding();
    if (remaining) assert.equal(objects.has(remaining.id), true);
  });

  await t.test('cleanup failure after confirmed metadata update leaves 204', async () => {
    await empty(await put());
    const previous = await binding();
    cleanupFault = true;
    try {
      await empty(await put());
      const current = await binding();
      assert.notEqual(current.id, previous.id);
      assert.equal(objects.has(previous.id), true);
      await empty(await remove());
      assert.equal(await binding(), undefined);
      assert.equal(objects.has(current.id), true);
    } finally { cleanupFault = false; }
  });
});
