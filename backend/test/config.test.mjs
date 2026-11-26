import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigurationError, loadConfiguration } from '../../dist/backend/config/configuration.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'crm-config-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const pg = join(dir, 'pg');
  const redis = join(dir, 'redis');
  writeFileSync(pg, 'fixture database value\r\n');
  writeFileSync(redis, 'fixture cache value\n');
  return {
    CRM_PUBLIC_ORIGIN: 'https://crm.example.test:8443',
    CRM_PG_HOST: 'postgres', CRM_PG_DATABASE: 'crm_core', CRM_PG_USER: 'crm_app',
    CRM_PG_PASSWORD_FILE: pg, CRM_REDIS_HOST: 'redis', CRM_REDIS_USER: 'crm-app',
    CRM_REDIS_PASSWORD_FILE: redis,
  };
}

test('reads both secret files and applies defaults and numeric overrides', (t) => {
  const env = fixture(t);
  env.CRM_PG_STATEMENT_TIMEOUT_MS = '1500';
  const config = loadConfiguration(env);
  assert.equal(config.publicOrigin, env.CRM_PUBLIC_ORIGIN);
  assert.equal(config.database.password, 'fixture database value');
  assert.equal(config.redis.password, 'fixture cache value');
  assert.equal(config.database.max, 5);
  assert.equal(config.database.idleTimeoutMillis, 30000);
  assert.equal(config.database.statement_timeout, 1500);
  assert.equal(config.database.query_timeout, 4000);
  assert.equal(config.database.startupTimeoutMillis, 8000);
  assert.equal(config.redis.connectTimeout, 2000);
  assert.equal(config.redis.commandTimeout, 1000);
});

test('rejects missing, invalid, or unsafe configuration without disclosing values', (t) => {
  const env = fixture(t);
  for (const [name, value] of [
    ['CRM_PG_HOST', undefined], ['CRM_PG_PORT', '65536'], ['CRM_REDIS_COMMAND_TIMEOUT_MS', '1e3'],
    ['CRM_PG_POOL_MAX', '0'], ['CRM_PG_STATEMENT_TIMEOUT_MS', '5000'],
    ['CRM_PG_USER', 'postgres'], ['CRM_REDIS_USER', 'default'],
    ...[undefined, '', 'http://crm.example.test', 'https://crm.example.test/', 'https://crm.example.test:443',
      'https://user@crm.example.test', 'https://crm.example.test?q=x', 'https://crm.example.test#x',
      ' https://crm.example.test', 'https://crm.example.test,https://other.test'].map(value => ['CRM_PUBLIC_ORIGIN', value]),
  ]) {
    assert.throws(() => loadConfiguration({ ...env, [name]: value }), (error) =>
      error instanceof ConfigurationError && error.message.includes(name) &&
      !error.message.includes('fixture'));
  }
  assert.throws(() => loadConfiguration({ ...env, DEBUG: '*' }), /DEBUG/);
  assert.doesNotThrow(() => loadConfiguration({ ...env, DEBUG: '*,-ioredis:*' }));
});

test('rejects a missing or empty secret file and does not use password environment values', (t) => {
  const env = fixture(t);
  assert.throws(() => loadConfiguration({
    ...env, CRM_PG_PASSWORD_FILE: env.CRM_PG_PASSWORD_FILE + '-missing',
    CRM_PG_PASSWORD: 'ignored fixture override',
  }), /^Error: CRM_PG_PASSWORD_FILE must reference a readable secret file$/);
  writeFileSync(env.CRM_REDIS_PASSWORD_FILE, '\r\n');
  assert.throws(() => loadConfiguration(env), /CRM_REDIS_PASSWORD_FILE.*nonempty/);
});
