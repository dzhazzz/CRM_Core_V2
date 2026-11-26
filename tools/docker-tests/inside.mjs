import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

const suite = process.argv[2];
const database = process.env.CRM_PG_DATABASE;
const bootstrap = 'crm_test_bootstrap';
const template = 'crm_test_template';
const setup = 'crm_test_setup_run';
const testPasswordFile = '/tmp/crm-setup-request-password';
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => abort.abort(new Error(`Test runner interrupted by ${signal}`)));
}

const connectionEnv = {
  ...process.env,
  CRM_PG_HOST: 'postgres',
  CRM_PG_PORT: '5432',
  CRM_PG_USER: 'crm_app',
  CRM_PG_PASSWORD_FILE: '/run/secrets/crm-postgres-password',
  CRM_REDIS_HOST: 'redis',
  CRM_REDIS_PORT: '6379',
  CRM_REDIS_USER: 'crm-app',
  CRM_REDIS_PASSWORD_FILE: '/run/secrets/crm-redis-password',
};
const adminPassword = '/run/secrets/postgres-bootstrap-password';

function start(args, variables) {
  abort.signal.throwIfAborted();
  const child = spawn(process.execPath, args, { env: { ...connectionEnv, ...variables }, stdio: 'inherit' });
  const result = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return { child, result };
}

async function stop({ child, result }) {
  const timer = new AbortController();
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    if (!await Promise.race([result, delay(11_000, null, { signal: timer.signal, ref: false })])) {
      child.kill('SIGKILL');
      assert.ok(await Promise.race([result, delay(3_000, null, { ref: false })]), 'Child did not exit');
    }
  } finally {
    timer.abort();
  }
}

async function test(file, variables) {
  const runner = start(['--test', file], variables);
  await withCleanup(async () => {
    const result = await Promise.race([runner.result, delay(300_000, null, { signal: abort.signal, ref: false })]);
    abort.signal.throwIfAborted();
    assert.ok(result, 'Test exceeded its execution timeout');
    if (result.error) throw result.error;
    if (result.code !== 0) throw new Error(`Test exited with ${result.signal ?? result.code}`);
  }, () => stop(runner), 'Test execution and shutdown failed');
}

async function withCleanup(work, cleanup, description) {
  const errors = [];
  try { await work(); } catch (error) { errors.push(error); }
  try { await cleanup(); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, description);
}

async function verifyTemplate(password, name, expectedHistory) {
  const client = new pg.Client({
    host: 'postgres', port: 5432, user: 'postgres', database: name, password, connectionTimeoutMillis: 3000, query_timeout: 5000,
  });
  await withCleanup(async () => {
    await client.connect();
    const result = await client.query('SELECT version FROM crm_meta.schema_migrations ORDER BY version');
    assert.deepEqual(result.rows.map(row => row.version), expectedHistory, `Unexpected migration history in ${name}`);
    if (name === template) {
      const state = await client.query('SELECT completed_at FROM crm.installation_state WHERE id=1');
      assert.deepEqual(state.rows, [{ completed_at: null }], 'Expected the template to be uninitialized');
      const data = await client.query(`SELECT
        EXISTS (SELECT FROM crm.users) OR EXISTS (SELECT FROM crm.company) OR EXISTS (SELECT FROM crm.settings) AS populated`);
      assert.equal(data.rows[0].populated, false, 'Expected a clean setup template');
    }
  }, () => client.end(), 'Template verification and cleanup failed');
}

async function setupTest(admin) {
  await writeFile(testPasswordFile, randomBytes(24).toString('hex'), { mode: 0o600, flag: 'wx' });
  abort.signal.throwIfAborted();
  await admin.query(`CREATE DATABASE ${setup} TEMPLATE ${template}`);
  await withCleanup(async () => {
    const app = start(['dist/backend/main.js'], { CRM_PG_DATABASE: setup });
    await withCleanup(async () => {
      const url = 'http://127.0.0.1:3000';
      const deadline = Date.now() + 15_000;
      let ready = false;
      while (Date.now() < deadline) {
        abort.signal.throwIfAborted();
        const response = await fetch(`${url}/api/v1/initial-setup/status`, {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(1000)]),
        }).catch(() => undefined);
        if (response?.ok) {
          assert.deepEqual(await response.json(), { completed: false });
          ready = true;
          break;
        }
        assert.ok(!await Promise.race([app.result, delay(150, false, { signal: abort.signal })]),
          'Isolated test app exited before HTTP startup');
      }
      assert.ok(ready, 'Isolated test app did not open HTTP');
      await test(suite === 'auth' ? 'backend/test/auth.integration.test.mjs' : 'backend/test/initial-setup.integration.test.mjs', {
        CRM_PG_DATABASE: setup,
        CRM_TEST_AUTH_URL: url,
        CRM_TEST_SETUP_URL: url,
        CRM_TEST_SETUP_DIRECT_URL: url,
        CRM_TEST_SETUP_ADMIN_FILE: adminPassword,
        CRM_TEST_SETUP_REQUEST_SECRET_FILE: testPasswordFile,
      });
    }, () => stop(app), 'Setup test and app shutdown failed');
  }, () => admin.query(`DROP DATABASE ${setup}`), 'Setup test and database cleanup failed');
}

async function main() {
  const password = (await readFile(adminPassword, 'utf8')).trim();
  const admin = new pg.Client({
    host: 'postgres', port: 5432, user: 'postgres', database: 'postgres', password,
    connectionTimeoutMillis: 3000, query_timeout: 5000,
  });
  await withCleanup(async () => {
    await admin.connect();
    const leftover = await admin.query('SELECT datname FROM pg_database WHERE datname = $1 OR starts_with(datname, $2)',
      [setup, 'crm_startup_']);
    assert.deepEqual(leftover.rows, [], 'Found leftover test databases. Review their ownership before cleanup');
    abort.signal.throwIfAborted();
    if (suite === 'setup' || suite === 'auth') {
      await verifyTemplate(password, template, [0, 1, 2]);
      await setupTest(admin);
    }
  }, () => admin.end(), 'Test and admin connection cleanup failed');
  if (suite !== 'setup' && suite !== 'auth') await runTest(password);
}

async function runTest(password) {
  switch (suite) {
    case 'frontend':
      return test('frontend/test/static.test.mjs');
    case 'connections':
      return test('backend/test/connections.integration.test.mjs', { CRM_TEST_CONNECTIONS: '1', CRM_PG_DATABASE: database });
    case 'recovery':
      return test('backend/test/connections.integration.test.mjs', {
        CRM_TEST_CONNECTIONS: '1', CRM_PG_DATABASE: database, CRM_TEST_RECOVERY_FILE: '/audit/recovery',
      });
    case 'schema':
      await verifyTemplate(password, bootstrap, [0]);
      await verifyTemplate(password, template, [0, 1, 2]);
      return test('backend/test/schema-startup.integration.test.mjs', {
        CRM_TEST_SCHEMA_STARTUP: '1', CRM_PG_DATABASE: template,
        CRM_TEST_SCHEMA_BOOTSTRAP_DATABASE: bootstrap, CRM_TEST_SCHEMA_ADMIN_PASSWORD_FILE: adminPassword,
      });
    default:
      throw new Error('Unknown container test suite');
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
