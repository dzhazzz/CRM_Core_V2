import type { QueryExecutor } from '../database/database.service.js';
import { DatabaseFailure } from '../database/database.service.js';
import type { CreateUserFields } from './users-create.dto.js';
import { UsersFailure } from './users-http.js';

export type CreateUserResponse = {
  id: string;
  login: string;
  status: 'active';
  createdAt: string;
  lastLoginAt: null;
  hasAvatar: boolean;
};

export type PublishedAvatar = { id: string; sizeBytes: number; sha256: string };
export type TransactionStamp = { xid: string; database: string; postmaster: string; standby: false };

export async function insertUser(
  client: QueryExecutor, id: string, fields: CreateUserFields, email: string, hash: string, hasAvatar: boolean,
): Promise<CreateUserResponse> {
  const result = await client.query<{
    id: string; login: string; status: string; created_at: Date; last_login_at: Date | null;
  }>(`
    INSERT INTO crm.users (
      id, login, last_name, first_name, middle_name, email, position, phone, telegram, whatsapp, max, password_hash, role
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'user')
    RETURNING id, login, status, created_at, last_login_at`, [
    id, fields.login, fields.lastName, fields.firstName, fields.middleName, email, fields.position, fields.phone,
    fields.telegram, fields.whatsapp, fields.max, hash,
  ]).catch((error: unknown) => {
    const violation = error instanceof DatabaseFailure ? error.uniqueViolation : undefined;
    if (violation?.sqlState === '23505' && violation.schema === 'crm' && violation.table === 'users') {
      if (violation.constraint === 'users_login_key') throw new UsersFailure('login_conflict');
      if (violation.constraint === 'users_email_uidx') throw new UsersFailure('email_conflict');
    }
    throw error;
  });
  const row = result.rows[0];
  if (result.rowCount !== 1 || result.rows.length !== 1 || row.id !== id || row.login !== fields.login ||
      row.status !== 'active' || row.last_login_at !== null || !(row.created_at instanceof Date) ||
      !Number.isFinite(row.created_at.getTime())) throw new UsersFailure('user_create_failed');
  return {
    id: row.id, login: row.login, status: row.status, createdAt: row.created_at.toISOString(), lastLoginAt: null, hasAvatar,
  };
}

export async function insertAvatar(client: QueryExecutor, userId: string, avatar: PublishedAvatar): Promise<void> {
  const result = await client.query(`
    INSERT INTO crm.files (id, avatar_user_id, size_bytes, sha256) VALUES ($1, $2, $3, $4)`,
  [avatar.id, userId, avatar.sizeBytes, Buffer.from(avatar.sha256, 'hex')]);
  if (result.rowCount !== 1) throw new UsersFailure('user_create_failed');
}

export async function transactionStamp(client: QueryExecutor): Promise<TransactionStamp> {
  const { rows: [stamp] } = await client.query<TransactionStamp>(`
    SELECT pg_catalog.pg_current_xact_id_if_assigned()::text AS xid,
           pg_catalog.current_database() AS database,
           pg_catalog.pg_postmaster_start_time()::text AS postmaster,
           pg_catalog.pg_is_in_recovery() AS standby`);
  if (!stamp || typeof stamp.xid !== 'string' || !/^[1-9][0-9]{0,19}$/.test(stamp.xid) ||
      !stamp.database || !stamp.postmaster || stamp.standby !== false) throw new UsersFailure('user_create_failed');
  return stamp;
}

export async function transactionOutcome(
  client: QueryExecutor, stamp: TransactionStamp,
): Promise<'committed' | 'aborted' | undefined> {
  const { rows: [row] } = await client.query<{ status: string | null }>(`
    SELECT CASE WHEN NOT pg_catalog.pg_is_in_recovery()
          AND pg_catalog.current_database() = $2::name
          AND pg_catalog.pg_postmaster_start_time() = $3::timestamptz
      THEN pg_catalog.pg_xact_status($1::xid8) END AS status`, [stamp.xid, stamp.database, stamp.postmaster]);
  return row?.status === 'committed' || row?.status === 'aborted' ? row.status : undefined;
}

type FileRow = { id: string; avatar_user_id: string; media_type: string; size_bytes: number; sha256: Buffer };

export async function avatarRows(client: QueryExecutor, userId: string, objectId: string): Promise<FileRow[]> {
  const result = await client.query<FileRow>(`
    SELECT id, avatar_user_id, media_type, size_bytes, sha256
    FROM crm.files WHERE id = $1 OR avatar_user_id = $2`, [objectId, userId]);
  return result.rows;
}

export async function matchesCommittedUser(
  client: QueryExecutor, snapshot: CreateUserResponse, email: string, avatar?: PublishedAvatar,
): Promise<boolean> {
  const { rows: [row] } = await client.query<{ id: string; login: string; email: string }>(`
    SELECT id, login, email FROM crm.users WHERE id = $1`, [snapshot.id]);
  if (row?.id !== snapshot.id || row.login !== snapshot.login || row.email !== email) return false;
  if (!avatar) return true;
  const rows = await avatarRows(client, snapshot.id, avatar.id);
  const file = rows[0];
  return rows.length === 1 && file.id === avatar.id && file.avatar_user_id === snapshot.id &&
    file.media_type === 'image/webp' && file.size_bytes === avatar.sizeBytes &&
    Buffer.isBuffer(file.sha256) && file.sha256.toString('hex') === avatar.sha256;
}
