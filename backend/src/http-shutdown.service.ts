import { Injectable } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationShutdown } from '@nestjs/common';
import type { Server } from 'node:http';
import { DatabaseService } from './database/database.service.js';
import { RedisService } from './redis/redis.service.js';

@Injectable()
export class HttpShutdownService implements BeforeApplicationShutdown, OnApplicationShutdown {
  private server?: Server;
  private timer?: NodeJS.Timeout;
  stopping = false;

  constructor(private readonly database: DatabaseService, private readonly redis: RedisService) {}

  attach(server: Server): void {
    this.server = server;
  }

  beforeApplicationShutdown(): void {
    if (this.stopping) return;
    this.stopping = true;
    // Nest closes the HTTP listener next, then invokes OnApplicationShutdown.
    this.timer = setTimeout(() => this.server?.closeAllConnections(), 6000).unref();
  }

  async onApplicationShutdown(): Promise<void> {
    clearTimeout(this.timer);
    try {
      await this.database.close();
    } finally {
      this.redis.close();
    }
  }
}
