import { UsersFailure } from './users-http.js';

export const filterNames = [
  'login', 'lastName', 'firstName', 'middleName', 'position', 'email',
  'telegram', 'whatsapp', 'max', 'phone', 'status',
  'createdAtFrom', 'createdAtTo', 'lastLoginAtFrom', 'lastLoginAtTo',
] as const;

const sortNames = [
  'login', 'lastName', 'firstName', 'middleName', 'email', 'position', 'phone', 'telegram', 'whatsapp', 'max',
  'status', 'createdAt', 'lastLoginAt',
] as const;

export type FilterName = typeof filterNames[number];
export type SortBy = typeof sortNames[number];
export type PageSize = 10 | 25 | 50 | 100;
export type UserStatus = 'active' | 'disabled';
export type UsersListQuery = {
  filters: Partial<Record<FilterName, string>>;
  sortBy: SortBy;
  sortDir: 'asc' | 'desc';
  pageSize: PageSize;
  cursor?: string;
};

export const maxCursorLength = 256;
const queryNames = new Set<string>([...filterNames, 'sortBy', 'sortDir', 'pageSize', 'cursor']);
const fieldLimits = new Map<FilterName, number>([
  ['lastName', 100], ['firstName', 100], ['middleName', 100], ['position', 100],
  ['email', 254], ['telegram', 256], ['whatsapp', 256], ['max', 256],
]);

function invalid(): never {
  throw new UsersFailure('invalid_request');
}

function decodePart(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw.replaceAll('+', ' '));
  } catch {
    return invalid();
  }
  if (!decoded || /\p{Cc}/u.test(decoded)) return invalid();
  return decoded;
}

function readQuery(raw: string): Map<string, string> {
  // The request-target is ASCII on the wire. A non-ASCII value must use percent-encoded UTF-8.
  if (raw.length > 4096 || /[^\x21-\x7e]|#/.test(raw)) return invalid();
  const values = new Map<string, string>();
  if (!raw) return values;
  const pairs = raw.split('&');
  if (pairs.length > queryNames.size) return invalid();
  for (const pair of pairs) {
    const separator = pair.indexOf('=');
    if (separator < 1) return invalid();
    const name = decodePart(pair.slice(0, separator));
    if (!queryNames.has(name) || values.has(name)) return invalid();
    values.set(name, decodePart(pair.slice(separator + 1)));
  }
  return values;
}

function validateFilter(name: FilterName, input: string): string {
  const limit = fieldLimits.get(name);
  if (limit !== undefined) {
    const value = input.trim();
    if (!value || [...value].length > limit ||
        (name === 'email' && (/[\p{White_Space}\uFEFF]/u.test(value) || value.split('@').length > 2))) {
      return invalid();
    }
    return value;
  }
  switch (name) {
    case 'login': return /^[A-Za-z0-9._-]{1,64}$/.test(input) ? input : invalid();
    case 'phone': return /^\+?[0-9]{1,15}$/.test(input) ? input : invalid();
    case 'status': return input === 'active' || input === 'disabled' ? input : invalid();
    default: {
      const iso = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
      if (!iso.test(input) || input.startsWith('0000')) return invalid();
      const date = new Date(input);
      return Number.isFinite(date.getTime()) && date.toISOString() === input ? input : invalid();
    }
  }
}

export function parseUsersListQuery(raw: string): UsersListQuery {
  const values = readQuery(raw);
  const filters: UsersListQuery['filters'] = {};
  for (const name of filterNames) {
    const value = values.get(name);
    if (value !== undefined) filters[name] = validateFilter(name, value);
  }
  const { createdAtFrom, createdAtTo, lastLoginAtFrom, lastLoginAtTo } = filters;
  if ((createdAtFrom && createdAtTo && createdAtFrom >= createdAtTo) ||
      (lastLoginAtFrom && lastLoginAtTo && lastLoginAtFrom >= lastLoginAtTo)) {
    return invalid();
  }
  const sort = values.get('sortBy') ?? 'createdAt';
  const sortBy = sortNames.find(name => name === sort);
  if (!sortBy) return invalid();
  const sortDir = values.get('sortDir') ?? (sortBy === 'createdAt' || sortBy === 'lastLoginAt' ? 'desc' : 'asc');
  if (sortDir !== 'asc' && sortDir !== 'desc') return invalid();

  const rawPageSize = values.get('pageSize') ?? '25';
  const pageSize = ([10, 25, 50, 100] as const).find(size => String(size) === rawPageSize);
  if (!pageSize) return invalid();

  const cursor = values.get('cursor');
  if (cursor !== undefined && (cursor.length > maxCursorLength || /[^\x21-\x7e]/.test(cursor))) return invalid();
  return { filters, sortBy, sortDir, pageSize, cursor };
}
