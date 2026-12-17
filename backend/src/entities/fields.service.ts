import { Injectable, Logger } from '@nestjs/common';
import { AuthFailure } from '../auth/auth-http.js';
import type { SessionActor } from '../auth/session-write-check.js';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import type { RawRequestOperation } from '../security/raw-http.js';
import { EntityFailure } from './entities-errors.js';
import { writeEntityTransaction } from './entities.service.js';
import { lockEntity } from './entities.sql.js';
import { deleteField, fieldDetail, insertField, selectField, serializeFieldList, updateField } from './fields.sql.js';
import { resolveFieldPatch } from './fields-validation.js';
import type { FieldCreate } from './fields-validation.js';

@Injectable()
export class FieldsService {
  private readonly logger = new Logger(FieldsService.name);

  constructor(private readonly database: DatabaseService, private readonly permissions: PermissionEngine) {}

  list(entityId: string, operation: RawRequestOperation) {
    return this.read(operation, client => serializeFieldList(client, entityId));
  }

  get(entityId: string, fieldId: string, operation: RawRequestOperation) {
    return this.read(operation, async client => fieldDetail(await selectField(client, entityId, fieldId)));
  }

  create(actor: SessionActor, entityId: string, input: FieldCreate, operation: RawRequestOperation) {
    return this.write(actor, entityId, operation, async client => {
      const field = await insertField(client, entityId, input);
      await serializeFieldList(client, entityId);
      return fieldDetail(field);
    });
  }

  update(actor: SessionActor, entityId: string, fieldId: string, input: Record<string, unknown>, operation: RawRequestOperation) {
    return this.write(actor, entityId, operation, async client => {
      const current = await selectField(client, entityId, fieldId);
      const next = resolveFieldPatch(input, current);
      if (current.settings?.isMultiline && next.settings?.isMultiline === false) {
        const { rows: [conflict] } = await client.query<{ present: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM crm.entity_records
            WHERE entity_id = $1 AND state IN ('live', 'deleted')
              AND (field_values ->> $2::text) ~ $3
          ) AS present`, [entityId, fieldId, '[\r\n\u2028\u2029]']);
        if (conflict.present) throw new EntityFailure('field_multiline_conflict');
      }
      if (await updateField(client, entityId, current, next)) await serializeFieldList(client, entityId);
      return fieldDetail({ ...current, ...next });
    });
  }

  delete(actor: SessionActor, entityId: string, fieldId: string, operation: RawRequestOperation) {
    return this.write(actor, entityId, operation, async client => {
      const field = await selectField(client, entityId, fieldId);
      if (!field.settings) throw new EntityFailure('system_field_delete_forbidden');
      await client.query(`
        UPDATE crm.entity_records SET field_values = field_values - $2::text
        WHERE entity_id = $1 AND state IN ('live', 'deleted') AND field_values ? $2::text`, [entityId, fieldId]);
      await deleteField(client, entityId, field);
    });
  }

  private async read<T>(operation: RawRequestOperation, read: (client: QueryExecutor) => Promise<T>): Promise<T> {
    try {
      const result = await read({ query: (sql, values) => this.database.query(sql, values, operation) });
      operation.check();
      return result;
    } catch (error) {
      this.fail(error, operation);
    }
  }

  private async write<T>(actor: SessionActor, entityId: string, operation: RawRequestOperation,
    change: (client: QueryExecutor) => Promise<T>): Promise<T> {
    try {
      return await writeEntityTransaction(this.database, this.permissions, actor, operation, async (client, checkSession) => {
        const entity = await lockEntity(client, entityId);
        await checkSession();
        if (!entity) throw new EntityFailure('entity_not_found');
        return change(client);
      });
    } catch (error) {
      this.fail(error, operation);
    }
  }

  private fail(error: unknown, operation: RawRequestOperation): never {
    if (error instanceof DatabaseFailure && error.reason === 'commit_unknown') {
      this.logger.warn('field_outcome_unknown');
      throw new EntityFailure('field_outcome_unknown');
    }
    operation.check();
    if (error instanceof EntityFailure || error instanceof AuthFailure) throw error;
    if (error instanceof DatabaseFailure) {
      const violation = error.uniqueViolation;
      if (violation?.schema === 'crm') {
        if (violation.table === 'entity_custom_fields' && violation.constraint === 'entity_custom_fields_entity_code_uq') {
          throw new EntityFailure('field_code_conflict');
        }
        if ((violation.table === 'entity_custom_fields' && violation.constraint === 'entity_custom_fields_entity_name_key_uq') ||
            (violation.table === 'entity_system_fields' && violation.constraint === 'entity_system_fields_entity_name_key_uq')) {
          throw new EntityFailure('field_name_conflict');
        }
      }
      if (['unavailable', 'lock_timeout', 'deadlock', 'statement_timeout', 'transaction_timeout'].includes(error.reason)) {
        this.logger.warn('fields_unavailable');
        throw new EntityFailure('fields_unavailable');
      }
    }
    this.logger.warn('field_operation_failed');
    throw new EntityFailure('field_operation_failed');
  }
}
