/**
 * Maintenance commands for self-hosters, run inside the container:
 *
 *   docker compose exec api node dist/cli.js users
 *   docker compose exec api node dist/cli.js reset-password <username> [--activate]
 *
 * reset-password sets a random temporary password (printed once), signs the
 * user out everywhere and requires a new password at the next sign-in. It is
 * the way back in when the only administrator is locked out.
 */
import { randomInt } from 'node:crypto';

process.env.WORKER_ENABLED = 'false';

const USAGE = `Usage:
  node dist/cli.js users                                  list users and whether they are active
  node dist/cli.js reset-password <username> [--activate] set a temporary password (and re-enable the user)`;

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
  if (command !== 'users' && command !== 'reset-password') {
    console.error(USAGE);
    return command === undefined || command === '--help' || command === 'help' ? 0 : 2;
  }
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('./app.module.js');
  const { DATABASE } = await import('./db/database.js');
  const { UsersService } = await import('./users/users.service.js');
  const { SYSTEM_ACTOR } = await import('./auth/actor.js');

  const ctx = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    const db = ctx.get(DATABASE);
    if (command === 'users') {
      const rows = await db.selectFrom('users').select(['username', 'display_name', 'is_active']).orderBy('username').execute();
      if (!rows.length) console.log('No users yet. Set ADMIN_PASSWORD and restart to create the first super admin.');
      for (const r of rows) console.log(`${r.username}\t${r.is_active ? 'active' : 'disabled'}\t${r.display_name}`);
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
    const password = temporaryPassword();
    await ctx.get(UsersService).resetPassword(actor, user.id, password);
    if (rest.includes('--activate') && !user.is_active) {
      await db.updateTable('users').set({ is_active: 1, updated_at: new Date() }).where('id', '=', user.id).execute();
      console.log(`Re-enabled "${username}".`);
    } else if (!user.is_active) {
      console.log(`Note: "${username}" is disabled; add --activate to enable it.`);
    }
    console.log(`Temporary password for "${username}": ${password}`);
    console.log('It must be changed at the next sign-in. Too many failed sign-ins? Restart the api container to clear the limit.');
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
