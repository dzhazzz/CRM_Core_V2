import { Controller, Get, Header, HttpCode, Logger, Post, Req, Res } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { PublicRoute } from '../auth/auth.guard.js';
import { DatabaseFailure } from '../database/database.service.js';
import { FileStorageError } from '../file-storage/file-storage.client.js';
import { PasswordWorkBusy } from '../security/password-hash.js';
import { checkSetupPost, SETUP_COMPLETE_ACTION, SETUP_PATH, SetupFailure } from './initial-setup-http.js';
import { MultipartSetupError } from './initial-setup-multipart.js';
import { InitialSetupService } from './initial-setup.service.js';

@Controller(SETUP_PATH)
export class InitialSetupController {
  private readonly logger = new Logger(InitialSetupController.name);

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
    const started = performance.now();
    const responseDeadline = started + 90_000;
    const cancellation = new AbortController();
    const disconnect = () => cancellation.abort(new SetupFailure('invalid_request'));
    let timer: NodeJS.Timeout | undefined;
    try {
      const input = checkSetupPost(request);
      request.once('aborted', disconnect);
      response.once('close', disconnect);
      if (request.destroyed || response.destroyed) disconnect();
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          cancellation.abort(new SetupFailure('request_timeout'));
          reject(new SetupFailure('setup_outcome_unknown'));
        }, Math.max(0, responseDeadline - performance.now())).unref();
      });
      // Only the HTTP wait is raced. The service retains ownership of active work and recovery.
      return await this.respond(() => Promise.race([
        this.setup.complete(request, input, cancellation.signal, responseDeadline),
        deadline,
      ]));
    } catch (error) {
      if (error instanceof SetupFailure && (error.code === 'setup_busy' || error.code === 'auth_busy') && !response.destroyed) {
        response.setHeader('Retry-After', '1');
      }
      if (!request.readableEnded && !response.destroyed) response.setHeader('Connection', 'close');
      throw error;
    } finally {
      clearTimeout(timer);
      request.removeListener('aborted', disconnect);
      response.removeListener('close', disconnect);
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
      if (error instanceof PasswordWorkBusy) throw new SetupFailure('auth_busy');
      if (error instanceof MultipartSetupError) {
        const fields = error.field && error.fieldCode ? [{ field: error.field, code: error.fieldCode }] : undefined;
        throw new SetupFailure(error.code, fields);
      }
      if (error instanceof FileStorageError) {
        if (error.code === 'payload_too_large') throw new SetupFailure('payload_too_large');
        if (error.code === 'invalid_avatar' || error.code === 'invalid_avatar_crop') {
          throw new SetupFailure('validation_failed', [{
            field: error.code === 'invalid_avatar' ? 'avatar' : 'avatarCropSize', code: 'invalid_format',
          }]);
        }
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
