import { Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { AuthFailure } from './auth-http.js';

type Window = { count: number; expires: number };
const MINUTE = 60_000;
const MAX_LOGINS = 1024;

@Injectable()
export class LoginRateLimit implements OnApplicationBootstrap, OnModuleDestroy {
  private global?: Window;
  private readonly logins = new Map<string, Window>();
  private timer?: NodeJS.Timeout;

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => this.prune(performance.now()), MINUTE).unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  take(login: string, now = performance.now()): void {
    if (!this.global || this.global.expires <= now) this.global = { count: 0, expires: now + MINUTE };
    this.increment(this.global, 60, now);

    let window = this.logins.get(login);
    if (!window || window.expires <= now) {
      if (this.logins.size >= MAX_LOGINS && !window) {
        this.pruneLogins(now);
        if (this.logins.size >= MAX_LOGINS) {
          const next = Math.min(...Array.from(this.logins.values(), entry => entry.expires));
          throw new AuthFailure('rate_limited', Math.ceil((next - now) / 1000));
        }
      }
      window = { count: 0, expires: now + 15 * MINUTE };
      this.logins.set(login, window);
    }
    this.increment(window, 5, now);
  }

  private increment(window: Window, limit: number, now: number): void {
    if (window.count >= limit) throw new AuthFailure('rate_limited', Math.ceil((window.expires - now) / 1000));
    window.count++;
  }

  private prune(now: number): void {
    if (this.global && this.global.expires <= now) this.global = undefined;
    this.pruneLogins(now);
  }

  private pruneLogins(now: number): void {
    for (const [key, entry] of this.logins) {
      if (entry.expires <= now) this.logins.delete(key);
    }
  }
}
