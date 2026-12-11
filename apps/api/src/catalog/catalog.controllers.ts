import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { Public, RequirePermissions } from '../auth/decorators.js';
import { invalid, notFound } from '../common/errors.js';
import { IdempotentUpload } from '../common/idempotency.interceptor.js';
import { AttributesService } from './attributes.service.js';
import { CategoriesService } from './categories.service.js';
import {
  AttributeListQuery,
  BatchUpdateDto,
  CategoryListQuery,
  CreateAttributeDto,
  CreateCategoryDto,
  CreateProductDto,
  CreateVariantDto,
  MediaListQuery,
  ProductListQuery,
  PublishDto,
  SetProductMediaDto,
  SetTemplateDto,
  UpdateAttributeDto,
  UpdateCategoryDto,
  UpdateMediaDto,
  UpdateProductDto,
  UpdateVariantDto,
} from './dto.js';
import {
  ApiErrorResponses,
  AttributeView,
  BatchUpdateResultView,
  CategoryListItemView,
  CategoryView,
  MediaAssetView,
  PageDto,
  ProductDetailView,
  ProductListItemView,
  PublishedSnapshotView,
  TemplateBindingView,
  TemplateEntryView,
  VariantView,
  VersionMetaView,
} from '../common/responses.js';
import { MAX_UPLOAD_BYTES, MediaService } from './media.service.js';
import { ReadinessService } from '../quality/readiness.service.js';
import { ProductsService } from './products.service.js';

@ApiTags('attributes')
@ApiErrorResponses()
@Controller('attributes')
export class AttributesController {
  constructor(private readonly attributes: AttributesService) {}

  @Get()
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: PageDto(AttributeView, 'AttributePage') })
  list(@Query() q: AttributeListQuery) {
    return this.attributes.list(q);
  }

  @Get(':id')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: AttributeView })
  get(@Param('id') id: string) {
    return this.attributes.get(id);
  }

  @Post()
  @RequirePermissions('catalog.structure')
  @ApiCreatedResponse({ type: AttributeView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateAttributeDto) {
    return this.attributes.create(actor, dto);
  }

  @Patch(':id')
  @RequirePermissions('catalog.structure')
  @ApiOkResponse({ type: AttributeView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateAttributeDto) {
    return this.attributes.update(actor, id, dto);
  }

  @Post(':id/archive')
  @RequirePermissions('catalog.structure')
  @ApiCreatedResponse({ type: AttributeView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.attributes.setArchived(actor, id, true);
  }

  @Post(':id/restore')
  @RequirePermissions('catalog.structure')
  @ApiCreatedResponse({ type: AttributeView })
  restore(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.attributes.setArchived(actor, id, false);
  }
}

@ApiTags('categories')
@ApiErrorResponses()
@Controller('categories')
export class CategoriesController {
  constructor(
    private readonly categories: CategoriesService,
    private readonly products: ProductsService,
  ) {}

  /** Flat list ordered by depth; build the tree from parentId. */
  @Get()
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: PageDto(CategoryListItemView, 'CategoryPage') })
  list(@Query() q: CategoryListQuery) {
    return this.categories.list(q);
  }

  @Get(':id')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: CategoryView })
  get(@Param('id') id: string) {
    return this.categories.get(id);
  }

  @Post()
  @RequirePermissions('catalog.structure')
  @ApiCreatedResponse({ type: CategoryView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateCategoryDto) {
    return this.categories.create(actor, dto);
  }

  @Patch(':id')
  @RequirePermissions('catalog.structure')
  @ApiOkResponse({ type: CategoryView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateCategoryDto) {
    return this.categories.update(actor, id, dto, this.products.onTemplateChanged);
  }

  @Post(':id/archive')
  @RequirePermissions('catalog.structure')
  @ApiCreatedResponse({ type: CategoryView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.categories.setArchived(actor, id, true);
  }

  @Post(':id/restore')
  @RequirePermissions('catalog.structure')
  @ApiCreatedResponse({ type: CategoryView })
  restore(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.categories.setArchived(actor, id, false);
  }

  /** Effective template including inherited attributes. */
  @Get(':id/template')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: [TemplateEntryView] })
  template(@Param('id') id: string) {
    return this.categories.template(id);
  }

  /** The category's own bindings (excluding inherited). */
  @Get(':id/attributes')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: [TemplateBindingView] })
  ownBindings(@Param('id') id: string) {
    return this.categories.ownBindings(id);
  }

  @Put(':id/attributes')
  @RequirePermissions('catalog.structure')
  @ApiOkResponse({ type: [TemplateBindingView], description: 'The category own bindings after the change' })
  setBindings(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: SetTemplateDto) {
    return this.categories.setBindings(actor, id, dto.attributes, this.products.onTemplateChanged);
  }
}

@ApiTags('products')
@ApiErrorResponses()
@Controller('products')
export class ProductsController {
  constructor(
    private readonly products: ProductsService,
    private readonly readiness: ReadinessService,
  ) {}

  @Get()
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: PageDto(ProductListItemView, 'ProductPage') })
  async list(@Query() q: ProductListQuery) {
    if (q.readiness || q.withReadiness) await this.readiness.refreshStale();
    const page = await this.products.list(q);
    const ids = page.data.map((p) => p.id);
    const r = q.withReadiness ? await this.readiness.forProducts(ids) : null;
    const prices = q.withPrices ? await this.products.listPrices(ids, q.priceCurrency) : null;
    if (!r && !prices) return page;
    return {
      ...page,
      data: page.data.map((p) => ({
        ...p,
        ...(r ? { readiness: r.get(p.id) ?? [] } : {}),
        ...(prices ? { prices: prices.get(p.id) ?? [] } : {}),
      })),
    };
  }

  @Post()
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: ProductDetailView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateProductDto) {
    return this.products.create(actor, dto);
  }

  @Post('batch-update')
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: BatchUpdateResultView })
  batch(@CurrentActor() actor: Actor, @Body() dto: BatchUpdateDto) {
    const { ids, ...patch } = dto;
    if (!ids.length) throw invalid('ids must not be empty');
    if (ids.length > 500) throw invalid('At most 500 products per batch');
    return this.products.batchUpdate(actor, ids, patch);
  }

  /** Tags in use with their product counts (v3.2). */
  @Get('tags')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ schema: { type: 'array', items: { type: 'object', properties: { tag: { type: 'string' }, count: { type: 'integer' } } } } })
  tags() {
    return this.products.allTags();
  }

  /** Working draft with template, variants, media and missing fields. */
  @Get(':id')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: ProductDetailView })
  get(@Param('id') id: string) {
    return this.products.get(id);
  }

  @Patch(':id')
  @RequirePermissions('catalog.write')
  @ApiOkResponse({ type: ProductDetailView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateProductDto) {
    const { lockVersion, ...patch } = dto;
    return this.products.update(actor, id, lockVersion, patch);
  }

  @Post(':id/publish')
  @RequirePermissions('catalog.publish')
  @ApiCreatedResponse({ type: ProductDetailView })
  publish(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: PublishDto) {
    return this.products.publish(actor, id, dto.lockVersion, dto.note);
  }

  @Post(':id/archive')
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: ProductDetailView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.products.setArchived(actor, id, true);
  }

  @Post(':id/restore')
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: ProductDetailView })
  restore(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.products.setArchived(actor, id, false);
  }

  /** Latest published snapshot: what channels and external systems consume. */
  @Get(':id/published')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: PublishedSnapshotView })
  published(@Param('id') id: string) {
    return this.products.version(id);
  }

  @Get(':id/versions')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: [VersionMetaView] })
  versions(@Param('id') id: string) {
    return this.products.versions(id);
  }

  @Get(':id/versions/:no')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: PublishedSnapshotView })
  version(@Param('id') id: string, @Param('no', ParseIntPipe) no: number) {
    return this.products.version(id, no);
  }

  @Post(':id/variants')
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: VariantView })
  addVariant(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: CreateVariantDto) {
    return this.products.addVariant(actor, id, dto);
  }

  @Put(':id/media')
  @RequirePermissions('catalog.write')
  @ApiOkResponse({ type: ProductDetailView })
  setMedia(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: SetProductMediaDto) {
    return this.products.setMedia(actor, id, dto.items);
  }
}

@ApiTags('variants')
@ApiErrorResponses()
@Controller('variants')
export class VariantsController {
  constructor(private readonly products: ProductsService) {}

  @Get('by-sku/:sku')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: VariantView })
  bySku(@Param('sku') sku: string) {
    return this.products.findBySku(sku);
  }

  @Get(':id')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: VariantView })
  get(@Param('id') id: string) {
    return this.products.getVariant(id);
  }

  @Patch(':id')
  @RequirePermissions('catalog.write')
  @ApiOkResponse({ type: VariantView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateVariantDto) {
    return this.products.updateVariant(actor, id, dto);
  }

  @Post(':id/archive')
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: VariantView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.products.setVariantArchived(actor, id, true);
  }

  @Post(':id/restore')
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: VariantView })
  restore(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.products.setVariantArchived(actor, id, false);
  }
}

@ApiTags('media')
@ApiErrorResponses()
@Controller('media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Get()
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: PageDto(MediaAssetView, 'MediaPage') })
  list(@Query() q: MediaListQuery) {
    return this.media.list(q);
  }

  @Post()
  @RequirePermissions('catalog.write')
  @ApiCreatedResponse({ type: MediaAssetView })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' }, alt: { type: 'string' } },
    },
  })
  @IdempotentUpload('file', { limits: { fileSize: MAX_UPLOAD_BYTES } })
  upload(
    @CurrentActor() actor: Actor,
    @UploadedFile() file: { originalname: string; mimetype: string; size: number; buffer: Buffer } | undefined,
    @Body('alt') alt?: string,
  ) {
    if (!file) throw invalid('Missing file field "file"');
    return this.media.upload(actor, file, alt);
  }

  @Get(':id')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: MediaAssetView })
  get(@Param('id') id: string) {
    return this.media.get(id);
  }

  @Patch(':id')
  @RequirePermissions('catalog.write')
  @ApiOkResponse({ type: MediaAssetView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateMediaDto) {
    return this.media.update(actor, id, dto);
  }

  /** Signed, time-limited public download (used by sales channels to fetch images). */
  @Get(':id/public')
  @Public()
  async publicFile(@Param('id') id: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() res: Response) {
    return this.servePublic(id, exp, sig, res);
  }

  /** Same download with the original file name in the path: some channels
   * (WordPress) refuse a file whose URL does not end in an extension. */
  @Get(':id/public/:filename')
  @Public()
  async publicFileNamed(
    @Param('id') id: string,
    @Param('filename') filename: string,
    @Query('exp') exp: string,
    @Query('sig') sig: string,
    @Res() res: Response,
  ) {
    return this.servePublic(id, exp, sig, res, filename);
  }

  private async servePublic(id: string, exp: string, sig: string, res: Response, filename?: string) {
    if (!this.media.verifySignature(id, exp, sig, filename)) throw notFound('Media');
    const m = await this.media.row(id);
    res.setHeader('Content-Type', m.mime_type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (m.mime_type === 'image/svg+xml') res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.sendFile(this.media.pathFor(m.storage_key), { dotfiles: 'allow' });
  }

  @Get(':id/file')
  @RequirePermissions('catalog.read')
  async file(@Param('id') id: string, @Res() res: Response) {
    const m = await this.media.row(id);
    res.setHeader('Content-Type', m.mime_type);
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (m.mime_type === 'image/svg+xml') res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.sendFile(this.media.pathFor(m.storage_key), { dotfiles: 'allow' });
  }
}
