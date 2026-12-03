import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import type { IncomingMessage, RequestOptions as HttpRequestOptions } from 'node:http';
import { Transform } from 'node:stream';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const prefix = '/internal/v1';
const secretFile = '/run/secrets/crm-file-storage-token';
const bufferSize = 65_536;
const controlTimeout = 5_000;
const connectTimeout = 2_000;
const idleTimeout = 15_000;
const jsonLimit = 2_048;
const avatarOutputLimit = 1_048_576;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;

export const fileLimits = { avatar: 5_000_000, attachment: 100_000_000 } as const;
const transferTime = { avatar: 65_000, attachment: 300_000 } as const;
type FileKind = keyof typeof fileLimits;
export type UploadAttempt = Readonly<{ id: string; epoch: string }>;
export type FileFingerprint = Readonly<{ sizeBytes: number; sha256: string }>;
export type AvatarType = 'image/jpeg' | 'image/png' | 'image/webp';
export type AvatarCrop = Readonly<{ x: number; y: number; size: number; imageWidth: number; imageHeight: number }>;

const serviceErrors = new Set([
  'invalid_request', 'unauthorized', 'route_not_found', 'object_not_found', 'file_conflict',
  'object_busy', 'upload_busy', 'source_not_available', 'source_mismatch', 'published_object_mismatch',
  'object_already_published', 'object_digest_mismatch', 'upload_expired', 'payload_too_large',
  'unsupported_media_type', 'range_not_satisfiable', 'expectation_failed', 'invalid_avatar',
  'invalid_avatar_crop', 'storage_unavailable', 'storage_busy',
]);

export class FileStorageError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
  }
}

function invalidResponse(): FileStorageError {
  return new FileStorageError('invalid_storage_response');
}

function header(message: IncomingMessage, name: string): string | undefined {
  const values = message.headersDistinct[name];
  if (values && values.length !== 1) throw invalidResponse();
  return values?.[0];
}

function exactLength(message: IncomingMessage, length: number): void {
  if (header(message, 'content-length') !== String(length) ||
      header(message, 'content-type') !== 'application/octet-stream') throw invalidResponse();
}

async function readBounded(message: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    size += chunk.length;
    if (size > limit) throw invalidResponse();
    chunks.push(chunk);
  }
  if (!message.complete) throw invalidResponse();
  return Buffer.concat(chunks, size);
}

async function readJson(message: IncomingMessage): Promise<unknown> {
  if (header(message, 'content-type') !== 'application/json') throw invalidResponse();
  const bytes = await readBounded(message, jsonLimit);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalidResponse();
  }
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidResponse();
  return input as Record<string, unknown>;
}

function readFingerprint(input: unknown, limit: number): FileFingerprint {
  const { sizeBytes, sha256 } = record(input);
  if (typeof sha256 !== 'string' || !digest.test(sha256) ||
      typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > limit) {
    throw invalidResponse();
  }
  return { sizeBytes, sha256 };
}

function checkFingerprint(expected: FileFingerprint, actual: FileFingerprint): void {
  if (expected.sizeBytes !== actual.sizeBytes || expected.sha256 !== actual.sha256) {
    throw new FileStorageError('file_integrity_mismatch');
  }
}

function assertUuid(value: string): void {
  if (!uuid.test(value)) throw new FileStorageError('invalid_storage_request');
}

function uploadPath(attempt: UploadAttempt): string {
  assertUuid(attempt.id);
  assertUuid(attempt.epoch);
  return '/uploads/' + attempt.id;
}

function meter(limit: number, progress: () => void, overflow: string) {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const stream = new Transform({
    highWaterMark: bufferSize,
    transform(chunk: Buffer, _encoding, callback) {
      sizeBytes += chunk.length;
      if (sizeBytes > limit) {
        callback(new FileStorageError(overflow));
        return;
      }
      hash.update(chunk);
      progress();
      callback(null, chunk);
    },
  });
  return { stream, result: () => ({ sizeBytes, sha256: hash.digest('hex') }) };
}

type RequestOptions = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  status: number;
  headers?: Record<string, string>;
  json?: object;
  signal?: AbortSignal;
  duration?: number;
  headerWait?: number;
  upload?: (destination: Writable, signal: AbortSignal, progress: () => void) => Promise<void>;
};

export class FileStorageClient {
  readonly #token: string;
  private readonly agent = new Agent({ keepAlive: true, timeout: 5_000 });

  constructor(token: string, private readonly endpoint = { hostname: 'file-storage', port: 3400 }) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token) || Buffer.from(token, 'base64url').toString('base64url') !== token) {
      throw new FileStorageError('invalid_storage_secret');
    }
    this.#token = token;
  }

  static async fromSecretFile(): Promise<FileStorageClient> {
    const token = await readFile(secretFile, 'utf8').catch(() => { throw new FileStorageError('invalid_storage_secret'); });
    return new FileStorageClient(token);
  }

  close(): void {
    this.agent.destroy();
  }

  async ready(signal?: AbortSignal): Promise<void> {
    await this.exchange({ method: 'GET', path: '/health/ready', status: 204, signal }, this.empty);
  }

  async reserve(signal?: AbortSignal): Promise<UploadAttempt> {
    return this.exchange({ method: 'POST', path: '/uploads', status: 201, signal }, async message => {
      const { id, epoch } = record(await readJson(message));
      if (typeof id !== 'string' || !uuid.test(id) || typeof epoch !== 'string' || !uuid.test(epoch)) {
        throw invalidResponse();
      }
      return { id, epoch };
    });
  }

  async upload(attempt: UploadAttempt, kind: FileKind, source: Readable, signal?: AbortSignal): Promise<FileFingerprint> {
    const path = uploadPath(attempt) + '/source';
    let measured: FileFingerprint | undefined;
    const remote = await this.exchange({
      method: 'PUT', path, status: 201, duration: transferTime[kind], signal,
      headers: {
        'X-CRM-Storage-Epoch': attempt.epoch, 'X-CRM-File-Kind': kind, 'Content-Type': 'application/octet-stream',
      },
      upload: async (destination, transferSignal, progress) => {
        const measuredStream = meter(fileLimits[kind], progress, 'payload_too_large');
        await pipeline(source, measuredStream.stream, destination, { signal: transferSignal });
        measured = measuredStream.result();
      },
    }, async message => readFingerprint(await readJson(message), fileLimits[kind]));
    if (!measured) throw invalidResponse();
    checkFingerprint(measured, remote);
    return measured;
  }

  async readRange(attempt: UploadAttempt, expected: FileFingerprint, offset: number, length: number,
                  signal?: AbortSignal): Promise<Buffer> {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1 ||
        length > bufferSize || offset + length > expected.sizeBytes) {
      throw new FileStorageError('invalid_storage_request');
    }
    const path = uploadPath(attempt) + '/source?offset=' + offset + '&length=' + length;
    return this.exchange({
      method: 'GET', path, status: 200, headers: { 'X-CRM-Storage-Epoch': attempt.epoch }, signal,
    }, async message => {
      exactLength(message, length);
      if (header(message, 'x-crm-file-size') !== String(expected.sizeBytes) ||
          header(message, 'x-crm-file-sha256') !== expected.sha256) throw invalidResponse();
      const bytes = await readBounded(message, length);
      if (bytes.length !== length) throw invalidResponse();
      return bytes;
    });
  }

  async prepareAvatar(attempt: UploadAttempt, mediaType: AvatarType, sourceSha256: string, crop: AvatarCrop,
                      signal?: AbortSignal): Promise<FileFingerprint> {
    // The response includes the separate 10-second native processing budget.
    return this.exchange({
      method: 'POST', path: uploadPath(attempt) + '/prepare-avatar', status: 200,
      headers: { 'X-CRM-Storage-Epoch': attempt.epoch }, json: { mediaType, sourceSha256, crop },
      duration: controlTimeout + 10_000, headerWait: controlTimeout + 10_000, signal,
    }, async message => {
      const result = readFingerprint(await readJson(message), avatarOutputLimit);
      if (!result.sizeBytes) throw invalidResponse();
      return result;
    });
  }

  async publish(attempt: UploadAttempt, fingerprint: FileFingerprint, signal?: AbortSignal): Promise<void> {
    await this.exchange({
      method: 'POST', path: uploadPath(attempt) + '/publish', status: 204, signal,
      headers: { 'X-CRM-Storage-Epoch': attempt.epoch },
      json: { sizeBytes: fingerprint.sizeBytes, sha256: fingerprint.sha256 },
    }, this.empty);
  }

  async cancel(attempt: UploadAttempt, signal?: AbortSignal): Promise<'canceled' | 'published' | 'expired'> {
    try {
      await this.exchange({
        method: 'DELETE', path: uploadPath(attempt), status: 204, signal,
        headers: { 'X-CRM-Storage-Epoch': attempt.epoch },
      }, this.empty);
      return 'canceled';
    } catch (error) {
      if (error instanceof FileStorageError && error.status === 409 && error.code === 'object_already_published') return 'published';
      if (error instanceof FileStorageError && error.status === 410 && error.code === 'upload_expired') return 'expired';
      throw error;
    }
  }

  async download(id: string, kind: FileKind, expected: FileFingerprint, destination: Writable, signal?: AbortSignal): Promise<void> {
    assertUuid(id);
    await this.exchange({
      method: 'GET', path: '/objects/' + id, status: 200, duration: transferTime[kind], signal,
    }, async (message, transferSignal, progress) => {
      exactLength(message, expected.sizeBytes);
      progress();
      const measuredStream = meter(expected.sizeBytes, progress, 'file_integrity_mismatch');
      await pipeline(message, measuredStream.stream, destination, { signal: transferSignal });
      checkFingerprint(expected, measuredStream.result());
    });
  }

  async downloadAvatar(id: string, sizeBytes: number, destination: Writable, signal?: AbortSignal): Promise<void> {
    assertUuid(id);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > avatarOutputLimit) {
      throw new FileStorageError('invalid_storage_request');
    }
    await this.exchange({
      method: 'GET', path: '/objects/' + id, status: 200, duration: transferTime.avatar, signal,
    }, async (message, transferSignal, progress) => {
      exactLength(message, sizeBytes);
      progress();
      let received = 0;
      const measure = new Transform({
        highWaterMark: bufferSize,
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          if (received > sizeBytes) return callback(new FileStorageError('file_integrity_mismatch'));
          progress();
          callback(null, chunk);
        },
      });
      await pipeline(message, measure, destination, { signal: transferSignal });
      if (!message.complete || received !== sizeBytes) throw new FileStorageError('file_integrity_mismatch');
    });
  }

  async remove(id: string, sha256: string, signal?: AbortSignal): Promise<void> {
    assertUuid(id);
    if (!digest.test(sha256)) throw new FileStorageError('invalid_storage_request');
    await this.exchange({
      method: 'DELETE', path: '/objects/' + id, status: 204, signal,
      headers: { 'X-CRM-File-SHA256': sha256 },
    }, this.empty);
  }

  private async empty(message: IncomingMessage): Promise<void> {
    await readBounded(message, 0);
  }

  private async exchange<T>(
    options: RequestOptions, consume: (message: IncomingMessage, signal: AbortSignal, progress: () => void) => Promise<T>,
  ): Promise<T> {
    if (options.signal?.aborted) throw new FileStorageError('storage_canceled');
    const deadline = new AbortController();
    const signal = AbortSignal.any(options.signal ? [deadline.signal, options.signal] : [deadline.signal]);
    const expire = () => deadline.abort();
    const overall = setTimeout(expire, options.duration ?? controlTimeout).unref();
    const connection = setTimeout(expire, connectTimeout).unref();
    let headers: NodeJS.Timeout | undefined;
    let idle: NodeJS.Timeout | undefined;
    const progress = () => {
      if (idle) idle.refresh();
      else idle = setTimeout(expire, idleTimeout).unref();
    };
    const payload = options.json === undefined ? undefined : JSON.stringify(options.json);
    let resolveResponse!: (message: IncomingMessage) => void;
    let rejectResponse!: (error: Error) => void;
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    const httpOptions = {
      ...this.endpoint, agent: this.agent, method: options.method, path: prefix + options.path,
      maxHeaderSize: 8192, highWaterMark: bufferSize, signal,
      headers: {
        Authorization: 'Bearer ' + this.#token, ...options.headers,
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
    } satisfies HttpRequestOptions & { highWaterMark: number };
    const req = request(httpOptions, message => {
      clearTimeout(headers);
      resolveResponse(message);
    });
    req.once('socket', socket => {
      if (socket.connecting) socket.once('connect', () => clearTimeout(connection));
      else clearTimeout(connection);
    });
    req.once('finish', () => { headers = setTimeout(expire, options.headerWait ?? controlTimeout).unref(); });
    req.on('error', rejectResponse);

    let uploadError: unknown;
    const upload = options.upload?.(req, signal, progress).catch(error => {
      uploadError = error;
      req.destroy();
    });
    if (upload) progress();
    else req.end(payload);
    try {
      const message = await response;
      const encoding = header(message, 'content-encoding');
      if (encoding !== undefined && encoding !== 'identity') throw invalidResponse();
      if (message.statusCode !== options.status) {
        const body = await readJson(message).catch(() => undefined);
        const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
        throw new FileStorageError(typeof code === 'string' && serviceErrors.has(code) ? code : 'unexpected_storage_status', message.statusCode);
      }
      const result = await consume(message, signal, progress);
      await upload;
      if (uploadError) throw uploadError;
      return result;
    } catch (error) {
      req.destroy();
      await upload;
      if (options.signal?.aborted) throw new FileStorageError('storage_canceled');
      if (deadline.signal.aborted) throw new FileStorageError('storage_timeout');
      if (error instanceof FileStorageError) throw error;
      if (uploadError instanceof FileStorageError) throw uploadError;
      throw new FileStorageError('storage_unavailable');
    } finally {
      clearTimeout(overall);
      clearTimeout(connection);
      clearTimeout(headers);
      clearTimeout(idle);
    }
  }
}
