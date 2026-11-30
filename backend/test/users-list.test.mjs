import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { AppModule } from '../../dist/backend/app.module.js';
import { AuthController } from '../../dist/backend/auth/auth.controller.js';
import { AuthGuard, activeSession, authorizationContext } from '../../dist/backend/auth/auth.guard.js';
import { authRawRoutes } from '../../dist/backend/auth/auth-http.js';
import { AuthService } from '../../dist/backend/auth/auth.service.js';
import { LoginRateLimit } from '../../dist/backend/auth/login-rate-limit.js';
import { PUBLIC_ORIGIN } from '../../dist/backend/config/config.module.js';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { FileStorageClient } from '../../dist/backend/file-storage/file-storage.client.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { PermissionEngine } from '../../dist/backend/permissions/permission-engine.js';
import { UsersListGuard } from '../../dist/backend/permissions/users-list.guard.js';
import { hashPassword } from '../../dist/backend/security/password-hash.js';
import { usersRawRoute } from '../../dist/backend/users/users-http.js';
import { UsersListCursor } from '../../dist/backend/users/users-list-cursor.js';
import { parseUsersListQuery } from '../../dist/backend/users/users-list-query.js';
import { UsersListService } from '../../dist/backend/users/users-list.service.js';
import { UsersCreateService } from '../../dist/backend/users/users-create.service.js';
import { usersListStatement } from '../../dist/backend/users/users-list-sql.js';
import { UsersController } from '../../dist/backend/users/users.controller.js';

const date = '2026-11-30T12:30:00.000Z';
const later = '2026-11-30T12:30:00.001Z';
const adminId = '26000000-0000-4000-8000-000000000001';
const origin = 'https://users-fixture.invalid';
const path = '/api/v1/users';
const makeQuery = values => new URLSearchParams(values).toString();

test('default and complete query produce the approved values without normalizing e-mail in Node.js', () => {
  assert.deepEqual(parseUsersListQuery(''), {
    filters: {}, sortBy: 'createdAt', sortDir: 'desc', pageSize: 25, cursor: undefined,
  });
  const list = {
    login: 'FIXTURE._-A', lastName: '  Ёлкин ', firstName: 'Иван', middleName: 'Иванович', position: '_%',
    email: '  A\u0301@EXAMPLE  ', telegram: ' Team ', whatsapp: 'W+1', max: 'MAX',
    phone: '+71234', status: 'disabled', createdAtFrom: date, createdAtTo: later,
    lastLoginAtFrom: '0001-01-01T00:00:00.000Z', lastLoginAtTo: '9999-12-31T23:59:59.999Z',
    sortBy: 'lastLoginAt', sortDir: 'asc', pageSize: 100, cursor: 'abc.def',
  };
  const { sortBy, sortDir, pageSize, cursor, ...filters } = list;
  assert.deepEqual(parseUsersListQuery(makeQuery(list)), {
    filters: { ...filters, lastName: 'Ёлкин', email: 'A\u0301@EXAMPLE', telegram: 'Team' },
    sortBy, sortDir, pageSize, cursor,
  });
  assert.equal(parseUsersListQuery('position=left+right').filters.position, 'left right');
  assert.equal(parseUsersListQuery('position=%2520').filters.position, '%20');
  assert.equal(parseUsersListQuery('sortBy=firstName').sortDir, 'asc');
  assert.equal(parseUsersListQuery('sortBy=lastLoginAt').sortDir, 'desc');
  assert.equal(parseUsersListQuery('sortDir=asc').sortDir, 'asc');
});

test('strict query rejects ambiguous parameters, invalid encoding, controls and invalid dates', () => {
  const invalid = [
    '&', '=x', 'status', 'status=', 'status=active&', 'status=ACTIVE', 'status= active',
    'pageSize=025', 'pageSize=25.0', 'pageSize=1e2', 'pageSize=50&%70ageSize=50',
    'sortDir=DESC', 'sortBy=id', 'sortBy=last_name', 'role=client_admin', '__proto__=x',
    'lastName=%', 'lastName=%FF', 'lastName=%C0%80', 'lastName=%ED%A0%80', 'lastName=%00',
    'lastName=%C2%85', 'lastName=%09', 'lastName=Имя', 'lastName=abc#fragment', 'max=+',
    'email=a%20b', 'email=a%C2%85b', 'email=a@b@c', 'phone=+7', 'phone=%2B', 'phone=9-9',
    'phone=1234567890123456', 'login=foo+bar', 'login=%D0%AF',
    'createdAtFrom=2026-02-29T00:00:00.000Z', 'createdAtTo=2026-11-31T00:00:00.000Z',
    'createdAtTo=2026-11-30T24:00:00.000Z', 'createdAtTo=0000-01-01T00:00:00.000Z',
    'lastLoginAtTo=2026-11-30T12:30:00Z', 'lastLoginAtTo=2026-11-30T12:30:00.000%2B00:00',
    makeQuery({ createdAtFrom: date, createdAtTo: date }),
    makeQuery({ lastLoginAtFrom: later, lastLoginAtTo: date }),
    Array.from({ length: 20 }, () => 'login=a').join('&'),
  ];
  for (const raw of invalid) assert.throws(() => parseUsersListQuery(raw), { code: 'invalid_request' }, raw);
  assert.equal(parseUsersListQuery('createdAtFrom=2024-02-29T00:00:00.000Z').filters.createdAtFrom,
    '2024-02-29T00:00:00.000Z');
});

test('decoded Unicode and ASCII wire limits are inclusive', () => {
  for (const [name, length, character] of [
    ['login', 64, 'A'], ['lastName', 100, '😀'], ['firstName', 100, 'я'], ['middleName', 100, 'y'],
    ['position', 100, 'x'], ['email', 254, 'a'], ['telegram', 256, 'я'], ['whatsapp', 256, 'x'],
    ['max', 256, 'x'], ['phone', 15, '1'], ['cursor', 256, 'x'],
  ]) {
    assert.doesNotThrow(() => parseUsersListQuery(makeQuery({ [name]: character.repeat(length) })));
    assert.throws(() => parseUsersListQuery(makeQuery({ [name]: character.repeat(length + 1) })), { code: 'invalid_request' });
  }
  const exact = 'telegram=' + encodeURIComponent('😀'.repeat(256)) + '&whatsapp=' + encodeURIComponent('я'.repeat(167)) + 'abc';
  assert.equal(exact.length, 4096);
  assert.doesNotThrow(() => parseUsersListQuery(exact));
  assert.throws(() => parseUsersListQuery(exact + 'a'), { code: 'invalid_request' });
  for (const pageSize of [10, 25, 50, 100]) assert.equal(parseUsersListQuery('pageSize=' + pageSize).pageSize, pageSize);
});

test('SQL uses approved functions, identical predicates, bound values and a total order for all sort keys', () => {
  const sorts = {
    login: 'u.login', lastName: 'u.last_name', firstName: 'u.first_name', middleName: 'u.middle_name',
    email: 'u.email', position: 'u.position', phone: 'u.phone', telegram: 'u.telegram',
    whatsapp: 'u.whatsapp', max: 'u.max', status: 'u.status', createdAt: 'u.created_at', lastLoginAt: 'u.last_login_at',
  };
  for (const [sortBy, column] of Object.entries(sorts)) {
    for (const sortDir of ['asc', 'desc']) {
      const { sql, values } = usersListStatement(parseUsersListQuery(makeQuery({
        sortBy, sortDir, pageSize: 10, lastName: "a'%_;SELECT", email: 'É@EXAMPLE',
        createdAtFrom: date, lastLoginAtTo: later, phone: '+71',
      })), adminId);
      assert.deepEqual(values, [adminId, 11, "a'%_;SELECT", 'É@EXAMPLE', '+71', date, later]);
      assert.ok(sql.includes(column));
      assert.doesNotMatch(sql, /SELECT \*|OFFSET|password_hash|auth_version|token_digest|É@EXAMPLE|a'%_/i);
      assert.equal((sql.match(/u\.created_at >= \$6::timestamptz/g) ?? []).length, 2);
      assert.equal((sql.match(/u\.last_login_at < \$7::timestamptz/g) ?? []).length, 2);
      assert.match(sql, /normalize\(lower\(normalize\(\$4::text, NFC\) COLLATE pg_catalog\."und-x-icu"\), NFC\)/);
      assert.match(sql, /strpos\(u\.email COLLATE pg_catalog\."C"/);
      const dir = sortDir.toUpperCase();
      assert.ok(sql.includes('ORDER BY p.k ' + dir + ' NULLS LAST, p.id ' + dir));
      const comparison = sortDir === 'asc' ? '>' : '<';
      assert.ok(sql.includes('s.k IS NOT DISTINCT FROM a.k AND u.id ' + comparison + ' a.id'));
      assert.ok(sql.includes('s.k IS NULL OR s.k ' + comparison + ' a.k'));
      assert.equal(sql.includes('SS.US'), sortBy === 'createdAt' || sortBy === 'lastLoginAt');
      assert.match(sql, /f\.avatar_user_id = p\.id/);
    }
  }
});

test('cursor matches the DEC-095 HMAC format and rejects replay with a changed query or key', () => {
  const key = Buffer.alloc(32, 5);
  const cursors = new UsersListCursor(key);
  const query = parseUsersListQuery(makeQuery({ email: 'É@EXAMPLE', phone: '+7', status: 'disabled', pageSize: 10 }));
  const sortKey = '2026-11-30T12:30:00.000003Z';
  const tag = (purpose, content) => createHmac('sha256', key).update('crm-users-' + purpose + ':v1\n' + content).digest('base64url');
  const expectedQueryTag = tag('query', JSON.stringify([
    'createdAt', 'desc', 10, null, null, null, null, null, 'É@EXAMPLE', null, null, null, '+7', 'disabled',
    null, null, null, null,
  ]));
  const expectedKeyTag = tag('anchor', JSON.stringify([adminId, 'createdAt', sortKey]));
  const payload = Buffer.from(JSON.stringify([1, adminId, expectedQueryTag, expectedKeyTag])).toString('base64url');
  const cursor = cursors.encode(query, adminId, sortKey);
  assert.equal(cursor, payload + '.' + tag('cursor', payload));
  assert.ok(cursor.length < 256);
  const anchor = cursors.decode({ ...query, cursor });
  assert.deepEqual(anchor, { id: adminId, keyTag: expectedKeyTag });
  assert.ok(cursors.matches(query, anchor, sortKey));
  assert.equal(cursors.matches(query, anchor, '2026-11-30T12:30:00.000004Z'), false);
  const nullCursor = cursors.encode(query, adminId, null);
  assert.ok(cursors.matches(query, cursors.decode({ ...query, cursor: nullCursor }), null));

  const badVersion = Buffer.from(JSON.stringify([2, adminId, expectedQueryTag, expectedKeyTag])).toString('base64url');
  const badSignature = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1);
  for (const value of [badVersion + '.' + tag('cursor', badVersion), badSignature, cursor + '=', cursor + '.x', 'x'.repeat(257)]) {
    assert.throws(() => cursors.decode({ ...query, cursor: value }), { code: 'invalid_request' });
  }
  for (const changed of [
    { sortBy: 'lastName' }, { sortDir: 'asc' }, { pageSize: 25 }, { filters: { ...query.filters, email: 'different' } },
  ]) assert.throws(() => cursors.decode({ ...query, ...changed, cursor }), { code: 'invalid_request' });
  assert.throws(() => new UsersListCursor(Buffer.alloc(32, 6)).decode({ ...query, cursor }), { code: 'invalid_request' });
});

const row = {
  time_zone: 'Europe/Moscow', anchor_id: null, anchor_key: null, page_key: '2026-11-30T12:30:00.000005Z',
  id: adminId, login: 'fixture-admin', last_name: 'Fixture', first_name: 'Admin', middle_name: null,
  email: 'fixture-admin@example.invalid', position: null, phone: null, telegram: null, whatsapp: null, max: null,
  status: 'active', created_at: new Date(date), last_login_at: null, has_avatar: true,
};
const item = {
  id: adminId, login: row.login, lastName: 'Fixture', firstName: 'Admin', middleName: null,
  email: row.email, position: null, phone: null, telegram: null, whatsapp: null, max: null,
  status: 'active', createdAt: date, lastLoginAt: null, hasAvatar: true,
};

test('list returns only the public DTO, uses pageSize plus one, and distinguishes empty and stale results', async () => {
  const statements = [];
  let nextRows;
  const list = new UsersListService({
    async query(sql, values) { statements.push([sql, values]); return { rows: nextRows }; },
  });
  for (const pageSize of [10, 25, 50, 100]) {
    const query = parseUsersListQuery('pageSize=' + pageSize);
    nextRows = Array.from({ length: pageSize + 1 }, (_, i) => ({
      ...row, id: '26000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'), password_hash: 'fixture',
    }));
    const first = await list.list(query);
    assert.deepEqual(first.items[0], item);
    assert.equal(first.items.length, pageSize);
    assert.ok(first.nextCursor);
    assert.deepEqual(statements.at(-1)[1], [null, pageSize + 1]);
    const anchor = first.items.at(-1).id;
    nextRows = [{ ...row, status: 'disabled', anchor_id: anchor, anchor_key: row.page_key }];
    const last = await list.list({ ...query, cursor: first.nextCursor });
    assert.equal(last.items[0].status, 'disabled');
    assert.equal(last.nextCursor, null);
    assert.deepEqual(statements.at(-1)[1], [anchor, pageSize + 1]);
    nextRows[0].anchor_key = '2026-11-30T12:30:00.000004Z';
    await assert.rejects(list.list({ ...query, cursor: first.nextCursor }), { code: 'cursor_stale' });
    nextRows = [{ ...row, id: null }];
    await assert.rejects(list.list({ ...query, cursor: first.nextCursor }), { code: 'cursor_stale' });
    assert.deepEqual(await list.list(query), { items: [], pageSize, nextCursor: null, timeZone: 'Europe/Moscow' });
    const calls = statements.length;
    await assert.rejects(list.list({ ...query, cursor: 'invalid' }), { code: 'invalid_request' });
    assert.equal(statements.length, calls);
  }
});

test('permission guard fails closed for missing, inconsistent or unknown authorization and evaluation failure', () => {
  const session = { user: { id: adminId } };
  const guard = new UsersListGuard(new PermissionEngine());
  const check = (properties, actualGuard = guard) => actualGuard.canActivate({
    switchToHttp: () => ({ getRequest: () => properties }),
  });
  for (const identity of [
    {}, { [activeSession]: session }, { [authorizationContext]: { userId: adminId, role: 'client_admin' } },
    { [activeSession]: session, [authorizationContext]: { userId: 'other', role: 'client_admin' } },
    { [activeSession]: session, [authorizationContext]: { userId: adminId, role: 'root' } },
  ]) assert.throws(() => check(identity), { code: 'permission_unavailable' });
  const request = { [activeSession]: session, [authorizationContext]: { userId: adminId, role: 'client_admin' } };
  assert.equal(check(request), true);
  assert.throws(() => check(request, new UsersListGuard({ permits() { throw new Error('fixture private'); } })),
    { code: 'permission_unavailable' });
  request[authorizationContext].role = 'user';
  assert.throws(() => check(request), { code: 'permission_denied' });
});

function rawGet(base, url, headers, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request(base + url, { method, headers, signal: AbortSignal.timeout(4000) }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', part => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('Nest API applies transport, Auth and permission gates, and keeps login and session DTOs public', async t => {
  const password = 'synthetic fixture password 01B';
  const secret = randomBytes(32);
  const digest = createHash('sha256').update(secret).digest();
  const cookie = '__Host-crm_session=' + secret.toString('base64url');
  const account = {
    id: adminId, login: row.login, last_name: 'Fixture', first_name: 'Admin', middle_name: null,
    password_hash: await hashPassword(password), auth_version: '1', status: 'active', completed: true,
    expires_at: new Date(Date.now() + 3_600_000), role: 'client_admin',
  };
  let authCalls = 0;
  let listCalls = 0;
  let liveSession = true;
  let authError = false;
  let listError;
  let permissionError = false;
  const engine = new PermissionEngine();
  const database = {
    async query(sql, values) {
      if (sql.includes('installation_state')) return { rows: [account] };
      if (sql.includes('JOIN crm.users u')) {
        authCalls++;
        if (authError) throw new DatabaseFailure('unavailable');
        assert.match(sql, /u\.role/);
        assert.match(sql, /s\.expires_at > clock_timestamp\(\)/);
        assert.match(sql, /u\.status = 'active' AND u\.auth_version = s\.auth_version/);
        const valid = liveSession && account.status === 'active' && account.expires_at > new Date() && values[0].equals(digest);
        return { rows: valid ? [account] : [] };
      }
      if (sql.startsWith('DELETE')) return { rows: [] }; // Auth cleanup is unrelated to the list.
      listCalls++;
      if (listError) throw listError;
      return { rows: [row] };
    },
    async transaction(fn) {
      return fn({ async query() { return { rows: [account], rowCount: 1 }; } });
    },
  };
  class FixtureModule {}
  Module({
    controllers: [AuthController, UsersController],
    providers: [
      { provide: DatabaseService, useValue: database },
      { provide: PUBLIC_ORIGIN, useValue: origin },
      { provide: PermissionEngine, useValue: {
        permits(permission, role) {
          if (permissionError) throw new Error('synthetic private error');
          return engine.permits(permission, role);
        },
      } },
      LoginRateLimit, AuthService, UsersListGuard, UsersListService,
      { provide: UsersCreateService, useValue: { create: () => assert.fail('GET cannot create a user') } },
      { provide: APP_GUARD, useClass: AuthGuard },
    ],
  })(FixtureModule);
  const app = await NestFactory.create(FixtureModule, { logger: false, bodyParser: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [...authRawRoutes, usersRawRoute]);
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const get = (target = path, headers = { cookie }) => fetch(base + target, { headers, signal: AbortSignal.timeout(4000) });
  async function failure(response, status, code) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await response.json(), { error: { code } });
  }
  await failure(await get(path, {}), 401, 'session_required');
  liveSession = false;
  await failure(await get(), 401, 'session_required');
  liveSession = true;
  const expires = account.expires_at;
  account.expires_at = new Date(0);
  await failure(await get(), 401, 'session_required');
  account.expires_at = expires;
  account.status = 'disabled';
  await failure(await get(), 401, 'session_required');
  account.status = 'active';
  account.role = 'user';
  await failure(await get(path, { cookie, 'x-role': 'client_admin' }), 403, 'permission_denied');
  account.role = 'invalid';
  await failure(await get(), 503, 'permission_unavailable');
  account.role = 'client_admin';
  permissionError = true;
  await failure(await get(), 503, 'permission_unavailable');
  permissionError = false;
  authError = true;
  await failure(await get(), 503, 'auth_unavailable');
  authError = false;
  assert.equal(listCalls, 0);

  const beforeTransport = authCalls;
  for (const [target, headers] of [
    [path, { 'content-length': '1', 'content-type': 'application/json' }],
    [path, { 'content-length': '00' }],
    [path, { 'transfer-encoding': 'chunked' }],
    [path + '/', {}], ['/api/v1/USERS', {}],
  ]) {
    const response = await rawGet(base, target, { cookie, ...headers });
    assert.equal(response.status, 400, target);
    assert.deepEqual(JSON.parse(response.text), { error: { code: 'invalid_request' } });
    assert.equal(response.headers['cache-control'], 'no-store');
    if (headers['content-length'] || headers['transfer-encoding']) assert.equal(response.headers.connection, 'close');
  }
  assert.equal((await rawGet(base, path, { cookie }, 'HEAD')).status, 400);
  assert.equal(authCalls, beforeTransport);
  for (const target of ['?role=client_admin', '?%6cogin=a&login=b', '?firstName=%C0%80', '?email=sensitive&cursor=broken']) {
    await failure(await get(path + target), 400, 'invalid_request');
  }

  const ok = await get(path, { cookie, 'content-length': '0', origin: 'https://foreign.invalid' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.equal(ok.headers.get('set-cookie'), null);
  assert.equal(ok.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await ok.json(), { items: [item], pageSize: 25, nextCursor: null, timeZone: 'Europe/Moscow' });
  listError = new DatabaseFailure('unavailable');
  await failure(await get(), 503, 'users_unavailable');
  listError = new Error('synthetic private error');
  await failure(await get(), 500, 'users_list_failed');

  const loginResponse = await fetch(base + '/api/v1/auth/login', {
    method: 'POST', headers: { origin, 'x-crm-auth': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ login: row.login, password }),
  });
  for (const response of [loginResponse, await get('/api/v1/auth/session')]) {
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(Object.keys(data).sort(), ['csrfToken', 'expiresAt', 'user']);
    assert.deepEqual(data.user, { id: adminId, login: row.login, lastName: 'Fixture', firstName: 'Admin', middleName: null });
  }
});


test('production AppModule resolves the list guard and denies an unauthenticated request', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'crm-users-module-'));
  const passwordFile = join(directory, 'synthetic-password');
  t.after(async () => { await unlink(passwordFile); await rmdir(directory); });
  await writeFile(passwordFile, 'synthetic module wiring fixture', { mode: 0o600 });
  const configuration = {
    CRM_PG_HOST: '127.0.0.1', CRM_PG_PORT: '1', CRM_PG_DATABASE: 'crm_users_01_b_fixture',
    CRM_PG_USER: 'crm_app', CRM_PG_PASSWORD_FILE: passwordFile,
    CRM_REDIS_HOST: '127.0.0.1', CRM_REDIS_PORT: '1', CRM_REDIS_USER: 'crm-app',
    CRM_REDIS_PASSWORD_FILE: passwordFile, CRM_PUBLIC_ORIGIN: origin,
  };
  const previous = Object.fromEntries(Object.keys(configuration).map(name => [name, process.env[name]]));
  Object.assign(process.env, configuration);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const storage = new FileStorageClient(Buffer.alloc(32).toString('base64url'));
  const loadStorage = t.mock.method(FileStorageClient, 'fromSecretFile', async () => storage);
  const closeStorage = t.mock.method(storage, 'close');
  const app = await NestFactory.create(AppModule, { abortOnError: false, logger: false, bodyParser: false });
  t.after(async () => {
    await app.close();
    assert.equal(closeStorage.mock.callCount(), 1);
  });
  assert.equal(loadStorage.mock.callCount(), 1);
  registerHttpBodyParsers(app, [...authRawRoutes, usersRawRoute]);
  await app.listen(0, '127.0.0.1');
  const response = await fetch((await app.getUrl()) + path, { signal: AbortSignal.timeout(4000) });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { error: { code: 'session_required' } });
});
