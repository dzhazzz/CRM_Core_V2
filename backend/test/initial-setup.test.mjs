import assert from 'node:assert/strict';
import crypto, { argon2 } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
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
  login: 'admin-test', lastName: 'Family', firstName: 'Jose', email: 'Test@EXAMPLE.TEST',
  password: ' espace Jose\u0301 🧪 ', companyName: 'Команда', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
};
const multipart = 'multipart/form-data; boundary=setup-test';
function setupBody() {
  const fields = { ...input, avatarCropX: '0', avatarCropY: '0', avatarCropSize: '1',
    avatarImageWidth: '1', avatarImageHeight: '1' };
  const parts = Object.entries(fields).map(([name, value]) =>
    Buffer.from('--setup-test\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n'));
  parts.push(Buffer.from('--setup-test\r\nContent-Disposition: form-data; name="avatar"; filename="a.jpg"\r\n\r\n'),
    Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from('\r\n--setup-test--\r\n'));
  return Readable.from(parts);
}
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
      useValue: { complete: async (body) => {
        const bytes = [];
        for await (const part of body) bytes.push(part);
        received.push(Buffer.concat(bytes).toString());
        return { completed: true };
      } },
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
    assert.equal(rejected.status, 415);
    assert.deepEqual(await rejected.json(), { error: { code: 'unsupported_media_type' } });
    const raw = '--setup-test\r\nContent-Disposition: form-data; name="test"\r\n\r\nread once\r\n--setup-test--\r\n';
    const accepted = await post(complete, multipart, raw, marker);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { completed: true });
    assert.deepEqual(received, [raw]);
  } finally {
    await app.close();
  }
});

test('validates all fields and normalizes Unicode without changing password spaces', () => {
  const input = {
    login: 'admin-test', displayName: '  Jose\u0301  ', password: ' espace Jose\u0301 🧪 ',
    companyName: '  Команда  ', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
  };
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

test('setup reports shared KDF saturation only after compensating a staged avatar', async t => {
  const nativeArgon2 = crypto.argon2;
  const queued = [];
  crypto.argon2 = (...arguments_) => { queued.push(arguments_); };
  syncBuiltinESMExports();
  const occupied = [hashSetupPassword(input.password), hashSetupPassword(input.password)];
  try {
    assert.equal(queued.length, 2);
    for (const canceled of [true, false]) {
      await t.test(canceled ? 'confirmed cancellation' : 'unconfirmed cancellation', async () => {
        const upload = { id: '00000000-0000-4000-8000-000000000002', epoch: '00000000-0000-4000-8000-000000000003' };
        const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        const calls = [];
        let transactions = 0;
        const database = {
          query: async () => ({ rows: [{ email: 'test@example.test', length: 17 }] }),
          transaction: async operation => {
            transactions++;
            return operation({ query: async sql => {
              if (sql.startsWith('SET')) return {};
              assert.match(sql, /^SELECT .* FROM crm.installation_state WHERE id = 1 FOR UPDATE$/);
              return { rows: [{ id: 1, first_admin_user_id: null, company_id: null, completed_at: null }] };
            } });
          },
        };
        const storage = {
          reserve: async () => { calls.push('reserve'); return upload; },
          upload: async (attempt, _kind, stream) => {
            assert.deepEqual(attempt, upload);
            for await (const chunk of stream) assert.deepEqual(chunk, image);
            calls.push('upload');
            return { sizeBytes: image.length, sha256: 'b'.repeat(64) };
          },
          readRange: async (_attempt, _fingerprint, offset, length) => image.subarray(offset, offset + length),
          cancel: async attempt => {
            assert.deepEqual(attempt, upload);
            calls.push('cancel');
            if (!canceled) throw new Error('Synthetic loss of cancellation confirmation');
            return 'canceled';
          },
          prepareAvatar: async () => assert.fail('Busy KDF must not prepare an avatar'),
          publish: async () => assert.fail('Busy KDF must not publish an avatar'),
          remove: async () => assert.fail('An unpublished avatar must not be deleted as a final object'),
        };
        class BusySetupModule {}
        Module({
          controllers: [InitialSetupController],
          providers: [{ provide: InitialSetupService, useValue: new InitialSetupService(database, storage) }],
        })(BusySetupModule);
        const app = await NestFactory.create(BusySetupModule, { bodyParser: false, logger: false });
        registerHttpBodyParsers(app);
        try {
          await app.listen(0, '127.0.0.1');
          const response = await fetch((await app.getUrl()) + SETUP_PATH + '/complete', {
            method: 'POST', headers: { 'content-type': multipart, 'x-crm-setup': '1' },
            body: setupBody(), duplex: 'half', signal: AbortSignal.timeout(5000),
          });
          assert.equal(response.status, canceled ? 429 : 503);
          assert.equal(response.headers.get('retry-after'), canceled ? '1' : null);
          assert.deepEqual(await response.json(), {
            error: { code: canceled ? 'auth_busy' : 'setup_outcome_unknown' },
          });
          assert.deepEqual(calls, ['reserve', 'upload', 'cancel']);
          assert.equal(transactions, 1, 'Only the initial read and lock may run');
          assert.equal(queued.length, 2, 'The busy attempt must not queue a KDF invocation');
        } finally {
          await app.close();
        }
      });
    }
  } finally {
    crypto.argon2 = nativeArgon2;
    syncBuiltinESMExports();
    for (const arguments_ of queued) nativeArgon2(...arguments_);
    await Promise.all(occupied);
  }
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

test('an aborted write rolls back without sending COMMIT', async () => {
  const database = new DatabaseService({ startupTimeoutMillis: 8000 });
  const seen = [];
  const signal = new AbortController();
  const client = new EventEmitter();
  client.release = () => {};
  client.query = async sql => {
    seen.push(sql);
    if (sql === 'UPDATE fixture') signal.abort(new Error('operation canceled'));
    return { command: sql, rows: [] };
  };
  database.pool.connect = async () => client;
  try {
    await assert.rejects(database.transaction(executor => executor.query('UPDATE fixture'), { signal: signal.signal }),
      /operation canceled/);
    assert.deepEqual(seen, ['BEGIN', 'UPDATE fixture', 'ROLLBACK']);
  } finally {
    await database.close();
  }
});

test('uncertain COMMIT reconciles metadata under a new lock and retains an unproven file', async t => {
  for (const scenario of ['own', 'another', 'unfinished', 'cannot_lock', 'mismatched_file']) {
    await t.test(scenario, async () => {
      const pending = { id: 1, first_admin_user_id: null, company_id: null, completed_at: null };
      const upload = { id: '00000000-0000-4000-8000-000000000002', epoch: '00000000-0000-4000-8000-000000000003' };
      const file = { sha256: 'a'.repeat(64), sizeBytes: 12 };
      let outcome = scenario;
      let pair;
      let transactions = 0;
      let writes = 0;
      let removed = 0;
      let canceled = 0;
      const storage = {
        reserve: async () => upload,
        upload: async (_attempt, _kind, stream) => {
          for await (const chunk of stream) assert.ok(chunk.length);
          return { sizeBytes: 4, sha256: 'b'.repeat(64) };
        },
        readRange: async (_attempt, _fp, offset, length) =>
          Buffer.from([0xff, 0xd8, 0xff, 0xd9]).subarray(offset, offset + length),
        prepareAvatar: async () => file,
        publish: async () => {},
        cancel: async () => {canceled++; return 'published';},
        remove: async () => {assert.equal(canceled, 1); removed++;},
      };
      const database = {
        query: async (_sql, values) => {
          assert.deepEqual(values, [input.email]);
          return { rows: [{ email: 'test@example.test', length: 17 }] };
        },
        transaction: async operation => {
          const number = ++transactions;
          const commands = [];
          const result = await operation({
            query: async (sql, values) => {
              commands.push(sql);
              if (sql.includes('FOR UPDATE')) {
                if (number <= 2 || outcome === 'unfinished') return { rows: [pending] };
                if (outcome === 'cannot_lock') throw new DatabaseFailure('lock_timeout');
                const ids = outcome === 'another'
                  ? ['00000000-0000-4000-8000-000000000000', '00000000-0000-4000-8000-000000000001'] : pair;
                return { rows: [{ id: 1, completed_at: new Date(), first_admin_user_id: ids[0], company_id: ids[1] }] };
              }
              if (sql.includes('FROM crm.files')) {
                return { rows: ['own', 'mismatched_file'].includes(outcome) ? [{
                  id: upload.id, avatar_user_id: pair[0], media_type: 'image/webp',
                  size_bytes: file.sizeBytes, sha256: Buffer.from(outcome === 'own' ? file.sha256 : '0'.repeat(64), 'hex'),
                }] : [] };
              }
              if (sql.startsWith('UPDATE')) pair = values;
              if (values) writes++;
              return { rowCount: 1 };
            },
          });
          if (number === 2) throw new DatabaseFailure('commit_unknown');
          assert.ok(commands.some(sql => sql.includes('FOR UPDATE')));
          assert.ok(commands.includes("SET LOCAL transaction_timeout = '3s'"));
          return result;
        },
      };
      const service = new InitialSetupService(database, storage);
      const call = body => service.complete(body, { contentType: multipart }, new AbortController().signal, Infinity);
      const completion = call(setupBody());
      if (scenario === 'own') assert.deepEqual(await completion, { completed: true });
      else await assert.rejects(completion, { code: scenario === 'another' ? 'setup_completed' : 'setup_outcome_unknown' });
      assert.equal(transactions, 3);
      assert.equal(writes, 5);
      assert.equal(removed, ['another', 'unfinished'].includes(scenario) ? 1 : 0);
      if (scenario === 'cannot_lock') {
        outcome = 'unfinished';
        const unread = Readable.from((function* () { assert.fail('Reconciliation read a new POST'); })());
        await assert.rejects(call(unread), { code: 'setup_busy' });
        assert.equal(removed, 1);
        assert.equal(writes, 5);
      }
    });
  }
});
