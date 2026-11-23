import { Module } from '@nestjs/common';
import { DatabaseModule } from './database/database.module.js';
import { RedisModule } from './redis/redis.module.js';
import { HttpShutdownService } from './http-shutdown.service.js';

@Module({ imports: [DatabaseModule, RedisModule], providers: [HttpShutdownService] })
export class AppModule {}
