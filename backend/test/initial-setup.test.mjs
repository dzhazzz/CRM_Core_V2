import assert from 'node:assert/strict';
import { argon2 } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { Body, Controller, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DatabaseFailure, DatabaseService } from '../../dist/backend/database/database.service.js';
import { registerHttpBodyParsers, SETUP_PATH } from '../../dist/backend/initial-setup/initial-setup-http.js';
import { InitialSetupController } from '../../dist/backend/initial-setup/initial-setup.controller.js';
import { validateSetupInput } from '../../dist/backend/initial-setup/initial-setup.dto.js';
import { InitialSetupService } from '../../dist/backend/initial-setup/initial-setup.service.js';
import { hashSetupPassword } from '../../dist/backend/initial-setup/password-hash.js';

const input = {
  login: 'admin-test', displayName: '  Jose\u0301  ', password: ' espace Jose\u0301 🧪 ',
  companyName: '  Команда  ', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
};
const derive = promisify(argon2);

test('an ordinary Nest controller receives standard @Body() parsing beside the setup route', async () => {
  class EchoController {
    echo(body) { return body; }
  }
  Controller('test-body-parser')(EchoController);
  const echo = EchoController.prototype;
  Post()(echo, 'echo', Object.getOwnPropertyDescriptor(echo, 'echo'));
  Body()(echo, 'echo', 0);

  const received = [];
  class ParserTestModule {}
  Module({
    controllers: [EchoController, InitialSetupController],
    providers: [{
      provide: InitialSetupService,
      useValue: { complete: async (body) => { received.push(body); return { completed: true }; } },
    }],
  })(ParserTestModule);
  const app = await NestFactory.create(ParserTestModule, { bodyParser: false, logger: false });
  registerHttpBodyParsers(app);
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const post = (path, mediaType, body, headers = {}) => fetch(url + path, {
      method: 'POST', headers: { 'content-type': mediaType, ...headers }, body,
    });
    const normal = '/test-body-parser';
    const json = 'application/json';
    const duplicate = '{"value":1,"value":2}';
    const ordinary = await post(normal, json, duplicate, { 'sec-fetch-site': 'cross-site' });
    assert.equal(ordinary.status, 201);
    assert.deepEqual(await ordinary.json(), { value: 2 });

    const form = await post(normal, 'application/x-www-form-urlencoded', 'record[name]=Hello+World');
    assert.equal(form.status, 201);
    assert.deepEqual(await form.json(), { record: { name: 'Hello World' } });

    const large = { data: 'a'.repeat(8193) };
    const zipped = await post(normal, json, gzipSync(JSON.stringify(large)), { 'content-encoding': 'gzip' });
    assert.equal(zipped.status, 201);
    assert.deepEqual(await zipped.json(), large);
    const plain = await post(normal, json, JSON.stringify(large));
    assert.equal(plain.status, 201);
    assert.deepEqual(await plain.json(), large);

    const malformed = await post(normal, json, '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).statusCode, 400);

    const complete = SETUP_PATH + '/complete';
    const marker = { 'x-crm-setup': '1' };
    const rejected = await post(complete, json, duplicate, marker);
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { error: { code: 'duplicate_field' } });
    const accepted = await post(complete, json, '{"value":"read once"}', marker);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { completed: true });
    assert.deepEqual(received, [{ value: 'read once' }]);
  } finally {
    await app.close();
  }
});

test('validates all fields and normalizes Unicode without changing password spaces', () => {
  assert.deepEqual(validateSetupInput(input), {
    ...input, displayName: 'José', companyName: 'Команда', password: ' espace José 🧪 ',
  });
  for (const [field, values] of Object.entries({
    login: ['ABc', 'ab', 'a'.repeat(65), '-admin', 'a b', 'admin\n', 'админ'],
    displayName: ['', '   ', '𐐀'.repeat(129), 'x\uD800'],
    password: ['a'.repeat(14), 'a'.repeat(129), 'a'.repeat(15) + '\0', 'a'.repeat(15) + '\uD800'],
    companyName: ['', '𐐀'.repeat(201), 'foo\tbar'],
    language: ['RU', 'en'],
    baseCurrency: ['rub', 'GBP'],
    timeZone: ['+01:00', 'utc', 'Missing/Zone'],
  })) {
    for (const value of [...values, null, 1, [], {}]) {
      assert.throws(() => validateSetupInput({ ...input, [field]: value }), (error) =>
        error.getStatus() === 422 && error.getResponse().error.fields.some((item) => item.field === field));
    }
    const { [field]: omitted, ...remaining } = input;
    assert.throws(() => validateSetupInput(remaining), { code: 'validation_failed' });
  }
  assert.throws(() => validateSetupInput({ ...input, extra: 'value' }), { code: 'validation_failed' });
  assert.equal(validateSetupInput({ ...input, password: '𐐀'.repeat(128) }).password, '𐐀'.repeat(128));
});

test('Argon2id matches RFC 9106 section 5.3 and stores PHC with independent salts', async () => {
  const vector = await derive('argon2id', {
    message: Buffer.alloc(32, 1), nonce: Buffer.alloc(16, 2), secret: Buffer.alloc(8, 3),
    associatedData: Buffer.alloc(12, 4), memory: 32, passes: 3, parallelism: 4, tagLength: 32,
  });
  assert.equal(vector.toString('hex'), '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
  const first = await hashSetupPassword(input.password);
  const second = await hashSetupPassword(input.password);
  const format = /^\$argon2id\$v=19\$m=65536,t=3,p=1\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/;
  const [, salt, tag] = format.exec(first);
  assert.notEqual(salt, format.exec(second)[1]);
  const expected = await derive('argon2id', {
    message: Buffer.from(input.password), nonce: Buffer.from(salt, 'base64'),
    memory: 65536, passes: 3, parallelism: 1, tagLength: 32,
  });
  assert.equal(tag, expected.toString('base64').replace(/=+$/, ''));
});

test('DatabaseService rolls back 55P03 and destroys a connection returning 40003 on COMMIT', async () => {
  const database = new DatabaseService({ startupTimeoutMillis: 8000 });
  try {
    for (const [reason, badCommand, code, destroy, expected] of [
      ['lock_timeout', 'SELECT ... FOR UPDATE', '55P03', false, ['BEGIN', 'SELECT ... FOR UPDATE', 'ROLLBACK']],
      ['commit_unknown', 'COMMIT', '40003', true, ['BEGIN', 'SELECT ... FOR UPDATE', 'COMMIT']],
    ]) {
      const seen = [];
      const client = new EventEmitter();
      client.query = async (sql) => {
        seen.push(sql);
        if (sql === badCommand) throw Object.assign(new Error('private fixture error'), { code });
        return { command: sql, rows: [] };
      };
      const releases = [];
      client.release = (discard) => releases.push(discard);
      database.pool.connect = async () => client;
      await assert.rejects(database.transaction((executor) => executor.query('SELECT ... FOR UPDATE')), { reason });
      assert.deepEqual(seen, expected);
      assert.deepEqual(releases, [destroy]);
    }
  } finally {
    await database.close();
  }
});

test('uncertain COMMIT reads under a new lock, matches both UUIDs and never retries writes', async (t) => {
  for (const outcome of ['own', 'another', 'unfinished', 'cannot_lock']) {
    await t.test(outcome, async () => {
      const pending = { id: 1, first_admin_user_id: null, company_id: null, completed_at: null };
      let pair;
      let transactions = 0;
      let writes = 0;
      const database = {
        query: async () => ({ rows: [pending] }),
        transaction: async (operation) => {
          transactions++;
          const original = transactions === 1;
          const commands = [];
          const result = await operation({
            query: async (sql, values) => {
              commands.push(sql);
              if (sql.includes('FOR UPDATE')) {
                if (original || outcome === 'unfinished') return { rows: [pending] };
                if (outcome === 'cannot_lock') throw new DatabaseFailure('lock_timeout');
                return { rows: [{
                  id: 1, completed_at: new Date(), first_admin_user_id: pair[0],
                  company_id: outcome === 'own' ? pair[1] : '00000000-0000-4000-8000-000000000000',
                }] };
              }
              if (sql.startsWith('UPDATE')) pair = values;
              if (values) writes++;
              return { rowCount: 1 };
            },
          });
          if (original) throw new DatabaseFailure('commit_unknown');
          assert.match(commands.at(-1), /FOR UPDATE/);
          assert.ok(commands.includes("SET LOCAL transaction_timeout = '3s'"));
          return result;
        },
      };
      const completion = new InitialSetupService(database).complete(input);
      if (outcome === 'own') assert.deepEqual(await completion, { completed: true });
      else await assert.rejects(completion, { code: outcome === 'another' ? 'setup_completed' : 'setup_outcome_unknown' });
      assert.equal(transactions, 2);
      assert.equal(writes, 4);
    });
  }
});
