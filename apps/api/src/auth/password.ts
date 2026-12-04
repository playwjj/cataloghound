import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;

/** Format: scrypt$N$r$p$salt(b64)$hash(b64) */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, KEYLEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', N, R, P, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 64 * 1024 * 1024,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Words that make a password easy to guess, wherever they appear in it. */
const GUESSABLE = ['password', 'passw0rd', 'changeme', 'change-me', 'qwerty', 'letmein', 'welcome', 'cataloghound'];
/** Example values shipped in .env.example and the docs. */
const EXAMPLES = ['changeme12345'];

/**
 * Null when the password is acceptable, else why not: at least 10 characters
 * with letters and digits, and not easy to guess (the example value, the
 * username, common words, or only a few different characters).
 */
export function validatePasswordStrength(password: string, username?: string): string | null {
  if (password.length < 10) return 'Password must be at least 10 characters';
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must contain letters and digits';
  }
  const lower = password.toLowerCase();
  if (EXAMPLES.includes(lower)) return 'Password is the example value from the documentation';
  if (username && username.length >= 3 && lower.includes(username.toLowerCase())) {
    return 'Password must not contain the username';
  }
  const word = GUESSABLE.find((w) => lower.includes(w));
  if (word) return `Password is easy to guess (contains "${word}")`;
  if (new Set(lower).size < 5) return 'Password uses too few different characters';
  return null;
}
