import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { SettingsService } from './settings.service.js';

class UpdateSettingsDto {
  @ApiPropertyOptional() @IsOptional() @IsString() timezone?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(3, 3) defaultCurrency?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(100) completenessThreshold?: number;
}

@ApiTags('settings')
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  /** Any authenticated caller may read settings (time zone is needed for display). */
  @Get()
  get() {
    return this.settings.get();
  }

  @Put()
  @RequirePermissions('settings.manage')
  update(@CurrentActor() actor: Actor, @Body() dto: UpdateSettingsDto) {
    return this.settings.update(actor, dto);
  }
}
