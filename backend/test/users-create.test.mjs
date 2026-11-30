import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { AuthGuard, activeSession, authorizationContext } from '../../dist/backend/auth/auth.guard.js';
import { AuthFailure, csrfToken, sessionCookie } from '../../dist/backend/auth/auth-http.js';
import { AuthService } from '../../dist/backend/auth/auth.service.js';
import { PUBLIC_ORIGIN } from '../../dist/backend/config/config.module.js';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { FileStorageError } from '../../dist/backend/file-storage/file-storage.client.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { PermissionsModule } from '../../dist/backend/permissions/permissions.module.js';
import { PermissionEngine } from '../../dist/backend/permissions/permission-engine.js';
import { UsersCreateGuard } from '../../dist/backend/permissions/users-create.guard.js';
import { hashPassword } from '../../dist/backend/security/password-hash.js';
import { validateUsersJson } from '../../dist/backend/users/users-create.dto.js';
import { usersCreateRawRoute, maxUsersJson, acceptUsersCreate, usersCreateOperation }
  from '../../dist/backend/users/users-create-http.js';
import { UsersCreateService } from '../../dist/backend/users/users-create.service.js';
import { UsersController } from '../../dist/backend/users/users.controller.js';
import { UsersListService } from '../../dist/backend/users/users-list.service.js';
import { usersRawRoute } from '../../dist/backend/users/users-http.js';

const origin = 'https://users-create.example.test';
const actor = { userId: 'aa000000-0000-4000-8000-000000000001', digest: Buffer.alloc(32, 4) };
const credentials = { login: 'test.account', password: ' Synthetic e\u0301 password ', lastName: ' Example ', firstName: 'Тест', email: ' E@EXAMPLE.INVALID ' };
const email = 'e@example.invalid';
const attempt = { id: 'bb000000-0000-4000-8000-000000000001', epoch: 'isolated-attempt' };
const jpeg = Buffer.from([255, 216, 1, 2, 255, 217]);
const source = { sizeBytes: jpeg.length, sha256: createHash('sha256').update(jpeg).digest('hex') };
const webp = { sizeBytes: 16, sha256: 'ab'.repeat(32) };
const time = new Date('2026-11-30T01:02:03.123Z');

function body(value) {
  return Readable.from([Buffer.isBuffer(value) ? value : Buffer.from(value)]);
}

function form(fields, avatar, extras = []) {
  const values = Object.entries(fields).map(([name, value]) => [name, value, false]);
  if (avatar) values.push(
    ['avatar', avatar, true], ['avatarCropX', '1'], ['avatarCropY', '0'], ['avatarCropSize', '2'],
    ['avatarImageWidth', '3'], ['avatarImageHeight', '2'],
  );
  values.push(...extras);
  const bytes = [];
  for (const [name, value, file] of values) {
    bytes.push(Buffer.from('--fixture\r\nContent-Disposition: form-data; name="' + name + '"' +
      (file ? '; filename="synthetic.bin"\r\nContent-Type: application/octet-stream' : '') + '\r\n\r\n'));
    bytes.push(Buffer.from(value), Buffer.from('\r\n'));
  }
  bytes.push(Buffer.from('--fixture--\r\n'));
  return body(Buffer.concat(bytes));
}

const jsonInput = { kind: 'json', contentType: 'application/json' };
const multipartInput = { kind: 'multipart', contentType: 'multipart/form-data; boundary=fixture' };

function fixture(options = {}) {
  const calls = [];
  let inTransaction = false;
  let inserted;
  const stamp = { xid: '333', database: 'synthetic', postmaster: '2026-11-30 01:00:00.001002+00', standby: false };
  const database = {
    async query(sql) {
      assert.match(sql, /normalize\(lower\(normalize/);
      calls.push('canonical');
      return { rows: [{ email, length: email.length, valid: options.emailValid ?? true }] };
    },
    async transaction(run, hooks) {
      hooks.beforeBegin?.();
      calls.push('begin');
      inTransaction = true;
      try {
        const result = await run({ async query(sql, values) {
          if (sql.startsWith('SET')) return {};
          if (sql.includes('FROM crm.users WHERE id = $1 FOR SHARE')) {
            calls.push('lock-user');
            return { rows: [{ status: 'active', role: options.role ?? 'client_admin', auth_version: '1' }] };
          }
          if (sql.includes('FROM crm.auth_sessions') && sql.includes('FOR SHARE')) {
            calls.push('lock-session');
            assert.deepEqual(values, [actor.userId, actor.digest, '1']);
            return { rowCount: options.revoked ? 0 : 1 };
          }
          if (sql.includes('expires_at > clock_timestamp()')) {
            calls.push('clock-after-locks');
            return { rows: [{ session_current: !options.expired }] };
          }
          if (sql.includes('INSERT INTO crm.users')) {
            calls.push('insert-user');
            if (options.constraint) throw new DatabaseFailure('query_failed', {
              sqlState: '23505', schema: 'crm', table: 'users', constraint: options.constraint,
            });
            assert.match(sql, /'user'\)/);
            assert.equal(values[5], email);
            assert.match(values[11], /^\$argon2id\$/);
            inserted = values;
            return { rowCount: 1, rows: [{ id: values[0], login: values[1], status: 'active', created_at: time, last_login_at: null }] };
          }
          if (sql.includes('INSERT INTO crm.files')) {
            calls.push('insert-file');
            assert.deepEqual(values, [attempt.id, inserted[0], webp.sizeBytes, Buffer.from(webp.sha256, 'hex')]);
            if (options.fileInsertFails) throw new DatabaseFailure('query_failed');
            return { rowCount: 1 };
          }
          if (sql.includes('pg_current_xact_id_if_assigned')) {
            calls.push('stamp');
            return { rows: [stamp] };
          }
          if (sql.includes('pg_xact_status')) {
            calls.push('probe');
            assert.deepEqual(values, [stamp.xid, stamp.database, stamp.postmaster]);
            assert.match(sql, /CASE WHEN NOT pg_catalog.pg_is_in_recovery/);
            return { rows: [{ status: options.outcome }] };
          }
          if (sql.includes('SELECT id, login, email')) return { rows: [{ id: inserted[0], login: inserted[1], email }] };
          if (sql.includes('FROM crm.files')) {
            calls.push('find-binding');
            return { rows: options.binding || options.outcome === 'committed' ? [{
              id: attempt.id, avatar_user_id: inserted[0], media_type: 'image/webp',
              size_bytes: webp.sizeBytes, sha256: Buffer.from(webp.sha256, 'hex'),
            }] : [] };
          }
          assert.fail('Unexpected SQL');
        } });
        hooks.beforeCommit?.();
        if (hooks.verifyCommitOnError) {
          calls.push('commit');
          if (options.unknownCommit) {
            options.afterLostCommit?.();
            throw new DatabaseFailure('commit_unknown');
          }
        }
        return result;
      } finally {
        inTransaction = false;
      }
    },
  };
  let publishCount = 0;
  let published = false;
  const storage = {
    async reserve() { assert.equal(inTransaction, false); calls.push('reserve'); return attempt; },
    async upload(upload, kind, stream) {
      assert.equal(inTransaction, false);
      calls.push('upload');
      if (options.uploadError) throw new FileStorageError('storage_unavailable');
      assert.deepEqual(upload, attempt);
      assert.equal(kind, 'avatar');
      assert.deepEqual(Buffer.concat(await Array.fromAsync(stream)), jpeg);
      return source;
    },
    async readRange(upload, fingerprint, offset, length) {
      assert.equal(inTransaction, false);
      assert.deepEqual([upload, fingerprint], [attempt, source]);
      return jpeg.subarray(offset, offset + length);
    },
    async prepareAvatar(upload, type, sha256, crop) {
      assert.equal(inTransaction, false);
      calls.push('prepare');
      assert.deepEqual([upload, type, sha256, crop], [attempt, 'image/jpeg', source.sha256, {
        x: 1, y: 0, size: 2, imageWidth: 3, imageHeight: 2,
      }]);
      options.afterPrepare?.();
      return webp;
    },
    async publish(upload, fingerprint) {
      assert.equal(inTransaction, false);
      calls.push('publish');
      assert.deepEqual([upload, fingerprint], [attempt, webp]);
      if (++publishCount <= (options.publishFailures ?? 0)) throw new FileStorageError('storage_timeout');
      published = true;
    },
    async cancel(upload, signal) {
      assert.equal(inTransaction, false);
      assert.equal(signal.aborted, false);
      assert.deepEqual(upload, attempt);
      calls.push('cancel');
      if (options.cancelFails) throw new FileStorageError('storage_unavailable');
      options.afterCancel?.(signal);
      return options.cancel ?? (published ? 'published' : 'canceled');
    },
    async remove(id, sha256) {
      assert.equal(inTransaction, false);
      calls.push('remove');
      assert.deepEqual([id, sha256], [attempt.id, webp.sha256]);
    },
  };
  const service = new UsersCreateService(database, storage, new PermissionEngine());
  return { calls, stored: () => inserted,
    run(request = body(JSON.stringify(credentials)), input = jsonInput, operation = {}) {
      return service.create(request, input, actor, {
        deadline: performance.now() + 90_000, signal: new AbortController().signal, commitSent: false, ...operation,
      });
    },
  };
}

test('creation DTO keeps password spaces and applies exact optional, Unicode and field caps', () => {
  const result = validateUsersJson({ ...credentials, middleName: null, position: ' ', phone: ' +7123 ',
    telegram: 'я'.repeat(256), whatsapp: 'null', max: '' });
  assert.equal(result.lastName, 'Example');
  assert.equal(result.password, ' Synthetic é password ');
  assert.equal(result.email, 'E@EXAMPLE.INVALID');
  assert.deepEqual([result.middleName, result.position, result.phone, result.whatsapp, result.max],
    [null, null, '+7123', 'null', null]);
  for (const [field, value, code] of [
    ['login', 'Test.account', 'invalid_format'], ['password', 'abc', 'invalid_length'],
    ['email', 'a@@b', 'invalid_format'], ['firstName', '\ud800', 'invalid_character'],
    ['lastName', 'а'.repeat(101), 'invalid_length'], ['lastName', null, 'invalid_type'],
    ['phone', '+012', 'invalid_format'], ['max', 'ж'.repeat(257), 'invalid_length'],
  ]) {
    assert.throws(() => validateUsersJson({ ...credentials, [field]: value }), {
      code: 'validation_failed', fields: [{ field, code }],
    });
  }
  for (const field of ['role', 'status', 'id', 'auth_version', 'lastLoginAt', 'avatar', 'avatarCropX']) {
    assert.throws(() => validateUsersJson({ ...credentials, [field]: 'synthetic' }), { code: 'invalid_request' });
  }
  assert.throws(() => validateUsersJson({ ...credentials, position: ' '.repeat(4097) }), { code: 'payload_too_large' });
});

test('JSON enforces byte limits, strict UTF-8, no duplicate keys and no writes on validation failure', async () => {
  const f = fixture();
  for (const [value, code] of [
    ['{"login":"first","lo\\u0067in":"second"}', 'duplicate_field'],
    [Buffer.from([123, 34, 120, 34, 58, 34, 0xc3, 34, 125]), 'invalid_json'],
    ['', 'invalid_request'], ['{', 'invalid_json'], ['[]', 'invalid_request'],
    [Buffer.alloc(maxUsersJson + 1, 32), 'payload_too_large'],
  ]) await assert.rejects(f.run(body(value)), { code });
  assert.deepEqual(f.calls, []);
  const valid = JSON.stringify(credentials);
  await f.run(body(valid + ' '.repeat(maxUsersJson - Buffer.byteLength(valid))));
  assert.equal(f.calls.at(-1), 'commit');
});

test('creation uses one transaction with the locked actor, admits no avatar network call for JSON', async () => {
  const f = fixture();
  const result = await f.run();
  assert.deepEqual(result, { id: f.stored()[0], login: credentials.login, status: 'active',
    createdAt: time.toISOString(), lastLoginAt: null, hasAvatar: false });
  assert.deepEqual(f.calls, ['canonical', 'begin', 'lock-user', 'lock-session', 'clock-after-locks',
    'insert-user', 'stamp', 'commit']);
});

test('revoked or expired session and an unavailable permission fail before INSERT', async () => {
  for (const [options, code] of [
    [{ revoked: true }, 'session_required'], [{ expired: true }, 'session_required'],
    [{ role: 'user' }, 'permission_denied'], [{ role: 'unrecognized' }, 'permission_unavailable'],
  ]) {
    const f = fixture(options);
    await assert.rejects(f.run(), { code });
    assert.ok(!f.calls.includes('insert-user'));
  }
  const f = fixture();
  await assert.rejects(f.run(undefined, undefined, { deadline: performance.now() + 19_000 }), { code: 'user_create_timeout' });
  assert.ok(!f.calls.includes('begin'));
});

test('only the two user INSERT unique violations become 409 and the INSERT never repeats', async () => {
  for (const [constraint, code] of [
    ['users_login_key', 'login_conflict'], ['users_email_uidx', 'email_conflict'], ['users_pkey', 'user_create_failed'],
  ]) {
    const f = fixture({ constraint });
    await assert.rejects(f.run(), { code });
    assert.equal(f.calls.filter(call => call === 'insert-user').length, 1);
    assert.ok(!f.calls.includes('commit'));
  }
});

test('multipart accepts text-only and avatar requests; upload and one publish retry precede SQL', async () => {
  const plain = fixture();
  assert.equal((await plain.run(form({ ...credentials, telegram: 'null', position: '' }), multipartInput)).hasAvatar, false);
  assert.equal(plain.stored()[8], 'null');
  assert.equal(plain.stored()[6], null);
  const f = fixture({ publishFailures: 1 });
  assert.equal((await f.run(form(credentials, jpeg), multipartInput)).hasAvatar, true);
  assert.deepEqual(f.calls, ['reserve', 'upload', 'canonical', 'prepare', 'publish', 'publish',
    'begin', 'lock-user', 'lock-session', 'clock-after-locks', 'insert-user', 'insert-file', 'stamp', 'commit']);
});

test('strict multipart rejects repeated parts, misplaced crop data and invalid UTF-8', async () => {
  for (const [request, expected] of [
    [form(credentials, undefined, [['login', 'duplicate']]), { code: 'duplicate_field' }],
    [form(credentials, jpeg, [['avatar', jpeg, true]]), { code: 'duplicate_field' }],
    [form(credentials, undefined, [['avatarCropX', '1']]), { code: 'invalid_request' }],
    [form({ ...credentials, lastName: Buffer.from([0xc3]) }), { code: 'invalid_request' }],
    [form({ ...credentials, lastName: '' }), { code: 'validation_failed', fields: [{ field: 'lastName', code: 'required' }] }],
    [form({ ...credentials, telegram: ' '.repeat(4097) }), { code: 'payload_too_large' }],
  ]) {
    const f = fixture();
    await assert.rejects(f.run(request, multipartInput), expected);
    assert.ok(!f.calls.includes('begin'));
  }
});

test('storage errors and known rollback close the attempt and compensate only with proof', async () => {
  for (const [options, code, tail] of [
    [{ uploadError: true }, 'avatar_storage_unavailable', ['cancel']],
    [{ fileInsertFails: true }, 'user_create_failed', ['cancel', 'begin', 'find-binding', 'remove']],
    [{ constraint: 'users_login_key' }, 'login_conflict', ['cancel', 'begin', 'find-binding', 'remove']],
    [{ fileInsertFails: true, cancelFails: true }, 'avatar_cleanup_unconfirmed', ['cancel']],
    [{ fileInsertFails: true, binding: true }, 'avatar_cleanup_unconfirmed', ['cancel', 'begin', 'find-binding']],
    [{ publishFailures: 2, cancel: 'expired' }, 'avatar_cleanup_unconfirmed', ['publish', 'publish', 'cancel']],
    [{ publishFailures: 2, cancel: 'published' }, 'avatar_storage_unavailable', ['cancel', 'begin', 'find-binding', 'remove']],
  ]) {
    const f = fixture(options);
    await assert.rejects(f.run(form(credentials, jpeg), multipartInput), { code });
    assert.deepEqual(f.calls.slice(-tail.length), tail);
    assert.equal(f.calls.includes('remove'), tail.includes('remove'));
  }
});

test('cancellation after preparation closes the reservation without publishing or writing', async () => {
  const controller = new AbortController();
  const f = fixture({ afterPrepare: () => controller.abort(new AuthFailure('invalid_request')) });
  await assert.rejects(f.run(form(credentials, jpeg), multipartInput, { signal: controller.signal }), {
    code: 'invalid_request',
  });
  assert.deepEqual(f.calls, ['reserve', 'upload', 'canonical', 'prepare', 'cancel']);
});

test('lost COMMIT confirmation uses the exact transaction stamp and never deletes on an inconclusive outcome', async () => {
  for (const outcome of ['committed', 'aborted', 'in progress', null]) {
    const f = fixture({ unknownCommit: true, outcome });
    const creation = f.run(form(credentials, jpeg), multipartInput);
    if (outcome === 'committed') assert.equal((await creation).hasAvatar, true);
    else await assert.rejects(creation, { code: outcome === 'aborted' ? 'users_unavailable' : 'user_create_outcome_unknown' });
    assert.equal(f.calls.filter(call => call === 'commit').length, 1);
    assert.ok(f.calls.includes('probe'));
    assert.equal(f.calls.includes('remove'), outcome === 'aborted');
  }
  const plain = fixture({ unknownCommit: true, outcome: 'committed' });
  assert.equal((await plain.run()).hasAvatar, false);
  assert.ok(!plain.calls.includes('cancel'));
});

test('a failed COMMIT is discarded for independent outcome verification', async t => {
  const database = new DatabaseService({ startupTimeoutMillis: 1000 });
  t.after(() => database.close());
  for (const [options, expected, discarded] of [
    [{ verifyCommitOnError: true }, 'commit_unknown', true],
    [{}, 'query_failed', false],
  ]) {
    const client = new EventEmitter();
    const seen = [];
    let release;
    client.query = async (sql) => {
      seen.push(sql);
      if (sql === 'COMMIT') throw Object.assign(new Error('synthetic server failure'), { code: 'XX000' });
      return { rows: [] };
    };
    client.release = value => { release = value; };
    const connect = t.mock.method(database.pool, 'connect', async () => client);
    try {
      await assert.rejects(database.transaction(tx => tx.query('SELECT 1'), options), { reason: expected });
      assert.equal(release, discarded);
      assert.deepEqual(seen, ['BEGIN', 'SELECT 1', 'COMMIT', ...(discarded ? [] : ['ROLLBACK'])]);
    } finally { connect.mock.restore(); }
  }
});

test('settlement uses the earlier of its 15-second deadline and the request deadline', async t => {
  const start = performance.now();
  let now = start;
  t.mock.method(performance, 'now', () => now);
  const deadline = start + 25_000;

  for (const [elapsedBeforeSettlement, budget] of [[0, 15_000], [24_000, 1_000]]) {
    now = start;
    let settlementSignal;
    const f = fixture({
      unknownCommit: true,
      outcome: 'committed',
      afterLostCommit: () => { now += elapsedBeforeSettlement; },
      afterCancel: signal => {
        settlementSignal = signal;
        now += budget;
      },
    });
    await assert.rejects(f.run(form(credentials, jpeg), multipartInput, { deadline }), {
      code: 'user_create_outcome_unknown',
    });
    assert.equal(settlementSignal?.aborted, true);
    assert.deepEqual(f.calls.slice(-2), ['commit', 'cancel']);
  }
});

test('an aborted settlement checkout returns the unused lease before starting BEGIN', async t => {
  const database = new DatabaseService({ startupTimeoutMillis: 1000 });
  t.after(() => database.close());
  const checkout = Promise.withResolvers();
  const released = Promise.withResolvers();
  const client = {
    query: t.mock.fn(),
    release: t.mock.fn(() => released.resolve()),
  };
  t.mock.method(database.pool, 'connect', () => checkout.promise);
  const controller = new AbortController();
  const work = t.mock.fn();
  const pending = database.transaction(work, { signal: controller.signal, interruptOnAbort: true });

  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  checkout.resolve(client);
  await released.promise;
  assert.equal(client.release.mock.callCount(), 1);
  assert.equal(client.query.mock.callCount(), 0);
  assert.equal(work.mock.callCount(), 0);
});

test('cancellation discards a lease stalled in BEGIN, SQL, COMMIT or ROLLBACK', async t => {
  for (const [stall, statements, reason] of [
    ['BEGIN', ['BEGIN'], 'query_failed'],
    ['SELECT 1', ['BEGIN', 'SELECT 1'], 'query_failed'],
    ['COMMIT', ['BEGIN', 'SELECT 1', 'COMMIT'], 'commit_unknown'],
    ['ROLLBACK', ['BEGIN', 'SELECT 1', 'ROLLBACK'], 'query_failed'],
  ]) {
    await t.test(stall, async t => {
      const database = new DatabaseService({ startupTimeoutMillis: 1000 });
      t.after(() => database.close());
      const entered = Promise.withResolvers();
      const response = Promise.withResolvers();
      const client = new EventEmitter();
      const seen = [];
      client.query = async sql => {
        seen.push(sql);
        if (sql === stall) {
          entered.resolve();
          return response.promise;
        }
        if (stall === 'ROLLBACK' && sql === 'SELECT 1') throw new Error('synthetic SQL failure');
        return { command: sql, rows: [] };
      };
      client.release = t.mock.fn();
      t.mock.method(database.pool, 'connect', async () => client);
      const controller = new AbortController();
      let executor;
      const transaction = database.transaction(async client => {
        executor = client;
        await client.query('SELECT 1');
      }, { signal: controller.signal, interruptOnAbort: true });

      await entered.promise;
      controller.abort();
      await assert.rejects(transaction, { reason });
      response.reject(new Error('synthetic late socket error'));
      if (executor) await assert.rejects(executor.query('SELECT 2'));
      assert.deepEqual(seen, statements);
      assert.deepEqual(client.release.mock.calls.map(call => call.arguments), [[true]]);
      assert.equal(database.leased.size, 0);
    });
  }
});

test('creation shares the two native Argon2id slots and creates no SQL transaction while busy', async () => {
  const hashes = [hashPassword(credentials.password), hashPassword(credentials.password)];
  try {
    const f = fixture();
    await assert.rejects(f.run(), { code: 'auth_busy', retryAfter: 1 });
    assert.ok(!f.calls.includes('begin'));
  } finally {
    await Promise.all(hashes);
  }
});

test('creation guard denies absent, mismatched and unknown authorization contexts', () => {
  const guard = new UsersCreateGuard(new PermissionEngine());
  const context = req => ({ switchToHttp: () => ({ getRequest: () => req }) });
  for (const auth of [undefined, { userId: 'mismatch', role: 'client_admin' }, { userId: actor.userId, role: 'unknown' }]) {
    assert.throws(() => guard.canActivate(context({ [activeSession]: { user: { id: actor.userId } },
      [authorizationContext]: auth })), { code: 'permission_unavailable' });
  }
});

test('real Nest router rejects unauthorized requests before consuming a body', async t => {
  const token = Buffer.alloc(32, 8);
  const snapshot = { id: actor.userId, login: credentials.login, status: 'active', createdAt: time.toISOString(),
    lastLoginAt: null, hasAvatar: false };
  let role = 'client_admin';
  let calls = 0;
  const create = { async create(req) {
    assert.equal(req.readableFlowing, null);
    calls++;
    assert.deepEqual(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()), credentials);
    return snapshot;
  } };
  class Fixture {}
  Module({
    imports: [PermissionsModule], controllers: [UsersController],
    providers: [
      { provide: PUBLIC_ORIGIN, useValue: origin },
      { provide: UsersListService, useValue: { list: () => ({ items: [] }) } },
      { provide: UsersCreateService, useValue: create },
      { provide: AuthService, useValue: { requireSession: async () => {
        if (role === null) throw new AuthFailure('session_required');
        return { publicSession: { user: { id: actor.userId } }, authorization: { userId: actor.userId, role } };
      } } },
      { provide: APP_GUARD, useClass: AuthGuard },
    ],
  })(Fixture);
  const app = await NestFactory.create(Fixture, { abortOnError: false, bodyParser: false, logger: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [usersRawRoute, usersCreateRawRoute]);
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const headers = { origin, cookie: sessionCookie(token).split(';')[0], 'x-crm-csrf': csrfToken(token),
    'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const send = (target, override) => fetch(base + target, {
    method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify(credentials), signal: AbortSignal.timeout(2000),
  });
  async function failure(target, override, status, code) {
    const result = await send(target, override);
    assert.equal(result.status, status);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('connection'), 'close');
    assert.equal(result.headers.get('set-cookie'), null);
    assert.equal(result.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await result.json(), { error: { code } });
  }
  for (const path of ['/api/v1/users?', '/api/v1/users/', '/API/v1/users', '/api/v1/%75sers']) {
    await failure(path, {}, 400, 'invalid_request');
  }
  const path = '/api/v1/users';
  await failure(path, { cookie: '' }, 401, 'session_required');
  role = null;
  await failure(path, {}, 401, 'session_required');
  role = 'user';
  await failure(path, {}, 403, 'permission_denied');
  role = 'unknown';
  await failure(path, {}, 503, 'permission_unavailable');
  role = 'client_admin';
  await failure(path, { origin: 'https://other.example.test', 'x-forwarded-host': 'users-create.example.test' }, 403, 'request_rejected');
  await failure(path, { 'sec-fetch-site': 'cross-site' }, 403, 'request_rejected');
  await failure(path, { 'x-crm-csrf': 'bad' }, 403, 'csrf_invalid');
  await failure(path, { 'content-type': 'application/json; charset=latin1' }, 415, 'unsupported_media_type');
  await failure(path, { 'content-type': 'multipart/form-data; boundary=a; boundary=b' }, 400, 'invalid_request');

  // Do not complete the body. The route must still answer a header-only refusal.
  const refused = await new Promise((resolve, reject) => {
    const req = httpRequest(base + path, { method: 'POST', headers: { ...headers, 'x-crm-csrf': 'bad', 'content-length': '100' } },
      async res => { try { resolve([res.statusCode, Buffer.concat(await Array.fromAsync(res)).toString()]); } catch (e) { reject(e); } });
    req.on('error', reject);
    req.setTimeout(1500, () => req.destroy(new Error('Unfinished request did not receive a response')));
    req.flushHeaders();
    t.after(() => req.destroy());
  });
  assert.deepEqual(refused, [403, '{"error":{"code":"csrf_invalid"}}']);
  assert.equal(calls, 0);
  const result = await send(path);
  assert.equal(result.status, 201);
  assert.equal(result.headers.get('location'), null);
  assert.equal(result.headers.get('set-cookie'), null);
  assert.deepEqual(await result.json(), snapshot);
  assert.equal(calls, 1);
  token.fill(0);
});

test('raw framing rejects ambiguous or empty requests before allocating an operation', () => {
  for (const headersDistinct of [
    { 'content-length': ['0'] }, { 'content-length': ['01'] }, { 'content-length': ['1', '1'] },
    { 'content-length': ['1'], 'transfer-encoding': ['chunked'] }, { 'transfer-encoding': ['gzip, chunked'] },
  ]) {
    const headers = new Map();
    const req = { headersDistinct, method: 'POST', url: '/api/v1/users', httpVersionMajor: 1, httpVersionMinor: 1 };
    const res = { setHeader: (key, value) => headers.set(key, value), writeHead: status => assert.equal(status, 400),
      end: value => assert.equal(value, '{"error":{"code":"invalid_request"}}') };
    assert.equal(acceptUsersCreate(req, res), false);
    assert.equal(headers.get('Connection'), 'close');
    assert.throws(() => usersCreateOperation(req), { code: 'invalid_request' });
  }
});
