import { Kysely, MysqlDialect } from 'kysely';
import { createPool } from 'mysql2';
import type { AppConfig } from '../config.js';
import type { DB } from './schema.js';

export type Database = Kysely<DB>;
export const DATABASE = Symbol('DATABASE');

export function createDatabase(cfg: AppConfig['db']): Database {
  const pool = createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    connectionLimit: 10,
    timezone: 'Z',
    dateStrings: ['DATE'],
    charset: 'utf8mb4',
    supportBigNumbers: true,
  });
  return new Kysely<DB>({ dialect: new MysqlDialect({ pool }) });
}
