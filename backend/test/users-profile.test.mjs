import 'reflect-metadata';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import test from 'node:test';
import { AuthGuard } from '../../dist/backend/auth/auth.guard.js';
import { csrfToken } from '../../dist/backend/auth/auth-http.js';
import { AuthService } from '../../dist/backend/auth/auth.service.js';
import { PUBLIC_ORIGIN } from '../../dist/backend/config/config.module.js';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { PermissionEngine } from '../../dist/backend/permissions/permission-engine.js';
import { UsersProfileController } from '../../dist/backend/users/users-profile.controller.js';
import { validateProfilePatch } from '../../dist/backend/users/users-profile.dto.js';
import { usersProfileRawRoute } from '../../dist/backend/users/users-profile-http.js';
import { UsersProfileService } from '../../dist/backend/users/users-profile.service.js';

const actorId = 'c0000000-0000-0000-0000-000000000001';
const target = 'a0000000-0000-0000-0000-000000000001';
const secret = Buffer.alloc(32, 3);
const origin = 'https://users-profile.example.test';
const operation = () => ({ signal: new AbortController().signal, check() {}, beforeCommit() {} });
const committed = {
  id: target, login: 'test-user', lastName: 'Фамилия', firstName: 'Имя', middleName: null,
  email: 'test-user@example.invalid', position: null, phone: null, telegram: null,
  whatsapp: null, max: null, status: 'disabled', hasAvatar: true,
};

test('PATCH fields are validated against the operation allowlist and preserve explicit nulls', () => {
  assert.deepEqual([...validateProfilePatch({ lastName: ' E\u0301 ', phone: ' +712 ', telegram: '', max: ' ' }, true)],
    [['lastName', 'É'], ['phone', '+712'], ['telegram', null], ['max', null]]);
  for (const body of [{}, { login: 'test-user' }, { email: 'a@b' }, { position: null }, { avatar: null }, { password: '' },
    { status: 'active' }, JSON.parse('{"__proto__":null}')]) {
    assert.throws(() => validateProfilePatch(body, true), { code: 'invalid_request' });
  }
  for (const [body, code] of [[{ firstName: null }, 'required'], [{ login: ' Test-user' }, 'invalid_format'],
    [{ phone: '+012' }, 'invalid_format'], [{ email: 'a@@b' }, 'invalid_format'],
    [{ max: '\ud800' }, 'invalid_character'], [{ telegram: 'a'.repeat(257) }, 'invalid_length'],
    [{ lastName: 42 }, 'invalid_type']]) {
    assert.throws(() => validateProfilePatch(body, false), error =>
      error.code === 'validation_failed' && error.fields[0].code === code);
  }
  assert.throws(() => validateProfilePatch({ max: 'x'.repeat(4097) }, false), { code: 'payload_too_large' });
});

test('profile update locks user UUIDs in order, then session, patches only present fields and awaits COMMIT', async () => {
  const seen = [];
  const db = {
    async query(sql, values, deadline) {
      assert.match(sql, /normalize\(lower/);
      assert.deepEqual(values, ['É@EXAMPLE.INVALID']);
      assert.ok(deadline.signal);
      seen.push('canonical');
      return { rows: [{ email: 'é@example.invalid', valid: true, length: 17 }] };
    },
    async transaction(run, options) {
      assert.equal(options.interruptOnAbort, true);
      assert.equal(options.reportDeadlock, true);
      const result = await run({ async query(sql, values) {
        if (sql.startsWith('SET')) { seen.push(sql); return {}; }
        if (sql.includes('FOR UPDATE')) {
          seen.push(values[0]);
          return { rows: [{ id: values[0], role: 'client_admin', status: 'active', auth_version: '1' }] };
        }
        if (sql.includes('FOR SHARE')) {
          assert.deepEqual(values, [actorId, secret, '1']);
          seen.push('session-lock');
          return { rowCount: 1 };
        }
        if (sql.includes('clock_timestamp()')) {
          seen.push('session-clock');
          return { rows: [{ session_current: true }] };
        }
        if (sql.includes('UPDATE crm.users')) {
          assert.match(sql, /SET email = \$2::text, phone = \$3::text/);
          assert.match(sql, /IS DISTINCT FROM/);
          assert.deepEqual(values, [target, 'é@example.invalid', null]);
          seen.push('no-op');
          return { rowCount: 0, rows: [] };
        }
        assert.match(sql, /EXISTS .*avatar_user_id/);
        seen.push('profile');
        return { rows: [committed] };
      } });
      seen.push('commit');
      options.beforeCommit();
      return result;
    },
  };
  const service = new UsersProfileService(db, new PermissionEngine());
  assert.deepEqual(await service.update(target, { userId: actorId, digest: secret },
    { email: ' É@EXAMPLE.INVALID ', phone: null }, operation()), committed);
  assert.deepEqual(seen, ['canonical', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
    "SET LOCAL transaction_timeout = '3s'", "SET LOCAL lock_timeout = '1s'",
    target, actorId, 'session-lock', 'session-clock', 'no-op', 'profile', 'commit']);
});

test('PATCH interruption discards active I/O and distinguishes pre-COMMIT from a lost COMMIT', async t => {
  for (const stall of ['AUTH', 'BEGIN', 'COMMIT']) {
    await t.test(stall, async t => {
      const db = new DatabaseService({ startupTimeoutMillis: 1000 });
      t.after(() => db.close());
      const reached = Promise.withResolvers();
      const reply = Promise.withResolvers();
      const client = new EventEmitter();
      client.release = t.mock.fn();
      const sent = [];
      client.query = async sql => {
        sent.push(sql);
        if (sql === stall) { reached.resolve(); return reply.promise; }
        return { command: sql };
      };
      t.mock.method(db.pool, 'connect', async () => client);
      const cancel = new AbortController();
      const deadline = { signal: cancel.signal, check: () => cancel.signal.throwIfAborted() };
      const pending = stall === 'AUTH' ? db.query('AUTH', [], deadline) : db.transaction(async () => null,
        { signal: cancel.signal, interruptOnAbort: true, checkDeadline: deadline.check, reportDeadlock: true });
      await reached.promise;
      cancel.abort(new Error('Synthetic deadline'));
      await assert.rejects(pending, stall === 'AUTH' ? /Synthetic deadline/ :
        { reason: stall === 'COMMIT' ? 'commit_unknown' : 'query_failed' });
      assert.deepEqual(sent, stall === 'COMMIT' ? ['BEGIN', 'COMMIT'] : [stall]);
      assert.deepEqual(client.release.mock.calls.map(call => call.arguments), [[true]]);
      assert.equal(db.leased.size, 0);
      reply.resolve({ command: stall });
    });
  }
});

test('PATCH deadlocks use the opt-in classification and are rolled back without a retry', async t => {
  const db = new DatabaseService({ startupTimeoutMillis: 1000 });
  t.after(() => db.close());
  const client = new EventEmitter();
  client.release = t.mock.fn();
  const sent = [];
  client.query = async sql => {
    sent.push(sql);
    if (sql === 'UPDATE fixture') throw Object.assign(new Error('Synthetic deadlock'), { code: '40P01' });
    return { command: sql };
  };
  t.mock.method(db.pool, 'connect', async () => client);
  await assert.rejects(db.transaction(tx => tx.query('UPDATE fixture'), { reportDeadlock: true }), { reason: 'deadlock' });
  await assert.rejects(db.transaction(tx => tx.query('UPDATE fixture')), { reason: 'query_failed' });
  assert.deepEqual(sent, ['BEGIN', 'UPDATE fixture', 'ROLLBACK', 'BEGIN', 'UPDATE fixture', 'ROLLBACK']);
});

test('profile raw routes enforce transport, role, origin, CSRF and deadline before reading bodies', async t => {
  let budget;
  const auth = {
    async requireSession(_secret, deadline) {
      budget = deadline;
      return { publicSession: { user: { id: actorId } }, authorization: { userId: actorId, role: 'user' } };
    },
  };
  const service = {
    async get(id) { return { ...committed, id }; },
    async update(id, actor, body, deadline) {
      assert.equal(deadline, budget);
      assert.equal(actor.userId, id);
      return { ...committed, id, firstName: body.firstName };
    },
  };
  class TestModule {}
  Module({
    controllers: [UsersProfileController],
    providers: [PermissionEngine, { provide: AuthService, useValue: auth },
      { provide: APP_GUARD, useClass: AuthGuard }, { provide: PUBLIC_ORIGIN, useValue: origin },
      { provide: UsersProfileService, useValue: service }],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, bodyParser: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [usersProfileRawRoute]);
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()) + '/api/v1/users/';
  const cookie = '__Host-crm_session=' + secret.toString('base64url');
  const headers = { cookie, origin, 'content-type': 'application/json', 'x-crm-csrf': csrfToken(secret) };
  const patch = (id, body, extra = {}) => fetch(base + id, { method: 'PATCH', headers: { ...headers, ...extra }, body });
  async function error(response, status, code) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { error: { code } });
  }
  const get = await fetch(base + target, { headers: { cookie } });
  assert.deepEqual(await get.json(), committed);
  assert.equal(get.headers.get('set-cookie'), null);
  for (const suffix of [target + '?', target + '/', target.toUpperCase(), '%61' + target.slice(1), 'invalid-uuid']) {
    await error(await fetch(base + suffix, { headers: { cookie } }), 400, 'invalid_request');
  }
  const head = await fetch(base + target, { method: 'HEAD' });
  assert.equal(head.status, 405);
  assert.equal(head.headers.get('allow'), 'GET, PATCH');
  await error(await fetch(base + target, { method: 'OPTIONS' }), 405, 'method_not_allowed');
  await error(await patch(target, '{'), 403, 'permission_denied');
  await error(await patch(actorId, '{', { origin: 'https://other.invalid' }), 403, 'request_rejected');
  await error(await patch(actorId, '{', { 'x-crm-csrf': 'bad' }), 403, 'csrf_invalid');
  await error(await patch(actorId, '{'), 400, 'invalid_json');
  await error(await patch(actorId, '{"firstName":"one","firstName":"two"}'), 400, 'duplicate_field');
  await error(await patch(actorId, '{}', { 'content-type': 'multipart/form-data' }), 415, 'unsupported_media_type');
  const ok = await patch(actorId, '{"firstName":"Тест"}');
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).firstName, 'Тест');
});
