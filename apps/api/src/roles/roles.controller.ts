import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsArray, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { RolesService } from './roles.service.js';

class CreateRoleDto {
  @ApiProperty() @IsString() @Matches(/^[a-z][a-z0-9_]{1,63}$/) code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128) name: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(512) description?: string;
  @ApiProperty({ type: [String] }) @IsArray() @IsString({ each: true }) permissions: string[];
}

class UpdateRoleDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(128) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(512) description?: string;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  permissions?: string[];
}

@ApiTags('roles')
@Controller()
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get('permissions')
  catalog() {
    return this.roles.catalog();
  }

  /** Readable by user managers so they can assign roles. */
  @Get('roles')
  @RequirePermissions('users.manage')
  list() {
    return this.roles.list();
  }

  @Get('roles/:id')
  @RequirePermissions('users.manage')
  get(@Param('id') id: string) {
    return this.roles.get(id);
  }

  @Post('roles')
  @RequirePermissions('roles.manage')
  create(@CurrentActor() actor: Actor, @Body() dto: CreateRoleDto) {
    return this.roles.create(actor, dto);
  }

  @Patch('roles/:id')
  @RequirePermissions('roles.manage')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateRoleDto) {
    return this.roles.update(actor, id, dto);
  }

  @Delete('roles/:id')
  @RequirePermissions('roles.manage')
  @HttpCode(204)
  remove(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.roles.remove(actor, id);
  }
}
