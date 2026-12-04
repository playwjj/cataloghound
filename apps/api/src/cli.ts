/**
 * Maintenance commands for self-hosters, run inside the container:
 *
 *   docker compose exec api node dist/cli.js users
 *   docker compose exec api node dist/cli.js reset-password <username> [--activate]
 *   docker compose exec api node dist/cli.js reset-2fa <username>
 *   docker compose exec api node dist/cli.js unlock <username>
 *
 * reset-password sets a random temporary password (printed once), signs the
 * user out everywhere and requires a new password at the next sign-in. It is
 * the way back in when the only administrator is locked out.
 */
import { randomInt } from 'node:crypto';

const USAGE = `Usage:
  node dist/cli.js users                                  list users and whether they are active
  node dist/cli.js reset-password <username> [--activate] set a temporary password (and re-enable the user)
  node dist/cli.js reset-2fa <username>                   remove the user's authenticator app (lost phone)
  node dist/cli.js unlock <username>                      clear the lock after too many failed sign-ins`;

/** 16 characters from an unambiguous alphabet, always with letters and digits. */
export function temporaryPassword(): string {
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ';
  const digits = '23456789';
  const all = letters + digits;
  const chars = [letters[randomInt(letters.length)]!, digits[randomInt(digits.length)]!];
  while (chars.length < 16) chars.push(all[randomInt(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!['users', 'reset-password', 'reset-2fa', 'unlock'].includes(command ?? '')) {
    console.error(USAGE);
    return command === undefined || command === '--help' || command === 'help' ? 0 : 2;
  }
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('./app.module.js');
  const { DATABASE } = await import('./db/database.js');
  const { UsersService } = await import('./users/users.service.js');
  const { SYSTEM_ACTOR } = await import('./auth/actor.js');
  const { TwoFactorService } = await import('./auth/two-factor.service.js');
  const { AuthService } = await import('./auth/auth.service.js');

  // No background jobs in a maintenance command (only while it runs: tests import this module).
  const workerSetting = process.env.WORKER_ENABLED;
  process.env.WORKER_ENABLED = 'false';
  let ctx;
  try {
    ctx = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  } finally {
    if (workerSetting === undefined) delete process.env.WORKER_ENABLED;
    else process.env.WORKER_ENABLED = workerSetting;
  }
  try {
    const db = ctx.get(DATABASE);
    if (command === 'users') {
      const rows = await db.selectFrom('users').select(['username', 'display_name', 'is_active', 'totp_secret']).orderBy('username').execute();
      if (!rows.length) console.log('No users yet. Set ADMIN_PASSWORD and restart to create the first super admin.');
      for (const r of rows) {
        console.log(`${r.username}\t${r.is_active ? 'active' : 'disabled'}\t${r.totp_secret ? '2fa' : '-'}\t${r.display_name}`);
      }
      return 0;
    }

    const username = rest.find((a) => !a.startsWith('--'));
    if (!username) {
      console.error(USAGE);
      return 2;
    }
    const user = await db.selectFrom('users').select(['id', 'is_active']).where('username', '=', username).executeTakeFirst();
    if (!user) {
      console.error(`No user "${username}". List them with: node dist/cli.js users`);
      return 1;
    }
    const actor = { ...SYSTEM_ACTOR, name: 'cli' };
    if (command === 'unlock') {
      const n = await ctx.get(AuthService).unlockSignIn(username);
      console.log(n ? `Sign-in unlocked for "${username}".` : `"${username}" was not locked.`);
      return 0;
    }
    if (command === 'reset-2fa') {
      await ctx.get(TwoFactorService).reset(actor, user.id);
      console.log(`Two-factor sign-in removed for "${username}" and signed out everywhere.`);
      console.log('They sign in with their password; if the settings require two-factor sign-in, they set it up again then.');
      return 0;
    }
    const password = temporaryPassword();
    await ctx.get(UsersService).resetPassword(actor, user.id, password);
    if (rest.includes('--activate') && !user.is_active) {
      await db.updateTable('users').set({ is_active: 1, updated_at: new Date() }).where('id', '=', user.id).execute();
      console.log(`Re-enabled "${username}".`);
    } else if (!user.is_active) {
      console.log(`Note: "${username}" is disabled; add --activate to enable it.`);
    }
    console.log(`Temporary password for "${username}": ${password}`);
    console.log('It must be changed at the next sign-in. Earlier failed sign-ins no longer block it.');
    return 0;
  } finally {
    await ctx.close();
  }
}

// Run only as the entry point (tests import temporaryPassword).
if (process.argv[1] && /cli\.(js|ts)$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}

export { main as runCli };
