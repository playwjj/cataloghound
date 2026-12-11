import { Body, Controller, Get, Global, HttpCode, Module, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { PageQuery } from '../common/pagination.js';
import { ApiErrorResponses, PageDto } from '../common/responses.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { InboxService } from './inbox.service.js';
import { NotificationsService } from './notifications.service.js';

const toBoolean = ({ value }: { value: unknown }) => value === true || value === 'true' || value === '1';
const SN = { type: 'string', nullable: true } as const;

class NotificationQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() unread?: boolean;
  @ApiPropertyOptional({ description: 'Kind prefix, e.g. job or sync' }) @IsOptional() @IsString() kind?: string;
}

class MarkReadDto {
  @ApiPropertyOptional({ type: [Number] }) @IsOptional() @IsArray() @ArrayMaxSize(1000) @IsInt({ each: true }) @Type(() => Number) ids?: number[];
  @ApiPropertyOptional({ description: 'Mark everything read' }) @IsOptional() @IsBoolean() all?: boolean;
}

export class NotificationView {
  @ApiProperty() id: number;
  @ApiProperty({ example: 'job.failed' }) kind: string;
  @ApiProperty({ enum: ['info', 'success', 'warning', 'error'] }) severity: string;
  @ApiProperty() title: string;
  @ApiProperty(SN) body: string | null;
  @ApiProperty(SN) link: string | null;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true }) data: Record<string, unknown> | null;
  @ApiProperty({ type: 'string', format: 'date-time' }) createdAt: string;
  @ApiProperty() read: boolean;
}

export class InboxItemView {
  @ApiProperty({ example: 'conflicts' }) key: string;
  @ApiProperty() count: number;
  @ApiProperty({ enum: ['info', 'warning', 'error'] }) severity: string;
  @ApiProperty({ description: 'Console path that lists the items' }) link: string;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true }) data: Record<string, unknown> | null;
}

export class InboxView {
  @ApiProperty() unreadNotifications: number;
  @ApiProperty({ type: [InboxItemView], description: 'Open work, only kinds the caller may act on; empty kinds are left out' }) todo: InboxItemView[];
}

class MarkedView {
  @ApiProperty() marked: number;
}

@ApiTags('notifications')
@ApiErrorResponses()
@Controller()
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly inbox: InboxService,
  ) {}

  @Get('inbox')
  @ApiOkResponse({ type: InboxView })
  async getInbox(@CurrentActor() actor: Actor) {
    return { unreadNotifications: await this.notifications.unreadCount(actor), todo: await this.inbox.todo(actor) };
  }

  @Get('notifications')
  @ApiOkResponse({ type: PageDto(NotificationView, 'NotificationPage') })
  list(@CurrentActor() actor: Actor, @Query() q: NotificationQuery) {
    return this.notifications.list(actor, q);
  }

  @Post('notifications/read')
  @HttpCode(200)
  @ApiOkResponse({ type: MarkedView })
  read(@CurrentActor() actor: Actor, @Body() dto: MarkReadDto) {
    return this.notifications.markRead(actor, dto);
  }
}

@Global()
@Module({
  imports: [ChannelsModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, InboxService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
