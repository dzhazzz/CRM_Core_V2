import { Module } from '@nestjs/common';
import { DatabaseModule } from './database/database.module.js';
import { RedisModule } from './redis/redis.module.js';
import { HttpShutdownService } from './http-shutdown.service.js';
import { InitialSetupModule } from './initial-setup/initial-setup.module.js';

@Module({ imports: [DatabaseModule, RedisModule, InitialSetupModule], providers: [HttpShutdownService] })
export class AppModule {}
