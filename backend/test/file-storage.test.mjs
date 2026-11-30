import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import busboy from 'busboy';
import { checkAvatarType } from '../../dist/backend/file-storage/avatar-type.js';
import { FileStorageClient } from '../../dist/backend/file-storage/file-storage.client.js';
import { readSetupMultipart } from '../../dist/backend/initial-setup/initial-setup-multipart.js';

const boundary = 'crm-storage-test';
const contentType = 'multipart/form-data; boundary=' + boundary;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const required = Object.entries({
  login: 'local-admin', lastName: '  Иванов  ', firstName: 'Иван', email: '  I@EXAMPLE.TEST ',
  password: '  CRM-test-password  ', companyName: '  Компания  ', language: 'ru', baseCurrency: 'RUB', timeZone: 'UTC',
});
const crop = Object.entries({
  avatarCropX: '0', avatarCropY: '0', avatarCropSize: '1', avatarImageWidth: '10000000', avatarImageHeight: '1',
});

function multipart(parts, epilogue = Buffer.alloc(0)) {
  const bytes = parts.flatMap(([name, value, headers = '']) => [
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"' + headers + '\r\n\r\n'),
    Buffer.from(value), Buffer.from('\r\n'),
  ]);
  return Buffer.concat([...bytes, Buffer.from('--' + boundary + '--\r\n'), epilogue]);
}

function fragmented(bytes, chunkSize = 16_384) {
  return Readable.from((function* () {
    for (let i = 0; i < bytes.length; i += chunkSize) yield bytes.subarray(i, i + chunkSize);
  })());
}

function fixture() {
  const attempts = new Map();
  return {
    attempts,
    async reserve() {
      const attempt = { id: randomUUID(), epoch: randomUUID() };
      attempts.set(attempt.id, undefined);
      return attempt;
    },
    async upload(attempt, kind, source, signal) {
      assert.equal(kind, 'avatar');
      const parts = [];
      for await (const chunk of source) {
        signal.throwIfAborted();
        parts.push(chunk);
      }
      const bytes = Buffer.concat(parts);
      attempts.set(attempt.id, bytes);
      return { sizeBytes: bytes.length, sha256: digest(bytes) };
    },
    async readRange(attempt, fingerprint, offset, length) {
      const bytes = attempts.get(attempt.id);
      assert.deepEqual(fingerprint, { sizeBytes: bytes.length, sha256: digest(bytes) });
      return bytes.subarray(offset, offset + length);
    },
    async cancel(attempt) {
      assert.ok(attempts.delete(attempt.id));
      return 'canceled';
    },
  };
}

function jpeg(size) {
  const bytes = Buffer.alloc(size);
  Buffer.from([0xff, 0xd8]).copy(bytes);
  Buffer.from([0xff, 0xd9]).copy(bytes, size - 2);
  return bytes;
}

const file = (bytes, name = 'avatar') => [name, bytes, '; filename="untrusted"\r\nContent-Type: application/octet-stream'];
const parse = (bytes, storage = fixture(), chunkSize) => readSetupMultipart(fragmented(bytes, chunkSize), { contentType }, storage);

test('strict multipart rejects byte errors and preserves a literal replacement character and password spaces', async () => {
  const bytes = multipart([...required, ['telegram', Buffer.from([0xef, 0xbf, 0xbd]), '\r\nContent-Type: text/plain; charset="UTF-8"']]);
  const { fields, avatar } = await parse(bytes, fixture(), 1);
  assert.equal(fields.telegram, '\uFFFD');
  assert.equal(fields.password, '  CRM-test-password  ');
  assert.equal(fields.lastName, 'Иванов');
  assert.equal(fields.email, 'I@EXAMPLE.TEST');
  assert.equal(fields.position, null);
  assert.equal(avatar, undefined);
  for (const faulty of [[0x80], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xe2, 0x82]]) {
    const invalid = multipart([...required, ['telegram', Buffer.from(faulty)]]);
    await assert.rejects(parse(invalid, fixture(), 1), { code: 'invalid_request' });
  }
  const ordinary = busboy({ headers: { 'content-type': contentType } });
  let value;
  ordinary.on('field', (_name, field) => { value = field; });
  await pipeline(fragmented(multipart([['part', Buffer.from([0xff])]])), ordinary);
  assert.equal(value, '\uFFFD');
});

test('multipart rejects ambiguous parts, unknown fields, invalid crop and unfinished body', async () => {
  for (const headers of [
    '\r\nContent-Type: text/plain; charset=latin1',
    '\r\nContent-Type: text/plain; charset=utf-8; CHARSET=utf-8',
    '\r\nContent-Type: text/plain\r\nCONTENT-TYPE: text/plain',
    '\r\nContent-Disposition: form-data; name="telegram"',
    '\r\nContent-Transfer-Encoding: 8bit',
    '; name="telegram"',
  ]) await assert.rejects(parse(multipart([...required, ['telegram', 'abc', headers]])), { code: 'invalid_request' });
  await assert.rejects(parse(multipart([...required, ['telegram', 'x'], ['telegram', 'y']])), { code: 'duplicate_field' });
  await assert.rejects(parse(multipart([...required, ['role', 'admin']])), { code: 'invalid_request' });
  await assert.rejects(parse(multipart([...required, crop[0]])), { code: 'invalid_request' });
  await assert.rejects(parse(multipart(required).subarray(0, -12)), { code: 'invalid_request' });
  const storage = fixture();
  await assert.rejects(parse(multipart([...required, file(jpeg(24))]), storage), { code: 'validation_failed' });
  assert.equal(storage.attempts.size, 0);
});

test('multipart file and field limits are inclusive and failed uploads are canceled', async () => {
  for (const size of [4095, 4096]) {
    assert.equal((await parse(multipart([...required, ['telegram', 'x'.repeat(size)]]))).fields.telegram.length, size);
  }
  await assert.rejects(parse(multipart([...required, ['telegram', 'x'.repeat(4097)]])), { code: 'payload_too_large' });
  const optional = ['middleName', 'position', 'phone', 'telegram', 'whatsapp', 'max'].map(name => [name, '']);
  for (const size of [4_999_999, 5_000_000, 5_000_001]) {
    const storage = fixture();
    const result = parse(multipart([...required, ...optional, ...crop, file(jpeg(size))]), storage);
    if (size <= 5_000_000) assert.equal((await result).avatar.source.sizeBytes, size);
    else {
      await assert.rejects(result, { code: 'payload_too_large' });
      assert.equal(storage.attempts.size, 0);
    }
  }
  await assert.rejects(parse(multipart([...required, ...crop.slice(0, 4), ['avatarImageHeight', '123456789'], file(jpeg(24))])),
    { code: 'payload_too_large' });
});

test('whole-body limit is inclusive on an HTTP chunked stream', async () => {
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.headers['transfer-encoding'], 'chunked');
      assert.equal(request.headers['content-length'], undefined);
      await readSetupMultipart(request, { contentType: request.headers['content-type'] }, fixture());
      response.writeHead(204).end();
    } catch (error) {
      response.writeHead(error.code === 'payload_too_large' ? 413 : 500, { Connection: 'close' }).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = 'http://127.0.0.1:' + server.address().port;
    for (const length of [5_599_999, 5_600_000, 5_600_001]) {
      const body = multipart(required, Buffer.alloc(length - multipart(required).length));
      const response = await fetch(address, {
        method: 'POST', headers: { 'Content-Type': contentType }, body: fragmented(body), duplex: 'half',
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, length <= 5_600_000 ? 204 : 413);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('avatar range checks use stored bytes and reject bad markers and lengths', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000000000000000000049454e44ae426082', 'hex');
  const webp = Buffer.alloc(22);
  webp.write('RIFF');
  webp.writeUInt32LE(webp.length - 8, 4);
  webp.write('WEBP', 8);
  for (const [bytes, expected] of [[jpeg(24), 'image/jpeg'], [png, 'image/png'], [webp, 'image/webp']]) {
    const storage = fixture();
    const attempt = await storage.reserve();
    const fp = await storage.upload(attempt, 'avatar', fragmented(bytes), new AbortController().signal);
    assert.equal(await checkAvatarType(storage, attempt, fp), expected);
    const corrupt = Buffer.from(bytes);
    const byte = expected === 'image/webp' ? 4 : corrupt.length - 1;
    corrupt[byte] ^= 0x80;
    const invalid = await storage.reserve();
    const wrong = await storage.upload(invalid, 'avatar', fragmented(corrupt), new AbortController().signal);
    await assert.rejects(checkAvatarType(storage, invalid, wrong), { code: 'invalid_avatar' });
  }
});

test('client rejects an unexpected object size before writing to its destination', async () => {
  const token = Buffer.alloc(32, 9).toString('base64url');
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer ' + token);
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '2' });
    response.end('AB');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new FileStorageClient(token, { hostname: '127.0.0.1', port: server.address().port });
  const target = new Writable({ write() { assert.fail('unexpected bytes'); } });
  try {
    await assert.rejects(client.download(randomUUID(), 'avatar', { sizeBytes: 1, sha256: digest('A') }, target),
      { code: 'invalid_storage_response' });
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('an unanswered control request times out without retrying the write', async () => {
  let count = 0;
  const server = createServer(() => { count++; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new FileStorageClient(Buffer.alloc(32).toString('base64url'), {
    hostname: '127.0.0.1', port: server.address().port,
  });
  try {
    await assert.rejects(client.reserve(), { code: 'storage_timeout' });
    assert.equal(count, 1);
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
  }
});
