import { Controller, Get, Header, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { activeSession, PublicRoute } from './auth.guard.js';
import type { AuthenticatedRequest } from './auth.guard.js';
import {
  AUTH_PATH, AuthFailure, checkAuthOrigin, checkAuthRoute, checkCsrf, checkNoBody, csrfToken,
  readLogin, sessionCookie, sessionSecret,
} from './auth-http.js';
import { AuthService } from './auth.service.js';
import type { ActiveSession } from './auth.service.js';

function sessionResponse(session: ActiveSession, secret: Buffer) {
  const { id, login, lastName, firstName, middleName } = session.user;
  return { user: { id, login, lastName, firstName, middleName }, expiresAt: session.expiresAt, csrfToken: csrfToken(secret) };
}

@Controller(AUTH_PATH)
export class AuthController {
  constructor(private readonly auth: AuthService, @Inject(PUBLIC_ORIGIN) private readonly origin: string) {}

  @Post('login')
  @PublicRoute()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async login(@Req() request: IncomingMessage, @Res({ passthrough: true }) response: ServerResponse) {
    try {
      checkAuthRoute(request, 'login');
      checkAuthOrigin(request, this.origin);
      const { login, password } = await readLogin(request);
      const { secret, session } = await this.auth.login(login, password);
      try {
        response.setHeader('Set-Cookie', sessionCookie(secret));
        return sessionResponse(session, secret);
      } finally {
        secret.fill(0);
      }
    } catch (error) {
      if (error instanceof AuthFailure && error.retryAfter !== undefined) response.setHeader('Retry-After', error.retryAfter);
      if (!request.readableEnded && !response.destroyed) response.setHeader('Connection', 'close');
      throw error;
    }
  }

  @Get('session')
  session(@Req() request: AuthenticatedRequest) {
    checkAuthRoute(request, 'session');
    checkNoBody(request);
    const secret = sessionSecret(request);
    try {
      return sessionResponse(request[activeSession], secret);
    } finally {
      secret.fill(0);
    }
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: ServerResponse): Promise<void> {
    checkAuthRoute(request, 'logout');
    checkAuthOrigin(request, this.origin);
    checkNoBody(request);
    const secret = sessionSecret(request);
    try {
      checkCsrf(request, secret);
      await this.auth.logout(request[activeSession], secret);
      response.setHeader('Set-Cookie', sessionCookie());
    } finally {
      secret.fill(0);
    }
  }
}
