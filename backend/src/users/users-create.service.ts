import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { performance } from 'node:perf_hooks';
import { AuthFailure } from '../auth/auth-http.js';
import { lockCurrentSession } from '../auth/session-write-check.js';
import type { SessionActor } from '../auth/session-write-check.js';
import { canonicalEmail } from '../database/canonical-email.js';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { FileStorageClient, FileStorageError } from '../file-storage/file-storage.client.js';
import type { UploadAttempt } from '../file-storage/file-storage.client.js';
import { MultipartAvatarError, readAvatarMultipart } from '../file-storage/avatar-multipart.js';
import type { AvatarUpload } from '../file-storage/avatar-multipart.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { requireUsersPermission } from '../permissions/users-permission.js';
import { hashPassword, PasswordWorkBusy } from '../security/password-hash.js';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';
import { invalidUserField, usersCreateFields, validateUsersJson, validateUsersMultipart } from './users-create.dto.js';
import type { CreateUserFields } from './users-create.dto.js';
import { maxUsersJson } from './users-create-http.js';
import type { CreateBody, CreateOperation } from './users-create-http.js';
import { avatarRows, insertAvatar, insertUser, matchesCommittedUser, transactionOutcome, transactionStamp }
  from './users-create.sql.js';
import type { CreateUserResponse, PublishedAvatar, TransactionStamp } from './users-create.sql.js';
import { UsersFailure } from './users-http.js';

type Attempt = {
  userId?: string;
  email?: string;
  upload?: UploadAttempt;
  avatar?: PublishedAvatar;
  publicationStarted?: true;
  published?: true;
  snapshot?: CreateUserResponse;
  stamp?: TransactionStamp;
};

function checkDeadline(operation: CreateOperation, reserve = 0): void {
  operation.signal.throwIfAborted();
  if (performance.now() >= operation.deadline - reserve) throw new UsersFailure('user_create_timeout');
}

function multipartFields(values: Map<string, string>): CreateUserFields {
  try {
    return validateUsersMultipart(values);
  } catch (error) {
    if (error instanceof UsersFailure && error.code === 'validation_failed') {
      const field = error.fields?.[0];
      if (field) throw new MultipartAvatarError('validation_failed', field.field, field.code);
    }
    if (error instanceof UsersFailure && error.code === 'payload_too_large') throw new MultipartAvatarError(error.code);
    throw error;
  }
}

function publicFailure(error: unknown): AuthFailure | UsersFailure {
  if (error instanceof UsersFailure || error instanceof AuthFailure) return error;
  if (error instanceof PasswordWorkBusy) return new AuthFailure('auth_busy', 1);
  if (error instanceof RawJsonFailure) return new UsersFailure(error.code);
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
  if (error instanceof DatabaseFailure) {
    if (error.reason === 'unavailable' || error.reason === 'lock_timeout') return new UsersFailure('users_unavailable');
    if (error.reason === 'commit_unknown') return new UsersFailure('user_create_outcome_unknown');
  }
  return new UsersFailure('user_create_failed');
}

@Injectable()
export class UsersCreateService {
  private readonly logger = new Logger(UsersCreateService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly storage: FileStorageClient,
    private readonly permissions: PermissionEngine,
  ) {}

  async create(
    request: IncomingMessage, input: CreateBody, actor: SessionActor, operation: CreateOperation,
  ): Promise<CreateUserResponse> {
    const attempt: Attempt = {};
    try {
      checkDeadline(operation);
      const { fields, avatar } = await this.read(request, input, operation.signal, attempt);
      checkDeadline(operation);
      const canonical = await canonicalEmail(this.database, fields.email);
      if (!canonical) throw new UsersFailure('user_create_failed');
      if (canonical.length < 3 || canonical.length > 254) invalidUserField('email', 'invalid_length');
      if (!canonical.valid) invalidUserField('email', 'invalid_format');
      attempt.email = canonical.email;
      const userId = randomUUID();
      attempt.userId = userId;
      checkDeadline(operation);
      const hash = await hashPassword(fields.password);
      fields.password = '';
      checkDeadline(operation, 20_000);
      if (avatar) await this.publish(avatar, attempt, operation);

      const email = canonical.email;
      return await this.database.transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL transaction_timeout = '3s'");
        await client.query("SET LOCAL lock_timeout = '1s'");
        requireUsersPermission(this.permissions, 'users:create', await lockCurrentSession(client, actor));
        const snapshot = await insertUser(client, userId, fields, email, hash, !!attempt.avatar);
        if (attempt.avatar) await insertAvatar(client, userId, attempt.avatar);
        attempt.snapshot = snapshot;
        attempt.stamp = await transactionStamp(client);
        return snapshot;
      }, {
        signal: operation.signal,
        beforeBegin: () => checkDeadline(operation, 20_000),
        verifyCommitOnError: true,
        beforeCommit: () => {
          checkDeadline(operation);
          operation.commitSent = true;
        },
      });
    } catch (error) {
      let failure: unknown = error;
      const commitUnknown = error instanceof DatabaseFailure && error.reason === 'commit_unknown';
      if (attempt.upload || commitUnknown) {
        try {
          const confirmed = await this.settle(attempt, commitUnknown, operation.deadline);
          if (confirmed) return confirmed;
          if (commitUnknown) failure = new UsersFailure('users_unavailable');
        } catch (settlementError) {
          failure = settlementError;
        }
      } else if (operation.signal.aborted && !operation.commitSent) {
        failure = operation.signal.reason;
      }
      const result = publicFailure(failure);
      if (result.getStatus() >= 500) {
        this.logger.warn(attempt.upload ? `${result.code} upload=${attempt.upload.id}` : result.code);
      }
      throw result;
    }
  }

  private async read(
    request: IncomingMessage, input: CreateBody, signal: AbortSignal, attempt: Attempt,
  ): Promise<{ fields: CreateUserFields; avatar?: AvatarUpload }> {
    if (input.kind === 'json') return { fields: validateUsersJson(await readRawJson(request, maxUsersJson, signal)) };
    return readAvatarMultipart(request, { ...input, signal }, this.storage, {
      names: usersCreateFields, validateFields: multipartFields,
      partLimit: 18, fileLimit: 2, fieldLimit: 16,
      onUpload: upload => { attempt.upload = upload; },
    });
  }

  private async publish(avatar: AvatarUpload, attempt: Attempt, operation: CreateOperation): Promise<void> {
    const result = await this.storage.prepareAvatar(
      avatar.attempt, avatar.mediaType, avatar.source.sha256, avatar.crop, operation.signal,
    );
    checkDeadline(operation, 20_000);
    attempt.avatar = { id: avatar.attempt.id, ...result };
    attempt.publicationStarted = true;
    try {
      await this.storage.publish(avatar.attempt, result, operation.signal);
    } catch (error) {
      if (!(error instanceof FileStorageError) ||
          !(['storage_timeout', 'storage_unavailable', 'invalid_storage_response'].includes(error.code) ||
            (error.code === 'unexpected_storage_status' && (error.status ?? 0) >= 500))) throw error;
      checkDeadline(operation, 20_000);
      await this.storage.publish(avatar.attempt, result, operation.signal);
    }
    attempt.published = true;
  }

  private async settledRead<T>(
    signal: AbortSignal, check: () => void, operation: (client: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    check();
    return this.database.transaction(async executor => {
      const client: QueryExecutor = {
        query: (sql, values) => {
          check();
          return executor.query(sql, values);
        },
      };
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY');
      await client.query("SET LOCAL transaction_timeout = '3s'");
      return operation(client);
    }, { signal, interruptOnAbort: true, beforeBegin: check, beforeCommit: check });
  }

  private async settle(
    attempt: Attempt, commitUnknown: boolean, requestDeadline: number,
  ): Promise<CreateUserResponse | undefined> {
    const deadline = Math.min(requestDeadline, performance.now() + 15_000);
    // Keep safe reconciliation independent of client disconnect, within the original request budget.
    const budget = new AbortController();
    const { signal } = budget;
    const expire = () => budget.abort(new DOMException('Settlement deadline exceeded', 'TimeoutError'));
    const check = () => {
      if (performance.now() >= deadline) expire();
      signal.throwIfAborted();
    };
    const timer = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now()))).unref();
    let unresolvedCommit = commitUnknown;
    try {
      check();
      const closed = attempt.upload ? await this.storage.cancel(attempt.upload, signal) : undefined;
      check();
      // 'published' is a receipt from the original attempt. A stale epoch alone proves no such ownership.
      const ownsObject = attempt.published || closed === 'published';
      const inconsistent = (closed === 'published' && !attempt.publicationStarted) ||
        (closed === 'canceled' && attempt.published) ||
        (closed === 'expired' && attempt.publicationStarted && !attempt.published);

      if (commitUnknown) {
        const { stamp, snapshot, email, avatar } = attempt;
        if (!stamp || !snapshot || !email || inconsistent) throw new UsersFailure('user_create_outcome_unknown');
        const confirmed = await this.settledRead(signal, check, async client => {
          const outcome = await transactionOutcome(client, stamp);
          if (outcome === 'committed' && await matchesCommittedUser(client, snapshot, email, avatar)) return snapshot;
          if (outcome !== 'aborted') throw new UsersFailure('user_create_outcome_unknown');
          unresolvedCommit = false;
          if (ownsObject && avatar) await this.assertUnbound(client, snapshot.id, avatar.id);
        });
        check();
        if (confirmed) return confirmed;
      }

      if (inconsistent) throw new UsersFailure('avatar_cleanup_unconfirmed');
      if (!ownsObject) return;
      const { avatar, userId } = attempt;
      if (!avatar || !userId) throw new UsersFailure('avatar_cleanup_unconfirmed');
      if (!commitUnknown) await this.settledRead(signal, check, client => this.assertUnbound(client, userId, avatar.id));
      check();
      await this.storage.remove(avatar.id, avatar.sha256, signal);
      check();
    } catch {
      throw new UsersFailure(unresolvedCommit ? 'user_create_outcome_unknown' : 'avatar_cleanup_unconfirmed');
    } finally {
      clearTimeout(timer);
    }
  }

  private async assertUnbound(client: QueryExecutor, userId: string, objectId: string): Promise<void> {
    if ((await avatarRows(client, userId, objectId)).length !== 0) throw new UsersFailure('avatar_cleanup_unconfirmed');
  }
}
