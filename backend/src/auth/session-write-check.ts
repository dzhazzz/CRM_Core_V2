import type { QueryExecutor } from '../database/database.service.js';
import { DatabaseFailure } from '../database/database.service.js';
import { AuthFailure } from './auth-http.js';

export type SessionActor = Readonly<{ userId: string; digest: Buffer }>;
export type LockedSessionUser = { status: string; role: unknown; auth_version: string };

export async function lockUsersInOrder(client: QueryExecutor, actorId: string, targetId: string) {
  const users = new Map<string, LockedSessionUser>();
  for (const id of actorId === targetId ? [actorId] : [actorId, targetId].sort()) {
    const { rows: [user] } = await client.query<LockedSessionUser & { id: string }>(`
      SELECT id, status, role, auth_version FROM crm.users WHERE id = $1::uuid FOR UPDATE`, [id]);
    if (user) users.set(id, user);
  }
  return users;
}

export async function lockCurrentSession(client: QueryExecutor, actor: SessionActor): Promise<unknown> {
  try {
    const { rows: [user] } = await client.query<LockedSessionUser>(`
      SELECT status, role, auth_version FROM crm.users WHERE id = $1 FOR SHARE`, [actor.userId]);
    return await lockSessionForUser(client, actor, user);
  } catch (error) {
    throw sessionLockError(error);
  }
}

export async function lockSessionForUser(
  client: QueryExecutor, actor: SessionActor, user: LockedSessionUser | undefined,
): Promise<unknown> {
  if (user?.status !== 'active') throw new AuthFailure('session_required');
  try {
    const locked = await client.query(`
      SELECT user_id FROM crm.auth_sessions
      WHERE user_id = $1 AND token_digest = $2 AND auth_version = $3 FOR SHARE`,
    [actor.userId, actor.digest, user.auth_version]);
    if (locked.rowCount !== 1) throw new AuthFailure('session_required');

    // Evaluate the time after both locks. The transaction may have waited for a concurrent writer.
    const { rows: [session] } = await client.query<{ session_current: boolean }>(`
      SELECT expires_at > clock_timestamp() AS session_current FROM crm.auth_sessions WHERE user_id = $1`, [actor.userId]);
    if (session?.session_current !== true) throw new AuthFailure('session_required');
    return user.role;
  } catch (error) {
    throw sessionLockError(error);
  }
}

function sessionLockError(error: unknown): unknown {
  return error instanceof DatabaseFailure && error.reason !== 'lock_timeout' && error.reason !== 'deadlock' &&
    error.reason !== 'transaction_timeout'
    ? new AuthFailure('auth_unavailable') : error;
}
