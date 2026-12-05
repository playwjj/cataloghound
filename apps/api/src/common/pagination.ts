import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** Global list convention: ?page=1&pageSize=20&sort=-updatedAt */
export class PageQuery {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize: number = 20;

  @ApiPropertyOptional({ description: 'Field name, prefix with - for descending' })
  @IsOptional()
  @IsString()
  sort?: string;
}

export interface Page<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
}

/** For list endpoints that take no parameters: any query parameter is an error (forbidNonWhitelisted). */
export class EmptyQuery {}

/** Resolve ?sort against an allow-list mapping API field -> column. */
export function resolveSort<C extends string>(
  sort: string | undefined,
  allowed: Record<string, C>,
  fallback: { column: C; direction: 'asc' | 'desc' },
): { column: C; direction: 'asc' | 'desc' } {
  if (!sort) return fallback;
  const desc = sort.startsWith('-');
  const key = desc ? sort.slice(1) : sort;
  const column = allowed[key];
  if (!column) return fallback;
  return { column, direction: desc ? 'desc' : 'asc' };
}

export function toBool(v: number | boolean | null | undefined): boolean {
  return v === true || v === 1;
}
