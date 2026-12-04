import { sql } from 'kysely';
import { sha256 } from '../common/ids.js';
import type { Database } from '../db/database.js';

/**
 * Fixed-window limiter for failed sign-ins per (IP, username), stored in the
 * database so it holds across api processes and restarts. Clear it for a user
 * with `node dist/cli.js unlock <username>` (reset-password clears it too).
 */
export class LoginRateLimiter {
  constructor(
    private readonly db: Database,
    private readonly maxFailures = 5,
    private readonly windowMs = 15 * 60 * 1000,
  ) {}

  private id(ip: string | null, username: string) {
    return sha256(`${ip ?? '-'}|${username.toLowerCase()}`);
  }

  /** Seconds until a retry is allowed, or 0 if not blocked. */
  async blockedFor(ip: string | null, username: string, now = Date.now()): Promise<number> {
    const row = await this.db
      .selectFrom('login_failures')
      .select(['failures', 'reset_at'])
      .where('id', '=', this.id(ip, username))
      .executeTakeFirst();
    if (!row || row.reset_at.getTime() <= now || row.failures < this.maxFailures) return 0;
    return Math.ceil((row.reset_at.getTime() - now) / 1000);
  }

  async fail(ip: string | null, username: string, now = Date.now()): Promise<void> {
    const resetAt = new Date(now + this.windowMs);
    const current = new Date(now);
    // One statement, so concurrent failures all count: an expired window restarts at 1.
    await this.db
      .insertInto('login_failures')
      .values({ id: this.id(ip, username), username: username.toLowerCase().slice(0, 191), ip, failures: 1, reset_at: resetAt })
      .onDuplicateKeyUpdate({
        failures: sql`IF(reset_at <= ${current}, 1, failures + 1)`,
        reset_at: sql`IF(reset_at <= ${current}, ${resetAt}, reset_at)`,
      })
      .execute();
    if (Math.random() < 0.05) await this.db.deleteFrom('login_failures').where('reset_at', '<=', current).execute();
  }

  async reset(ip: string | null, username: string): Promise<void> {
    await this.db.deleteFrom('login_failures').where('id', '=', this.id(ip, username)).execute();
  }

  /** Every lock for a username, from any address. */
  async unlock(username: string): Promise<number> {
    const res = await this.db.deleteFrom('login_failures').where('username', '=', username.toLowerCase()).executeTakeFirst();
    return Number(res.numDeletedRows);
  }
}
