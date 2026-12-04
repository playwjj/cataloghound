import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';
import { createConnection, type Connection } from 'mysql2/promise';
import { createDatabase } from '../src/db/database.js';

/**
 * Tests run against a real MariaDB/MySQL. Configure with TEST_DB_* variables;
 * the test database is wiped before the run.
 */
export function testEnv() {
  process.env.DB_HOST ??= process.env.TEST_DB_HOST ?? '127.0.0.1';
  process.env.DB_PORT ??= process.env.TEST_DB_PORT ?? '3306';
  process.env.DB_USER ??= process.env.TEST_DB_USER ?? 'cataloghound';
  process.env.DB_PASSWORD ??= process.env.TEST_DB_PASSWORD ?? '';
  process.env.DB_NAME = process.env.TEST_DB_NAME ?? 'cataloghound_test';
  process.env.SECRET_KEY ??= 'test-secret-key-test-secret-key-0123456789';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'Kestrel7413';
  process.env.MEDIA_DIR ??= `${process.env.TMPDIR ?? '/tmp'}/cataloghound-test-media`;
  process.env.FILES_DIR ??= `${process.env.TMPDIR ?? '/tmp'}/cataloghound-test-files`;
  process.env.WEB_DIR = '/nonexistent';
}

/**
 * Create the test database if needed, then drop every table in it.
 * Refuses names without "test" so a misconfigured run cannot wipe real data.
 */
export async function resetDatabase() {
  const name = process.env.DB_NAME!;
  if (!/test/i.test(name)) {
    throw new Error(`Refusing to wipe database "${name}": TEST_DB_NAME must contain "test".`);
  }
  const where = `${process.env.DB_USER}@${process.env.DB_HOST}:${process.env.DB_PORT}`;
  let conn: Connection | undefined;
  try {
    conn = await createConnection({
      host: process.env.DB_HOST!,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER!,
      password: process.env.DB_PASSWORD!,
    });
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${name.replace(/`/g, '``')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } catch (e) {
    const err = e as { code?: string; message?: string };
    const hint =
      err.code === 'ECONNREFUSED'
        ? 'Is MariaDB/MySQL running? Set TEST_DB_HOST / TEST_DB_PORT.'
        : err.code === 'ER_ACCESS_DENIED_ERROR'
          ? 'Check TEST_DB_USER / TEST_DB_PASSWORD.'
          : err.code === 'ER_DBACCESS_DENIED_ERROR'
            ? `The user may not create "${name}". Create it once as root: CREATE DATABASE ${name}; GRANT ALL ON ${name}.* TO '${process.env.DB_USER}'@'%';`
            : 'See TEST_DB_* in README.';
    throw new Error(`Test database ${where}/${name} is not usable: ${err.message}. ${hint}`);
  } finally {
    await conn?.end();
  }

  const db = createDatabase({
    host: process.env.DB_HOST!,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER!,
    password: process.env.DB_PASSWORD!,
    database: name,
  });
  try {
    const tables = await sql<{ t: string }>`
      SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()`.execute(db);
    await sql`SET FOREIGN_KEY_CHECKS = 0`.execute(db);
    for (const { t } of tables.rows) await sql.raw(`DROP TABLE \`${t}\``).execute(db);
    await sql`SET FOREIGN_KEY_CHECKS = 1`.execute(db);
  } finally {
    await db.destroy();
  }
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Record<string, string>;
}

/** Minimal HTTP client with a cookie jar (session) or bearer token. */
export class Client {
  private cookie = '';
  constructor(
    private readonly base: string,
    private readonly bearer?: string,
  ) {}

  async req<T = any>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<Res<T>> {
    const headers: Record<string, string> = { ...extra };
    if (this.cookie) headers.cookie = this.cookie;
    if (this.bearer) headers.authorization = `Bearer ${this.bearer}`;
    let payload: FormData | string | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.base + path, { method, headers, body: payload });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0]!;
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* not json */
    }
    return { status: res.status, body: parsed, headers: Object.fromEntries(res.headers.entries()) };
  }

  get = <T = any>(p: string) => this.req<T>('GET', p);
  post = <T = any>(p: string, b?: unknown) => this.req<T>('POST', p, b ?? {});
  patch = <T = any>(p: string, b: unknown) => this.req<T>('PATCH', p, b);
  put = <T = any>(p: string, b: unknown) => this.req<T>('PUT', p, b);
  del = <T = any>(p: string) => this.req<T>('DELETE', p);

  /**
   * Sign in. Users made by an admin must set a new password before the API
   * serves them; unless `raw`, that step is done here (keeping the same
   * password) so tests can use the account straight away.
   */
  async login(username: string, password: string, opts: { raw?: boolean } = {}) {
    const res = await this.post('/v1/auth/login', { username, password });
    if (!opts.raw && res.status === 200 && res.body?.mustChangePassword) {
      const changed = await this.put('/v1/auth/password', { currentPassword: password, newPassword: password });
      if (changed.status !== 204) throw new Error(`Could not complete the password change for ${username}: ${changed.status}`);
    }
    return res;
  }
}

/** Poll a job until it reaches a final state. */
export async function waitJob(c: Client, id: string, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const j = await c.get(`/v1/jobs/${id}`);
    if (['succeeded', 'failed', 'cancelled'].includes(j.body.status)) return j.body;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Job ${id} did not finish`);
}

export function csvForm(fields: Record<string, string>, csv: string, filename = 'data.csv') {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([csv], { type: 'text/csv' }), filename);
  return form;
}

export async function startApp(): Promise<{ app: INestApplication; base: string }> {
  const { createApp } = await import('../src/app.js');
  const app = await createApp({ logger: false });
  await app.listen(0, '127.0.0.1');
  const addr = app.getHttpServer().address();
  return { app, base: `http://127.0.0.1:${addr.port}` };
}
