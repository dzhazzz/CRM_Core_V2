import { Injectable, Logger } from '@nestjs/common';
import { AuthFailure } from '../auth/auth-http.js';
import { lockSessionForUser } from '../auth/session-write-check.js';
import type { LockedSessionUser, SessionActor } from '../auth/session-write-check.js';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { requireUsersPermission } from '../permissions/users-permission.js';
import { hashPassword, PasswordWorkBusy } from '../security/password-hash.js';
import { accountActions } from './users-account-http.js';
import type { AccountAction } from './users-account-http.js';
import { validateResetPassword, validateStatus } from './users-account.dto.js';
import type { UserStatus, UserStatusResponse } from './users-account.dto.js';
import { UsersFailure } from './users-http.js';
import type { UsersJsonOperation } from './users-json-http.js';

type AccountChange = { kind: 'status'; status: UserStatus } | { kind: 'password-reset'; hash: string };

async function prepareChange(action: AccountAction, body: Record<string, unknown>): Promise<AccountChange> {
  if (action === 'status') return { kind: action, status: validateStatus(body) };
  let password: string;
  try {
    password = validateResetPassword(body);
  } finally {
    delete body.password;
  }
  return { kind: action, hash: await hashPassword(password) };
}

async function lockUsers(client: QueryExecutor, actorId: string, targetId: string) {
  const users = new Map<string, LockedSessionUser>();
  for (const id of [actorId, targetId].sort()) {
    const { rows: [user] } = await client.query<LockedSessionUser & { id: string }>(`
      SELECT id, status, role, auth_version FROM crm.users WHERE id = $1::uuid FOR UPDATE`, [id]);
    if (user) users.set(id, user);
  }
  return users;
}

async function applyChange(client: QueryExecutor, id: string, target: LockedSessionUser, change: AccountChange) {
  if (target.status !== 'active' && target.status !== 'disabled') throw new DatabaseFailure('query_failed');
  if (change.kind === 'status' && change.status === target.status) return { id, status: change.status };
  if (change.kind === 'password-reset' && target.role !== 'user') throw new UsersFailure('permission_denied');

  const assignments = change.kind === 'password-reset'
    ? 'password_hash = $2::text, auth_version = auth_version + 1'
    : change.status === 'disabled' ? 'status = $2::text, auth_version = auth_version + 1' : 'status = $2::text';
  const result = await client.query<UserStatusResponse>(`
    UPDATE crm.users SET ${assignments} WHERE id = $1::uuid RETURNING id, status`,
    [id, change.kind === 'status' ? change.status : change.hash]);
  const [updated] = result.rows;
  if (result.rowCount !== 1 || updated?.id !== id ||
      updated.status !== (change.kind === 'status' ? change.status : target.status)) {
    throw new DatabaseFailure('query_failed');
  }
  await client.query('DELETE FROM crm.auth_sessions WHERE user_id = $1::uuid', [id]);
  return { id: updated.id, status: updated.status };
}

@Injectable()
export class UsersAccountService {
  private readonly logger = new Logger(UsersAccountService.name);

  constructor(private readonly database: DatabaseService, private readonly permissions: PermissionEngine) {}

  async update(
    id: string, actor: SessionActor, action: AccountAction, body: Record<string, unknown>, operation: UsersJsonOperation,
  ): Promise<UserStatusResponse> {
    const policy = accountActions[action];
    try {
      operation.check();
      if (actor.userId === id) throw new UsersFailure('permission_denied');
      const change = await prepareChange(action, body);
      operation.check();
      return await this.database.transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL transaction_timeout = '3s'");
        await client.query("SET LOCAL lock_timeout = '1s'");

        const users = await lockUsers(client, actor.userId, id);
        const role = await lockSessionForUser(client, actor, users.get(actor.userId));
        requireUsersPermission(this.permissions, policy.permission, role);
        const target = users.get(id);
        if (!target) throw new UsersFailure('user_not_found');
        return applyChange(client, id, target, change);
      }, {
        signal: operation.signal, interruptOnAbort: true, checkDeadline: operation.check,
        beforeCommit: operation.beforeCommit, reportDeadlock: true, handleTransactionTimeout: true,
      });
    } catch (error) {
      if (error instanceof DatabaseFailure && error.reason === 'commit_unknown') {
        this.logger.warn(policy.outcomeUnknown);
        throw new UsersFailure(policy.outcomeUnknown);
      }
      operation.check();
      if (error instanceof PasswordWorkBusy) throw new AuthFailure('auth_busy', 1);
      if (error instanceof UsersFailure || error instanceof AuthFailure) throw error;
      const code = error instanceof DatabaseFailure &&
        ['lock_timeout', 'deadlock', 'unavailable', 'transaction_timeout'].includes(error.reason)
        ? 'users_unavailable' : policy.failed;
      this.logger.warn(code);
      throw new UsersFailure(code);
    }
  }
}
