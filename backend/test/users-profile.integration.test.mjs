import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../../dist/backend/app.module.js';
import { authRawRoutes } from '../../dist/backend/auth/auth-http.js';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';
import { DatabaseService } from '../../dist/backend/database/database.service.js';
import { FileStorageClient } from '../../dist/backend/file-storage/file-storage.client.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { usersCreateRawRoute } from '../../dist/backend/users/users-create-http.js';
import { usersRawRoute } from '../../dist/backend/users/users-http.js';
import { usersProfileRawRoute } from '../../dist/backend/users/users-profile-http.js';

// Use a clean, disposable PostgreSQL 17.12 database at version 4. Set the standard
// CRM environment, CRM_TEST_USERS_03=1 and the two synthetic password-file paths
// CRM_TEST_USERS_ADMIN_PASSWORD_FILE and CRM_TEST_USERS_MIGRATOR_PASSWORD_FILE.
const enabled = process.env.CRM_TEST_USERS_03 === '1';
const migrations = fileURLToPath(new URL('../migrations/', import.meta.url));
const password = '  Synthetic credential for USERS-03  ';
const profilePath = id => 'users/' + id;
const allowed = new Set(['login', 'last_name', 'first_name', 'middle_name', 'email',
  'position', 'phone', 'telegram', 'whatsapp', 'max']);

async function historicalProfileBundle(t) {
  const bundle = await mkdtemp(join(tmpdir(), 'crm-users-03-schema-5-'));
  t.after(() => rm(bundle, { recursive: true, force: true }));
  const manifest = (await readFile(join(migrations, 'manifest.tsv'), 'utf8')).split('\n');
  const rows = manifest.slice(2, 8);
  assert.equal(rows.at(-1).split('\t')[0], '000005');
  await mkdir(join(bundle, 'sql'));
  for (const row of rows) {
    const [, name] = row.split('\t');
    await copyFile(join(migrations, 'sql', name), join(bundle, 'sql', name));
  }
  for (const name of ['render-plan.sh', 'validate-roles.sql']) {
    await copyFile(join(migrations, name), join(bundle, name));
  }
  await writeFile(join(bundle, 'manifest.tsv'), ['format\t1', 'last_id\t000005', ...rows, ''].join('\n'));
  return bundle;
}

function plan(mode, database, migratorPassword, bundle = migrations) {
  const generated = spawnSync(process.env.CRM_TEST_USERS_BASH || 'bash', ['render-plan.sh', mode], {
    cwd: bundle, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  assert.equal(generated.status, 0, 'Migration plan generation failed');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG/i.test(name)));
  return spawnSync(process.env.CRM_TEST_USERS_PSQL || 'psql', [
    '-X', '-w', '-h', database.host, '-p', String(database.port), '-U', 'crm_migrator', '-d', database.database,
    '-v', 'crm_db=' + database.database, '-v', 'ON_ERROR_STOP=1', '-f', '-',
  ], { env: { ...env, PGPASSWORD: migratorPassword }, input: generated.stdout, encoding: 'utf8', timeout: 30_000 });
}

async function grants(client) {
  return (await client.query(`
    SELECT n.nspname || '.' || c.relname AS relation, a.attname AS column_name, op,
           has_column_privilege('crm_app', c.oid, a.attnum, op) AS allowed,
           has_column_privilege('crm_app', c.oid, a.attnum, op || ' WITH GRANT OPTION') AS grantable
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    CROSS JOIN unnest(ARRAY['SELECT','UPDATE','INSERT','REFERENCES']) AS ops(op)
    WHERE n.nspname IN ('crm','crm_meta') AND c.relkind IN ('r','v') AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY relation, column_name, op`)).rows;
}

async function error(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await response.json(), { error: { code } });
}

test('USERS-03 migration and profile HTTP against PostgreSQL 17.12', {
  skip: !enabled, timeout: 180_000,
}, async t => {
  const config = loadConfiguration();
  assert.match(config.database.database, /^crm_users_03_[a-z0-9_]{1,32}$/);
  assert.equal(config.database.user, 'crm_app');
  const adminPassword = (await readFile(process.env.CRM_TEST_USERS_ADMIN_PASSWORD_FILE, 'utf8')).trim();
  const migratorPassword = (await readFile(process.env.CRM_TEST_USERS_MIGRATOR_PASSWORD_FILE, 'utf8')).trim();
  const adminConfig = { ...config.database, user: 'postgres', password: adminPassword };
  const admin = new pg.Client(adminConfig);
  await admin.connect();
  t.after(() => admin.end());
  const version = async () => (await admin.query('SELECT version FROM crm.schema_version')).rows[0].version;
  assert.equal((await admin.query("SELECT current_setting('server_version_num') AS value")).rows[0].value, '170012');
  assert.equal(await version(), 4);
  assert.equal((await admin.query('SELECT count(*)::int AS count FROM crm.users')).rows[0].count, 0);

  const historical = await historicalProfileBundle(t);
  const before = await grants(admin);
  await admin.query('GRANT SELECT (updated_at) ON crm.users TO crm_app');
  try {
    const drift = await grants(admin);
    const failed = plan('apply', config.database, migratorPassword, historical);
    assert.ok(typeof failed.status === 'number' && failed.status !== 0);
    assert.match(failed.stderr, /P0001/);
    assert.equal(await version(), 4);
    assert.deepEqual(await grants(admin), drift);
  } finally {
    await admin.query('REVOKE SELECT (updated_at) ON crm.users FROM crm_app');
  }
  assert.equal(plan('check', config.database, migratorPassword, historical).status, 0);
  assert.equal(plan('apply', config.database, migratorPassword, historical).status, 0);
  assert.equal(await version(), 5);
  const after = await grants(admin);
  assert.deepEqual(after, before.map(row => row.relation === 'crm.users' && row.op === 'UPDATE' &&
    allowed.has(row.column_name) ? { ...row, allowed: true } : row));
  const history = async () => (await admin.query('SELECT * FROM crm_meta.schema_migrations ORDER BY version')).rows;
  const applied = await history();
  assert.equal(applied.at(-1).version, 5);
  assert.equal(plan('apply', config.database, migratorPassword, historical).status, 0);
  assert.deepEqual(await history(), applied);
  const appRole = new pg.Client(config.database);
  await appRole.connect();
  t.after(() => appRole.end());
  for (const statement of [
    ...['role', 'status', 'password_hash', 'updated_at'].map(field => 'UPDATE crm.users SET ' + field + ' = DEFAULT WHERE false'),
    'UPDATE crm.files SET sha256 = DEFAULT WHERE false', 'DELETE FROM crm.files WHERE false',
    'SELECT * FROM crm_meta.schema_migrations', 'SELECT updated_at FROM crm.users',
  ]) await assert.rejects(appRole.query(statement), { code: '42501' });
  assert.equal(plan('apply', config.database, migratorPassword).status, 0);
  assert.equal(await version(), 7);

  const storage = t.mock.method(FileStorageClient, 'fromSecretFile',
    async () => new FileStorageClient(Buffer.alloc(32, 7).toString('base64url')));
  const app = await NestFactory.create(AppModule, { logger: false, bodyParser: false });
  t.after(() => app.close());
  registerHttpBodyParsers(app, [...authRawRoutes, usersRawRoute, usersCreateRawRoute, usersProfileRawRoute]);
  await app.init();
  storage.mock.restore();
  const db = app.get(DatabaseService);
  await db.verifyStartup();
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()) + '/api/v1/';
  const http = (path, init = {}) => fetch(base + path, { ...init, signal: AbortSignal.timeout(25_000) });
  const request = (path, method, fields, headers = {}) => http(path, { method,
    headers: { origin: config.publicOrigin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(fields) });
  const fields = login => ({ login, email: login + '@example.invalid', password, lastName: 'Фамилия', firstName: 'Имя' });
  const setup = new FormData();
  for (const [key, value] of Object.entries({ ...fields('profile-admin'),
    companyName: 'USERS-03 fixture', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC' })) setup.set(key, value);
  const setupRequest = () => http('initial-setup/complete', { method: 'POST', headers: { 'x-crm-setup': '1' }, body: setup });
  assert.equal((await setupRequest()).status, 200);
  assert.equal((await setupRequest()).status, 409);

  const login = name => request('auth/login', 'POST', { login: name, password }, { 'x-crm-auth': '1' });
  async function session(name) {
    const response = await login(name);
    assert.equal(response.status, 200);
    const body = await response.json();
    return { id: body.user.id, headers: { cookie: response.headers.get('set-cookie').split(';')[0], 'x-crm-csrf': body.csrfToken } };
  }
  const administrator = await session('profile-admin');
  async function create(name) {
    const response = await request('users', 'POST', fields(name), administrator.headers);
    assert.equal(response.status, 201);
    return (await response.json()).id;
  }
  const first = await create('profile-first');
  const second = await create('profile-second');
  const disabled = await create('profile-disabled');
  await admin.query("UPDATE crm.users SET status = 'disabled' WHERE id = $1", [disabled]);
  await admin.query("INSERT INTO crm.files (id, avatar_user_id, size_bytes, sha256) VALUES ($1, $2, 1, decode(repeat('00',32),'hex'))",
    [randomUUID(), disabled]);
  const member = await session('profile-first');
  const view = (id, user) => http(profilePath(id), { headers: user.headers });
  const patch = (id, data, user = administrator) => request(profilePath(id), 'PATCH', data, user.headers);
  const value = async response => { assert.equal(response.status, 200); return response.json(); };
  const profile = await value(await view(disabled, member));
  assert.deepEqual(profile, {
    id: disabled, login: 'profile-disabled', email: 'profile-disabled@example.invalid',
    lastName: 'Фамилия', firstName: 'Имя', middleName: null, position: null, phone: null,
    telegram: null, whatsapp: null, max: null, status: 'disabled', hasAvatar: true,
  });
  await error(await view(randomUUID(), member), 404, 'user_not_found');
  await error(await patch(randomUUID(), { firstName: 'Другое' }, member), 403, 'permission_denied');
  await error(await patch(administrator.id, { login: 'profile-admin' }), 400, 'invalid_request');
  assert.equal((await value(await patch(disabled, { position: 'Должность' }))).status, 'disabled');
  assert.deepEqual(await value(await patch(disabled, { position: 'Должность' })), await value(await view(disabled, member)));

  const same = await Promise.all([patch(first, { middleName: 'Е\u0308' }, member), patch(first, { phone: '+712' }, member)]);
  assert.deepEqual(same.map(response => response.status), [200, 200]);
  assert.equal((await value(await view(first, member))).middleName, 'Ё');
  assert.equal((await value(await view(first, member))).phone, '+712');
  assert.equal((await value(await patch(first, { phone: null }, member))).phone, null);
  for (const [field, conflict] of [['login', 'login_conflict'], ['email', 'email_conflict']]) {
    const input = { [field]: field === 'login' ? 'profile-duplicate' : 'E\u0301@EXAMPLE.INVALID' };
    const outcomes = await Promise.all([patch(second, input), patch(disabled, input)]);
    assert.deepEqual(outcomes.map(response => response.status).sort(), [200, 409]);
    await error(outcomes.find(response => response.status === 409), 409, conflict);
  }

  const savedSession = async () => (await admin.query(`
    SELECT u.auth_version, u.last_login_at::text, s.expires_at::text, s.token_digest
    FROM crm.users u JOIN crm.auth_sessions s ON s.user_id = u.id WHERE u.id = $1`, [first])).rows[0];
  const oldSession = await savedSession();
  // Hold a real login after KDF, just before it locks the previously matched user.
  const gated = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = db.transaction.bind(db);
  let gateLogin = true;
  const delayLogin = t.mock.method(db, 'transaction', async (work, options) => {
    if (gateLogin && !options) {
      gateLogin = false;
      gated.resolve();
      await resume.promise;
    }
    return original(work, options);
  });
  const oldLogin = login('profile-first');
  try {
    await Promise.race([gated.promise, oldLogin.then(() => assert.fail('Login did not reach transaction gate'))]);
    assert.equal((await value(await patch(first, { login: 'profile-renamed' }))).login, 'profile-renamed');
  } finally {
    resume.resolve();
    delayLogin.mock.restore();
  }
  await error(await oldLogin, 401, 'invalid_credentials');
  assert.deepEqual(await savedSession(), oldSession);
  const authSession = await value(await http('auth/session', { headers: member.headers }));
  assert.equal(authSession.user.login, 'profile-renamed');
  assert.equal(authSession.csrfToken, member.headers['x-crm-csrf']);
  const current = await session('profile-renamed');

  await t.test('revocation and expiry during a real row-lock wait cause no update', async sub => {
    const locker = new pg.Client(adminConfig);
    await locker.connect();
    sub.after(() => locker.end());
    const pid = (await locker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    let active = current;
    for (const statement of ['DELETE FROM crm.auth_sessions WHERE user_id = $1',
      'UPDATE crm.auth_sessions SET expires_at = clock_timestamp() WHERE user_id = $1']) {
      await locker.query('BEGIN');
      try {
        await locker.query('SELECT id FROM crm.users WHERE id = $1 FOR UPDATE', [first]);
        const pending = patch(first, { firstName: 'Прервано' }, active);
        const observationDeadline = performance.now() + 850;
        let waiting = false;
        while (!waiting && performance.now() < observationDeadline) {
          const { rows: [{ blocked }] } = await admin.query(`
            SELECT EXISTS (SELECT 1 FROM pg_stat_activity a
              WHERE datname=current_database() AND usename='crm_app' AND wait_event_type='Lock'
                AND query LIKE '%FROM crm.users WHERE id = $1::uuid FOR UPDATE%'
                AND $1::integer=ANY(pg_blocking_pids(a.pid))) AS blocked`, [pid]);
          waiting = blocked;
          if (!waiting) await delay(10);
        }
        assert.ok(waiting, 'PATCH did not reach its user lock');
        await locker.query(statement, [first]);
        await locker.query('COMMIT');
        await error(await pending, 401, 'session_required');
      } finally {
        await locker.query('ROLLBACK');
      }
      assert.equal((await value(await view(first, administrator))).firstName, 'Имя');
      if (statement.startsWith('DELETE')) active = await session('profile-renamed');
    }
  });

  await t.test('lost COMMIT confirmation preserves the actual database outcome', async sub => {
    for (const committed of [true, false]) {
      const connect = db.pool.connect.bind(db.pool);
      let fault = true;
      const mock = sub.mock.method(db.pool, 'connect', async () => {
        const client = await connect();
        const query = client.query;
        client.query = async function (sql, ...args) {
          if (sql === 'COMMIT' && fault) {
            fault = false;
            client.query = query;
            await Reflect.apply(query, this, [committed ? 'COMMIT' : 'ROLLBACK', ...args]);
            throw new Error('Connection terminated unexpectedly');
          }
          return Reflect.apply(query, this, [sql, ...args]);
        };
        return client;
      });
      try {
        await error(await patch(second, { firstName: committed ? 'Сохранено' : 'Откат' }), 503, 'user_update_outcome_unknown');
        assert.equal(fault, false);
      } finally {
        mock.mock.restore();
      }
      assert.equal((await value(await view(second, administrator))).firstName, 'Сохранено');
    }
  });

  await t.test('a delayed Auth reply consumes the same 15-second PATCH budget', async sub => {
    const connect = db.pool.connect.bind(db.pool);
    const entered = Promise.withResolvers();
    const heldReply = Promise.withResolvers();
    let armed = true;
    let leased;
    const mock = sub.mock.method(db.pool, 'connect', async () => {
      const client = await connect();
      if (!armed) return client;
      const query = client.query;
      client.query = async function (sql, ...args) {
        if (armed && sql.includes('WHERE s.token_digest = $1')) {
          armed = false;
          leased = client;
          client.query = query;
          const result = await Reflect.apply(query, this, [sql, ...args]);
          entered.resolve();
          await heldReply.promise;
          return result;
        }
        return Reflect.apply(query, this, [sql, ...args]);
      };
      return client;
    });
    const started = performance.now();
    const pending = patch(second, { firstName: 'Просрочено' });
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('PATCH did not reach the Auth SQL gate'))]);
      await error(await pending, 503, 'user_update_timeout');
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= 14_850 && elapsed < 16_000, 'PATCH deadline includes Auth');
      assert.equal(db.leased.has(leased), false);
      sub.diagnostic('Auth stage deadline: ' + Math.round(elapsed) + ' ms');
    } finally {
      heldReply.resolve();
      mock.mock.restore();
    }
    assert.equal((await value(await view(second, administrator))).firstName, 'Сохранено');
  });

  assert.equal((await http('users', { headers: administrator.headers })).status, 200);
  assert.equal((await http('auth/logout', { method: 'POST', headers: { ...administrator.headers, origin: config.publicOrigin } })).status, 204);
  await error(await view(first, administrator), 401, 'session_required');
});
