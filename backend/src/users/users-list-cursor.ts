import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { UsersFailure } from './users-http.js';
import { filterNames, maxCursorLength } from './users-list-query.js';
import type { UsersListQuery } from './users-list-query.js';

const processKey = randomBytes(32);
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type TagPurpose = 'query' | 'anchor' | 'cursor';
export type UsersCursorAnchor = { id: string; keyTag: string };

function invalid(): never {
  throw new UsersFailure('invalid_request');
}

function decodeBase64url(input: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return invalid();
  const bytes = Buffer.from(input, 'base64url');
  if (bytes.toString('base64url') !== input) return invalid();
  return bytes;
}

function equalTags(expected: string, actual: string): boolean {
  const expectedBytes = Buffer.from(expected, 'ascii');
  const actualBytes = Buffer.from(actual, 'ascii');
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

export class UsersListCursor {
  constructor(private readonly key: Buffer = processKey) {}

  private tag(purpose: TagPurpose, value: string): string {
    return createHmac('sha256', this.key).update('crm-users-' + purpose + ':v1\n' + value, 'utf8').digest('base64url');
  }

  private queryTag(query: UsersListQuery): string {
    return this.tag('query', JSON.stringify([
      query.sortBy, query.sortDir, query.pageSize, ...filterNames.map(name => query.filters[name] ?? null),
    ]));
  }

  private keyTag(query: UsersListQuery, id: string, key: string | null): string {
    return this.tag('anchor', JSON.stringify([id, query.sortBy, key]));
  }

  encode(query: UsersListQuery, id: string, key: string | null): string {
    const json = JSON.stringify([1, id, this.queryTag(query), this.keyTag(query, id, key)]);
    const payload = Buffer.from(json, 'utf8').toString('base64url');
    return payload + '.' + this.tag('cursor', payload);
  }

  decode(query: UsersListQuery): UsersCursorAnchor | undefined {
    const cursor = query.cursor;
    if (cursor === undefined) return undefined;
    if (cursor.length > maxCursorLength) return invalid();
    const segments = cursor.split('.');
    if (segments.length !== 2) return invalid();
    const [payload, signature] = segments;
    if (decodeBase64url(signature).length !== 32 || !equalTags(this.tag('cursor', payload), signature)) return invalid();
    const bytes = decodeBase64url(payload);
    let decoded: unknown;
    let json: string;
    try {
      json = textDecoder.decode(bytes);
      decoded = JSON.parse(json);
    } catch {
      return invalid();
    }
    if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== 1 || JSON.stringify(decoded) !== json) return invalid();
    const [, id, queryTag, keyTag] = decoded as unknown[];
    if (typeof id !== 'string' || !uuid.test(id) ||
        typeof queryTag !== 'string' || decodeBase64url(queryTag).length !== 32 || !equalTags(this.queryTag(query), queryTag) ||
        typeof keyTag !== 'string' || decodeBase64url(keyTag).length !== 32) return invalid();
    return { id, keyTag };
  }

  matches(query: UsersListQuery, anchor: UsersCursorAnchor, key: string | null): boolean {
    return equalTags(this.keyTag(query, anchor.id, key), anchor.keyTag);
  }
}
