import { Injectable, Logger } from '@nestjs/common';
import { AuthFailure } from '../auth/auth-http.js';
import { lockSessionForUser } from '../auth/session-write-check.js';
import type { LockedSessionUser, SessionActor } from '../auth/session-write-check.js';
import { canonicalEmail } from '../database/canonical-email.js';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { requireUsersPermission } from '../permissions/users-permission.js';
import { invalidUserField } from './users-create.dto.js';
import { UsersFailure } from './users-http.js';
import { checkProfileFields, validateProfilePatch } from './users-profile.dto.js';
import type { ProfileChanges, ProfileField } from './users-profile.dto.js';
import type { UsersJsonOperation } from './users-json-http.js';

export type UserProfile = {
  id: string;
  login: string;
  lastName: string;
  firstName: string;
  middleName: string | null;
  email: string;
  position: string | null;
  phone: string | null;
  telegram: string | null;
  whatsapp: string | null;
  max: string | null;
  status: 'active' | 'disabled';
  hasAvatar: boolean;
};

const columns: Record<ProfileField, string> = {
  login: 'login', lastName: 'last_name', firstName: 'first_name', middleName: 'middle_name',
  email: 'email', position: 'position', phone: 'phone', telegram: 'telegram', whatsapp: 'whatsapp', max: 'max',
};

export function profileUpdatePermission(own: boolean): 'users:profile:update:self' | 'users:profile:update:other' {
  return own ? 'users:profile:update:self' : 'users:profile:update:other';
}

async function selectProfile(client: QueryExecutor, id: string): Promise<UserProfile> {
  const { rows } = await client.query<UserProfile>(`
    SELECT u.id, u.login, u.last_name AS "lastName", u.first_name AS "firstName",
           u.middle_name AS "middleName", u.email, u.position, u.phone, u.telegram, u.whatsapp,
           u.max, u.status, EXISTS (SELECT 1 FROM crm.files f WHERE f.avatar_user_id = u.id) AS "hasAvatar"
    FROM crm.users u WHERE u.id = $1::uuid`, [id]);
  if (!rows.length) throw new UsersFailure('user_not_found');
  const [profile] = rows;
  if (rows.length !== 1 || profile.id !== id || !['active', 'disabled'].includes(profile.status) ||
      typeof profile.hasAvatar !== 'boolean') throw new DatabaseFailure('query_failed');
  return profile;
}

async function updateProfile(client: QueryExecutor, id: string, changes: ProfileChanges): Promise<void> {
  const assignments: string[] = [];
  const changed: string[] = [];
  const values: (string | null)[] = [id];
  for (const [field, value] of changes) {
    const column = columns[field];
    values.push(value);
    const placeholder = '$' + values.length + '::text';
    assignments.push(column + ' = ' + placeholder);
    changed.push('u.' + column + ' IS DISTINCT FROM ' + placeholder);
  }
  try {
    const result = await client.query<{ id: string }>(`
      UPDATE crm.users AS u SET ${assignments.join(', ')}
      WHERE u.id = $1::uuid AND (${changed.join(' OR ')}) RETURNING u.id`, values);
    if (result.rowCount !== 0 && (result.rowCount !== 1 || result.rows[0]?.id !== id)) {
      throw new DatabaseFailure('query_failed');
    }
  } catch (error) {
    const violation = error instanceof DatabaseFailure ? error.uniqueViolation : undefined;
    if (violation?.sqlState === '23505' && violation.schema === 'crm' && violation.table === 'users') {
      if (violation.constraint === 'users_login_key') throw new UsersFailure('login_conflict');
      if (violation.constraint === 'users_email_uidx') throw new UsersFailure('email_conflict');
    }
    throw error;
  }
}

@Injectable()
export class UsersProfileService {
  private readonly logger = new Logger(UsersProfileService.name);

  constructor(private readonly database: DatabaseService, private readonly permissions: PermissionEngine) {}

  async get(id: string): Promise<UserProfile> {
    try {
      return await selectProfile(this.database, id);
    } catch (error) {
      if (error instanceof UsersFailure) throw error;
      const code = error instanceof DatabaseFailure && error.reason === 'unavailable'
        ? 'users_unavailable' : 'user_profile_failed';
      this.logger.warn(code);
      throw new UsersFailure(code);
    }
  }

  async update(id: string, actor: SessionActor, body: Record<string, unknown>, operation: UsersJsonOperation): Promise<UserProfile> {
    const own = actor.userId === id;
    const permission = profileUpdatePermission(own);
    try {
      operation.check();
      const changes = validateProfilePatch(body, own);
      operation.check();
      const email = changes.get('email');
      if (email !== undefined && email !== null) {
        const canonical = await canonicalEmail({
          query: (sql, values) => this.database.query(sql, values, operation),
        }, email);
        if (!canonical) throw new DatabaseFailure('query_failed');
        if (canonical.length < 3 || canonical.length > 254) invalidUserField('email', 'invalid_length');
        if (!canonical.valid) invalidUserField('email', 'invalid_format');
        changes.set('email', canonical.email);
      }

      return await this.database.transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL transaction_timeout = '3s'");
        await client.query("SET LOCAL lock_timeout = '1s'");

        const users = new Map<string, LockedSessionUser>();
        for (const userId of own ? [id] : [actor.userId, id].sort()) {
          const { rows: [user] } = await client.query<LockedSessionUser & { id: string }>(`
            SELECT id, status, role, auth_version FROM crm.users WHERE id = $1::uuid FOR UPDATE`, [userId]);
          if (user) users.set(userId, user);
        }
        const user = users.get(actor.userId);
        if (user?.status === 'active' && user.role !== 'client_admin' && user.role !== 'user') {
          throw new UsersFailure('permission_unavailable');
        }
        const role = await lockSessionForUser(client, actor, user);
        requireUsersPermission(this.permissions, permission, role);
        checkProfileFields([...changes.keys()], own);
        if (!users.has(id)) throw new UsersFailure('user_not_found');
        await updateProfile(client, id, changes);
        return selectProfile(client, id);
      }, {
        signal: operation.signal, interruptOnAbort: true, checkDeadline: operation.check,
        beforeCommit: operation.beforeCommit, reportDeadlock: true,
      });
    } catch (error) {
      if (error instanceof DatabaseFailure && error.reason === 'commit_unknown') {
        this.logger.warn('user_update_outcome_unknown');
        throw new UsersFailure('user_update_outcome_unknown');
      }
      operation.check();
      if (error instanceof UsersFailure || error instanceof AuthFailure) throw error;
      const code = error instanceof DatabaseFailure && ['lock_timeout', 'deadlock', 'unavailable'].includes(error.reason)
        ? 'users_unavailable' : 'user_update_failed';
      this.logger.warn(code);
      throw new UsersFailure(code);
    }
  }
}
