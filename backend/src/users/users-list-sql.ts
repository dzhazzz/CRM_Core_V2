import { filterNames } from './users-list-query.js';
import type { FilterName, SortBy, UsersListQuery } from './users-list-query.js';

const binary = 'COLLATE pg_catalog."C"';
const unicode = 'COLLATE pg_catalog."und-x-icu"';

function normalized(expression: string): string {
  return 'normalize(lower(normalize(' + expression + ', NFC) ' + unicode + '), NFC)';
}

function contains(column: string, value: string): string {
  return 'strpos(' + column + ' ' + binary + ', (' + value + ') ' + binary + ') > 0';
}

const unicodeColumns = {
  lastName: 'u.last_name',
  firstName: 'u.first_name',
  middleName: 'u.middle_name',
  position: 'u.position',
  telegram: 'u.telegram',
  whatsapp: 'u.whatsapp',
  max: 'u.max',
} as const;

const filters: Record<FilterName, (parameter: string) => string> = {
  login: p => contains('u.login', 'lower(' + p + ' ' + binary + ')'),
  lastName: p => contains(normalized(unicodeColumns.lastName), normalized(p)),
  firstName: p => contains(normalized(unicodeColumns.firstName), normalized(p)),
  middleName: p => contains(normalized(unicodeColumns.middleName), normalized(p)),
  position: p => contains(normalized(unicodeColumns.position), normalized(p)),
  email: p => contains('u.email', normalized(p)),
  telegram: p => contains(normalized(unicodeColumns.telegram), normalized(p)),
  whatsapp: p => contains(normalized(unicodeColumns.whatsapp), normalized(p)),
  max: p => contains(normalized(unicodeColumns.max), normalized(p)),
  phone: p => contains('u.phone', p),
  status: p => 'u.status ' + binary + ' = ' + p,
  createdAtFrom: p => 'u.created_at >= ' + p,
  createdAtTo: p => 'u.created_at < ' + p,
  lastLoginAtFrom: p => 'u.last_login_at >= ' + p,
  lastLoginAtTo: p => 'u.last_login_at < ' + p,
};

const sorting: Record<SortBy, string> = {
  login: 'u.login ' + binary,
  lastName: normalized(unicodeColumns.lastName) + ' ' + unicode,
  firstName: normalized(unicodeColumns.firstName) + ' ' + unicode,
  middleName: normalized(unicodeColumns.middleName) + ' ' + unicode,
  email: 'u.email ' + binary,
  position: normalized(unicodeColumns.position) + ' ' + unicode,
  phone: 'u.phone ' + binary,
  telegram: normalized(unicodeColumns.telegram) + ' ' + unicode,
  whatsapp: normalized(unicodeColumns.whatsapp) + ' ' + unicode,
  max: normalized(unicodeColumns.max) + ' ' + unicode,
  status: 'u.status ' + binary,
  createdAt: 'u.created_at',
  lastLoginAt: 'u.last_login_at',
};

const columns = [
  'id', 'login', 'last_name', 'first_name', 'middle_name', 'email', 'position', 'phone', 'telegram',
  'whatsapp', 'max', 'status', 'created_at', 'last_login_at',
] as const;

export function usersListStatement(query: UsersListQuery, anchorId: string | null) {
  const values: (string | number | null)[] = [anchorId, query.pageSize + 1];
  const predicates: string[] = [];
  for (const name of filterNames) {
    const value = query.filters[name];
    if (value === undefined) continue;
    values.push(value);
    const cast = name.endsWith('From') || name.endsWith('To') ? 'timestamptz' : 'text';
    predicates.push(filters[name]('$' + values.length + '::' + cast));
  }
  const where = predicates.join(' AND ') || 'TRUE';
  const key = sorting[query.sortBy];
  const ascending = query.sortDir === 'asc';
  const direction = ascending ? 'ASC' : 'DESC';
  const after = ascending ? '>' : '<';
  const dateSort = query.sortBy === 'createdAt' || query.sortBy === 'lastLoginAt';
  const serializeKey = (column: string) => dateSort
    ? "to_char(" + column + " AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')"
    : column;

  const sql = [
    'WITH anchor AS (',
    '  SELECT u.id, ' + key + ' AS k',
    '  FROM crm.users AS u',
    '  WHERE u.id = $1::uuid AND (' + where + ')',
    '), page AS (',
    '  SELECT ' + columns.map(column => 'u.' + column).join(', ') + ', s.k',
    '  FROM crm.users AS u',
    '  LEFT JOIN anchor AS a ON true',
    '  CROSS JOIN LATERAL (SELECT ' + key + ' AS k) AS s',
    '  WHERE (' + where + ') AND ($1::uuid IS NULL OR (a.id IS NOT NULL AND (',
    '    (a.k IS NOT NULL AND (s.k IS NULL OR s.k ' + after + ' a.k))',
    '    OR (s.k IS NOT DISTINCT FROM a.k AND u.id ' + after + ' a.id)',
    '  )))',
    '  ORDER BY s.k ' + direction + ' NULLS LAST, u.id ' + direction,
    '  LIMIT $2::integer',
    ')',
    'SELECT (SELECT time_zone FROM crm.settings) AS time_zone,',
    '       a.id AS anchor_id, ' + serializeKey('a.k') + ' AS anchor_key,',
    '       ' + columns.map(column => 'p.' + column).join(', ') + ',',
    '       ' + serializeKey('p.k') + ' AS page_key,',
    '       EXISTS (SELECT 1 FROM crm.files AS f WHERE f.avatar_user_id = p.id) AS has_avatar',
    'FROM (VALUES (1)) AS seed(n)',
    'LEFT JOIN anchor AS a ON true',
    'LEFT JOIN page AS p ON true',
    'ORDER BY p.k ' + direction + ' NULLS LAST, p.id ' + direction,
  ].join('\n');

  return { sql, values };
}
