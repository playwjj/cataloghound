import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Module, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, Length } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { ApiErrorResponses } from '../common/responses.js';
import { DATABASE, type Database } from '../db/database.js';

/**
 * Saved views (v3.2): per user, a named set of filters (the list's query) and
 * column settings of a list; one view per list may be the default, which the
 * console opens instead of the plain list.
 */
export const VIEW_LISTS = ['products', 'orders', 'inventory'] as const;
const MAX_VIEWS = 50;

class ViewQuery {
  @ApiProperty({ enum: VIEW_LISTS }) @IsIn(VIEW_LISTS as unknown as string[]) list: string;
}

class CreateViewDto {
  @ApiProperty({ enum: VIEW_LISTS }) @IsIn(VIEW_LISTS as unknown as string[]) list: string;
  @ApiProperty() @IsString() @Length(1, 80) name: string;
  @ApiProperty({ type: 'object', additionalProperties: true, description: 'The list filters, as the list endpoint takes them' }) @IsObject() query: Record<string, unknown>;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, nullable: true, description: 'Column settings (hidden, widths, density) - kept as given' })
  @IsOptional()
  @IsObject()
  columns?: Record<string, unknown> | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isDefault?: boolean;
}

class UpdateViewDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 80) name?: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true }) @IsOptional() @IsObject() query?: Record<string, unknown>;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, nullable: true }) @IsOptional() @IsObject() columns?: Record<string, unknown> | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isDefault?: boolean;
}

/** Only plain filter values are kept: strings, numbers, booleans and lists of strings. */
function cleanQuery(q: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(q)) {
    if (['page', 'pageSize'].includes(k) || v === '' || v === null || v === undefined) continue;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) throw invalid(`Bad filter name ${k}`);
    if (['string', 'number', 'boolean'].includes(typeof v) || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) out[k] = v;
    else throw invalid(`Filter ${k} must be a plain value`);
  }
  if (JSON.stringify(out).length > 4000) throw invalid('The filters are too long');
  return out;
}

@Injectable()
export class ViewsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  private userId(actor: Actor) {
    if (actor.kind !== 'user') throw invalid('Saved views belong to users; API tokens cannot have them');
    return actor.id;
  }

  private view(r: { id: string; list: string; name: string; query: string; columns: string | null; is_default: number; created_at: Date; updated_at: Date }) {
    return { id: r.id, list: r.list, name: r.name, query: parseJson(r.query, {}), columns: parseJson(r.columns, null), isDefault: !!r.is_default, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  async list(actor: Actor, list: string) {
    const rows = await this.db.selectFrom('saved_views').selectAll().where('user_id', '=', this.userId(actor)).where('list', '=', list).orderBy('name').execute();
    return rows.map((r) => this.view(r));
  }

  private async row(actor: Actor, id: string) {
    const r = await this.db.selectFrom('saved_views').selectAll().where('id', '=', id).where('user_id', '=', this.userId(actor)).executeTakeFirst();
    if (!r) throw notFound('View');
    return r;
  }

  async create(actor: Actor, dto: CreateViewDto) {
    const userId = this.userId(actor);
    const count = await this.db.selectFrom('saved_views').select((eb) => eb.fn.countAll<number>().as('n')).where('user_id', '=', userId).executeTakeFirstOrThrow();
    if (Number(count.n) >= MAX_VIEWS) throw invalid(`At most ${MAX_VIEWS} saved views per user`);
    const id = newId();
    const now = new Date();
    await this.db.transaction().execute(async (trx) => {
      if (dto.isDefault) await trx.updateTable('saved_views').set({ is_default: 0 }).where('user_id', '=', userId).where('list', '=', dto.list).execute();
      try {
        await trx
          .insertInto('saved_views')
          .values({
            id,
            user_id: userId,
            list: dto.list,
            name: dto.name.trim(),
            query: JSON.stringify(cleanQuery(dto.query)),
            columns: dto.columns ? JSON.stringify(dto.columns) : null,
            is_default: dto.isDefault ? 1 : 0,
            created_at: now,
            updated_at: now,
          })
          .execute();
      } catch (e) {
        if ((e as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict(`You already have a view named "${dto.name.trim()}"`);
        throw e;
      }
    });
    await this.audit.record(actor, { action: 'view.created', entityType: 'saved_view', entityId: id, changes: { list: dto.list, name: dto.name } });
    return this.view(await this.row(actor, id));
  }

  async update(actor: Actor, id: string, dto: UpdateViewDto) {
    const r = await this.row(actor, id);
    await this.db.transaction().execute(async (trx) => {
      if (dto.isDefault) await trx.updateTable('saved_views').set({ is_default: 0 }).where('user_id', '=', r.user_id).where('list', '=', r.list).execute();
      try {
        await trx
          .updateTable('saved_views')
          .set({
            ...(dto.name !== undefined && { name: dto.name.trim() }),
            ...(dto.query !== undefined && { query: JSON.stringify(cleanQuery(dto.query)) }),
            ...(dto.columns !== undefined && { columns: dto.columns ? JSON.stringify(dto.columns) : null }),
            ...(dto.isDefault !== undefined && { is_default: dto.isDefault ? 1 : 0 }),
            updated_at: new Date(),
          })
          .where('id', '=', id)
          .execute();
      } catch (e) {
        if ((e as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict(`You already have a view named "${dto.name?.trim()}"`);
        throw e;
      }
    });
    return this.view(await this.row(actor, id));
  }

  async remove(actor: Actor, id: string) {
    const r = await this.row(actor, id);
    await this.db.deleteFrom('saved_views').where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'view.deleted', entityType: 'saved_view', entityId: id, changes: { list: r.list, name: r.name } });
    return this.view(r);
  }
}

@ApiTags('views')
@ApiErrorResponses()
@Controller('views')
export class ViewsController {
  constructor(private readonly views: ViewsService) {}

  @Get()
  list(@CurrentActor() actor: Actor, @Query() q: ViewQuery) {
    return this.views.list(actor, q.list);
  }

  @Post()
  create(@CurrentActor() actor: Actor, @Body() dto: CreateViewDto) {
    return this.views.create(actor, dto);
  }

  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateViewDto) {
    return this.views.update(actor, id, dto);
  }

  /** Returns the deleted view, so a client can offer to put it back (POST it again). */
  @Delete(':id')
  @HttpCode(200)
  remove(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.views.remove(actor, id);
  }
}

@Module({ controllers: [ViewsController], providers: [ViewsService] })
export class ViewsModule {}
