import busboy from 'busboy';
import { PassThrough, Transform } from 'node:stream';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checkAvatarType } from '../file-storage/avatar-type.js';
import { fileLimits, FileStorageError } from '../file-storage/file-storage.client.js';
import type { AvatarCrop, AvatarType, FileFingerprint, FileStorageClient, UploadAttempt } from '../file-storage/file-storage.client.js';
import { normalizePassword, validateLogin } from '../security/credentials.js';
import { setupOptions } from './initial-setup-options.js';

const bufferSize = 65_536;
export const maxSetupBody = 5_600_000;
const maxField = 4_096;
const maxCropField = 8;
const readTimeout = 60_000;
const idleTimeout = 5_000;
const maxPixels = 16_000_000;
const requiredFields = [
  'login', 'lastName', 'firstName', 'email', 'password', 'companyName', 'language', 'baseCurrency', 'timeZone',
] as const;
const optionalFields = ['middleName', 'position', 'phone', 'telegram', 'whatsapp', 'max'] as const;
const cropFields = ['avatarCropX', 'avatarCropY', 'avatarCropSize', 'avatarImageWidth', 'avatarImageHeight'] as const;
const cropNames = new Set<string>(cropFields);
const fields = new Set<string>([...requiredFields, ...optionalFields, ...cropFields]);

type RequiredField = typeof requiredFields[number];
type OptionalField = typeof optionalFields[number];
export type SetupFields = Record<RequiredField, string> & Record<OptionalField, string | null>;
type AvatarUpload = { attempt: UploadAttempt; source: FileFingerprint; mediaType: AvatarType; crop: AvatarCrop };
type MultipartStorage = Pick<FileStorageClient, 'reserve' | 'upload' | 'readRange' | 'cancel'>;
type ErrorCode = 'invalid_request' | 'duplicate_field' | 'payload_too_large' | 'unsupported_media_type' |
  'request_timeout' | 'validation_failed';

export class MultipartSetupError extends Error {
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
  throw new MultipartSetupError('validation_failed', field, code);
}

function validateFields(values: Map<string, string>): SetupFields {
  const result = {} as SetupFields;
  for (const field of requiredFields) {
    const raw = values.get(field);
    if (raw === undefined || raw.length === 0) invalidField(field, 'required');
    if (field === 'login') {
      const code = validateLogin(raw);
      if (code) invalidField(field, code);
      result.login = raw;
    } else if (field === 'password') {
      const password = normalizePassword(raw);
      if ('code' in password) invalidField(field, password.code);
      result.password = password.value;
    } else if (field === 'language' || field === 'baseCurrency' || field === 'timeZone') {
      const allowed: readonly string[] = field === 'language' ? setupOptions.languages :
        field === 'baseCurrency' ? setupOptions.currencies : setupOptions.timeZones;
      if (!allowed.includes(raw)) invalidField(field, 'unsupported_value');
      result[field] = raw;
    } else {
      result[field] = validateText(field, raw);
      if (!result[field]) invalidField(field, 'required');
    }
  }
  for (const field of optionalFields) {
    const raw = values.get(field);
    result[field] = raw === undefined ? null : validateText(field, raw) || null;
  }
  return result;
}

function validateText(field: string, raw: string): string {
  if (/[\p{Cc}\p{Cs}]/u.test(raw)) invalidField(field, 'invalid_character');
  if (field === 'email') {
    const value = raw.trim();
    if (value && !/^[^\s@]+@[^\s@]+$/u.test(value)) invalidField(field, 'invalid_format');
    return value;
  }
  const value = raw.normalize('NFC').trim();
  if (field === 'phone') {
    if (value && !/^\+[1-9][0-9]{1,14}$/.test(value)) invalidField(field, 'invalid_format');
  } else if (['lastName', 'firstName', 'middleName', 'position', 'companyName'].includes(field)) {
    if ([...value].length > (field === 'companyName' ? 200 : 100)) invalidField(field, 'invalid_length');
  }
  return value;
}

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

function parserError(error: unknown): MultipartSetupError | FileStorageError {
  if (error instanceof MultipartSetupError || error instanceof FileStorageError) return error;
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return new MultipartSetupError(code === 'multipart_size' ? 'payload_too_large' : 'invalid_request');
}

export type MultipartInput = { contentType: string; contentEncoding?: string; contentLength?: number; signal?: AbortSignal };

export async function readSetupMultipart(
  body: Readable, input: MultipartInput, storage: MultipartStorage,
): Promise<{ fields: SetupFields; avatar?: AvatarUpload }> {
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(input.contentType) ||
      (input.contentEncoding !== undefined && input.contentEncoding.toLowerCase() !== 'identity')) {
    throw new MultipartSetupError('unsupported_media_type');
  }
  const declared = input.contentLength;
  if (declared !== undefined) {
    if (!Number.isSafeInteger(declared) || declared < 0) throw new MultipartSetupError('invalid_request');
    if (declared > maxSetupBody) throw new MultipartSetupError('payload_too_large');
  }
  if (input.signal?.aborted || body.destroyed) throw new MultipartSetupError('invalid_request');

  let parser;
  try {
    parser = busboy({
      headers: { 'content-type': input.contentType }, strictSetupUtf8: true,
      highWaterMark: bufferSize, fileHwm: bufferSize,
      limits: { fileSize: fileLimits.avatar + 1, fieldSize: maxField + 1, parts: 22, files: 1, fields: 20 },
    });
  } catch {
    throw new MultipartSetupError('invalid_request');
  }

  const abort = new AbortController();
  const signal = abort.signal;
  let failure: unknown;
  function fail(error: unknown): void {
    if (signal.aborted) return;
    failure = error;
    abort.abort();
  }
  const disconnect = () => fail(new MultipartSetupError('invalid_request'));
  input.signal?.addEventListener('abort', disconnect, { once: true });
  const timeExceeded = () => fail(new MultipartSetupError('request_timeout'));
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
      if (received > maxSetupBody) {
        callback(new MultipartSetupError('payload_too_large'));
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
  parser.on('fieldsLimit', () => fail(new MultipartSetupError('payload_too_large')));
  parser.on('filesLimit', () => fail(new MultipartSetupError('payload_too_large')));
  parser.on('partsLimit', () => fail(new MultipartSetupError('payload_too_large')));
  parser.on('field', (name, value, info) => {
    if (signal.aborted) return;
    if (!fields.has(name)) return fail(new MultipartSetupError('invalid_request'));
    if (values.has(name)) return fail(new MultipartSetupError('duplicate_field'));
    if (info.valueTruncated || Buffer.byteLength(value) > (cropNames.has(name) ? maxCropField : maxField)) {
      return fail(new MultipartSetupError('payload_too_large'));
    }
    values.set(name, value);
  });
  parser.on('file', (name, stream) => {
    stream.once('error', error => fail(parserError(error)));
    if (signal.aborted || name !== 'avatar' || upload) {
      stream.resume();
      if (!signal.aborted) fail(new MultipartSetupError(upload ? 'duplicate_field' : 'invalid_request'));
      return;
    }
    stream.once('limit', () => fail(new MultipartSetupError('payload_too_large')));
    upload = (async () => {
      attempt = await storage.reserve(signal);
      signal.throwIfAborted();
      const source = await storage.upload(attempt, 'avatar', stream, signal);
      if (stream.truncated || source.sizeBytes > fileLimits.avatar) throw new MultipartSetupError('payload_too_large');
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
    if (declared !== undefined && declared !== received) throw new MultipartSetupError('invalid_request');
    const validated = validateFields(values);
    const source = await upload;
    signal.throwIfAborted();
    if (attempt && source) {
      const crop = validateCrop(values);
      const mediaType = await checkAvatarType(storage, attempt, source, signal);
      return { fields: validated, avatar: { attempt, source, mediaType, crop } };
    }
    if (cropFields.some(field => values.has(field))) throw new MultipartSetupError('invalid_request');
    return { fields: validated };
  } catch (error) {
    fail(parserError(error));
    await upload;
    if (attempt) {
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
