import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';

export const bufferSize = 64 * 1024;
export const avatarPixels = 16_000_000;
export const avatarOutputBytes = 1_048_576;
export const uploadLimits = { avatar: 5_000_000, attachment: 100_000_000 };
export const transferTimeouts = { avatar: 65_000, attachment: 300_000 };
export const controlTimeout = 5_000;
export const volumePath = '/var/lib/crm-files';
export const secretPath = '/run/secrets/crm-file-storage-token';
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export type FileKind = keyof typeof uploadLimits;
export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';
export type Fingerprint = { sizeBytes: number; sha256: string };
export type Crop = { x: number; y: number; size: number; imageWidth: number; imageHeight: number };
export type AvatarRequest = { mediaType: ImageType; sourceSha256: string; crop: Crop };

export class StorageError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function invalidRequest(): StorageError {
  return new StorageError(400, 'invalid_request');
}

export function unavailable(): StorageError {
  return new StorageError(503, 'storage_unavailable');
}

export function busy(): StorageError {
  return new StorageError(503, 'storage_busy');
}

export function filesystemCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

export function header(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

export function decodeToken(value: string): Buffer | undefined {
  if (!tokenPattern.test(value)) return undefined;
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length === 32 && decoded.toString('base64url') === value) return decoded;
  return undefined;
}

export function authorize(request: IncomingMessage, expected: Buffer): void {
  const value = header(request, 'authorization');
  const actual = value?.startsWith('Bearer ') ? decodeToken(value.slice(7)) : undefined;
  if (!actual || !timingSafeEqual(actual, expected)) throw new StorageError(401, 'unauthorized');
}

export function assertIdentityEncoding(request: IncomingMessage): void {
  if (request.headersDistinct['content-encoding'] &&
      header(request, 'content-encoding')?.toLowerCase() !== 'identity') {
    throw new StorageError(415, 'unsupported_media_type');
  }
}

export function checkLength(request: IncomingMessage, max: number): void {
  const length = header(request, 'content-length');
  if (length !== undefined && Number(length) > max) {
    throw new StorageError(413, 'payload_too_large');
  }
}

export function noBody(request: IncomingMessage): void {
  if (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0) {
    throw invalidRequest();
  }
}

// Aborting a file operation must leave the HTTP response writable.
export function inputStream(request: IncomingMessage): { stream: PassThrough; close: () => void } {
  const stream = new PassThrough({ highWaterMark: bufferSize });
  const failed = () => stream.destroy(unavailable());
  request.once('error', failed);
  request.pipe(stream);
  return {
    stream,
    close: () => {
      request.unpipe(stream);
      request.removeListener('error', failed);
      stream.destroy();
    },
  };
}

export async function readJson(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(header(request, 'content-type') ?? '')) {
    throw new StorageError(415, 'unsupported_media_type');
  }
  const max = 2048;
  checkLength(request, max);
  signal.throwIfAborted();
  const input = inputStream(request);
  const abort = () => input.stream.destroy(unavailable());
  signal.addEventListener('abort', abort, { once: true });
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of input.stream) {
      length += chunk.length;
      if (length > max) throw new StorageError(413, 'payload_too_large');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)));
    } catch {
      throw invalidRequest();
    }
  } finally {
    signal.removeEventListener('abort', abort);
    input.close();
  }
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw invalidRequest();
  }
  return value as Record<string, unknown>;
}

export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidRequest();
  }
  return value;
}

export function decimal(value: string | null, min: number, max: number): number {
  if (value === null || !/^(0|[1-9][0-9]{0,8})$/.test(value)) throw invalidRequest();
  return integer(Number(value), min, max);
}

export function digest(value: unknown): string {
  if (typeof value !== 'string' || !digestPattern.test(value)) throw invalidRequest();
  return value;
}

export function fileKind(value: string | undefined): FileKind {
  if (value !== 'avatar' && value !== 'attachment') throw invalidRequest();
  return value;
}

export function fingerprint(value: unknown): Fingerprint {
  const data = record(value, ['sizeBytes', 'sha256']);
  return { sizeBytes: integer(data.sizeBytes, 0, uploadLimits.attachment), sha256: digest(data.sha256) };
}

export function avatarRequest(value: unknown): AvatarRequest {
  const data = record(value, ['mediaType', 'sourceSha256', 'crop']);
  const mediaType = data.mediaType;
  if (mediaType !== 'image/jpeg' && mediaType !== 'image/png' && mediaType !== 'image/webp') {
    throw new StorageError(422, 'invalid_avatar');
  }
  const c = record(data.crop, ['x', 'y', 'size', 'imageWidth', 'imageHeight']);
  const crop = {
    x: integer(c.x, 0, avatarPixels),
    y: integer(c.y, 0, avatarPixels),
    size: integer(c.size, 1, avatarPixels),
    imageWidth: integer(c.imageWidth, 1, avatarPixels),
    imageHeight: integer(c.imageHeight, 1, avatarPixels),
  };
  if (crop.imageWidth * crop.imageHeight > avatarPixels ||
      crop.x + crop.size > crop.imageWidth || crop.y + crop.size > crop.imageHeight) {
    throw new StorageError(422, 'invalid_avatar_crop');
  }
  return { mediaType, sourceSha256: digest(data.sourceSha256), crop };
}
