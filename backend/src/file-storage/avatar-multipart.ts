import busboy from 'busboy';
import { PassThrough, Transform } from 'node:stream';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checkAvatarType } from './avatar-type.js';
import { fileLimits, FileStorageError } from './file-storage.client.js';
import type { AvatarCrop, AvatarType, FileFingerprint, FileStorageClient, UploadAttempt } from './file-storage.client.js';

const bufferSize = 65_536;
export const maxAvatarBody = 5_600_000;
export const maxAvatarTextField = 4_096;
const maxCropField = 8;
const readTimeout = 60_000;
const idleTimeout = 5_000;
const maxPixels = 16_000_000;
const cropFields = ['avatarCropX', 'avatarCropY', 'avatarCropSize', 'avatarImageWidth', 'avatarImageHeight'] as const;
const cropNames = new Set<string>(cropFields);
export type AvatarUpload = { attempt: UploadAttempt; source: FileFingerprint; mediaType: AvatarType; crop: AvatarCrop };
export type MultipartStorage = Pick<FileStorageClient, 'reserve' | 'upload' | 'readRange' | 'cancel'>;
type ErrorCode = 'invalid_request' | 'duplicate_field' | 'payload_too_large' | 'unsupported_media_type' |
  'request_timeout' | 'validation_failed';

export class MultipartAvatarError extends Error {
  constructor(readonly code: ErrorCode, readonly field?: string, readonly fieldCode?: string) {
    super(code);
  }
}

// The caller can keep the operation open and retry cancellation with a fresh deadline.
export class SetupUploadCleanupError extends Error {
  constructor(readonly attempt: UploadAttempt) {
    super('setup_upload_cleanup_unconfirmed');
  }
}

function invalidField(field: string, code: string): never {
  throw new MultipartAvatarError('validation_failed', field, code);
}

type MultipartProfile<T> = {
  names: ReadonlySet<string>;
  avatarRequired?: true;
  partLimit: number;
  fileLimit: number;
  fieldLimit: number;
  validateFields: (values: Map<string, string>) => T;
  // When supplied the caller owns cleanup as soon as the reservation is known.
  onUpload?: (attempt: UploadAttempt) => void;
};

function validateCrop(values: Map<string, string>): AvatarCrop {
  const [x, y, size, imageWidth, imageHeight] = cropFields.map(field => {
    const value = values.get(field);
    if (value === undefined) invalidField(field, 'required');
    if (!/^(0|[1-9][0-9]{0,7})$/.test(value)) invalidField(field, 'invalid_format');
    return Number(value);
  });
  if (size < 1 || imageWidth < 1 || imageHeight < 1 || imageWidth * imageHeight > maxPixels ||
      x + size > imageWidth || y + size > imageHeight) {
    invalidField('avatarCropSize', 'invalid_format');
  }
  return { x, y, size, imageWidth, imageHeight };
}

function parserError(error: unknown): MultipartAvatarError | FileStorageError {
  if (error instanceof MultipartAvatarError || error instanceof FileStorageError) return error;
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return new MultipartAvatarError(code === 'multipart_size' ? 'payload_too_large' : 'invalid_request');
}

export type MultipartInput = { contentType: string; contentEncoding?: string; contentLength?: number; signal?: AbortSignal };

export async function readAvatarMultipart<T>(
  body: Readable, input: MultipartInput, storage: MultipartStorage, profile: MultipartProfile<T>,
): Promise<{ fields: T; avatar?: AvatarUpload }> {
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(input.contentType) ||
      (input.contentEncoding !== undefined && input.contentEncoding.toLowerCase() !== 'identity')) {
    throw new MultipartAvatarError('unsupported_media_type');
  }
  const declared = input.contentLength;
  if (declared !== undefined) {
    if (!Number.isSafeInteger(declared) || declared < 0) throw new MultipartAvatarError('invalid_request');
    if (declared > maxAvatarBody) throw new MultipartAvatarError('payload_too_large');
  }
  if (input.signal?.aborted || body.destroyed) throw new MultipartAvatarError('invalid_request');

  let parser;
  try {
    parser = busboy({
      headers: { 'content-type': input.contentType }, strictSetupUtf8: true,
      highWaterMark: bufferSize, fileHwm: bufferSize,
      limits: { fileSize: fileLimits.avatar + 1, fieldSize: maxAvatarTextField + 1, parts: profile.partLimit, files: profile.fileLimit, fields: profile.fieldLimit },
    });
  } catch {
    throw new MultipartAvatarError('invalid_request');
  }

  const abort = new AbortController();
  const signal = abort.signal;
  let failure: unknown;
  function fail(error: unknown): void {
    if (signal.aborted) return;
    failure = error;
    abort.abort();
  }
  const disconnect = () => fail(new MultipartAvatarError('invalid_request'));
  input.signal?.addEventListener('abort', disconnect, { once: true });
  const timeExceeded = () => fail(new MultipartAvatarError('request_timeout'));
  const total = setTimeout(timeExceeded, readTimeout).unref();
  const idle = setTimeout(timeExceeded, idleTimeout).unref();
  const values = new Map<string, string>();
  let attempt: UploadAttempt | undefined;
  let upload: Promise<FileFingerprint | undefined> | undefined;
  let received = 0;
  const raw = new PassThrough({ highWaterMark: bufferSize });
  const contentMeter = new Transform({
    highWaterMark: bufferSize,
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > maxAvatarBody) {
        callback(new MultipartAvatarError('payload_too_large'));
        return;
      }
      idle.refresh();
      callback(null, chunk);
    },
  });
  function bodyClosed(): void {
    if (!body.readableEnded) disconnect();
  }

  parser.on('error', error => fail(parserError(error)));
  parser.on('fieldsLimit', () => fail(new MultipartAvatarError('payload_too_large')));
  parser.on('filesLimit', () => fail(new MultipartAvatarError('payload_too_large')));
  parser.on('partsLimit', () => fail(new MultipartAvatarError('payload_too_large')));
  parser.on('field', (name, value, info) => {
    if (signal.aborted) return;
    if (name === 'avatar' && profile.onUpload) {
      return fail(new MultipartAvatarError('validation_failed', 'avatar', 'invalid_type'));
    }
    if (!profile.names.has(name) && !cropNames.has(name)) return fail(new MultipartAvatarError('invalid_request'));
    if (values.has(name)) return fail(new MultipartAvatarError('duplicate_field'));
    if (info.valueTruncated || Buffer.byteLength(value) > (cropNames.has(name) ? maxCropField : maxAvatarTextField)) {
      return fail(new MultipartAvatarError('payload_too_large'));
    }
    values.set(name, value);
  });
  parser.on('file', (name, stream) => {
    stream.once('error', error => fail(parserError(error)));
    if (signal.aborted || name !== 'avatar' || upload) {
      stream.resume();
      if (!signal.aborted) {
        fail(new MultipartAvatarError(upload && (!profile.onUpload || name === 'avatar') ? 'duplicate_field' : 'invalid_request'));
      }
      return;
    }
    stream.once('limit', () => fail(new MultipartAvatarError('payload_too_large')));
    upload = (async () => {
      attempt = await storage.reserve(signal);
      profile.onUpload?.(attempt);
      signal.throwIfAborted();
      const source = await storage.upload(attempt, 'avatar', stream, signal);
      if (stream.truncated || source.sizeBytes > fileLimits.avatar) throw new MultipartAvatarError('payload_too_large');
      if (!source.sizeBytes) invalidField('avatar', 'invalid_length');
      return source;
    })().catch(error => {
      fail(error);
      return undefined;
    });
  });

  body.once('error', disconnect);
  body.once('close', bodyClosed);
  try {
    const parsing = pipeline(raw, contentMeter, parser, { signal });
    body.pipe(raw);
    await parsing;
    clearTimeout(total);
    clearTimeout(idle);
    if (declared !== undefined && declared !== received) throw new MultipartAvatarError('invalid_request');
    const validated = profile.validateFields(values);
    const source = await upload;
    signal.throwIfAborted();
    if (attempt && source) {
      const crop = validateCrop(values);
      const mediaType = await checkAvatarType(storage, attempt, source, signal);
      return { fields: validated, avatar: { attempt, source, mediaType, crop } };
    }
    if (profile.avatarRequired) invalidField('avatar', 'required');
    if (cropFields.some(field => values.has(field))) throw new MultipartAvatarError('invalid_request');
    return { fields: validated };
  } catch (error) {
    fail(parserError(error));
    await upload;
    if (attempt && !profile.onUpload) {
      let canceled: Awaited<ReturnType<MultipartStorage['cancel']>>;
      try {
        canceled = await storage.cancel(attempt);
      } catch {
        throw new SetupUploadCleanupError(attempt);
      }
      if (canceled === 'published') throw new SetupUploadCleanupError(attempt);
    }
    throw failure;
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
    body.unpipe(raw);
    body.removeListener('error', disconnect);
    body.removeListener('close', bodyClosed);
    input.signal?.removeEventListener('abort', disconnect);
  }
}
