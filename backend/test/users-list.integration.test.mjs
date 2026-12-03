import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../../dist/backend/app.module.js';
import { authRawRoutes } from '../../dist/backend/auth/auth-http.js';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';
import { DatabaseService } from '../../dist/backend/database/database.service.js';
import { FileStorageClient } from '../../dist/backend/file-storage/file-storage.client.js';
import { registerHttpBodyParsers } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { hashPassword } from '../../dist/backend/security/password-hash.js';
import { usersRawRoute } from '../../dist/backend/users/users-http.js';

// USERS-01-C only. Provision a clean, isolated PostgreSQL 17.12 database at version 3
// by the manual procedure. Give it a unique crm_users_01_c_* name and use synthetic
// credentials. Set the standard CRM_PG_* and CRM_REDIS_* configuration and CRM_PUBLIC_ORIGIN,
// plus CRM_TEST_USERS_ADMIN_PASSWORD_FILE and CRM_TEST_USERS_MIGRATOR_PASSWORD_FILE.
// For an atypical PATH use CRM_TEST_USERS_BASH and CRM_TEST_USERS_PSQL. This test runs
// the historical migration at 000004, then applies the current plan before testing the API.
// It seeds the database, so a new disposable database is needed for a rerun.
const enabled = process.env.CRM_TEST_USERS_01_C === '1';
const migrations = fileURLToPath(new URL('../migrations/', import.meta.url));
const baseManifest = new URL('../migrations/manifest.tsv', import.meta.url);
const setupLogin = 'users-fixture-admin';
const password = '  Synthetic password e\u0301 for USERS-01-C  ';
const sortFields = [
  'login', 'lastName', 'firstName', 'middleName', 'email', 'position', 'phone', 'telegram', 'whatsapp', 'max',
  'status', 'createdAt', 'lastLoginAt',
];

function tool(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, ...options });
  if (result.error) throw new Error('The isolated migration tool could not run');
  return result;
}

function runPlan(config, migratorPassword, mode, bundle = migrations) {
  const generated = tool(process.env.CRM_TEST_USERS_BASH || 'bash', ['render-plan.sh', mode], { cwd: bundle });
  assert.equal(generated.status, 0, 'Isolated migration plan generation failed');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG/i.test(name)));
  return tool(process.env.CRM_TEST_USERS_PSQL || 'psql', [
    '-X', '-w', '-h', config.host, '-p', String(config.port), '-U', 'crm_migrator',
    '-d', config.database, '-v', 'crm_db=' + config.database, '-v', 'ON_ERROR_STOP=1', '-f', '-',
  ], { input: generated.stdout, env: { ...env, PGPASSWORD: migratorPassword } });
}

async function historicalBundle(t) {
  const bundle = await mkdtemp(join(tmpdir(), 'crm-users-01-schema-4-'));
  t.after(() => rm(bundle, { recursive: true, force: true }));
  const rows = (await readFile(baseManifest, 'utf8')).trimEnd().split('\n').slice(2, 7);
  assert.equal(rows.at(-1).split('\t')[0], '000004');
  await mkdir(join(bundle, 'sql'));
  for (const row of rows) {
    const [, name, sha256] = row.split('\t');
    const source = join(migrations, 'sql', name);
    assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'), sha256);
    await copyFile(source, join(bundle, 'sql', name));
  }
  for (const name of ['render-plan.sh', 'validate-roles.sql']) {
    await copyFile(join(migrations, name), join(bundle, name));
  }
  await writeFile(join(bundle, 'manifest.tsv'), ['format\t1', 'last_id\t000004', ...rows, ''].join('\n'));
  return bundle;
}

async function snapshot(admin) {
  const history = (await admin.query('SELECT version, filename, sha256 FROM crm_meta.schema_migrations ORDER BY version')).rows;
  const privileges = (await admin.query(`
    SELECT n.nspname || '.' || c.relname AS relation, a.attname::text AS column_name, op,
           has_column_privilege('crm_app', c.oid, a.attnum, op) AS allowed,
           has_column_privilege('crm_app', c.oid, a.attnum, op || ' WITH GRANT OPTION') AS grantable
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    CROSS JOIN unnest(ARRAY['SELECT','UPDATE','INSERT','REFERENCES']) AS ops(op)
    WHERE n.nspname IN ('crm','crm_meta') AND c.relkind IN ('r','v')
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY relation, column_name, op`)).rows;
  return { history, privileges };
}

async function createApp(fakeStorageToken) {
  // The avatar-free setup path never calls the file service. Supply the module's unused
  // provider locally so the test doesn't need to mount or read a File Storage secret.
  const original = FileStorageClient.fromSecretFile;
  FileStorageClient.fromSecretFile = async () => new FileStorageClient(fakeStorageToken);
  try {
    const app = await NestFactory.create(AppModule, { abortOnError: false, bodyParser: false, logger: false });
    try {
      registerHttpBodyParsers(app, [...authRawRoutes, usersRawRoute]);
      await app.init();
      return app;
    } catch (error) {
      await app.close();
      throw error;
    }
  } finally {
    FileStorageClient.fromSecretFile = original;
  }
}

async function error(response, expectedStatus, code) {
  assert.equal(response.status, expectedStatus);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await response.json(), { error: { code } });
}

async function addUser(admin, phc, fields) {
  const {
    id = randomUUID(), login, lastName = 'Строка', firstName = 'Пример', middleName = null, email = login + '@example.invalid',
    position = null, phone = null, telegram = null, whatsapp = null, max = null, status = 'active',
    createdAt = '2026-11-30T00:00:00.000001Z', lastLoginAt = null,
  } = fields;
  await admin.query(`
    INSERT INTO crm.users (id, login, last_name, first_name, middle_name, email, position, phone,
                           telegram, whatsapp, max, status, role, password_hash, created_at, last_login_at)
    VALUES ($1, $2, $3, $4, $5,
      normalize(lower(normalize($6::text, NFC) COLLATE pg_catalog."und-x-icu"), NFC),
      $7, $8, $9, $10, $11, $12, 'user', $13, $14, $15)`,
  [id, login, lastName, firstName, middleName, email, position, phone, telegram, whatsapp, max,
    status, phc, createdAt, lastLoginAt]);
  return id;
}

test('USERS-01-C migration, grants and Backend against an isolated PostgreSQL 17.12', { skip: !enabled, timeout: 180_000 }, async t => {
  const config = loadConfiguration();
  const options = config.database;
  assert.match(options.database, /^crm_users_01_c_[a-z0-9]{1,32}$/, 'An explicitly designated disposable database is required');
  assert.equal(options.user, 'crm_app');
  const adminPasswordPath = process.env.CRM_TEST_USERS_ADMIN_PASSWORD_FILE;
  const migratorPasswordPath = process.env.CRM_TEST_USERS_MIGRATOR_PASSWORD_FILE;
  assert.ok(adminPasswordPath && migratorPasswordPath, 'Set only the isolated role password file paths');
  const adminPassword = (await readFile(adminPasswordPath, 'utf8')).trim();
  const migratorPassword = (await readFile(migratorPasswordPath, 'utf8')).trim();
  assert.ok(adminPassword && migratorPassword);
  const admin = new pg.Client({ ...options, user: 'postgres', password: adminPassword });
  const client = new pg.Client(options);
  await admin.connect();
  t.after(() => admin.end());
  await client.connect();
  t.after(() => client.end());
  assert.equal((await admin.query("SELECT current_setting('server_version_num') AS version")).rows[0].version, '170012');
  assert.deepEqual((await admin.query('SELECT version FROM crm.schema_version')).rows, [{ version: 3 }]);
  assert.equal((await admin.query('SELECT completed_at FROM crm.installation_state WHERE id = 1')).rows[0].completed_at, null);
  assert.equal((await admin.query('SELECT count(*)::int AS count FROM crm.users')).rows[0].count, 0);
  const before = await snapshot(admin);
  const bundle4 = await historicalBundle(t);
  const plan4 = mode => runPlan(options, migratorPassword, mode, bundle4);
  const syntheticToken = Buffer.alloc(32, 33).toString('base64url');

  const oldApp = await createApp(syntheticToken);
  try {
    await assert.rejects(oldApp.get(DatabaseService).verifyStartup(), { reason: 'startup_schema_incompatible' });
    assert.equal(oldApp.getHttpServer().listening, false);
  } finally {
    await oldApp.close();
  }

  assert.equal(plan4('check').status, 0);
  assert.deepEqual(await snapshot(admin), before);
  await assert.rejects(client.query('SELECT role FROM crm.users'), { code: '42501' });
  await assert.rejects(client.query('SELECT time_zone FROM crm.settings'), { code: '42501' });

  // Introduce an extra privilege to make the real migration's post-GRANT matrix abort.
  await admin.query('GRANT SELECT (updated_at) ON crm.users TO crm_app');
  try {
    const drifted = await snapshot(admin);
    const failed = plan4('apply');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /P0001/);
    assert.deepEqual(await snapshot(admin), drifted);
    await assert.rejects(client.query('SELECT role FROM crm.users'), { code: '42501' });
  } finally {
    await admin.query('REVOKE SELECT (updated_at) ON crm.users FROM crm_app');
  }
  assert.deepEqual(await snapshot(admin), before);

  assert.equal(plan4('apply').status, 0);
  const after = await snapshot(admin);
  assert.equal(after.history.length, before.history.length + 1);
  assert.deepEqual(after.history.slice(0, -1), before.history);
  const [, filename, checksum] = (await readFile(join(bundle4, 'manifest.tsv'), 'utf8')).trimEnd().split('\n').at(-1).split('\t');
  const migration = await readFile(new URL('sql/' + filename, new URL('./', baseManifest)));
  assert.deepEqual(after.history.at(-1), { version: 4, filename, sha256: checksum });
  assert.equal(createHash('sha256').update(migration).digest('hex'), checksum);
  const granted = new Set([
    ...['email', 'position', 'phone', 'telegram', 'whatsapp', 'max', 'created_at', 'last_login_at', 'role']
      .map(column => 'crm.users.' + column),
    'crm.settings.time_zone',
  ]);
  assert.deepEqual(after.privileges, before.privileges.map(entry =>
    entry.op === 'SELECT' && granted.has(entry.relation + '.' + entry.column_name) ? { ...entry, allowed: true } : entry));
  assert.deepEqual((await admin.query(`
    SELECT has_table_privilege('crm_app','crm.users','SELECT') AS users,
           has_table_privilege('crm_app','crm.settings','SELECT') AS settings,
           has_any_column_privilege('public','crm.users','SELECT') AS public_users,
           has_any_column_privilege('public','crm.settings','SELECT') AS public_settings`)).rows,
  [{ users: false, settings: false, public_users: false, public_settings: false }]);
  assert.equal(plan4('check').status, 0);
  assert.equal(plan4('apply').status, 0);
  assert.deepEqual(await snapshot(admin), after);
  for (const statement of [
    'SELECT * FROM crm.users', 'SELECT updated_at FROM crm.users',
    "UPDATE crm.users SET role = 'user' WHERE false", "UPDATE crm.users SET status = 'disabled' WHERE false",
    "UPDATE crm.users SET first_name = 'fixture' WHERE false", 'DELETE FROM crm.users WHERE false',
  ]) await assert.rejects(client.query(statement), { code: '42501' });

  assert.equal(runPlan(options, migratorPassword, 'apply').status, 0);
  assert.deepEqual((await admin.query('SELECT version FROM crm.schema_version')).rows, [{ version: 7 }]);
  const app = await createApp(syntheticToken);
  t.after(() => app.close());
  await app.get(DatabaseService).verifyStartup();
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const http = (path, init) => fetch(base + '/api/v1/' + path, { ...init, signal: AbortSignal.timeout(5000) });
  const setupFields = {
    login: setupLogin, password, lastName: 'Администратор', firstName: 'Тест', email: setupLogin + '@example.invalid',
    companyName: 'Тест USERS-01-C', language: 'ru', baseCurrency: 'RUB', timeZone: 'Europe/Moscow',
  };
  const complete = () => {
    const body = new FormData();
    for (const [name, value] of Object.entries(setupFields)) body.append(name, value);
    return http('initial-setup/complete', { method: 'POST', headers: { 'x-crm-setup': '1' }, body });
  };
  const completion = await complete();
  assert.equal(completion.status, 200);
  assert.equal(completion.headers.get('set-cookie'), null);
  assert.deepEqual(await completion.json(), { completed: true });
  await error(await complete(), 409, 'setup_completed');
  const adminId = (await admin.query('SELECT first_admin_user_id FROM crm.installation_state')).rows[0].first_admin_user_id;
  await admin.query("UPDATE crm.users SET created_at = '2026-11-29T00:00:00Z' WHERE id = $1", [adminId]);

  const login = loginName => http('auth/login', {
    method: 'POST',
    headers: { origin: config.publicOrigin, 'x-crm-auth': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ login: loginName, password }),
  });
  async function authCookie(name) {
    const response = await login(name);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(Object.keys(data.user).sort(), ['firstName', 'id', 'lastName', 'login', 'middleName']);
    const pair = response.headers.get('set-cookie')?.split(';')[0];
    assert.match(pair, /^__Host-crm_session=[A-Za-z0-9_-]{43}$/);
    return pair;
  }
  const identityState = async () => (await admin.query(`
    SELECT u.last_login_at::text, s.token_digest FROM crm.users u
    LEFT JOIN crm.auth_sessions s ON s.user_id = u.id WHERE u.id = $1`, [adminId])).rows[0];
  assert.deepEqual(await identityState(), { last_login_at: null, token_digest: null });
  const firstCookie = await authCookie(setupLogin);
  const firstState = await identityState();
  assert.ok(firstState.last_login_at && firstState.token_digest.length === 32);

  await admin.query(`
    CREATE FUNCTION crm.users_01_c_fail_login() RETURNS trigger LANGUAGE plpgsql AS
    $fixture$ BEGIN RAISE EXCEPTION 'Synthetic last-login write refusal'; END; $fixture$;
    CREATE TRIGGER users_01_c_fail_login BEFORE UPDATE OF last_login_at ON crm.users
    FOR EACH ROW EXECUTE FUNCTION crm.users_01_c_fail_login();`);
  try {
    await error(await login(setupLogin), 503, 'auth_unavailable');
    assert.deepEqual(await identityState(), firstState);
    assert.equal((await http('auth/session', { headers: { cookie: firstCookie } })).status, 200);
  } finally {
    await admin.query('DROP TRIGGER users_01_c_fail_login ON crm.users; DROP FUNCTION crm.users_01_c_fail_login()');
  }
  const cookie = await authCookie(setupLogin);
  const replacement = await identityState();
  assert.notEqual(replacement.last_login_at, firstState.last_login_at);
  assert.notDeepEqual(replacement.token_digest, firstState.token_digest);

  const phc = await hashPassword(password.normalize('NFC'));
  const alpha = await addUser(admin, phc, {
    login: 'users-fixture-alpha', lastName: 'Ёлкин_%', firstName: 'Алексей', middleName: 'Игоревич',
    email: 'Álpha@EXAMPLE.INVALID', position: 'Директор', phone: '+712345', telegram: 'TG-one', whatsapp: 'WA-one', max: 'MAX-one',
    status: 'disabled', createdAt: '2026-11-30T00:00:00.000002Z', lastLoginAt: '2026-10-31T00:00:00.000004Z',
  });
  await admin.query('INSERT INTO crm.files (id, avatar_user_id, size_bytes, sha256) VALUES ($1, $2, 1, $3)',
    [randomUUID(), alpha, createHash('sha256').update('synthetic fixture').digest()]);
  const regular = await addUser(admin, phc, { login: 'users-fixture-user' });
  const userCookie = await authCookie('users-fixture-user');
  const get = (params = {}, pair = cookie) => http('users?' + new URLSearchParams(params),
    { headers: pair ? { cookie: pair } : {} });
  await error(await get({}, ''), 401, 'session_required');
  await error(await get({}, firstCookie), 401, 'session_required');
  await error(await get({}, userCookie), 403, 'permission_denied');
  await admin.query('UPDATE crm.users SET auth_version = auth_version + 1 WHERE id = $1', [regular]);
  await error(await get({}, userCookie), 401, 'session_required');

  for (let index = 0; index < 106; index++) {
    await addUser(admin, phc, {
      login: 'users-fixture-' + String(index).padStart(3, '0'),
      createdAt: '2026-11-30T00:00:00.' + String(index + 10).padStart(6, '0') + 'Z',
    });
  }
  const list = async (params = {}) => {
    const response = await get(params);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    return response.json();
  };
  for (const pageSize of [10, 25, 50, 100]) {
    const page = await list({ pageSize });
    assert.equal(page.items.length, pageSize);
    assert.equal(page.pageSize, pageSize);
    assert.ok(page.nextCursor);
  }
  assert.equal((await list()).pageSize, 25);
  const alphaFilters = {
    login: 'FIXTURE-ALPHA', lastName: 'Е\u0308ЛКИН_%', firstName: 'ЛЕКС', middleName: 'ГОРЕ', position: 'ДИРЕК',
    email: 'A\u0301LPHA@EXAMPLE', phone: '+712', telegram: 'TG-ONE', whatsapp: 'WA-ONE', max: 'MAX-ONE',
    status: 'disabled', lastLoginAtFrom: '2026-10-31T00:00:00.000Z', lastLoginAtTo: '2026-10-31T00:00:00.001Z',
  };
  for (const [name, value] of Object.entries(alphaFilters)) {
    const expectedIds = name === 'lastLoginAtFrom' ? [alpha, adminId, regular] : [alpha];
    const actualIds = (await list({ [name]: value })).items.map(person => person.id);
    assert.deepEqual(actualIds.sort(), expectedIds.sort(), name);
  }
  const filtered = await list(alphaFilters);
  assert.equal(filtered.timeZone, 'Europe/Moscow');
  assert.deepEqual(filtered.items, [{
    id: alpha, login: 'users-fixture-alpha', lastName: 'Ёлкин_%', firstName: 'Алексей', middleName: 'Игоревич',
    email: 'álpha@example.invalid', position: 'Директор', phone: '+712345', telegram: 'TG-one',
    whatsapp: 'WA-one', max: 'MAX-one', status: 'disabled', createdAt: '2026-11-30T00:00:00.000Z',
    lastLoginAt: '2026-10-31T00:00:00.000Z', hasAvatar: true,
  }]);
  assert.equal((await list({ firstName: 'Алексей', createdAtFrom: '2026-11-30T00:00:00.000Z',
    createdAtTo: '2026-11-30T00:00:00.001Z' })).items[0].id, alpha);
  assert.deepEqual(await list({ login: 'no-fixture-matches' }),
    { items: [], pageSize: 25, nextCursor: null, timeZone: 'Europe/Moscow' });

  for (const sortBy of sortFields) {
    for (const sortDir of ['asc', 'desc']) {
      const first = await list({ sortBy, sortDir, pageSize: 100 });
      const tail = await list({ sortBy, sortDir, pageSize: 100, cursor: first.nextCursor });
      assert.equal(new Set([...first.items, ...tail.items].map(person => person.id)).size, 109);
      assert.equal(tail.nextCursor, null);
      if (sortBy === 'middleName') assert.equal(first.items[0].id, alpha); // NULLS LAST in both directions.
    }
  }

  const first = await list({ pageSize: 10 });
  await error(await get({ pageSize: 10, status: 'disabled', cursor: first.nextCursor }), 400, 'invalid_request');
  const newWriter = new pg.Client({ ...options, user: 'postgres', password: adminPassword });
  await newWriter.connect();
  try {
    const ahead = await addUser(newWriter, phc, { login: 'users-fixture-before', createdAt: '2026-11-30T00:00:00.000116Z' });
    const behind = await addUser(newWriter, phc, { login: 'users-fixture-after', createdAt: '2026-11-30T00:00:00.000050Z' });
    const ids = first.items.map(person => person.id);
    for (let cursor = first.nextCursor; cursor;) {
      const continued = await list({ pageSize: 10, cursor });
      ids.push(...continued.items.map(person => person.id));
      cursor = continued.nextCursor;
    }
    assert.equal(ids.length, 110);
    assert.equal(new Set(ids).size, 110);
    assert.ok(ids.includes(behind) && !ids.includes(ahead));
  } finally {
    await newWriter.end();
  }

  const byName = await list({ sortBy: 'lastName', pageSize: 10 });
  const anchor = byName.items.at(-1).id;
  await admin.query("UPDATE crm.users SET last_name = 'Изменено' WHERE id = $1", [anchor]);
  await error(await get({ sortBy: 'lastName', pageSize: 10, cursor: byName.nextCursor }), 409, 'cursor_stale');
  assert.deepEqual(await identityState(), replacement);

  await admin.query("UPDATE crm.auth_sessions SET expires_at = clock_timestamp() - interval '1 second' WHERE user_id = $1", [adminId]);
  await error(await get(), 401, 'session_required');
  await admin.query('DELETE FROM crm.auth_sessions WHERE user_id = $1', [adminId]);
  await error(await get(), 401, 'session_required');
});
