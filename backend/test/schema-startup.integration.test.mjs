import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';

const enabled = process.env.CRM_TEST_SCHEMA_STARTUP === '1';
const port = 3000;
const setupUser = '16000000-0000-0000-0000-000000000001';
const setupCompany = '16000000-0000-0000-0000-000000000002';
const finishSetup = `
  BEGIN;
  SET LOCAL ROLE crm_app;
  SELECT id FROM crm.installation_state WHERE id = 1 FOR UPDATE;
  INSERT INTO crm.users (id, login, display_name, password_hash)
    VALUES ('${setupUser}', 'fixture_user', 'Fixture', 'synthetic fixture hash');
  INSERT INTO crm.company (id, name) VALUES ('${setupCompany}', 'Fixture');
  INSERT INTO crm.settings (company_id, language_tag, base_currency, time_zone)
    VALUES ('${setupCompany}', 'en', 'USD', 'UTC');
  UPDATE crm.installation_state SET first_admin_user_id = '${setupUser}', company_id = '${setupCompany}' WHERE id = 1;
  COMMIT;
`;

async function poll(probe, description) {
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function portOpen() {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(150, () => finish(false));
  });
}

async function withBackend(database, options, verify) {
  assert.equal(await portOpen(), false, 'The test needs exclusive use of Backend port 3000');
  const started = performance.now();
  const child = spawn(process.execPath, ['dist/backend/main.js'], {
    env: { ...process.env, CRM_PG_DATABASE: database, ...options },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { logs += chunk; });
  }
  let listening = false;
  const monitor = setInterval(async () => {
    if (await portOpen()) listening = true;
  }, 25);
  const exited = Promise.all([once(child, 'exit'), once(child, 'close')]).then(([status]) => status);
  try {
    await verify({
      child, started, exited,
      output: () => logs,
      assertClosed: async () => {
        assert.equal(await portOpen(), false);
        assert.equal(listening, false);
        assert.doesNotMatch(logs, /HTTP server listening/);
      },
    });
  } finally {
    clearInterval(monitor);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timeout = new AbortController();
      try {
        await Promise.race([
          exited,
          delay(9500, undefined, { signal: timeout.signal, ref: false }).then(() => child.kill('SIGKILL')),
        ]);
      } finally {
        timeout.abort();
      }
    }
    await exited;
  }
}

async function expectStartup(database, options = {}) {
  await withBackend(database, options, async ({ child, exited }) => {
    await poll(portOpen, 'the HTTP port');
    const response = await fetch('http://127.0.0.1:3000/', { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/);
    assert.match(await response.text(), /<title>CRM_Core_V2<\/title>/);
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  });
}

async function expectRefusal(database, reason, options = {}) {
  await withBackend(database, options, async ({ exited, output, assertClosed }) => {
    assert.deepEqual(await exited, [1, null], output());
    await assertClosed();
    assert.ok(output().includes(`PostgreSQL: ${reason}`), output());
    assert.doesNotMatch(output(), /fixture private detail|permission denied|does not exist/);
  });
}

// On an isolated cluster, configure CRM_PG_DATABASE at 000002 and
// CRM_TEST_SCHEMA_BOOTSTRAP_DATABASE at 000000 using the manual migrations.
// Keep both templates idle and set CRM_TEST_SCHEMA_ADMIN_PASSWORD_FILE for postgres.
test('Backend startup against the PostgreSQL system schema', { skip: !enabled, timeout: 120000 }, async (t) => {
  const { database: config } = loadConfiguration();
  const bootstrap = process.env.CRM_TEST_SCHEMA_BOOTSTRAP_DATABASE;
  assert.ok(bootstrap && bootstrap !== config.database, 'Provide a separate template at migration 000000');
  const password = (await readFile(process.env.CRM_TEST_SCHEMA_ADMIN_PASSWORD_FILE, 'utf8')).trim();
  const clientFor = (database) => new pg.Client({
    host: config.host, port: config.port, user: 'postgres', password, database,
  });
  const admin = clientFor('postgres');
  await admin.connect();
  t.after(() => admin.end());

  const identifier = (name) => `"${name.replaceAll('"', '""')}"`;
  async function variant(template, change, verify) {
    const name = `crm_startup_${randomUUID().replaceAll('-', '')}`;
    // Only clean up this name after PostgreSQL confirms that this call created it.
    await admin.query(`CREATE DATABASE ${identifier(name)} TEMPLATE ${identifier(template)}`);

    const failures = [];
    let client;
    try {
      client = clientFor(name);
      await client.connect();
      if (change) await client.query(change);
      await verify(name, client);
    } catch (error) {
      failures.push(error);
    }

    try {
      await client?.end();
    } catch (error) {
      failures.push(error);
    }
    try {
      await admin.query(`DROP DATABASE ${identifier(name)}`);
    } catch (error) {
      failures.push(error);
    }

    if (failures.length > 1) throw new AggregateError(failures, `Multiple failures in startup scenario for ${name}`);
    if (failures.length === 1) throw failures[0];
  }

  const history = async (client) => (await client.query(
    'SELECT version, sha256 FROM crm_meta.schema_migrations ORDER BY version',
  )).rows;
  await t.test('empty database fails without creating the system schema', () => variant('template0', undefined, async (name, client) => {
    await expectRefusal(name, 'startup_schema_unavailable');
    const result = await client.query("SELECT to_regnamespace('crm') IS NULL AND to_regnamespace('crm_meta') IS NULL AS clean");
    assert.deepEqual(result.rows, [{ clean: true }]);
  }));
  await t.test('000000 fails without applying migrations', () => variant(bootstrap, undefined, async (name, client) => {
    const before = await history(client);
    assert.deepEqual(before.map(({ version }) => version), [0]);
    await expectRefusal(name, 'startup_schema_unavailable');
    assert.deepEqual(await history(client), before);
    assert.deepEqual((await client.query("SELECT to_regclass('crm.schema_version') IS NULL AS missing")).rows, [{ missing: true }]);
  }));
  await t.test('000002 starts before initial setup and changes no data', () => variant(config.database, undefined, async (name, client) => {
    const state = 'SELECT * FROM crm.installation_state';
    const before = await client.query(state);
    assert.deepEqual(before.rows, [{ id: 1, first_admin_user_id: null, company_id: null, completed_at: null }]);
    const applied = await history(client);
    assert.deepEqual(applied.map(({ version }) => version), [0, 1, 2]);
    await expectStartup(name);
    assert.deepEqual((await client.query(state)).rows, before.rows);
    assert.deepEqual(await history(client), applied);
  }));
  await t.test('000002 starts after initial setup', () => variant(config.database, finishSetup, (name) => expectStartup(name)));

  for (const [label, change, reason] of [
    ['version 1', 'CREATE OR REPLACE VIEW crm.schema_version AS SELECT 1 AS version', 'startup_schema_incompatible'],
    ['newer version', 'CREATE OR REPLACE VIEW crm.schema_version AS SELECT 3 AS version', 'startup_schema_incompatible'],
    ['null version', 'CREATE OR REPLACE VIEW crm.schema_version AS SELECT NULL::int AS version', 'startup_schema_incompatible'],
    ['no version row', 'CREATE OR REPLACE VIEW crm.schema_version AS SELECT 2 AS version WHERE false', 'startup_schema_incompatible'],
    ['multiple version rows', 'CREATE OR REPLACE VIEW crm.schema_version AS SELECT 2 AS version UNION ALL SELECT 2', 'startup_schema_incompatible'],
    ['text version', "DROP VIEW crm.schema_version; CREATE VIEW crm.schema_version AS SELECT '2'::text AS version; GRANT SELECT ON crm.schema_version TO crm_app", 'startup_schema_incompatible'],
    ['missing installation row', 'DELETE FROM crm.installation_state WHERE id = 1', 'startup_installation_invalid'],
    ['inconsistent installation row', `
      ALTER TABLE crm.installation_state DROP CONSTRAINT installation_completion_shape;
      ALTER TABLE crm.installation_state DISABLE TRIGGER complete_installation_once;
      UPDATE crm.installation_state SET completed_at = CURRENT_TIMESTAMP WHERE id = 1
    `, 'startup_installation_invalid'],
    ['non-finite completion timestamp', `${finishSetup}
      ALTER TABLE crm.installation_state DISABLE TRIGGER complete_installation_once;
      UPDATE crm.installation_state SET completed_at = 'infinity' WHERE id = 1
    `, 'startup_installation_invalid'],
    ['denied version read', 'REVOKE SELECT ON crm.schema_version FROM crm_app', 'startup_schema_unavailable'],
    ['other schema read error', `
      CREATE FUNCTION crm.fixture_read_error() RETURNS int LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture private detail'; END; $$;
      CREATE OR REPLACE VIEW crm.schema_version AS SELECT crm.fixture_read_error() AS version
    `, 'startup_schema_check_failed'],
  ]) {
    await t.test(`startup refuses ${label}`, () => variant(config.database, change, (name) => {
      return expectRefusal(name, reason, { CRM_PG_SCHEMA_VERSION: '1' });
    }));
  }

  async function blockedCheck(verify) {
    await variant(config.database, undefined, async (name, holder) => {
      await holder.query('BEGIN; LOCK TABLE crm.installation_state IN ACCESS EXCLUSIVE MODE');
      const waitingPid = (except = 0) => poll(async () => {
        const { rows } = await admin.query(`
          SELECT pid FROM pg_stat_activity
          WHERE datname = $1 AND usename = $2 AND wait_event_type = 'Lock'
            AND query LIKE '%FROM crm.installation_state%' AND pid <> $3
        `, [name, config.user, except]);
        return rows[0]?.pid;
      }, 'Backend blocked during its schema check');
      try {
        await verify(name, waitingPid, () => holder.query('ROLLBACK'));
      } finally {
        await holder.query('ROLLBACK');
      }
    });
  }

  await t.test('connection lost during schema check is retried before HTTP opens', () => blockedCheck(async (name, waitingPid, unlock) => {
    await withBackend(name, {}, async ({ child, exited, assertClosed }) => {
      const pid = await waitingPid();
      await assertClosed();
      assert.deepEqual((await admin.query('SELECT pg_terminate_backend($1) AS stopped', [pid])).rows, [{ stopped: true }]);
      await waitingPid(pid);
      await assertClosed();
      await unlock();
      await poll(portOpen, 'HTTP after reconnecting');
      child.kill('SIGTERM');
      assert.deepEqual(await exited, [0, null]);
    });
  }));
  await t.test('schema check cannot exceed the startup budget', () => blockedCheck(async (name, waitingPid) => {
    await withBackend(name, { CRM_PG_STARTUP_TIMEOUT_MS: '1100', CRM_PG_CONNECTION_TIMEOUT_MS: '500' },
      async ({ started, exited, output, assertClosed }) => {
        await waitingPid();
        assert.deepEqual(await exited, [1, null]);
        assert.match(output(), /PostgreSQL: startup_timeout/);
        assert.ok(performance.now() - started < 3500);
        await assertClosed();
      });
  }));
  await t.test('SIGTERM while reading schema closes Backend and its database session', () => blockedCheck(async (name, waitingPid) => {
    await withBackend(name, {}, async ({ child, exited, assertClosed }) => {
      const pid = await waitingPid();
      child.kill('SIGTERM');
      assert.deepEqual(await exited, [0, null]);
      await assertClosed();
      await poll(async () => (await admin.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid])).rowCount === 0,
        'PostgreSQL session to close');
    });
  }));
});
