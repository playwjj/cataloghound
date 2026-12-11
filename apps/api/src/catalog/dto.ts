import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PageQuery } from '../common/pagination.js';
import { ATTRIBUTE_TYPES } from './attribute-values.js';
import { PRODUCT_STATUSES } from './products.service.js';

const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const toBoolean = ({ value }: { value: unknown }) =>
  value === undefined ? undefined : value === true || value === 'true' || value === '1';

// ---------------------------------------------------------------- attributes

export class AttributeOptionDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(64) code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(255) label: string;
}

export class AttributeRulesDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) maxLength?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() pattern?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) min?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) max?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() integer?: boolean;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) units?: string[];
}

export class CreateAttributeDto {
  @ApiProperty() @IsString() @Matches(CODE) code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(255) name: string;
  @ApiProperty({ enum: ATTRIBUTE_TYPES }) @IsIn(ATTRIBUTE_TYPES) type: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(32) unit?: string | null;
  @ApiPropertyOptional({ type: [AttributeOptionDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttributeOptionDto)
  options?: AttributeOptionDto[];
  @ApiPropertyOptional({ type: AttributeRulesDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => AttributeRulesDto)
  rules?: AttributeRulesDto;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(1024) description?: string | null;
}

export class UpdateAttributeDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(255) name?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(32) unit?: string | null;
  @ApiPropertyOptional({ type: [AttributeOptionDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AttributeOptionDto)
  options?: AttributeOptionDto[];
  @ApiPropertyOptional({ type: AttributeRulesDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => AttributeRulesDto)
  rules?: AttributeRulesDto;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(1024) description?: string | null;
}

export class AttributeListQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() includeArchived?: boolean;
}

// ---------------------------------------------------------------- categories

export class CreateCategoryDto {
  @ApiProperty() @IsString() @Matches(CODE) code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(255) name: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() parentId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsInt() position?: number;
}

export class UpdateCategoryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(255) name?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Move under another parent; null = root' })
  @IsOptional()
  @IsString()
  parentId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsInt() position?: number;
}

export class CategoryListQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() includeArchived?: boolean;
}

export class TemplateBindingDto {
  @ApiProperty() @IsString() attributeId: string;
  @ApiProperty() @IsBoolean() required: boolean;
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @IsInt() @Min(0) @Max(100) weight?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() position?: number;
}

export class SetTemplateDto {
  @ApiProperty({ type: [TemplateBindingDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TemplateBindingDto)
  attributes: TemplateBindingDto[];
}

// ------------------------------------------------------------------ products

export class ProductOptionDto {
  @ApiProperty({ example: 'Color' }) @IsString() @MinLength(1) @MaxLength(64) name: string;
  @ApiProperty({ type: [String], example: ['Red', 'Blue'] })
  @IsArray()
  @IsString({ each: true })
  values: string[];
}

export class CreateProductDto {
  @ApiProperty({ description: 'Internal product code, unique' }) @IsString() @Matches(CODE) code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(255) name: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(128) brand?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() categoryId?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Rich text (HTML)' }) @IsOptional() @IsString() description?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Search-engine title (v3.1)' }) @IsOptional() @IsString() @MaxLength(255) seoTitle?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Search-engine description (v3.1)' }) @IsOptional() @IsString() @MaxLength(1024) seoDescription?: string | null;
  @ApiPropertyOptional({ type: [String], description: 'Library tags, replacing the current ones (v3.2; not sent to stores)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  tags?: string[];
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'locale -> {name, description, seoTitle, seoDescription}; null removes the locale (v3.1)' })
  @IsOptional()
  @IsObject()
  translations?: Record<string, { name?: string | null; description?: string | null; seoTitle?: string | null; seoDescription?: string | null } | null>;
  @ApiPropertyOptional({ type: [ProductOptionDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductOptionDto)
  options?: ProductOptionDto[];
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'attribute code -> value' })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, unknown>;
}

export class UpdateProductDto {
  @ApiProperty({ description: 'lockVersion you loaded; mismatch returns 409 version_conflict' })
  @IsInt()
  lockVersion: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(255) name?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(128) brand?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() categoryId?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() description?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Search-engine title (v3.1)' }) @IsOptional() @IsString() @MaxLength(255) seoTitle?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Search-engine description (v3.1)' }) @IsOptional() @IsString() @MaxLength(1024) seoDescription?: string | null;
  @ApiPropertyOptional({ type: [String], description: 'Library tags, replacing the current ones (v3.2; not sent to stores)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  tags?: string[];
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'locale -> {name, description, seoTitle, seoDescription}; per locale only the fields given change (null or empty clears one), null removes the locale (v3.1)' })
  @IsOptional()
  @IsObject()
  translations?: Record<string, { name?: string | null; description?: string | null; seoTitle?: string | null; seoDescription?: string | null } | null>;
  @ApiPropertyOptional({ type: [ProductOptionDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductOptionDto)
  options?: ProductOptionDto[];
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'attribute code -> value; null clears' })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, unknown>;
}

export class BatchUpdateDto {
  @ApiProperty({ type: [String] }) @IsArray() @IsString({ each: true }) ids: string[];
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(128) brand?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() categoryId?: string | null;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'Attribute values by code (free-form)' })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, unknown>;
}

export class PublishDto {
  @ApiProperty() @IsInt() lockVersion: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(512) note?: string;
}

export class ProductListQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'Full-text search over name, code, brand, SKU, barcode' })
  @IsOptional()
  @IsString()
  q?: string;
  @ApiPropertyOptional({ enum: PRODUCT_STATUSES }) @IsOptional() @IsIn(PRODUCT_STATUSES) status?: string;
  @ApiPropertyOptional({ description: 'Includes sub-categories' }) @IsOptional() @IsString() categoryId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() brand?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() completenessBelow?: number;
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() hasUnpublishedChanges?: boolean;
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() includeArchived?: boolean;
  @ApiPropertyOptional({ description: 'Connection the readiness filter applies to' }) @IsOptional() @IsString() readinessConnectionId?: string;
  @ApiPropertyOptional({ enum: ['ready', 'warning', 'blocked', 'not_ready'], description: 'not_ready = warning or blocked (needs readinessConnectionId)' })
  @IsOptional()
  @IsIn(['ready', 'warning', 'blocked', 'not_ready'])
  readiness?: string;
  @ApiPropertyOptional({ description: 'Add each product\'s channel readiness to the rows' }) @IsOptional() @Transform(toBoolean) @IsBoolean() withReadiness?: boolean;
  @ApiPropertyOptional({ description: 'Add the active variants\' prices in priceCurrency (default: the library currency) to the rows (v3.1)' })
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  withPrices?: boolean;
  @ApiPropertyOptional({ description: 'Currency for withPrices' }) @IsOptional() @IsString() @Length(3, 3) priceCurrency?: string;
  @ApiPropertyOptional({ description: 'Only products with this tag (v3.2)' }) @IsOptional() @IsString() tag?: string;
  @ApiPropertyOptional({ type: String, description: 'Only these product ids, comma-separated (at most 200; v3.2)' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.split(',').map((s) => s.trim()).filter(Boolean) : value))
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  ids?: string[];
  @ApiPropertyOptional({ description: 'Only products with an active SKU without a barcode (v3.2)' }) @IsOptional() @Transform(toBoolean) @IsBoolean() missingBarcode?: boolean;
  @ApiPropertyOptional({ description: 'Only products with a SKU at or below its reorder point (v3.2)' }) @IsOptional() @Transform(toBoolean) @IsBoolean() belowReorderPoint?: boolean;
}

export class CreateVariantDto {
  @ApiProperty({ description: 'Unique across the library, immutable, never reused' })
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9_.\-/]{0,63}$/)
  sku: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) title?: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, example: { Color: 'Red', Size: 'M' } })
  @IsOptional()
  @IsObject()
  optionValues?: Record<string, string>;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(64) barcode?: string | null;
  @ApiPropertyOptional({ type: 'integer', nullable: true }) @IsOptional() @IsInt() @Min(0) weightGrams?: number | null;
  @ApiPropertyOptional() @IsOptional() @IsInt() position?: number;
}

export class UpdateVariantDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) title?: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } }) @IsOptional() @IsObject() optionValues?: Record<string, string>;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(64) barcode?: string | null;
  @ApiPropertyOptional({ type: 'integer', nullable: true }) @IsOptional() @IsInt() @Min(0) weightGrams?: number | null;
  @ApiPropertyOptional() @IsOptional() @IsInt() position?: number;
}

export class ProductMediaItemDto {
  @ApiProperty() @IsString() assetId: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() variantId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isPrimary?: boolean;
}

export class SetProductMediaDto {
  @ApiProperty({ type: [ProductMediaItemDto], description: 'Array order = display order' })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductMediaItemDto)
  items: ProductMediaItemDto[];
}

export class MediaListQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @IsString() q?: string;
}

export class UpdateMediaDto {
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(512) alt?: string | null;
}
