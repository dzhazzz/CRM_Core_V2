import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { AuthController } from '../../dist/backend/auth/auth.controller.js';
import { AuthGuard } from '../../dist/backend/auth/auth.guard.js';
import { authRawRoutes, csrfToken } from '../../dist/backend/auth/auth-http.js';
import { AuthService } from '../../dist/backend/auth/auth.service.js';
import { LoginRateLimit } from '../../dist/backend/auth/login-rate-limit.js';
import { PUBLIC_ORIGIN } from '../../dist/backend/config/config.module.js';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { hashPassword, PasswordWorkBusy, verifyPassword } from '../../dist/backend/security/password-hash.js';

const origin = 'https://crm.example.test';
const password = ' synthetic test password ';

test('process and login windows have independent limits and do not slide on rejection', () => {
  const expectLimit = (retryAfter) => ({ code: 'rate_limited', retryAfter });
  const limiter = new LoginRateLimit();
  for (let attempt = 0; attempt < 5; attempt++) limiter.take('repeat', 0);
  assert.throws(() => limiter.take('repeat', 1000), expectLimit(899));
  for (let attempt = 0; attempt < 54; attempt++) limiter.take(`user${attempt}`, 1000);
  assert.throws(() => limiter.take('other', 1000), expectLimit(59));
  limiter.take('other', 60_000);
  assert.throws(() => limiter.take('repeat', 899_999), expectLimit(1));
  limiter.take('repeat', 900_000);

  // Fill the bounded map directly because the process limit prevents doing so in one window.
  limiter.logins.clear();
  for (let index = 0; index < 1024; index++) limiter.logins.set(`fixture${index}`, { count: 1, expires: 1_000_000 });
  assert.throws(() => limiter.take('new-account', 900_000), expectLimit(100));
  assert.equal(limiter.logins.has('new-account'), false);
  limiter.prune(1_000_000);
  assert.equal(limiter.logins.size, 0);
});

test('the shared Argon2id pool has two slots with no queue, and verifies only canonical PHC', async () => {
  const first = hashPassword(password);
  const second = verifyPassword(password, undefined);
  await assert.rejects(verifyPassword(password, undefined), PasswordWorkBusy);
  const [hash, absent] = await Promise.all([first, second]);
  assert.equal(absent, false);
  assert.equal(await verifyPassword(password, hash), true);
  assert.equal(await verifyPassword(password, hash + '\n'), false);
  assert.equal(await verifyPassword(password, hash.replace('m=65536', 'm=131072')), false);
});

test('auth timers use the specified cadence, do not overlap DB cleanup and are cleared on shutdown', async (t) => {
  const intervals = [];
  const stopped = [];
  t.mock.method(globalThis, 'setInterval', (callback, period) => {
    const timer = { callback, period, unref() { return this; } };
    intervals.push(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', (timer) => stopped.push(timer));
  const limiter = new LoginRateLimit();
  const pending = Promise.withResolvers();
  let deletions = 0;
  const auth = new AuthService({
    query(sql) {
      assert.equal(sql, 'DELETE FROM crm.auth_sessions WHERE expires_at <= statement_timestamp()');
      deletions++;
      return pending.promise;
    },
  }, limiter);
  limiter.onApplicationBootstrap();
  auth.onApplicationBootstrap();
  assert.deepEqual(intervals.map(({ period }) => period), [60_000, 900_000]);
  intervals[1].callback();
  intervals[1].callback();
  assert.equal(deletions, 1);
  pending.resolve();
  await pending.promise;
  intervals[1].callback();
  assert.equal(deletions, 2);
  limiter.onModuleDestroy();
  auth.onModuleDestroy();
  assert.deepEqual(stopped, intervals);
});

test('Nest Guard denies by default, and unknown commits fail closed without retry or cookie mutation', async (t) => {
  const user = {
    id: '26000000-0000-4000-8000-000000000001', login: 'fixture-user',
    last_name: 'Fixture', first_name: 'User', middle_name: null,
    status: 'active', password_hash: await hashPassword(password), auth_version: '1',
    expires_at: new Date(Date.now() + 28_800_000),
  };
  let unavailable = false;
  let transactions = 0;
  let writes = 0;
  const database = {
    async query(sql) {
      if (unavailable) throw new Error('synthetic private error detail');
      return { rows: [sql.includes('installation_state') ? { ...user, completed: true } : user] };
    },
    async transaction(operation) {
      transactions++;
      await operation({
        async query(sql) {
          if (sql.includes('FOR UPDATE')) return { rows: [user] };
          writes++;
          return { rowCount: 1, rows: [user] };
        },
      });
      throw new DatabaseFailure('commit_unknown');
    },
  };

  class ProtectedController { read() { return { protected: true }; } }
  Controller('test-protected')(ProtectedController);
  Get()(ProtectedController.prototype, 'read', Object.getOwnPropertyDescriptor(ProtectedController.prototype, 'read'));
  class TestModule {}
  Module({
    controllers: [AuthController, ProtectedController],
    providers: [
      { provide: DatabaseService, useValue: database }, { provide: PUBLIC_ORIGIN, useValue: origin },
      LoginRateLimit, AuthService, { provide: APP_GUARD, useClass: AuthGuard },
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, bodyParser: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, authRawRoutes);
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  async function expectError(response, status, code) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.deepEqual(await response.json(), { error: { code } });
  }
  const secret = randomBytes(32);
  const cookie = `__Host-crm_session=${secret.toString('base64url')}`;
  await expectError(await fetch(base + '/test-protected'), 401, 'session_required');
  assert.deepEqual(await (await fetch(base + '/test-protected', { headers: { cookie } })).json(), { protected: true });
  await expectError(await fetch(base + '/api/v1/auth/login', {
    method: 'POST', headers: { origin, 'x-crm-auth': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ login: user.login, password }),
  }), 503, 'auth_outcome_unknown');
  await expectError(await fetch(base + '/api/v1/auth/logout', {
    method: 'POST', headers: { origin, cookie, 'x-crm-csrf': csrfToken(secret) },
  }), 503, 'auth_outcome_unknown');
  assert.equal(transactions, 2);
  assert.equal(writes, 3);
  unavailable = true;
  await expectError(await fetch(base + '/test-protected', { headers: { cookie } }), 503, 'auth_unavailable');
});
