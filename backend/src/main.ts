import 'reflect-metadata';
import { Logger, ShutdownSignal } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { ConfigurationError } from './config/configuration.js';
import { DatabaseFailure, DatabaseService } from './database/database.service.js';
import { RedisService } from './redis/redis.service.js';
import { HttpShutdownService } from './http-shutdown.service.js';
import { registerHttpBodyParsers } from './initial-setup/initial-setup-http.js';
import { registerFrontendStatic } from './frontend-static.js';
import { authRawRoutes } from './auth/auth-http.js';
import { usersRawRoute } from './users/users-http.js';
import { usersCreateRawRoute } from './users/users-create-http.js';
import { usersProfileRawRoute } from './users/users-profile-http.js';
import { usersAccountRawRoute } from './users/users-account-http.js';
import { usersAvatarRawRoute } from './users/users-avatar-http.js';
import { entitiesRawRoute } from './entities/entities-http.js';

const logger = new Logger('Bootstrap');
let app: INestApplication | undefined;
let shutdown: HttpShutdownService | undefined;
try {
  // Register the standard parsers alongside the routes that validate the raw stream.
  app = await NestFactory.create(AppModule, { abortOnError: false, bodyParser: false });
  registerHttpBodyParsers(app, [
    ...authRawRoutes, usersRawRoute, usersCreateRawRoute, usersAccountRawRoute, usersAvatarRawRoute, usersProfileRawRoute,
    entitiesRawRoute,
  ]);
  registerFrontendStatic(app);
  const httpShutdown: HttpShutdownService = app.get(HttpShutdownService);
  shutdown = httpShutdown;
  httpShutdown.attach(app.getHttpServer());
  app.enableShutdownHooks([ShutdownSignal.SIGTERM], { useProcessExit: true });
  await app.init();
  await app.get(DatabaseService).verifyStartup();
  if (!httpShutdown.stopping) {
    await app.listen(3000, '0.0.0.0');
    app.get(RedisService).start();
    logger.log('HTTP server listening on port 3000');
  }
} catch (error) {
  if (!shutdown?.stopping) {
    logger.error(error instanceof ConfigurationError || error instanceof DatabaseFailure ? error.message : 'Application startup failed');
    try {
      await app?.close();
    } catch {
      logger.error('Application cleanup failed');
    }
    process.exit(1);
  }
}
