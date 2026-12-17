import { Injectable, Logger } from '@nestjs/common';
import { AuthFailure } from '../auth/auth-http.js';
import { lockCurrentSession } from '../auth/session-write-check.js';
import type { SessionActor } from '../auth/session-write-check.js';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import type { RawRequestOperation } from '../security/raw-http.js';
import { EntityFailure } from './entities-errors.js';
import { requireEntityPermission } from './entities-permission.js';
import { assertEntityUnicodeRuntime } from './entities-validation.js';
import type { EntityChange, EntityCreate, EntityListQuery } from './entities-validation.js';
import { deleteEntity, insertEntity, listEntities, lockEntity, selectEntity, updateEntity } from './entities.sql.js';

@Injectable()
export class EntitiesService {
  private readonly logger = new Logger(EntitiesService.name);

  constructor(private readonly database: DatabaseService, private readonly permissions: PermissionEngine) {
    assertEntityUnicodeRuntime();
  }

  list(input: EntityListQuery, operation: RawRequestOperation) {
    return this.read(operation, client => listEntities(client, input));
  }

  get(id: string, operation: RawRequestOperation) {
    return this.read(operation, client => selectEntity(client, id));
  }

  create(actor: SessionActor, input: EntityCreate, operation: RawRequestOperation) {
    return this.write(actor, operation, client => insertEntity(client, input));
  }

  update(actor: SessionActor, id: string, input: EntityChange, operation: RawRequestOperation) {
    return this.write(actor, operation, async (client, checkSession) => {
      const current = await lockEntity(client, id);
      await checkSession();
      if (!current) throw new EntityFailure('entity_not_found');
      return updateEntity(client, id, current, input);
    });
  }

  delete(actor: SessionActor, id: string, operation: RawRequestOperation) {
    return this.write(actor, operation, async (client, checkSession) => {
      const current = await lockEntity(client, id);
      await checkSession();
      if (!current) throw new EntityFailure('entity_not_found');
      // Checks introduced with dependent objects belong here, after the entity lock.
      const { rows: [existing] } = await client.query<{ present: boolean }>(`
        SELECT EXISTS (SELECT 1 FROM crm.entity_records WHERE entity_id = $1 AND state IN ('live', 'deleted')) AS present`, [id]);
      if (existing.present) throw new EntityFailure('entity_has_records');
      await client.query("DELETE FROM crm.entity_records WHERE entity_id = $1 AND state = 'purged'", [id]);
      await deleteEntity(client, id);
    });
  }

  private async read<T>(operation: RawRequestOperation, read: (client: QueryExecutor) => Promise<T>): Promise<T> {
    try {
      return await read({ query: (sql, values) => this.database.query(sql, values, operation) });
    } catch (error) {
      this.fail(error, operation);
    }
  }

  private async write<T>(actor: SessionActor, operation: RawRequestOperation,
    change: (client: QueryExecutor, checkSession: () => Promise<void>) => Promise<T>): Promise<T> {
    try {
      return await writeEntityTransaction(this.database, this.permissions, actor, operation, change);
    } catch (error) {
      this.fail(error, operation);
    }
  }

  private fail(error: unknown, operation: RawRequestOperation): never {
    if (error instanceof DatabaseFailure && error.reason === 'commit_unknown') {
      this.logger.warn('entity_outcome_unknown');
      throw new EntityFailure('entity_outcome_unknown');
    }
    operation.check();
    if (error instanceof EntityFailure || error instanceof AuthFailure) throw error;
    if (error instanceof DatabaseFailure) {
      const violation = error.uniqueViolation;
      if (violation?.schema === 'crm' && violation.table === 'entities') {
        if (violation.constraint === 'entities_code_uq') throw new EntityFailure('entity_code_conflict');
        if (violation.constraint === 'entities_name_key_uq') throw new EntityFailure('entity_name_conflict');
      }
      if (['unavailable', 'lock_timeout', 'deadlock', 'transaction_timeout'].includes(error.reason)) {
        this.logger.warn('entities_unavailable');
        throw new EntityFailure('entities_unavailable');
      }
    }
    this.logger.warn('entity_operation_failed');
    throw new EntityFailure('entity_operation_failed');
  }
}

export async function writeEntityTransaction<T>(database: DatabaseService, permissions: PermissionEngine,
  actor: SessionActor, operation: RawRequestOperation,
  change: (client: QueryExecutor, checkSession: () => Promise<void>) => Promise<T>): Promise<T> {
  const result = await database.transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await client.query("SET LOCAL lock_timeout = '2s'");
    const checkSession = async () => {
      requireEntityPermission(permissions, await lockCurrentSession(client, actor));
    };
    await checkSession();
    const value = await change(client, checkSession);
    await checkSession();
    return value;
  }, {
    signal: operation.signal, interruptOnAbort: true, checkDeadline: operation.check,
    beforeCommit: operation.beforeCommit, reportDeadlock: true, handleTransactionTimeout: true,
  });
  operation.confirmCommit();
  return result;
}
