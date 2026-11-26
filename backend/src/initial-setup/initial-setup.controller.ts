import { Controller, Get, Header, HttpCode, Logger, Post, Req, Res } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PublicRoute } from '../auth/auth.guard.js';
import { DatabaseFailure } from '../database/database.service.js';
import { checkSetupPost, readSetupJson, SETUP_COMPLETE_ACTION, SETUP_PATH, SetupFailure } from './initial-setup-http.js';
import { InitialSetupService } from './initial-setup.service.js';

@Controller(SETUP_PATH)
export class InitialSetupController {
  private readonly logger = new Logger(InitialSetupController.name);
  private completing = false;

  constructor(private readonly setup: InitialSetupService) {}

  @Get('status')
  @PublicRoute()
  @Header('Cache-Control', 'no-store')
  status(@Req() request: IncomingMessage) {
    this.checkRead(request, 'status');
    return this.respond(() => this.setup.status());
  }

  @Get('options')
  @PublicRoute()
  @Header('Cache-Control', 'no-store')
  options(@Req() request: IncomingMessage) {
    this.checkRead(request, 'options');
    return this.respond(() => this.setup.options());
  }

  @Post(SETUP_COMPLETE_ACTION)
  @PublicRoute()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async complete(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<{ completed: true }> {
    try {
      checkSetupPost(request);
      if (this.completing) {
        response.setHeader('Retry-After', '1');
        throw new SetupFailure('setup_busy');
      }
      this.completing = true;
      try {
        return await this.respond(async () => this.setup.complete(await readSetupJson(request)));
      } finally {
        this.completing = false;
      }
    } catch (error) {
      if (!request.readableEnded && !response.destroyed) response.setHeader('Connection', 'close');
      throw error;
    }
  }

  private checkRead(request: IncomingMessage, resource: 'status' | 'options'): void {
    if (request.url !== `${SETUP_PATH}/${resource}` ||
        request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0) {
      throw new SetupFailure('invalid_request');
    }
  }

  private async respond<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SetupFailure) {
        if (error.getStatus() >= 500) this.logger.warn(error.code);
        throw error;
      }
      if (error instanceof DatabaseFailure) {
        if (error.reason === 'unavailable') throw new SetupFailure('database_unavailable');
        if (error.reason === 'lock_timeout') throw new SetupFailure('setup_lock_timeout');
      }
      this.logger.error('setup_failed');
      throw new SetupFailure('setup_failed');
    }
  }
}
