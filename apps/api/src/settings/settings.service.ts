import { Inject, Injectable } from '@nestjs/common';
import { can, type Actor } from '../auth/actor.js';
import { AuditService, diff } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { invalid } from '../common/errors.js';
import { canonicalLocale, sameLocale } from '../common/locales.js';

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
  /** Language of the main product content (BCP 47, v3.1). */
  defaultLocale: string;
  /** Further languages products are translated into (BCP 47, v3.1); empty = single language. */
  contentLocales: string[];
}

export const TWO_FACTOR_POLICIES = ['off', 'optional', 'required'] as const;
export type TwoFactorPolicy = (typeof TWO_FACTOR_POLICIES)[number];

export const DEFAULT_SETTINGS: Settings = {
  timezone: 'UTC',
  defaultCurrency: 'USD',
  completenessThreshold: 80,
  twoFactor: 'off',
  defaultLocale: 'en',
  contentLocales: [],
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
    const { timezone, defaultCurrency, completenessThreshold, defaultLocale, contentLocales } = all;
    return { timezone, defaultCurrency, completenessThreshold, defaultLocale, contentLocales };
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
    if (patch.defaultLocale !== undefined) {
      const l = canonicalLocale(patch.defaultLocale);
      if (!l) throw invalid(`"${patch.defaultLocale}" is not a language code (use BCP 47, e.g. en, fr, pt-BR)`);
      patch = { ...patch, defaultLocale: l };
    }
    if (patch.contentLocales !== undefined) {
      const main = patch.defaultLocale ?? before.defaultLocale;
      const out: string[] = [];
      for (const raw of patch.contentLocales) {
        const l = canonicalLocale(raw);
        if (!l) throw invalid(`"${raw}" is not a language code (use BCP 47, e.g. en, fr, pt-BR)`);
        if (sameLocale(l, main)) throw invalid(`${l} is the main content language; list only the languages products are translated into`);
        if (!out.some((o) => sameLocale(o, l))) out.push(l);
      }
      if (out.length > 30) throw invalid('At most 30 content languages');
      patch = { ...patch, contentLocales: out };
    } else if (patch.defaultLocale !== undefined && before.contentLocales.some((l) => sameLocale(l, patch.defaultLocale!))) {
      throw invalid(`${patch.defaultLocale} is a translation language; remove it from the content languages first`);
    }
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
