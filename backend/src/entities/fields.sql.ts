import { randomUUID } from 'node:crypto';
import { DatabaseFailure } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import type { EntityName } from './entities-validation.js';
import { EntityFailure } from './entities-errors.js';
import { systemFields } from './entities.sql.js';
import type { FieldCreate, StringSettings } from './fields-validation.js';

type Summary = { id: string; name: string; code: string };
type SystemSummary = Summary & { type: (typeof systemFields)[number]['type']; isRequired: true };
type CustomSummary = Summary & { type: 'string'; isRequired: boolean };
type SummaryRow = Summary & { isRequired: boolean | null };
export type FieldDetail = (SystemSummary & { isSystem: true }) |
  (CustomSummary & { isSystem: false; defaultValue: string | null; isMultiline: boolean });
export type Field = Summary & { nameKey: string; settings?: StringSettings };

const listLimit = 4_194_304;
const minimumCustomBytes = Buffer.byteLength(JSON.stringify(customSummary({ id: '0'.repeat(36), name: '', code: '' }, true)));
const rowBound = Math.floor(listLimit / minimumCustomBytes) + 1;

function systemSummary({ id, name, code }: Summary): SystemSummary {
  const definition = systemFields.find(field => field.key === code);
  if (!definition) throw new DatabaseFailure('query_failed');
  return { id, name, code, type: definition.type, isRequired: true };
}

function customSummary({ id, name, code }: Summary, isRequired: boolean): CustomSummary {
  return { id, name, code, type: 'string', isRequired };
}

export function fieldDetail(field: Field): FieldDetail {
  return field.settings
    ? { ...customSummary(field, field.settings.isRequired), isSystem: false,
      defaultValue: field.settings.defaultValue, isMultiline: field.settings.isMultiline }
    : { ...systemSummary(field), isSystem: true };
}

export async function serializeFieldList(client: QueryExecutor, entityId: string): Promise<string> {
  // The SQL lower bound limits data sent to Node even if data was written outside the API.
  // It cannot exclude a valid response: JSON escaping and punctuation only add bytes.
  const { rows } = await client.query<SummaryRow & { exceeded: boolean }>(`
    WITH parent AS (SELECT id FROM crm.entities WHERE id = $1::uuid),
    custom AS MATERIALIZED (
      SELECT f.id, f.code, f.name, f.is_required, f.created_at
      FROM crm.entity_custom_fields f JOIN parent p ON p.id = f.entity_id
      ORDER BY f.created_at, f.id LIMIT $2::int
    ), bounds AS (
      SELECT coalesce(sum(octet_length(name) + octet_length(code) + $3::int), 0) > $4::int AS exceeded FROM custom
    )
    SELECT f.id, f.code, f.name, f.is_required AS "isRequired", b.exceeded
    FROM parent p CROSS JOIN bounds b
    LEFT JOIN LATERAL (
      SELECT s.id, s.system_key AS code, s.name, NULL::boolean AS is_required, NULL::timestamptz AS created_at
      FROM crm.entity_system_fields s WHERE s.entity_id = p.id
      UNION ALL
      SELECT id, code, name, is_required, created_at FROM custom WHERE NOT b.exceeded
    ) f ON true
    ORDER BY f.created_at NULLS FIRST, f.id`, [entityId, rowBound, minimumCustomBytes, listLimit]);
  if (rows.length === 0) throw new EntityFailure('entity_not_found');
  if (rows[0].exceeded) throw new EntityFailure('field_list_limit_exceeded');
  const system = new Map<string, SystemSummary>();
  const custom: CustomSummary[] = [];
  for (const row of rows) {
    if (!row.id) throw new DatabaseFailure('query_failed');
    if (row.isRequired === null) system.set(row.code, systemSummary(row));
    else custom.push(customSummary(row, row.isRequired));
  }
  const orderedSystem = systemFields.map(({ key }) => {
    const field = system.get(key);
    if (!field) throw new DatabaseFailure('query_failed');
    return field;
  });
  const json = JSON.stringify({ systemFields: orderedSystem, customFields: custom });
  if (Buffer.byteLength(json) > listLimit) throw new EntityFailure('field_list_limit_exceeded');
  return json;
}

export async function selectField(client: QueryExecutor, entityId: string, fieldId: string): Promise<Field> {
  const { rows } = await client.query<SummaryRow & {
    nameKey: string; defaultValue: string | null; isMultiline: boolean;
  }>(`
    SELECT f.id, f.code, f.name, f.name_key AS "nameKey", f.is_required AS "isRequired",
           f.default_value AS "defaultValue", f.is_multiline AS "isMultiline"
    FROM crm.entities e
    LEFT JOIN LATERAL (
      SELECT id, system_key AS code, name, name_key, NULL::boolean AS is_required,
             NULL::text AS default_value, NULL::boolean AS is_multiline
      FROM crm.entity_system_fields WHERE entity_id = e.id AND id = $2::uuid
      UNION ALL
      SELECT id, code, name, name_key, is_required, default_value, is_multiline
      FROM crm.entity_custom_fields WHERE entity_id = e.id AND id = $2::uuid
    ) f ON true
    WHERE e.id = $1::uuid`, [entityId, fieldId]);
  const row = rows[0];
  if (!row) throw new EntityFailure('entity_not_found');
  if (!row.id) throw new EntityFailure('field_not_found');
  if (rows.length !== 1) throw new DatabaseFailure('query_failed');
  const { id, code, name, nameKey, isRequired, defaultValue, isMultiline } = row;
  const settings = isRequired === null ? undefined : { isRequired, defaultValue, isMultiline };
  return { id, code, name, nameKey, settings };
}

export async function requireFreeFieldName(client: QueryExecutor, entityId: string, key: string, except: string | null) {
  const { rows: [result] } = await client.query<{ occupied: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM crm.entity_system_fields WHERE entity_id = $1::uuid AND name_key = $2 AND id IS DISTINCT FROM $3::uuid
      UNION ALL
      SELECT 1 FROM crm.entity_custom_fields WHERE entity_id = $1::uuid AND name_key = $2 AND id IS DISTINCT FROM $3::uuid
    ) AS occupied`, [entityId, key, except]);
  if (result.occupied) throw new EntityFailure('field_name_conflict');
}

export async function insertField(client: QueryExecutor, entityId: string, input: FieldCreate): Promise<Field> {
  const { rows: [conflict] } = await client.query<{ occupied: boolean }>(`
    SELECT EXISTS (SELECT 1 FROM crm.entity_custom_fields WHERE entity_id = $1::uuid AND code = $2) AS occupied`,
  [entityId, input.code]);
  if (conflict.occupied) throw new EntityFailure('field_code_conflict');
  await requireFreeFieldName(client, entityId, input.name.nameKey, null);
  let id: string;
  for (;;) {
    id = randomUUID();
    const { rows: [collision] } = await client.query<{ occupied: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM crm.entity_system_fields WHERE entity_id = $1::uuid AND id = $2::uuid
        UNION ALL
        SELECT 1 FROM crm.entity_custom_fields WHERE entity_id = $1::uuid AND id = $2::uuid
      ) AS occupied`, [entityId, id]);
    if (!collision.occupied) break;
  }
  const { name, nameKey } = input.name;
  const { code, isRequired, defaultValue, isMultiline } = input;
  const result = await client.query(`
    INSERT INTO crm.entity_custom_fields (id, entity_id, code, name, name_key, type, is_required, default_value, is_multiline)
    VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'string', $6, $7, $8)`,
  [id, entityId, code, name, nameKey, isRequired, defaultValue, isMultiline]);
  if (result.rowCount !== 1) throw new DatabaseFailure('query_failed');
  return { id, code, name, nameKey, settings: { isRequired, defaultValue, isMultiline } };
}

export async function updateField(client: QueryExecutor, entityId: string, current: Field,
  next: EntityName & { settings?: StringSettings }): Promise<boolean> {
  const values: unknown[] = [entityId, current.id];
  const assignments: string[] = [];
  const set = (column: string, value: unknown) => {
    values.push(value);
    assignments.push(column + ' = $' + values.length);
  };
  if (next.nameKey !== current.nameKey) {
    await requireFreeFieldName(client, entityId, next.nameKey, current.id);
    set('name_key', next.nameKey);
  }
  if (next.name !== current.name) set('name', next.name);
  const previous = current.settings, settings = next.settings;
  const requiredChanged = settings?.isRequired !== previous?.isRequired;
  if (settings && previous) {
    if (requiredChanged) set('is_required', settings.isRequired);
    if (settings.defaultValue !== previous.defaultValue) set('default_value', settings.defaultValue);
    if (settings.isMultiline !== previous.isMultiline) set('is_multiline', settings.isMultiline);
  }
  if (assignments.length) {
    const table = previous ? 'crm.entity_custom_fields' : 'crm.entity_system_fields';
    const result = await client.query('UPDATE ' + table + ' SET ' + assignments.join(', ') +
      ' WHERE entity_id = $1::uuid AND id = $2::uuid', values);
    if (result.rowCount !== 1) throw new DatabaseFailure('query_failed');
  }
  return next.name !== current.name || requiredChanged;
}

export async function deleteField(client: QueryExecutor, entityId: string, field: Field): Promise<void> {
  if (!field.settings) throw new EntityFailure('system_field_delete_forbidden');
  const result = await client.query('DELETE FROM crm.entity_custom_fields WHERE entity_id = $1::uuid AND id = $2::uuid',
    [entityId, field.id]);
  if (result.rowCount !== 1) throw new DatabaseFailure('query_failed');
}
