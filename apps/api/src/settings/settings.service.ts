import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService, diff } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { invalid } from '../common/errors.js';

export interface Settings {
  /** IANA time zone used for display; storage is always UTC. */
  timezone: string;
  defaultCurrency: string;
  /** Products below this completeness (0-100) appear on the to-improve list. */
  completenessThreshold: number;
}

export const DEFAULT_SETTINGS: Settings = {
  timezone: 'UTC',
  defaultCurrency: 'USD',
  completenessThreshold: 80,
};

@Injectable()
export class SettingsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async get(): Promise<Settings> {
    const rows = await this.db.selectFrom('settings').selectAll().execute();
    const out: Settings = { ...DEFAULT_SETTINGS };
    for (const r of rows) {
      if (r.key in out) (out as any)[r.key] = JSON.parse(r.value);
    }
    return out;
  }

  async update(actor: Actor, patch: Partial<Settings>): Promise<Settings> {
    if (patch.timezone !== undefined) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: patch.timezone });
      } catch {
        throw invalid('Unknown time zone');
      }
    }
    const before = await this.get();
    const now = new Date();
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined || !(key in DEFAULT_SETTINGS)) continue;
      await this.db
        .insertInto('settings')
        .values({ key, value: JSON.stringify(value), updated_at: now })
        .onDuplicateKeyUpdate({ value: JSON.stringify(value), updated_at: now })
        .execute();
    }
    const after = await this.get();
    await this.audit.record(actor, { action: 'settings.updated', entityType: 'settings', changes: diff(before as any, after as any) });
    return after;
  }
}
