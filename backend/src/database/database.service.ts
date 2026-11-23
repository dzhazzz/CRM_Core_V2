import { Inject, Injectable, Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { DATABASE_CONFIG } from '../config/config.module.js';
import type { DatabaseConfig } from '../config/configuration.js';

export interface QueryExecutor {
  query<Row extends QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<QueryResult<Row>>;
}

type Failure = 'unavailable' | 'query_failed' | 'commit_unknown' | 'startup_timeout' |
  'startup_authentication' | 'startup_database_missing' | 'startup_rejected' | 'shutdown_timeout';

export class DatabaseFailure extends Error {
  constructor(readonly reason: Failure) {
    super(`PostgreSQL: ${reason}`);
  }
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error &&
    typeof error.code === 'string' ? error.code : '';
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

  async query<Row extends QueryResultRow>(sql: string, values: readonly unknown[] = []): Promise<QueryResult<Row>> {
    let client: PoolClient;
    try {
      client = await this.acquire();
    } catch {
      throw new DatabaseFailure('unavailable');
    }
    let destroy = false;
    try {
      return await client.query<Row>(sql, [...values]);
    } catch (error) {
      destroy = isTemporary(error) || this.stopping.signal.aborted;
      throw new DatabaseFailure(destroy ? 'unavailable' : 'query_failed');
    } finally {
      this.release(client, destroy);
    }
  }

  async transaction<T>(operation: (client: QueryExecutor) => Promise<T>): Promise<T> {
    let client: PoolClient;
    try {
      client = await this.acquire();
    } catch {
      throw new DatabaseFailure('unavailable');
    }
    let destroy = false;
    let began = false;
    let committing = false;
    let active = true;
    let queryFailure: DatabaseFailure | undefined;
    try {
      await client.query('BEGIN');
      began = true;
      const result = await operation({
        query: async <Row extends QueryResultRow>(sql: string, values: readonly unknown[] = []) => {
          if (!active || queryFailure) throw queryFailure ?? new DatabaseFailure('query_failed');
          try {
            return await client.query<Row>(sql, [...values]);
          } catch (error) {
            destroy ||= isTemporary(error);
            queryFailure = new DatabaseFailure(destroy ? 'unavailable' : 'query_failed');
            throw queryFailure;
          }
        },
      });
      if (queryFailure) throw queryFailure;
      active = false;
      committing = true;
      const commit = await client.query('COMMIT');
      if (commit.command !== 'COMMIT') throw new DatabaseFailure('query_failed');
      return result;
    } catch (error) {
      active = false;
      const lost = isTemporary(error);
      const uncertainCommit = committing && !(error instanceof DatabaseFailure) &&
        (lost || !/^[0-9A-Z]{5}$/.test(errorCode(error)));
      destroy ||= lost || uncertainCommit;
      if (began && !destroy) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroy = true;
        }
      }
      if (uncertainCommit) throw new DatabaseFailure('commit_unknown');
      if (lost) throw new DatabaseFailure('unavailable');
      if (!began || committing) throw new DatabaseFailure('query_failed');
      throw error;
    } finally {
      active = false;
      this.release(client, destroy);
    }
  }

  private async acquire(): Promise<PoolClient> {
    this.stopping.signal.throwIfAborted();
    const client = await this.pool.connect();
    if (this.stopping.signal.aborted) {
      client.release(true);
      this.stopping.signal.throwIfAborted();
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
