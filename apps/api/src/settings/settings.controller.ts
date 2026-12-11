import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiExtraModels, ApiOkResponse, ApiPropertyOptional, ApiTags, getSchemaPath } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { ApiErrorResponses, PublicSettingsView, SettingsView } from '../common/responses.js';
import { SettingsService, TWO_FACTOR_POLICIES, type TwoFactorPolicy } from './settings.service.js';

class UpdateSettingsDto {
  @ApiPropertyOptional({ type: 'string' }) @IsOptional() @IsString() timezone?: string;
  @ApiPropertyOptional({ type: 'string' }) @IsOptional() @IsString() @Length(3, 3) defaultCurrency?: string;
  @ApiPropertyOptional({ type: 'integer' }) @IsOptional() @IsInt() @Min(0) @Max(100) completenessThreshold?: number;
  @ApiPropertyOptional({ enum: TWO_FACTOR_POLICIES, description: 'Two-factor sign-in: off, optional or required' })
  @IsOptional()
  @IsIn(TWO_FACTOR_POLICIES)
  twoFactor?: TwoFactorPolicy;
  @ApiPropertyOptional({ type: 'string', description: 'Language of the main product content (BCP 47), e.g. en' })
  @IsOptional()
  @IsString()
  @Length(2, 35)
  defaultLocale?: string;
  @ApiPropertyOptional({ type: [String], description: 'Languages products are translated into (BCP 47), e.g. ["fr", "de"]' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  contentLocales?: string[];
}

@ApiTags('settings')
@ApiErrorResponses()
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  /**
   * Full settings (including the two-factor policy) require settings.manage.
   * Every other authenticated caller gets the display subset the console
   * needs for rendering: time zone, default currency, completeness threshold.
   */
  @Get()
  @ApiExtraModels(SettingsView, PublicSettingsView)
  @ApiOkResponse({
    description: 'SettingsView with settings.manage; the PublicSettingsView subset otherwise',
    schema: { oneOf: [{ $ref: getSchemaPath(SettingsView) }, { $ref: getSchemaPath(PublicSettingsView) }] },
  })
  get(@CurrentActor() actor: Actor) {
    return this.settings.viewFor(actor);
  }

  @Put()
  @RequirePermissions('settings.manage')
  @ApiOkResponse({ type: SettingsView })
  update(@CurrentActor() actor: Actor, @Body() dto: UpdateSettingsDto) {
    return this.settings.update(actor, dto);
  }
}
