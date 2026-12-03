import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../../dist/backend/app.module.js';
import { authRawRoutes } from '../../dist/backend/auth/auth-http.js';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';
import { DatabaseService } from '../../dist/backend/database/database.service.js';
import { FileStorageClient } from '../../dist/backend/file-storage/file-storage.client.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { usersAccountRawRoute } from '../../dist/backend/users/users-account-http.js';
import { UsersAccountService } from '../../dist/backend/users/users-account.service.js';
import { usersCreateRawRoute } from '../../dist/backend/users/users-create-http.js';
import { usersRawRoute } from '../../dist/backend/users/users-http.js';
import { usersProfileRawRoute } from '../../dist/backend/users/users-profile-http.js';

// Use an unconfigured, disposable PostgreSQL 17.12 database at version 7.
// Set standard CRM_* configuration, CRM_TEST_USERS_04=1 and CRM_TEST_USERS_ADMIN_PASSWORD_FILE.
const enabled = process.env.CRM_TEST_USERS_04 === '1';
const password = 'Synthetic old credential for USERS-04';
const newPassword = '  E\u0301 new synthetic credential  ';
const fields = login => ({ login, email: login + '@example.invalid', password, lastName: 'Fixture', firstName: 'User' });

async function failure(response, status, code, fields) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await response.json(), { error: fields ? { code, fields } : { code } });
}

function unfinished(base, path, method, headers, framing) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(base + path, { method, headers: { ...headers,
      'content-type': 'application/json', ...framing } }, response => {
      const body = [];
      response.on('data', chunk => body.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        resolve({ status: response.statusCode, code: JSON.parse(Buffer.concat(body)).error.code });
        request.destroy();
      });
    });
    request.on('error', reject);
    request.setTimeout(8000, () => request.destroy(new Error('Did not receive a response to an unfinished body')));
    request.write('{');
  });
}

function interceptQueries(t, database, intercept) {
  const connect = database.pool.connect.bind(database.pool);
  const originals = new Map();
  const mock = t.mock.method(database.pool, 'connect', async () => {
    const client = await connect();
    if (!originals.has(client)) {
      const original = client.query;
      originals.set(client, original);
      client.query = function (sql, ...args) {
        return intercept(sql, (command = sql, parameters = args) => Reflect.apply(original, this, [command, ...parameters]));
      };
    }
    return client;
  });
  return () => {
    mock.mock.restore();
    for (const [client, original] of originals) client.query = original;
  };
}

test('USERS-04 account HTTP, sessions and PostgreSQL on schema 7', { skip: !enabled, timeout: 150_000 }, async t => {
  const config = loadConfiguration();
  assert.equal(config.database.host, '127.0.0.1');
  assert.match(config.database.database, /^crm_users_04_[a-z0-9_]{1,32}$/);
  assert.equal(config.database.user, 'crm_app');
  const adminPassword = (await readFile(process.env.CRM_TEST_USERS_ADMIN_PASSWORD_FILE, 'utf8')).trim();
  const adminConfig = { ...config.database, user: 'postgres', password: adminPassword };
  const admin = new pg.Client(adminConfig);
  await admin.connect();
  t.after(() => admin.end());
  assert.deepEqual((await admin.query("SELECT current_setting('server_version_num') AS version, pg_is_in_recovery() AS standby")).rows,
    [{ version: '170012', standby: false }]);
  assert.deepEqual((await admin.query('SELECT version FROM crm.schema_version')).rows, [{ version: 7 }]);
  assert.deepEqual((await admin.query('SELECT completed_at FROM crm.installation_state WHERE id = 1')).rows,
    [{ completed_at: null }]);
  assert.equal((await admin.query('SELECT count(*)::int AS users FROM crm.users')).rows[0].users, 0);

  const storage = t.mock.method(FileStorageClient, 'fromSecretFile',
    async () => new FileStorageClient(Buffer.alloc(32, 7).toString('base64url')));
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false, bodyParser: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [...authRawRoutes, usersRawRoute, usersCreateRawRoute, usersAccountRawRoute, usersProfileRawRoute]);
  await app.init();
  storage.mock.restore();
  const db = app.get(DatabaseService);
  await db.verifyStartup();
  const appRole = new pg.Client(config.database);
  await appRole.connect();
  try {
    for (const column of ['status', 'password_hash']) {
      assert.equal((await appRole.query('UPDATE crm.users SET ' + column + ' = DEFAULT WHERE false')).rowCount, 0);
    }
    for (const sql of ['UPDATE crm.users SET role = DEFAULT WHERE false',
      'UPDATE crm.users SET updated_at = DEFAULT WHERE false', 'DELETE FROM crm.users WHERE false',
      'UPDATE crm.files SET sha256 = DEFAULT WHERE false', 'SELECT * FROM crm_meta.schema_migrations']) {
      await assert.rejects(appRole.query(sql), { code: '42501' });
    }
  } finally {
    await appRole.end();
  }
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()) + '/api/v1/';
  const http = (path, method, headers, body) => fetch(base + path, {
    method, headers: { origin: config.publicOrigin, ...headers }, body, signal: AbortSignal.timeout(20_000),
  });
  const json = (path, method, headers, body) => http(path, method, { 'content-type': 'application/json', ...headers }, JSON.stringify(body));
  const login = async (name, value = password, status = 200) => {
    const response = await json('auth/login', 'POST', { 'x-crm-auth': '1' }, { login: name, password: value });
    if (status !== 200) return failure(response, status, 'invalid_credentials');
    assert.equal(response.status, 200);
    const session = await response.json();
    return { id: session.user.id,
      headers: { cookie: response.headers.get('set-cookie').split(';', 1)[0], 'x-crm-csrf': session.csrfToken } };
  };
  const setup = new FormData();
  for (const [key, value] of Object.entries({ ...fields('account-admin'), companyName: 'Isolated USERS-04',
    language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC' })) setup.set(key, value);
  const completed = await http('initial-setup/complete', 'POST', { 'x-crm-setup': '1' }, setup);
  assert.equal(completed.status, 200);
  assert.equal(completed.headers.get('set-cookie'), null);
  assert.deepEqual(await completed.json(), { completed: true });

  let actor = await login('account-admin');
  const user = await json('users', 'POST', actor.headers, fields('account-member'));
  assert.equal(user.status, 201);
  const { id } = await user.json();
  let member = await login('account-member');
  const statusPath = userId => 'users/' + userId + '/status';
  const resetPath = userId => 'users/' + userId + '/password-reset';
  const status = (value, userId = id, headers = actor.headers) => json(statusPath(userId), 'PATCH', headers, { status: value });
  const reset = (value, userId = id, headers = actor.headers) => json(resetPath(userId), 'POST', headers, { password: value });
  const state = async userId => (await admin.query(`
    SELECT u.*, s.auth_version AS session_version, s.token_digest, s.expires_at
    FROM crm.users u LEFT JOIN crm.auth_sessions s ON s.user_id = u.id WHERE u.id = $1`, [userId])).rows[0];
  const ok = async (response, value) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.deepEqual(await response.json(), { id, status: value });
  };
  const resetOK = async response => {
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(await response.text(), '');
  };

  await t.test('both routes enforce early authorization, transport and exact DTOs', async t => {
    const before = await state(id);
    const accounts = app.get(UsersAccountService);
    const writes = t.mock.method(accounts, 'update');
    for (const [path, method, body] of [[statusPath(id), 'PATCH', { status: 'disabled' }],
      [resetPath(id), 'POST', { password: newPassword }]]) {
      await failure(await json(path, method, {}, body), 401, 'session_required');
      await failure(await json(path, method, member.headers, body), 403, 'permission_denied');
      await failure(await json(path, method, { ...actor.headers, origin: 'https://other.invalid' }, body), 403, 'request_rejected');
      await failure(await json(path, method, { ...actor.headers, 'x-crm-csrf': 'wrong' }, body), 403, 'csrf_invalid');
      await failure(await json(path + '?', method, actor.headers, body), 400, 'invalid_request');
      for (const framing of [{ 'content-length': '100' }, { 'transfer-encoding': 'chunked' }]) {
        assert.deepEqual(await unfinished(base, path, method, {}, framing), { status: 401, code: 'session_required' });
        assert.deepEqual(await unfinished(base, path, method, actor.headers, framing), { status: 403, code: 'request_rejected' });
      }
      const head = await http(path, 'HEAD', actor.headers);
      assert.equal(head.status, 405);
      assert.equal(head.headers.get('allow'), method);
      assert.equal(await head.text(), '');
    }
    const notFound = randomUUID();
    await failure(await status('disabled', notFound, member.headers), 403, 'permission_denied');
    await failure(await reset(newPassword, notFound, member.headers), 403, 'permission_denied');
    await failure(await status('active', actor.id), 403, 'permission_denied');
    await failure(await reset(newPassword, actor.id), 403, 'permission_denied');
    assert.equal(writes.mock.callCount(), 0, 'Early refusals must not enter the service that starts KDF');
    await failure(await status('disabled', notFound), 404, 'user_not_found');
    await failure(await reset(newPassword, notFound), 404, 'user_not_found');
    await failure(await json(statusPath(id), 'PATCH', actor.headers, {}), 422, 'validation_failed',
      [{ field: 'status', code: 'required' }]);
    await failure(await json(resetPath(id), 'POST', actor.headers, {}), 422, 'validation_failed',
      [{ field: 'password', code: 'required' }]);
    await failure(await http(statusPath(id), 'PATCH', { ...actor.headers, 'content-type': 'application/json' },
      '{"status":"active","statu\\u0073":"disabled"}'), 400, 'duplicate_field');
    await failure(await http(statusPath(id), 'PATCH', { ...actor.headers, 'content-type': 'application/json' },
      Buffer.from([0xff])), 400, 'invalid_json');
    await failure(await http(resetPath(id), 'POST', { ...actor.headers, 'content-type': 'text/plain' }, '{}'),
      415, 'unsupported_media_type');
    assert.deepEqual(await state(id), before);
  });

  await t.test('an authorized unfinished body gives 408 for both operations and framing forms', async () => {
    const before = await state(id);
    const headers = { origin: config.publicOrigin, ...actor.headers };
    const requests = [];
    for (const [path, method] of [[statusPath(id), 'PATCH'], [resetPath(id), 'POST']]) {
      for (const framing of [{ 'content-length': '100' }, { 'transfer-encoding': 'chunked' }]) {
        requests.push(unfinished(base, path, method, headers, framing));
      }
    }
    for (const result of await Promise.all(requests)) assert.deepEqual(result, { status: 408, code: 'request_timeout' });
    assert.deepEqual(await state(id), before);
  });

  await t.test('transitions, no-ops and repeated resets change only approved account fields', async () => {
    const administrator = await state(actor.id);
    const before = await state(id);
    await ok(await status('active'), 'active');
    assert.deepEqual(await state(id), before);
    await ok(await status('disabled'), 'disabled');
    const disabled = { ...before, status: 'disabled', auth_version: '2', session_version: null, token_digest: null, expires_at: null };
    assert.deepEqual(await state(id), disabled);
    await failure(await http('auth/session', 'GET', member.headers), 401, 'session_required');
    await login('account-member', password, 401);
    await ok(await status('disabled'), 'disabled');
    assert.deepEqual(await state(id), disabled);
    await resetOK(await reset(newPassword));
    const resetWhileDisabled = await state(id);
    assert.notEqual(resetWhileDisabled.password_hash, before.password_hash);
    assert.deepEqual(resetWhileDisabled, { ...disabled, auth_version: '3', password_hash: resetWhileDisabled.password_hash });
    await admin.query(`INSERT INTO crm.auth_sessions (user_id, auth_version, token_digest, expires_at)
      VALUES ($1, 3, $2, clock_timestamp() + interval '1 hour')`, [id, before.token_digest]);
    await ok(await status('active'), 'active');
    assert.deepEqual(await state(id), { ...resetWhileDisabled, status: 'active' });
    await failure(await http('auth/session', 'GET', member.headers), 401, 'session_required');
    await login('account-member', password, 401);
    member = await login('account-member', newPassword.normalize('NFC'));
    const active = await state(id);
    await resetOK(await reset(newPassword));
    const resetWhileActive = await state(id);
    assert.notEqual(resetWhileActive.password_hash, active.password_hash);
    assert.deepEqual(resetWhileActive, { ...active, auth_version: '4', password_hash: resetWhileActive.password_hash,
      session_version: null, token_digest: null, expires_at: null });
    await failure(await http('auth/session', 'GET', member.headers), 401, 'session_required');
    assert.deepEqual(await state(actor.id), administrator);
  });

  await t.test('revocation while waiting on the target row prevents the operation', async () => {
    const blocker = new pg.Client(adminConfig);
    await blocker.connect();
    const before = await state(id);
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM crm.users WHERE id = $1 FOR UPDATE', [id]);
      const pending = status('disabled');
      // Observe the actual application lock wait from a separate session.
      const until = performance.now() + 850;
      let blocked = false;
      while (!blocked && performance.now() < until) {
        blocked = (await admin.query(`
          SELECT EXISTS (SELECT FROM pg_stat_activity a
            WHERE a.datname = current_database() AND a.usename = 'crm_app'
              AND a.query LIKE '%SELECT id, status, role, auth_version FROM crm.users%'
              AND $1 = ANY(pg_blocking_pids(a.pid))) AS value`, [blocker.processID])).rows[0].value;
        if (!blocked) await delay(10);
      }
      try {
        assert.equal(blocked, true);
        await admin.query('DELETE FROM crm.auth_sessions WHERE user_id = $1', [actor.id]);
      } finally {
        await blocker.query('ROLLBACK');
      }
      await failure(await pending, 401, 'session_required');
    } finally {
      await blocker.end();
    }
    assert.deepEqual(await state(id), before);
    actor = await login('account-admin');
  });

  await t.test('real PostgreSQL 25P04 discards the connection and the partial transaction', async t => {
    let sqlState;
    const restore = interceptQueries(t, db, async (sql, send) => {
      if (sql !== 'DELETE FROM crm.auth_sessions WHERE user_id = $1::uuid') return send();
      try {
        return await send('SELECT pg_sleep(4)', []);
      } catch (error) {
        sqlState = error.code;
        throw error;
      }
    });
    const before = await state(id);
    try {
      await failure(await status('disabled'), 503, 'users_unavailable');
    } finally {
      restore();
    }
    assert.equal(sqlState, '25P04');
    assert.deepEqual(await state(id), before);
    assert.equal(db.leased.size, 0);
    await ok(await status('active'), 'active');
  });

  await t.test('lost COMMIT confirmation returns an unknown result after both a rollback and a commit', async t => {
    for (const committed of [false, true]) {
      const before = await state(id);
      let sent = 0;
      const restore = interceptQueries(t, db, async (sql, send) => {
        if (sql !== 'COMMIT') return send();
        sent++;
        await send(committed ? 'COMMIT' : 'ROLLBACK');
        throw Object.assign(new Error('Synthetic lost confirmation'), { code: 'ECONNRESET' });
      });
      try {
        await failure(await status('disabled'), 503, 'user_status_outcome_unknown');
      } finally {
        restore();
      }
      assert.equal(sent, 1);
      assert.deepEqual(await state(id), committed ? {
        ...before, status: 'disabled', auth_version: String(BigInt(before.auth_version) + 1n),
      } : before);
    }
  });

  await t.test('a login already past KDF cannot cross a disable → enable cycle', async t => {
    await ok(await status('active'), 'active');
    const before = await state(id);
    const checked = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const restore = interceptQueries(t, db, async (sql, send) => {
      if (!sql.includes('status, password_hash, auth_version') || !sql.includes('FOR UPDATE')) return send();
      checked.resolve();
      await resume.promise;
      return send();
    });
    const pending = login('account-member', newPassword, 401);
    try {
      await Promise.race([checked.promise, delay(2500, null, { ref: false }).then(() => assert.fail('Login did not finish KDF'))]);
      await ok(await status('disabled'), 'disabled');
      await ok(await status('active'), 'active');
    } finally {
      resume.resolve();
      restore();
    }
    await pending;
    assert.deepEqual(await state(id), { ...before, auth_version: String(BigInt(before.auth_version) + 1n) });
  });

  await t.test('the 15-second deadline covers Auth, BEGIN, mutation SQL and lost COMMIT confirmation', async t => {
    const stages = [
      ['Auth', sql => sql.includes('s.token_digest = $1 AND s.expires_at')],
      ['BEGIN', sql => sql === 'BEGIN'],
      ['SQL', sql => sql.includes('UPDATE crm.users SET status')],
      ['COMMIT', sql => sql === 'COMMIT'],
    ];
    for (const [stage, matches] of stages) {
      await t.test(stage, async t => {
        const before = await state(id);
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        const finished = Promise.withResolvers();
        const sent = [];
        let stalled = false;
        const restore = interceptQueries(t, db, async (sql, send) => {
          sent.push(sql);
          if (stalled || !matches(sql)) return send();
          stalled = true;
          const result = await send();
          entered.resolve();
          await release.promise;
          finished.resolve();
          return result;
        });
        const started = performance.now();
        const pending = status('disabled');
        const settle = pending.catch(() => undefined);
        try {
          await Promise.race([entered.promise,
            delay(2500, null, { ref: false }).then(() => assert.fail('Deadline stage not reached: ' + stage))]);
          await failure(await pending, 503, stage === 'COMMIT' ? 'user_status_outcome_unknown' : 'user_status_timeout');
          const elapsed = performance.now() - started;
          assert.ok(elapsed >= 14_950 && elapsed < 16_500, 'Unexpected HTTP elapsed time: ' + Math.round(elapsed));
          assert.equal(db.leased.size, 0);
          assert.equal(sent.filter(sql => sql === 'COMMIT').length, stage === 'COMMIT' ? 1 : 0);
          const count = sent.length;
          release.resolve();
          await finished.promise;
          await delay(0);
          assert.equal(sent.length, count, 'Late reply must not send more SQL');
          assert.deepEqual(await state(id), stage === 'COMMIT'
            ? { ...before, status: 'disabled', auth_version: String(BigInt(before.auth_version) + 1n) } : before);
          t.diagnostic('HTTP response after ' + Math.round(elapsed) + ' ms');
        } finally {
          release.resolve();
          restore();
          await settle;
        }
      });
    }
  });
});
