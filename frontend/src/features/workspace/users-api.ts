import { isJson, isRecord, requestOptions, withinRequestBudget } from '../../api/transport';

export const usersPageSizes = [10, 25, 50, 100] as const;
export type UsersPageSize = typeof usersPageSizes[number];
export type UsersListItem = {
  id: string;
  login: string;
  lastName: string;
  firstName: string;
  middleName: string | null;
  email: string;
  position: string | null;
  phone: string | null;
  telegram: string | null;
  whatsapp: string | null;
  max: string | null;
  status: 'active' | 'disabled';
  createdAt: string;
  lastLoginAt: string | null;
  hasAvatar: boolean;
};

export type UsersSortKey = Exclude<keyof UsersListItem, 'id' | 'hasAvatar'>;
type DateColumn = 'createdAt' | 'lastLoginAt';
export type UsersFilterKey = Exclude<UsersSortKey, DateColumn> | `${DateColumn}${'From' | 'To'}`;
export type UsersFilters = Partial<Record<UsersFilterKey, string>>;
export type UsersQuery = { filters: UsersFilters; sortBy: UsersSortKey; sortDir: 'asc' | 'desc'; pageSize: UsersPageSize };
export const defaultUsersQuery: UsersQuery = { filters: {}, sortBy: 'createdAt', sortDir: 'desc', pageSize: 25 };
const maxUsersQueryBytes = 4096;
// DEC-095 v1 emits 179 Base64url payload characters, a dot and a 43-character signature.
const cursorV1Budget = 'x'.repeat(223);

export function defaultUsersSortDir(sortBy: UsersSortKey): UsersQuery['sortDir'] {
  return sortBy === 'createdAt' || sortBy === 'lastLoginAt' ? 'desc' : 'asc';
}

export function usersQueryString(query: UsersQuery, cursor?: string): string {
  const search = new URLSearchParams(Object.entries(query.filters));
  if (query.sortBy !== defaultUsersQuery.sortBy) search.set('sortBy', query.sortBy);
  if (query.sortDir !== defaultUsersSortDir(query.sortBy)) search.set('sortDir', query.sortDir);
  if (query.pageSize !== defaultUsersQuery.pageSize) search.set('pageSize', String(query.pageSize));
  if (cursor) search.set('cursor', cursor);
  return search.toString();
}

export function canPaginateUsersQuery(query: UsersQuery, cursor = cursorV1Budget): boolean {
  // URLSearchParams emits ASCII, so this is also the number of bytes sent on the wire.
  return usersQueryString(query, cursor).length <= maxUsersQueryBytes;
}

export type UsersPage = {
  items: UsersListItem[];
  pageSize: UsersPageSize;
  nextCursor: string | null;
  timeZone: string;
};

export type UsersPageResult =
  | { kind: 'available'; page: UsersPage }
  | { kind: 'denied' }
  | { kind: 'session_required' }
  | { kind: 'unavailable' }
  | { kind: 'cursor_stale' };

const usersPath = '/api/v1/users';
const readBudget = 15_000;
const maxAvatarBytes = 1_048_576;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const nullableText = ['middleName', 'position', 'phone', 'telegram', 'whatsapp', 'max'] as const;

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function isListItem(item: unknown): item is UsersListItem {
  return isRecord(item) && typeof item.id === 'string' && uuid.test(item.id) &&
    typeof item.login === 'string' && typeof item.lastName === 'string' && typeof item.firstName === 'string' &&
    typeof item.email === 'string' && nullableText.every(key => item[key] === null || typeof item[key] === 'string') &&
    (item.status === 'active' || item.status === 'disabled') && typeof item.hasAvatar === 'boolean' &&
    isIsoDate(item.createdAt) && (item.lastLoginAt === null || isIsoDate(item.lastLoginAt));
}

function isUsersPage(body: unknown): body is UsersPage {
  if (!isRecord(body)) return false;
  const { items, pageSize, nextCursor, timeZone } = body;
  return (pageSize === 10 || pageSize === 25 || pageSize === 50 || pageSize === 100) &&
    Array.isArray(items) && items.length <= pageSize && items.every(isListItem) &&
    (nextCursor === null || (typeof nextCursor === 'string' && /^[\x21-\x7e]{1,256}$/.test(nextCursor))) &&
    typeof timeZone === 'string' && isTimeZone(timeZone);
}

function isTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export async function getUsersPage(
  signal: AbortSignal, query: UsersQuery = defaultUsersQuery, cursor?: string,
): Promise<UsersPageResult> {
  const search = usersQueryString(query, cursor);
  if (search.length > maxUsersQueryBytes) return { kind: 'unavailable' };
  try {
    return await withinRequestBudget(readBudget, signal, async requestSignal => {
      const response = await fetch(search ? usersPath + '?' + search : usersPath, { ...requestOptions, signal: requestSignal });
      if (response.status === 401) {
        void response.body?.cancel().catch(() => undefined);
        return { kind: 'session_required' };
      }
      if (isJson(response) && (response.status === 200 || response.status === 403 || response.status === 409)) {
        const body: unknown = await response.json();
        if (response.status === 200 && isUsersPage(body) && body.pageSize === query.pageSize) {
          return { kind: 'available', page: body };
        }
        if (isRecord(body) && isRecord(body.error)) {
          if (response.status === 403 && body.error.code === 'permission_denied') return { kind: 'denied' };
          if (response.status === 409 && body.error.code === 'cursor_stale') return { kind: 'cursor_stale' };
        }
      } else void response.body?.cancel().catch(() => undefined);
      return { kind: 'unavailable' };
    });
  } catch {
    return { kind: 'unavailable' };
  }
}

export async function getUserAvatar(id: string, signal: AbortSignal): Promise<Blob | 'session_required' | null> {
  const canonicalId = id.toLowerCase();
  if (!uuid.test(canonicalId)) return null;
  try {
    return await withinRequestBudget(readBudget, signal, async requestSignal => {
      const response = await fetch(usersPath + '/' + canonicalId + '/avatar', {
        ...requestOptions, signal: requestSignal,
      });
      if (response.status !== 200 || response.headers.get('content-type')?.toLowerCase() !== 'image/webp') {
        void response.body?.cancel().catch(() => undefined);
        return response.status === 401 ? 'session_required' : null;
      }
      const avatar = await response.blob();
      return avatar.size > 0 && avatar.size <= maxAvatarBytes ? avatar : null;
    });
  } catch {
    return null;
  }
}
