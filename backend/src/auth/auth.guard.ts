import { Injectable, SetMetadata } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AuthService } from './auth.service.js';
import type { ActiveSession, AuthorizationContext } from './auth.service.js';
import { sessionSecret } from './auth-http.js';
import { requestDeadlines } from '../security/request-deadline.js';

const publicRoute = Symbol('publicRoute');
export const PublicRoute = () => SetMetadata(publicRoute, true);
export const activeSession = Symbol('activeSession');
export const authorizationContext = Symbol('authorizationContext');
export type AuthenticatedRequest = IncomingMessage & {
  [activeSession]: ActiveSession;
  [authorizationContext]: AuthorizationContext;
};

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.get<boolean>(publicRoute, context.getHandler())) return true;
    const http = context.switchToHttp();
    http.getResponse<ServerResponse>().setHeader('Cache-Control', 'no-store');
    const request = http.getRequest<AuthenticatedRequest>();
    const deadline = requestDeadlines.get(request);
    deadline?.check();
    const secret = sessionSecret(request);
    try {
      const verified = await this.auth.requireSession(secret, deadline);
      deadline?.check();
      request[activeSession] = verified.publicSession;
      request[authorizationContext] = verified.authorization;
      return true;
    } finally {
      secret.fill(0);
    }
  }
}
