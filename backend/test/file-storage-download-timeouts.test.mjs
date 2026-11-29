import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { FileStorageClient } from '../../dist/backend/file-storage/file-storage.client.js';

const payload = Buffer.from('ABC');
const fingerprint = { sizeBytes: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };

function trackRequestTimers(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const active = new Map();
  const started = new Set();
  const clearRefreshed = new WeakMap();
  const headersCleared = Promise.withResolvers();

  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    let timer = schedule(callback, delay, ...args);
    if (delay === 15_000) {
      // Model refresh by rescheduling because Timeout.refresh() does not advance Node's mock timer.
      let pending = timer;
      const handle = {
        unref() { pending.unref(); return handle; },
        refresh() {
          cancel(pending);
          pending = schedule(callback, delay, ...args).unref();
          return handle;
        },
      };
      clearRefreshed.set(handle, () => cancel(pending));
      timer = handle;
    }
    if ([2_000, 5_000, 15_000, 65_000].includes(delay)) {
      active.set(timer, delay);
      started.add(delay);
    }
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => {
    if (active.get(timer) === 5_000) headersCleared.resolve();
    active.delete(timer);
    const clear = clearRefreshed.get(timer);
    if (clear) clear();
    else cancel(timer);
  });

  return { active, started, headersCleared: headersCleared.promise };
}

async function download(t, signal) {
  const requested = Promise.withResolvers();
  const server = createServer((request, response) => {
    requested.resolve({ response, responseClosed: once(response, 'close'), socketClosed: once(request.socket, 'close') });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new FileStorageClient(Buffer.alloc(32, 5).toString('base64url'), {
    hostname: '127.0.0.1', port: server.address().port,
  });
  t.after(async () => {
    client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const timers = trackRequestTimers(t);
  const chunks = [];
  const destination = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      done();
      this.emit('fixture-chunk');
    },
  });
  const result = client.download(randomUUID(), 'avatar', fingerprint, destination, signal);
  // Each test still awaits this promise after it has driven the fixture to completion.
  void result.catch(() => {});
  const { response, responseClosed, socketClosed } = await requested.promise;
  return {
    result, destination, chunks, timers, response, responseClosed, socketClosed,
    async flushHeaders(size = payload.length) {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size });
      response.flushHeaders();
      await timers.headersCleared;
      await setImmediate();
    },
    async write(chunk) {
      const consumed = once(destination, 'fixture-chunk');
      response.write(chunk);
      await consumed;
    },
  };
}

test('download times out before the first block when the body is delayed by 15.75 seconds', { timeout: 5000 }, async t => {
  const fixture = await download(t);
  await fixture.flushHeaders();
  assert.deepEqual([...fixture.timers.active.values()], [65_000, 15_000]);

  t.mock.timers.tick(14_999);
  assert.equal(fixture.destination.destroyed, false);
  t.mock.timers.tick(751);
  await assert.rejects(fixture.result, { code: 'storage_timeout' });
  await fixture.socketClosed;
  assert.equal(fixture.destination.destroyed, true);
  assert.equal(fixture.chunks.length, 0);
  assert.equal(fixture.timers.active.size, 0);
});

test('download times out between blocks even when the first block arrived in time', { timeout: 5000 }, async t => {
  const fixture = await download(t);
  await fixture.flushHeaders();

  t.mock.timers.tick(10_000);
  await fixture.write('A');
  t.mock.timers.tick(14_999);
  assert.equal(fixture.destination.destroyed, false);
  t.mock.timers.tick(751);
  await assert.rejects(fixture.result, { code: 'storage_timeout' });
  await fixture.socketClosed;
  assert.equal(Buffer.concat(fixture.chunks).toString(), 'A');
  assert.equal(fixture.destination.destroyed, true);
  assert.equal(fixture.timers.active.size, 0);
});

test('timely blocks keep the download open beyond the original inactivity deadline', { timeout: 5000 }, async t => {
  const fixture = await download(t);
  await fixture.flushHeaders();
  t.mock.timers.tick(14_000);
  await fixture.write('A');
  t.mock.timers.tick(14_000);
  await fixture.write('B');
  t.mock.timers.tick(14_000);
  fixture.response.end('C');

  await fixture.result;
  await fixture.responseClosed;
  assert.deepEqual(Buffer.concat(fixture.chunks), payload);
  assert.equal(fixture.destination.writableFinished, true);
  assert.equal(fixture.timers.active.size, 0);
});

test('download completion clears all timers before their deadlines', { timeout: 5000 }, async t => {
  const fixture = await download(t);
  await fixture.flushHeaders();
  fixture.response.end(payload);

  await fixture.result;
  await fixture.responseClosed;
  assert.deepEqual(Buffer.concat(fixture.chunks), payload);
  assert.equal(fixture.destination.writableFinished, true);
  assert.equal(fixture.timers.active.size, 0);
});

test('canceling a download closes the socket and clears the active inactivity timer', { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const fixture = await download(t, controller.signal);
  await fixture.flushHeaders();
  await fixture.write('A');
  assert.ok([...fixture.timers.active.values()].includes(15_000));

  controller.abort();
  await assert.rejects(fixture.result, { code: 'storage_canceled' });
  await fixture.socketClosed;
  assert.equal(fixture.destination.destroyed, true);
  assert.equal(fixture.timers.active.size, 0);
});

test('the response headers have their own timeout before the body timer starts', { timeout: 5000 }, async t => {
  const fixture = await download(t);
  assert.ok([...fixture.timers.active.values()].includes(5_000));
  assert.equal(fixture.timers.started.has(15_000), false);

  t.mock.timers.tick(4_999);
  assert.equal(fixture.response.destroyed, false);
  t.mock.timers.tick(1);
  await assert.rejects(fixture.result, { code: 'storage_timeout' });
  await fixture.socketClosed;
  assert.equal(fixture.timers.started.has(15_000), false);
  assert.equal(fixture.timers.active.size, 0);
});

test('invalid download headers are rejected before the inactivity timer starts', { timeout: 5000 }, async t => {
  const fixture = await download(t);
  await fixture.flushHeaders(payload.length + 1);
  await assert.rejects(fixture.result, { code: 'invalid_storage_response' });
  await fixture.socketClosed;
  assert.equal(fixture.timers.started.has(15_000), false);
  assert.equal(fixture.timers.active.size, 0);
});
