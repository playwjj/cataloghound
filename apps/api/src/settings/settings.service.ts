import { Inject, Injectable } from '@nestjs/common';
import { can, type Actor } from '../auth/actor.js';
import { AuditService, diff } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { invalid } from '../common/errors.js';

export interface Settings {
  /** IANA time zone used for display; storage is always UTC. */
  timezone: string;
  defaultCurrency: string;
  /** Products below this completeness (0-100) appear on the to-improve list. */
  completenessThreshold: number;
  /**
   * Two-factor sign-in with an authenticator app: off (not offered), optional
   * (each user may turn it on) or required (everyone sets it up at next sign-in).
   * Turning it off keeps users' setups, so turning it on again restores them.
   */
  twoFactor: TwoFactorPolicy;
}

export const TWO_FACTOR_POLICIES = ['off', 'optional', 'required'] as const;
export type TwoFactorPolicy = (typeof TWO_FACTOR_POLICIES)[number];

export const DEFAULT_SETTINGS: Settings = {
  timezone: 'UTC',
  defaultCurrency: 'USD',
  completenessThreshold: 80,
  twoFactor: 'off',
};

/** Settings are read on every signed-in request (two-factor policy); other instances see changes within this time. */
const CACHE_MS = 5_000;

@Injectable()
export class SettingsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  private cache: { at: number; value: Settings } | null = null;

  async get(): Promise<Settings> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return { ...this.cache.value };
    const value = await this.load();
    this.cache = { at: Date.now(), value };
    return { ...value };
  }

  private async load(): Promise<Settings> {
    const rows = await this.db.selectFrom('settings').selectAll().execute();
    const out: Settings = { ...DEFAULT_SETTINGS };
    for (const r of rows) {
      if (r.key in out) (out as any)[r.key] = JSON.parse(r.value);
    }
    return out;
  }

  /**
   * What a caller may read: the full settings with settings.manage, otherwise
   * the display subset (time zone, currency, completeness threshold). The
   * two-factor policy is a security setting and is not disclosed further.
   */
  async viewFor(actor: Actor): Promise<Settings | Omit<Settings, 'twoFactor'>> {
    const all = await this.get();
    if (can(actor, 'settings.manage')) return all;
    const { timezone, defaultCurrency, completenessThreshold } = all;
    return { timezone, defaultCurrency, completenessThreshold };
  }

  async update(actor: Actor, patch: Partial<Settings>): Promise<Settings> {
    if (patch.timezone !== undefined) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: patch.timezone });
      } catch {
        throw invalid('Unknown time zone');
      }
    }
    const before = await this.load();
    const now = new Date();
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || !(key in DEFAULT_SETTINGS)) continue;
      await this.db
        .insertInto('settings')
        .values({ key, value: JSON.stringify(value), updated_at: now })
        .onDuplicateKeyUpdate({ value: JSON.stringify(value), updated_at: now })
        .execute();
    }
    this.cache = null;
    const after = await this.get();
    await this.audit.record(actor, { action: 'settings.updated', entityType: 'settings', changes: diff(before as any, after as any) });
    return after;
  }
}
