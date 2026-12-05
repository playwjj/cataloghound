/**
 * All configuration comes from environment variables (see .env.example).
 */
export interface AppConfig {
  port: number;
  db: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
  };
  /** 32+ char secret used to encrypt channel credentials (AES-256-GCM). */
  secretKey: string;
  sessionTtlHours: number;
  /** Set cookie Secure flag (enable behind HTTPS). */
  cookieSecure: boolean;
  /** Directory where uploaded media files are stored. */
  mediaDir: string;
  /** Directory for import uploads and export files. */
  filesDir: string;
  /** Days to keep import uploads and export files of finished jobs; 0 keeps them forever. */
  jobFileRetentionDays: number;
  /** Run the background job worker in this process. */
  workerEnabled: boolean;
  workerConcurrency: number;
  /**
   * Public base URL of this instance (https://pim.example.com). Needed for
   * channel webhooks and for platforms to fetch product images.
   */
  publicUrl: string | null;
  /**
   * Which proxies may set X-Forwarded-For / -Proto (Express "trust proxy"):
   * false, a hop count, or a comma list of addresses, CIDRs and the names
   * loopback / linklocal / uniquelocal. Decides the client IP used for login
   * rate limits and the audit log.
   */
  trustProxy: boolean | number | string[];
  /** Directory of the built admin console (served as static files). */
  webDir: string;
  /**
   * Serve /v1/docs and /v1/openapi.json without authentication. Default
   * false: the document is the full API map, so it requires a session or
   * an API token like the API itself.
   */
  apiDocsPublic: boolean;
  /** Initial super admin, created on first start when no user exists. */
  bootstrapAdmin: { username: string; password: string } | null;
}

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required environment variable ${name}`);
}

/**
 * Why SECRET_KEY looks unsafe, or null. Only a warning: refusing to start
 * would strand installs whose channel credentials are already encrypted with
 * it, and changing the key makes those credentials unreadable.
 */
export function secretKeyWarning(key: string): string | null {
  if (/change[-_ ]?me|example|placeholder|secret[-_]?key/i.test(key)) {
    return 'SECRET_KEY is still the example value from .env.example';
  }
  if (new Set(key).size < 10) return 'SECRET_KEY has very few distinct characters';
  return null;
}

/** Parse TRUST_PROXY. `true` (trust anyone) is refused: clients could fake their IP. */
export function parseTrustProxy(raw: string): boolean | number | string[] {
  const v = raw.trim();
  if (v === '' || v === 'loopback') return ['loopback'];
  if (v === 'false' || v === 'off' || v === 'none') return false;
  if (v === 'true' || v === '*') {
    throw new Error(
      'TRUST_PROXY=true would let any client fake its IP address. Name the proxy instead: a hop count (1), ' +
        'addresses or CIDRs, or loopback / linklocal / uniquelocal (e.g. loopback,uniquelocal for a proxy container).',
    );
  }
  if (/^\d+$/.test(v)) return Number(v);
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(): AppConfig {
  // ADMIN_USERNAME defaults to admin, as documented; only the password is required.
  const adminUser = process.env.ADMIN_USERNAME || 'admin';
  const adminPass = process.env.ADMIN_PASSWORD;
  const secretKey = env('SECRET_KEY');
  if (secretKey.length < 32) {
    throw new Error('SECRET_KEY must be at least 32 characters');
  }
  return {
    port: Number(env('PORT', '3000')),
    db: {
      host: env('DB_HOST', '127.0.0.1'),
      port: Number(env('DB_PORT', '3306')),
      user: env('DB_USER', 'cataloghound'),
      password: env('DB_PASSWORD', ''),
      database: env('DB_NAME', 'cataloghound'),
    },
    secretKey,
    sessionTtlHours: Number(env('SESSION_TTL_HOURS', '12')),
    cookieSecure: env('COOKIE_SECURE', 'false') === 'true',
    mediaDir: env('MEDIA_DIR', './data/media'),
    filesDir: env('FILES_DIR', './data/files'),
    jobFileRetentionDays: Math.max(0, Number(env('JOB_FILE_RETENTION_DAYS', '30')) || 0),
    apiDocsPublic: env('API_DOCS_PUBLIC', 'false') === 'true',
    workerEnabled: env('WORKER_ENABLED', 'true') !== 'false',
    workerConcurrency: Math.max(1, Number(env('WORKER_CONCURRENCY', '2'))),
    webDir: env('WEB_DIR', '../web/dist'),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY ?? 'loopback'),
    publicUrl: process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/+$/, '') : null,
    bootstrapAdmin:
      adminUser && adminPass ? { username: adminUser, password: adminPass } : null,
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
