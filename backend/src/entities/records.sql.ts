import type { LockedSessionUser } from '../auth/session-write-check.js';
import { DatabaseFailure } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { EntityFailure } from './entities-errors.js';
import type { RecordField, RecordListQuery, StoredValues } from './records-validation.js';

export async function lockRecordUsers(client: QueryExecutor, ids: string[]) {
  const { rows } = await client.query<LockedSessionUser & { id: string }>(`
    SELECT id, status, role, auth_version FROM crm.users
    WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE`, [ids]);
  return new Map(rows.map(user => [user.id, user]));
}

export async function lockRecord(client: QueryExecutor, entity: string, id: number) {
  const { rows: [row] } = await client.query<{ values: StoredValues }>(`
    SELECT field_values AS "values" FROM crm.entity_records
    WHERE entity_id = $1 AND id = $2 AND state = 'live' FOR UPDATE`, [entity, id]);
  if (!row) throw new EntityFailure('record_not_found');
  return row.values;
}

export async function recordAssigneeIds(client: QueryExecutor, entity: string, id: number) {
  const { rows } = await client.query<{ user_id: string }>(`
    SELECT user_id FROM crm.entity_record_assignees WHERE entity_id = $1 AND record_id = $2`, [entity, id]);
  if (!rows.length) throw new DatabaseFailure('query_failed');
  return new Set(rows.map(row => row.user_id));
}

export async function* recordFields(client: QueryExecutor, entity: string, create: boolean, specified: string[]) {
  await client.query(`
    DECLARE dde_fields NO SCROLL CURSOR FOR
    SELECT id, is_required AS required, is_multiline AS multiline,
           CASE WHEN $2::boolean AND NOT (id = ANY($3::uuid[])) THEN default_value END AS "defaultValue"
    FROM crm.entity_custom_fields WHERE entity_id = $1`, [entity, create, specified]);
  for (;;) {
    const { rows } = await client.query<RecordField>('FETCH FORWARD 16 FROM dde_fields');
    yield* rows;
    if (rows.length < 16) break;
  }
  await client.query('CLOSE dde_fields');
}

export async function insertRecord(client: QueryExecutor, entity: string, actor: string, values: StoredValues) {
  const { rows: [next] } = await client.query<{ id: number }>(`
    UPDATE crm.entities SET last_record_id = last_record_id + 1
    WHERE id = $1 AND last_record_id < 2147483647 RETURNING last_record_id AS id`, [entity]);
  if (!next) throw new EntityFailure('record_id_exhausted');
  await client.query(`
    INSERT INTO crm.entity_records (entity_id, id, state, created_at, updated_at, created_by, updated_by, field_values)
    VALUES ($1, $2, 'live', statement_timestamp(), statement_timestamp(), $3, $3, $4::jsonb)`,
  [entity, next.id, actor, JSON.stringify(values)]);
  return next.id;
}

export async function updateRecord(client: QueryExecutor, entity: string, id: number, actor: string, values: StoredValues) {
  await client.query(`
    UPDATE crm.entity_records SET field_values = $4::jsonb, updated_at = statement_timestamp(), updated_by = $3
    WHERE entity_id = $1 AND id = $2`, [entity, id, actor, JSON.stringify(values)]);
}

export async function changeAssignees(client: QueryExecutor, entity: string, id: number, add: string[], remove: string[]) {
  if (remove.length) {
    await client.query(`
      DELETE FROM crm.entity_record_assignees
      WHERE entity_id = $1 AND record_id = $2 AND user_id = ANY($3::uuid[])`, [entity, id, remove]);
  }
  if (add.length) {
    await client.query(`
      INSERT INTO crm.entity_record_assignees (entity_id, record_id, user_id)
      SELECT $1, $2, user_id FROM unnest($3::uuid[]) AS u(user_id)`, [entity, id, add]);
  }
}

type Summary = { id: number; createdAt: string; updatedAt: string; createdBy: unknown; updatedBy: unknown };
export type RecordPart = { id: number | null; total: string; page: number; entity_exists: boolean; valid_fields: boolean } &
  ({ kind: 1; data: Summary } | { kind: 2; data: unknown } | { kind: 3; key: string; data: string | null } |
   { kind: null });

const employeeJson = `json_build_object('id', u.id, 'lastName', u.last_name, 'firstName', u.first_name,
  'middleName', u.middle_name, 'status', u.status, 'hasAvatar',
  EXISTS (SELECT 1 FROM crm.files f WHERE f.avatar_user_id = u.id))`;

// Each assignee and each projected value is a separate cursor row. An individual
// record therefore cannot make pg materialize an unbounded Node.js result.
export async function openRecordResult(client: QueryExecutor, entity: string, id: number | undefined,
  query?: RecordListQuery, hold = false) {
  await client.query(`
    DECLARE dde_result NO SCROLL CURSOR ${hold ? 'WITH HOLD' : ''} FOR
    WITH fields AS MATERIALIZED (
      SELECT f.id, f.created_at FROM crm.entity_custom_fields f
      WHERE f.entity_id = $1 AND ($5::uuid[] IS NULL OR f.id = ANY($5::uuid[]))
    ), context AS (
      SELECT EXISTS (SELECT 1 FROM crm.entities WHERE id = $1) AS entity_exists,
             ($5::uuid[] IS NULL OR (SELECT count(*) FROM fields) = cardinality($5::uuid[])) AS valid_fields,
             CASE WHEN $2::int IS NULL THEN (
               SELECT count(*) FROM crm.entity_records WHERE entity_id = $1 AND state = 'live'
             ) ELSE 0 END AS total
    ), bounds AS (
      SELECT *, least($3::int, greatest(1, (total + $4::int - 1) / $4::int))::int AS page
      FROM context
    )
    SELECT b.entity_exists, b.valid_fields, b.total, b.page, r.id, part.kind, part.key, part.data
    FROM bounds b
    LEFT JOIN LATERAL (
      SELECT id, created_at, updated_at, created_by, updated_by, field_values
      FROM crm.entity_records
      WHERE entity_id = $1 AND state = 'live' AND ($2::int IS NULL OR id = $2::int)
        AND b.entity_exists AND b.valid_fields
      ORDER BY created_at DESC, id DESC
      LIMIT $4::int OFFSET (b.page::bigint - 1) * $4::int
    ) r ON true
    LEFT JOIN LATERAL (
      SELECT 1 AS kind, NULL::uuid AS key, NULL::timestamptz AS field_order,
        json_build_object('id', r.id, 'createdAt', r.created_at, 'updatedAt', r.updated_at,
          'createdBy', (SELECT ${employeeJson} FROM crm.users u WHERE u.id = r.created_by),
          'updatedBy', (SELECT ${employeeJson} FROM crm.users u WHERE u.id = r.updated_by)) AS data
      WHERE r.id IS NOT NULL
      UNION ALL
      SELECT 2, a.user_id, NULL, ${employeeJson}
      FROM crm.entity_record_assignees a JOIN crm.users u ON u.id = a.user_id
      WHERE a.entity_id = $1 AND a.record_id = r.id
      UNION ALL
      SELECT 3, f.id, f.created_at, v.value::json
      FROM fields f LEFT JOIN jsonb_each(r.field_values) AS v(key, value) ON v.key = f.id::text
      WHERE r.id IS NOT NULL
    ) part ON true
    ORDER BY r.created_at DESC, r.id DESC, part.kind, part.field_order, part.key`,
  [entity, id ?? null, query?.page ?? 1, query?.pageSize ?? 1, query?.fieldIds ?? null]);
}
