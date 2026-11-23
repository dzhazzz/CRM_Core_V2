import { Inject, Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { REDIS_CONFIG } from '../config/config.module.js';
import type { RedisConfig } from '../config/configuration.js';

export class RedisUnavailable extends Error {
  constructor() {
    super('Redis: unavailable');
  }
}

type State = 'offline' | 'online' | 'configuration_error' | 'closed';

@Injectable()
export class RedisService {
  private readonly client: Redis;
  private readonly logger = new Logger(RedisService.name);
  private pendingPing?: Promise<'PONG'>;
  private state: State = 'offline';
  private started = false;

  constructor(@Inject(REDIS_CONFIG) config: RedisConfig) {
    this.client = new Redis({
      host: config.host,
      port: config.port,
      username: config.username,
      password: config.password,
      protocol: 2,
      disableClientInfo: true,
      enableReadyCheck: false,
      lazyConnect: true,
      connectTimeout: config.connectTimeout,
      commandTimeout: config.commandTimeout,
      enableOfflineQueue: false,
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: 1,
      retryStrategy: (attempt) => this.canReconnect() ?
        Math.min(config.reconnectMaxDelay, 250 * 2 ** Math.min(attempt - 1, 6)) : null,
    });
    this.client.on('error', (error: Error) => this.handleError(error));
    this.client.on('close', () => {
      this.pendingPing = undefined;
      if (this.state === 'online') {
        this.state = 'offline';
        this.logger.warn('Redis connection lost');
      }
    });
    this.client.on('ready', () => {
      // Connection setup stays outside the HTTP startup path.
      void this.ping().then(() => {
        if (this.client.status === 'ready' && this.state === 'offline') {
          this.state = 'online';
          this.logger.log('Redis connection verified');
        }
      }).catch(() => undefined);
    });
  }

  start(): void {
    if (this.started || !this.canReconnect()) return;
    this.started = true;
    void this.client.connect().catch((error: unknown) => this.handleError(error));
  }

  get status(): State {
    return this.state;
  }

  ping(): Promise<'PONG'> {
    if (this.client.status !== 'ready' || !this.canReconnect()) {
      return Promise.reject(new RedisUnavailable());
    }
    // At most one application command is in flight, and no commands queue offline.
    if (this.pendingPing) return this.pendingPing;
    const ping = this.client.ping().catch((error: unknown) => {
      this.handleError(error);
      if (this.canReconnect() && this.client.status === 'ready') this.client.disconnect(true);
      throw new RedisUnavailable();
    }).finally(() => {
      if (this.pendingPing === ping) this.pendingPing = undefined;
    });
    this.pendingPing = ping;
    return ping;
  }

  private canReconnect(): boolean {
    return this.state !== 'configuration_error' && this.state !== 'closed';
  }

  private handleError(error: unknown): void {
    if (!this.canReconnect()) return;
    if (error instanceof Error && /^(WRONGPASS|NOAUTH|NOPERM|ERR AUTH)/i.test(error.message)) {
      this.state = 'configuration_error';
      this.client.disconnect();
      this.logger.error('Redis authentication or ACL configuration rejected');
    } else if (this.state === 'online' || this.client.status === 'connecting') {
      this.state = 'offline';
      this.logger.warn('Redis unavailable');
    }
  }

  close(): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.client.disconnect();
  }
}
