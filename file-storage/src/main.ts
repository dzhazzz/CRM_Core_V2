import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { initializeDisk } from './disk.js';
import { FileStorage } from './storage.js';
import {
  assertIdentityEncoding, authorize, avatarRequest, bufferSize, checkLength, controlTimeout, decimal,
  decodeToken, digest, fileKind, fingerprint, header, invalidRequest, noBody, readJson, secretPath,
  StorageError, unavailable, uploadLimits, uuidPattern,
} from './protocol.js';

const prefix = '/internal/v1';
const uploadRoute = /^\/uploads\/([^/]+)(?:\/(source|prepare-avatar|publish))?$/;
const objectRoute = /^\/objects\/([^/]+)$/;

function json(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function empty(response: ServerResponse): void {
  response.writeHead(204, { 'Cache-Control': 'no-store' });
  response.end();
}

function failure(request: IncomingMessage, response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  // Send the error without waiting for the rest of an invalid or stalled upload.
  if (!request.readableEnded) response.setHeader('Connection', 'close');
  const problem = error instanceof StorageError ? error : unavailable();
  if (problem.status === 503) process.stderr.write(`${problem.code}\n`);
  json(response, problem.status, { error: { code: problem.code } });
}

function splitTarget(request: IncomingMessage): [path: string, query?: string] {
  const target = request.url;
  if (!target?.startsWith(prefix + '/')) throw new StorageError(404, 'route_not_found');
  if (target.length > 512 || /[%\\#]/.test(target)) throw invalidRequest();
  const [path, query, extra] = target.slice(prefix.length).split('?');
  if (extra !== undefined) throw invalidRequest();
  return [path, query];
}

function checkQuery(query: string | undefined): { offset: number; length: number } {
  const match = /^offset=([0-9]+)&length=([0-9]+)$/.exec(query ?? '');
  if (!match) throw invalidRequest();
  return { offset: decimal(match[1], 0, uploadLimits.attachment), length: decimal(match[2], 1, bufferSize) };
}

function assertNoQuery(query: string | undefined): void {
  if (query !== undefined) throw invalidRequest();
}

async function handle(
  storage: FileStorage, request: IncomingMessage, response: ServerResponse,
  secret: Buffer, disconnected: AbortSignal,
): Promise<void> {
  authorize(request, secret);
  if (request.headersDistinct.expect) throw new StorageError(417, 'expectation_failed');
  assertIdentityEncoding(request);
  const [path, query] = splitTarget(request);
  const method = request.method;
  if (path === '/health/ready' && method === 'GET') {
    assertNoQuery(query);
    noBody(request);
    if (!storage.ready) throw unavailable();
    empty(response);
    return;
  }
  if (!storage.ready) throw unavailable();

  const upload = uploadRoute.exec(path);
  const object = objectRoute.exec(path);
  const isStreaming = (upload?.[2] === 'source' && method === 'PUT') ||
    (object && method === 'GET');
  const isAvatarPreparation = upload?.[2] === 'prepare-avatar' && method === 'POST';
  const timer = isStreaming || isAvatarPreparation ? undefined :
    setTimeout(() => failure(request, response, unavailable()), controlTimeout).unref();
  const control = AbortSignal.any([disconnected, AbortSignal.timeout(controlTimeout)]);
  try {
    if (path === '/uploads' && method === 'POST') {
      assertNoQuery(query);
      noBody(request);
      json(response, 201, storage.reserve());
      return;
    }
    if (upload) {
      const [, id, action] = upload;
      if (!uuidPattern.test(id)) throw invalidRequest();
      const epoch = header(request, 'x-crm-storage-epoch');
      if (action === 'source' && method === 'GET') {
        const { offset, length } = checkQuery(query);
        noBody(request);
        const { bytes, source } = await storage.probe(id, epoch, offset, length, control);
        if (response.writableEnded || response.destroyed) return;
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': bytes.length,
          'X-CRM-File-Size': source.sizeBytes,
          'X-CRM-File-SHA256': source.sha256,
          'Cache-Control': 'no-store',
        });
        response.end(bytes);
        return;
      }
      assertNoQuery(query);
      if (action === 'source' && method === 'PUT') {
        if (header(request, 'content-type')?.toLowerCase() !== 'application/octet-stream') {
          throw new StorageError(415, 'unsupported_media_type');
        }
        const kind = fileKind(header(request, 'x-crm-file-kind'));
        checkLength(request, uploadLimits[kind]);
        json(response, 201, await storage.receive(id, epoch, kind, request, disconnected));
        return;
      }
      if (action === 'prepare-avatar' && method === 'POST') {
        const input = avatarRequest(await readJson(request, control));
        json(response, 200, await storage.prepare(id, epoch, input, disconnected));
        return;
      }
      if (action === 'publish' && method === 'POST') {
        const expected = fingerprint(await readJson(request, control));
        await storage.publish(id, epoch, expected, control);
        if (!response.writableEnded && !response.destroyed) empty(response);
        return;
      }
      if (action === undefined && method === 'DELETE') {
        noBody(request);
        const moved = await storage.cancel(id, epoch);
        if (response.writableEnded || response.destroyed) return;
        if (moved) throw new StorageError(409, 'object_already_published');
        empty(response);
        return;
      }
    }
    if (object) {
      const [, id] = object;
      if (!uuidPattern.test(id)) throw invalidRequest();
      assertNoQuery(query);
      noBody(request);
      if (method === 'GET') {
        await storage.readObject(id, disconnected, async (file, size, signal) => {
          signal.throwIfAborted();
          response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': size,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
          });
          const idle = new AbortController();
          const timer = setTimeout(() => idle.abort(), 15_000).unref();
          const meter = new Transform({
            highWaterMark: bufferSize,
            transform(chunk: Buffer, _encoding, callback) {
              timer.refresh();
              callback(null, chunk);
            },
          });
          try {
            await pipeline(
              file.createReadStream({ highWaterMark: bufferSize }), meter, response,
              { signal: AbortSignal.any([signal, idle.signal]) },
            );
          } finally {
            clearTimeout(timer);
          }
        });
        return;
      }
      if (method === 'DELETE') {
        await storage.removeObject(id, digest(header(request, 'x-crm-file-sha256')), control);
        if (!response.writableEnded && !response.destroyed) empty(response);
        return;
      }
    }
    throw new StorageError(404, 'route_not_found');
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  process.umask(0o077);
  const secret = decodeToken(await readFile(secretPath, 'utf8'));
  if (!secret) throw unavailable();
  await initializeDisk();
  const storage = new FileStorage();
  await storage.startCleanup();
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    request.once('aborted', abort);
    request.once('error', abort);
    response.once('close', abort);
    void handle(storage, request, response, secret, disconnected.signal)
      .catch(error => failure(request, response, error))
      .finally(() => {
        request.removeListener('aborted', abort);
        request.removeListener('error', abort);
        response.removeListener('close', abort);
      });
  };
  const server = createServer({
    maxHeaderSize: 8192,
    headersTimeout: 5_000,
    requestTimeout: 305_000,
    keepAliveTimeout: 5_000,
    connectionsCheckingInterval: 500,
    highWaterMark: bufferSize,
  }, serve);
  server.on('checkContinue', serve);
  server.on('checkExpectation', serve);
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });
  const shutdown = () => {
    const stopped = storage.stop();
    server.close();
    server.closeAllConnections();
    void stopped;
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.on('error', () => {
    process.stderr.write('file_storage_http_failed\n');
    process.exitCode = 1;
    shutdown();
  });
  server.listen(3400, '0.0.0.0');
}

void main().catch(() => {
  process.stderr.write('file_storage_startup_failed\n');
  process.exitCode = 1;
});
