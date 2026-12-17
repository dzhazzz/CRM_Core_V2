import { Injectable, Logger } from '@nestjs/common';
import { AuthFailure } from '../auth/auth-http.js';
import { lockSessionForUser } from '../auth/session-write-check.js';
import type { SessionActor } from '../auth/session-write-check.js';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import type { RawRequestOperation } from '../security/raw-http.js';
import { EntityFailure } from './entities-errors.js';
import { requireEntityPermission } from './entities-permission.js';
import { lockEntity } from './entities.sql.js';
import { bufferRecordList, serializeRecordResult } from './records-serialization.js';
import { changeAssignees, insertRecord, lockRecord, lockRecordUsers, openRecordResult,
  recordAssigneeIds, recordFields, updateRecord } from './records.sql.js';
import { resolveRecordValues } from './records-validation.js';
import type { RecordChange, RecordListQuery } from './records-validation.js';

@Injectable()
export class RecordsService {
  private readonly logger = new Logger(RecordsService.name);

  constructor(private readonly database: DatabaseService, private readonly permissions: PermissionEngine) {}

  async list(entity: string, query: RecordListQuery, operation: RawRequestOperation) {
    try {
      return await this.database.transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY');
        await openRecordResult(client, entity, undefined, query);
        return bufferRecordList(client, operation, query.pageSize);
      }, this.options(operation));
    } catch (error) {
      this.fail(error, operation);
    }
  }

  async get(entity: string, id: number, operation: RawRequestOperation, write: (chunk: string) => Promise<void>) {
    try {
      await this.database.transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY');
        await openRecordResult(client, entity, id);
        await serializeRecordResult(client, operation, undefined, write);
      }, this.options(operation));
    } catch (error) {
      this.fail(error, operation);
    }
  }

  async save(actor: SessionActor, entity: string, id: number | undefined, input: RecordChange, operation: RawRequestOperation,
    startResponse: (id: number) => void, write: (chunk: string) => Promise<void>) {
    const requested = input.assignees ?? (id === undefined ? [actor.userId] : undefined);
    let confirmed = false;
    try {
      await this.database.transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL lock_timeout = '2s'");
        const users = await lockRecordUsers(client, [...new Set([actor.userId, ...(requested ?? [])])]);
        const checkSession = async () => {
          const role = await lockSessionForUser(client, actor, users.get(actor.userId));
          requireEntityPermission(this.permissions, role, 'records:manage');
        };
        await checkSession();
        const parent = await lockEntity(client, entity);
        await checkSession();
        if (!parent) throw new EntityFailure('entity_not_found');
        const previous = id === undefined ? undefined : await lockRecord(client, entity, id);
        const oldAssignees = id === undefined || !requested ? new Set<string>() : await recordAssigneeIds(client, entity, id);
        const nextAssignees = new Set(requested);
        const add = [...nextAssignees].filter(user => !oldAssignees.has(user));
        if (add.some(user => users.get(user)?.status !== 'active')) throw new EntityFailure('validation_failed');
        const remove = [...oldAssignees].filter(user => !nextAssignees.has(user));
        const fields = recordFields(client, entity, id === undefined, [...input.values.keys()]);
        const { values, changed } = await resolveRecordValues(fields, input.values, previous, !!(add.length || remove.length));
        const recordId = id ?? await insertRecord(client, entity, actor.userId, values);
        if (id !== undefined && changed) await updateRecord(client, entity, recordId, actor.userId, values);
        await changeAssignees(client, entity, recordId, add, remove);
        // PostgreSQL retains the response snapshot across COMMIT and can spill it to disk.
        // Fetch it in batches after commit without holding the mutation's row locks.
        await openRecordResult(client, entity, recordId, undefined, true);
        await checkSession();
        return recordId;
      }, { ...this.options(operation), beforeCommit: operation.beforeCommit }, async (client, recordId) => {
        confirmed = true;
        operation.confirmCommit();
        startResponse(recordId);
        await serializeRecordResult(client, operation, undefined, write);
      });
    } catch (error) {
      if (confirmed) {
        this.logger.warn('record_response_interrupted');
        throw new EntityFailure('record_outcome_unknown');
      }
      this.fail(error, operation);
    }
  }

  private options(operation: RawRequestOperation) {
    return {
      signal: operation.signal, interruptOnAbort: true, checkDeadline: operation.check,
      reportDeadlock: true, handleTransactionTimeout: true,
    } as const;
  }

  private fail(error: unknown, operation: RawRequestOperation): never {
    if (error instanceof DatabaseFailure && error.reason === 'commit_unknown') {
      this.logger.warn('record_outcome_unknown');
      throw new EntityFailure('record_outcome_unknown');
    }
    operation.check();
    if (error instanceof EntityFailure || error instanceof AuthFailure) throw error;
    this.logger.warn('records_unavailable');
    throw new EntityFailure('records_unavailable');
  }
}
