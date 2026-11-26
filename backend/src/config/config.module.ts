import { Module } from '@nestjs/common';
import { loadConfiguration } from './configuration.js';

export const DATABASE_CONFIG = Symbol('DATABASE_CONFIG');
export const REDIS_CONFIG = Symbol('REDIS_CONFIG');
export const PUBLIC_ORIGIN = Symbol('PUBLIC_ORIGIN');
const CONNECTION_CONFIG = Symbol('CONNECTION_CONFIG');

@Module({
  providers: [
    { provide: CONNECTION_CONFIG, useFactory: () => loadConfiguration() },
    {
      provide: DATABASE_CONFIG,
      inject: [CONNECTION_CONFIG],
      useFactory: (config: ReturnType<typeof loadConfiguration>) => config.database,
    },
    {
      provide: REDIS_CONFIG,
      inject: [CONNECTION_CONFIG],
      useFactory: (config: ReturnType<typeof loadConfiguration>) => config.redis,
    },
    {
      provide: PUBLIC_ORIGIN,
      inject: [CONNECTION_CONFIG],
      useFactory: (config: ReturnType<typeof loadConfiguration>) => config.publicOrigin,
    },
  ],
  exports: [DATABASE_CONFIG, REDIS_CONFIG, PUBLIC_ORIGIN],
})
export class ConfigModule {}
