import type { QueryExecutor } from '../database/database.service.js';
import { DatabaseFailure } from '../database/database.service.js';
import { AuthFailure } from './auth-http.js';

export type SessionActor = Readonly<{ userId: string; digest: Buffer }>;

export async function lockCurrentSession(client: QueryExecutor, actor: SessionActor): Promise<unknown> {
  try {
    const { rows: [user] } = await client.query<{ status: string; role: unknown; auth_version: string }>(`
      SELECT status, role, auth_version FROM crm.users WHERE id = $1 FOR SHARE`, [actor.userId]);
    if (user?.status !== 'active') throw new AuthFailure('session_required');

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
    if (error instanceof DatabaseFailure && error.reason !== 'lock_timeout') {
      throw new AuthFailure('auth_unavailable');
    }
    throw error;
  }
}
