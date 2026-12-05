import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { PageQuery } from '../common/pagination.js';
import { TwoFactorService } from '../auth/two-factor.service.js';
import { ApiErrorResponses, PageDto, UserView } from '../common/responses.js';
import { UsersService } from './users.service.js';

class UserListQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @IsString() q?: string;
}

class CreateUserDto {
  @ApiProperty() @IsString() @Matches(/^[a-zA-Z0-9_.-]{3,64}$/) username: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(128) displayName: string;
  @ApiPropertyOptional() @IsOptional() @IsEmail() email?: string;
  @ApiProperty({ description: 'Initial password; user must change it on first login' })
  @IsString()
  @MaxLength(256)
  password: string;
  @ApiProperty({ type: [String] }) @IsArray() @IsString({ each: true }) roleIds: string[];
}

class UpdateUserDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(128) displayName?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsEmail() email?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  roleIds?: string[];
}

class ResetPasswordDto {
  @ApiProperty() @IsString() @MaxLength(256) password: string;
}

@ApiTags('users')
@ApiErrorResponses()
@Controller('users')
@RequirePermissions('users.manage')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly twoFactor: TwoFactorService,
  ) {}

  @Get()
  @ApiOkResponse({ type: PageDto(UserView, 'UserPage') })
  list(@Query() q: UserListQuery) {
    return this.users.list(q);
  }

  @Get(':id')
  @ApiOkResponse({ type: UserView })
  get(@Param('id') id: string) {
    return this.users.get(id);
  }

  @Post()
  @ApiCreatedResponse({ type: UserView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateUserDto) {
    return this.users.create(actor, dto);
  }

  @Patch(':id')
  @ApiOkResponse({ type: UserView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateUserDto) {
    return this.users.update(actor, id, dto);
  }

  @Put(':id/password')
  @HttpCode(204)
  resetPassword(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ResetPasswordDto) {
    return this.users.resetPassword(actor, id, dto.password);
  }

  /** Remove the user's authenticator app (lost phone) and sign them out; if required, they set it up again at next sign-in. */
  @Delete(':id/two-factor')
  @HttpCode(204)
  async resetTwoFactor(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.twoFactor.reset(actor, id);
  }
}
