import { Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import { PasswordWorkBusy, verifyPassword } from '../security/password-hash.js';
import { AuthFailure, sessionDigest } from './auth-http.js';
import { LoginRateLimit } from './login-rate-limit.js';
import type { RequestDeadline } from '../security/request-deadline.js';

type UserRow = { id: string; login: string; last_name: string; first_name: string; middle_name: string | null };
type CredentialsRow = Pick<UserRow, 'id' | 'login'> & { status: string; password_hash: string; auth_version: string };
type SessionRow = UserRow & { expires_at: Date };
type VerifiedSessionRow = SessionRow & { role: unknown };

export type ActiveSession = {
  user: { id: string; login: string; lastName: string; firstName: string; middleName: string | null };
  expiresAt: string;
};

export type AuthorizationContext = Readonly<{ userId: string; role: unknown }>;

export type VerifiedSession = { publicSession: ActiveSession; authorization: AuthorizationContext };

@Injectable()
export class AuthService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuthService.name);
  private cleanupTimer?: NodeJS.Timeout;
  private cleaning = false;

  constructor(private readonly database: DatabaseService, private readonly limiter: LoginRateLimit) {}

  onApplicationBootstrap(): void {
    this.cleanupTimer = setInterval(() => void this.deleteExpired(), 15 * 60_000).unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.cleanupTimer);
  }

  async login(login: string, password: string): Promise<{ secret: Buffer; session: ActiveSession }> {
    return this.withAuthErrors(async () => {
      this.limiter.take(login);
      const { rows } = await this.database.query<CredentialsRow & { completed: boolean }>(`
        SELECT i.completed_at IS NOT NULL AS completed, u.id, u.login,
          u.status, u.password_hash, u.auth_version
        FROM crm.installation_state i
        LEFT JOIN crm.users u ON u.login = $1
        WHERE i.id = 1`, [login]);
      const user = rows[0];
      if (!user) throw new DatabaseFailure('query_failed');
      if (!user.completed) throw new AuthFailure('setup_required');
      if (!await verifyPassword(password, user.status === 'active' ? user.password_hash : undefined)) {
        throw new AuthFailure('invalid_credentials');
      }

      const secret = randomBytes(32);
      try {
        const session = await this.database.transaction(async (client) => {
          const { rows: [locked] } = await client.query<CredentialsRow & UserRow>(`
            SELECT id, login, last_name, first_name, middle_name, status, password_hash, auth_version
            FROM crm.users WHERE id = $1 FOR UPDATE`, [user.id]);
          if (!locked || locked.status !== 'active' || locked.login !== login ||
              locked.password_hash !== user.password_hash || locked.auth_version !== user.auth_version) {
            throw new AuthFailure('invalid_credentials');
          }
          const { rows: [stored] } = await client.query<{ expires_at: Date }>(`
            INSERT INTO crm.auth_sessions (user_id, auth_version, token_digest, expires_at)
            VALUES ($1, $2, $3, clock_timestamp() + interval '8 hours')
            ON CONFLICT (user_id) DO UPDATE SET auth_version = excluded.auth_version,
              token_digest = excluded.token_digest, expires_at = excluded.expires_at
            RETURNING expires_at`, [user.id, user.auth_version, sessionDigest(secret)]);
          const updated = await client.query('UPDATE crm.users SET last_login_at = clock_timestamp() WHERE id = $1', [locked.id]);
          if (updated.rowCount !== 1) throw new DatabaseFailure('query_failed');
          return this.sessionFrom({ ...locked, ...stored });
        });
        this.logger.log('login_succeeded');
        return { secret, session };
      } catch (error) {
        secret.fill(0);
        throw error;
      }
    });
  }

  async requireSession(secret: Buffer, deadline?: RequestDeadline): Promise<VerifiedSession> {
    return this.withAuthErrors(async () => {
      const { rows: [session] } = await this.database.query<VerifiedSessionRow>(`
        SELECT u.id, u.login, u.last_name, u.first_name, u.middle_name, s.expires_at, u.role
        FROM crm.auth_sessions s JOIN crm.users u ON u.id = s.user_id
        WHERE s.token_digest = $1 AND s.expires_at > clock_timestamp()
          AND u.status = 'active' AND u.auth_version = s.auth_version`, [sessionDigest(secret)], deadline);
      if (!session) throw new AuthFailure('session_required');
      return {
        publicSession: this.sessionFrom(session),
        authorization: { userId: session.id, role: session.role },
      };
    }, deadline);
  }

  async logout(session: ActiveSession, secret: Buffer): Promise<void> {
    return this.withAuthErrors(async () => {
      await this.database.transaction(async (client) => {
        const { rowCount } = await client.query(`
          DELETE FROM crm.auth_sessions s USING crm.users u
          WHERE s.user_id = $1 AND s.token_digest = $2 AND s.expires_at > clock_timestamp()
            AND u.id = s.user_id AND u.status = 'active' AND u.auth_version = s.auth_version`,
        [session.user.id, sessionDigest(secret)]);
        if (rowCount !== 1) throw new AuthFailure('session_required');
      });
      this.logger.log('logout_succeeded');
    });
  }

  private sessionFrom(row: SessionRow): ActiveSession {
    return {
      user: { id: row.id, login: row.login, lastName: row.last_name, firstName: row.first_name, middleName: row.middle_name },
      expiresAt: row.expires_at.toISOString(),
    };
  }

  private async deleteExpired(): Promise<void> {
    if (this.cleaning) return;
    this.cleaning = true;
    try {
      await this.database.query('DELETE FROM crm.auth_sessions WHERE expires_at <= statement_timestamp()');
    } catch {
      this.logger.warn('session_cleanup_failed');
    } finally {
      this.cleaning = false;
    }
  }

  private async withAuthErrors<T>(operation: () => Promise<T>, deadline?: RequestDeadline): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      deadline?.check();
      if (error instanceof AuthFailure) throw error;
      if (error instanceof PasswordWorkBusy) throw new AuthFailure('auth_busy', 1);
      const code = error instanceof DatabaseFailure && error.reason === 'commit_unknown'
        ? 'auth_outcome_unknown' : 'auth_unavailable';
      this.logger.warn(code);
      throw new AuthFailure(code);
    }
  }
}
