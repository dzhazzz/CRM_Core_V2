import { readFileSync } from 'node:fs';

export interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  statement_timeout: number;
  query_timeout: number;
  startupTimeoutMillis: number;
}

export interface RedisConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  connectTimeout: number;
  commandTimeout: number;
  reconnectMaxDelay: number;
}

export class ConfigurationError extends Error {}

function publicOrigin(value: string | undefined): string {
  const origin = URL.parse(value ?? '');
  if (!origin || origin.protocol !== 'https:' || origin.origin !== value) {
    throw new ConfigurationError('CRM_PUBLIC_ORIGIN must be a canonical HTTPS origin');
  }
  return value;
}

export function loadConfiguration(env: NodeJS.ProcessEnv = process.env) {
  // ioredis protocol debug output can include the arguments to AUTH.
  const debugTemplates = env.DEBUG?.split(/[\s,]+/).filter(Boolean) ?? [];
  for (const namespace of ['ioredis:redis', 'ioredis:connection']) {
    const matches = (template: string) => {
      const pattern = template.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      return new RegExp(`^${pattern}$`).test(namespace);
    };
    if (debugTemplates.some(matches) && !debugTemplates.some((template) => template.startsWith('-') && matches(template.slice(1)))) {
      throw new ConfigurationError('DEBUG must exclude ioredis protocol logging');
    }
  }

  function required(name: string): string {
    const value = env[name];
    if (!value?.trim()) {
      throw new ConfigurationError(`${name} is required`);
    }
    return value.trim();
  }

  function integer(name: string, fallback: number, max: number, min = 1): number {
    const raw = env[name];
    const value = raw === undefined ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new ConfigurationError(`${name} must be an integer from ${min} to ${max}`);
    }
    return value;
  }

  function secret(name: string): string {
    const path = required(name);
    let value: string;
    try {
      value = readFileSync(path, 'utf8').replace(/\r?\n$/, '');
    } catch {
      throw new ConfigurationError(`${name} must reference a readable secret file`);
    }
    if (!value.trim() || /[\r\n\0]/.test(value)) {
      throw new ConfigurationError(`${name} must reference a nonempty single-line secret`);
    }
    return value;
  }

  const user = required('CRM_PG_USER');
  if (user.toLowerCase() === 'postgres') {
    throw new ConfigurationError('CRM_PG_USER must be an application role');
  }
  const username = required('CRM_REDIS_USER');
  if (username === 'default') {
    throw new ConfigurationError('CRM_REDIS_USER must be a named application user');
  }

  const database: DatabaseConfig = {
    host: required('CRM_PG_HOST'),
    port: integer('CRM_PG_PORT', 5432, 65535),
    database: required('CRM_PG_DATABASE'),
    user,
    password: secret('CRM_PG_PASSWORD_FILE'),
    max: integer('CRM_PG_POOL_MAX', 5, 100),
    connectionTimeoutMillis: integer('CRM_PG_CONNECTION_TIMEOUT_MS', 2000, 5000),
    idleTimeoutMillis: integer('CRM_PG_IDLE_TIMEOUT_MS', 30000, 300000),
    statement_timeout: integer('CRM_PG_STATEMENT_TIMEOUT_MS', 3000, 60000),
    query_timeout: integer('CRM_PG_QUERY_TIMEOUT_MS', 4000, 60000),
    startupTimeoutMillis: integer('CRM_PG_STARTUP_TIMEOUT_MS', 8000, 60000),
  };
  if (database.statement_timeout > database.query_timeout) {
    throw new ConfigurationError('CRM_PG_STATEMENT_TIMEOUT_MS must not exceed CRM_PG_QUERY_TIMEOUT_MS');
  }
  if (database.connectionTimeoutMillis > database.startupTimeoutMillis) {
    throw new ConfigurationError('CRM_PG_CONNECTION_TIMEOUT_MS must not exceed CRM_PG_STARTUP_TIMEOUT_MS');
  }

  const redis: RedisConfig = {
    host: required('CRM_REDIS_HOST'),
    port: integer('CRM_REDIS_PORT', 6379, 65535),
    username,
    password: secret('CRM_REDIS_PASSWORD_FILE'),
    connectTimeout: integer('CRM_REDIS_CONNECT_TIMEOUT_MS', 2000, 5000),
    commandTimeout: integer('CRM_REDIS_COMMAND_TIMEOUT_MS', 1000, 5000),
    reconnectMaxDelay: integer('CRM_REDIS_RECONNECT_MAX_DELAY_MS', 2000, 10000, 250),
  };
  return { database, redis, publicOrigin: publicOrigin(env.CRM_PUBLIC_ORIGIN) };
}
