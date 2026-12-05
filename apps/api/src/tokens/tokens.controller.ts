import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsDate, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { EmptyQuery } from '../common/pagination.js';
import { ApiErrorResponses, CreatedTokenView, TokenView } from '../common/responses.js';
import { TokensService } from './tokens.service.js';

class CreateTokenDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128) name: string;
  @ApiProperty({ type: [String], description: 'Subset of your own permissions, e.g. catalog.read' })
  @IsArray()
  @IsString({ each: true })
  permissions: string[];
  @ApiPropertyOptional() @IsOptional() @Type(() => Date) @IsDate() expiresAt?: Date;
}

@ApiTags('api-tokens')
@ApiErrorResponses()
@Controller('api-tokens')
@RequirePermissions('tokens.manage')
export class TokensController {
  constructor(private readonly tokens: TokensService) {}

  @Get()
  @ApiOkResponse({ type: [TokenView] })
  list(@Query() _q: EmptyQuery) {
    return this.tokens.list();
  }

  @Post()
  @ApiCreatedResponse({ type: CreatedTokenView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateTokenDto) {
    return this.tokens.create(actor, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  revoke(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.tokens.revoke(actor, id);
  }
}
