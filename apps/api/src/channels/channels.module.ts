import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Module,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { can, CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { ApiError } from '../common/errors.js';
import { EmptyQuery, PageQuery } from '../common/pagination.js';
import { describeAdapter } from './adapter.js';
import { AdapterRegistry } from './adapters.js';
import {
  ApiErrorResponses,
  ConnectionTestResultView,
  ConnectionView,
  MappingView,
  PageDto,
} from '../common/responses.js';
import { ConnectionsService } from './connections.service.js';
import { MappingsService, MAPPED_OBJECTS } from './mappings.service.js';

const toBoolean = ({ value }: { value: unknown }) => value === true || value === 'true' || value === '1';

class CreateConnectionDto {
  @ApiProperty() @IsString() platform!: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(120) name!: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } })
  @IsOptional()
  @IsObject()
  settings?: Record<string, string>;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, description: 'Write-only' })
  @IsOptional()
  @IsObject()
  credentials?: Record<string, string>;
  @ApiPropertyOptional({ type: [String], description: 'Restrict operation to these users; empty = all sync operators' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  userIds?: string[];
}

class UpdateConnectionDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' } })
  @IsOptional()
  @IsObject()
  settings?: Record<string, string>;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Write-only. Only the keys given are replaced.',
  })
  @IsOptional()
  @IsObject()
  credentials?: Record<string, string>;
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) userIds?: string[];
}

class ConnectionListQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @IsString() platform?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() includeArchived?: boolean;
}

class MappingQuery extends PageQuery {
  @ApiPropertyOptional({ enum: MAPPED_OBJECTS }) @IsOptional() @IsIn(MAPPED_OBJECTS) objectType?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() internalId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() externalId?: string;
}

/** Reading connections needs channels.manage or sync.operate. */
function requireChannelAccess(actor: Actor) {
  if (!can(actor, 'channels.manage') && !can(actor, 'sync.operate')) {
    throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Missing permission channels.manage or sync.operate', {
      missing: ['channels.manage'],
    });
  }
}

@ApiTags('channels')
@ApiErrorResponses()
@Controller('channels')
export class ChannelsController {
  constructor(
    private readonly registry: AdapterRegistry,
    private readonly connections: ConnectionsService,
    private readonly mappings: MappingsService,
  ) {}

  /** Available platforms with the fields their connection wizard asks for. */
  @Get('platforms')
  @ApiOkResponse({
    description: 'Available platforms with the fields their connection wizard asks for',
    schema: { type: 'array', items: { type: 'object', additionalProperties: true } },
  })
  platforms(@CurrentActor() actor: Actor, @Query() _q: EmptyQuery) {
    requireChannelAccess(actor);
    return this.registry.list().map(describeAdapter);
  }

  @Get('connections')
  @ApiOkResponse({ type: PageDto(ConnectionView, 'ConnectionPage') })
  list(@CurrentActor() actor: Actor, @Query() q: ConnectionListQuery) {
    requireChannelAccess(actor);
    return this.connections.list(actor, q);
  }

  @Get('connections/:id')
  @ApiOkResponse({ type: ConnectionView })
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    requireChannelAccess(actor);
    return this.connections.get(actor, id);
  }

  @Post('connections')
  @RequirePermissions('channels.manage')
  @ApiCreatedResponse({ type: ConnectionView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateConnectionDto) {
    return this.connections.create(actor, dto);
  }

  @Patch('connections/:id')
  @RequirePermissions('channels.manage')
  @ApiOkResponse({ type: ConnectionView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateConnectionDto) {
    return this.connections.update(actor, id, dto);
  }

  @Post('connections/:id/test')
  @HttpCode(200)
  @RequirePermissions('channels.manage')
  @ApiOkResponse({ type: ConnectionTestResultView })
  test(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.connections.test(actor, id);
  }

  @Post('connections/:id/enable')
  @HttpCode(200)
  @RequirePermissions('channels.manage')
  @ApiOkResponse({ type: ConnectionView })
  enable(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.connections.setStatus(actor, id, 'active');
  }

  @Post('connections/:id/disable')
  @HttpCode(200)
  @RequirePermissions('channels.manage')
  @ApiOkResponse({ type: ConnectionView })
  disable(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.connections.setStatus(actor, id, 'disabled');
  }

  /** Archive: stored secrets are wiped; mappings and history stay. */
  @Delete('connections/:id')
  @RequirePermissions('channels.manage')
  @ApiOkResponse({ type: ConnectionView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.connections.archive(actor, id);
  }

  @Get('connections/:id/mappings')
  @ApiOkResponse({ type: PageDto(MappingView, 'MappingPage') })
  async listMappings(@CurrentActor() actor: Actor, @Param('id') id: string, @Query() q: MappingQuery) {
    requireChannelAccess(actor);
    await this.connections.get(actor, id);
    return this.mappings.list({ ...q, connectionId: id });
  }
}

@Module({
  controllers: [ChannelsController],
  providers: [AdapterRegistry, ConnectionsService, MappingsService],
  exports: [AdapterRegistry, ConnectionsService, MappingsService],
})
export class ChannelsModule {}
