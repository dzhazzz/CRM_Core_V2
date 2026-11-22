import 'reflect-metadata';
import { Logger, ShutdownSignal } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

try {
  const app = await NestFactory.create(AppModule, { abortOnError: false });
  app.enableShutdownHooks([ShutdownSignal.SIGTERM], { useProcessExit: true });
  await app.listen(3000, '0.0.0.0');
} catch (error) {
  new Logger('Bootstrap').error(error);
  process.exitCode = 1;
}
