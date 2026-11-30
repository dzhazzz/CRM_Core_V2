import { Injectable, Logger } from '@nestjs/common';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import { UsersListCursor } from './users-list-cursor.js';
import type { PageSize, UsersListQuery, UserStatus } from './users-list-query.js';
import { usersListStatement } from './users-list-sql.js';
import { UsersFailure } from './users-http.js';

export type UserListItem = {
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
  status: UserStatus;
  createdAt: string;
  lastLoginAt: string | null;
  hasAvatar: boolean;
};

export type UsersListResponse = {
  items: UserListItem[];
  pageSize: PageSize;
  nextCursor: string | null;
  timeZone: string;
};

type UserRow = {
  id: string;
  login: string;
  last_name: string;
  first_name: string;
  middle_name: string | null;
  email: string;
  position: string | null;
  phone: string | null;
  telegram: string | null;
  whatsapp: string | null;
  max: string | null;
  status: UserStatus;
  created_at: Date;
  last_login_at: Date | null;
  has_avatar: boolean;
  page_key: string | null;
};

type ListRow = {
  time_zone: string | null;
  anchor_id: string | null;
  anchor_key: string | null;
} & (UserRow | { id: null });

function item(row: UserRow): UserListItem {
  return {
    id: row.id,
    login: row.login,
    lastName: row.last_name,
    firstName: row.first_name,
    middleName: row.middle_name,
    email: row.email,
    position: row.position,
    phone: row.phone,
    telegram: row.telegram,
    whatsapp: row.whatsapp,
    max: row.max,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    lastLoginAt: row.last_login_at?.toISOString() ?? null,
    hasAvatar: row.has_avatar,
  };
}

@Injectable()
export class UsersListService {
  private readonly cursors = new UsersListCursor();
  private readonly logger = new Logger(UsersListService.name);

  constructor(private readonly database: DatabaseService) {}

  async list(query: UsersListQuery): Promise<UsersListResponse> {
    const anchor = this.cursors.decode(query);
    try {
      const { sql, values } = usersListStatement(query, anchor?.id ?? null);
      const { rows } = await this.database.query<ListRow>(sql, values);
      const meta = rows[0];
      if (!meta?.time_zone) throw new Error('Missing installation time zone');
      if (anchor && (meta.anchor_id !== anchor.id || !this.cursors.matches(query, anchor, meta.anchor_key))) {
        throw new UsersFailure('cursor_stale');
      }

      const page = rows.slice(0, query.pageSize).filter((row): row is ListRow & UserRow => row.id !== null);
      const last = page.at(-1);
      return {
        items: page.map(item),
        pageSize: query.pageSize,
        nextCursor: last && rows.length > query.pageSize ? this.cursors.encode(query, last.id, last.page_key) : null,
        timeZone: meta.time_zone,
      };
    } catch (error) {
      if (error instanceof UsersFailure) throw error;
      const code = error instanceof DatabaseFailure && error.reason === 'unavailable' ? 'users_unavailable' : 'users_list_failed';
      this.logger.warn(code);
      throw new UsersFailure(code);
    }
  }
}
