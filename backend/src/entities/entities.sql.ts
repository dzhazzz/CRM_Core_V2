import { randomUUID } from 'node:crypto';
import { DatabaseFailure } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { EntityFailure } from './entities-errors.js';
import type { EntityChange, EntityCreate, EntityListQuery } from './entities-validation.js';

export const systemFields = [
  { key: 'id', name: 'ID', nameKey: 'id', type: 'integer' },
  { key: 'created_at', name: 'Дата создания', nameKey: 'дата создания', type: 'timestamptz' },
  { key: 'updated_at', name: 'Дата изменения', nameKey: 'дата изменения', type: 'timestamptz' },
  { key: 'created_by', name: 'Кем создана', nameKey: 'кем создана', type: 'user_uuid' },
  { key: 'updated_by', name: 'Кем изменена', nameKey: 'кем изменена', type: 'user_uuid' },
  { key: 'assignees', name: 'Ответственный', nameKey: 'ответственный', type: 'user_uuid_list' },
] as const;

export type EntitySummary = { id: string; code: string; name: string };
type SystemField = (typeof systemFields)[number];
type LockedEntity = { name: string; nameKey: string; description: string | null };
export type EntityDetail = EntitySummary & {
  description: string | null;
  systemFields: Array<{ id: string; key: SystemField['key']; name: string; type: SystemField['type'] }>;
};
export type EntityPage = { items: EntitySummary[]; page: number; pageSize: number; total: number };

export async function listEntities(client: QueryExecutor, input: EntityListQuery): Promise<EntityPage> {
  const { rows } = await client.query<{ total: string; page: number; id: string | null; code: string; name: string }>(`
    WITH counted AS (
      SELECT count(*) AS total FROM crm.entities WHERE ($1::text IS NULL OR code = $1)
    ), requested AS (
      SELECT total, least($2::int, greatest(1, (total + $3::int - 1) / $3::int))::int AS page
      FROM counted
    )
    SELECT p.total, p.page, e.id, e.code, e.name
    FROM requested p
    LEFT JOIN LATERAL (
      SELECT id, code, name, name_key FROM crm.entities
      WHERE ($1::text IS NULL OR code = $1)
      ORDER BY name_key
      LIMIT $3::int OFFSET (p.page::bigint - 1) * $3::int
    ) e ON true
    ORDER BY e.name_key`, [input.code, input.page, input.pageSize]);
  const first = rows[0];
  const total = Number(first?.total);
  if (!first || !Number.isSafeInteger(total) || total < 0) throw new DatabaseFailure('query_failed');
  const items = rows.flatMap(({ id, code, name }) => id === null ? [] : [{ id, code, name }]);
  return { items, page: first.page, pageSize: input.pageSize, total };
}

export async function selectEntity(client: QueryExecutor, id: string): Promise<EntityDetail> {
  const { rows } = await client.query<EntitySummary & {
    description: string | null; fieldId: string; key: string; fieldName: string;
  }>(`
    SELECT e.id, e.code, e.name, e.description, f.id AS "fieldId", f.system_key AS key, f.name AS "fieldName"
    FROM crm.entities e LEFT JOIN crm.entity_system_fields f ON f.entity_id = e.id
    WHERE e.id = $1::uuid`, [id]);
  const entity = rows[0];
  if (!entity) throw new EntityFailure('entity_not_found');
  if (rows.length !== systemFields.length) throw new DatabaseFailure('query_failed');
  const fields = systemFields.map(({ key, type }) => {
    const row = rows.find(field => field.key === key);
    if (!row?.fieldId) throw new DatabaseFailure('query_failed');
    return { id: row.fieldId, key, name: row.fieldName, type };
  });
  return { id: entity.id, name: entity.name, code: entity.code, description: entity.description, systemFields: fields };
}

export async function insertEntity(client: QueryExecutor, input: EntityCreate): Promise<EntityDetail> {
  const id = randomUUID();
  const entity = await client.query(`
    INSERT INTO crm.entities (id, code, name, name_key, description)
    VALUES ($1::uuid, $2, $3, $4, $5)`, [id, input.code, input.name.name, input.name.nameKey, input.description]);
  if (entity.rowCount !== 1) throw new DatabaseFailure('query_failed');

  const fields = await client.query(`
    INSERT INTO crm.entity_system_fields (id, entity_id, system_key, name, name_key)
    SELECT fields.id, $1::uuid, fields.system_key, fields.name, fields.name_key
    FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[]) AS fields(id, system_key, name, name_key)`,
  [id, systemFields.map(() => randomUUID()), systemFields.map(field => field.key),
    systemFields.map(field => field.name), systemFields.map(field => field.nameKey)]);
  if (fields.rowCount !== systemFields.length) throw new DatabaseFailure('query_failed');
  return selectEntity(client, id);
}

export async function lockEntity(client: QueryExecutor, id: string): Promise<LockedEntity | undefined> {
  const { rows: [entity] } = await client.query<LockedEntity>(`
    SELECT name, name_key AS "nameKey", description FROM crm.entities
    WHERE id = $1::uuid FOR UPDATE`, [id]);
  return entity;
}

export async function updateEntity(client: QueryExecutor, id: string, current: LockedEntity,
  input: EntityChange): Promise<EntityDetail> {
  const assignments: string[] = [];
  const values: (string | null)[] = [id];
  if (input.name && (input.name.name !== current.name || input.name.nameKey !== current.nameKey)) {
    values.push(input.name.name, input.name.nameKey);
    assignments.push('name = $2', 'name_key = $3');
  }
  if (input.description !== undefined && input.description !== current.description) {
    values.push(input.description);
    assignments.push('description = $' + values.length);
  }
  if (assignments.length) {
    const updated = await client.query('UPDATE crm.entities SET ' + assignments.join(', ') + ' WHERE id = $1::uuid', values);
    if (updated.rowCount !== 1) throw new DatabaseFailure('query_failed');
  }
  return selectEntity(client, id);
}

export async function deleteEntity(client: QueryExecutor, id: string): Promise<void> {
  const deleted = await client.query('DELETE FROM crm.entities WHERE id = $1::uuid', [id]);
  if (deleted.rowCount !== 1) throw new DatabaseFailure('query_failed');
}
