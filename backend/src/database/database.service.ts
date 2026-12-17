import { Inject, Injectable, Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { DATABASE_CONFIG } from '../config/config.module.js';
import type { DatabaseConfig } from '../config/configuration.js';
import type { RequestDeadline } from '../security/request-deadline.js';

export interface QueryExecutor {
  query<Row extends QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<QueryResult<Row>>;
}

export interface TransactionOptions {
  signal?: AbortSignal;
  beforeBegin?: () => void;
  beforeCommit?: () => void;
  // Interrupt PostgreSQL I/O by discarding the lease. A sent COMMIT can be uncertain.
  interruptOnAbort?: true;
  checkDeadline?: () => void;
  reportDeadlock?: true;
  handleTransactionTimeout?: true;
  // Callers recording an XID can demand independent confirmation of any failed COMMIT.
  verifyCommitOnError?: true;
}

type Failure = 'unavailable' | 'query_failed' | 'lock_timeout' | 'deadlock' | 'statement_timeout' | 'transaction_timeout' | 'commit_unknown' | 'startup_timeout' |
  'startup_authentication' | 'startup_database_missing' | 'startup_rejected' |
  'startup_schema_unavailable' | 'startup_schema_incompatible' |
  'startup_installation_invalid' | 'startup_schema_check_failed' | 'shutdown_timeout';

const REQUIRED_SCHEMA_VERSION = 10;

function isUuid(value: unknown): boolean {
  return typeof value === 'string' && value.length === 36 &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}

type UniqueViolation = Readonly<{ sqlState: '23505'; schema: string; table: string; constraint: string }>;

export class DatabaseFailure extends Error {
  constructor(readonly reason: Failure, readonly uniqueViolation?: UniqueViolation) {
    super(`PostgreSQL: ${reason}`);
  }
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error &&
    typeof error.code === 'string' ? error.code : '';
}

function uniqueViolation(error: unknown): UniqueViolation | undefined {
  if (errorCode(error) !== '23505' || typeof error !== 'object' || error === null) return;
  const { schema, table, constraint } = error as Record<string, unknown>;
  if (typeof schema !== 'string' || typeof table !== 'string' || typeof constraint !== 'string') return;
  if ([schema, table, constraint].some(name => !/^[a-z_][a-z0-9_]{0,62}$/.test(name))) return;
  return { sqlState: '23505', schema, table, constraint };
}

function isTemporary(error: unknown): boolean {
  const code = errorCode(error);
  return code.startsWith('08') || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
    'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
    '57P01', '57P02', '57P03', '53300'].includes(code) ||
    (error instanceof Error && /^(Connection terminated|Client has encountered a connection error|timeout exceeded when trying to connect|Query read timeout)/i.test(error.message));
}

function withSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

@Injectable()
export class DatabaseService implements QueryExecutor {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: Pool;
  private readonly leased = new Map<PoolClient, () => void>();
  private readonly stopping = new AbortController();
  private closePromise?: Promise<void>;

  constructor(@Inject(DATABASE_CONFIG) private readonly config: DatabaseConfig) {
    const { startupTimeoutMillis: _startupTimeout, ...poolConfig } = config;
    this.pool = new Pool({ ...poolConfig, ssl: false });
    this.pool.on('error', () => this.logger.warn('PostgreSQL idle connection lost'));
  }

  async verifyStartup(): Promise<void> {
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(this.config.startupTimeoutMillis)]);
    try {
      await withSignal(this.probeUntilConnected(signal), signal);
    } catch (error) {
      if (signal.aborted) throw new DatabaseFailure('startup_timeout');
      if (error instanceof DatabaseFailure) throw error;
      const code = errorCode(error);
      if (code.startsWith('28')) throw new DatabaseFailure('startup_authentication');
      if (code === '3D000') throw new DatabaseFailure('startup_database_missing');
      throw new DatabaseFailure('startup_rejected');
    }
  }

  private async probeUntilConnected(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const client = await this.acquire();
        const abort = () => this.release(client, true);
        signal.addEventListener('abort', abort, { once: true });
        let destroy = false;
        try {
          signal.throwIfAborted();
          await client.query('SELECT 1');
          await this.verifySchema(client, signal);
          return;
        } catch (error) {
          destroy = isTemporary(error);
          throw error;
        } finally {
          signal.removeEventListener('abort', abort);
          this.release(client, destroy || signal.aborted);
        }
      } catch (error) {
        if (!isTemporary(error)) throw error;
        await delay(250, undefined, { signal });
      }
    }
    signal.throwIfAborted();
  }

  private async verifySchema(client: PoolClient, signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      const version = await client.query<{ version: unknown }>('SELECT version FROM crm.schema_version');
      if (version.rows.length !== 1 || version.rows[0]?.version !== REQUIRED_SCHEMA_VERSION) {
        throw new DatabaseFailure('startup_schema_incompatible');
      }

      signal.throwIfAborted();
      const state = await client.query<{
        id: unknown;
        first_admin_user_id: unknown;
        company_id: unknown;
        completed_at: unknown;
      }>('SELECT id, first_admin_user_id, company_id, completed_at FROM crm.installation_state WHERE id = 1');
      const row = state.rows[0];
      if (state.rows.length !== 1 || row?.id !== 1) {
        throw new DatabaseFailure('startup_installation_invalid');
      }
      const { first_admin_user_id: adminId, company_id: companyId, completed_at: completedAt } = row;
      const unfinished = adminId === null && companyId === null && completedAt === null;
      const finished = isUuid(adminId) && isUuid(companyId) &&
        completedAt instanceof Date && Number.isFinite(completedAt.getTime());
      if (!unfinished && !finished) throw new DatabaseFailure('startup_installation_invalid');
    } catch (error) {
      if (signal.aborted || error instanceof DatabaseFailure || isTemporary(error)) throw error;
      if (['3F000', '42P01', '42501'].includes(errorCode(error))) {
        throw new DatabaseFailure('startup_schema_unavailable');
      }
      throw new DatabaseFailure('startup_schema_check_failed');
    }
  }

  async query<Row extends QueryResultRow>(
    sql: string, values: readonly unknown[] = [], deadline?: RequestDeadline,
  ): Promise<QueryResult<Row>> {
    deadline?.check();
    let client: PoolClient;
    try {
      client = await this.checkout(deadline?.signal);
    } catch {
      deadline?.check();
      throw new DatabaseFailure('unavailable');
    }
    let destroy = false;
    const interrupt = () => this.release(client, true);
    deadline?.signal.addEventListener('abort', interrupt, { once: true });
    try {
      deadline?.check();
      deadline?.signal.throwIfAborted();
      const query = client.query<Row>(sql, [...values]);
      const result = await (deadline ? withSignal(query, deadline.signal) : query);
      deadline?.check();
      return result;
    } catch (error) {
      destroy = isTemporary(error) || this.stopping.signal.aborted || deadline?.signal.aborted === true;
      deadline?.check();
      throw new DatabaseFailure(destroy ? 'unavailable' : errorCode(error) === '57014' ? 'statement_timeout' : 'query_failed');
    } finally {
      deadline?.signal.removeEventListener('abort', interrupt);
      this.release(client, destroy);
    }
  }

  async transaction<T>(
    operation: (client: QueryExecutor) => Promise<T>,
    options: TransactionOptions = {},
    afterCommit?: (client: QueryExecutor, result: T) => Promise<void>,
  ): Promise<T> {
    const interruptSignal = options.interruptOnAbort ? options.signal : undefined;
    options.checkDeadline?.();
    let client: PoolClient;
    try {
      client = await this.checkout(interruptSignal);
    } catch {
      options.checkDeadline?.();
      interruptSignal?.throwIfAborted();
      throw new DatabaseFailure('unavailable');
    }
    let destroy = false;
    let beginning = false;
    let began = false;
    let committing = false;
    let committed = false;
    let active = true;
    let queryFailure: DatabaseFailure | undefined;
    const interrupt = () => {
      active = false;
      this.release(client, true);
    };
    const execute = async <Row extends QueryResultRow>(
      sql: string, values?: readonly unknown[], beforeSend?: () => void,
    ) => {
      options.checkDeadline?.();
      interruptSignal?.throwIfAborted();
      beforeSend?.();
      const query = client.query<Row>(sql, values && [...values]);
      const result = await (interruptSignal ? withSignal(query, interruptSignal) : query);
      interruptSignal?.throwIfAborted();
      return result;
    };
    interruptSignal?.addEventListener('abort', interrupt, { once: true });
    try {
      options.signal?.throwIfAborted();
      options.beforeBegin?.();
      beginning = true;
      await execute('BEGIN');
      began = true;
      const executor: QueryExecutor = {
        query: async <Row extends QueryResultRow>(sql: string, values: readonly unknown[] = []) => {
          if (!active || queryFailure) throw queryFailure ?? new DatabaseFailure('query_failed');
          options.signal?.throwIfAborted();
          try {
            return await execute<Row>(sql, values);
          } catch (error) {
            const code = errorCode(error);
            const transactionTimedOut = options.handleTransactionTimeout && code === '25P04';
            destroy ||= transactionTimedOut || isTemporary(error);
            const reason = code === '55P03' ? 'lock_timeout' : code === '57014' ? 'statement_timeout' :
              code === '40P01' && options.reportDeadlock ? 'deadlock' : 'query_failed';
            queryFailure = new DatabaseFailure(transactionTimedOut ? 'transaction_timeout' :
              destroy ? 'unavailable' : reason, uniqueViolation(error));
            throw queryFailure;
          }
        },
      };
      const result = await operation(executor);
      if (queryFailure) throw queryFailure;
      // Cancellation is checked before sending COMMIT. Once sent, its outcome must be resolved separately.
      options.signal?.throwIfAborted();
      active = false;
      const commit = await execute('COMMIT', undefined, () => {
        options.beforeCommit?.();
        committing = true;
      });
      if (commit.command !== 'COMMIT') throw new DatabaseFailure('query_failed');
      committed = true;
      if (afterCommit) {
        active = true;
        await afterCommit(executor, result);
      }
      return result;
    } catch (error) {
      active = false;
      // Discard the lease if a held cursor could not be closed after COMMIT.
      if (committed) {
        destroy = true;
        throw error;
      }
      destroy ||= interruptSignal?.aborted === true;
      if (!beginning) throw error;
      const code = errorCode(error);
      const transactionTimedOut = options.handleTransactionTimeout && code === '25P04';
      const lost = transactionTimedOut || isTemporary(error);
      const deadlock = options.reportDeadlock && code === '40P01';
      const uncertainCommit = committing && (options.verifyCommitOnError ||
        (!(error instanceof DatabaseFailure) && (lost || code === '40003' || !/^[0-9A-Z]{5}$/.test(code))));
      destroy ||= lost || uncertainCommit;
      if (began && !destroy) {
        try {
          await execute('ROLLBACK');
        } catch {
          destroy = true;
        }
      }
      if (uncertainCommit) throw new DatabaseFailure('commit_unknown');
      if (transactionTimedOut) throw new DatabaseFailure('transaction_timeout');
      if (lost) throw new DatabaseFailure('unavailable');
      if (deadlock) throw new DatabaseFailure('deadlock');
      if (!began || committing) throw new DatabaseFailure('query_failed');
      throw error;
    } finally {
      active = false;
      interruptSignal?.removeEventListener('abort', interrupt);
      this.release(client, destroy);
    }
  }

  private async checkout(signal?: AbortSignal): Promise<PoolClient> {
    const pending = this.acquire(signal);
    if (!signal) return pending;
    try {
      return await withSignal(pending, signal);
    } catch (error) {
      // Cancellation may win after acquire registered a lease but before it was delivered.
      if (signal.aborted) void pending.then(client => this.release(client, false), () => {});
      throw error;
    }
  }

  private async acquire(signal?: AbortSignal): Promise<PoolClient> {
    this.stopping.signal.throwIfAborted();
    signal?.throwIfAborted();
    const client = await this.pool.connect();
    if (this.stopping.signal.aborted) {
      client.release(true);
      this.stopping.signal.throwIfAborted();
    }
    // The pool owns pending checkouts. Return a late lease before it can run any SQL.
    if (signal?.aborted) {
      client.release();
      signal.throwIfAborted();
    }
    const discard = () => {
      this.logger.warn('PostgreSQL checked-out connection lost');
      this.release(client, true);
    };
    this.leased.set(client, discard);
    client.on('error', discard);
    return client;
  }

  private release(client: PoolClient, destroy: boolean): void {
    const discard = this.leased.get(client);
    if (discard) {
      this.leased.delete(client);
      client.removeListener('error', discard);
      client.release(destroy);
    }
  }

  close(): Promise<void> {
    this.closePromise ??= this.closePool();
    return this.closePromise;
  }

  private async closePool(): Promise<void> {
    this.stopping.abort(new DatabaseFailure('unavailable'));
    const end = this.pool.end();
    try {
      await withSignal(end, AbortSignal.timeout(2000));
    } catch {
      for (const client of this.leased.keys()) this.release(client, true);
      try {
        await withSignal(end, AbortSignal.timeout(500));
      } catch {
        throw new DatabaseFailure('shutdown_timeout');
      }
    }
  }
}
