import type { IncomingMessage } from 'node:http';

export const RAW_JSON_BODY_TIMEOUT_MS = 5000;
type RawJsonError = 'invalid_request' | 'invalid_json' | 'duplicate_field' | 'request_timeout' | 'payload_too_large';

export class RawJsonFailure extends Error {
  constructor(readonly code: RawJsonError) {
    super(code);
  }
}

function readBody(request: IncomingMessage, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (request.destroyed || request.readableEnded) {
    return Promise.reject(new RawJsonFailure('invalid_request'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => fail('request_timeout'), RAW_JSON_BODY_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      request.off('data', data);
      request.off('end', end);
      request.off('close', interrupted);
      request.off('error', interrupted);
      signal?.removeEventListener('abort', canceled);
    }
    function fail(code: 'request_timeout' | 'payload_too_large' | 'invalid_request') {
      cleanup();
      request.pause();
      reject(new RawJsonFailure(code));
    }
    function interrupted() { fail('invalid_request'); }
    function canceled() {
      cleanup();
      request.pause();
      reject(signal?.reason);
    }
    function data(chunk: Buffer) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        fail('payload_too_large');
        return;
      }
      chunks.push(chunk);
    }
    function end() {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    }
    signal?.addEventListener('abort', canceled, { once: true });
    request.on('data', data);
    request.once('end', end);
    request.once('close', interrupted);
    request.once('error', interrupted);
  });
}

export async function readRawJson(
  request: IncomingMessage, maxBytes: number, signal?: AbortSignal, rejectNestedDuplicates = false,
): Promise<Record<string, unknown>> {
  const body = await readBody(request, maxBytes, signal);
  if (body.length === 0) throw new RawJsonFailure('invalid_request');
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    value = JSON.parse(text);
  } catch {
    throw new RawJsonFailure('invalid_json');
  } finally {
    body.fill(0);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RawJsonFailure('invalid_request');
  }
  // JSON.parse validates the grammar, so a string before a colon is always a key.
  const keys: Array<Set<string> | undefined> = [];
  let previous = '';
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]/g)) {
    if (token === '{') {
      keys.push(rejectNestedDuplicates || keys.length === 0 ? new Set() : undefined);
    } else if (token === '[') {
      keys.push(undefined);
    } else if (token === '}' || token === ']') {
      keys.pop();
    } else if (token === ':') {
      const object = keys.at(-1);
      if (object) {
        const key = JSON.parse(previous) as string;
        if (object.has(key)) throw new RawJsonFailure('duplicate_field');
        object.add(key);
      }
    }
    previous = token;
  }
  return value as Record<string, unknown>;
}
