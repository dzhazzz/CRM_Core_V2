import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { connect as http2Connect } from 'node:http2';
import { setTimeout as delay } from 'node:timers/promises';
import { Writable } from 'node:stream';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../../dist/backend/app.module.js';
import { authRawRoutes } from '../../dist/backend/auth/auth-http.js';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { FileStorageClient } from '../../dist/backend/file-storage/file-storage.client.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { usersCreateRawRoute } from '../../dist/backend/users/users-create-http.js';
import { usersRawRoute } from '../../dist/backend/users/users-http.js';

// Provision a disposable PostgreSQL 17.12 database at the current version 5 manually.
// Set the standard CRM_* configuration, CRM_TEST_USERS_02=1 and CRM_TEST_USERS_02_ADMIN_PASSWORD_FILE.
// Optional CRM_TEST_USERS_02_REAL_STORAGE=1 uses the authorized test instance of File Storage.
// For HTTPS set CRM_TEST_USERS_02_CADDY_ORIGIN or CRM_TEST_USERS_02_EXTERNAL_ORIGIN and trust its test CA.
// The HTTPS frontend must serve the same disposable database and the admin created by this suite.
const enabled = process.env.CRM_TEST_USERS_02 === '1';
const realStorage = process.env.CRM_TEST_USERS_02_REAL_STORAGE === '1';
const adminLogin = 'users02-fixture-admin';
const password = '  Synthetic e\u0301 password for USERS-02-C  ';
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAGAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDD+DH7Jui/uOYe38J/woooqsqxuI+rL32dPBHEeb/2PT/2iR//2Q==',
  'base64',
);

function fields(login, email = login + '@example.invalid') {
  return { login, password, lastName: 'Пример', firstName: 'Тест', email, middleName: null, position: ' ', phone: '+71234567' };
}

function multipart(input, orientation) {
  const form = new FormData();
  for (const [name, value] of Object.entries(input)) if (value !== null) form.set(name, value);
  if (orientation === undefined) return form;
  const marker = Buffer.from([
    0xff, 0xe1, 0, 34, 69, 120, 105, 102, 0, 0,
    73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const original = Buffer.concat([jpeg.subarray(0, 2), marker, jpeg.subarray(2)]);
  form.set('avatar', new Blob([original]), 'synthetic.bin');
  for (const [name, value] of Object.entries({
    avatarCropX: 1, avatarCropY: 0, avatarCropSize: 4, avatarImageWidth: orientation <= 4 ? 8 : 6,
    avatarImageHeight: orientation <= 4 ? 6 : 8,
  })) form.set(name, String(value));
  return form;
}

function request(origin, base, path, init = {}) {
  return fetch(new URL('/api/v1/' + path, base), { ...init,
    headers: { origin, 'sec-fetch-site': 'same-origin', ...init.headers },
    signal: AbortSignal.timeout(105_000),
  });
}

function postJson(origin, base, path, input, headers = {}) {
  return request(origin, base, path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(input) });
}

async function failure(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal((await response.json()).error.code, code);
}

async function created(response, login, hasAvatar = false) {
  assert.equal(response.status, 201);
  for (const name of ['set-cookie', 'location', 'access-control-allow-origin']) assert.equal(response.headers.get(name), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const dto = await response.json();
  assert.deepEqual(Object.keys(dto).sort(), ['createdAt', 'hasAvatar', 'id', 'lastLoginAt', 'login', 'status']);
  assert.match(dto.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.equal(dto.login, login);
  assert.equal(dto.status, 'active');
  assert.equal(dto.lastLoginAt, null);
  assert.equal(dto.hasAvatar, hasAvatar);
  assert.equal(new Date(dto.createdAt).toISOString(), dto.createdAt);
  return dto;
}

async function login(origin, base, name) {
  const response = await postJson(origin, base, 'auth/login', { login: name, password }, { 'x-crm-auth': '1' });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const session = await response.json();
  assert.deepEqual(Object.keys(session.user).sort(), ['firstName', 'id', 'lastName', 'login', 'middleName']);
  return { cookie, 'x-crm-csrf': session.csrfToken };
}

// Intentionally withhold the remaining body to verify delivery of the response before the request.
function unfinished(url, headers, protocol, status, code) {
  return new Promise((resolve, reject) => {
    let requestStream;
    let connection;
    const chunks = [];
    let actual;
    const limit = setTimeout(() => {
      requestStream?.destroy();
      connection?.destroy();
      reject(new Error('Unfinished request did not receive a response'));
    }, 11_000);
    const settle = (error) => {
      clearTimeout(limit);
      requestStream?.destroy();
      connection?.destroy();
      if (error) reject(error);
      else {
        try {
          assert.equal(actual, status);
          assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { error: { code } });
          resolve();
        } catch (failure) { reject(failure); }
      }
    };
    const receive = (response) => {
      response.on('data', chunk => chunks.push(chunk));
      response.once('end', () => settle());
      response.once('error', settle);
    };
    if (protocol === 'h2') {
      connection = http2Connect(url.origin);
      connection.once('error', settle);
      requestStream = connection.request({ ':method': 'POST', ':path': url.pathname, ...headers });
      requestStream.once('response', head => { actual = head[':status']; });
      receive(requestStream);
    } else {
      requestStream = httpsRequest(url, { method: 'POST', headers }, response => {
        actual = response.statusCode;
        if (response.headers.connection !== 'close') {
          settle(new Error('HTTP/1.1 response did not close the connection'));
          return;
        }
        receive(response);
      });
      requestStream.once('error', settle);
    }
    requestStream.write('{');
  });
}

test('USERS-02 regression exercises production DI, PostgreSQL 17.12 and schema 000007', { skip: !enabled, timeout: 240_000 }, async t => {
  const config = loadConfiguration();
  assert.match(config.database.database, /^crm_users_02_c_[a-z0-9]{1,32}$/);
  assert.equal(config.database.user, 'crm_app');
  assert.ok(process.env.CRM_TEST_USERS_02_ADMIN_PASSWORD_FILE);
  const adminPassword = (await readFile(process.env.CRM_TEST_USERS_02_ADMIN_PASSWORD_FILE, 'utf8')).trim();
  assert.ok(adminPassword);
  const admin = new pg.Client({ ...config.database, user: 'postgres', password: adminPassword });
  await admin.connect();
  t.after(() => admin.end());
  assert.deepEqual((await admin.query("SELECT current_setting('server_version_num') AS version, pg_is_in_recovery() AS standby")).rows,
    [{ version: '170012', standby: false }]);
  assert.deepEqual((await admin.query('SELECT version FROM crm.schema_version')).rows, [{ version: 7 }]);
  assert.equal((await admin.query('SELECT count(*)::int AS count FROM crm.users')).rows[0].count, 0);
  assert.equal((await admin.query('SELECT completed_at FROM crm.installation_state WHERE id = 1')).rows[0].completed_at, null);

  if (!realStorage) t.mock.method(FileStorageClient, 'fromSecretFile', async () => {
    const client = new FileStorageClient(Buffer.alloc(32, 3).toString('base64url'));
    for (const method of ['reserve', 'upload', 'readRange', 'prepareAvatar', 'publish', 'cancel', 'remove', 'download']) {
      t.mock.method(client, method, () => assert.fail('JSON and text-only multipart use no File Storage requests'));
    }
    return client;
  });

  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false, bodyParser: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [...authRawRoutes, usersRawRoute, usersCreateRawRoute]);
  const database = app.get(DatabaseService);
  await database.verifyStartup();
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const origin = config.publicOrigin;
  const setup = await request(origin, base, 'initial-setup/complete', {
    method: 'POST', headers: { 'x-crm-setup': '1' },
    body: multipart({ ...fields(adminLogin), companyName: 'Synthetic USERS-02-C', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC' },
      realStorage ? 1 : undefined),
  });
  assert.equal(setup.status, 200);
  assert.equal(setup.headers.get('set-cookie'), null);
  const administrator = await login(origin, base, adminLogin);
  const create = (input, headers = administrator) => postJson(origin, base, 'users', input, headers);

  const rights = await database.query("SELECT current_user AS role, has_function_privilege(current_user, 'pg_catalog.pg_xact_status(xid8)', 'EXECUTE') AS status, has_function_privilege(current_user, 'pg_catalog.pg_current_xact_id_if_assigned()', 'EXECUTE') AS stamp");
  assert.deepEqual(rights.rows, [{ role: 'crm_app', status: true, stamp: true }]);
  await failure(await create(fields('fixture-unauthorized'), {}), 401, 'session_required');
  await failure(await create(fields('fixture-csrf'), { ...administrator, 'x-crm-csrf': 'bad' }), 403, 'csrf_invalid');
  await failure(await create(fields('fixture-origin'), { ...administrator, origin: 'https://other.example.test' }), 403, 'request_rejected');
  await failure(await create({ ...fields('fixture-role'), role: 'client_admin' }), 400, 'invalid_request');

  const saved = await created(await create(fields('fixture-created', 'É@EXAMPLE.INVALID')), 'fixture-created');
  const row = (await admin.query('SELECT role, status, auth_version, email, middle_name, position, last_login_at FROM crm.users WHERE id = $1', [saved.id])).rows[0];
  assert.deepEqual(row, { role: 'user', status: 'active', auth_version: '1', email: 'é@example.invalid',
    middle_name: null, position: null, last_login_at: null });
  assert.equal((await admin.query('SELECT count(*)::int AS count FROM crm.auth_sessions WHERE user_id = $1', [saved.id])).rows[0].count, 0);
  await failure(await create(fields('fixture-created')), 409, 'login_conflict');
  await failure(await create(fields('fixture-email', 'E\u0301@example.invalid')), 409, 'email_conflict');
  const ordinary = await login(origin, base, 'fixture-created');
  await failure(await create(fields('fixture-not-admin'), ordinary), 403, 'permission_denied');
  const adminSession = await request(origin, base, 'auth/session', { headers: administrator });
  assert.equal(adminSession.status, 200);
  assert.equal((await adminSession.json()).csrfToken, administrator['x-crm-csrf']);
  const list = await request(origin, base, 'users?login=fixture-created', { headers: administrator });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).items.find(item => item.login === 'fixture-created')?.id, saved.id);

  for (const [left, right, conflict] of [
    [fields('fixture-race'), fields('fixture-race', 'different@example.invalid'), 'login_conflict'],
    [fields('fixture-race-a', 'À@example.invalid'), fields('fixture-race-b', 'A\u0300@example.invalid'), 'email_conflict'],
  ]) {
    const responses = await Promise.all([create(left), create(right)]);
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
    await failure(responses.find(response => response.status === 409), 409, conflict);
    await responses.find(response => response.status === 201).json();
  }
  await created(await request(origin, base, 'users', {
    method: 'POST', headers: administrator, body: multipart({ ...fields('fixture-multipart'), telegram: 'null' }),
  }), 'fixture-multipart');
  assert.equal((await admin.query("SELECT telegram FROM crm.users WHERE login = 'fixture-multipart'")).rows[0].telegram, 'null');

  await t.test('recover a confirmed commit and a confirmed abort using the real XID functions', async t => {
    const transaction = database.transaction.bind(database);
    let loss = 'commit';
    t.mock.method(database, 'transaction', async (operation, options) => {
      if (!options?.beforeCommit || !loss) return transaction(operation, options);
      const simulated = loss;
      loss = undefined;
      if (simulated === 'rollback') return transaction(operation, {
        ...options,
        beforeCommit: () => { options.beforeCommit(); throw new DatabaseFailure('commit_unknown'); },
      });
      await transaction(operation, options);
      throw new DatabaseFailure('commit_unknown');
    });
    await created(await create(fields('fixture-commit')), 'fixture-commit');
    loss = 'rollback';
    await failure(await create(fields('fixture-abort')), 503, 'users_unavailable');
    assert.equal((await admin.query("SELECT count(*)::int AS count FROM crm.users WHERE login = 'fixture-abort'")).rows[0].count, 0);
  });

  await t.test('real File Storage accepts EXIF 1–8 and metadata match each object', { skip: !realStorage }, async () => {
    const fileClient = app.get(FileStorageClient);
    for (let orientation = 1; orientation <= 8; orientation++) {
      const loginName = 'fixture-avatar-' + orientation;
      const response = await request(origin, base, 'users', {
        method: 'POST', headers: administrator, body: multipart(fields(loginName), orientation),
      });
      const dto = await created(response, loginName, true);
      const { rows: [file] } = await admin.query('SELECT id, media_type, size_bytes, sha256 FROM crm.files WHERE avatar_user_id = $1', [dto.id]);
      assert.equal(file.media_type, 'image/webp');
      const chunks = [];
      const sink = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
      await fileClient.download(file.id, 'avatar', { sizeBytes: file.size_bytes, sha256: file.sha256.toString('hex') }, sink);
      const bytes = Buffer.concat(chunks);
      assert.equal(bytes.length, file.size_bytes);
      assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
      assert.deepEqual(createHash('sha256').update(bytes).digest(), file.sha256);
    }
  });

  for (const [mode, env] of [
    ['Caddy', 'CRM_TEST_USERS_02_CADDY_ORIGIN'], ['External Proxy', 'CRM_TEST_USERS_02_EXTERNAL_ORIGIN'],
  ]) {
    const target = process.env[env];
    await t.test(mode + ' delivers early rejection and timeout through HTTPS', { skip: !target }, async () => {
      const url = new URL(target);
      assert.equal(url.protocol, 'https:');
      assert.equal(url.origin, target);
      assert.equal(url.origin, origin);
      assert.match(url.hostname, /^(?:localhost|127\.0\.0\.1|[a-z0-9.-]+\.test)$/);
      const active = await login(url.origin, url.origin, adminLogin);
      const path = new URL('/api/v1/users', url);
      const transport = { origin: url.origin, 'content-type': 'application/json', 'content-length': '100' };
      for (const protocol of ['http/1.1', 'h2']) {
        await unfinished(path, transport, protocol, 401, 'session_required');
        await unfinished(path, { ...transport, ...active }, protocol, 408, 'request_timeout');
      }
    });
  }

  await t.test('revocation while creation waits for the actor lock prevents insertion', async t => {
    const observer = new pg.Client({ ...config.database, user: 'postgres', password: adminPassword });
    await observer.connect();
    t.after(() => observer.end());

    const { rows: [{ id, pid }] } = await admin.query(
      'SELECT id, pg_backend_pid() AS pid FROM crm.users WHERE login = $1', [adminLogin]);
    const current = await login(origin, base, adminLogin);
    await admin.query('BEGIN');
    let waiting;
    try {
      await admin.query('SELECT id FROM crm.users WHERE id = $1 FOR UPDATE', [id]);
      waiting = create(fields('fixture-revoked'), current);
      for (let i = 0; i < 80; i++) {
        const { rows: [{ blocked }] } = await observer.query(`
          SELECT EXISTS (
            SELECT FROM pg_stat_activity AS activity
            WHERE activity.datname = current_database() AND activity.usename = 'crm_app'
              AND activity.state = 'active' AND activity.wait_event_type = 'Lock'
              AND btrim(activity.query, E' \n\r\t') = $2
              AND $1::integer = ANY(pg_blocking_pids(activity.pid))
          ) AS blocked`, [pid, 'SELECT status, role, auth_version FROM crm.users WHERE id = $1 FOR SHARE']);
        if (blocked) {
          await admin.query('DELETE FROM crm.auth_sessions WHERE user_id = $1', [id]);
          await admin.query('COMMIT');
          await failure(await waiting, 401, 'session_required');
          assert.equal((await admin.query("SELECT count(*)::int AS count FROM crm.users WHERE login = 'fixture-revoked'")).rows[0].count, 0);
          return;
        }
        await delay(15);
      }
      assert.fail('The request did not reach the actor lock');
    } finally {
      await admin.query('ROLLBACK');
      await waiting?.catch(() => undefined);
    }
  });
});
