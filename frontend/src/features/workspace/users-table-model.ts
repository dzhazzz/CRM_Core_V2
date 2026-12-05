import type { UsersFilterKey, UsersFilters, UsersSortKey } from './users-api';

export type ColumnId = UsersSortKey | 'avatar';
export const columns = {
  lastName: { label: 'Фамилия', width: 176 },
  firstName: { label: 'Имя', width: 114 },
  middleName: { label: 'Отчество', width: 150 },
  avatar: { label: 'Аватар', width: 64 },
  login: { label: 'Логин', width: 138 },
  email: { label: 'E-mail', width: 166 },
  position: { label: 'Должность', width: 164 },
  phone: { label: 'Телефон', width: 145 },
  telegram: { label: 'Telegram', width: 130 },
  whatsapp: { label: 'WhatsApp', width: 130 },
  max: { label: 'MAX', width: 130 },
  status: { label: 'Статус', width: 124 },
  createdAt: { label: 'Дата создания', width: 180 },
  lastLoginAt: { label: 'Последний вход', width: 180 },
} satisfies Record<ColumnId, { label: string; width: number }>;

export type Column = { id: ColumnId; visible: boolean; width?: number };
const ids = Object.keys(columns) as ColumnId[];
export const defaultColumns = (): Column[] => ids.map(id => ({ id, visible: id === 'lastName' || id === 'firstName' }));
const minWidth = 112;
const maxWidth = 1600;
export const clampWidth = (width: number) => Math.round(Math.max(minWidth, Math.min(maxWidth, width)));

// The canonical origin identifies the installation and is already the localStorage boundary.
const viewKey = (userId: string) => 'crm.users.columns.v1:' + userId;
export function loadColumns(userId: string): Column[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(viewKey(userId)) ?? 'null');
    const seen = new Set<ColumnId>();
    if (!Array.isArray(value) || value.length !== ids.length) return defaultColumns();
    const result: Column[] = [];
    for (const column of value) {
      if (!column || !ids.includes(column.id) || seen.has(column.id) || typeof column.visible !== 'boolean') {
        return defaultColumns();
      }
      if (column.width !== undefined && (!Number.isInteger(column.width) || column.width < minWidth || column.width > maxWidth)) {
        return defaultColumns();
      }
      seen.add(column.id);
      result.push({ id: column.id, visible: column.visible, width: column.width });
    }
    return result.some(column => column.visible) ? result : defaultColumns();
  } catch {
    return defaultColumns();
  }
}

export function saveColumns(userId: string, value: Column[]): boolean {
  try {
    localStorage.setItem(viewKey(userId), JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function isDateColumn(id: ColumnId): id is 'createdAt' | 'lastLoginAt' {
  return id === 'createdAt' || id === 'lastLoginAt';
}

export function filterKeys(id: UsersSortKey): [UsersFilterKey, UsersFilterKey?] {
  return isDateColumn(id) ? [`${id}From`, `${id}To`] : [id];
}

export function createDateFormatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
}

function parts(format: Intl.DateTimeFormat, date: Date) {
  const values = Object.fromEntries(format.formatToParts(date).map(({ type, value }) => [type, value]));
  return { ...values, year: values.year.padStart(4, '0') } as Record<string, string>;
}

function localDateTime(format: Intl.DateTimeFormat, date: Date, withSeconds = false): string {
  const { year, month, day, hour, minute, second } = parts(format, date);
  return year + '-' + month + '-' + day + 'T' + hour + ':' + minute + (withSeconds ? ':' + second : '');
}

export function displayDate(format: Intl.DateTimeFormat, date: string): string {
  const { year, month, day, hour, minute } = parts(format, new Date(date));
  return day + '.' + month + '.' + year + ' ' + hour + ':' + minute;
}

function utcMinute(value: string, format: Intl.DateTimeFormat): string | undefined {
  const input = value + ':00.000Z';
  const date = new Date(input);
  if (!/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) || !Number.isFinite(date.getTime()) ||
      date.toISOString() !== input) return;
  const minute = date.getTime();
  const matches = new Set<number>();
  // Sample both sides of a time-zone transition, then roundtrip to detect skipped or repeated minutes.
  for (const hours of [-36, 0, 36]) {
    const sample = minute + hours * 3600000;
    const rendered = Date.parse(localDateTime(format, new Date(sample), true) + '.000Z');
    const candidate = minute - (rendered - sample);
    if (Number.isFinite(candidate) && localDateTime(format, new Date(candidate), true) === value + ':00') matches.add(candidate);
  }
  if (matches.size !== 1) return;
  const result = new Date([...matches][0]).toISOString();
  return /^(?!0000)\d{4}-/.test(result) ? result : undefined;
}

export function filterDraft(id: UsersSortKey, filters: UsersFilters, format: Intl.DateTimeFormat) {
  const [first, second] = filterKeys(id);
  const local = (value: string | undefined) => value ? localDateTime(format, new Date(value)) : '';
  return second ? { from: local(filters[first]), to: local(filters[second]) } : { from: filters[first] ?? '', to: '' };
}

export function validateFilter(
  id: UsersSortKey, from: string, to: string, format: Intl.DateTimeFormat,
): UsersFilters | string {
  if (isDateColumn(id)) {
    const lower = from ? utcMinute(from, format) : undefined;
    const upper = to ? utcMinute(to, format) : undefined;
    if ((from && !lower) || (to && !upper)) return 'Укажите дату и однозначное время в часовом поясе установки.';
    if (lower && upper && lower >= upper) return 'Конец периода должен быть позже начала.';
    return { [id + 'From']: lower, [id + 'To']: upper };
  }
  const value = from.trim();
  if (!value) return { [id]: undefined };
  if (/[\p{Cc}\p{Cs}]/u.test(from)) return 'Удалите управляющие символы.';
  if (id === 'status' && value !== 'active' && value !== 'disabled') return 'Выберите статус.';
  if (id === 'login' && !/^[A-Za-z0-9._-]{1,64}$/.test(value)) return 'Введите до 64 латинских букв, цифр, точек, дефисов или подчёркиваний.';
  if (id === 'phone' && !/^\+?[0-9]{1,15}$/.test(value)) return 'Введите от 1 до 15 цифр. Плюс допустим только в начале.';
  if (id === 'email' && (/\s/u.test(value) || value.split('@').length > 2)) return 'Введите фрагмент E-mail без пробелов и с одним @ или без него.';
  const limit = id === 'email' ? 254 : (id === 'telegram' || id === 'whatsapp' || id === 'max') ? 256 : 100;
  if ([...value].length > limit) return 'Допустимо не более ' + limit + ' символов.';
  return { [id]: value };
}
