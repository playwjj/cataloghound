import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Module, Param, Put, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsDefined, IsIn, IsOptional, IsString, Matches } from 'class-validator';
import type { Actor } from '../auth/actor.js';
import { CurrentActor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import type { MetafieldsTable } from '../db/schema.js';
import { invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';

export const OWNER_TYPES = ['product', 'variant', 'category'] as const;
type OwnerType = (typeof OWNER_TYPES)[number];
export const METAFIELD_TYPES = [
  'single_line_text',
  'multi_line_text',
  'number_integer',
  'number_decimal',
  'boolean',
  'json',
  'date',
  'url',
] as const;
type MetafieldType = (typeof METAFIELD_TYPES)[number];

const NAME = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const OWNER_TABLE = { product: 'products', variant: 'variants', category: 'categories' } as const;
const MAX_VALUE = 60_000;
const MAX_PER_OWNER = 100;

/** Validate and normalise a value; returns the stored string form. */
export function encodeMetafield(type: MetafieldType, value: unknown): string {
  const fail = (msg: string): never => {
    throw invalid(`Invalid ${type} value: ${msg}`);
  };
  switch (type) {
    case 'single_line_text':
      if (typeof value !== 'string' || !value.length) fail('expected a non-empty string');
      if ((value as string).includes('\n')) fail('must not contain line breaks');
      if ((value as string).length > 1000) fail('at most 1000 characters');
      return value as string;
    case 'multi_line_text':
      if (typeof value !== 'string' || !value.length) fail('expected a non-empty string');
      if ((value as string).length > MAX_VALUE) fail('too long');
      return value as string;
    case 'number_integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail('expected an integer');
      return String(value);
    case 'number_decimal': {
      const s = typeof value === 'number' ? String(value) : value;
      if (typeof s !== 'string' || !/^-?\d{1,15}(\.\d{1,9})?$/.test(s)) fail('expected a decimal such as "12.5"');
      return s as string;
    }
    case 'boolean':
      if (typeof value !== 'boolean') fail('expected true or false');
      return value ? 'true' : 'false';
    case 'json': {
      const s = JSON.stringify(value);
      if (s === undefined) fail('expected JSON');
      if (s.length > MAX_VALUE) fail('too large');
      return s;
    }
    case 'date':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
        fail('expected YYYY-MM-DD');
      }
      return value as string;
    case 'url': {
      let u: URL | null = null;
      try {
        u = new URL(String(value));
      } catch {
        fail('expected an absolute URL');
      }
      if (!['http:', 'https:'].includes(u!.protocol)) fail('only http and https URLs');
      return u!.href;
    }
  }
}

export function decodeMetafield(type: string, stored: string): unknown {
  switch (type) {
    case 'number_integer':
      return Number(stored);
    case 'boolean':
      return stored === 'true';
    case 'json':
      return JSON.parse(stored);
    default:
      return stored;
  }
}

function view(m: MetafieldsTable) {
  return {
    id: m.id,
    ownerType: m.owner_type,
    ownerId: m.owner_id,
    namespace: m.namespace,
    key: m.key,
    type: m.type,
    value: decodeMetafield(m.type, m.value),
    createdAt: m.created_at,
    updatedAt: m.updated_at,
  };
}

class MetafieldQuery {
  @ApiProperty({ enum: OWNER_TYPES }) @IsIn(OWNER_TYPES) ownerType!: OwnerType;
  @ApiProperty() @IsString() ownerId!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() namespace?: string;
}

class SetMetafieldDto {
  @ApiProperty({ enum: OWNER_TYPES }) @IsIn(OWNER_TYPES) ownerType!: OwnerType;
  @ApiProperty() @IsString() ownerId!: string;
  @ApiProperty({ example: 'custom' }) @IsString() @Matches(NAME) namespace!: string;
  @ApiProperty({ example: 'care_guide' }) @IsString() @Matches(NAME) key!: string;
  @ApiProperty({ enum: METAFIELD_TYPES }) @IsIn(METAFIELD_TYPES) type!: MetafieldType;
  @ApiProperty({ description: 'string, number, boolean or JSON depending on type' }) @IsDefined() value!: unknown;
}

/**
 * Metafields: namespaced extra data on products, variants and categories,
 * modelled after Shopify metafields so they can be synced 1:1 (M4). Live like
 * prices: they are not part of the draft / publish cycle.
 */
@Injectable()
export class MetafieldsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly feed: ChangeFeed,
  ) {}

  private async assertOwner(ownerType: OwnerType, ownerId: string) {
    const row = await this.db.selectFrom(OWNER_TABLE[ownerType]).select('id').where('id', '=', ownerId).executeTakeFirst();
    if (!row) throw notFound(ownerType[0]!.toUpperCase() + ownerType.slice(1));
  }

  async list(q: { ownerType: OwnerType; ownerId: string; namespace?: string }) {
    let query = this.db
      .selectFrom('metafields')
      .selectAll()
      .where('owner_type', '=', q.ownerType)
      .where('owner_id', '=', q.ownerId);
    if (q.namespace) query = query.where('namespace', '=', q.namespace);
    return (await query.orderBy('namespace').orderBy('key').execute()).map(view);
  }

  async set(actor: Actor, dto: SetMetafieldDto) {
    await this.assertOwner(dto.ownerType, dto.ownerId);
    const value = encodeMetafield(dto.type, dto.value);
    const existing = await this.db
      .selectFrom('metafields')
      .selectAll()
      .where('owner_type', '=', dto.ownerType)
      .where('owner_id', '=', dto.ownerId)
      .where('namespace', '=', dto.namespace)
      .where('key', '=', dto.key)
      .executeTakeFirst();
    const now = new Date();
    const id = existing?.id ?? newId();
    await this.db.transaction().execute(async (trx) => {
      if (existing) {
        if (existing.type === dto.type && existing.value === value) return;
        await trx.updateTable('metafields').set({ type: dto.type, value, updated_at: now }).where('id', '=', id).execute();
      } else {
        const count = await trx
          .selectFrom('metafields')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('owner_type', '=', dto.ownerType)
          .where('owner_id', '=', dto.ownerId)
          .executeTakeFirstOrThrow();
        if (Number(count.n) >= MAX_PER_OWNER) throw invalid(`At most ${MAX_PER_OWNER} metafields per ${dto.ownerType}`);
        await trx
          .insertInto('metafields')
          .values({
            id,
            owner_type: dto.ownerType,
            owner_id: dto.ownerId,
            namespace: dto.namespace,
            key: dto.key,
            type: dto.type,
            value,
            created_at: now,
            updated_at: now,
          })
          .execute();
      }
      await this.feed.emit(trx, TOPICS.metafieldChanged, dto.ownerType, [dto.ownerId]);
      await this.audit.record(
        actor,
        {
          action: existing ? 'metafield.updated' : 'metafield.created',
          entityType: dto.ownerType,
          entityId: dto.ownerId,
          changes: {
            [`${dto.namespace}.${dto.key}`]: [
              existing ? decodeMetafield(existing.type, existing.value) : null,
              decodeMetafield(dto.type, value),
            ],
          },
        },
        trx,
      );
    });
    return view((await this.db.selectFrom('metafields').selectAll().where('id', '=', id).executeTakeFirst())!);
  }

  async remove(actor: Actor, id: string) {
    const m = await this.db.selectFrom('metafields').selectAll().where('id', '=', id).executeTakeFirst();
    if (!m) throw notFound('Metafield');
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('metafields').where('id', '=', id).execute();
      await this.feed.emit(trx, TOPICS.metafieldChanged, m.owner_type, [m.owner_id]);
      await this.audit.record(
        actor,
        {
          action: 'metafield.deleted',
          entityType: m.owner_type,
          entityId: m.owner_id,
          changes: { [`${m.namespace}.${m.key}`]: [decodeMetafield(m.type, m.value), null] },
        },
        trx,
      );
    });
  }
}

@ApiTags('metafields')
@Controller('metafields')
export class MetafieldsController {
  constructor(private readonly metafields: MetafieldsService) {}

  @Get()
  @RequirePermissions('catalog.read')
  list(@Query() q: MetafieldQuery) {
    return this.metafields.list(q);
  }

  /** Create or replace the metafield identified by owner + namespace + key. */
  @Put()
  @RequirePermissions('catalog.write')
  set(@CurrentActor() actor: Actor, @Body() dto: SetMetafieldDto) {
    return this.metafields.set(actor, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('catalog.write')
  async remove(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.metafields.remove(actor, id);
  }
}

@Module({
  controllers: [MetafieldsController],
  providers: [MetafieldsService],
  exports: [MetafieldsService],
})
export class MetafieldsModule {}
