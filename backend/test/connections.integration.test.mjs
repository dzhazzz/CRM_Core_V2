import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Redis } from 'ioredis';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../dist/backend/app.module.js';
import { loadConfiguration } from '../../dist/backend/config/configuration.js';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { HttpShutdownService } from '../../dist/backend/http-shutdown.service.js';
import { RedisService, RedisUnavailable } from '../../dist/backend/redis/redis.service.js';

// The isolated PostgreSQL fixture must have migrations through 000002 applied manually.
const enabled = process.env.CRM_TEST_CONNECTIONS === '1';
const options = { skip: !enabled, timeout: 15000 };

async function waitFor(probe) {
  const until = performance.now() + 12000;
  while (performance.now() < until) {
    if (await probe()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for connection state');
}

function protocolTap(config) {
  const commands = [];
  const sockets = new Set();
  const server = createServer((client) => {
    const upstream = createConnection({ host: config.host, port: config.port });
    sockets.add(client);
    sockets.add(upstream);
    client.on('close', () => { sockets.delete(client); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    let pending = Buffer.alloc(0);
    client.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        const headerEnd = pending.indexOf('\r\n');
        if (headerEnd < 0) return;
        const count = Number(pending.toString('ascii', 1, headerEnd));
        let offset = headerEnd + 2;
        let command;
        for (let i = 0; i < count; i++) {
          const lengthEnd = pending.indexOf('\r\n', offset);
          if (lengthEnd < 0) return;
          const length = Number(pending.toString('ascii', offset + 1, lengthEnd));
          offset = lengthEnd + 2;
          if (pending.length < offset + length + 2) return;
          if (!i) command = pending.toString('ascii', offset, offset + length).toUpperCase();
          offset += length + 2;
        }
        commands.push(command);
        pending = pending.subarray(offset);
      }
    });
    client.pipe(upstream).pipe(client);
  });
  return {
    commands,
    async listen() {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return { ...config, host: '127.0.0.1', port: server.address().port };
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

test('PostgreSQL uses the application role and releases its one client after rollback', options, async (t) => {
  const { database } = loadConfiguration();
  const service = new DatabaseService({ ...database, max: 1 });
  t.after(() => service.close());
  await service.verifyStartup();
  const role = await service.query('SELECT current_user AS name, current_database() AS database');
  assert.deepEqual(role.rows, [{ name: 'crm_app', database: database.database }]);
  const result = await service.transaction(async (client) => {
    const first = await client.query('SELECT pg_backend_pid() AS pid, $1::text AS value', ['fixture']);
    const second = await client.query('SELECT pg_backend_pid() AS pid');
    assert.equal(first.rows[0].pid, second.rows[0].pid);
    return first.rows[0].value;
  });
  assert.equal(result, 'fixture');
  await assert.rejects(service.transaction(async (client) => {
    await client.query('SELECT 1 / 0');
  }), (error) => error instanceof DatabaseFailure && error.reason === 'query_failed');
  assert.deepEqual((await service.query('SELECT 1 AS value')).rows, [{ value: 1 }]);
  await assert.rejects(service.query('SELECT pg_sleep($1)', [6]), (error) => error.reason === 'query_failed');
  await Promise.all([service.close(), service.close()]);
  await assert.rejects(service.query('SELECT 1'), (error) => error.reason === 'unavailable');
});

test('PostgreSQL rejects bad credentials and missing database without the retry delay', options, async () => {
  const { database } = loadConfiguration();
  for (const [patch, reason] of [
    [{ password: 'invalid test-only password' }, 'startup_authentication'],
    [{ database: 'crm_nonexistent_task009' }, 'startup_database_missing'],
  ]) {
    const service = new DatabaseService({ ...database, ...patch });
    try {
      const start = performance.now();
      await assert.rejects(service.verifyStartup(), (error) => error.reason === reason);
      assert.ok(performance.now() - start < database.startupTimeoutMillis / 2);
    } finally {
      await service.close();
    }
  }
});

test('HTTP shutdown waits for a request that still needs PostgreSQL', options, async (t) => {
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  const server = app.getHttpServer();
  const database = app.get(DatabaseService);
  app.get(HttpShutdownService).attach(server);
  await database.verifyStartup();
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  app.getHttpAdapter().get('/test-only', async (_request, response) => {
    entered.resolve();
    await proceed.promise;
    try {
      const result = await database.query('SELECT 1 AS value');
      response.json(result.rows[0]);
    } catch {
      response.sendStatus(500);
    }
  });
  await app.listen(0, '127.0.0.1');
  const request = fetch(`http://127.0.0.1:${server.address().port}/test-only`);
  await entered.promise;
  const closed = app.close();
  await waitFor(() => !server.listening);
  proceed.resolve();
  const response = await request;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { value: 1 });
  await closed;
  await assert.rejects(database.query('SELECT 1'), (error) => error.reason === 'unavailable');
});

test('Redis sends exactly AUTH and PING with the least-privilege ACL', options, async (t) => {
  const { redis } = loadConfiguration();
  const tap = protocolTap(redis);
  const config = await tap.listen();
  const service = new RedisService(config);
  t.after(() => { service.close(); tap.close(); });
  service.start();
  await waitFor(() => service.status === 'online');
  service.close();
  service.close();
  await assert.rejects(service.ping(), RedisUnavailable);
  assert.deepEqual(tap.commands, ['AUTH', 'PING']);
});

test('Redis stops reconnecting after wrong password', options, async (t) => {
  const { redis } = loadConfiguration();
  const tap = protocolTap(redis);
  const config = await tap.listen();
  const service = new RedisService({ ...config, password: 'invalid test-only password' });
  t.after(() => { service.close(); tap.close(); });
  service.start();
  await waitFor(() => service.status === 'configuration_error');
  await delay(700);
  assert.deepEqual(tap.commands, ['AUTH']);
  await assert.rejects(service.ping(), RedisUnavailable);
});

test('Redis refuses key access and optional handshake commands for crm-app', options, async (t) => {
  const { redis } = loadConfiguration();
  const client = new Redis({ ...redis, protocol: 2, enableReadyCheck: false, disableClientInfo: true, lazyConnect: true });
  t.after(() => client.disconnect());
  await client.connect();
  for (const command of [
    ['GET', 'task009:fixture'], ['SET', 'task009:fixture', 'fixture'], ['INFO'],
    ['CLIENT', 'SETINFO', 'LIB-NAME', 'fixture'],
  ]) {
    await assert.rejects(client.call(...command), /NOPERM/, `Expected denial for ${command[0]}`);
  }
});

test('existing clients recover after real service interruptions', {
  skip: !enabled || !process.env.CRM_TEST_RECOVERY_FILE, timeout: 40000,
}, async (t) => {
  const { database, redis } = loadConfiguration();
  const pg = new DatabaseService(database);
  const cache = new RedisService(redis);
  t.after(async () => { try { await pg.close(); } finally { cache.close(); } });
  await pg.verifyStartup();
  cache.start();
  await waitFor(() => cache.status === 'online');
  const marker = process.env.CRM_TEST_RECOVERY_FILE;
  await writeFile(marker, 'ready');
  await waitFor(async () => {
    try {
      await pg.query('SELECT 1');
      return false;
    } catch (error) {
      assert.equal(error.reason, 'unavailable');
      return cache.status === 'offline';
    }
  });
  await assert.rejects(cache.ping(), RedisUnavailable);
  await writeFile(marker, 'offline');
  await waitFor(async () => {
    try {
      return (await pg.query('SELECT 1 AS value')).rows[0].value === 1 &&
        cache.status === 'online' && await cache.ping() === 'PONG';
    } catch {
      return false;
    }
  });
  await writeFile(marker, 'recovered');
});
