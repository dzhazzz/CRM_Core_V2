import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor, TransactionOptions } from '../database/database.service.js';
import { FileStorageClient, FileStorageError } from '../file-storage/file-storage.client.js';
import type { FileFingerprint, UploadAttempt } from '../file-storage/file-storage.client.js';
import { SetupFailure } from './initial-setup-http.js';
import { MultipartSetupError, readSetupMultipart, SetupUploadCleanupError } from './initial-setup-multipart.js';
import type { MultipartInput, SetupFields } from './initial-setup-multipart.js';
import { setupOptions } from './initial-setup-options.js';
import { hashSetupPassword } from './password-hash.js';

type CompletedSetup = { firstAdminId: string; companyId: string };
type SetupAttempt = CompletedSetup & {
  upload?: UploadAttempt;
  file?: FileFingerprint;
  uploadClosed?: boolean;
  commitUnknown?: boolean;
};
type Outcome = 'own' | 'other' | 'open';
type FileRow = { id: string; avatar_user_id: string; media_type: string; size_bytes: number; sha256: Buffer };
const stateQuery = 'SELECT id, first_admin_user_id, company_id, completed_at FROM crm.installation_state WHERE id = 1';

function checkDeadline(deadline: number): void {
  if (performance.now() >= deadline) throw new SetupFailure('request_timeout');
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}

async function readState(database: QueryExecutor, lock = false): Promise<CompletedSetup | null> {
  const { rows } = await database.query(lock ? `${stateQuery} FOR UPDATE` : stateQuery);
  const row = rows[0];
  if (rows.length !== 1 || row?.id !== 1) throw new SetupFailure('setup_state_invalid');
  const { first_admin_user_id: firstAdminId, company_id: companyId, completed_at: completedAt } = row;
  if (firstAdminId === null && companyId === null && completedAt === null) return null;
  if (isUuid(firstAdminId) && isUuid(companyId) && completedAt instanceof Date &&
      Number.isFinite(completedAt.getTime())) return { firstAdminId, companyId };
  throw new SetupFailure('setup_state_invalid');
}

async function writeOne(client: QueryExecutor, sql: string, values: readonly unknown[]): Promise<void> {
  const { rowCount } = await client.query(sql, values);
  if (rowCount !== 1) throw new SetupFailure('setup_failed');
}

@Injectable()
export class InitialSetupService implements OnApplicationShutdown {
  private readonly logger = new Logger(InitialSetupService.name);
  private running = false;
  private pending?: SetupAttempt;

  constructor(private readonly database: DatabaseService, private readonly storage: FileStorageClient) {}

  onApplicationShutdown(): void {
    this.storage.close();
  }

  async status(): Promise<{ completed: boolean }> {
    return { completed: (await readState(this.database)) !== null };
  }

  async options(): Promise<typeof setupOptions> {
    if (await readState(this.database)) throw new SetupFailure('setup_completed');
    return setupOptions;
  }

  async complete(
    body: Readable, multipart: MultipartInput, signal: AbortSignal, responseDeadline: number,
  ): Promise<{ completed: true }> {
    if (this.running) throw new SetupFailure('setup_busy');
    this.running = true;
    try {
      if (this.pending) {
        // A later POST can reconcile a previous operation, but cannot start a second write.
        const outcome = await this.settle(this.pending);
        throw new SetupFailure(outcome === 'open' ? 'setup_busy' : 'setup_completed');
      }
      const initialized = await this.withInstallationLock(async (_client, state) => state, { signal });
      if (initialized) throw new SetupFailure('setup_completed');
      return await this.initialize(body, multipart, signal, responseDeadline);
    } finally {
      this.running = false;
    }
  }

  private async initialize(
    body: Readable, multipart: MultipartInput, signal: AbortSignal, responseDeadline: number,
  ): Promise<{ completed: true }> {
    const attempt: SetupAttempt = { firstAdminId: randomUUID(), companyId: randomUUID() };
    try {
      const { fields, avatar } = await readSetupMultipart(body, { ...multipart, signal }, this.storage);
      attempt.upload = avatar?.attempt;
      signal.throwIfAborted();
      const email = await this.canonicalEmail(fields.email);
      signal.throwIfAborted();
      const hash = await hashSetupPassword(fields.password);
      signal.throwIfAborted();
      if (avatar) {
        const file = await this.storage.prepareAvatar(avatar.attempt, avatar.mediaType, avatar.source.sha256, avatar.crop, signal);
        signal.throwIfAborted();
        // A failed HTTP response can still follow a successful rename in File Storage.
        attempt.file = file;
        await this.publish(avatar.attempt, file, signal);
      }
      await this.withInstallationLock(async (client, state) => {
        if (state) throw new SetupFailure('setup_completed');
        await this.writeInstallation(client, attempt, fields, email, hash);
      }, {
        signal,
        beforeBegin: () => checkDeadline(responseDeadline - 20_000),
        beforeCommit: () => checkDeadline(responseDeadline),
      });
      return { completed: true };
    } catch (error) {
      if (error instanceof SetupUploadCleanupError) attempt.upload = error.attempt;
      attempt.commitUnknown = error instanceof DatabaseFailure && error.reason === 'commit_unknown';
      if (attempt.upload || attempt.commitUnknown) {
        this.pending = attempt;
        const outcome = await this.settle(attempt);
        if (outcome === 'own') return { completed: true };
        if (outcome === 'other') throw new SetupFailure('setup_completed');
      }
      if (attempt.commitUnknown) throw new SetupFailure('setup_outcome_unknown');
      if (signal.aborted) throw signal.reason;
      throw error;
    }
  }

  private async canonicalEmail(rawEmail: string): Promise<string> {
    // Same PostgreSQL expression as users_email_check. crm_app needs no new object privilege.
    const { rows: [row] } = await this.database.query<{ email: string; length: number }>(`
      SELECT email, char_length(email) AS length FROM (
        SELECT normalize(lower(normalize($1::text, NFC) COLLATE pg_catalog."und-x-icu"), NFC)
          COLLATE pg_catalog."C" AS email
      ) AS canonical`, [rawEmail]);
    if (!row) throw new SetupFailure('setup_failed');
    if (row.length < 3 || row.length > 254) {
      throw new SetupFailure('validation_failed', [{ field: 'email', code: 'invalid_length' }]);
    }
    return row.email;
  }

  private async publish(upload: UploadAttempt, file: FileFingerprint, signal: AbortSignal): Promise<void> {
    try {
      await this.storage.publish(upload, file, signal);
    } catch (error) {
      if (signal.aborted || !(error instanceof FileStorageError) ||
          !(['storage_timeout', 'storage_unavailable', 'invalid_storage_response'].includes(error.code) ||
            (error.code === 'unexpected_storage_status' && (error.status ?? 0) >= 500))) throw error;
      // Only retry the same live attempt with the same fingerprint.
      await this.storage.publish(upload, file, signal);
    }
  }

  private async writeInstallation(
    client: QueryExecutor, attempt: SetupAttempt, fields: SetupFields, email: string, hash: string,
  ): Promise<void> {
    await writeOne(client, `INSERT INTO crm.users (
      id, login, last_name, first_name, middle_name, email, position, phone, telegram, whatsapp, max, password_hash, role
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'client_admin')`,
    [attempt.firstAdminId, fields.login, fields.lastName, fields.firstName, fields.middleName, email,
      fields.position, fields.phone, fields.telegram, fields.whatsapp, fields.max, hash]);
    await writeOne(client, 'INSERT INTO crm.company (id, name) VALUES ($1, $2)', [attempt.companyId, fields.companyName]);
    await writeOne(client, `INSERT INTO crm.settings (company_id, language_tag, base_currency, time_zone)
      VALUES ($1, $2, $3, $4)`, [attempt.companyId, fields.language, fields.baseCurrency, fields.timeZone]);
    if (attempt.file && attempt.upload) {
      await writeOne(client, `INSERT INTO crm.files (id, avatar_user_id, size_bytes, sha256)
        VALUES ($1, $2, $3, $4)`,
      [attempt.upload.id, attempt.firstAdminId, attempt.file.sizeBytes, Buffer.from(attempt.file.sha256, 'hex')]);
    }
    await writeOne(client, `UPDATE crm.installation_state SET first_admin_user_id = $1, company_id = $2
      WHERE id = 1 AND completed_at IS NULL`, [attempt.firstAdminId, attempt.companyId]);
  }

  private withInstallationLock<T>(
    operation: (client: QueryExecutor, state: CompletedSetup | null) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    return this.database.transaction(async client => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await client.query("SET LOCAL transaction_timeout = '3s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      return operation(client, await readState(client, true));
    }, options);
  }

  private async settle(attempt: SetupAttempt): Promise<Outcome> {
    try {
      if (attempt.upload && !attempt.uploadClosed) {
        const result = await this.storage.cancel(attempt.upload);
        if (result === 'published' && !attempt.file) throw new SetupFailure('setup_outcome_unknown');
        attempt.uploadClosed = true;
      }
      const outcome = attempt.file || attempt.commitUnknown
        ? await this.withInstallationLock((client, state) => this.reconcile(client, state, attempt))
        : 'open';
      if (outcome !== 'own' && attempt.upload && attempt.file) {
        await this.storage.remove(attempt.upload.id, attempt.file.sha256);
      }
      this.pending = undefined;
      return outcome;
    } catch {
      this.logger.warn(attempt.upload ? `setup_outcome_unknown upload=${attempt.upload.id}` : 'setup_outcome_unknown');
      throw new SetupFailure('setup_outcome_unknown');
    }
  }

  private async reconcile(client: QueryExecutor, state: CompletedSetup | null, attempt: SetupAttempt): Promise<Outcome> {
    const own = state?.firstAdminId === attempt.firstAdminId && state.companyId === attempt.companyId;
    if (state && !own &&
        (state.firstAdminId === attempt.firstAdminId || state.companyId === attempt.companyId)) {
      throw new SetupFailure('setup_outcome_unknown');
    }
    if (attempt.upload && attempt.file) {
      const { rows } = await client.query<FileRow>(`SELECT id, avatar_user_id, media_type, size_bytes, sha256
        FROM crm.files WHERE id = $1 OR avatar_user_id = $2`, [attempt.upload.id, attempt.firstAdminId]);
      const found = rows[0];
      if (own ? rows.length !== 1 || found.id !== attempt.upload.id ||
          found.avatar_user_id !== attempt.firstAdminId || found.media_type !== 'image/webp' ||
          found.size_bytes !== attempt.file.sizeBytes || !Buffer.isBuffer(found.sha256) ||
          found.sha256.toString('hex') !== attempt.file.sha256 : rows.length !== 0) {
        throw new SetupFailure('setup_outcome_unknown');
      }
    }
    return own ? 'own' : state ? 'other' : 'open';
  }
}
