import { Module } from '@nestjs/common';
import { DatabaseModule } from './database/database.module.js';
import { RedisModule } from './redis/redis.module.js';
import { HttpShutdownService } from './http-shutdown.service.js';
import { InitialSetupModule } from './initial-setup/initial-setup.module.js';
import { AuthModule } from './auth/auth.module.js';
import { UsersModule } from './users/users.module.js';

@Module({ imports: [DatabaseModule, RedisModule, InitialSetupModule, AuthModule, UsersModule], providers: [HttpShutdownService] })
export class AppModule {}
