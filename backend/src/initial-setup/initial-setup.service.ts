import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseFailure, DatabaseService } from '../database/database.service.js';
import type { QueryExecutor } from '../database/database.service.js';
import { validateSetupInput } from './initial-setup.dto.js';
import { SetupFailure } from './initial-setup-http.js';
import { setupOptions } from './initial-setup-options.js';
import { hashSetupPassword } from './password-hash.js';

type CompletedSetup = { firstAdminId: string; companyId: string };
const stateQuery = 'SELECT id, first_admin_user_id, company_id, completed_at FROM crm.installation_state WHERE id = 1';

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}

async function readState(database: QueryExecutor, lock = false): Promise<CompletedSetup | null> {
  const { rows } = await database.query(lock ? `${stateQuery} FOR UPDATE` : stateQuery);
  const row = rows[0];
  if (rows.length !== 1 || row?.id !== 1) throw new SetupFailure('setup_state_invalid');
  const { first_admin_user_id: firstAdminId, company_id: companyId, completed_at: completedAt } = row;
  if (firstAdminId === null && companyId === null && completedAt === null) return null;
  if (isUuid(firstAdminId) && isUuid(companyId) && completedAt instanceof Date &&
      Number.isFinite(completedAt.getTime())) return { firstAdminId, companyId };
  throw new SetupFailure('setup_state_invalid');
}

async function writeOne(client: QueryExecutor, sql: string, values: readonly string[]): Promise<void> {
  const { rowCount } = await client.query(sql, values);
  if (rowCount !== 1) throw new SetupFailure('setup_failed');
}

@Injectable()
export class InitialSetupService {
  constructor(private readonly database: DatabaseService) {}

  async status(): Promise<{ completed: boolean }> {
    return { completed: (await readState(this.database)) !== null };
  }

  async options(): Promise<typeof setupOptions> {
    if (await readState(this.database)) throw new SetupFailure('setup_completed');
    return setupOptions;
  }

  async complete(payload: unknown): Promise<{ completed: true }> {
    if (await readState(this.database)) throw new SetupFailure('setup_completed');
    const input = validateSetupInput(payload);
    const attempt = { firstAdminId: randomUUID(), companyId: randomUUID() };
    const hash = await hashSetupPassword(input.password);
    try {
      await this.database.transaction(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL lock_timeout = '1s'");
        if (await readState(client, true)) throw new SetupFailure('setup_completed');
        await writeOne(client, 'INSERT INTO crm.users (id, login, display_name, password_hash) VALUES ($1, $2, $3, $4)',
          [attempt.firstAdminId, input.login, input.displayName, hash]);
        await writeOne(client, 'INSERT INTO crm.company (id, name) VALUES ($1, $2)', [attempt.companyId, input.companyName]);
        await writeOne(client, 'INSERT INTO crm.settings (company_id, language_tag, base_currency, time_zone) VALUES ($1, $2, $3, $4)',
          [attempt.companyId, input.language, input.baseCurrency, input.timeZone]);
        await writeOne(client, `UPDATE crm.installation_state SET first_admin_user_id = $1, company_id = $2
          WHERE id = 1 AND completed_at IS NULL`, [attempt.firstAdminId, attempt.companyId]);
      });
    } catch (error) {
      if (!(error instanceof DatabaseFailure) || error.reason !== 'commit_unknown') throw error;
      await this.confirmCommit(attempt);
    }
    return { completed: true };
  }

  private async confirmCommit(attempt: CompletedSetup): Promise<void> {
    let state: CompletedSetup | null;
    try {
      state = await this.database.transaction(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await client.query("SET LOCAL transaction_timeout = '3s'");
        await client.query("SET LOCAL lock_timeout = '1s'");
        return readState(client, true);
      });
    } catch {
      throw new SetupFailure('setup_outcome_unknown');
    }
    if (!state) throw new SetupFailure('setup_outcome_unknown');
    if (state.firstAdminId !== attempt.firstAdminId || state.companyId !== attempt.companyId) {
      throw new SetupFailure('setup_completed');
    }
  }
}
