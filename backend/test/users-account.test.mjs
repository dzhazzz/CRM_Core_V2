import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { PermissionEngine } from '../../dist/backend/permissions/permission-engine.js';
import { hashPassword, PasswordWorkBusy, verifyPassword } from '../../dist/backend/security/password-hash.js';
import { usersAccountRawRoute } from '../../dist/backend/users/users-account-http.js';
import { validateResetPassword, validateStatus } from '../../dist/backend/users/users-account.dto.js';
import { UsersAccountService } from '../../dist/backend/users/users-account.service.js';
import { UsersFailure } from '../../dist/backend/users/users-http.js';
import { readUsersJson, usersJsonOperation } from '../../dist/backend/users/users-json-http.js';

const actor = { userId: 'c0000000-0000-0000-0000-000000000001', digest: Buffer.alloc(32) };
const target = 'a0000000-0000-0000-0000-000000000001';
const fixturePassword = 'Fixture password for USERS-04';
const operation = (controller = new AbortController()) => ({
  signal: controller.signal, check: () => controller.signal.throwIfAborted(), beforeCommit() {},
});

test('USERS-04 DTOs have a single known field and use the Auth password policy', () => {
  for (const [validate, field] of [[validateStatus, 'status'], [validateResetPassword, 'password']]) {
    for (const body of [{}, { [field]: '' }, { [field]: null }, { [field]: 2 }]) {
      const code = body[field] === undefined || body[field] === '' ? 'required' : 'invalid_type';
      assert.throws(() => validate(body), {
        code: 'validation_failed', fields: [{ field, code }],
      });
    }
    assert.throws(() => validate(JSON.parse('{"__proto__":{}}')), { code: 'invalid_request' });
  }
  assert.equal(validateStatus({ status: 'active' }), 'active');
  assert.throws(() => validateStatus({ status: ' Active ' }), {
    fields: [{ field: 'status', code: 'invalid_format' }],
  });
  assert.equal(validateResetPassword({ password: '  E\u0301 password fixture  ' }), '  É password fixture  ');
  assert.equal(validateResetPassword({ password: '😀'.repeat(128) }).length, 256);
  for (const [password, code] of [['short', 'invalid_length'], ['x'.repeat(129), 'invalid_length'],
    ['never permit \ud800 in a password', 'invalid_character'], ['never permit \u0000 in a password', 'invalid_character']]) {
    assert.throws(() => validateResetPassword({ password }), { fields: [{ field: 'password', code }] });
  }
  assert.throws(() => validateResetPassword({ password: 'x'.repeat(4097) }), { code: 'payload_too_large' });
});

function raw(method, suffix, headers = { 'content-length': ['2'], 'content-type': ['application/json'] }, major = 1) {
  const request = Object.assign(new PassThrough(), {
    method, url: '/api/v1/users/' + target + suffix, headersDistinct: headers,
    httpVersionMajor: major, httpVersionMinor: major === 1 ? 1 : 0,
  });
  const response = Object.assign(new EventEmitter(), {
    headers: new Map(), setHeader(name, value) { this.headers.set(name, value); },
    removeHeader(name) { this.headers.delete(name); },
    writeHead(status) { this.statusCode = status; },
    end(body) { this.body = body; this.emit('finish'); },
  });
  return { request, response };
}

test('raw account routes reject aliases and methods and preserve HTTP/2 framing rules', async () => {
  for (const suffix of ['/status?', '/status/', '/%73tatus', '//status', '/x/../status', '/Status']) {
    const { request, response } = raw('PATCH', suffix);
    assert.equal(usersAccountRawRoute.match(request), true, suffix);
    assert.equal(usersAccountRawRoute.accept(request, response), false);
    assert.equal(response.statusCode, 400);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Connection'), 'close');
  }
  for (const [suffix, allowed] of [['/status', 'PATCH'], ['/password-reset', 'POST']]) {
    const { request, response } = raw('HEAD', suffix);
    assert.equal(usersAccountRawRoute.accept(request, response), false);
    assert.equal(response.statusCode, 405);
    assert.equal(response.headers.get('Allow'), allowed);
    assert.equal(response.body, undefined);
  }
  const h2 = raw('PATCH', '/status', { 'content-type': ['application/json'] }, 2);
  assert.equal(usersAccountRawRoute.accept(h2.request, h2.response), true);
  const parsed = readUsersJson(h2.request, usersJsonOperation(h2.request));
  h2.request.end('{"status":"active"}');
  assert.deepEqual(await parsed, { status: 'active' });
  assert.equal(h2.response.headers.has('Connection'), false);
  h2.response.emit('finish');
  const invalidH2 = raw('PATCH', '/status', { 'transfer-encoding': ['chunked'] }, 2);
  assert.equal(usersAccountRawRoute.accept(invalidH2.request, invalidH2.response), false);
  assert.equal(invalidH2.response.statusCode, 400);
});

test('an aborted reset keeps its shared Argon2id slot until native work completes', async () => {
  const db = { transaction() { assert.fail('Aborted reset or busy KDF reached PostgreSQL'); } };
  const service = new UsersAccountService(db, new PermissionEngine());
  const cancel = new AbortController();
  const pending = service.update(target, actor, 'password-reset', { password: fixturePassword }, operation(cancel));
  const login = verifyPassword(fixturePassword, undefined);
  const busy = service.update(target, actor, 'password-reset', { password: fixturePassword }, operation());
  cancel.abort(new UsersFailure('user_password_reset_timeout'));
  await assert.rejects(busy, { code: 'auth_busy', retryAfter: 1 });
  await assert.rejects(hashPassword(fixturePassword), PasswordWorkBusy);
  await Promise.all([assert.rejects(pending, { code: 'user_password_reset_timeout' }), login]);
  assert.match(await hashPassword(fixturePassword), /^\$argon2id\$/);
});

test('account service maps lost commits without retry, even after the request deadline', async () => {
  for (const [action, code] of [['status', 'user_status_outcome_unknown'], ['password-reset', 'user_password_reset_outcome_unknown']]) {
    const cancel = new AbortController();
    let attempts = 0;
    const db = { async transaction(_run, options) {
      attempts++;
      assert.equal(options.handleTransactionTimeout, true);
      assert.equal(options.interruptOnAbort, true);
      options.beforeCommit();
      cancel.abort(new UsersFailure(code));
      throw new DatabaseFailure('commit_unknown');
    } };
    const service = new UsersAccountService(db, new PermissionEngine());
    await assert.rejects(service.update(target, actor, action,
      action === 'status' ? { status: 'disabled' } : { password: fixturePassword }, operation(cancel)), { code });
    assert.equal(attempts, 1);
  }
});

test('DatabaseService discards a 25P04 connection without issuing ROLLBACK or treating lost COMMIT as failure', async t => {
  for (const [stage, reason] of [['SELECT fixture', 'transaction_timeout'], ['COMMIT', 'commit_unknown']]) {
    await t.test(stage, async t => {
      const db = new DatabaseService({ startupTimeoutMillis: 1000 });
      t.after(() => db.close());
      const client = new EventEmitter();
      client.release = t.mock.fn();
      const queries = [];
      client.query = async sql => {
        queries.push(sql);
        if (sql === stage) throw Object.assign(new Error('Synthetic PostgreSQL FATAL'), { code: '25P04' });
        return { command: sql };
      };
      t.mock.method(db.pool, 'connect', async () => client);
      await assert.rejects(db.transaction(tx => tx.query('SELECT fixture'), { handleTransactionTimeout: true }), { reason });
      assert.deepEqual(queries, stage === 'COMMIT' ? ['BEGIN', 'SELECT fixture', 'COMMIT'] : ['BEGIN', 'SELECT fixture']);
      assert.deepEqual(client.release.mock.calls.map(call => call.arguments), [[true]]);
      assert.equal(db.leased.size, 0);
    });
  }
});

test('a late pool lease after account cancellation is returned without BEGIN or SQL', async t => {
  const db = new DatabaseService({ startupTimeoutMillis: 1000 });
  t.after(() => db.close());
  const requested = Promise.withResolvers();
  const lease = Promise.withResolvers();
  const released = Promise.withResolvers();
  const client = new EventEmitter();
  client.release = t.mock.fn(() => released.resolve());
  client.query = t.mock.fn();
  t.mock.method(db.pool, 'connect', () => {
    requested.resolve();
    return lease.promise;
  });
  const service = new UsersAccountService(db, new PermissionEngine());
  const cancel = new AbortController();
  const result = service.update(target, actor, 'status', { status: 'disabled' }, operation(cancel));
  await requested.promise;
  cancel.abort(new UsersFailure('user_status_timeout'));
  await assert.rejects(result, { code: 'user_status_timeout' });
  lease.resolve(client);
  await released.promise;
  assert.equal(client.query.mock.callCount(), 0);
  assert.deepEqual(client.release.mock.calls.map(call => call.arguments), [[]]);
  assert.equal(db.leased.size, 0);
});
