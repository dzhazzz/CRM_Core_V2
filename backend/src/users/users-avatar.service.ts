import { Injectable, Logger } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import type { Readable, Writable } from 'node:stream';
import { AuthFailure } from '../auth/auth-http.js';
import { lockSessionForUser, lockUsersInOrder } from '../auth/session-write-check.js';
import type { SessionActor } from '../auth/session-write-check.js';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { MultipartAvatarError, readAvatarMultipart } from '../file-storage/avatar-multipart.js';
import type { MultipartInput } from '../file-storage/avatar-multipart.js';
import { publishPreparedAvatar } from '../file-storage/avatar-publication.js';
import { FileStorageClient, FileStorageError } from '../file-storage/file-storage.client.js';
import type { UploadAttempt } from '../file-storage/file-storage.client.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { requireUsersPermission } from '../permissions/users-permission.js';
import type { RequestDeadline } from '../security/request-deadline.js';
import { UsersFailure } from './users-http.js';
import type { UsersJsonOperation } from './users-json-http.js';
import { profileUpdatePermission } from './users-profile.service.js';

type StoredAvatar = { id: string; size_bytes: number; sha256: Buffer };
type Avatar = { id: string; sizeBytes: number; sha256: string };
type Attempt = { reservation?: UploadAttempt; file?: Avatar; published?: true };
const avatarTextFields: ReadonlySet<string> = new Set();

function fingerprint(row: StoredAvatar): Avatar {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.id) ||
      !Number.isSafeInteger(row.size_bytes) || row.size_bytes < 1 || row.size_bytes > 1_048_576 ||
      !Buffer.isBuffer(row.sha256) || row.sha256.length !== 32) throw new DatabaseFailure('query_failed');
  return { id: row.id, sizeBytes: row.size_bytes, sha256: row.sha256.toString('hex') };
}

function uploadBudget(operation: UsersJsonOperation): void {
  operation.check();
  // Keep the USERS-02 budget for metadata writes and compensation after an upload.
  if (performance.now() >= operation.deadline - 20_000) throw new UsersFailure('avatar_update_timeout');
}

function cleanupSignal(deadline: number): AbortSignal {
  const remaining = Math.min(15_000, Math.ceil(deadline - performance.now()));
  return remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort();
}

function publicFailure(error: unknown): AuthFailure | UsersFailure {
  if (error instanceof AuthFailure || error instanceof UsersFailure) return error;
  if (error instanceof MultipartAvatarError) {
    return new UsersFailure(error.code, error.field && error.fieldCode
      ? [{ field: error.field, code: error.fieldCode }] : undefined);
  }
  if (error instanceof FileStorageError) {
    if (error.code === 'payload_too_large') return new UsersFailure('payload_too_large');
    if (error.code === 'invalid_avatar' || error.code === 'invalid_avatar_crop') {
      return new UsersFailure('validation_failed', [{
        field: error.code === 'invalid_avatar' ? 'avatar' : 'avatarCropSize', code: 'invalid_format',
      }]);
    }
    return new UsersFailure('avatar_storage_unavailable');
  }
  if (error instanceof DatabaseFailure &&
      ['unavailable', 'lock_timeout', 'deadlock', 'transaction_timeout'].includes(error.reason)) {
    return new UsersFailure('users_unavailable');
  }
  return new UsersFailure('avatar_update_failed');
}

@Injectable()
export class UsersAvatarService {
  private readonly logger = new Logger(UsersAvatarService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly storage: FileStorageClient,
    private readonly permissions: PermissionEngine,
  ) {}

  async download(
    id: string, operation: RequestDeadline, destination: (sizeBytes: number) => Writable,
  ): Promise<void> {
    const { rows: [row] } = await this.database.query<StoredAvatar | { id: null }>(`
      SELECT f.id, f.size_bytes, f.sha256
      FROM crm.users u LEFT JOIN crm.files f ON f.avatar_user_id = u.id WHERE u.id = $1::uuid`, [id], operation)
      .catch(() => { throw new UsersFailure('users_unavailable'); });
    if (!row) throw new UsersFailure('user_not_found');
    if (row.id === null) throw new UsersFailure('avatar_not_found');
    try {
      const avatar = fingerprint(row);
      await this.storage.downloadAvatar(avatar.id, avatar.sizeBytes, destination(avatar.sizeBytes), operation.signal);
    } catch {
      if (!operation.signal.aborted) this.logger.warn('avatar_download_unavailable');
      throw new UsersFailure('avatar_storage_unavailable');
    }
  }

  async update(
    id: string, actor: SessionActor, operation: UsersJsonOperation, upload?: { body: Readable; input: MultipartInput },
  ): Promise<void> {
    const attempt: Attempt = {};
    let replaced: Avatar | undefined;
    try {
      operation.check();
      if (upload) {
        const { avatar } = await readAvatarMultipart(upload.body, { ...upload.input, signal: operation.signal }, this.storage, {
          names: avatarTextFields, avatarRequired: true, partLimit: 7, fileLimit: 2, fieldLimit: 5,
          validateFields: () => undefined,
          onUpload: reservation => { attempt.reservation = reservation; },
        });
        if (!avatar) throw new UsersFailure('avatar_update_failed');
        uploadBudget(operation);
        const prepared = await this.storage.prepareAvatar(
          avatar.attempt, avatar.mediaType, avatar.source.sha256, avatar.crop, operation.signal,
        );
        uploadBudget(operation);
        attempt.file = { id: avatar.attempt.id, ...prepared };
        await publishPreparedAvatar(this.storage, avatar.attempt, prepared, operation.signal, () => uploadBudget(operation));
        attempt.published = true;
      }
      replaced = await this.database.transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL transaction_timeout = '3s'");
        await client.query("SET LOCAL lock_timeout = '1s'");
        const users = await lockUsersInOrder(client, actor.userId, id);
        const role = await lockSessionForUser(client, actor, users.get(actor.userId));
        requireUsersPermission(this.permissions, profileUpdatePermission(actor.userId === id), role);
        if (!users.has(id)) throw new UsersFailure('user_not_found');
        return this.replaceMetadata(client, id, attempt.file);
      }, {
        signal: operation.signal, interruptOnAbort: true, checkDeadline: operation.check,
        beforeBegin: upload ? () => uploadBudget(operation) : undefined, beforeCommit: operation.beforeCommit,
        reportDeadlock: true, handleTransactionTimeout: true,
      });
    } catch (error) {
      if (error instanceof DatabaseFailure && error.reason === 'commit_unknown') {
        this.logger.warn('avatar_update_outcome_unknown');
        throw new UsersFailure('avatar_update_outcome_unknown');
      }
      if (attempt.reservation) await this.compensate(attempt.reservation, attempt, operation.deadline);
      operation.check();
      const failure = publicFailure(error);
      if (failure.getStatus() >= 500) this.logger.warn(failure.code);
      throw failure;
    }
    operation.confirmCommit();
    if (replaced) {
      try {
        await this.storage.remove(replaced.id, replaced.sha256, cleanupSignal(operation.deadline));
      } catch {
        this.logger.warn(`avatar_previous_cleanup_unconfirmed object=${replaced.id}`);
      }
    }
  }

  private async replaceMetadata(client: QueryExecutor, id: string, next?: Avatar): Promise<Avatar | undefined> {
    const { rows } = await client.query<StoredAvatar>(`
      DELETE FROM crm.files WHERE avatar_user_id = $1::uuid RETURNING id, size_bytes, sha256`, [id]);
    if (rows.length > 1) throw new DatabaseFailure('query_failed');
    const previous = rows[0] && fingerprint(rows[0]);
    if (next) {
      if (previous?.id === next.id) throw new DatabaseFailure('query_failed');
      const result = await client.query(`
        INSERT INTO crm.files (id, avatar_user_id, size_bytes, sha256) VALUES ($1, $2, $3, $4)`,
      [next.id, id, next.sizeBytes, Buffer.from(next.sha256, 'hex')]);
      if (result.rowCount !== 1) throw new DatabaseFailure('query_failed');
    }
    return previous;
  }

  private async compensate(reservation: UploadAttempt, attempt: Attempt, deadline: number): Promise<void> {
    const signal = cleanupSignal(deadline);
    const operation = { signal, check: () => signal.throwIfAborted() };
    try {
      const closed = await this.storage.cancel(reservation, signal);
      if (closed === 'canceled' && !attempt.published) return;
      if (closed === 'expired' && !attempt.file) return;
      const file = attempt.file;
      if (!file || closed === 'canceled' || !(attempt.published || closed === 'published')) {
        throw new UsersFailure('avatar_cleanup_unconfirmed');
      }
      // A fresh object can only be bound by this operation. Its write is now known not to have committed.
      const { rows: [row] } = await this.database.query<{ bound: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM crm.files WHERE id = $1::uuid) AS bound', [file.id], operation);
      if (row?.bound !== false) throw new UsersFailure('avatar_cleanup_unconfirmed');
      operation.check();
      await this.storage.remove(file.id, file.sha256, signal);
    } catch {
      this.logger.warn(`avatar_cleanup_unconfirmed object=${reservation.id}`);
      throw new UsersFailure('avatar_cleanup_unconfirmed');
    }
  }
}
